import { App, TFile } from 'obsidian';
import { aliasList, PeopleManager } from '../people-manager';

function person(path: string): TFile {
	const f = new TFile();
	(f as any).path = path;
	(f as any).basename = path.split('/').pop()!.replace(/\.md$/, '');
	return f;
}

describe('aliasList', () => {
	test.each([
		[{ aliases: 'Bob Smith' }, ['Bob Smith']],
		[{ aliases: ['Bob Smith', 'Bobby'] }, ['Bob Smith', 'Bobby']],
		[{ alias: 'Bob' }, ['Bob']],
		[{ aliases: null }, []],
		[{ aliases: ['Bob', 42, { x: 1 }] }, ['Bob', '42']],
		[undefined, []],
	])('%j -> %j', (frontmatter, expected) => {
		expect(aliasList(frontmatter as any)).toEqual(expected);
	});
});

describe('PeopleManager', () => {
	test('finds a person whose single alias is written as text, not a list', async () => {
		const bob = person('People/Smith, Robert.md');
		const app = {
			vault: { getAbstractFileByPath: () => null, getMarkdownFiles: () => [bob] },
			metadataCache: { getFileCache: () => ({ frontmatter: { aliases: 'Bob Smith' } }) },
		} as unknown as App;

		const profile = await new PeopleManager(app).findProfile('Bob Smith');
		expect(profile.exists).toBe(true);
		expect(profile.file).toBe(bob);
		expect(new PeopleManager(app).getAllPeople()[0].displayName).toBe('Bob Smith');
	});

	test('uses the People folder from settings, read live', async () => {
		const settings = { peopleFolder: 'Contacts' };
		const lookups: string[] = [];
		const app = {
			vault: { getAbstractFileByPath: (p: string) => { lookups.push(p); return null; }, getMarkdownFiles: () => [] },
			metadataCache: { getFileCache: () => null },
		} as unknown as App;
		const manager = new PeopleManager(app, settings);

		await manager.findProfile('Ann Lee');
		settings.peopleFolder = 'Team/People/';
		await manager.findProfile('Ann Lee');

		expect(lookups).toEqual(['Contacts/Lee, Ann.md', 'Team/People/Lee, Ann.md']);
	});
});
