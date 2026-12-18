/**
 * Voice service failure modes that used to hang or waste minutes:
 *  - a missing/broken daemon binary kept the "Starting voice analysis" dialog up for
 *    5 minutes of health polling;
 *  - a daemon that answered (slowly, or with an error) was abandoned and the whole
 *    analysis re-run from scratch through the CLI.
 */
import * as http from 'http';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AddressInfo } from 'net';

const home = mkdtempSync(join(tmpdir(), 'wsi-home-'));
const originalHome = process.env.HOME;
process.env.HOME = home; // the daemon log goes to ~/tmp; keep it out of the real home dir

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { VoiceAnalysisClient } = require('../voice-analysis-client');

afterAll(() => {
	process.env.HOME = originalHome;
	rmSync(home, { recursive: true, force: true });
});
afterEach(() => jest.restoreAllMocks());

test('gives up quickly when the daemon binary does not exist', async () => {
	const client = new VoiceAnalysisClient({
		enabled: true,
		binaryPath: join(home, 'no-such-whisper-speaker-id'),
		port: 19991,
		autoStart: true,
	});
	const started = Date.now();
	await expect(client.connect()).resolves.toBe(false);
	expect(Date.now() - started).toBeLessThan(8000);
}, 15000);

test('does not re-run the analysis through the CLI when the daemon answered with an error', async () => {
	const server = http.createServer((_req, res) => { res.statusCode = 500; res.end('{"detail":"boom"}'); });
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const spawn = jest.spyOn(require('child_process'), 'spawn');
	try {
		const client = new VoiceAnalysisClient({
			enabled: true,
			binaryPath: 'whisper-speaker-id',
			port: (server.address() as AddressInfo).port,
			autoStart: false,
		});
		await expect(client.analyzeWhisperFile('/tmp/meeting.whisper')).resolves.toBeNull();
		expect(spawn).not.toHaveBeenCalled();
	} finally {
		await new Promise(resolve => server.close(resolve));
	}
});

test('analysis can be cancelled while waiting on the daemon', async () => {
	const server = http.createServer(() => { /* never answers */ });
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	try {
		const client = new VoiceAnalysisClient({
			enabled: true,
			binaryPath: 'whisper-speaker-id',
			port: (server.address() as AddressInfo).port,
			autoStart: false,
		});
		const controller = new AbortController();
		const result = client.analyzeWhisperFile('/tmp/meeting.whisper', controller.signal);
		setTimeout(() => controller.abort(), 20);
		await expect(result).resolves.toBeNull();
	} finally {
		server.closeAllConnections?.();
		await new Promise(resolve => server.close(resolve));
	}
});
