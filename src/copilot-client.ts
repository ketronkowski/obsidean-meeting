import { App } from 'obsidian';
import { StringDecoder } from 'string_decoder';
import { MeetingProcessorSettings } from './ui/settings-tab';
import { CopilotWorkingModal } from './ui/copilot-working-modal';

/**
 * Prompts are passed to the CLI as a single argv entry. macOS caps the whole
 * argv+env at ~1 MB (ARG_MAX), so very long prompts (multi-hour transcripts,
 * busy daily notes) are written to a temporary file and attached instead.
 */
const MAX_INLINE_PROMPT_BYTES = 200_000;

/** Thrown when the user clicks Cancel in the working dialog. */
export class CopilotCancelledError extends Error {
	constructor() {
		super('Copilot call cancelled.');
		this.name = 'CopilotCancelledError';
	}
}

interface CliRunOptions {
	model?: string;
	responseOnly?: boolean;
	signal?: AbortSignal;
	timeoutMs?: number;
	/** Message used when the timeout fires. */
	timeoutMessage?: string;
	/** Message used when `signal` (the caller's own) aborts. */
	abortMessage?: string;
}

/**
 * Drives the Copilot CLI (spawned via `-p`) for prompt and vision requests.
 */
export class CopilotClientManager {
	private app: App;
	private settings: MeetingProcessorSettings;
	private workingModal: CopilotWorkingModal | null = null;
	private pendingCalls: number = 0;
	/** In-flight calls that the working dialog's Cancel button can abort. */
	private cancellable = new Set<AbortController>();

	constructor(app: App, settings: MeetingProcessorSettings) {
		this.app = app;
		this.settings = settings;
	}

	/**
	 * Show or update the working modal. Opens the modal on the first
	 * concurrent call and keeps it open until every call has finished.
	 */
	private showWorking(message: string) {
		this.pendingCalls++;
		if (!this.workingModal) {
			this.workingModal = new CopilotWorkingModal(this.app, message, undefined, () => this.cancelAll());
			this.workingModal.open();
		} else {
			this.workingModal.updateStatus(message);
		}
	}

	/**
	 * Decrement the pending-call counter and close the modal once all
	 * outstanding Copilot calls have completed (or failed).
	 */
	private hideWorking() {
		this.pendingCalls--;
		if (this.pendingCalls <= 0) {
			if (this.workingModal) {
				this.workingModal.close();
				this.workingModal = null;
			}
			this.pendingCalls = 0;
		}
	}

	/** Abort every in-flight call started with the working dialog. */
	cancelAll() {
		for (const controller of this.cancellable) controller.abort();
	}

	/**
	 * Update the status message in the working modal without affecting
	 * the pending-call counter.
	 */
	updateWorkingStatus(message: string) {
		if (this.workingModal) {
			this.workingModal.updateStatus(message);
		}
	}

	private defaultTimeoutMs(): number {
		const minutes = Number(this.settings.copilotTimeoutMinutes);
		return (Number.isFinite(minutes) && minutes > 0 ? minutes : 5) * 60_000;
	}

	private buildArgs(prompt: string, model = this.settings.model, responseOnly = false): string[] {
		const args: string[] = [];
		if (model) {
			args.push('--model', model);
		}
		if (responseOnly) {
			args.push('--output-format', 'json', '--stream', 'off', '--no-color');
		}
		args.push('-p', prompt);
		return args;
	}

	private parseResponseEvents(stdout: string): string {
		let response: string | undefined;
		let completed = false;
		for (const line of stdout.split('\n').filter(line => line.trim())) {
			let event: unknown;
			try {
				event = JSON.parse(line);
			} catch {
				throw new Error('Copilot returned invalid JSON event output.');
			}
			if (typeof event !== 'object' || event === null || !('type' in event)) {
				throw new Error('Copilot returned an invalid response event.');
			}
			if (event.type === 'session.error') {
				throw new Error('Copilot reported a session error.');
			}
			if (event.type === 'result') {
				if (!('exitCode' in event) || event.exitCode !== 0) {
					throw new Error('Copilot did not complete successfully.');
				}
				completed = true;
			}
			if (event.type !== 'assistant.message' || !('data' in event)) continue;
			const data = event.data;
			if (typeof data !== 'object' || data === null
				|| !('content' in data) || typeof data.content !== 'string') continue;
			if ('phase' in data && data.phase !== 'final_answer') continue;
			if ('toolRequests' in data && Array.isArray(data.toolRequests) && data.toolRequests.length) continue;
			if ('parentToolCallId' in data && data.parentToolCallId) continue;
			response = data.content;
		}
		if (!completed) throw new Error('Copilot response ended before completion.');
		if (!response?.trim()) throw new Error('Copilot returned no final assistant response.');
		return response.trim();
	}

	/**
	 * Write an over-long prompt to a private temp file and return a short prompt
	 * that attaches it, so the CLI's argv stays well under the OS limit.
	 * Returns a cleanup function that removes the temp file.
	 */
	private async spillLongPrompt(prompt: string): Promise<{ prompt: string; cleanup: () => Promise<void> }> {
		if (Buffer.byteLength(prompt, 'utf8') <= MAX_INLINE_PROMPT_BYTES) {
			return { prompt, cleanup: async () => {} };
		}
		const { mkdtemp, writeFile, rm } = require('fs/promises');
		const { tmpdir } = require('os');
		const { join } = require('path');
		const dir: string = await mkdtemp(join(tmpdir(), 'obsidean-meeting-'));
		const file = join(dir, 'prompt.md');
		await writeFile(file, prompt, { mode: 0o600 });
		console.log(`Prompt is ${prompt.length} chars; passing it to Copilot as a file`);
		return {
			prompt: `Read the attached file and follow the instructions in it exactly. Reply only with the output it asks for.\n\n[📄 ${file}]`,
			cleanup: () => rm(dir, { recursive: true, force: true }).catch(() => {}),
		};
	}

	/**
	 * Spawn the CLI once and collect its output. Enforces a timeout and honours
	 * both the caller's AbortSignal and the working dialog's Cancel button.
	 */
	private async runCli(prompt: string, options: CliRunOptions): Promise<string> {
		const { spawn } = require('child_process');
		const cliPath = this.settings.copilotCliPath || 'copilot';
		const spilled = await this.spillLongPrompt(prompt);

		const controller = new AbortController();
		this.cancellable.add(controller);
		const onCallerAbort = () => controller.abort();
		if (options.signal?.aborted) controller.abort();
		options.signal?.addEventListener('abort', onCallerAbort);

		let timedOut = false;
		const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs();
		const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);

		try {
			return await new Promise<string>((resolve, reject) => {
				let settled = false;
				const finish = (error: Error | null, value?: string) => {
					if (settled) return;
					settled = true;
					if (error) reject(error); else resolve(value as string);
				};
				const abortError = () => {
					if (timedOut) return new Error(options.timeoutMessage ?? `Copilot CLI timed out after ${Math.round(timeoutMs / 1000)}s.`);
					if (options.signal?.aborted) return new Error(options.abortMessage ?? 'Copilot call aborted.');
					return new CopilotCancelledError();
				};

				const proc = spawn(cliPath, this.buildArgs(spilled.prompt, options.model, options.responseOnly), {
					// stdin is never used with -p; leaving it as an open pipe can make the
					// CLI wait for EOF, so always ignore it.
					stdio: ['ignore', 'pipe', 'pipe'],
					signal: controller.signal,
				});

				let stdout = '';
				let stderr = '';
				const decoder = new StringDecoder('utf8');
				proc.stdout.on('data', (data: Buffer) => { stdout += decoder.write(data); });
				proc.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });

				proc.on('close', (code: number | null) => {
					if (controller.signal.aborted) {
						finish(abortError());
						return;
					}
					stdout += decoder.end();
					if (code !== 0) {
						console.error('CLI error:', stderr);
						finish(new Error(`CLI exited with code ${code}: ${stderr}`));
						return;
					}
					try {
						const response = options.responseOnly ? this.parseResponseEvents(stdout) : stdout.trim();
						console.log('Prompt response received, length:', response.length);
						finish(null, response);
					} catch (error) {
						finish(error as Error);
					}
				});

				proc.on('error', (error: Error) => {
					if (controller.signal.aborted) {
						finish(abortError());
						return;
					}
					console.error('Failed to spawn CLI:', error);
					finish(error);
				});
			});
		} finally {
			clearTimeout(timer);
			options.signal?.removeEventListener('abort', onCallerAbort);
			this.cancellable.delete(controller);
			await spilled.cleanup();
		}
	}

	/**
	 * Use Copilot CLI directly for vision analysis.
	 * The CLI supports vision when files are referenced in the prompt.
	 */
	async analyzeImageWithCLI(imagePath: string, prompt: string, description?: string): Promise<string> {
		this.showWorking(description || 'Analyzing image…');
		try {
			console.log('Spawning CLI for image analysis:', imagePath);
			// Reference the file directly in the prompt - this is how the CLI does vision.
			const fullPrompt = `${prompt}\n\n[📷 ${imagePath}]`;
			const response = await this.runCli(fullPrompt, {
				timeoutMs: Math.min(this.defaultTimeoutMs(), 3 * 60_000),
			});
			console.log('CLI raw response:', response);
			return response;
		} finally {
			this.hideWorking();
		}
	}

	/**
	 * Send a prompt and wait for complete response.
	 * Uses the CLI directly via -p flag to avoid SDK stdio/JSON-RPC startup issues.
	 */
	async sendPrompt(
		prompt: string,
		attachments?: Array<{ type: 'file' | 'directory'; path: string }>,
		description?: string,
		options?: { model?: string; showWorking?: boolean; responseOnly?: boolean; signal?: AbortSignal; timeoutMs?: number },
	): Promise<string> {
		const showWorking = options?.showWorking !== false;
		if (showWorking) this.showWorking(description || 'Generating response…');
		try {
			console.log('Sending prompt via CLI:', this.settings.copilotCliPath || 'copilot');

			// Build final prompt - append any file references for the CLI to load
			let fullPrompt = prompt;
			if (attachments?.length) {
				const refs = attachments.map(a => `[📄 ${a.path}]`).join('\n');
				fullPrompt = `${prompt}\n\n${refs}`;
			}

			return await this.runCli(fullPrompt, {
				model: options?.model,
				responseOnly: options?.responseOnly,
				signal: options?.signal,
				timeoutMs: options?.timeoutMs,
				timeoutMessage: options?.timeoutMs ? 'GitHub Copilot CLI search timed out.' : undefined,
				abortMessage: 'Document search cancelled.',
			});
		} finally {
			if (showWorking) this.hideWorking();
		}
	}

	/**
	 * Cleanup. Kills any in-flight CLI processes and closes lingering
	 * working-modal state.
	 */
	async stop(): Promise<void> {
		this.cancelAll();
		if (this.workingModal) {
			this.workingModal.close();
			this.workingModal = null;
		}
		this.pendingCalls = 0;
	}
}
