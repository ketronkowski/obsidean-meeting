/**
 * The Copilot CLI wrapper must never leave the working dialog stuck: calls time out,
 * can be cancelled, very long prompts go through a file instead of argv, and vision
 * calls use the prompt they are given.
 */
import { EventEmitter } from 'events';
import { existsSync } from 'fs';
import { App } from 'obsidian';
import { CopilotCancelledError, CopilotClientManager } from '../copilot-client';
import { MeetingProcessorSettings } from '../ui/settings-tab';

afterEach(() => jest.restoreAllMocks());

const settings = { model: 'fusion', copilotCliPath: 'copilot', copilotTimeoutMinutes: 5 } as MeetingProcessorSettings;

/** A fake CLI that never answers unless killed via its AbortSignal. */
function hangingSpawn() {
	return jest.spyOn(require('child_process'), 'spawn').mockImplementation((...args: unknown[]) => {
		const options = args[2] as { signal?: AbortSignal };
		const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
		options.signal?.addEventListener('abort', () => setImmediate(() => child.emit('close', null, 'SIGTERM')));
		return child;
	});
}

function answeringSpawn(output = 'ok') {
	return jest.spyOn(require('child_process'), 'spawn').mockImplementation(() => {
		const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
		setImmediate(() => { child.stdout.emit('data', Buffer.from(output)); child.emit('close', 0); });
		return child;
	});
}

test('a hung call times out instead of waiting forever', async () => {
	hangingSpawn();
	const client = new CopilotClientManager({} as App, settings);
	await expect(client.sendPrompt('Summarize', undefined, undefined, { showWorking: false, timeoutMs: 20 }))
		.rejects.toThrow('timed out');
});

test('cancelAll (the dialog Cancel button) stops an in-flight call', async () => {
	hangingSpawn();
	const client = new CopilotClientManager({} as App, settings);
	const call = client.sendPrompt('Summarize', undefined, undefined, { showWorking: false });
	await new Promise(resolve => setImmediate(resolve));
	client.cancelAll();
	await expect(call).rejects.toBeInstanceOf(CopilotCancelledError);
});

test('a prompt too long for the command line is passed as a temporary file', async () => {
	let fileExisted = false;
	let promptArg = '';
	jest.spyOn(require('child_process'), 'spawn').mockImplementation((...args: unknown[]) => {
		const argv = args[1] as string[];
		promptArg = argv[argv.length - 1];
		const path = /\[📄 (.+)\]/.exec(promptArg)?.[1] ?? '';
		fileExisted = existsSync(path);
		const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
		setImmediate(() => { child.stdout.emit('data', Buffer.from('done')); child.emit('close', 0); });
		return child;
	});
	const client = new CopilotClientManager({} as App, settings);

	await expect(client.sendPrompt('x'.repeat(300_000), undefined, undefined, { showWorking: false })).resolves.toBe('done');

	expect(promptArg.length).toBeLessThan(1000);
	expect(fileExisted).toBe(true);
	expect(existsSync(/\[📄 (.+)\]/.exec(promptArg)![1])).toBe(false);
});

test('vision calls send the prompt they are given', async () => {
	const spawn = answeringSpawn('Alice Example');
	const client = new CopilotClientManager({} as App, settings);
	(client as any).showWorking = jest.fn();
	(client as any).hideWorking = jest.fn();

	await client.analyzeImageWithCLI('/vault/SCR-1.png', 'List the names in this screenshot.');

	const argv = spawn.mock.calls[0][1] as string[];
	expect(argv[argv.length - 1]).toBe('List the names in this screenshot.\n\n[📷 /vault/SCR-1.png]');
});
