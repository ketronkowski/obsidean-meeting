import { App, Notice, TFile } from 'obsidian';
import { MeetingProcessorSettings } from '../ui/settings-tab';
import { CopilotCancelledError, CopilotClientManager } from '../copilot-client';
import { SkillLoader } from '../skill-loader';
import { StatusBarManager } from '../ui/status-bar';
import { PeopleManager } from '../people-manager';
import { parseEmailParticipants } from '../email-parser';
import { cleanCopilotOutput } from '../output-cleaner';
import { getSection, isSectionEmpty, replaceSection } from '../section-utils';

export class EmailChainHandler {
	private app: App;
	private settings: MeetingProcessorSettings;
	private copilotClient: CopilotClientManager;
	private skillLoader: SkillLoader;
	private statusBar: StatusBarManager;
	private peopleManager: PeopleManager;

	constructor(
		app: App,
		settings: MeetingProcessorSettings,
		copilotClient: CopilotClientManager,
		skillLoader: SkillLoader,
		statusBar: StatusBarManager,
	) {
		this.app = app;
		this.settings = settings;
		this.copilotClient = copilotClient;
		this.skillLoader = skillLoader;
		this.statusBar = statusBar;
		this.peopleManager = new PeopleManager(app, settings);
	}

	async process(file: TFile): Promise<void> {
		console.log(`[EmailChainHandler] Processing: ${file.basename}`);

		const content = await this.app.vault.read(file);
		const emailChainContent = this.extractSection(content, 'Email Chain');

		if (!emailChainContent) {
			new Notice('No Email Chain section content found');
			return;
		}

		// Participants and summary don't depend on each other, so they run in parallel.
		const work: Promise<void>[] = [];

		// Participants — skip if already populated
		if (this.isSectionEmpty(content, 'Participants')) {
			this.statusBar.show('Extracting email participants…', 0);
			work.push(this.processParticipants(file, emailChainContent));
		} else {
			console.log('[EmailChainHandler] Participants already populated, skipping');
		}

		// Summary — skip if already populated
		if (this.isSectionEmpty(content, 'Summary')) {
			this.statusBar.show('Generating email summary…', 0);
			work.push(this.processSummary(file, emailChainContent));
		} else {
			console.log('[EmailChainHandler] Summary already populated, skipping');
		}

		await Promise.all(work);

		this.statusBar.show('Email chain processed', 3000);
		new Notice('Email chain processing complete!');
	}

	// ---------------------------------------------------------------------------
	// Participants
	// ---------------------------------------------------------------------------

	private async processParticipants(file: TFile, emailChainContent: string): Promise<void> {
		const participants = parseEmailParticipants(emailChainContent);
		console.log(`[EmailChainHandler] Found ${participants.length} HPE participants`);

		if (participants.length === 0) {
			console.warn('[EmailChainHandler] No HPE participants parsed from email headers');
			return;
		}

		// New profiles each need a Copilot call; run a few at a time instead of one by one.
		const links = await mapWithConcurrency(participants, PROFILE_CONCURRENCY, async p => {
			try {
				// Check for existing profile first
				let profile = await this.peopleManager.findProfile(p.mailboxName);

				if (!profile.exists) {
					console.log(`[EmailChainHandler] Creating profile for: ${p.displayName}`);
					const body = await this.generatePersonProfile(p.displayName, p.email, emailChainContent);
					profile = await this.peopleManager.createProfileWithBody(p.mailboxName, p.email, body);
				} else {
					console.log(`[EmailChainHandler] Found existing profile for: ${p.displayName}`);
				}

				return `- ${this.peopleManager.generateLink(profile)}`;
			} catch (err) {
				if (err instanceof CopilotCancelledError) throw err;
				console.error(`[EmailChainHandler] Error processing participant ${p.displayName}:`, err);
				// Fall back to plain text if profile creation fails
				return `- ${p.displayName}`;
			}
		});

		const newBody = links.join('\n');
		// Write into the note as it is now, so edits made while Copilot ran are kept.
		await this.app.vault.process(file, current =>
			this.isSectionEmpty(current, 'Participants') ? this.replaceSection(current, 'Participants', newBody) : current);
		console.log(`[EmailChainHandler] Participants section updated with ${links.length} entries`);
	}

	/**
	 * Ask Copilot to infer role/context for a person from the email thread.
	 * Returns markdown text to insert below the frontmatter in their People profile.
	 */
	private async generatePersonProfile(
		displayName: string,
		email: string,
		emailContext: string,
	): Promise<string> {
		const contextSnippet = emailContext.slice(0, 3000);
		const prompt =
			`Given the following HPE email thread, write a brief People profile for ${displayName} (${email}). ` +
			`Infer their role, team, or relevant context from the thread if possible. ` +
			`Output ONLY the markdown body text (no frontmatter, no headings, 1-3 sentences max).\n\n` +
			`Email thread:\n${contextSnippet}`;

		try {
			const raw = await this.copilotClient.sendPrompt(
				prompt, undefined, `Generating profile for ${displayName}…`
			);
			return cleanCopilotOutput(raw).trim();
		} catch (err) {
			if (err instanceof CopilotCancelledError) throw err;
			console.warn(`[EmailChainHandler] Copilot profile generation failed for ${displayName}:`, err);
			return '';
		}
	}

	// ---------------------------------------------------------------------------
	// Summary
	// ---------------------------------------------------------------------------

	private async processSummary(file: TFile, emailChainContent: string): Promise<void> {
		const skill = this.skillLoader.getSkill('email-summary');
		if (!skill) {
			console.warn('[EmailChainHandler] email-summary skill not found, using fallback prompt');
		}

		const outputFormat = skill?.sections.get('Output Format') ?? '';
		const styleGuidelines = skill?.sections.get('Style Guidelines') ?? '';

		const prompt =
			`You are an email summarization assistant. Analyze the following email thread and produce a concise structured summary.\n\n` +
			`${outputFormat}\n\n` +
			`${styleGuidelines}\n\n` +
			`Email thread to summarize:\n\n${emailChainContent}`;

		try {
			const raw = await this.copilotClient.sendPrompt(
				prompt, undefined, 'Generating email summary…'
			);
			const summary = cleanCopilotOutput(raw);

			await this.app.vault.process(file, current =>
				this.isSectionEmpty(current, 'Summary') ? this.replaceSection(current, 'Summary', summary) : current);
			console.log('[EmailChainHandler] Summary section updated');
		} catch (err) {
			console.error('[EmailChainHandler] Error generating summary:', err);
			throw err;
		}
	}

	// ---------------------------------------------------------------------------
	// Section utilities
	// ---------------------------------------------------------------------------

	extractSection(content: string, heading: string): string {
		return getSection(content, heading);
	}

	isSectionEmpty(content: string, heading: string): boolean {
		return isSectionEmpty(content, heading);
	}

	replaceSection(content: string, heading: string, newBody: string): string {
		return replaceSection(content, heading, newBody);
	}
}

const PROFILE_CONCURRENCY = 3;

/** Like Promise.all(items.map(fn)), but with at most `limit` calls running at once. Keeps order. */
async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await fn(items[index]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}
