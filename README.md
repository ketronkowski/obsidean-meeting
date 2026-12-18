# Meeting Processor Plugin for Obsidian

Automate your meeting note processing with AI-powered workflows. This Obsidian plugin integrates with the GitHub Copilot CLI to process daily notes, standup meetings, general meetings, and email-chain notes with a single click.

## Features

- **One-Click Processing**: A single command auto-detects the active file's type (daily note, standup, general meeting, or email chain) and routes it to the right handler
- **Smart Meeting Detection**: Automatically detects standup vs. general meetings from filename keywords
- **Attendee Extraction**: Extract attendees from Teams screenshots using Copilot vision, or from transcript content as a fallback
- **People Profiles**: Auto-create and link People profiles for attendees
- **Transcript Cleaning**: Cleans transcripts from 7 supported formats — 3 Teams paste/export variants, Google Recorder, a generic fallback, MacWhisper JSON, and MacWhisper `.whisper` bundles
- **Voice Speaker Identification**: Optional integration with the `whisper-speaker-id` daemon to auto-attribute `.whisper` transcript speakers to People profiles by voice embedding, with an in-app dialog (including audio playback of the matched segment) for anything below the auto-accept confidence threshold
- **AI-Powered Summaries**: Generate concise meeting summaries using the GitHub Copilot CLI
- **Email Chain Processing**: Summarize pasted email threads into a People-linked participant list + AI summary
- **Daily Summary Generation**: Roll up a day's meetings/notes into a Daily Note summary
- **Natural-Language Document Search**: Find ranked notes across the entire vault and optionally search embedded screenshots using GitHub Copilot CLI with `--model fusion`
- **JIRA Integration**: Auto-populate standup notes with active sprint issues — prefers the `jira` CLI (auth via shell-captured `JIRA_API_TOKEN`) with automatic fallback to direct REST API — and auto-check off JIRA items mentioned in standup content
- **Status Bar**: Real-time progress updates during processing
- **Configurable**: Toggle features, customize paths, models, and JIRA board settings

## Requirements

- **Obsidian** 1.0 or higher
- **GitHub Copilot CLI** installed and authenticated (`npm install -g @github/copilot-cli`)
- **JIRA API Token** (optional, for JIRA integration)
  - Get from: https://id.atlassian.com/manage-profile/security/api-tokens
  - Or, preferred: an authenticated [`jira` CLI](https://github.com/ankitpokhrel/jira-cli) with
    `JIRA_API_TOKEN` exported in your shell's rc file (`~/.zshrc`/`~/.bashrc`) — the plugin
    captures it at runtime, so Obsidian doesn't need its own copy
- **`whisper-speaker-id` daemon** (optional, for voice-based speaker identification) — see the companion repo

## Installation

### Method 1: BRAT (Recommended for Beta Testing)

1. Install the [BRAT plugin](https://github.com/TfTHacker/obsidian42-brat)
2. Open Settings → BRAT → Add Beta Plugin
3. Enter: `ketronkowski/obsidean-meeting`
4. Enable the plugin in Settings → Community Plugins

### Method 2: Manual Installation

1. Download the latest release from [GitHub Releases](https://github.com/ketronkowski/obsidean-meeting/releases)
2. Extract the zip file
3. Copy the folder to `{vault}/.obsidian/plugins/`
4. Restart Obsidian
5. Enable the plugin in Settings → Community Plugins

### Method 3: Local Development

1. Clone the repository:
   ```bash
   git clone https://github.com/ketronkowski/obsidean-meeting.git ~/git/ketronkowski/obsidean-meeting
   cd ~/git/ketronkowski/obsidean-meeting
   npm install
   npm run build
   ```

2. Create a symlink to your vault:
   ```bash
   ln -s ~/git/ketronkowski/obsidean-meeting ~/path/to/vault/.obsidian/plugins/obsidean-meeting
   ```

3. Restart Obsidian
4. Enable the plugin in Settings → Community Plugins

## Usage

### Processing a Note

1. Open a daily note, meeting note, or email-chain note in Obsidian
2. Click the brain icon in the ribbon, OR
3. Open Command Palette (Cmd+P) and run "Process Meeting"

The plugin checks the active file against daily-note, meeting, then email-chain
rules (in that order) and routes it to the matching handler automatically.

### Importing a Schedule

From a daily note, run **Import Today's Schedule**. Choose or drop an Outlook CSV
file, or paste the CSV (including its header) and select **Parse Schedule**.
Both combined `Start` / `End` columns and separate `Start Date`, `Start Time`,
`End Date`, and `End Time` columns are supported. Split dates can use `M/D/YYYY`
or `YYYY-MM-DD`. The preview shows timed events for selection and lists all-day
or multi-day events separately without creating notes for them. Duration,
location, and RSVP columns do not affect import.

### Searching Vault Documents

Click the **search** ribbon icon or run **Search vault documents** from the Command
Palette. Enter keywords or a natural-language request such as "What did we decide
about X?" or "Find notes about the release plan", then select **Search** at the
bottom of the dialog. The scrollable list shows up to
10 ranked matches by default; change this under **Document Search → Maximum search
results** in the plugin settings. Each result shows a document-type icon and a
clickable title; hover over the title to see the full vault path. Select a result
to open the note and close the dialog. General requests (for example, "Write a Python
script") produce a warning and are ignored rather than answered.

By default, search uses a **local full-text index of every Markdown note**,
regardless of folder. GitHub Copilot CLI checks the query's intent and ranks the
most relevant excerpts in one request, with a second request if the initial
matches are weak and there are more candidates. Successful results can be reused
for up to 15 minutes; vault changes invalidate them. Indexed search can miss
paraphrases. Check **Search more deeply (scan all notes)** to scan complete notes
in batches. Likely matches are sent first, but no notes are skipped. Long notes
are split at headings or paragraph breaks where possible, and at most two
requests run concurrently.

The index is built locally without AI calls and stored per desktop vault under
`~/.cache/obsidean-meeting/`, outside the vault. It includes note paths, headings,
and search terms. It updates after edits, reconciles at startup and every 15
minutes while Obsidian is open, and checks content hashes daily when due. No cron
job is required. The Command Palette has **Rebuild document search index** and
**Cancel document search index rebuild** commands.

Results include the path and a relevance explanation, and paths must resolve to
Markdown files supplied to the search. Results appear as batches finish and
remain clickable while searching. The dialog shows elapsed time and progress;
opening a result or closing the dialog cancels the remaining search. If a later
batch fails, matches already found remain available alongside the error.

**Search screenshots if no notes match** is unchecked by default. When checked,
the plugin checks all Markdown notes before concluding there are no matches.
Only then does GitHub Copilot CLI inspect local
PNG, JPEG, GIF, and WebP images embedded in notes (resolved through Obsidian's link
cache). Matching results open the **containing note**, not the image. Shared images
are inspected once per search. This fallback requires a local desktop vault.

For faster first screenshot matches, enable **Document Search → Cache screenshot
descriptions in the background**. This separate, off-by-default setting sends
at most one new or changed embedded image to GitHub Copilot CLI per 15-minute
interval while Obsidian is open. Descriptions and content fingerprints are stored
in the local `*-screenshots.json` cache. The plugin reuses its resolved embed
references until the vault or Obsidian link metadata changes. Captions only
prioritize which images to inspect first; every image still gets checked against
the current query, including images with no caption. Turning off background
enrichment stops new descriptions from being generated; it does not delete the
local cache.

To compare search performance, open the Obsidian developer console and look for
`Document search timing` (total and first-match milliseconds, CLI calls, and
cache status) and `Document search local retrieval`. These metrics do not
include note contents or search terms.

Every call in this feature, including intent classification and image analysis,
explicitly uses **`--model fusion`**, independently of the plugin's Model setting.
The installed CLI's `copilot help config` documents `fusion` as a supported
model option. Search also uses `--output-format json --stream off --no-color`
and extracts the final assistant message from the CLI's JSON event stream. This
avoids the text renderer's line wrapping, which can corrupt JSON strings. Fenced or
prefaced JSON responses are accepted without applying prose cleanup to JSON data.
Use a CLI version/account that supports these flags; CLI and response errors are
shown rather than silently switching models. Note contents and, if
enabled, embedded images are sent to GitHub Copilot CLI for analysis. Search
does not edit notes.

### Meeting File Requirements

Your meeting notes must:
- Be located in the configured Meetings folder (default: `Meetings/`)
- Follow the naming pattern: `YYYY-MM-DD - {Name}.md`
- Have `meeting` tag in frontmatter
- Example: `2026-02-05 - Product Planning.md`

### Note Types

#### General Meetings
Any meeting that doesn't match standup keywords.

**Processing workflow:**
1. Extract attendees from screenshots or note content for speaker identification.
2. Expand the transcript, resolve speaker labels, and clean it (cleaning is skipped if `# Copilot Summary` already has content).
3. Add named transcript speakers to `# Attendees` without duplicating existing entries. Unidentified speakers are not added.
4. Generate the summary in `# Summary`.

#### Standup Meetings
Meetings with "Green Standup" in the filename.

**Pre-meeting mode** (`# Transcript` empty or <50 chars):
1. Populate `# JIRA` section with active sprint issues
2. Add expected attendees

When the transcript section is empty, both meeting types look in the configured
MacWhisper Transcripts Directory and `~/Documents/Mac Whisper/Auto Exported`.
If there is no exact filename match and exactly one export's filename timestamp
(e.g. `Meeting - Teams 2026-11-19 10_45_34.whisper`) falls on the meeting date
within the note's `start`–`end` range (end exclusive), that export is embedded
automatically. Otherwise choose a `.whisper` export from the dialog; exports
within the scheduled time range appear first. Skipping the dialog leaves the transcript unchanged;
JIRA can still be populated for standups.

**Post-meeting mode** (`# Transcript` has content):
1. Process attendees
2. Clean transcript (if needed)
3. Generate summary
4. Extract JIRA key mentions and check them off in `# JIRA`

#### Email Chain Notes
Notes (typically in `Notes/`) tagged for email-chain processing. Extracts HPE
participants into People-linked profiles under `# Participants` and generates
an AI summary under `# Summary`.

#### Daily Notes
Notes matching the `dailyNotesFolder` daily-note filename pattern
(`YYYY-MM-DD.md`). Rolls up the day's linked meetings/notes into a
`## Daily Summary` section.

## Configuration

Go to Settings → Community Plugins → Meeting Processor

### AI Settings
- **Model**: AI model passed to `copilot --model` for processing (default: `fusion`). Existing selections are preserved, and Auto and the other model choices remain available. Vault search always uses `--model fusion`.
- **Copilot CLI Path**: Path to copilot executable (default: `copilot`)

### Processing Preferences
- **Auto-create People Profiles**: Automatically create People profiles for attendees (default: enabled)
- **Auto-clean Transcripts**: Automatically clean transcripts (default: enabled)

### Vault Paths
- **Meetings Folder**: Where meeting notes are stored (default: `Meetings`)
- **Daily Notes Folder**: Where daily notes are stored (default: `Daily Notes`)
- **Notes Folder**: Where notes and email-chain notes are stored (default: `Notes`)
- **People Folder**: Where people profiles are stored (default: `People`)
- **Media Folder**: Where attachments are stored (default: `Media`)
- **Templates Folder**: Where templates are stored (default: `Templates`)

### JIRA Integration
- **JIRA Email**: Your Atlassian account email (used by the REST fallback)
- **JIRA API Token**: API token from Atlassian (see Requirements above; used by the REST fallback — the CLI path reads `JIRA_API_TOKEN` from the environment/shell instead)
- **JIRA Base URL**: Your JIRA instance URL (default: `https://hpe.atlassian.net`)
- **Green Team Board ID**: JIRA board for Green Team (default: `214`)
- **JIRA Project Key**: Project key for work items (default: `GLCP`)

#### CLI Integration (preferred JIRA access path)
- **Enable JIRA CLI**: Prefer the `jira` CLI over direct REST for sprint queries (default: enabled). When enabled, the plugin first resolves the active sprint id for the board configured in the `jira` CLI's own config (`jira sprint list --state active`, since there's no `--board` flag to scope this from the plugin), then spawns `jira issue list -q "sprint in (<id>)" --raw` to fetch that sprint's issues — resolving `JIRA_API_TOKEN` from `process.env`, then a cached shell capture (`$SHELL -ilc '...'`) so it works even when Obsidian is launched from Launchpad/Spotlight without inheriting `~/.zshrc`, then finally plugin settings as a last resort (checked last so a stale REST-fallback token can't shadow a working shell-captured one). On any CLI failure (binary missing, auth error, no active sprint, timeout, bad JSON) it automatically falls back to the REST API above.
- **JIRA CLI Path**: Path to the `jira` executable (default: `jira`, resolved via PATH)

### Meeting Detection
- **Standup Keywords**: Keywords to identify standup meetings (default: `Green Standup`)

### Voice Speaker Identification
- **Voice Service Enabled**: Toggle voice-based speaker attribution for `.whisper` transcripts (default: enabled)
- **Voice Service Binary Path**: Full path to the `whisper-speaker-id` binary (default: `whisper-speaker-id`)
- **Voice Service Port**: HTTP port for the daemon (default: `8765`)
- **Voice Service Auto-Start**: Auto-spawn the daemon if it isn't already running (default: enabled)
- **MacWhisper Transcripts Directory**: Source folder MacWhisper drops `.whisper` files into, used to auto-locate the matching file for a meeting (default: `~/Documents/Mac Whisper/Meeting Transcripts`)

## Development

### Building

```bash
npm install
npm run dev    # Watch mode
npm run build  # Production build
```

### After Code Changes

1. Run `npm run build`
2. Reload Obsidian: `Cmd+R` (or Command Palette → "Reload app without saving")
3. No full restart needed

### Project Structure

```
obsidean-meeting/
├── main.ts                      # Plugin entry point
├── src/
│   ├── copilot-client.ts        # Copilot CLI wrapper (spawns `copilot -p`)
│   ├── meeting-router.ts        # Route to handlers
│   ├── validators.ts            # File-type validation & team/mode detection
│   ├── skill-loader.ts          # Loads the 3 active skill files
│   ├── people-manager.ts        # People profile create/lookup
│   ├── email-parser.ts          # Email-chain participant extraction
│   ├── output-cleaner.ts        # Strips AI preamble/fences from CLI output
│   ├── voice-analysis-client.ts     # HTTP client for the whisper-speaker-id daemon
│   ├── voice-speaker-resolver.ts    # Resolves .whisper files for a meeting; drives voice-ID flow
│   ├── speaker-resolver.ts          # Text-heuristic speaker/attendee extraction from transcripts
│   ├── handlers/
│   │   ├── general.ts           # General meeting handler
│   │   ├── standup.ts           # Standup meeting handler
│   │   ├── email.ts             # Email-chain handler
│   │   └── daily-summary.ts     # Daily note summary handler
│   ├── transcript/              # 7 transcript cleaners + format detector
│   ├── jira/                    # JIRA REST client, sprint query, formatter
│   └── ui/
│       ├── status-bar.ts                    # Status bar component
│       ├── settings-tab.ts                  # Settings UI
│       ├── copilot-working-modal.ts         # "AI working…" progress modal
│       └── voice-speaker-attribution-modal.ts  # Speaker-ID confirm dialog (with audio playback)
└── skills/                      # Editable AI skill definitions (3 active)
    ├── summary-generation.md
    ├── email-summary.md
    └── daily-summary.md
```

Six other skill files (`meeting-router`, `general-meeting`, `standup-meeting`,
`transcript-cleanup`, `jira-population`, `attendee-extraction`) are no longer
loaded — their logic has been hard-coded in TypeScript. They're kept as design
notes under `docs/legacy-skills/`.

## Skills System

The plugin uses markdown files in the `skills/` directory to define AI behavior
for the 3 prompts that still delegate to a skill file (`summary-generation`,
`email-summary`, `daily-summary`). This allows:
- **Easy editing**: Copilot CLI can modify skills to improve behavior
- **No rebuild**: Changes take effect without recompiling the plugin
- **Version control**: Skills are tracked alongside code
- **Transparency**: See exactly what instructions the AI receives

See `docs/REFERENCE.md` for the full architecture and workflow reference.

## Troubleshooting

### Plugin won't load
- Check Obsidian version (must be 1.0+)
- Check console for errors (Cmd+Option+I)
- Verify plugin files are in correct location

### Copilot CLI not found
- Install: `npm install -g @github/copilot-cli`
- Authenticate: `gh auth login` and enable Copilot
- Or specify full path in settings (e.g., `/Users/you/.nvm/versions/node/v25.2.1/bin/copilot`)

### JIRA integration not working
- Verify JIRA email and API token in settings
- Get token from: https://id.atlassian.com/manage-profile/security/api-tokens
- Check board IDs match your team's boards
- Check console (Cmd+Option+I) for detailed error messages

### Vision extraction not working
- Ensure Copilot CLI is installed and authenticated
- Check that images are referenced with `![[SCR-filename.png]]` format
- Images should be in vault (can be in Media folder or meeting folder)
- Falls back to content extraction if vision fails

### Transcript cleaning issues
- Supported formats: 3 Teams paste/export variants, Google Recorder, generic fallback, MacWhisper JSON, MacWhisper `.whisper` (7 total — see `docs/REFERENCE.md` §4)
- Cleaning only happens if no "Copilot Summary" section exists
- Can be disabled in settings (Processing Preferences)

### People profiles not being created
- Check "Auto-create People Profiles" setting
- Profiles are created in the configured People folder
- Format: `Last, First.md` with frontmatter and aliases

## Roadmap

- [x] Complete Copilot CLI integration
- [x] Implement all 7 transcript cleaning formats
- [x] Add attendee extraction from screenshots
- [x] Complete JIRA integration with auto-checkbox
- [x] Add summary generation
- [x] Add People profile management
- [x] Add user preferences for toggling features
- [x] Add email-chain note processing
- [x] Add daily-summary note generation
- [x] Add voice-based speaker identification (`whisper-speaker-id` daemon) with audio playback in the confirmation dialog
- [ ] Add hotkey customization
- [ ] Add transcript format selection UI
- [ ] Submit to Obsidian Community Plugins
- [ ] Add batch processing for multiple meetings
- [ ] Add custom meeting type detection

## Contributing

Contributions are welcome! Please:
1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Submit a pull request

## License

MIT License - see [LICENSE](LICENSE) file for details

## Support

- **Issues**: [GitHub Issues](https://github.com/ketronkowski/obsidean-meeting/issues)
- **Discussions**: [GitHub Discussions](https://github.com/ketronkowski/obsidean-meeting/discussions)

## Credits

Created by [Kevin Tronkowski](https://github.com/ketronkowski)

Built with:
- [Obsidian API](https://github.com/obsidianmd/obsidian-api)
- [GitHub Copilot CLI](https://github.com/github/copilot-cli)
- TypeScript & esbuild
