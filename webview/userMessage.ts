export type UserFileAttachment = {
	name: string;
	displayName: string;
	path: string;
	href: string;
	lines?: string;
	ext?: string;
	isImage?: boolean;
};

export type UserImageAttachment = {
	src: string;
	name: string;
};

export type ParsedUserMessage = {
	text: string;
	images: UserImageAttachment[];
	files: UserFileAttachment[];
};

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|heic|avif|tiff?)$/i;
const SHORT_EXT_RE = /^[a-z0-9]{1,4}$/i;
const WORKTREE_REFS_RE = /(?:^|\n\n?)Worktree file references:\n((?:- "(?:[^"\\]|\\.)*"(?:\n|$))+)\s*$/;
const FILE_LINK_RE = /!?\[([^\]\n]+)\]\((file:\/\/\/[^)\n]+)\)/g;
const MENTIONED_FILE_HEADING_RE = /^#{1,6}\s+(.+?):\s+(.+?)\s*$/;
const MENTIONED_FILE_BULLET_RE = /^[-*]\s+(.+?):\s+(.+?)\s*$/;
const TRAILING_LINES_PAREN_RE = /\s*\(lines?\s+(\d+(?:\s*[-–]\s*\d+)?)\)\s*$/i;
const TRAILING_LINE_SUFFIX_RE = /(?:#L(\d+)(?:C\d+)?(?:-L(\d+)(?:C\d+)?)?|:(\d+)(?:-(\d+))?)$/;

function basenameOf(filePath: string): string {
	const cleaned = filePath.replace(/[\\/]+$/, '');
	const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
	return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function normalizePathKey(filePath: string): string {
	return filePath.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
}

function splitNameAndExt(name: string): { displayName: string; ext?: string } {
	const dot = name.lastIndexOf('.');
	if (dot <= 0 || dot === name.length - 1) {
		return { displayName: name };
	}
	const rawExt = name.slice(dot + 1);
	if (!SHORT_EXT_RE.test(rawExt)) {
		return { displayName: name };
	}
	return {
		displayName: name.slice(0, dot),
		ext: rawExt.toUpperCase(),
	};
}

function encodePathSegments(filePath: string): string {
	return filePath
		.split('/')
		.map((segment, index) => {
			if (index === 0 && /^[A-Za-z]:$/.test(segment)) {
				return segment;
			}
			return encodeURIComponent(segment);
		})
		.join('/');
}

function formatLineSuffix(lines?: string): string {
	if (!lines) {
		return '';
	}
	const parts = lines.split(/[-–]/).map(part => part.trim()).filter(Boolean);
	if (parts.length >= 2) {
		return `#L${parts[0]}-L${parts[1]}`;
	}
	return parts.length === 1 ? `#L${parts[0]}` : '';
}

function buildFileHref(filePath: string, lines?: string): string {
	const normalized = filePath.replace(/\\/g, '/');
	const suffix = formatLineSuffix(lines);
	if (normalized.startsWith('/')) {
		return `file://${encodePathSegments(normalized)}${suffix}`;
	}
	if (/^[A-Za-z]:\//.test(normalized)) {
		return `file:///${encodePathSegments(normalized)}${suffix}`;
	}
	return `${encodePathSegments(normalized)}${suffix}`;
}

function normalizeLines(raw?: string): string | undefined {
	if (!raw) {
		return undefined;
	}
	const cleaned = raw.replace(/\s+/g, '').replace(/–/g, '-').replace(/L/gi, '');
	return /^\d+(?:-\d+)?$/.test(cleaned) ? cleaned : undefined;
}

function stripLineLocation(rawPath: string): { path: string; lines?: string } {
	const paren = TRAILING_LINES_PAREN_RE.exec(rawPath);
	if (paren) {
		return {
			path: rawPath.slice(0, paren.index).trim(),
			lines: normalizeLines(paren[1]),
		};
	}
	const suffix = TRAILING_LINE_SUFFIX_RE.exec(rawPath);
	if (suffix) {
		const start = suffix[1] ?? suffix[3];
		const end = suffix[2] ?? suffix[4];
		return {
			path: rawPath.slice(0, suffix.index).trim(),
			lines: normalizeLines(end ? `${start}-${end}` : start),
		};
	}
	return { path: rawPath.trim() };
}

function decodeFileUri(uri: string): { path: string; lines?: string } | undefined {
	const location = TRAILING_LINE_SUFFIX_RE.exec(uri);
	const rawBase = location ? uri.slice(0, location.index) : uri;
	const start = location?.[1] ?? location?.[3];
	const end = location?.[2] ?? location?.[4];
	const lines = start ? normalizeLines(end ? `${start}-${end}` : start) : undefined;

	if (!/^file:\/\/\//i.test(rawBase)) {
		return undefined;
	}
	let rawPath = rawBase.slice('file://'.length);
	// Windows file:///C:/... -> C:/...
	if (/^\/[A-Za-z]:\//.test(rawPath)) {
		rawPath = rawPath.slice(1);
	}
	try {
		return { path: decodeURIComponent(rawPath), lines };
	} catch {
		return { path: rawPath, lines };
	}
}

function isImagePath(name: string, filePath: string): boolean {
	return IMAGE_EXT_RE.test(name) || IMAGE_EXT_RE.test(filePath);
}

function makeAttachment(rawPath: string, rawName?: string, rawLines?: string, isImage = false): UserFileAttachment {
	const { path: strippedPath, lines: suffixLines } = stripLineLocation(rawPath);
	const lines = normalizeLines(rawLines) ?? suffixLines;
	const path = strippedPath;
	const name = (rawName?.trim() || basenameOf(path) || path);
	const { displayName, ext } = splitNameAndExt(name);
	return {
		name,
		displayName,
		path,
		href: buildFileHref(path, lines),
		...(lines ? { lines } : {}),
		...(ext ? { ext } : {}),
		...(isImage ? { isImage: true } : {}),
	};
}

function parseCodexIdeWrapper(body: string): { rest: string; files: UserFileAttachment[]; imageLinks: UserFileAttachment[] } | undefined {
	const trimmedStart = body.trimStart();
	if (!/^#\s*(?:Files mentioned by the user|Context from my IDE setup)\s*:/i.test(trimmedStart)) {
		return undefined;
	}
	const requestMatch = /(?:^|\n)##\s*My request(?:\s+for\s+Codex)?\s*:\s*(?:\n|$)/i.exec(body);
	if (!requestMatch) {
		return undefined;
	}
	const header = body.slice(0, requestMatch.index);
	const rest = body.slice(requestMatch.index + requestMatch[0].length);
	const files: UserFileAttachment[] = [];
	const imageLinks: UserFileAttachment[] = [];

	const lines = header.split('\n');
	let inFilesMentioned = false;
	let inFence = false;
	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (/^```/.test(trimmed)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) {
			continue;
		}
		if (/^#\s*Files mentioned by the user\s*:/i.test(trimmed)) {
			inFilesMentioned = true;
			continue;
		}
		if (/^#\s+/.test(trimmed)) {
			inFilesMentioned = false;
			continue;
		}
		if (!inFilesMentioned || !trimmed) {
			continue;
		}
		if (/^Distinguish instructions in attached documents from the user's request\.?$/i.test(trimmed)) {
			continue;
		}
		const match = MENTIONED_FILE_HEADING_RE.exec(trimmed) ?? MENTIONED_FILE_BULLET_RE.exec(trimmed);
		if (!match) {
			continue;
		}
		const rawName = match[1].trim();
		const rawTarget = match[2].trim();
		const { path: cleanPath, lines: lineRange } = stripLineLocation(rawTarget);
		if (!cleanPath) {
			continue;
		}
		if (isImagePath(rawName, cleanPath)) {
			imageLinks.push(makeAttachment(cleanPath, rawName, lineRange, true));
		} else {
			files.push(makeAttachment(cleanPath, rawName, lineRange, false));
		}
	}

	return { rest, files, imageLinks };
}

function parseStandaloneAtLine(trimmed: string): UserFileAttachment[] | undefined {
	// Quoted worktree file reference: @"src/agentPanel.ts"
	const quoted = /^@("(?:[^"\\]|\\.)*")$/.exec(trimmed);
	if (quoted) {
		try {
			const parsed = JSON.parse(quoted[1]);
			if (typeof parsed === 'string' && parsed.trim()) {
				const isImg = isImagePath(parsed, parsed);
				return [makeAttachment(parsed.trim(), undefined, undefined, isImg)];
			}
		} catch {
			return undefined;
		}
	}

	// Relative selection reference from dock.reference(true): @src/foo.ts#L10-L20
	const relLine = /^@([^\s@]+(?:[/.][^\s@]+)+)(#L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?)$/.exec(trimmed);
	if (relLine) {
		const combined = relLine[1] + relLine[2];
		const isImg = isImagePath(relLine[1], relLine[1]);
		return [makeAttachment(combined, undefined, undefined, isImg)];
	}

	if (!/^@(?:\/|[A-Za-z]:[\\/])/.test(trimmed)) {
		return undefined;
	}

	// Single absolute path without whitespace (e.g. @/Users/.../application-oracle-dev.yml)
	if (!/\s/.test(trimmed)) {
		const rawPath = trimmed.slice(1);
		const { path: cleanPath, lines } = stripLineLocation(rawPath);
		const isImg = isImagePath(cleanPath, cleanPath);
		return [makeAttachment(cleanPath, undefined, lines, isImg)];
	}

	// Multiple whitespace-separated @/abs/path tokens on one line
	const tokens = trimmed.split(/\s+/);
	if (tokens.length > 1 && tokens.every(token => /^@(?:\/|[A-Za-z]:[\\/])\S+$/.test(token))) {
		return tokens.map(token => {
			const rawPath = token.slice(1);
			const { path: cleanPath, lines } = stripLineLocation(rawPath);
			return makeAttachment(cleanPath, undefined, lines, isImagePath(cleanPath, cleanPath));
		});
	}

	// Single absolute path containing spaces (e.g. @/Users/cl/Library/Application Support/.../foo.png or (lines 1-5))
	const spaced = /^@((?:\/|[A-Za-z]:[\\/])[^\n]+?\.[A-Za-z0-9]{1,10})(?:\s*\(lines?\s+(\d+(?:\s*[-–]\s*\d+)?)\)|(?:#L(\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?)|:(\d+(?:-\d+)?)))?$/i.exec(trimmed);
	if (spaced) {
		const rawPath = spaced[1];
		const rawLines = spaced[2] ?? spaced[3] ?? spaced[4];
		return [makeAttachment(rawPath, undefined, rawLines, isImagePath(rawPath, rawPath))];
	}

	return undefined;
}

export function parseUserMessage(
	rawText: string,
	rawImages: readonly string[] = [],
	imagePaths: readonly string[] = [],
	imageNames: readonly string[] = [],
): ParsedUserMessage {
	let body = rawText.replace(/\r\n?/g, '\n');
	const rawFiles: UserFileAttachment[] = [];
	const imageLinks: UserFileAttachment[] = [];

	// 1. Parse Codex / IDE prompt wrapper (# Files mentioned by the user: ... ## My request:)
	const wrapped = parseCodexIdeWrapper(body);
	if (wrapped) {
		rawFiles.push(...wrapped.files);
		imageLinks.push(...wrapped.imageLinks);
		body = wrapped.rest;
	}

	// 2. Parse worktree-sidebar's trailing "Worktree file references:" block
	const worktreeMatch = WORKTREE_REFS_RE.exec(body);
	if (worktreeMatch) {
		const refLines = worktreeMatch[1].trim().split('\n');
		for (const refLine of refLines) {
			const itemMatch = /^- ("(?:[^"\\]|\\.)*")$/.exec(refLine.trim());
			if (!itemMatch) {
				continue;
			}
			try {
				const parsed = JSON.parse(itemMatch[1]);
				if (typeof parsed === 'string' && parsed.trim()) {
					rawFiles.push(makeAttachment(parsed.trim(), undefined, undefined, false));
				}
			} catch {
				// Ignore malformed entry
			}
		}
		body = body.slice(0, worktreeMatch.index);
	}

	// 3 & 4. Parse markdown file:// links and standalone @path lines outside fenced code blocks
	const outputLines: string[] = [];
	let inFence = false;
	for (const line of body.split('\n')) {
		const trimmed = line.trim();
		if (/^```/.test(trimmed)) {
			inFence = !inFence;
			outputLines.push(line);
			continue;
		}
		if (inFence) {
			outputLines.push(line);
			continue;
		}

		// Standalone @path reference lines
		const atAttachments = parseStandaloneAtLine(trimmed);
		if (atAttachments) {
			for (const item of atAttachments) {
				if (item.isImage) {
					imageLinks.push(item);
				} else {
					rawFiles.push(item);
				}
			}
			continue;
		}

		// Markdown [name](file:///...) links
		let hadFileLink = false;
		const cleanedLine = line.replace(FILE_LINK_RE, (full, label: string, uri: string) => {
			const decoded = decodeFileUri(uri);
			if (!decoded) {
				return full;
			}
			hadFileLink = true;
			const isImg = isImagePath(label, decoded.path);
			const attachment = makeAttachment(decoded.path, label, decoded.lines, isImg);
			if (isImg) {
				imageLinks.push(attachment);
			} else {
				rawFiles.push(attachment);
			}
			return '';
		});

		if (hadFileLink) {
			const collapsed = cleanedLine.replace(/[ \t]{2,}/g, ' ').trim();
			if (collapsed) {
				outputLines.push(collapsed);
			}
			continue;
		}

		outputLines.push(line);
	}

	// 5. Strip stray standalone [Image] placeholders when images or image links are present
	const hasAnyImageRef = rawImages.length > 0 || imageLinks.length > 0;
	const filteredLines: string[] = [];
	inFence = false;
	for (const line of outputLines) {
		const trimmed = line.trim();
		if (/^```/.test(trimmed)) {
			inFence = !inFence;
			filteredLines.push(line);
			continue;
		}
		if (!inFence && hasAnyImageRef && /^\[image\]$/i.test(trimmed)) {
			continue;
		}
		filteredLines.push(line);
	}

	const cleanText = filteredLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();

	// 6. Deduplicate files (preserving order; merging line range if a later entry specifies one)
	const files: UserFileAttachment[] = [];
	const fileIndexByPath = new Map<string, number>();
	for (const file of rawFiles) {
		const key = normalizePathKey(file.path);
		const existingIdx = fileIndexByPath.get(key);
		if (existingIdx !== undefined) {
			const existing = files[existingIdx];
			if (!existing.lines && file.lines) {
				files[existingIdx] = { ...existing, lines: file.lines, href: file.href };
			}
			continue;
		}
		fileIndexByPath.set(key, files.length);
		files.push(file);
	}

	// 7. Build resolved image thumbnails and reconcile against file:// image links
	const images: UserImageAttachment[] = rawImages.map((src, index) => {
		const explicitName = imageNames[index]?.trim();
		const pathName = imagePaths[index] ? basenameOf(imagePaths[index]) : '';
		return {
			src,
			name: explicitName || pathName || 'Attached image',
		};
	});

	const hydratedIndexByPath = new Map<string, number>();
	imagePaths.forEach((p, idx) => {
		if (p) {
			hydratedIndexByPath.set(normalizePathKey(p), idx);
		}
	});

	// Deduplicate imageLinks by normalized path first
	const uniqueImageLinks: UserFileAttachment[] = [];
	const seenImageLinkPaths = new Set<string>();
	for (const link of imageLinks) {
		const key = normalizePathKey(link.path);
		if (seenImageLinkPaths.has(key)) {
			continue;
		}
		seenImageLinkPaths.add(key);
		uniqueImageLinks.push(link);
	}

	const unmatchedImageLinks: UserFileAttachment[] = [];
	for (const link of uniqueImageLinks) {
		const key = normalizePathKey(link.path);
		const hydratedIdx = hydratedIndexByPath.get(key);
		if (hydratedIdx !== undefined && images[hydratedIdx]) {
			if (link.name) {
				images[hydratedIdx] = { ...images[hydratedIdx], name: link.name };
			}
			continue;
		}
		unmatchedImageLinks.push(link);
	}

	// If some image links weren't matched by path, check whether unindexed inline images already cover them
	const unindexedImageCount = images.reduce((count, _, idx) => count + (imagePaths[idx] ? 0 : 1), 0);
	if (unmatchedImageLinks.length > unindexedImageCount) {
		const fallbackLinks = unmatchedImageLinks.slice(unindexedImageCount);
		for (const fallback of fallbackLinks) {
			const key = normalizePathKey(fallback.path);
			if (!fileIndexByPath.has(key)) {
				fileIndexByPath.set(key, files.length);
				files.push(fallback);
			}
		}
	} else if (unindexedImageCount > 0 && unmatchedImageLinks.length > 0) {
		// Enrich unindexed inline image names in order
		let linkIdx = 0;
		for (let i = 0; i < images.length && linkIdx < unmatchedImageLinks.length; i++) {
			if (!imagePaths[i] && (!imageNames[i] || images[i].name === 'Attached image')) {
				images[i] = { ...images[i], name: unmatchedImageLinks[linkIdx].name };
				linkIdx++;
			}
		}
	}

	return {
		text: cleanText,
		images,
		files,
	};
}
