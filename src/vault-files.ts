import { App, TFile } from 'obsidian';
import * as JSZip from 'jszip';

/**
 * Turn the text of a transcript embed (`![[name.whisper|alias]]`, `[[x.docx]]`,
 * or a bare path) into the file name/path it points at.
 */
export function embedTarget(raw: string): string {
	return raw.replace(/!?\[\[/g, '').replace(/\]\]/g, '').replace(/\|.*$/s, '').trim();
}

/**
 * Find a vault file referenced by name. Uses Obsidian's own link resolution first
 * (which finds the file in any folder), then the configured media folder and the
 * common attachment folders.
 */
export function findVaultFile(app: App, name: string, sourcePath = '', mediaFolder = 'Media'): TFile | null {
	const linked = app.metadataCache?.getFirstLinkpathDest?.(name, sourcePath);
	if (linked instanceof TFile) return linked;
	const folders = [mediaFolder.replace(/^\/+|\/+$/g, ''), 'Media', 'Attachments', 'Files'].filter(Boolean);
	const candidates = [name, ...[...new Set(folders)].map(folder => `${folder}/${name}`)];
	for (const path of candidates) {
		const file = app.vault.getAbstractFileByPath(path);
		if (file instanceof TFile) return file;
	}
	return null;
}

/** Read `metadata.json` (the transcript) out of a MacWhisper `.whisper` zip. */
export async function readWhisperMetadata(data: ArrayBuffer | Uint8Array | Buffer): Promise<string> {
	const zip = await JSZip.loadAsync(data);
	const metaEntry = zip.file('metadata.json');
	if (!metaEntry) throw new Error('.whisper file is missing metadata.json');
	return metaEntry.async('text');
}

/** Read `metadata.json` from a `.whisper` file on disk. */
export async function readWhisperMetadataFile(path: string): Promise<string> {
	const { readFile } = require('fs/promises');
	return readWhisperMetadata(await readFile(path));
}
