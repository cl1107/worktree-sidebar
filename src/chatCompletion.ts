import { realpath, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { commonDir, contains, Repository } from './git';
import { record } from './stdioRpc';

export type WorktreeForFile = (location: string) => string | undefined;

export async function droppedWorktreeFile(uri: string, cwd: string, worktreeForFile: WorktreeForFile): Promise<string> {
	const file = await realpath(fileURLToPath(uri));
	if (!contains(cwd, file) || worktreeForFile(file) !== cwd || !(await stat(file)).isFile()) {
		throw new Error('Drop files from this editor’s worktree.');
	}
	return file;
}

const resultLimit = 20;
const cacheLifetime = 5000;
const componentExtensions = /\.(?:[jt]sx|vue|svelte|astro)$/i;

export type ChatCompletionItem = {
	kind: 'file' | 'directory' | 'symbol' | 'skill' | 'command';
	id: string;
	label: string;
	detail?: string;
};

export type ChatCompletionKind = 'reference' | 'skill';

export type CodexSkillCompletion = {
	item: ChatCompletionItem;
	skill: { type: 'skill'; name: string; path: string };
};

export function codexSkillCompletions(value: unknown, cwd: string): CodexSkillCompletion[] {
	const result = record(value);
	if (!Array.isArray(result?.data)) {
		throw new Error('Codex returned an invalid skill catalog.');
	}
	const catalog = result.data.map(record).find(entry => entry?.cwd === cwd);
	if (!Array.isArray(catalog?.skills)) {
		throw new Error('Codex did not return a skill catalog for this worktree.');
	}
	const choices: CodexSkillCompletion[] = [];
	for (const entry of catalog.skills) {
		const skill = record(entry);
		if (skill?.enabled === true && typeof skill.name === 'string' && typeof skill.path === 'string') {
			choices.push({
				item: {
					kind: 'skill', id: skill.name, label: skill.name,
					detail: typeof skill.shortDescription === 'string' ? skill.shortDescription : undefined,
				},
				skill: { type: 'skill', name: skill.name, path: skill.path },
			});
		}
	}
	return choices;
}

function matchScore(item: ChatCompletionItem, query: string): number {
	const label = item.label.toLowerCase();
	const id = item.id.toLowerCase();
	if (label === query || id === query) {
		return 0;
	}
	if (label.startsWith(query)) {
		return 1;
	}
	if (id.startsWith(query)) {
		return 2;
	}
	if (label.includes(query)) {
		return 3;
	}
	if (id.includes(query)) {
		return 4;
	}
	return (item.kind === 'skill' || item.kind === 'command') && item.detail?.toLowerCase().includes(query)
		? 5 : Number.POSITIVE_INFINITY;
}

export function filterChatCompletions(items: readonly ChatCompletionItem[], query: string): ChatCompletionItem[] {
	const needle = query.trim().toLowerCase();
	if (!needle) {
		return items.slice(0, resultLimit);
	}
	return items
		.map(item => ({ item, score: matchScore(item, needle) }))
		.filter(({ score }) => Number.isFinite(score))
		.sort((left, right) => left.score - right.score)
		.slice(0, resultLimit)
		.map(({ item }) => item);
}

export class WorktreeCompletion {
	private inventory?: { time: number; hidden: string; entries: Promise<Map<string, ChatCompletionItem>> };
	private readonly recent = new Set<string>();
	private readonly symbols = new Map<string, { file: string; line: number; name: string }>();

	constructor(private readonly cwd: string) {}

	private entries(): Promise<Map<string, ChatCompletionItem>> {
		const hidden = vscode.workspace.getConfiguration('worktreeSidebar', vscode.Uri.file(this.cwd))
			.get<string[]>('hiddenNames', []);
		const key = JSON.stringify(hidden);
		if (this.inventory?.hidden === key && Date.now() - this.inventory.time < cacheLifetime) {
			return this.inventory.entries;
		}
		const entries = this.load(new Set(hidden));
		this.inventory = { time: Date.now(), hidden: key, entries };
		void entries.catch(() => {
			if (this.inventory?.entries === entries) {
				this.inventory = undefined;
			}
		});
		return entries;
	}

	private async load(hidden: ReadonlySet<string>): Promise<Map<string, ChatCompletionItem>> {
		const repository = new Repository(await commonDir(this.cwd));
		const paths = await repository.listFiles(this.cwd);
		const entries = new Map<string, ChatCompletionItem>();
		for (const file of paths) {
			const parts = file.split('/');
			if (parts.some(part => hidden.has(part))) {
				continue;
			}
			let directory = '';
			for (const part of parts.slice(0, -1)) {
				directory = directory ? directory + '/' + part : part;
				if (!entries.has(directory)) {
					entries.set(directory, { kind: 'directory', id: directory, label: part, detail: directory });
				}
			}
			entries.set(file, { kind: 'file', id: file, label: path.posix.basename(file), detail: file });
		}
		return entries;
	}

	private async searchSymbols(query: string): Promise<ChatCompletionItem[]> {
		if (query.length < 2 || !/^[\p{L}\p{N}_$-]+$/u.test(query)) {
			return [];
		}
		const symbols = await vscode.commands.executeCommand<vscode.SymbolInformation[]>('vscode.executeWorkspaceSymbolProvider', query)
			.then(result => result, () => undefined);
		const choices: ChatCompletionItem[] = [];
		for (const symbol of symbols ?? []) {
			const file = symbol.location.uri;
			if (file.scheme !== 'file' || !contains(this.cwd, file.fsPath)) {
				continue;
			}
			const relative = path.relative(this.cwd, file.fsPath);
			if (relative.split(path.sep).some(part => part === 'node_modules' || part === '.git')) {
				continue;
			}
			const line = symbol.location.range.start.line + 1;
			const id = JSON.stringify([relative, line, symbol.name]);
			this.symbols.set(id, { file: relative, line, name: symbol.name });
			choices.push({ kind: 'symbol', id, label: symbol.name, detail: `${relative}:${line}` });
			if (choices.length === 8) {
				break;
			}
		}
		while (this.symbols.size > 80) {
			const oldest = this.symbols.keys().next().value;
			if (oldest) {
				this.symbols.delete(oldest);
			}
		}
		return choices;
	}

	async resolveSymbol(id: string): Promise<{ file: string; label: string } | undefined> {
		const symbol = this.symbols.get(id);
		if (!symbol) {
			return;
		}
		const file = await this.resolve('file', symbol.file);
		return { file, label: `${symbol.name} (${symbol.file}:${symbol.line}) ` };
	}

	async search(query: string): Promise<ChatCompletionItem[]> {
		const [entries, symbols] = await Promise.all([this.entries(), this.searchSymbols(query)]);
		const ordered = new Set<ChatCompletionItem>();
		for (const id of this.recent) {
			const item = entries.get(id);
			if (item) {
				ordered.add(item);
			}
		}
		const suggestions = [...entries.values()];
		for (const item of suggestions) {
			if (item.kind === 'file' && componentExtensions.test(item.label)) {
				ordered.add(item);
			}
		}
		for (const item of suggestions) {
			ordered.add(item);
		}
		const verified = symbols.filter(symbol => entries.has(this.symbols.get(symbol.id)?.file ?? ''));
		return [...verified, ...filterChatCompletions([...ordered], query).slice(0, resultLimit - verified.length)];
	}

	async resolve(kind: 'file' | 'directory', id: string): Promise<string> {
		const item = (await this.entries()).get(id);
		if (item?.kind !== kind) {
			throw new Error('The selected reference is no longer available in this worktree.');
		}
		const candidate = path.resolve(this.cwd, item.id);
		const [root, target] = await Promise.all([realpath(this.cwd), realpath(candidate)]);
		if (root === target || !contains(root, target)) {
			throw new Error('The selected reference must be inside this worktree.');
		}
		const entry = await stat(target);
		if (kind === 'file' ? !entry.isFile() : !entry.isDirectory()) {
			throw new Error('The selected reference has changed type.');
		}
		return candidate;
	}

	remember(id: string): void {
		this.recent.delete(id);
		const ids = [id, ...this.recent].slice(0, resultLimit);
		this.recent.clear();
		for (const entry of ids) {
			this.recent.add(entry);
		}
	}
}
