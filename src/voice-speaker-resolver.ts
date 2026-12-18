import { App, Notice, TFile } from 'obsidian';
import { homedir } from 'os';
import { join } from 'path';
import { whisperExportDirectories } from './transcript/whisper-exports';
import { MeetingProcessorSettings } from './ui/settings-tab';
import { StatusBarManager } from './ui/status-bar';
import { CopilotWorkingModal } from './ui/copilot-working-modal';
import { VoiceAnalysisClient } from './voice-analysis-client';
import { VoiceSpeakerAttributionModal } from './ui/voice-speaker-attribution-modal';
import { VoiceNameAssignment } from './voice-analysis-types';
import { extractAttendeeLinks, extractTranscriptText } from './speaker-resolver';
import { extractWhisperSampleQuotes } from './transcript/whisper-sample-quotes';
import { extractWhisperSpeakerStats } from './transcript/whisper-speaker-stats';
import { embedTarget, findVaultFile, readWhisperMetadataFile } from './vault-files';

/**
 * Shared helper that runs voice-based speaker identification on .whisper embeds.
 * Used by both GeneralMeetingHandler and StandupMeetingHandler so the logic
 * is not duplicated.
 */
export class VoiceSpeakerResolver {
	private app: App;
	private statusBar: StatusBarManager;
	private voiceClient: VoiceAnalysisClient;
	private settings: MeetingProcessorSettings;

	constructor(app: App, settings: MeetingProcessorSettings, statusBar: StatusBarManager) {
		this.app = app;
		this.statusBar = statusBar;
		this.settings = settings;
		// Getters read the live settings object, so changes in the settings tab take
		// effect on the next run without reloading Obsidian.
		this.voiceClient = new VoiceAnalysisClient({
			get enabled() { return settings.voiceServiceEnabled; },
			get binaryPath() { return settings.voiceServiceBinaryPath; },
			get port() { return settings.voiceServicePort; },
			get autoStart() { return settings.voiceServiceAutoStart; },
		});
	}

	updateSettings(settings: MeetingProcessorSettings): void {
		this.voiceClient.updateSettings({
			enabled: settings.voiceServiceEnabled,
			binaryPath: settings.voiceServiceBinaryPath,
			port: settings.voiceServicePort,
			autoStart: settings.voiceServiceAutoStart,
		});
	}

	/** Return all speaker names in the reference library (empty if service unavailable). */
	async getKnownSpeakers(): Promise<string[]> {
		return this.voiceClient.getKnownSpeakers();
	}

	/**
	 * Run voice analysis on a .whisper embed in the meeting note, then write
	 * real names back into the .whisper file so later processing steps see them.
	 *
	 * MUST be called BEFORE expandTranscriptEmbed (which consumes the embed path)
	 * and BEFORE processAttendees (which reads the .whisper speakers array).
	 *
	 * @param attendeeHintsInput  Names already known (or a promise of them) (e.g. from screenshots) to seed the
	 *                       modal's candidate list even before the Attendees section
	 *                       is written.  Merged with any wiki-link attendees found in
	 *                       the note.
	 * @returns the VoiceNameAssignment[] that were applied, or [] on skip/failure.
	 */
	async identifyWhisperSpeakers(file: TFile, attendeeHintsInput: string[] | Promise<string[]> = []): Promise<VoiceNameAssignment[]> {
		const content = await this.app.vault.read(file);
		const rawTranscript = extractTranscriptText(content);

		// NOTE: rawTranscript may legitimately be empty here — this method runs BEFORE
		// expandTranscriptEmbed, so on first-time processing the note usually has no
		// "# Transcript" section (and thus no embed reference) yet. Don't bail out in
		// that case; still try to resolve the .whisper file by meeting basename, the
		// same way resolveNonEmbedTranscript's fallback does later in the pipeline.
		const embedText = rawTranscript && rawTranscript.length < 300 && rawTranscript.includes('.whisper')
			? rawTranscript : undefined;
		const whisperPath = this.resolveWhisperForMeeting(file, embedText);
		if (!whisperPath) {
			console.log('[VoiceSpeakerResolver] No .whisper file found for meeting, skipping voice analysis');
			return [];
		}

		console.log('[VoiceSpeakerResolver] .whisper file at:', whisperPath);

		const cancel = new AbortController();
		const workingModal = new CopilotWorkingModal(
			this.app,
			'Starting voice analysis service…',
			'🎙️ Voice Analysis',
			() => cancel.abort(),
		);
		workingModal.open();

		try {
			this.statusBar.show('Starting voice analysis service...', 0);
			const connected = await this.voiceClient.connect(cancel.signal);
			if (cancel.signal.aborted) {
				workingModal.close();
				new Notice('Voice analysis cancelled — falling back to text-based speaker matching.');
				return [];
			}
			if (!connected) {
				workingModal.close();
				new Notice('Voice analysis unavailable — falling back to text-based speaker matching.');
				console.warn('[VoiceSpeakerResolver] Voice service unavailable');
				return [];
			}

			workingModal.updateStatus('Analyzing voice patterns…');
			this.statusBar.show('Analyzing voice patterns...', 0);
			const response = await this.voiceClient.analyzeWhisperFile(whisperPath, cancel.signal);
			workingModal.close();
			if (cancel.signal.aborted) {
				new Notice('Voice analysis cancelled — falling back to text-based speaker matching.');
				return [];
			}

			if (!response || response.speakers.length === 0) {
				console.warn('[VoiceSpeakerResolver] Voice analysis returned no speakers');
				return [];
			}

			// Screenshot names may still be coming from a vision call that ran in
			// parallel with the voice analysis; wait for them only now.
			const attendeeHints = await Promise.resolve(attendeeHintsInput).catch(() => [] as string[]);

			// Build attendee names for the modal's dropdown.
			// Merge wiki-link attendees already in the note with any pre-extracted hints
			// (e.g. screenshot attendees extracted before this method was called).
			const attendeeLinks = extractAttendeeLinks(content);
			const noteAttendeeNames = attendeeLinks.map(a => a.displayName);
			const hintSet = new Set(attendeeHints.map(n => n.toLowerCase()));
			const mergedAttendees = [
				...attendeeHints,
				...noteAttendeeNames.filter(n => !hintSet.has(n.toLowerCase())),
			];

			// Extract sample quotes + speaking-time stats per speaker ID from the
			// .whisper file itself (independent of the daemon) so unresolved/
			// generic speakers can be shown a bit of transcript context alongside
			// the voice match, and so the modal can pre-check "Skip" for speakers
			// whose total speaking time looks like diarization noise rather than
			// a real distinct participant.
			const metadataJson = await this.loadMetadataJson(whisperPath);
			const sampleQuotes = metadataJson ? extractWhisperSampleQuotes(metadataJson) : new Map();
			const speakerStats = metadataJson ? extractWhisperSpeakerStats(metadataJson) : new Map();

			// Show modal (auto-bypasses when all speakers ≥ 85% confidence).
			// Pass whisperPath + voiceClient so the modal's Play buttons can
			// lazily fetch audio clips via the daemon's /extract-clip endpoint.
			const assignments = await VoiceSpeakerAttributionModal.show(
				this.app,
				response,
				mergedAttendees,
				whisperPath,
				this.voiceClient,
				sampleQuotes,
				speakerStats,
			);

			if (assignments.length === 0) {
				console.log('[VoiceSpeakerResolver] No assignments made, skipping writeback');
				return [];
			}

			// Write names back to the .whisper file
			const nameMap: Record<string, string> = {};
			for (const a of assignments) nameMap[a.speakerUuid] = a.name;
			await this.voiceClient.applyNames(whisperPath, nameMap);
			console.log('[VoiceSpeakerResolver] Applied', assignments.length, 'speaker names to .whisper file');

			// Save voice samples for future auto-identification
			const usedCliMode = !(await this.voiceClient.checkHealth());
			await this.voiceClient.saveSamples(whisperPath, assignments, usedCliMode);

			const autoCount = response.speakers.filter(s => s.action === 'auto').length;
			if (autoCount === response.speakers.length) {
				new Notice(`✓ Identified ${assignments.length} speaker${assignments.length !== 1 ? 's' : ''} by voice automatically.`);
			}

			return assignments;

		} catch (err) {
			workingModal.close();
			console.error('[VoiceSpeakerResolver] Unexpected error:', err);
			new Notice('Voice analysis failed — falling back to text-based speaker matching.');
			return [];
		}
	}

	/**
	 * Read and unzip a .whisper file to get its raw metadata.json text, shared
	 * by both sample-quote extraction and speaker-stats extraction so the file
	 * is only read/unzipped once. Returns null on any read/parse failure — both
	 * downstream uses are nice-to-haves, never fatal.
	 */
	private async loadMetadataJson(whisperPath: string): Promise<string | null> {
		try {
			return await readWhisperMetadataFile(whisperPath);
		} catch (err) {
			console.warn('[VoiceSpeakerResolver] Failed to load metadata.json:', err);
			return null;
		}
	}

	/**
	 * Find the .whisper file for a meeting, trying in priority order:
	 * 1. MacWhisper transcripts dir + meeting basename (e.g. "2026-07-02 - My Meeting.whisper")
	 * 2. MacWhisper transcripts dir + embed filename (if a .whisper embed exists in the note)
	 * 3. Vault Media / Attachments paths (vault copy, may be stale)
	 *
	 * Pass `rawTranscript` to also try matching against an embedded filename.
	 */
	resolveWhisperForMeeting(meetingFile: TFile, rawTranscript?: string): string | null {
		const { existsSync } = require('fs');

		const embedFilename = rawTranscript ? embedTarget(rawTranscript) : '';
		if (/\.whisper$/i.test(embedFilename)) {
			if (embedFilename.startsWith('/')) return embedFilename;
			if (embedFilename.startsWith('~')) return embedFilename.replace(/^~/, homedir());
		}
		for (const sourceDir of whisperExportDirectories(this.settings.macWhisperTranscriptsDir ?? '')) {

			// 1. Try meeting basename → same-name .whisper in MacWhisper dir
			const byName = join(sourceDir, `${meetingFile.basename}.whisper`);
			if (existsSync(byName)) {
				console.log('[VoiceSpeakerResolver] Found MacWhisper file by meeting name:', byName);
				return byName;
			}

			// 2. Try embed filename in MacWhisper dir
			if (rawTranscript) {
				if (embedFilename.toLowerCase().endsWith('.whisper')) {
					const byEmbed = `${sourceDir}/${embedFilename}`;
					if (existsSync(byEmbed)) {
						console.log('[VoiceSpeakerResolver] Found MacWhisper file by embed name:', byEmbed);
						return byEmbed;
					}
				}
			}
		}

		// 3. Fall back to vault paths using embed filename
		const vaultFilename = embedFilename || `${meetingFile.basename}.whisper`;
		if (vaultFilename.toLowerCase().endsWith('.whisper')) {
			const adapter = this.app.vault.adapter;
			if (adapter && 'getFullPath' in adapter && typeof adapter.getFullPath === 'function') {
				const vaultFile = findVaultFile(this.app, vaultFilename, meetingFile.path, this.settings.mediaFolder);
				if (vaultFile) return adapter.getFullPath(vaultFile.path);
			}
		}

		return null;
	}
}
