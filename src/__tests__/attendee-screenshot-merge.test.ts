/**
 * Regression tests for attendee/screenshot processing behavior requested by the
 * user:
 *  1. A screenshot in the # Attendees section must be considered even when the
 *     section already has wiki-linked attendees — previously any existing
 *     wiki-link caused processAttendees() to bail out before even looking at
 *     screenshots.
 *  2. Multiple screenshots must all be considered, with names deduped across
 *     them (extractFromScreenshots already used a Set internally; these tests
 *     confirm that behavior survives end-to-end through processAttendees()).
 *  3. Newly extracted names must be merged with (not replace) whatever
 *     attendees are already wiki-linked in the section.
 *  4. Once a screenshot's names have been extracted and merged in, the
 *     underlying screenshot attachment file is moved to the trash. A screenshot
 *     vision could not read keeps its file and its embed.
 *  5. Each screenshot is read by vision once per run, even when standup
 *     processing peeks at it before processing attendees.
 */
import { App, TFile } from 'obsidian';
import { MeetingProcessorSettings } from '../ui/settings-tab';
import { CopilotClientManager } from '../copilot-client';
import { SkillLoader } from '../skill-loader';
import { StatusBarManager } from '../ui/status-bar';
import { GeneralMeetingHandler } from '../handlers/general';
import { getSection, replaceSection } from '../section-utils';

const fakeApp = {} as App;

function buildStatusBar(): StatusBarManager {
	return new StatusBarManager({ setText: () => {}, style: {} } as unknown as HTMLElement);
}

function buildHandler() {
	const settings = {
		autoCreateProfiles: false,
		voiceServiceEnabled: false,
	} as unknown as MeetingProcessorSettings;

	const copilotClient = new CopilotClientManager(fakeApp, settings);
	const skillLoader = new SkillLoader(fakeApp, '/fake/plugin/dir');
	const handler = new GeneralMeetingHandler(fakeApp, settings, copilotClient, skillLoader, buildStatusBar()) as any;

	// Stub out People profile lookups — the tests below only care about which
	// names end up merged into the section, not real profile creation.
	handler.peopleManager = {
		findProfile: jest.fn().mockImplementation(async (name: string) => ({ exists: false, displayName: name })),
		getOrCreateProfile: jest.fn().mockImplementation(async (name: string) => ({ exists: false, displayName: name })),
		generateLink: jest.fn().mockImplementation((profile: { displayName: string }) => `[[${profile.displayName}]]`),
	};

	return handler;
}

function makeFile(basename: string): TFile {
	const f = new TFile();
	(f as any).basename = basename;
	(f as any).path = `Meetings/${basename}.md`;
	return f;
}

describe('processAttendees + screenshots', () => {
	test('a screenshot is still considered when wiki-linked attendees already exist, and its names are merged in', async () => {
		const handler = buildHandler();
		const file = makeFile('Weekly Sync');

		const content = [
			'# Attendees',
			'',
			'- [[Kevin Tronkowski]]',
			'![[SCR-1.png]]',
			'',
			'# Summary',
			'',
		].join('\n');

		let written: string | null = null;
		handler.app.vault = {
			read: jest.fn().mockResolvedValue(content),
			modify: jest.fn().mockImplementation(async (_f: TFile, newContent: string) => { written = newContent; }),
		};
		handler.app.fileManager = { trashFile: jest.fn().mockResolvedValue(undefined) };
		handler.app.metadataCache = {
			getFirstLinkpathDest: jest.fn().mockReturnValue({ path: 'Media/SCR-1.png' }),
		};

		handler.readScreenshots = jest.fn().mockResolvedValue({ names: ['Alice Example'], processed: ['SCR-1.png'] });

		await handler.processAttendees(file, content);

		expect(handler.readScreenshots).toHaveBeenCalledWith(file, ['SCR-1.png']);
		expect(written).not.toBeNull();
		// Existing attendee is preserved, new screenshot-extracted attendee is merged in.
		expect(written).toContain('Kevin Tronkowski');
		expect(written).toContain('Alice Example');
		// Screenshot embed reference is gone from the rewritten section.
		expect(written).not.toContain('SCR-1.png');
		// Screenshot attachment file was deleted after processing.
		expect(handler.app.fileManager.trashFile).toHaveBeenCalledWith({ path: 'Media/SCR-1.png' });
	});

	test('adds speakers after expansion and attribution without replacing or duplicating attendees', async () => {
		const handler = buildHandler();
		const file = makeFile('Project Kick-off');
		let content = [
			'# Attendees',
			'## In Meeting (2)',
			'- [[Example, Morgan|Morgan Example]]',
			'- Pat Example',
			'## Invited',
			'- [[Taylor Example]]',
			'# Transcript',
			'![[recording.whisper]]',
		].join('\n');
		const write = jest.fn(async (_file: TFile, update: (text: string) => string) => { content = update(content); });
		handler.app.vault = { read: async () => content, process: write };
		jest.spyOn(handler, 'expandTranscriptEmbed').mockImplementation(async () => {
			content = replaceSection(content, 'Transcript', '[Speaker 1]\nOpening.\n\n[Pat Example]\nUpdates.\n\n[Unknown]\nThanks.\n\n[Speaker 2]\nClosing.');
		});
		jest.spyOn(handler, 'resolveSpeakers').mockImplementation(async () => {
			content = content.replace('[Speaker 1]', '[Alex Example]') + '\n[Example, Morgan]\nAgreed.\n\n[alex example]\nThanks.';
		});
		jest.spyOn(handler, 'warnIfSpeakerCountMismatch').mockResolvedValue(undefined);
		jest.spyOn(handler, 'generateSummary').mockResolvedValue(undefined);

		await expect(handler.process(file)).resolves.toBe('complete');
		expect(getSection(content, 'Attendees')).toBe([
			'## In Meeting (3)',
			'- [[Example, Morgan|Morgan Example]]',
			'- Pat Example',
			'- Alex Example',
			'',
			'## Invited',
			'- [[Taylor Example]]',
		].join('\n'));

		await handler.process(file);
		expect(write).toHaveBeenCalledTimes(1);
	});

	test('multiple screenshots are all considered and deduped, merged with existing attendees', async () => {
		const handler = buildHandler();
		const file = makeFile('Large Meeting');

		const content = [
			'# Attendees',
			'',
			'- [[Kevin Tronkowski]]',
			'![[SCR-1.png]]',
			'![[SCR-2.png]]',
			'',
			'# Summary',
			'',
		].join('\n');

		let written: string | null = null;
		handler.app.vault = {
			read: jest.fn().mockResolvedValue(content),
			modify: jest.fn().mockImplementation(async (_f: TFile, newContent: string) => { written = newContent; }),
		};
		handler.app.fileManager = { trashFile: jest.fn().mockResolvedValue(undefined) };
		handler.app.metadataCache = {
			getFirstLinkpathDest: jest.fn().mockImplementation((link: string) => ({ path: `Media/${link}` })),
		};

		// Simulate the real extractFromScreenshots behavior: called once with both
		// screenshots, returns a deduped set of names across both.
		handler.readScreenshots = jest.fn().mockImplementation(async (_f: TFile, screenshots: string[]) => {
			expect(screenshots).toEqual(['SCR-1.png', 'SCR-2.png']);
			return { names: ['Alice Example', 'Bob Example'], processed: screenshots };
		});

		await handler.processAttendees(file, content);

		expect(written).toContain('Kevin Tronkowski');
		expect(written).toContain('Alice Example');
		expect(written).toContain('Bob Example');
		expect(handler.app.fileManager.trashFile).toHaveBeenCalledWith({ path: 'Media/SCR-1.png' });
		expect(handler.app.fileManager.trashFile).toHaveBeenCalledWith({ path: 'Media/SCR-2.png' });
	});

	test('skips entirely when wiki-linked attendees exist and there are no screenshots', async () => {
		const handler = buildHandler();
		const file = makeFile('No Screenshot Meeting');

		const content = [
			'# Attendees',
			'',
			'- [[Kevin Tronkowski]]',
			'',
			'# Summary',
			'',
		].join('\n');

		handler.app.vault = {
			read: jest.fn().mockResolvedValue(content),
			modify: jest.fn(),
		};
		handler.app.fileManager = { trashFile: jest.fn() };
		handler.readScreenshots = jest.fn();

		await handler.processAttendees(file, content);

		expect(handler.readScreenshots).not.toHaveBeenCalled();
		expect(handler.app.vault.modify).not.toHaveBeenCalled();
		expect(handler.app.fileManager.trashFile).not.toHaveBeenCalled();
	});

	test('deduplicates a screenshot-extracted name that already exists as a wiki-linked attendee (case-insensitive)', async () => {
		const handler = buildHandler();
		const file = makeFile('Repeat Attendee Meeting');

		const content = [
			'# Attendees',
			'',
			'- [[Kevin Tronkowski]]',
			'![[SCR-1.png]]',
			'',
			'# Summary',
			'',
		].join('\n');

		let written: string | null = null;
		handler.app.vault = {
			read: jest.fn().mockResolvedValue(content),
			modify: jest.fn().mockImplementation(async (_f: TFile, newContent: string) => { written = newContent; }),
		};
		handler.app.fileManager = { trashFile: jest.fn().mockResolvedValue(undefined) };
		handler.app.metadataCache = {
			getFirstLinkpathDest: jest.fn().mockReturnValue({ path: 'Media/SCR-1.png' }),
		};

		// Vision "re-discovers" the already-listed attendee plus one new person.
		handler.readScreenshots = jest.fn().mockResolvedValue({ names: ['kevin tronkowski', 'Alice Example'], processed: ['SCR-1.png'] });

		await handler.processAttendees(file, content);

		const occurrences = (written!.match(/Kevin Tronkowski/gi) || []).length;
		expect(occurrences).toBe(1);
		expect(written).toContain('Alice Example');
	});

	test('a screenshot vision could not read keeps its file and embed; the readable one is trashed', async () => {
		const handler = buildHandler();
		const file = makeFile('Partly Readable');
		let content = [
			'# Attendees',
			'',
			'![[SCR-1.png]]',
			'![[SCR-2.png]]',
			'',
			'# Summary',
			'',
		].join('\n');
		handler.app.vault = {
			read: jest.fn(async () => content),
			modify: jest.fn(async (_f: TFile, next: string) => { content = next; }),
			process: jest.fn(async (_f: TFile, fn: (c: string) => string) => { content = fn(content); return content; }),
			adapter: { getFullPath: (p: string) => `/vault/${p}` },
		};
		handler.app.fileManager = { trashFile: jest.fn().mockResolvedValue(undefined) };
		handler.app.metadataCache = {
			getFirstLinkpathDest: jest.fn().mockImplementation((link: string) => ({ path: `Media/${link}`, stat: { mtime: 1 } })),
		};
		handler.copilotClient.analyzeImageWithCLI = jest.fn().mockImplementation(async (path: string) =>
			path.endsWith('SCR-1.png') ? 'Alice Example, Bob Example' : "I'm sorry, I can't see an image.");

		await handler.processAttendees(file, content);

		const attendees = getSection(content, 'Attendees');
		expect(attendees).toContain('Alice Example');
		expect(attendees).toContain('Bob Example');
		expect(attendees).toContain('![[SCR-2.png]]');
		expect(attendees).not.toContain('![[SCR-1.png]]');
		expect(handler.app.fileManager.trashFile).toHaveBeenCalledTimes(1);
		expect(handler.app.fileManager.trashFile).toHaveBeenCalledWith({ path: 'Media/SCR-1.png', stat: { mtime: 1 } });
	});

	test('peeking at screenshots and then processing attendees uses one vision call per screenshot', async () => {
		const handler = buildHandler();
		const file = makeFile('Peek Then Process');
		handler.app.vault = { adapter: { getFullPath: (p: string) => `/vault/${p}` } };
		handler.app.metadataCache = {
			getFirstLinkpathDest: jest.fn().mockImplementation((link: string) => ({ path: `Media/${link}`, stat: { mtime: 1 } })),
		};
		handler.copilotClient.analyzeImageWithCLI = jest.fn().mockResolvedValue('Alice Example, Bob Example');
		const content = '# Attendees\n\n![[SCR-1.png]]\n';

		const [peeked, read] = await Promise.all([
			handler.peekScreenshotAttendees(file, content),
			handler.readScreenshots(file, ['SCR-1.png']),
		]);

		expect(peeked).toEqual(['Alice Example', 'Bob Example']);
		expect(read).toEqual({ names: ['Alice Example', 'Bob Example'], processed: ['SCR-1.png'] });
		expect(handler.copilotClient.analyzeImageWithCLI).toHaveBeenCalledTimes(1);
	});

	test.each([
		['Barnstable Smith, Terrell Jones', false],
		['Ann Table, Rob Errorson', false],
		["I'm sorry, but I can't see any image in your message.", true],
		['Error: request failed', true],
		['', true],
	])('vision failure check for %j is %s', (response, failed) => {
		expect(buildHandler().isScreenshotVisionFailure(response)).toBe(failed);
	});
});
