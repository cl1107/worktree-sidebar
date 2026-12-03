import MarkdownIt from 'markdown-it';

const COPY_SVG = '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.75 5.75h6.5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-6.5a1 1 0 0 1-1-1v-6.5a1 1 0 0 1 1-1Z"/><path d="M10.25 5.75V3.75a1 1 0 0 0-1-1h-5.5a1 1 0 0 0-1 1v5.5a1 1 0 0 0 1 1h2"/></svg>';

function createMarkdownInstance(): MarkdownIt {
	const md = new MarkdownIt({ html: false, linkify: true });
	const escapeHtml = md.utils.escapeHtml;

	md.validateLink = (url: string) => {
		if (/^https?:\/\//i.test(url)) {
			return true;
		}
		if (/^file:\/\/\/[^/\\?#]/i.test(url)) {
			return true;
		}
		if (/^(?:command|javascript|vbscript|data|file|vscode(?:-insiders)?):/i.test(url)) {
			return false;
		}
		const file = url.replace(/:\d+(?::\d+)?$/, '');
		return !/^[\\/]{2}/.test(file) && (!/^[a-z][a-z\d+.-]*:/i.test(file) || /^[a-z]:[\\/]/i.test(file));
	};

	md.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
		const token = tokens[index];
		const href = token.attrGet('href');
		if (href !== null) {
			token.attrSet('data-href', href);
		}
		token.attrSet('href', '#');
		return renderer.renderToken(tokens, index, options);
	};

	md.renderer.rules.image = (tokens, index, options, _env, renderer) => {
		const token = tokens[index];
		const alt = escapeHtml(renderer.renderInlineAsText(token.children ?? [], options, {}));
		const src = token.attrGet('src');
		if (
			!src
			|| src.length > 4096
			|| src.startsWith('#')
			|| /^[\\/]{2}/.test(src)
			|| (/^[a-z][a-z\d+.-]*:/i.test(src) && !/^[a-z]:[\\/]/i.test(src))
		) {
			return alt;
		}
		return `<button type="button" class="secondary chat-image-preview" data-image-source="${escapeHtml(src)}" data-image-alt="${alt}">${alt ? 'Preview ' + alt : 'Preview image'}</button>`;
	};

	// Fallback renderer for nested code blocks inside lists/blockquotes (top-level fences use native CodeBlockView).
	const renderCodeFrame = (codeContent: string, lang: string): string => {
		const safeLang = escapeHtml(lang || 'code');
		const langClass = lang ? ` class="language-${escapeHtml(lang)}"` : '';
		return `<div class="code-frame"><div class="code-toolbar"><span class="code-lang">${safeLang}</span><button type="button" class="ghost-action copy-message code-copy-btn" aria-label="Copy code block">${COPY_SVG}<span>Copy</span></button></div><pre><code${langClass}>${escapeHtml(codeContent)}</code></pre></div>\n`;
	};

	md.renderer.rules.fence = (tokens, index) => {
		const token = tokens[index];
		const info = token.info ? md.utils.unescapeAll(token.info).trim() : '';
		const lang = info ? info.split(/\s+/g)[0] ?? '' : '';
		return renderCodeFrame(token.content, lang);
	};

	md.renderer.rules.code_block = (tokens, index) => {
		const token = tokens[index];
		return renderCodeFrame(token.content, '');
	};

	return md;
}

const markdown = createMarkdownInstance();

// Bounded LRU cache (by both entry count and total HTML character budget) for STABLE blocks only.
// Streaming tail prefixes are never cached so they cannot evict settled history blocks.
const MAX_CACHE_ENTRIES = 600;
const MAX_CACHE_CHARS = 2 * 1024 * 1024;
const htmlCache = new Map<string, string>();
let cachedChars = 0;

export function renderMarkdownHtml(source: string, cacheable = true): string {
	if (!source) {
		return '';
	}
	const cached = htmlCache.get(source);
	if (cached !== undefined) {
		htmlCache.delete(source);
		htmlCache.set(source, cached);
		return cached;
	}
	const rendered = markdown.render(source);
	if (cacheable && rendered.length <= MAX_CACHE_CHARS / 2) {
		while (htmlCache.size >= MAX_CACHE_ENTRIES || cachedChars + rendered.length > MAX_CACHE_CHARS) {
			const oldest = htmlCache.entries().next().value as [string, string] | undefined;
			if (!oldest) {
				break;
			}
			htmlCache.delete(oldest[0]);
			cachedChars -= oldest[1].length;
		}
		htmlCache.set(source, rendered);
		cachedChars += rendered.length;
	}
	return rendered;
}

export function getMarkdownCacheStats(): { entries: number; chars: number } {
	return { entries: htmlCache.size, chars: cachedChars };
}

export type MarkdownBlock =
	| { kind: 'markdown'; text: string; stable: boolean }
	| { kind: 'code'; lang: string; code: string; closed: boolean; stable: boolean };

const REFERENCE_DEF_LINE_RE = /^ {0,3}\[[^\]]+\]:\s+/;
const CONTINUATION_LINE_RE = /^(?: {2,}|\t| {0,3}(?:[-*+]\s|\d{1,9}[.)]\s|>|\||(?:=+|-+)[ \t]*$))/;
const OPEN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const BLOCK_CONTINUATION_START_RE = /^ {0,3}(?:[-*+]\s|\d{1,9}[.)]\s|>)/;

function matchOpenFence(line: string): { char: string; len: number; lang: string } | null {
	const match = OPEN_FENCE_RE.exec(line);
	if (!match) {
		return null;
	}
	const marker = match[1];
	const rest = match[2];
	// CommonMark: backtick fence info strings cannot contain backticks.
	if (marker[0] === '`' && rest.includes('`')) {
		return null;
	}
	const info = markdown.utils.unescapeAll(rest).trim();
	const lang = info ? info.split(/\s+/g)[0] ?? '' : '';
	return { char: marker[0], len: marker.length, lang };
}

function isClosingFence(line: string, fenceChar: string, fenceLen: number): boolean {
	let i = 0;
	while (i < line.length && i < 3 && line[i] === ' ') {
		i++;
	}
	let count = 0;
	while (i < line.length && line[i] === fenceChar) {
		count++;
		i++;
	}
	if (count < fenceLen) {
		return false;
	}
	while (i < line.length) {
		const ch = line[i];
		if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
			return false;
		}
		i++;
	}
	return true;
}

function isBlankLine(line: string): boolean {
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
			return false;
		}
	}
	return true;
}

/**
 * Cursor-based incremental Markdown block scanner.
 * Scans ONLY newly appended characters in O(delta) time without re-splitting prior lines,
 * freezes completed top-level markdown and fenced code blocks with stable object identity,
 * and exposes top-level fenced code blocks directly for native O(1) streaming CodeBlockView.
 */
export class IncrementalMarkdownScanner {
	private committed: MarkdownBlock[] = [];
	private lastSource = '';
	private scanPos = 0;
	private activeStart = 0;
	private pendingBlankPos = -1;
	private inListOrQuote = false;
	private fence: { char: string; len: number; lang: string; codeStart: number } | null = null;
	private hasRefDef = false;

	reset(): void {
		this.committed = [];
		this.lastSource = '';
		this.scanPos = 0;
		this.activeStart = 0;
		this.pendingBlankPos = -1;
		this.inListOrQuote = false;
		this.fence = null;
		this.hasRefDef = false;
	}

	update(source: string, settled = false): MarkdownBlock[] {
		if (!source) {
			if (this.lastSource) {
				this.reset();
			}
			return [];
		}

		// Reset if text was replaced/truncated instead of purely appended.
		if (
			this.lastSource.length > source.length
			|| (this.lastSource.length > 0 && !source.startsWith(this.lastSource))
		) {
			this.reset();
		}

		if (this.hasRefDef) {
			this.lastSource = source;
			return [{ kind: 'markdown', text: source, stable: settled }];
		}

		// Scan only complete lines (ending with '\n') starting from scanPos.
		let pos = this.scanPos;
		while (pos < source.length) {
			const nl = source.indexOf('\n', pos);
			if (nl === -1) {
				break;
			}
			const rawLine = source.slice(pos, nl);
			const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
			const nextPos = nl + 1;

			this.processCompleteLine(source, line, pos, nextPos);
			pos = nextPos;

			if (this.hasRefDef) {
				this.scanPos = pos;
				this.lastSource = source;
				return [{ kind: 'markdown', text: source, stable: settled }];
			}
		}

		this.scanPos = pos;
		this.lastSource = source;

		// If the incomplete trailing line is itself a reference-link definition, render full document cleanly.
		if (!this.fence && this.scanPos < source.length && REFERENCE_DEF_LINE_RE.test(source.slice(this.scanPos))) {
			return [{ kind: 'markdown', text: source, stable: settled }];
		}

		// Build active tail block from activeStart..source.length (or active open fence).
		const tail = this.buildTailBlock(source, settled);
		if (!tail) {
			return this.committed.slice();
		}
		return [...this.committed, tail];
	}

	private processCompleteLine(source: string, line: string, lineStart: number, nextPos: number): void {
		if (this.fence) {
			if (isClosingFence(line, this.fence.char, this.fence.len)) {
				const code = source.slice(this.fence.codeStart, lineStart);
				this.committed.push({
					kind: 'code',
					lang: this.fence.lang,
					code,
					closed: true,
					stable: true,
				});
				this.fence = null;
				this.activeStart = nextPos;
				this.pendingBlankPos = -1;
				this.inListOrQuote = false;
			}
			return;
		}

		if (REFERENCE_DEF_LINE_RE.test(line)) {
			this.hasRefDef = true;
			return;
		}

		if (isBlankLine(line)) {
			if (this.activeStart === lineStart) {
				// Skip leading blank lines before a block begins.
				this.activeStart = nextPos;
			} else if (this.pendingBlankPos === -1) {
				this.pendingBlankPos = lineStart;
			}
			return;
		}

		// Non-blank line outside a fence: check for top-level fenced code block opening.
		// Inside a list/blockquote, indented fences belong to the list/blockquote so markdown-it renders them in-place.
		const isIndented = line.startsWith(' ') || line.startsWith('\t');
		const canOpenTopFence = !this.inListOrQuote || (this.pendingBlankPos !== -1 && !isIndented);
		if (canOpenTopFence) {
			const opened = matchOpenFence(line);
			if (opened) {
				const endBeforeFence = this.pendingBlankPos !== -1 ? this.pendingBlankPos : lineStart;
				if (endBeforeFence > this.activeStart) {
					const chunk = source.slice(this.activeStart, endBeforeFence).replace(/\n+$/, '');
					if (chunk.trim()) {
						this.committed.push({ kind: 'markdown', text: chunk, stable: true });
					}
				}
				this.fence = {
					char: opened.char,
					len: opened.len,
					lang: opened.lang,
					codeStart: nextPos,
				};
				this.activeStart = lineStart;
				this.pendingBlankPos = -1;
				this.inListOrQuote = false;
				return;
			}
		}

		// If we saw a blank line earlier and this new non-blank line does NOT continue a list/indent/table/Setext,
		// commit the previous markdown block and start a fresh one!
		if (this.pendingBlankPos !== -1) {
			if (!CONTINUATION_LINE_RE.test(line)) {
				const chunk = source.slice(this.activeStart, this.pendingBlankPos).replace(/\n+$/, '');
				if (chunk.trim()) {
					this.committed.push({ kind: 'markdown', text: chunk, stable: true });
				}
				this.activeStart = lineStart;
				this.inListOrQuote = BLOCK_CONTINUATION_START_RE.test(line);
			}
			this.pendingBlankPos = -1;
		} else if (this.activeStart === lineStart) {
			this.inListOrQuote = BLOCK_CONTINUATION_START_RE.test(line);
		}
	}

	private buildTailBlock(source: string, settled: boolean): MarkdownBlock | null {
		if (this.fence) {
			const trailingLine = source.slice(this.scanPos);
			const cleanTrailing = trailingLine.endsWith('\r') ? trailingLine.slice(0, -1) : trailingLine;
			if (settled && cleanTrailing && isClosingFence(cleanTrailing, this.fence.char, this.fence.len)) {
				return {
					kind: 'code',
					lang: this.fence.lang,
					code: source.slice(this.fence.codeStart, this.scanPos),
					closed: true,
					stable: true,
				};
			}
			// While streaming, if the partial last line looks like a closing fence in progress (e.g. "``" or "```"),
			// hide that tentative marker line until '\n' confirms it or turns out to be normal code.
			const maybeClosing = !settled && cleanTrailing.length > 0 && /^ {0,3}[`~]+$/.test(cleanTrailing) && cleanTrailing.trimStart()[0] === this.fence.char;
			const codeEnd = maybeClosing ? this.scanPos : source.length;
			return {
				kind: 'code',
				lang: this.fence.lang,
				code: source.slice(this.fence.codeStart, codeEnd),
				closed: settled,
				stable: settled,
			};
		}

		if (this.activeStart >= source.length) {
			return null;
		}
		const tail = source.slice(this.activeStart);
		if (!tail.trim()) {
			return null;
		}
		return {
			kind: 'markdown',
			text: tail,
			stable: settled,
		};
	}
}

const copyTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

export function flashCopiedButton(button: HTMLElement, labelNode: HTMLElement | null, defaultText = 'Copy'): void {
	const target = labelNode ?? button;
	const existing = copyTimers.get(button);
	if (existing !== undefined) {
		clearTimeout(existing);
	}
	target.textContent = 'Copied';
	button.dataset.copied = 'true';
	copyTimers.set(
		button,
		setTimeout(() => {
			target.textContent = defaultText;
			delete button.dataset.copied;
			copyTimers.delete(button);
		}, 1400),
	);
}
