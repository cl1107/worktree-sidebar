import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Row } from './codexTranscript';
import { agentDisplayName, ChatAgent } from './sessionHistory';

export type SessionExportData = {
	agent: ChatAgent;
	title?: string;
	branch: string;
	cwd: string;
	sessionId?: string;
	exportedAt?: Date;
	rows: readonly Row[];
};

export type FormatSessionMarkdownOptions = {
	includeSteps?: boolean;
};

type ParsedExportFile = {
	name: string;
	path: string;
	lines?: string;
};

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|heic|avif|tiff?)$/i;
const WORKTREE_REFS_RE = /(?:^|\n\n?)Worktree file references:\n((?:- "(?:[^"\\]|\\.)*"(?:\n|$))+)\s*$/;
const FILE_LINK_RE = /!?\[([^\]\n]+)\]\((file:\/\/\/[^)\n]+)\)/g;
const MENTIONED_FILE_HEADING_RE = /^#{1,6}\s+(.+?):\s+(.+?)\s*$/;
const MENTIONED_FILE_BULLET_RE = /^[-*]\s+(.+?):\s+(.+?)\s*$/;
const TRAILING_LINES_PAREN_RE = /\s*\(lines?\s+(\d+(?:\s*[-–]\s*\d+)?)\)\s*$/i;
const TRAILING_LINE_SUFFIX_RE = /(?:#L(\d+)(?:C\d+)?(?:-L(\d+)(?:C\d+)?)?|:(\d+)(?:-(\d+))?)$/;

function pad2(value: number): string {
	return String(value).padStart(2, '0');
}

export function formatLocalTimestamp(date: Date): string {
	return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

export function defaultExportFileName(data: Pick<SessionExportData, 'agent' | 'title' | 'branch' | 'exportedAt'>): string {
	const date = data.exportedAt ?? new Date();
	const stamp = `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}`;
	const rawBase = data.title?.trim() || `${data.agent}-${data.branch || 'session'}`;
	const slug = rawBase
		.replace(/[\x00-\x1f/\\:*?"<>|]+/g, '-')
		.replace(/\s+/g, '-')
		.replace(/-+/g, '-')
		.replace(/^[.-]+|[.-]+$/g, '')
		.slice(0, 60)
		.replace(/[.-]+$/g, '') || `${data.agent}-session`;
	return `${slug}-${stamp}.md`;
}

function basenameOf(filePath: string): string {
	const cleaned = filePath.replace(/[\\/]+$/, '');
	const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
	return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function normalizePathKey(filePath: string): string {
	return filePath.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
}

function normalizeLines(raw?: string): string | undefined {
	if (!raw) return undefined;
	const cleaned = raw.replace(/\s+/g, '').replace(/–/g, '-').replace(/L/gi, '');
	return /^\d+(?:-\d+)?$/.test(cleaned) ? cleaned : undefined;
}

function stripLineLocation(rawPath: string): { path: string; lines?: string } {
	const paren = TRAILING_LINES_PAREN_RE.exec(rawPath);
	if (paren) {
		return { path: rawPath.slice(0, paren.index).trim(), lines: normalizeLines(paren[1]) };
	}
	const suffix = TRAILING_LINE_SUFFIX_RE.exec(rawPath);
	if (suffix) {
		const start = suffix[1] ?? suffix[3];
		const end = suffix[2] ?? suffix[4];
		return { path: rawPath.slice(0, suffix.index).trim(), lines: normalizeLines(end ? `${start}-${end}` : start) };
	}
	return { path: rawPath.trim() };
}

function decodeFileUri(uri: string): { path: string; lines?: string } | undefined {
	const location = TRAILING_LINE_SUFFIX_RE.exec(uri);
	const rawBase = location ? uri.slice(0, location.index) : uri;
	const start = location?.[1] ?? location?.[3];
	const end = location?.[2] ?? location?.[4];
	const lines = start ? normalizeLines(end ? `${start}-${end}` : start) : undefined;
	if (!/^file:\/\/\//i.test(rawBase)) return undefined;
	let rawPath = rawBase.slice('file://'.length);
	if (/^\/[A-Za-z]:\//.test(rawPath)) rawPath = rawPath.slice(1);
	try {
		return { path: decodeURIComponent(rawPath), lines };
	} catch {
		return { path: rawPath, lines };
	}
}

function parseExportUserRow(row: Row): { text: string; files: ParsedExportFile[]; imageNames: string[] } {
	let body = row.text.replace(/\r\n?/g, '\n');
	const rawFiles: ParsedExportFile[] = [];
	const linkedImages: { name: string; path: string }[] = [];

	// Strip Codex / IDE prompt wrapper (# Files mentioned by the user: ... ## My request:)
	if (/^#\s*(?:Files mentioned by the user|Context from my IDE setup)\s*:/i.test(body.trimStart())) {
		const requestMatch = /(?:^|\n)##\s*My request(?:\s+for\s+Codex)?\s*:\s*(?:\n|$)/i.exec(body);
		if (requestMatch) {
			const header = body.slice(0, requestMatch.index);
			body = body.slice(requestMatch.index + requestMatch[0].length);
			let inFilesMentioned = false;
			let inFence = false;
			for (const rawLine of header.split('\n')) {
				const trimmed = rawLine.trim();
				if (/^```/.test(trimmed)) {
					inFence = !inFence;
					continue;
				}
				if (inFence) continue;
				if (/^#\s*Files mentioned by the user\s*:/i.test(trimmed)) {
					inFilesMentioned = true;
					continue;
				}
				if (/^#\s+/.test(trimmed)) {
					inFilesMentioned = false;
					continue;
				}
				if (!inFilesMentioned || !trimmed) continue;
				const match = MENTIONED_FILE_HEADING_RE.exec(trimmed) ?? MENTIONED_FILE_BULLET_RE.exec(trimmed);
				if (!match) continue;
				const name = match[1].trim();
				const { path: cleanPath, lines } = stripLineLocation(match[2].trim());
				if (!cleanPath) continue;
				if (IMAGE_EXT_RE.test(name) || IMAGE_EXT_RE.test(cleanPath)) {
					linkedImages.push({ name: name || basenameOf(cleanPath), path: cleanPath });
				} else {
					rawFiles.push({ name: name || basenameOf(cleanPath), path: cleanPath, lines });
				}
			}
		}
	}

	// Strip trailing Worktree file references block
	const worktreeMatch = WORKTREE_REFS_RE.exec(body);
	if (worktreeMatch) {
		for (const refLine of worktreeMatch[1].trim().split('\n')) {
			const itemMatch = /^- ("(?:[^"\\]|\\.)*")$/.exec(refLine.trim());
			if (!itemMatch) continue;
			try {
				const parsed = JSON.parse(itemMatch[1]);
				if (typeof parsed === 'string' && parsed.trim()) {
					const cleanPath = parsed.trim();
					rawFiles.push({ name: basenameOf(cleanPath), path: cleanPath });
				}
			} catch {
				// Ignore malformed entry
			}
		}
		body = body.slice(0, worktreeMatch.index);
	}

	// Extract file:// markdown links and standalone @path lines outside fenced code blocks
	const linesOut: string[] = [];
	let inFence = false;
	for (const line of body.split('\n')) {
		const trimmed = line.trim();
		if (/^```/.test(trimmed)) {
			inFence = !inFence;
			linesOut.push(line);
			continue;
		}
		if (inFence) {
			linesOut.push(line);
			continue;
		}

		// Standalone @"rel/path"
		const quoted = /^@("(?:[^"\\]|\\.)*")$/.exec(trimmed);
		if (quoted) {
			try {
				const parsed = JSON.parse(quoted[1]);
				if (typeof parsed === 'string' && parsed.trim()) {
					const cleanPath = parsed.trim();
					rawFiles.push({ name: basenameOf(cleanPath), path: cleanPath });
					continue;
				}
			} catch {
				// Fall through
			}
		}

		// Standalone @rel/path#L10-L20
		const relLine = /^@([^\s@]+(?:[/.][^\s@]+)+)(#L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?)$/.exec(trimmed);
		if (relLine) {
			const { path: cleanPath, lines } = stripLineLocation(relLine[1] + relLine[2]);
			rawFiles.push({ name: basenameOf(cleanPath), path: cleanPath, lines });
			continue;
		}

		// Standalone @/abs/path
		if (/^@(?:\/|[A-Za-z]:[\\/])/.test(trimmed) && !/\s/.test(trimmed)) {
			const { path: cleanPath, lines } = stripLineLocation(trimmed.slice(1));
			if (IMAGE_EXT_RE.test(cleanPath)) {
				linkedImages.push({ name: basenameOf(cleanPath), path: cleanPath });
			} else {
				rawFiles.push({ name: basenameOf(cleanPath), path: cleanPath, lines });
			}
			continue;
		}

		let hadLink = false;
		const replaced = line.replace(FILE_LINK_RE, (full, label: string, uri: string) => {
			const decoded = decodeFileUri(uri);
			if (!decoded) return full;
			hadLink = true;
			const name = label.trim() || basenameOf(decoded.path);
			if (IMAGE_EXT_RE.test(name) || IMAGE_EXT_RE.test(decoded.path)) {
				linkedImages.push({ name, path: decoded.path });
			} else {
				rawFiles.push({ name, path: decoded.path, lines: decoded.lines });
			}
			return '';
		});
		if (hadLink) {
			const collapsed = replaced.replace(/[ \t]{2,}/g, ' ').trim();
			if (collapsed) linesOut.push(collapsed);
			continue;
		}
		linesOut.push(line);
	}

	const hasAnyImages = Boolean(row.images?.length || row.localImages?.length || linkedImages.length);
	const cleanLines: string[] = [];
	inFence = false;
	for (const line of linesOut) {
		const trimmed = line.trim();
		if (/^```/.test(trimmed)) {
			inFence = !inFence;
			cleanLines.push(line);
			continue;
		}
		if (!inFence && hasAnyImages && /^\[image\]$/i.test(trimmed)) {
			continue;
		}
		cleanLines.push(line);
	}

	const files: ParsedExportFile[] = [];
	const byPath = new Map<string, number>();
	for (const file of rawFiles) {
		const key = normalizePathKey(file.path);
		const existingIdx = byPath.get(key);
		if (existingIdx !== undefined) {
			if (!files[existingIdx].lines && file.lines) {
				files[existingIdx] = { ...files[existingIdx], lines: file.lines };
			}
			continue;
		}
		byPath.set(key, files.length);
		files.push(file);
	}

	// Collect unique image labels cleanly (never dumping base64 data URLs into Markdown)
	const imageNames: string[] = [];
	const seenImageKeys = new Set<string>();
	for (const item of linkedImages) {
		const key = normalizePathKey(item.path);
		if (seenImageKeys.has(key)) continue;
		seenImageKeys.add(key);
		imageNames.push(item.name);
	}
	for (const localPath of [...(row.imagePaths ?? []), ...(row.localImages ?? [])]) {
		if (!localPath) continue;
		const key = normalizePathKey(localPath);
		if (seenImageKeys.has(key)) continue;
		seenImageKeys.add(key);
		imageNames.push(basenameOf(localPath));
	}
	const inlineCount = row.images?.length ?? 0;
	while (imageNames.length < inlineCount) {
		imageNames.push(`Image ${imageNames.length + 1}`);
	}

	return {
		text: cleanLines.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
		files,
		imageNames,
	};
}

function codeFenceFor(content: string, lang = ''): string {
	let longest = 2;
	for (const match of content.matchAll(/`+/g)) {
		if (match[0].length > longest) longest = match[0].length;
	}
	const fence = '`'.repeat(longest + 1);
	return `${fence}${lang}\n${content}\n${fence}`;
}

function escapeHtmlText(text: string): string {
	return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function stepSummaryLabel(step: Row): string {
	const firstLine = step.text.trim().split('\n', 1)[0] ?? '';
	const base = firstLine ? `${step.label}: ${firstLine}` : step.label;
	return base.length > 96 ? base.slice(0, 95).trimEnd() + '…' : base;
}

function formatFoldedGroup(steps: readonly Row[]): string {
	const summary = steps.length === 1
		? escapeHtmlText(stepSummaryLabel(steps[0]))
		: `Execution steps (${steps.length})`;
	const lines: string[] = ['<details>', `<summary>${summary}</summary>`, ''];
	for (const step of steps) {
		const status = step.status ? ` (${step.status})` : '';
		const heading = step.text.trim()
			? `**${step.label}**${status}: ${step.text.trim().replace(/\s*\n\s*/g, ' · ')}`
			: `**${step.label}**${status}`;
		lines.push(`- ${heading}`);
		if (step.detail?.trim()) {
			const detail = step.detail.trim();
			const lang = step.label === 'File changes' ? 'diff' : 'text';
			lines.push('', codeFenceFor(detail, lang), '');
		}
	}
	lines.push('</details>');
	return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

export function formatSessionMarkdown(
	data: SessionExportData,
	options: FormatSessionMarkdownOptions = {},
): string {
	const includeSteps = options.includeSteps ?? true;
	const agentLabel = agentDisplayName(data.agent);
	const title = data.title?.trim() || `${agentLabel} Session`;
	const exportedAt = data.exportedAt ?? new Date();

	const blocks: string[] = [];
	const headerLines: string[] = [
		`# ${title}`,
		'',
		`- **Agent**: ${agentLabel}`,
		`- **Worktree**: \`${data.branch}\` (\`${data.cwd}\`)`,
		...(data.sessionId ? [`- **Session ID**: \`${data.sessionId}\``] : []),
		`- **Exported**: ${formatLocalTimestamp(exportedAt)}`,
	];
	blocks.push(headerLines.join('\n'));

	let foldedBuffer: Row[] = [];
	const flushFolded = () => {
		if (!foldedBuffer.length) return;
		if (includeSteps) {
			blocks.push(formatFoldedGroup(foldedBuffer));
		}
		foldedBuffer = [];
	};

	for (const row of data.rows) {
		if (row.folded) {
			foldedBuffer.push(row);
			continue;
		}
		flushFolded();

		if (row.label === 'You') {
			const parsed = parseExportUserRow(row);
			if (!parsed.text && !parsed.files.length && !parsed.imageNames.length) {
				continue;
			}
			const parts: string[] = ['---', '', '## You'];
			if (parsed.files.length || parsed.imageNames.length) {
				const attachmentItems: string[] = [
					...parsed.files.map(file => file.lines ? `\`${file.name}\` (lines ${file.lines})` : `\`${file.name}\``),
					...parsed.imageNames.map(name => `🖼 \`${name}\``),
				];
				parts.push('', `> **Attachments**: ${attachmentItems.join(', ')}`);
			}
			if (parsed.text) {
				parts.push('', parsed.text);
			}
			blocks.push(parts.join('\n'));
			continue;
		}

		const text = row.text.trim();
		const imageCount = row.images?.length ?? 0;
		const detail = row.detail?.trim();
		if (!text && !imageCount && !detail) {
			continue;
		}
		const heading = row.label || agentLabel;
		const parts: string[] = [`## ${heading}`];
		if (imageCount > 0) {
			parts.push('', `> _(${imageCount} attached ${imageCount === 1 ? 'image' : 'images'})_`);
		}
		if (text) {
			parts.push('', text);
		}
		if (detail) {
			parts.push('', codeFenceFor(detail, 'text'));
		}
		blocks.push(parts.join('\n'));
	}

	flushFolded();
	return blocks.join('\n\n') + '\n';
}

export async function exportSessionToMarkdown(
	load: () => Promise<SessionExportData | undefined>,
	token?: vscode.CancellationToken,
): Promise<vscode.Uri | undefined> {
	const data = await vscode.window.withProgress(
		{ location: vscode.ProgressLocation.Notification, title: 'Preparing session Markdown export…', cancellable: false },
		() => load(),
	);
	if (!data || token?.isCancellationRequested) {
		return undefined;
	}
	if (!data.rows.length) {
		void vscode.window.showInformationMessage('This session has no messages to export yet.');
		return undefined;
	}

	const defaultUri = vscode.Uri.file(path.join(data.cwd, defaultExportFileName(data)));
	const targetUri = await vscode.window.showSaveDialog({
		defaultUri,
		filters: { Markdown: ['md'] },
		saveLabel: 'Export Markdown',
		title: 'Export Session to Markdown',
	});
	if (!targetUri || token?.isCancellationRequested) {
		return undefined;
	}

	const markdown = formatSessionMarkdown(data, { includeSteps: true });
	await vscode.workspace.fs.writeFile(targetUri, Buffer.from(markdown, 'utf8'));

	const fileName = path.basename(targetUri.fsPath || targetUri.path);
	void vscode.window.showInformationMessage(`Exported session to ${fileName}.`, 'Open File', 'Open Preview').then(async choice => {
		if (choice === 'Open File') {
			const doc = await vscode.workspace.openTextDocument(targetUri);
			await vscode.window.showTextDocument(doc);
		} else if (choice === 'Open Preview') {
			await vscode.commands.executeCommand('markdown.showPreview', targetUri);
		}
	});
	return targetUri;
}
