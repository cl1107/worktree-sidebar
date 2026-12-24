import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChatIdentity, DraftImage } from './chatDrafts';
import type { SessionExportData } from './sessionExport';
import { agentDisplayName, ChatAgent } from './sessionHistory';

export type ChatDriver = {
	readonly chat: ChatIdentity;
	nativeId(): string | undefined;
	hasConversation(): boolean;
	handoffSnapshot(): HandoffSnapshot;
	setInitialDraft(text: string, files?: readonly string[], images?: DraftImage[]): void;
	addFiles(files: readonly string[]): void;
	generateTitleNow?(): Promise<string | undefined>;
	renameInteractive?(): Promise<string | undefined>;
	applyTitle?(name: string): Promise<void>;
	exportSessionData?(): Promise<SessionExportData>;
};

export type HandoffMessage = {
	role: 'user' | 'assistant' | 'tool';
	label?: string;
	text: string;
};

export type HandoffSnapshot = {
	title?: string;
	nativeId?: string;
	files: string[];
	draft: string;
	messages: HandoffMessage[];
};

export type HandoffContext = HandoffSnapshot & {
	sourceAgent: ChatAgent;
	targetAgent: ChatAgent;
	cwd: string;
	branch: string;
};

const SECRET_PATTERNS: readonly [RegExp, string][] = [
	[/\b(sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED_API_KEY]'],
	[/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[REDACTED_GITHUB_TOKEN]'],
	[/\b(github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED_GITHUB_TOKEN]'],
	[/\b(AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_API_KEY]'],
	[/\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '[REDACTED_TOKEN]'],
	[/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/gi, '$1[REDACTED_TOKEN]'],
	[/-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g, '[REDACTED_PRIVATE_KEY]'],
	[/((?:api[_-]?key|secret|token|password|passwd)\s*[:=]\s*['"]?)[^\s'"]{8,}(['"]?)/gi, '$1[REDACTED]$2'],
];

export function redactSecrets(text: string): string {
	let result = text;
	for (const [pattern, replacement] of SECRET_PATTERNS) {
		result = result.replace(pattern, replacement);
	}
	return result;
}

function truncate(text: string, max: number): string {
	const cleaned = text.trim();
	if (cleaned.length <= max) {
		return cleaned;
	}
	return cleaned.slice(0, max - 1).trimEnd() + '…';
}

export function formatHandoffDocument(ctx: HandoffContext): string {
	const sourceLabel = agentDisplayName(ctx.sourceAgent);
	const targetLabel = agentDisplayName(ctx.targetAgent);
	const lines: string[] = [
		`# Session Handoff (${sourceLabel} → ${targetLabel})`,
		'',
		`- **Worktree**: ${ctx.branch} (\`${ctx.cwd}\`)`,
		`- **Source Agent**: ${sourceLabel}`,
		...(ctx.title ? [`- **Previous Title**: ${redactSecrets(ctx.title)}`] : []),
		...(ctx.nativeId ? [`- **Source Session ID**: \`${ctx.nativeId}\``] : []),
		`- **Created**: ${new Date().toISOString()}`,
		'',
	];

	if (ctx.files.length) {
		lines.push('## Referenced Files', '');
		for (const file of ctx.files) {
			lines.push(`- \`${file}\``);
		}
		lines.push('');
	}

	const userAndAssistant = ctx.messages.filter(m => m.role !== 'tool' && m.text.trim());
	const tools = ctx.messages.filter(m => m.role === 'tool' && m.text.trim());

	if (userAndAssistant.length) {
		lines.push('## Conversation History', '');
		const recent = userAndAssistant.slice(-24);
		if (userAndAssistant.length > recent.length) {
			lines.push(`_(Showing last ${recent.length} of ${userAndAssistant.length} messages)_`, '');
		}
		for (const entry of recent) {
			const heading = entry.role === 'user' ? '### User' : `### ${entry.label || sourceLabel}`;
			lines.push(heading, '', truncate(redactSecrets(entry.text), 4000), '');
		}
	}

	if (tools.length) {
		lines.push('## Recent Tool Activity', '');
		for (const tool of tools.slice(-15)) {
			const label = tool.label ? `${tool.label}: ` : '';
			lines.push(`- ${truncate(redactSecrets(label + tool.text).replace(/\s+/g, ' '), 240)}`);
		}
		lines.push('');
	}

	if (ctx.draft.trim()) {
		lines.push('## Next Task / Unsent Draft', '', redactSecrets(ctx.draft.trim()), '');
	}

	return lines.join('\n');
}

export async function writeHandoffDocument(ctx: HandoffContext): Promise<string> {
	const slug = ctx.branch.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'session';
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const fileName = `worktree-handoff-${slug}-${stamp}-${randomUUID().slice(0, 8)}.md`;
	const filePath = path.join(os.tmpdir(), fileName);
	await writeFile(filePath, formatHandoffDocument(ctx), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
	return filePath;
}

export function buildHandoffPrompt(ctx: HandoffContext, handoffFilePath: string): string {
	const sourceLabel = agentDisplayName(ctx.sourceAgent);
	const titlePart = ctx.title ? ` "${truncate(redactSecrets(ctx.title), 80)}"` : '';
	const parts: string[] = [
		`/handoff Continue from ${sourceLabel} session${titlePart} on ${ctx.branch}.`,
		`Read the handoff document at: ${handoffFilePath}`,
	];

	const lastUser = [...ctx.messages].reverse().find(m => m.role === 'user' && m.text.trim());
	const lastAssistant = [...ctx.messages].reverse().find(m => m.role === 'assistant' && m.text.trim());
	if (lastUser || lastAssistant) {
		parts.push('', 'Quick summary:');
		if (lastUser) {
			parts.push(`- Last user request: ${truncate(redactSecrets(lastUser.text).replace(/\s+/g, ' '), 240)}`);
		}
		if (lastAssistant) {
			parts.push(`- Last ${sourceLabel} response: ${truncate(redactSecrets(lastAssistant.text).replace(/\s+/g, ' '), 280)}`);
		}
	}

	if (ctx.draft.trim()) {
		parts.push('', 'Next step:', redactSecrets(ctx.draft.trim()));
	}

	return parts.join('\n');
}
