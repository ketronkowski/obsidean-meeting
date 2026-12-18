/**
 * Regression tests for notes being overwritten with a stale copy:
 *  - The standup JIRA checkbox step used the note as read BEFORE processing, so
 *    saving the checkboxes wiped the new summary, expanded transcript and attendees.
 *  - Summary steps (meeting, email, daily note) saved the note as read before a
 *    30–90 s Copilot call, losing anything typed in the meantime.
 * Also covers: one Copilot call for the Teams-summary + transcript case, keeping an
 * existing summary on re-run, and `$` patterns in transcript text.
 */
import { App, TFile } from 'obsidian';
import { MeetingProcessorSettings } from '../ui/settings-tab';
import { CopilotClientManager } from '../copilot-client';
import { SkillLoader } from '../skill-loader';
import { StatusBarManager } from '../ui/status-bar';
import { StandupMeetingHandler } from '../handlers/standup';
import { GeneralMeetingHandler } from '../handlers/general';
import { EmailChainHandler } from '../handlers/email';
import { DailySummaryHandler } from '../handlers/daily-summary';
import { getSection } from '../section-utils';

const fakeApp = {} as App;
const statusBar = () => new StatusBarManager({ setText: () => {}, style: {} } as unknown as HTMLElement);
const settings = {
	macWhisperTranscriptsDir: '',
	voiceServiceEnabled: false,
	autoCreateProfiles: false,
	autoCleanTranscript: false,
	meetingsFolder: 'Meetings',
	notesFolder: 'Notes',
	peopleFolder: 'People',
} as unknown as MeetingProcessorSettings;

function file(basename: string): TFile {
	const f = new TFile();
	(f as any).basename = basename;
	(f as any).path = `Meetings/${basename}.md`;
	return f;
}

/** A vault whose note can be edited "by the user" while a Copilot call is running. */
function liveVault(initial: string) {
	const state = { content: initial };
	const vault = {
		read: jest.fn(async () => state.content),
		cachedRead: jest.fn(async () => state.content),
		modify: jest.fn(async (_f: TFile, next: string) => { state.content = next; }),
		process: jest.fn(async (_f: TFile, fn: (c: string) => string) => (state.content = fn(state.content))),
		getMarkdownFiles: jest.fn(() => []),
	};
	return { state, vault };
}

function skillLoader(): SkillLoader {
	return {
		getSkill: () => ({ purpose: '', sections: new Map([['Output Format', 'Bullets']]) }),
	} as unknown as SkillLoader;
}

describe('standup JIRA checkboxes', () => {
	test('are saved onto the processed note, not the copy read before processing', async () => {
		const handler = new StandupMeetingHandler(fakeApp, settings, new CopilotClientManager(fakeApp, settings), skillLoader(), statusBar()) as any;
		const before = [
			'# Attendees', '', '# JIRA', '',
			'- [ ] 🐛 🔵 [GLCP-1](https://example/GLCP-1) - Fix login', '',
			'# Copilot Summary', '', 'We talked about GLCP-1 and it is nearly done.', '',
			'# Transcript', '', '![[standup.whisper]]', '',
			'# Summary', '',
		].join('\n');
		const { state, vault } = liveVault(before);
		handler.app = { vault };
		handler.processAttendees = jest.fn(async () => { state.content = state.content.replace('# Attendees\n', '# Attendees\n\n- [[Alice Example]]\n'); });
		handler.expandTranscriptEmbed = jest.fn(async () => { state.content = state.content.replace('![[standup.whisper]]', '[Alice Example]\nI fixed the login bug.'); });
		handler.resolveSpeakers = jest.fn();
		handler.generateSummary = jest.fn(async () => { state.content = state.content.replace('# Summary\n', '# Summary\n\nLogin fix done (GLCP-1).\n'); });

		await handler.processPostMeeting(file('2026-12-18 - Green Standup'), '214');

		expect(state.content).toContain('- [x] 🐛 🔵 [GLCP-1]');
		expect(state.content).toContain('[[Alice Example]]');
		expect(state.content).toContain('I fixed the login bug.');
		expect(getSection(state.content, 'Summary')).toBe('Login fix done (GLCP-1).');
	});
});

describe('meeting summary', () => {
	function handlerWith(sendPrompt: jest.Mock) {
		const copilot = { sendPrompt } as unknown as CopilotClientManager;
		return new GeneralMeetingHandler(fakeApp, settings, copilot, skillLoader(), statusBar()) as any;
	}

	test('keeps text typed into the note while Copilot was working', async () => {
		const { state, vault } = liveVault('# Notes\n\nmy notes\n\n# Transcript\n\n[Alice]\nHello there, this is the meeting.\n');
		const sendPrompt = jest.fn(async () => {
			state.content = state.content.replace('my notes', 'my notes\n- typed during the summary');
			return 'Summary text';
		});
		const handler = handlerWith(sendPrompt);
		handler.app = { vault };

		await handler.generateSummary(file('2026-12-18 - Sync'));

		expect(state.content).toContain('- typed during the summary');
		expect(getSection(state.content, 'Summary')).toBe('Summary text');
	});

	test('uses one Copilot call when both a Teams summary and a transcript exist', async () => {
		const teams = 'Teams summary: the team agreed to ship the release on Friday after QA signs off on it.';
		const { state, vault } = liveVault(`# Copilot Summary\n\n${teams}\n\n# Transcript\n\n[Alice]\nShip it Friday once QA is happy.\n`);
		const sendPrompt = jest.fn(async () => 'Unified summary');
		const handler = handlerWith(sendPrompt);
		handler.app = { vault };

		await handler.generateSummary(file('2026-12-18 - Release'));

		expect(sendPrompt).toHaveBeenCalledTimes(1);
		const prompt = (sendPrompt.mock.calls[0] as unknown[])[0] as string;
		expect(prompt).toContain(teams);
		expect(prompt).toContain('Ship it Friday once QA is happy.');
		expect(getSection(state.content, 'Summary')).toBe('Unified summary');
	});

	test('is kept, not regenerated, when the note already has one', async () => {
		const { state, vault } = liveVault('# Summary\n\nMy hand-edited summary of the meeting.\n\n# Transcript\n\n[Alice]\nHello there, this is the meeting.\n');
		const sendPrompt = jest.fn();
		const handler = handlerWith(sendPrompt);
		handler.app = { vault };

		await handler.generateSummary(file('2026-12-18 - Sync'));

		expect(sendPrompt).not.toHaveBeenCalled();
		expect(getSection(state.content, 'Summary')).toBe('My hand-edited summary of the meeting.');
	});
});

describe('transcript text with $ patterns', () => {
	test('is written verbatim', async () => {
		const handler = new GeneralMeetingHandler(fakeApp, settings, new CopilotClientManager(fakeApp, settings), skillLoader(), statusBar()) as any;
		const { state, vault } = liveVault("# Transcript\n\n[Alice]\nIt costs $& and $' and $$5 total.\n\n# Summary\n");
		handler.app = { vault };
		await handler.cleanTranscript(file('2026-12-18 - Pricing'));
		expect(state.content).toContain("$& and $' and $$5 total.");
	});
});

describe('email chain', () => {
	test('keeps edits made while Copilot ran and creates profiles in parallel', async () => {
		const chain = ['**From:** Doe, Jane <jane.doe@hpe.com>', '**To:** Roe, Rick <rick.roe@hpe.com>; Poe, Pat <pat.poe@hpe.com>'].join('\n');
		const { state, vault } = liveVault(`---\ntags: note\n---\n# Participants\n\n\n# Summary\n\n\n# My notes\n\nstart\n\n# Email Chain\n\n${chain}\n`);
		let running = 0;
		let maxRunning = 0;
		const sendPrompt = jest.fn(async (prompt: string) => {
			running++;
			maxRunning = Math.max(maxRunning, running);
			await new Promise(resolve => setTimeout(resolve, 5));
			running--;
			if (prompt.includes('summarize')) state.content = state.content.replace('start', 'start\nedited meanwhile');
			return prompt.includes('summarize') ? 'Email summary' : 'Profile body';
		});
		const app = { vault, metadataCache: { getFileCache: () => null } } as any;
		const handler = new EmailChainHandler(app, settings, { sendPrompt } as any, skillLoader(), statusBar()) as any;
		handler.peopleManager = {
			findProfile: jest.fn(async (name: string) => ({ exists: false, displayName: name })),
			createProfileWithBody: jest.fn(async (name: string) => ({ exists: false, displayName: name })),
			generateLink: (p: { displayName: string }) => p.displayName,
		};

		await handler.process(file('Thread'));

		expect(maxRunning).toBeGreaterThan(1);
		expect(state.content).toContain('edited meanwhile');
		expect(getSection(state.content, 'Summary')).toBe('Email summary');
		expect(getSection(state.content, 'Participants')).toContain('Doe, Jane');
	});
});

describe('daily summary', () => {
	test('keeps text typed into the daily note while Copilot was working', async () => {
		const { state, vault } = liveVault('# 2026-12-18\n\n## Short Conversations and Notes\n\n- chat with Bob\n');
		const sendPrompt = jest.fn(async () => {
			state.content += '- typed while waiting\n';
			return '### Highlights\n- Busy day';
		});
		const handler = new DailySummaryHandler({ vault } as any, settings, { sendPrompt } as any, skillLoader(), statusBar());

		await handler.process(file('2026-12-18'));

		expect(state.content).toContain('- typed while waiting');
		expect(state.content).toContain('## Daily Summary');
	});
});
