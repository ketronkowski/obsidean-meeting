import { App, Notice, TFile } from 'obsidian';
import { MeetingProcessorSettings } from '../ui/settings-tab';
import { CopilotClientManager } from '../copilot-client';
import { SkillLoader } from '../skill-loader';
import { TranscriptDetector } from '../transcript';
import { PeopleManager, isValidPersonName } from '../people-manager';
import { StatusBarManager } from '../ui/status-bar';
import { SpeakerAttributionModal } from '../ui/speaker-attribution-modal';
import { VoiceSpeakerResolver } from '../voice-speaker-resolver';
import {
	extractSpeakerProfiles,
	extractAttendeeLinks,
	autoDetectMappings,
	computeBestGuesses,
	rewriteTranscript,
	extractTranscriptText,
	countDistinctSpeakerLabels,
} from '../speaker-resolver';
import { cleanCopilotOutput } from '../output-cleaner';
import { CopilotCancelledError } from '../copilot-client';
import { getSection, replaceSection, upsertSection } from '../section-utils';
import * as mammoth from 'mammoth';
import { readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { embedTarget, findVaultFile, readWhisperMetadata, readWhisperMetadataFile } from '../vault-files';
import { findWhisperExports, whisperExportDirectories } from '../transcript/whisper-exports';
import { WhisperExportModal } from '../ui/whisper-export-modal';

export abstract class BaseMeetingHandler {
	protected app: App;
	protected settings: MeetingProcessorSettings;
	protected copilotClient: CopilotClientManager;
	protected skillLoader: SkillLoader;
	protected transcriptDetector: TranscriptDetector;
	protected peopleManager: PeopleManager;
	protected statusBar: StatusBarManager;
	protected voiceResolver: VoiceSpeakerResolver;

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
		this.transcriptDetector = new TranscriptDetector();
		this.peopleManager = new PeopleManager(app, settings);
		this.statusBar = statusBar;
		this.voiceResolver = new VoiceSpeakerResolver(app, settings, statusBar);
	}

	protected async selectWhisperExport(file: TFile): Promise<boolean> {
		const original = getSection(await this.app.vault.read(file), 'Transcript');
		if (original.trim()) return false;
		const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
		const { paths, automatic } = await findWhisperExports(
			whisperExportDirectories(this.settings.macWhisperTranscriptsDir ?? ''),
			file.basename,
			typeof frontmatter?.start === 'string' ? frontmatter.start : undefined,
			typeof frontmatter?.end === 'string' ? frontmatter.end : undefined,
		);
		if (!paths.length) return false;

		let selected: string | null = null;
		if (automatic && !/[\]\r\n]/.test(automatic) && await this.hasReadableWhisperTranscript(automatic)) {
			console.log('[selectWhisperExport] Auto-selected the only export recorded during the meeting:', automatic);
			selected = automatic;
		} else {
			this.statusBar.show('Waiting for transcript selection...', 0);
			selected = await new Promise<string | null>(resolve => new WhisperExportModal(this.app, file.basename, paths, resolve).open());
			if (!selected) return false;
			if (!paths.includes(selected) || /[\]\r\n]/.test(selected)) {
				throw new Error('The selected transcript path cannot be embedded.');
			}
			if (!await this.hasReadableWhisperTranscript(selected)) {
				throw new Error('The selected MacWhisper export has no readable transcript.');
			}
		}
		await this.app.vault.process(file, content => {
			if (getSection(content, 'Transcript') !== original) {
				throw new Error('The transcript section changed while the picker was open. Run Process Meeting again.');
			}
			return upsertSection(content, 'Transcript', `![[${selected}]]`);
		});
		return true;
	}

	private async hasReadableWhisperTranscript(path: string): Promise<boolean> {
		const metadata = await this.resolveTranscriptContent(path, true);
		return !!metadata && !!this.transcriptDetector.detectAndClean(metadata).cleaned.trim();
	}

	protected async expandTranscriptEmbed(file: TFile): Promise<void> {
		const content = await this.app.vault.read(file);
		const rawTranscript = extractTranscriptText(content);

		if (!rawTranscript) {
			const fallback = await this.resolveNonEmbedTranscript(file, content, rawTranscript);
			if (!fallback) {
				console.log('[expandTranscriptEmbed] No transcript section found');
				return;
			}
			await this.writeExpandedTranscript(file, content, fallback.sourceRef, fallback.text, true);
			return;
		}

		const isEmbed = rawTranscript.length < 300 && (
			rawTranscript.includes('![[') ||
			rawTranscript.includes('.txt') ||
			rawTranscript.includes('.docx') ||
			rawTranscript.includes('.json') ||
			rawTranscript.includes('.whisper')
		);

		if (!isEmbed) {
			const fallback = await this.resolveNonEmbedTranscript(file, content, rawTranscript);
			if (!fallback) {
				console.log('[expandTranscriptEmbed] Transcript is already inline text, skipping');
				return;
			}
			await this.writeExpandedTranscript(file, content, fallback.sourceRef, fallback.text, true);
			return;
		}

		console.log('[expandTranscriptEmbed] Expanding embed:', rawTranscript.trim());
		const resolved = await this.resolveTranscriptContent(rawTranscript);
		if (!resolved || resolved.length < 20) {
			console.warn('[expandTranscriptEmbed] Could not resolve embed content, leaving as-is');
			return;
		}

		await this.writeExpandedTranscript(file, content, rawTranscript, resolved, false);
	}

	protected async resolveSpeakers(file: TFile): Promise<void> {
		console.log('[resolveSpeakers] Starting...');

		const content = await this.app.vault.read(file);
		const rawTranscript = extractTranscriptText(content);

		console.log('[resolveSpeakers] Raw transcript section length:', rawTranscript.length, '— preview:', rawTranscript.substring(0, 80));

		if (!rawTranscript) {
			console.log('[resolveSpeakers] No transcript section found, skipping');
			return;
		}

		if (this.shouldSkipSpeakerResolution(rawTranscript)) {
			console.log('[resolveSpeakers] Speaker resolution skipped for this transcript');
			return;
		}

		const transcriptText = await this.resolveTranscriptContent(rawTranscript);
		if (!transcriptText) {
			console.warn('[resolveSpeakers] Could not resolve transcript content, skipping');
			return;
		}

		console.log('[resolveSpeakers] Resolved transcript length:', transcriptText.length);

		if (!/\[Speaker \d+\]/i.test(transcriptText)) {
			console.log('[resolveSpeakers] No [Speaker N] labels found in transcript, skipping');
			return;
		}

		const attendees = extractAttendeeLinks(content);
		console.log('[resolveSpeakers] Attendees found:', attendees.map(a => a.displayName));

		const vaultPeople = this.peopleManager.getAllPeople();
		const attendeeNames = new Set(attendees.map(a => a.displayName.toLowerCase()));
		const allCandidates = [
			...attendees,
			...vaultPeople.filter(p => !attendeeNames.has(p.displayName.toLowerCase())),
		];

		const extraCandidates = await this.getAdditionalSpeakerCandidates(allCandidates);
		for (const candidate of extraCandidates) {
			if (!allCandidates.some(existing => existing.displayName.toLowerCase() === candidate.displayName.toLowerCase())) {
				allCandidates.push(candidate);
			}
		}

		console.log('[resolveSpeakers] All candidates for modal:', allCandidates.length);

		if (allCandidates.length === 0) {
			console.log('[resolveSpeakers] No candidates found, skipping');
			return;
		}

		const profiles = extractSpeakerProfiles(transcriptText);
		console.log('[resolveSpeakers] Speaker profiles extracted:', profiles.map(p => `${p.speakerId}(${p.lineCount} lines)`));

		if (profiles.length === 0) {
			console.log('[resolveSpeakers] No speaker profiles extracted, skipping');
			return;
		}

		const autoMappings = autoDetectMappings(profiles, allCandidates);
		const resolvedIds = new Set(autoMappings.map(m => m.speakerId));
		const unresolvedProfiles = profiles.filter(p => !resolvedIds.has(p.speakerId));
		const bestGuesses = computeBestGuesses(unresolvedProfiles, allCandidates);

		console.log('[resolveSpeakers] Auto-detected mappings:', autoMappings.map(m => `${m.speakerId} → ${m.attendeeName} (${Math.round(m.confidence * 100)}%)`));
		console.log('[resolveSpeakers] Unresolved speakers:', unresolvedProfiles.map(p => p.speakerId));
		console.log('[resolveSpeakers] Opening SpeakerAttributionModal...');

		const finalMappings = await new Promise<typeof autoMappings>((resolve) => {
			new SpeakerAttributionModal(
				this.app,
				unresolvedProfiles,
				autoMappings,
				allCandidates,
				bestGuesses,
				resolve,
			).open();
		});

		console.log('[resolveSpeakers] Modal closed, final mappings:', finalMappings.map(m => `${m.speakerId} → ${m.attendeeName}`));

		if (finalMappings.length === 0) {
			console.log('[resolveSpeakers] No mappings to apply');
			return;
		}

		const isEmbed = rawTranscript.includes('![[') || (rawTranscript.length < 300 && (rawTranscript.includes('.txt') || rawTranscript.includes('.json')));
		let rewrittenTranscript = transcriptText;
		for (const mapping of finalMappings) {
			const pattern = new RegExp(`\\[${mapping.speakerId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]`, 'g');
			rewrittenTranscript = rewrittenTranscript.replace(pattern, () => `[${mapping.attendeeName}]`);
		}

		let updatedContent: string;
		if (isEmbed) {
			updatedContent = content.replace(
				/# Transcript\s*\n[\s\S]*?(?=\n# [^#]|$)/,
				() => `# Transcript\n\n${rewrittenTranscript}\n\n`,
			);
			console.log('[resolveSpeakers] Expanded embed to inline transcript with speaker names');
		} else {
			updatedContent = rewriteTranscript(content, finalMappings);
		}

		if (updatedContent !== content) {
			await this.app.vault.modify(file, updatedContent);
			console.log(`[resolveSpeakers] Applied ${finalMappings.length} speaker mappings to transcript`);
		} else {
			console.log('[resolveSpeakers] No changes made (content unchanged)');
		}
	}

	/**
	 * Safety net for the "everyone got merged into one speaker" failure mode: some
	 * transcription engines (e.g. Apple's native/on-device speech engine used by
	 * MacWhisper) don't diarize multiple speakers at all — they produce a single voice
	 * stream and pre-label it with a real name (often the recording device's owner)
	 * instead of a generic "Speaker N" placeholder. Downstream tooling (our cleaners,
	 * and the whisper-speaker-id voice-matching daemon, which intentionally skips
	 * already-named speakers) then has nothing to disambiguate, and no error is ever
	 * raised — the note just silently ends up with the whole meeting attributed to one
	 * person. Warn the user so this doesn't go unnoticed.
	 */
	protected async warnIfSpeakerCountMismatch(file: TFile): Promise<void> {
		const content = await this.app.vault.read(file);
		const transcript = getSection(content, 'Transcript');
		if (!transcript || transcript.length < 20) return;

		const attendees = extractAttendeeLinks(content);
		if (attendees.length <= 1) return; // nothing to mismatch against

		const speakerCount = countDistinctSpeakerLabels(transcript);

		if (speakerCount === 1) {
			console.warn(
				`[warnIfSpeakerCountMismatch] Transcript has only 1 distinct speaker label but ` +
				`${attendees.length} attendees are listed — the recording likely wasn't diarized ` +
				`(check the MacWhisper transcription engine/model and audio capture settings).`
			);
			new Notice(
				`⚠️ Transcript for "${file.basename}" has only 1 speaker but ${attendees.length} attendees were listed. ` +
				`The recording may not have been diarized (check MacWhisper's transcription engine) — review the transcript before trusting the summary.`,
				10000,
			);
		}
	}

	protected hasCopilotSummary(content: string): boolean {
		const summaryContent = getSection(content, 'Copilot Summary');
		if (!summaryContent || summaryContent.startsWith('#')) return false;

		const normalized = this.shouldStripDisclaimerForCopilotSummaryCheck()
			? this.stripCopilotDisclaimers(summaryContent)
			: summaryContent;

		return normalized.length >= this.getCopilotSummaryMinLength();
	}

	/** Read-only: names from the Attendees screenshots (cached, so a later processAttendees reuses them). */
	protected async peekScreenshotAttendees(file: TFile, content: string): Promise<string[]> {
		const screenshots = this.extractScreenshotReferences(getSection(content, 'Attendees'));
		if (screenshots.length === 0) return [];
		return this.extractFromScreenshots(file, screenshots);
	}

	protected async processAttendees(file: TFile, content: string): Promise<void> {
		console.log('Processing attendees...');

		const currentContent = await this.getAttendeeProcessingContent(file, content);
		const attendeesContent = getSection(currentContent, 'Attendees');
		const screenshots = this.extractScreenshotReferences(attendeesContent);
		const hasExistingWikiLinks = this.shouldSkipAttendeeProcessing(attendeesContent);

		// Only skip entirely when there's nothing new to look at — existing wiki-links
		// with no screenshots present means this section was already processed. If
		// screenshots ARE present, keep going even when wiki-links already exist: large
		// meetings can have several screenshots added over time, and each one should be
		// considered (merged into, not replacing, whatever attendees are already listed).
		if (hasExistingWikiLinks && screenshots.length === 0) {
			console.log('Attendees section already has wiki-links and no screenshots — skipping attendee processing');
			return;
		}

		let extractedNames: string[] = [];
		let readScreenshots: string[] = [];

		if (screenshots.length > 0) {
			console.log(`Found ${screenshots.length} screenshots for attendee extraction`);
			const result = await this.readScreenshots(file, screenshots);
			extractedNames = result.names;
			readScreenshots = result.processed;
		}

		extractedNames = await this.mergeSupplementalAttendees(file, currentContent, extractedNames);

		// Content-extraction fallback only makes sense when nothing is already listed —
		// if wiki-linked attendees already exist, re-scanning the whole note's content
		// would just reintroduce noise instead of complementing the existing list.
		if (extractedNames.length === 0 && !hasExistingWikiLinks) {
			console.log('Falling back to content extraction');
			extractedNames = await this.extractFromContent(currentContent);
		}

		// Merge newly extracted names with whatever attendees are already wiki-linked in
		// the section, deduping case-insensitively so re-running this doesn't double up.
		const existingNames = this.extractExistingAttendeeNames(attendeesContent);
		const mergedNames = this.dedupeNames([...existingNames, ...extractedNames]);

		if (mergedNames.length > 0) {
			console.log(`Extracted ${mergedNames.length} attendees (existing + new):`, mergedNames);
			await this.updateAttendeesSection(file, mergedNames);
			// Only screenshots whose names were actually read are removed. A screenshot
			// vision could not read keeps its file AND its embed, so nothing is lost and
			// the next run can try it again.
			const unread = screenshots.filter(s => !readScreenshots.includes(s));
			if (unread.length > 0) await this.restoreScreenshotEmbeds(file, unread);
			if (readScreenshots.length > 0) {
				await this.deleteScreenshotFiles(file, readScreenshots);
			}
		} else {
			console.log('No attendees extracted');
		}
	}

	/**
	 * Re-add embeds for screenshots that could not be read, after the Attendees
	 * section was rewritten (which drops every screenshot embed).
	 */
	private async restoreScreenshotEmbeds(file: TFile, screenshots: string[]): Promise<void> {
		await this.app.vault.process(file, current => {
			const body = getSection(current, 'Attendees');
			const missing = screenshots.filter(s => !body.includes(`![[${s}]]`));
			if (missing.length === 0) return current;
			const embeds = missing.map(s => `![[${s}]]`).join('\n');
			return upsertSection(current, 'Attendees', body ? `${body}\n\n${embeds}` : embeds);
		});
		new Notice(`Could not read ${screenshots.length} attendee screenshot${screenshots.length === 1 ? '' : 's'}; ${screenshots.length === 1 ? 'it was' : 'they were'} kept in the note.`, 8000);
	}

	/**
	 * Parses the display names already wiki-linked in the Attendees section
	 * (e.g. `- [[Last, First|First Last]]` -> "First Last", `- [[Some Name]]` ->
	 * "Some Name"), skipping image embeds (`![[...]]`). Used to merge newly
	 * screenshot-extracted attendees into an already-populated section instead
	 * of clobbering it.
	 */
	protected extractExistingAttendeeNames(attendeesContent: string): string[] {
		const names: string[] = [];
		const linkPattern = /(?<!!)\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;
		let match;
		while ((match = linkPattern.exec(attendeesContent)) !== null) {
			const display = (match[2] || match[1]).trim();
			if (display) names.push(display);
		}
		return names;
	}

	/**
	 * Case-insensitive dedupe that preserves first-seen casing/order.
	 */
	protected dedupeNames(names: string[]): string[] {
		const seen = new Set<string>();
		const result: string[] = [];
		for (const raw of names) {
			const name = raw.trim();
			const key = name.toLowerCase();
			if (name && !seen.has(key)) {
				seen.add(key);
				result.push(name);
			}
		}
		return result;
	}

	/**
	 * Moves screenshot attachments whose names were extracted to the trash (respecting
	 * the user's "Deleted files" setting, so they can be recovered).
	 */
	protected async deleteScreenshotFiles(file: TFile, screenshots: string[]): Promise<void> {
		for (const screenshot of screenshots) {
			try {
				const imageFile = this.app.metadataCache.getFirstLinkpathDest(screenshot, file.path);
				if (imageFile) {
					await this.app.fileManager.trashFile(imageFile);
					console.log(`Trashed processed screenshot: ${imageFile.path}`);
				}
			} catch (error) {
				console.error(`Error deleting screenshot ${screenshot}:`, error);
			}
		}
	}

	/**
	 * Vision reads, shared across one plugin session and keyed by image path +
	 * modification time. Standup processing peeks at screenshots (to seed the voice
	 * modal) and then processes attendees; with this cache the second pass reuses the
	 * first one's result instead of spending another Copilot vision call.
	 */
	private screenshotReads = new Map<string, Promise<string[] | null>>();

	/** Names from all screenshots that could be read, and which screenshots those were. */
	protected async readScreenshots(file: TFile, screenshots: string[]): Promise<{ names: string[]; processed: string[] }> {
		const names = new Set<string>();
		const processed: string[] = [];
		for (const screenshot of screenshots) {
			const result = await this.readScreenshot(file, screenshot);
			if (!result) continue;
			processed.push(screenshot);
			result.forEach(name => names.add(name));
		}
		if (screenshots.length > 0 && processed.length === 0) {
			console.log('Vision extraction failed or returned no names for every screenshot');
		}
		return { names: Array.from(names), processed };
	}

	protected async extractFromScreenshots(file: TFile, screenshots: string[]): Promise<string[]> {
		return (await this.readScreenshots(file, screenshots)).names;
	}

	private readScreenshot(file: TFile, screenshot: string): Promise<string[] | null> {
		const image = this.app.metadataCache.getFirstLinkpathDest(screenshot, file.path);
		if (!image) {
			console.warn(`Screenshot not found: ${screenshot}`);
			return Promise.resolve(null);
		}
		const key = `${image.path}:${image.stat?.mtime ?? ''}`;
		let read = this.screenshotReads.get(key);
		if (!read) {
			read = this.visionReadScreenshot(image, screenshot).then(result => {
				// Failures are not cached so a later run can retry.
				if (!result) this.screenshotReads.delete(key);
				return result;
			});
			this.screenshotReads.set(key, read);
		}
		return read;
	}

	/** One vision call for one screenshot. Returns null when no names could be read. */
	private async visionReadScreenshot(image: TFile, screenshot: string): Promise<string[] | null> {
		try {
			console.log(`Processing screenshot: ${screenshot}`);
			const fullPath = (this.app.vault.adapter as any).getFullPath(image.path);
			const prompt = 'Extract all participant names from this Microsoft Teams meeting screenshot. Output ONLY a comma-separated list of full names like: "First Last, First Last". No other text or explanation. If there are no names, output NO_NAMES_FOUND.';
			const response = await this.copilotClient.analyzeImageWithCLI(fullPath, prompt, 'Analyzing attendee screenshot…');
			console.log('Vision response:', response);

			if (this.isScreenshotVisionFailure(response)) {
				console.warn(`Vision could not read ${screenshot}`);
				return null;
			}

			let namesList = response.trim();
			if (namesList.includes('\n')) {
				const lines = namesList.split('\n').map(l => l.trim()).filter(l => l.length > 0);
				const namesLine = lines.find(l => l.includes(',') && !l.includes(':') && l.split(',').length > 1);
				if (namesLine) {
					namesList = namesLine;
				}
			}

			if (!namesList || namesList.includes('NO_NAMES_FOUND')) return null;
			const names = this.parseScreenshotNames(namesList);
			console.log(`Extracted ${names.length} names from ${screenshot}:`, names);
			return names.length > 0 ? names : null;
		} catch (error) {
			if (error instanceof CopilotCancelledError) throw error;
			console.error(`Error processing screenshot ${screenshot}:`, error);
			return null;
		}
	}

	protected async extractFromContent(content: string): Promise<string[]> {
		console.log('Extracting attendees from content (fallback - limited capability)...');

		const speakers = new Set<string>();
		const jiraKeyPattern = /^[A-Z]+-\d+$/;
		const speakerNumberPattern = /^Speaker \d+$/i;
		const fileExtPattern = /\.(docx?|pdf|xlsx?|pptx?|txt|md)$/i;
		const bracketPattern = /(?<!\[)\[([^\[\]]+)\](?!\])/g;
		let match;

		while ((match = bracketPattern.exec(content)) !== null) {
			const speaker = match[1].trim();
			if (!speaker.includes('.png') &&
				!speaker.includes('.jpg') &&
				!fileExtPattern.test(speaker) &&
				!speaker.includes('/') &&
				speaker.length > 3 &&
				speaker.length < 50 &&
				/[a-zA-Z]/.test(speaker) &&
				!jiraKeyPattern.test(speaker) &&
				!speakerNumberPattern.test(speaker) &&
				speaker !== 'Learn more' &&
				!/[[\]|{}<>!]/.test(speaker) &&
				!/^[A-Z]+-\d+$/.test(speaker)) {
				speakers.add(speaker);
			}
		}

		const boldPattern = /\*\*([^*:]+):\*\*/g;
		while ((match = boldPattern.exec(content)) !== null) {
			const speaker = match[1].trim();
			if (speaker.length > 3 &&
				speaker.length < 50 &&
				!speakerNumberPattern.test(speaker) &&
				!jiraKeyPattern.test(speaker)) {
				speakers.add(speaker);
			}
		}

		const speakersArray = Array.from(speakers);
		const filtered = speakersArray.filter(name => {
			if (!name.includes('|')) {
				const hasWikiVersion = speakersArray.some(other =>
					other.includes('|') && other.includes(name),
				);
				return !hasWikiVersion;
			}
			return true;
		});

		console.log(`Found ${filtered.length} unique attendees (after deduplication):`, filtered);

		const allGeneric = filtered.every(s => speakerNumberPattern.test(s));
		if (allGeneric && filtered.length > 0) {
			console.warn('Only generic speaker labels found (Speaker 1, Speaker 2, etc.). Vision API would provide real names from screenshots.');
		}

		return filtered;
	}

	protected async updateAttendeesSection(file: TFile, names: string[]): Promise<void> {
		console.log('Updating Attendees section...');
		const content = await this.app.vault.read(file);
		const newContent = await this.buildUpdatedAttendeesContent(content, names);
		if (!newContent || newContent === content) {
			if (!newContent) {
				console.warn('Attendees section not found in file');
			}
			return;
		}
		await this.app.vault.modify(file, newContent);
		console.log('Attendees section updated');
	}

	protected async cleanTranscript(file: TFile): Promise<void> {
		console.log('[cleanTranscript] Starting...');

		const content = await this.app.vault.read(file);
		const rawTranscript = getSection(content, 'Transcript');
		if (!rawTranscript || rawTranscript.length < 10) {
			console.log('[cleanTranscript] Transcript section is empty or too short');
			return;
		}

		console.log('[cleanTranscript] Raw transcript length:', rawTranscript.length, '— preview:', rawTranscript.substring(0, 80));

		if (rawTranscript.includes('<!-- whisper-source -->')) {
			// expandTranscriptEmbed() already ran the correct cleaner (e.g. MacWhisper) on
			// this transcript before prepending the sentinel. Re-running detectAndClean()
			// here would re-detect the already-clean "[Name]\nUtterance" text as matching
			// GoogleRecorderCleaner's pattern (any "[text]" on its own line) and reformat
			// it a second time, which treats the sentinel comment line as pre-speaker
			// "preamble" and merges it into the first speaker's utterance — corrupting the
			// transcript (e.g. "[Name]\n<!-- whisper-source --> First words..."). Skip the
			// redundant re-clean; this transcript is already in its final form. The sentinel
			// has now served its purpose (resolveSpeakers() already used it to skip the
			// modal), so strip it here before it's left permanently visible in the note.
			console.log('[cleanTranscript] Transcript sourced from .whisper file and already cleaned by expandTranscriptEmbed — skipping re-clean');
			const stripped = rawTranscript.replace(/^<!-- whisper-source -->\n?/, '');
			if (stripped !== rawTranscript) {
				const newContent = replaceSection(content, 'Transcript', stripped);
				await this.app.vault.modify(file, newContent);
				console.log('[cleanTranscript] Stripped whisper-source sentinel from transcript');
			}
			return;
		}

		const resolvedText = await this.resolveTranscriptContent(rawTranscript);
		if (!resolvedText) {
			console.warn('[cleanTranscript] Could not resolve transcript content, skipping clean');
			return;
		}

		console.log('[cleanTranscript] Resolved transcript length:', resolvedText.length);

		const result = this.transcriptDetector.detectAndClean(resolvedText);
		console.log(`[cleanTranscript] Cleaned using: ${result.cleaner}, output length: ${result.cleaned.length}`);

		if (!result.cleaned || result.cleaned.length < 10) {
			console.warn('[cleanTranscript] Cleaner produced empty output, skipping write to avoid data loss');
			return;
		}

		const newContent = content.replace(
			/# Transcript\s*\n[\s\S]*?(?=\n# [^#]|$)/,
			() => `# Transcript\n\n${result.cleaned}\n\n`,
		);

		await this.app.vault.modify(file, newContent);
		console.log('[cleanTranscript] Transcript cleaned and saved');
	}

	protected async resolveTranscriptContent(rawTranscript: string, isAbsolutePath = false): Promise<string | null> {
		if (isAbsolutePath) {
			try {
				const text = rawTranscript.toLowerCase().endsWith('.whisper')
					? await readWhisperMetadataFile(rawTranscript)
					: await readFile(rawTranscript, 'utf-8');
				console.log('[resolveTranscriptContent] Read file by absolute path, length:', text.length);
				return text;
			} catch (e) {
				console.error('[resolveTranscriptContent] Failed to read absolute path:', rawTranscript, e);
				return null;
			}
		}

		const isEmbedRef = rawTranscript.length < 300 && (
			rawTranscript.includes('.docx') ||
			rawTranscript.includes('.txt') ||
			rawTranscript.includes('.json') ||
			rawTranscript.includes('.whisper') ||
			rawTranscript.includes('![[')
		);

		if (!isEmbedRef) {
			console.log('[resolveTranscriptContent] Already inline text, length:', rawTranscript.length);
			return rawTranscript;
		}

		console.log('[resolveTranscriptContent] Detected embed/file reference:', rawTranscript.substring(0, 80));

		try {
			const filename = embedTarget(rawTranscript);
			console.log('[resolveTranscriptContent] Extracted filename:', filename);

			const lower = filename.toLowerCase();
			const isTxtFile = lower.endsWith('.txt');
			// mammoth only reads .docx (Office Open XML); legacy binary .doc is not supported.
			const isDocxFile = lower.endsWith('.docx');
			const isJsonFile = lower.endsWith('.json');
			const isWhisperFile = lower.endsWith('.whisper');

			if (!isTxtFile && !isDocxFile && !isJsonFile && !isWhisperFile) {
				console.warn('[resolveTranscriptContent] Unsupported file type:', filename);
				return null;
			}

			if (filename.startsWith('/') || filename.startsWith('~')) {
				const fullPath = filename.replace(/^~/, homedir());
				console.log('[resolveTranscriptContent] Reading external file:', fullPath);
				if (isWhisperFile) return await readWhisperMetadataFile(fullPath);
				if (isTxtFile || isJsonFile) return await readFile(fullPath, 'utf-8');
				const result = await mammoth.extractRawText({ buffer: await readFile(fullPath) });
				return result.value;
			}

			if (isWhisperFile && this.shouldUseMacWhisperSource() && this.settings.macWhisperTranscriptsDir) {
				const sourcePath = join(this.settings.macWhisperTranscriptsDir.replace(/^~/, homedir()), filename);
				if (existsSync(sourcePath)) {
					console.log('[resolveTranscriptContent] Using MacWhisper source:', sourcePath);
					return await readWhisperMetadataFile(sourcePath);
				}
			}

			const docFile = findVaultFile(this.app, filename, '', this.settings.mediaFolder);
			if (!docFile) {
				console.warn('[resolveTranscriptContent] File not found in vault:', filename);
				return null;
			}
			console.log('[resolveTranscriptContent] Found vault file at:', docFile.path);

			if (isWhisperFile) return await readWhisperMetadata(await this.app.vault.readBinary(docFile));
			if (isTxtFile || isJsonFile) return await this.app.vault.read(docFile);
			const result = await mammoth.extractRawText({ buffer: Buffer.from(await this.app.vault.readBinary(docFile)) });
			return result.value;
		} catch (error) {
			console.error('[resolveTranscriptContent] Error resolving transcript file:', error);
			return null;
		}
	}

	/** Remove Teams' "AI-generated content may be incorrect" boilerplate. */
	protected stripCopilotDisclaimers(text: string): string {
		const disclaimerPatterns = [
			/AI-generated content.*?may be incorrect.*?\[Learn more\]\([^)]+\)/gi,
			/AI-generated content.*?may not be accurate.*?\[Learn more\]\([^)]+\)/gi,
			/This summary was generated by AI.*?may be incorrect.*?\[Learn more\]\([^)]+\]/gi,
			/\[Learn more\]\([^)]+\)/gi,
		];
		let result = text;
		for (const pattern of disclaimerPatterns) {
			result = result.replace(pattern, '').trim();
		}
		return result;
	}

	protected hasTranscript(content: string): boolean {
		return getSection(content, 'Transcript').trim().length > 20;
	}

	/**
	 * Re-running Process Meeting on a note that already has a summary must not
	 * overwrite it (it may have been edited by hand). Clear the section to regenerate.
	 */
	protected hasExistingSummary(content: string): boolean {
		return getSection(content, 'Summary').trim().length > 20
			|| getSection(content, 'Unified Summary').trim().length > 20;
	}

	protected async generateSummary(file: TFile): Promise<void> {
		console.log('Generating meeting summary...');

		const content = await this.app.vault.read(file);
		if (this.shouldSkipSummaryGeneration(content)) {
			console.log('Summary already exists, skipping generation');
			new Notice('Summary already exists, so it was kept. Clear the Summary section to regenerate it.', 6000);
			return;
		}

		const hasCopilotSummary = this.hasCopilotSummary(content);
		const hasTranscript = this.hasTranscript(content);

		if (hasCopilotSummary && hasTranscript) {
			console.log('Both sources available - using enhanced workflow');
			await this.generateEnhancedSummary(file, content);
		} else if (this.shouldRunStandardSummary(hasCopilotSummary, hasTranscript)) {
			console.log('Single source available - using standard workflow');
			await this.generateStandardSummary(file, content);
		} else {
			console.log('No transcript available, skipping summary generation');
		}
	}

	protected async generateStandardSummary(file: TFile, content: string): Promise<void> {
		console.log('Generating standard summary...');

		const summarySkill = this.skillLoader.getSkill('summary-generation');
		if (!summarySkill) {
			console.warn('Summary generation skill not found');
			return;
		}

		const contentToSummarize = this.getStandardSummaryContent(content);
		if (!contentToSummarize || contentToSummarize.length < 20) {
			console.log('No content available for summary generation');
			return;
		}

		try {
			const prompt = this.buildStandardSummaryPrompt(summarySkill, contentToSummarize);
			const rawSummary = await this.copilotClient.sendPrompt(prompt, undefined, 'Generating transcript summary…');
			await this.writeSummary(file, cleanCopilotOutput(rawSummary));
			console.log('Summary generated and saved');
		} catch (error) {
			console.error('Error generating transcript summary:', error);
			throw error;
		}
	}

	/**
	 * Teams Copilot summary + transcript in ONE Copilot call (previously two calls in a
	 * row: summarize the transcript, then merge it with the Teams summary).
	 */
	protected async generateEnhancedSummary(file: TFile, content: string): Promise<void> {
		console.log('Generating enhanced summary with both sources...');

		const transcript = await this.resolveTranscriptContentForSummary(getSection(content, 'Transcript'));
		if (!transcript || transcript.length < 20) {
			console.warn('Could not resolve transcript content, falling back to standard');
			await this.generateStandardSummary(file, content);
			return;
		}

		let copilotSummary = getSection(content, 'Copilot Summary').trim();
		copilotSummary = copilotSummary.startsWith('#') ? '' : this.stripCopilotDisclaimers(copilotSummary);

		const prompt = copilotSummary.length >= 50
			? this.buildUnifiedSummaryPrompt(copilotSummary, transcript)
			: this.buildTranscriptSummaryPrompt(transcript);

		try {
			this.statusBar.show('Generating summary...', 0);
			const raw = await this.copilotClient.sendPrompt(prompt, undefined, 'Generating summary…');
			const summary = cleanCopilotOutput(raw);
			if (!summary.trim()) throw new Error('Copilot returned an empty summary');
			await this.writeSummary(file, summary);
			console.log('Enhanced summary generated successfully');
		} catch (error) {
			if (error instanceof CopilotCancelledError) throw error;
			console.error('Error in enhanced summary generation:', error);
			console.log('Falling back to standard summary generation');
			await this.generateStandardSummary(file, content);
		}
	}

	/**
	 * Write the summary into the note as it is NOW, not as it was before the
	 * (slow) Copilot call, so anything typed in the meantime is kept.
	 */
	protected async writeSummary(file: TFile, summary: string): Promise<void> {
		await this.app.vault.process(file, current => {
			let next = current;
			next = next.replace(/\n# Transcript Summary[^\n]*\n[\s\S]*?(?=\n# [^#]|$)/, '\n');
			next = next.replace(/\n# Unified Summary[^\n]*\n[\s\S]*?(?=\n# [^#]|$)/, '\n');
			return upsertSection(next, 'Summary', summary, { insertBeforeHeading: 'Notes' });
		});
	}

	protected async resolveNonEmbedTranscript(_file: TFile, _content: string, _rawTranscript: string): Promise<{ text: string; sourceRef: string } | null> {
		return null;
	}

	/**
	 * Default: prepend the `<!-- whisper-source -->` sentinel when the transcript came
	 * from a `.whisper` embed, so resolveSpeakers() knows voice ID already had a chance
	 * to name these speakers (and skips reopening the text-heuristic modal for them).
	 * Meeting-type-agnostic — applies equally to general and standup meetings.
	 */
	protected transformExpandedTranscript(rawTranscript: string, transcriptText: string): string {
		return rawTranscript.includes('.whisper')
			? `<!-- whisper-source -->\n${transcriptText}`
			: transcriptText;
	}

	/**
	 * Default: skip the SpeakerAttributionModal when the transcript already carries the
	 * `<!-- whisper-source -->` sentinel — those speaker names are authoritative (from
	 * voice ID or already-named in the .whisper file), whether or not the user assigned
	 * every speaker there. Without this, any remaining [Speaker N] placeholders would
	 * reopen a second, redundant "Identify Meeting Speakers" dialog right after voice ID.
	 */
	protected shouldSkipSpeakerResolution(rawTranscript: string): boolean {
		if (rawTranscript.includes('<!-- whisper-source -->')) {
			console.log('[resolveSpeakers] Transcript sourced from .whisper file — speaker names are authoritative, skipping modal');
			return true;
		}
		return false;
	}

	protected async getAdditionalSpeakerCandidates(_existingCandidates: Array<{ displayName: string; wikiLink: string }>): Promise<Array<{ displayName: string; wikiLink: string }>> {
		if (!this.settings.voiceServiceEnabled) {
			return [];
		}

		const voiceKnownSpeakers = await this.voiceResolver.getKnownSpeakers();
		return voiceKnownSpeakers.map(name => ({ displayName: name, wikiLink: name }));
	}

	protected shouldStripDisclaimerForCopilotSummaryCheck(): boolean {
		return true;
	}

	protected getCopilotSummaryMinLength(): number {
		return 50;
	}

	protected async getAttendeeProcessingContent(_file: TFile, content: string): Promise<string> {
		return content;
	}

	protected shouldSkipAttendeeProcessing(attendeesContent: string): boolean {
		return /(?<!!)(?<!\w)\[\[(?!.*\.(?:png|jpg|jpeg|gif|svg|webp))/.test(attendeesContent);
	}

	protected extractScreenshotReferences(attendeesContent: string): string[] {
		const screenshotPattern = /!\[\[(SCR-[^\]]+\.png)\]\]/g;
		const screenshots: string[] = [];
		let match;
		while ((match = screenshotPattern.exec(attendeesContent)) !== null) {
			screenshots.push(match[1]);
		}
		return screenshots;
	}

	protected async mergeSupplementalAttendees(_file: TFile, _content: string, extractedNames: string[]): Promise<string[]> {
		return extractedNames;
	}

	/**
	 * Whether a vision reply is a refusal/explanation rather than a list of names.
	 * Matches whole phrases (case-insensitive) instead of loose substrings, so names
	 * such as "Barnstable" or "Terrell" are not mistaken for the words "table"/"error".
	 */
	protected isScreenshotVisionFailure(response: string): boolean {
		const text = response.trim();
		if (text.length === 0) return true;
		if (/\b(?:I\s+)?(?:can(?:'|no)t|cannot|don't|do not|am unable to|unable to)\s+(?:see|view|read|access|open|find|identify)\b/i.test(text)) return true;
		if (/\b(?:no image|please provide|I'm sorry|I am sorry|as an AI)\b/i.test(text)) return true;
		if (/^error\b|\berror:/i.test(text)) return true;
		// A long reply with no commas is prose, not a name list.
		return text.length > 120 && !text.includes(',');
	}

	protected parseScreenshotNames(namesList: string): string[] {
		const rawTokens = namesList.split(',').map(n => n.trim()).filter(n => n.length > 0);

		// Vision sometimes ignores the "First Last" instruction and instead transcribes
		// a Teams attendee list literally as "Last, First, Last, First, ..." (comma-separated
		// surname/given-name pairs rather than comma-separated full names). Splitting that on
		// every comma yields single-word fragments that fail the full-name check below, so
		// detect this shape first and re-pair tokens into "First Last" before filtering.
		const looksLikeNamePairs = rawTokens.length >= 2 &&
			rawTokens.length % 2 === 0 &&
			rawTokens.every(t => !t.includes(' '));

		let candidates: string[];
		if (looksLikeNamePairs) {
			candidates = [];
			for (let i = 0; i < rawTokens.length; i += 2) {
				candidates.push(`${rawTokens[i + 1]} ${rawTokens[i]}`);
			}
		} else {
			candidates = rawTokens;
		}

		return candidates.filter(n =>
			n.length > 0 &&
			n.length < 60 &&
			!/don't|cannot|please/i.test(n) &&
			/^[A-Za-z]/.test(n) &&
			!/[\/\(\)\+\[\]]/.test(n) &&
			n.split(' ').length >= 2 &&
			isValidPersonName(n),
		);
	}

	protected async buildUpdatedAttendeesContent(_content: string, _names: string[]): Promise<string | null> {
		return null;
	}

	protected shouldUseMacWhisperSource(): boolean {
		return false;
	}

	protected shouldSkipSummaryGeneration(content: string): boolean {
		return this.hasExistingSummary(content);
	}

	protected shouldRunStandardSummary(hasCopilotSummary: boolean, hasTranscript: boolean): boolean {
		return !hasCopilotSummary && hasTranscript;
	}

	protected getStandardSummaryContent(content: string): string {
		return getSection(content, 'Transcript');
	}

	protected buildStandardSummaryPrompt(summarySkill: any, contentToSummarize: string): string {
		return `You are a meeting summarization assistant. Analyze the following meeting content and generate a structured summary.\n\n${summarySkill.sections.get('Analysis Points') || ''}\n\n${summarySkill.sections.get('Output Format') || ''}\n\n${summarySkill.sections.get('Style Guidelines') || ''}\n\nMeeting content to summarize:\n\n${contentToSummarize}`;
	}

	protected async resolveTranscriptContentForSummary(rawTranscript: string): Promise<string | null> {
		return this.resolveTranscriptContent(rawTranscript);
	}

	protected buildTranscriptSummaryPrompt(transcriptContent: string): string {
		return `You are analyzing a general meeting transcript. Generate a comprehensive summary with these exact bold section headers:\n\n**Key Points**: Main topics discussed (use sub-bullets for detail)\n**Decisions**: Decisions made during the meeting\n**Action Items**: Tasks assigned with owners\n**Follow-up**: Items requiring follow-up\n\nRules:\n- Start your response DIRECTLY with **Key Points** — no preamble, no intro sentence, no "Meeting Summary", no participant list\n- Do NOT include any markdown headings (# or ##)\n- Do NOT include "Meeting Summary", "Participants", or any introductory section\n\nTranscript:\n\n${transcriptContent}`;
	}

	protected buildUnifiedSummaryPrompt(copilotSummary: string, transcript: string): string {
		return `You are creating a unified summary for a meeting from two sources:\n\n1. **Teams Copilot Summary** (from Microsoft Teams AI):\n${copilotSummary}\n\n2. **Meeting transcript**:\n${transcript}\n\nUse these exact bold section headers: **Key Points**, **Decisions**, **Action Items** (with owners), **Follow-up**.\n\nCreate a single, cohesive summary that:\n- Merges duplicate information (don't repeat the same point twice)\n- Preserves all unique insights from both sources\n- Maintains structured format: Key Points, Decisions, Action Items, Follow-up\n- Uses clear, organized bullet points\n- Prioritizes accuracy and completeness\n\nCRITICAL: Do NOT include any markdown headings (# or ##) in your response. Start directly with the content.\n\nGenerate the unified summary:`;
	}

	private async writeExpandedTranscript(
		file: TFile,
		content: string,
		rawTranscript: string,
		resolved: string,
		allowCreateSection: boolean,
	): Promise<void> {
		const cleanResult = this.transcriptDetector.detectAndClean(resolved);
		const cleanedOk = cleanResult.cleaned.length >= 20;

		// If cleaning failed/produced nothing AND the resolved content still looks like
		// raw, un-parsed JSON (e.g. a .whisper metadata.json blob none of the cleaners
		// recognized), don't silently dump that JSON into the note as if it were the
		// transcript — leave the section untouched instead, same "avoid data loss"
		// behavior cleanTranscript() already has.
		const looksLikeRawJson = /^[{[]/.test(resolved.trim());
		if (!cleanedOk && looksLikeRawJson) {
			console.warn('[expandTranscriptEmbed] Cleaner produced no usable output and resolved content looks like raw JSON — leaving transcript section untouched to avoid data loss');
			return;
		}

		const toWrite = cleanedOk ? cleanResult.cleaned : resolved;
		console.log(`[expandTranscriptEmbed] Cleaned with: ${cleanResult.cleaner}, output length: ${toWrite.length}`);

		const finalText = this.transformExpandedTranscript(rawTranscript, toWrite);
		const updated = /# Transcript\s*\n/.test(content)
			? content.replace(/# Transcript\s*\n[\s\S]*?(?=\n# [^#]|$)/, () => `# Transcript\n\n${finalText}\n\n`)
			: allowCreateSection
				? content + `\n# Transcript\n\n${finalText}\n\n`
				: content;

		if (updated !== content) {
			await this.app.vault.modify(file, updated);
			console.log(`[expandTranscriptEmbed] Expanded embed to ${finalText.length} chars of inline text`);
		}
	}
}
