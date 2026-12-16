export interface SessionNamingInput {
	userMessage?: string;
	assistantReply?: string;
	branch?: string;
	files?: readonly string[];
	fallbackPreview?: string;
}

const DEFAULT_SYSTEM_PROMPT = [
	'Generate a concise, recognizable title for a coding assistant session.',
	'Rules:',
	'- Match the primary language of the conversation (Chinese: 6-16 characters; English: 3-7 words).',
	'- Capture the concrete task, bug, feature, or question.',
	'- If the user message is only a screenshot, image path, or file path, infer the task from the assistant reply.',
	'- Output ONLY the title text: no quotes, no markdown, no prefixes, no trailing period, no explanation.',
].join('\n');

const SYSTEM_TAG_NAMES = [
	'environment_context',
	'system-reminder',
	'system_reminder',
	'system',
	'instructions',
	'user_instructions',
	'permissions',
	'collaboration_mode',
	'attached_files',
	'handoff',
	'context',
	'metadata',
	'additional_metadata',
	'ide_opened_file',
	'ide_selection',
];

const SYSTEM_BLOCK_RE = new RegExp(
	`<(${SYSTEM_TAG_NAMES.join('|')})(?:\\b[^>]*)?>[\\s\\S]*?(?:<\\/\\1>|$)`,
	'gi',
);

const IMAGE_FILE_RE = /\.(png|jpe?g|gif|webp|bmp|svg|heic|tiff?)$/i;
const SCREENSHOT_NAME_RE = /^(cleanshot|screenshot|screen[\s_-]?shot|img|image|paste|clipboard|snip)/i;

const GENERIC_TITLES = new Set([
	'untitled session',
	'untitled',
	'new chat',
	'new session',
	'chat',
	'session',
	'[image]',
	'image',
]);

const BOILERPLATE_LINE_RE = /^(?:#{1,6}\s*(?:agents\.md|claude\.md|handoff\b|context\b|system\b|referenced files\b|attached files\b)|(?:referenced|attached)\s+files?\s*:|please continue the (?:task|conversation) below\b|context from previous session\b|---+$)/i;

export function normalizeChatCompletionsUrl(baseUrl: string): string {
	const trimmed = baseUrl.trim().replace(/\/+$/, '');
	if (!trimmed) {
		return '';
	}
	if (/\/chat\/completions$/i.test(trimmed)) {
		return trimmed;
	}
	return `${trimmed}/chat/completions`;
}

export function stripPromptNoise(raw: string | undefined): string {
	if (!raw) {
		return '';
	}
	let text = raw.replace(/\r\n?/g, '\n');

	// Remove injected XML-like system/context blocks (both closed and truncated unclosed).
	text = text.replace(SYSTEM_BLOCK_RE, '\n');

	// Remove fenced code blocks.
	text = text.replace(/```[\s\S]*?(?:```|$)/g, '\n');

	// Remove markdown images ![alt](url).
	text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_match, alt: string) => {
		const cleanAlt = alt.trim();
		if (!cleanAlt || IMAGE_FILE_RE.test(cleanAlt) || SCREENSHOT_NAME_RE.test(cleanAlt)) {
			return ' ';
		}
		return ` ${cleanAlt} `;
	});

	// Replace markdown links [label](url): strip image/file-path noise, keep readable link labels.
	text = text.replace(/\[([^\]]*)\]\(([^)]+)\)/g, (_match, label: string, href: string) => {
		const cleanLabel = label.trim();
		const cleanHref = href.trim();
		if (
			!cleanLabel
			|| IMAGE_FILE_RE.test(cleanLabel)
			|| IMAGE_FILE_RE.test(cleanHref)
			|| SCREENSHOT_NAME_RE.test(cleanLabel)
			|| cleanHref.startsWith('file://')
			|| cleanHref.startsWith('data:')
			|| cleanLabel.startsWith('/')
			|| /^[a-zA-Z]:\\/.test(cleanLabel)
		) {
			return ' ';
		}
		return ` ${cleanLabel} `;
	});

	// Strip bare data URLs and file:// URLs.
	text = text.replace(/data:[^\s)]+/gi, ' ');
	text = text.replace(/file:\/\/[^\s)\]>]+/gi, ' ');

	// Strip inline @/absolute/path or bare long absolute filesystem paths.
	text = text.replace(/@?(?:\/(?:Users|home|private|var|tmp|opt|etc|Volumes)\/[^\s,;)>\]]+|[A-Za-z]:\\[^\s,;)>\]]+)/g, ' ');

	// Strip leftover [Image] placeholders.
	text = text.replace(/\[image(?:\s*#?\d+)?\]/gi, ' ');

	// Filter noisy lines while keeping user intent.
	const kept: string[] = [];
	for (const rawLine of text.split('\n')) {
		const line = rawLine.trim();
		if (!line) continue;
		if (BOILERPLATE_LINE_RE.test(line)) continue;
		if (/^[-*•]?\s*`?[\w./-]+\.(?:png|jpe?g|gif|webp|svg)`?$/i.test(line)) continue;
		kept.push(line);
	}
	return kept.join('\n').trim();
}

export function truncateTitle(text: string, maxLength = 48): string {
	const compact = text.replace(/\s+/g, ' ').trim();
	if (compact.length <= maxLength) {
		return compact;
	}
	const slice = compact.slice(0, maxLength);
	const lastSpace = slice.lastIndexOf(' ');
	if (lastSpace >= Math.floor(maxLength * 0.6)) {
		return slice.slice(0, lastSpace).replace(/[,:;.\-–—]+$/, '').trim() + '…';
	}
	return slice.replace(/[,:;.\-–—]+$/, '').trim() + '…';
}

export function sanitizeSessionTitle(raw: string | undefined, maxLength = 48): string | undefined {
	const cleaned = stripPromptNoise(raw);
	if (!cleaned) {
		return undefined;
	}
	for (const rawLine of cleaned.split('\n')) {
		let candidate = rawLine
			.replace(/^(?:[-*•>]+|\d+[.)]|#{1,6})\s+/, '')
			.replace(/`([^`]+)`/g, '$1')
			.replace(/\*\*([^*]+)\*\*/g, '$1')
			.replace(/__([^_]+)__/g, '$1')
			.replace(/\s+/g, ' ')
			.trim();
		candidate = candidate.replace(/^["'“”‘’「」『』《》]+|["'“”‘’「」『』《》]+$/g, '').trim();
		if (!candidate) continue;
		if (GENERIC_TITLES.has(candidate.toLowerCase())) continue;
		if (candidate.length < 2) continue;
		return truncateTitle(candidate, maxLength);
	}
	return undefined;
}

export function normalizeGeneratedTitle(raw: string | undefined, maxLength = 50): string | undefined {
	if (!raw) {
		return undefined;
	}
	const text = raw.replace(/<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/gi, '').trim();
	if (!text) {
		return undefined;
	}
	const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
	if (!lines.length) {
		return undefined;
	}
	let candidate = lines[0]
		.replace(/^(?:title|session title|chat title|标题|会话标题)\s*[:：-]\s*/i, '')
		.replace(/^(?:[-*•>]+|#{1,6})\s+/, '')
		.replace(/[。．.!！;；,，:：]+$/, '')
		.replace(/^["'“”‘’「」『』《》`]+|["'“”‘’「」『』《》`]+$/g, '')
		.replace(/[。．.!！;；,，:：]+$/, '')
		.replace(/\s+/g, ' ')
		.trim();
	if (!candidate || GENERIC_TITLES.has(candidate.toLowerCase())) {
		return undefined;
	}
	return truncateTitle(candidate, maxLength);
}

export function needsAutoTitle(title: string | undefined): boolean {
	const trimmed = title?.trim();
	if (!trimmed) {
		return true;
	}
	const lower = trimmed.toLowerCase();
	if (GENERIC_TITLES.has(lower)) {
		return true;
	}
	if (/^(?:copilotcli|codex|agy):\/\//i.test(trimmed) || /^copilotcli:\//i.test(trimmed)) {
		return true;
	}
	if (trimmed.length > 72) {
		return true;
	}
	if (/[\r\n]/.test(trimmed)) {
		return true;
	}
	if (/file:\/\/|data:image\/|<\/?(?:environment_context|system-reminder|instructions|handoff)\b|!\[[^\]]*\]\(|\[[^\]]*\.(?:png|jpe?g|gif|webp)\]\(/i.test(trimmed)) {
		return true;
	}
	return false;
}

export function ruleFallbackTitle(input: SessionNamingInput, maxLength = 48): string | undefined {
	return sanitizeSessionTitle(input.userMessage, maxLength)
		|| sanitizeSessionTitle(input.assistantReply, maxLength)
		|| sanitizeSessionTitle(input.fallbackPreview, maxLength);
}

export function buildNamingMessages(
	input: SessionNamingInput,
	customSystemPrompt?: string,
): { system: string; user: string } {
	const system = customSystemPrompt?.trim() || DEFAULT_SYSTEM_PROMPT;
	const cleanUser = stripPromptNoise(input.userMessage).slice(0, 1200);
	const cleanAssistant = stripPromptNoise(input.assistantReply).slice(0, 1200);
	const fallback = !cleanUser && !cleanAssistant ? stripPromptNoise(input.fallbackPreview).slice(0, 1200) : '';

	const sections: string[] = [];
	if (input.branch?.trim()) {
		sections.push(`Worktree / Branch: ${input.branch.trim()}`);
	}
	if (input.files?.length) {
		sections.push(`Referenced files: ${input.files.slice(0, 6).join(', ')}`);
	}
	if (cleanUser) {
		sections.push(`User's first message:\n${cleanUser}`);
	} else if (input.userMessage?.trim()) {
		sections.push('User\'s first message: [Image / screenshot / attachment]');
	}
	if (cleanAssistant) {
		sections.push(`Assistant's first reply:\n${cleanAssistant}`);
	}
	if (fallback) {
		sections.push(`Session preview:\n${fallback}`);
	}
	sections.push('Respond with only the concise title.');
	return { system, user: sections.join('\n\n') };
}

export function pickPreferredVscodeLmModel<T extends { id?: string; family?: string; name?: string; vendor?: string }>(
	models: readonly T[],
	preferredFamily?: string,
): T | undefined {
	if (!models.length) {
		return undefined;
	}
	const familyNeedle = preferredFamily?.trim().toLowerCase();
	if (familyNeedle) {
		const exact = models.find(model =>
			model.family?.toLowerCase() === familyNeedle
			|| model.id?.toLowerCase() === familyNeedle
			|| model.name?.toLowerCase() === familyNeedle,
		);
		if (exact) return exact;
		const partial = models.find(model =>
			[model.family, model.id, model.name].some(field => field?.toLowerCase().includes(familyNeedle)),
		);
		if (partial) return partial;
	}
	const score = (model: T): number => {
		const hay = `${model.family ?? ''} ${model.id ?? ''} ${model.name ?? ''}`.toLowerCase();
		if (hay.includes('gpt-4o-mini') || hay.includes('gpt-4.1-mini') || hay.includes('gpt-5-mini')) return 0;
		if (hay.includes('flash-lite') || hay.includes('nano') || hay.includes('haiku')) return 1;
		if (hay.includes('mini') || hay.includes('flash') || hay.includes('lite') || hay.includes('turbo') || hay.includes('small')) return 2;
		if (hay.includes('gpt-4o') || hay.includes('gpt-4.1') || hay.includes('sonnet')) return 3;
		return 4;
	};
	return [...models].sort((a, b) => score(a) - score(b))[0];
}
