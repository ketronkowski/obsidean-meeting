import { App, PluginSettingTab, Setting } from 'obsidian';
import MeetingProcessorPlugin from '../../main';

export interface MeetingProcessorSettings {
	// AI Settings
	model: string;
	copilotCliPath: string;
	copilotTimeoutMinutes: number;
	documentSearchResultLimit: number;
	backgroundScreenshotEnrichment: boolean;
	
	// Vault Paths
	dailyNotesFolder: string;
	meetingsFolder: string;
	notesFolder: string;
	peopleFolder: string;
	mediaFolder: string;
	templatesFolder: string;
	
	// Processing Preferences
	autoCreateProfiles: boolean;
	autoCleanTranscript: boolean;
	
	// JIRA Integration
	jiraEmail: string;
	jiraApiToken: string;
	jiraBaseUrl: string;
	greenBoardId: string;
	jiraProjectKey: string;
	jiraCliEnabled: boolean;
	jiraCliPath: string;
	
	// Meeting Detection
	standupKeywords: string;
	filenamePattern: string;

	// Voice Speaker Identification
	voiceServiceEnabled: boolean;
	voiceServiceBinaryPath: string;
	voiceServicePort: number;
	voiceServiceAutoStart: boolean;

	// MacWhisper Integration
	macWhisperTranscriptsDir: string;
}

export const DEFAULT_SETTINGS: MeetingProcessorSettings = {
	model: 'fusion',
	copilotCliPath: 'copilot', // Will be auto-detected or set by user
	copilotTimeoutMinutes: 5,
	documentSearchResultLimit: 10,
	backgroundScreenshotEnrichment: false,
	dailyNotesFolder: 'Daily Notes',
	meetingsFolder: 'Meetings',
	notesFolder: 'Notes',
	peopleFolder: 'People',
	mediaFolder: 'Media',
	templatesFolder: 'Templates',
	autoCreateProfiles: true,
	autoCleanTranscript: true,
	jiraEmail: '',
	jiraApiToken: '',
	jiraBaseUrl: 'https://hpe.atlassian.net',
	greenBoardId: '214',
	jiraProjectKey: 'GLCP',
	jiraCliEnabled: true,
	jiraCliPath: 'jira',
	standupKeywords: 'Green Standup, Green Team Daily Meeting',
	filenamePattern: 'YYYY-MM-DD - *.md',
	voiceServiceEnabled: true,
	voiceServiceBinaryPath: 'whisper-speaker-id',
	voiceServicePort: 8765,
	voiceServiceAutoStart: true,
	macWhisperTranscriptsDir: '~/Documents/Mac Whisper/Meeting Transcripts',
};

export class MeetingProcessorSettingTab extends PluginSettingTab {
	plugin: MeetingProcessorPlugin;

	constructor(app: App, plugin: MeetingProcessorPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;

		containerEl.empty();

		// AI Settings
		containerEl.createEl('h2', { text: 'AI Settings' });

		new Setting(containerEl)
			.setName('Model')
			.setDesc('AI model to use for processing (default: Fusion). Vault search always uses Fusion.')
			.addDropdown(dropdown => dropdown
				.addOption('fusion', 'Fusion (default)')
				.addOption('auto', 'Auto (let Copilot pick)')
				.addOption('claude-sonnet-4.5', 'Claude Sonnet 4.5')
				.addOption('claude-opus-4.5', 'Claude Opus 4.5')
				.addOption('claude-haiku-4.5', 'Claude Haiku 4.5')
				.addOption('gpt-5-mini', 'GPT-5 mini')
				.setValue(this.plugin.settings.model)
				.onChange(async (value) => {
					this.plugin.settings.model = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Copilot CLI Path')
			.setDesc('Path to copilot executable (leave default or use full path like /Users/you/.nvm/versions/node/v25.2.1/bin/copilot)')
			.addText(text => text
				.setPlaceholder('copilot')
				.setValue(this.plugin.settings.copilotCliPath)
				.onChange(async (value) => {
					this.plugin.settings.copilotCliPath = value || 'copilot';
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Copilot timeout (minutes)')
			.setDesc('Stop a Copilot CLI call that runs longer than this, so a hung call never leaves the working dialog stuck open (default: 5).')
			.addSlider(slider => slider
				.setLimits(1, 30, 1)
				.setValue(this.plugin.settings.copilotTimeoutMinutes)
				.setDynamicTooltip()
				.onChange(async (value) => {
					this.plugin.settings.copilotTimeoutMinutes = value;
					await this.plugin.saveSettings();
				}));

		containerEl.createEl('h2', { text: 'Document Search' });

		new Setting(containerEl)
			.setName('Maximum search results')
			.setDesc('Number of ranked documents to show in the search dialog (default: 10).')
			.addSlider(slider => slider
				.setLimits(1, 50, 1)
				.setValue(this.plugin.settings.documentSearchResultLimit)
				.setDynamicTooltip()
				.onChange(async value => {
					this.plugin.settings.documentSearchResultLimit = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Cache screenshot descriptions in the background')
			.setDesc('Sends at most one new or changed embedded image to GitHub Copilot CLI every 15 minutes while Obsidian is open. Descriptions stay in the local search cache. Off by default.')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.backgroundScreenshotEnrichment === true)
				.onChange(async value => {
					this.plugin.settings.backgroundScreenshotEnrichment = value;
					await this.plugin.saveSettings();
				}));

		// Vault Paths
		containerEl.createEl('h2', { text: 'Vault Paths' });

		new Setting(containerEl)
			.setName('Daily Notes Folder')
			.setDesc('Folder containing daily notes (YYYY-MM-DD.md files)')
			.addText(text => text
				.setPlaceholder('Daily Notes')
				.setValue(this.plugin.settings.dailyNotesFolder)
				.onChange(async (value) => {
					this.plugin.settings.dailyNotesFolder = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Meetings Folder')
			.setDesc('Folder containing meeting notes')
			.addText(text => text
				.setPlaceholder('Meetings')
				.setValue(this.plugin.settings.meetingsFolder)
				.onChange(async (value) => {
					this.plugin.settings.meetingsFolder = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Notes Folder')
			.setDesc('Folder containing notes and email chain notes')
			.addText(text => text
				.setPlaceholder('Notes')
				.setValue(this.plugin.settings.notesFolder)
				.onChange(async (value) => {
					this.plugin.settings.notesFolder = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('People Folder')
			.setDesc('Folder containing people profiles')
			.addText(text => text
				.setPlaceholder('People')
				.setValue(this.plugin.settings.peopleFolder)
				.onChange(async (value) => {
					this.plugin.settings.peopleFolder = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Media Folder')
			.setDesc('Folder containing images and attachments')
			.addText(text => text
				.setPlaceholder('Media')
				.setValue(this.plugin.settings.mediaFolder)
				.onChange(async (value) => {
					this.plugin.settings.mediaFolder = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Templates Folder')
			.setDesc('Folder containing note templates')
			.addText(text => text
				.setPlaceholder('Templates')
				.setValue(this.plugin.settings.templatesFolder)
				.onChange(async (value) => {
					this.plugin.settings.templatesFolder = value;
					await this.plugin.saveSettings();
				}));

		// Processing Preferences
		containerEl.createEl('h2', { text: 'Processing Preferences' });

		new Setting(containerEl)
			.setName('Auto-create People Profiles')
			.setDesc('Automatically create People profiles for extracted attendees')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.autoCreateProfiles)
				.onChange(async (value) => {
					this.plugin.settings.autoCreateProfiles = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Auto-clean Transcripts')
			.setDesc('Automatically clean and format transcripts (only if no Copilot Summary exists)')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.autoCleanTranscript)
				.onChange(async (value) => {
					this.plugin.settings.autoCleanTranscript = value;
					await this.plugin.saveSettings();
				}));

		// JIRA Integration
		containerEl.createEl('h2', { text: 'JIRA Integration' });

		new Setting(containerEl)
			.setName('JIRA Email')
			.setDesc('Your Atlassian account email address')
			.addText(text => text
				.setPlaceholder('you@example.com')
				.setValue(this.plugin.settings.jiraEmail)
				.onChange(async (value) => {
					this.plugin.settings.jiraEmail = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('JIRA API Token')
			.setDesc('Create at: https://id.atlassian.com/manage-profile/security/api-tokens (can reuse token from JIRA Issue plugin)')
			.addText(text => {
				text.inputEl.type = 'password';
				text.setPlaceholder('Your API token')
					.setValue(this.plugin.settings.jiraApiToken)
					.onChange(async (value) => {
						this.plugin.settings.jiraApiToken = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName('JIRA Base URL')
			.setDesc('Your Atlassian instance URL')
			.addText(text => text
				.setPlaceholder('https://hpe.atlassian.net')
				.setValue(this.plugin.settings.jiraBaseUrl)
				.onChange(async (value) => {
					this.plugin.settings.jiraBaseUrl = value;
					await this.plugin.saveSettings();
				}));
		
		containerEl.createEl('h3', { text: 'Board Configuration' });

		new Setting(containerEl)
			.setName('Green Team Board ID')
			.setDesc('JIRA board ID for Green Team')
			.addText(text => text
				.setPlaceholder('214')
				.setValue(this.plugin.settings.greenBoardId)
				.onChange(async (value) => {
					this.plugin.settings.greenBoardId = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('JIRA Project Key')
			.setDesc('JIRA project key (e.g., GLCP)')
			.addText(text => text
				.setPlaceholder('GLCP')
				.setValue(this.plugin.settings.jiraProjectKey)
				.onChange(async (value) => {
					this.plugin.settings.jiraProjectKey = value;
					await this.plugin.saveSettings();
				}));

		containerEl.createEl('h3', { text: 'CLI Integration' });

		new Setting(containerEl)
			.setName('Prefer JIRA CLI')
			.setDesc('Use the jira CLI (ankitpokhrel/jira-cli) as the preferred way to query sprint issues, falling back to the direct REST API on failure. The CLI auth token is captured from your shell environment (JIRA_API_TOKEN), not from the JIRA API Token field above.')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.jiraCliEnabled)
				.onChange(async (value) => {
					this.plugin.settings.jiraCliEnabled = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('JIRA CLI Path')
			.setDesc('Path to jira executable (leave default or use full path like /opt/homebrew/bin/jira)')
			.addText(text => text
				.setPlaceholder('jira')
				.setValue(this.plugin.settings.jiraCliPath)
				.onChange(async (value) => {
					this.plugin.settings.jiraCliPath = value || 'jira';
					await this.plugin.saveSettings();
				}));

		// Meeting Detection
		containerEl.createEl('h2', { text: 'Meeting Detection' });

		new Setting(containerEl)
			.setName('Standup Keywords')
			.setDesc('Comma-separated keywords to identify standup meetings')
			.addText(text => text
				.setPlaceholder('Green Standup')
				.setValue(this.plugin.settings.standupKeywords)
				.onChange(async (value) => {
					this.plugin.settings.standupKeywords = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Filename Pattern')
			.setDesc('Expected meeting filename pattern')
			.addText(text => text
				.setPlaceholder('YYYY-MM-DD - *.md')
				.setValue(this.plugin.settings.filenamePattern)
				.setDisabled(true)); // Read-only for now

		// Voice Speaker Identification
		containerEl.createEl('h2', { text: 'Voice Speaker Identification' });

		new Setting(containerEl)
			.setName('Enable voice identification')
			.setDesc('Use whisper-speaker-id to identify speakers by voice in .whisper files')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.voiceServiceEnabled)
				.onChange(async (value) => {
					this.plugin.settings.voiceServiceEnabled = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Binary path')
			.setDesc('Full path to the whisper-speaker-id executable, e.g. ~/.local/bin/whisper-speaker-id (pipx install) or ~/git/ketronkowski/whisper-speaker-id/.venv/bin/whisper-speaker-id (source venv).')
			.addText(text => text
				.setPlaceholder('~/git/ketronkowski/whisper-speaker-id/.venv/bin/whisper-speaker-id')
				.setValue(this.plugin.settings.voiceServiceBinaryPath)
				.onChange(async (value) => {
					this.plugin.settings.voiceServiceBinaryPath = value || 'whisper-speaker-id';
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Service port')
			.setDesc('HTTP port for the voice analysis daemon')
			.addText(text => text
				.setPlaceholder('8765')
				.setValue(String(this.plugin.settings.voiceServicePort))
				.onChange(async (value) => {
					const port = parseInt(value, 10);
					if (!isNaN(port) && port > 0 && port < 65536) {
						this.plugin.settings.voiceServicePort = port;
						await this.plugin.saveSettings();
					}
				}));

		new Setting(containerEl)
			.setName('Auto-start service')
			.setDesc('Automatically start the voice analysis daemon when processing a meeting')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.voiceServiceAutoStart)
				.onChange(async (value) => {
					this.plugin.settings.voiceServiceAutoStart = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('MacWhisper Transcripts Directory')
			.setDesc('Path to your MacWhisper transcripts folder. When set, the plugin prefers .whisper files here (which have up-to-date speaker names) over stale vault copies.')
			.addText(text => text
				.setPlaceholder('~/Documents/Mac Whisper/Meeting Transcripts')
				.setValue(this.plugin.settings.macWhisperTranscriptsDir)
				.onChange(async (value) => {
					this.plugin.settings.macWhisperTranscriptsDir = value;
					await this.plugin.saveSettings();
				}));

		// Reset button
		new Setting(containerEl)
			.setName('Reset to Defaults')
			.setDesc('Reset all settings to their default values')
			.addButton(button => button
				.setButtonText('Reset')
				.setWarning()
				.onClick(async () => {
					Object.assign(this.plugin.settings, DEFAULT_SETTINGS);
					await this.plugin.saveSettings();
					this.display(); // Refresh display
				}));
	}
}
