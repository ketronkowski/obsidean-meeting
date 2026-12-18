import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { VoiceSpeakerResolver } from '../voice-speaker-resolver';
import { TFile } from 'obsidian';
import { findWhisperExports, suggestWhisperExports } from '../transcript/whisper-exports';

/**
 * Regression test for the "no speaker popup" bug: identifyWhisperSpeakers() used to
 * bail out immediately whenever the note had no "# Transcript" section yet (the
 * common case on first-time processing), without ever attempting to resolve the
 * .whisper file by meeting basename. resolveWhisperForMeeting() itself is the piece
 * that must succeed even when called with no transcript/embed text at all.
 */
describe('VoiceSpeakerResolver.resolveWhisperForMeeting', () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), 'macwhisper-'));
	});

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	test('finds the .whisper file by meeting basename even with no embed/transcript text', () => {
		const meetingBasename = '2026-07-23 - SIC Weekly Program Meeting';
		writeFileSync(join(tmpDir, `${meetingBasename}.whisper`), Buffer.from(''));

		const fakeStatusBar = { show: () => {}, hide: () => {} } as any;
		const resolver = new VoiceSpeakerResolver(
			{} as any,
			{
				macWhisperTranscriptsDir: tmpDir,
				voiceServiceEnabled: false,
				voiceServiceBinaryPath: 'whisper-speaker-id',
				voiceServicePort: 0,
				voiceServiceAutoStart: false,
			} as any,
			fakeStatusBar,
		);

		const meetingFile = new TFile();
		(meetingFile as any).basename = meetingBasename;

		// Called exactly like identifyWhisperSpeakers now does when the note has no
		// "# Transcript" section yet (embedText is undefined).
		const result = resolver.resolveWhisperForMeeting(meetingFile as any, undefined);

		expect(result).toBe(join(tmpDir, `${meetingBasename}.whisper`));
	});

	test('suggests timestamped exports within the meeting window before other recordings', async () => {
		const names = [
			'Meeting - Teams 2026-11-17 16_02_24.whisper',
			'Meeting - Teams 2026-11-17 17_45_34.whisper',
			'Meeting - Teams 2026-11-18 17_20_15.whisper',
			'Meeting - Teams 2026-11-17 17_01_00.txt',
		];
		for (const name of names) writeFileSync(join(tmpDir, name), '');
		await expect(suggestWhisperExports([tmpDir, join(tmpDir, 'missing')],
			'2026-11-17 - Project Kick-off', '5:00 PM', '6:00 PM')).resolves.toEqual(
			[names[1], names[0], names[2]].map(name => join(tmpDir, name)));
	});

	describe('findWhisperExports automatic selection', () => {
		const meeting = '2026-11-19 - Estimator tool integration in SIC';
		const write = (...names: string[]) => names.forEach(name => writeFileSync(join(tmpDir, name), ''));

		test('auto-selects the only same-day export stamped inside the meeting window', async () => {
			write('Meeting - Teams 2026-11-19 10_45_34.whisper', 'Meeting - Teams 2026-11-18 16_06_02.whisper',
				'Meeting - Teams 2026-11-19 13_02_00.whisper', '2026-11-12 - SIC Weekly Program Meeting.whisper');
			await expect(findWhisperExports([tmpDir], meeting, '10:30 AM', '11:00 AM')).resolves.toMatchObject({
				automatic: join(tmpDir, 'Meeting - Teams 2026-11-19 10_45_34.whisper'),
			});
		});

		test('prompts instead of guessing when several exports fall inside the window', async () => {
			write('Meeting - Teams 2026-11-19 10_31_00.whisper', 'Meeting - Teams 2026-11-19 10_45_34.whisper');
			const result = await findWhisperExports([tmpDir], meeting, '10:30 AM', '11:00 AM');
			expect(result.automatic).toBeUndefined();
			expect(result.paths).toHaveLength(2);
		});

		test('does not auto-select an export stamped at the end boundary, on another day, or without meeting times', async () => {
			write('Meeting - Teams 2026-11-19 11_00_00.whisper', 'Meeting - Teams 2026-11-18 10_45_00.whisper');
			await expect(findWhisperExports([tmpDir], meeting, '10:30 AM', '11:00 AM')).resolves.toMatchObject({ automatic: undefined });
			write('Meeting - Teams 2026-11-19 10_45_34.whisper');
			await expect(findWhisperExports([tmpDir], meeting)).resolves.toMatchObject({ automatic: undefined });
		});

		test('auto-selects a recording started a few minutes before the meeting when nothing is inside the window', async () => {
			write('Meeting - Teams 2026-11-19 10_27_10.whisper', 'Meeting - Teams 2026-11-19 10_15_00.whisper');
			await expect(findWhisperExports([tmpDir], meeting, '10:30 AM', '11:00 AM')).resolves.toMatchObject({
				automatic: join(tmpDir, 'Meeting - Teams 2026-11-19 10_27_10.whisper'),
			});
		});

		test('prefers a recording inside the window over one started early', async () => {
			write('Meeting - Teams 2026-11-19 10_27_10.whisper', 'Meeting - Teams 2026-11-19 10_31_00.whisper');
			await expect(findWhisperExports([tmpDir], meeting, '10:30 AM', '11:00 AM')).resolves.toMatchObject({
				automatic: join(tmpDir, 'Meeting - Teams 2026-11-19 10_31_00.whisper'),
			});
		});

		test('lists at most 20 exports in the picker', async () => {
			for (let day = 1; day <= 28; day++) write(`Meeting - Teams 2026-10-${String(day).padStart(2, '0')} 09_00_00.whisper`);
			const result = await findWhisperExports([tmpDir], meeting, '10:30 AM', '11:00 AM');
			expect(result.paths).toHaveLength(20);
		});
	});
});
