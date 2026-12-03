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

// Bounded LRU cache for rendered markdown blocks so settled blocks and history never re-parse.
const MAX_CACHE_ENTRIES = 600;
const htmlCache = new Map<string, string>();

export function renderMarkdownHtml(source: string): string {
	if (!source) {
		return '';
	}
	const cached = htmlCache.get(source);
	if (cached !== undefined) {
		// Refresh LRU recency
		htmlCache.delete(source);
		htmlCache.set(source, cached);
		return cached;
	}
	const rendered = markdown.render(source);
	if (htmlCache.size >= MAX_CACHE_ENTRIES) {
		const oldest = htmlCache.keys().next().value;
		if (oldest !== undefined) {
			htmlCache.delete(oldest);
		}
	}
	htmlCache.set(source, rendered);
	return rendered;
}

const REFERENCE_DEF_RE = /^\s{0,3}\[[^\]]+\]:\s+/m;
const LIST_OR_INDENT_RE = /^(?:\s{2,}|\t|[-*+]\s|\d+[.)]\s|>\s|\|)/;

/**
 * Splits markdown into independent top-level blocks outside fenced code blocks.
 * During streaming, only the final block changes; all preceding blocks stay cached and untouched in the DOM,
 * turning O(N^2) streaming markdown re-parses into O(1) per chunk and preserving user text selection.
 */
export function splitMarkdownBlocks(source: string): string[] {
	if (!source) {
		return [];
	}
	// Reference-style links require full-document context.
	if (source.length < 400 || REFERENCE_DEF_RE.test(source)) {
		return [source];
	}

	const lines = source.split('\n');
	const blocks: string[] = [];
	let start = 0;
	let fenceChar = '';
	let fenceLen = 0;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const trimmed = line.trimStart();

		if (!fenceChar) {
			const open = /^(`{3,}|~{3,})/.exec(trimmed);
			if (open) {
				fenceChar = open[1][0];
				fenceLen = open[1].length;
				continue;
			}
		} else {
			if (trimmed.startsWith(fenceChar.repeat(fenceLen)) && trimmed.slice(fenceLen).trim() === '') {
				fenceChar = '';
				fenceLen = 0;
			}
			continue;
		}

		if (line.trim() === '' && i > start) {
			// Peek at next non-empty line: don't split inside loose lists, blockquotes, or tables.
			let next = i + 1;
			while (next < lines.length && lines[next].trim() === '') {
				next++;
			}
			if (next < lines.length && !LIST_OR_INDENT_RE.test(lines[next])) {
				const chunk = lines.slice(start, i).join('\n');
				if (chunk.trim()) {
					blocks.push(chunk);
				}
				start = next;
				i = next - 1;
			}
		}
	}

	const tail = lines.slice(start).join('\n');
	if (tail.trim() || blocks.length === 0) {
		blocks.push(tail);
	}
	return blocks;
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
