import type { JSX } from '@solidjs/web';

type IconProps = {
	class?: string;
};

export function PlusIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M8 3.25v9.5M3.25 8h9.5" />
		</svg>
	);
}

export function HistoryIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M3 8a5 5 0 1 0 1.46-3.54L3 5.92" />
			<path d="M3 3.25v2.67h2.67" />
			<path d="M8 5.25V8l2 1.25" />
		</svg>
	);
}

export function MoreIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<circle cx="3.5" cy="8" r="1.1" fill="currentColor" stroke="none" />
			<circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none" />
			<circle cx="12.5" cy="8" r="1.1" fill="currentColor" stroke="none" />
		</svg>
	);
}

export function ImageIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<rect x="2.25" y="2.75" width="11.5" height="10.5" rx="2" />
			<circle cx="5.75" cy="6" r="1" />
			<path d="M3 11.75l3.25-3.25 2.5 2.5 1.75-1.75 2.5 2.5" />
		</svg>
	);
}

export function AtIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<circle cx="8" cy="8" r="2.25" />
			<path d="M10.25 8v.75a1.75 1.75 0 0 0 3.5 0V8a5.75 5.75 0 1 0-2.5 4.75" />
		</svg>
	);
}

export function SkillIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M9.75 2.75 6.25 13.25" />
		</svg>
	);
}

export function ShieldIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M8 2.25 12.75 4v3.75c0 3.05-2.05 5.25-4.75 6-2.7-.75-4.75-2.95-4.75-6V4z" />
		</svg>
	);
}

export function ChevronDownIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon icon-chevron'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M4.5 6.5 8 10l3.5-3.5" />
		</svg>
	);
}

export function ChevronRightIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon disclosure-chevron'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M6 4.25 10 8l-4 3.75" />
		</svg>
	);
}

export function ThinkingIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon icon-effort'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M6.25 12.25h3.5M6.75 14h2.5M5.75 9.75c-.95-.78-1.5-1.88-1.5-3.1a3.75 3.75 0 1 1 7.5 0c0 1.22-.55 2.32-1.5 3.1-.45.37-.75.9-.75 1.5h-3c0-.6-.3-1.13-.75-1.5Z" />
		</svg>
	);
}

export function SearchIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon icon-search'} viewBox="0 0 16 16" aria-hidden="true">
			<circle cx="7" cy="7" r="4.25" />
			<path d="m10.25 10.25 3 3" />
		</svg>
	);
}

export function SteerIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M3.25 3.5v4.25a2 2 0 0 0 2 2h7.25" />
			<path d="m9.75 7 2.75 2.75-2.75 2.75" />
		</svg>
	);
}

export function StopIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" stroke="none" />
		</svg>
	);
}

export function ArrowUpIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M8 12.5V3.75" />
			<path d="M4.25 7.25 8 3.5l3.75 3.75" />
		</svg>
	);
}

export function QueueArrowUpIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M8 12.25V3.75" />
			<path d="M4.5 7.25 8 3.75l3.5 3.5" />
		</svg>
	);
}

export function QueueArrowDownIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M8 3.75v8.5" />
			<path d="M4.5 8.75 8 12.25l3.5-3.5" />
		</svg>
	);
}

export function CheckIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon picker-check'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M3.5 8.5 6.5 11.5 12.5 5" />
		</svg>
	);
}

export function CopyIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M5.75 5.75h6.5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-6.5a1 1 0 0 1-1-1v-6.5a1 1 0 0 1 1-1Z" />
			<path d="M10.25 5.75V3.75a1 1 0 0 0-1-1h-5.5a1 1 0 0 0-1 1v5.5a1 1 0 0 0 1 1h2" />
		</svg>
	);
}

export function FileIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M4.25 2.5h4.5l3 3v8a1 1 0 0 1-1 1h-6.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" />
			<path d="M8.75 2.5v3h3" />
		</svg>
	);
}

export function CloseIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M4.5 4.5 11.5 11.5" />
			<path d="M11.5 4.5 4.5 11.5" />
		</svg>
	);
}

export function QuestionIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M13.6 8A5.6 5.6 0 0 1 8 13.6H2.7l.85-2.45A5.6 5.6 0 1 1 13.6 8Z" />
			<path d="M6.65 6.45a1.4 1.4 0 1 1 2 1.25c-.4.22-.65.42-.65.95" />
			<circle cx="8" cy="10.4" r=".65" fill="currentColor" stroke="none" />
		</svg>
	);
}

export function AlertIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon approval-icon'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M8 2.25 13.75 12.5a.75.75 0 0 1-.65 1.12H2.9a.75.75 0 0 1-.65-1.12L8 2.25Z" />
			<path d="M8 6.25v3" />
			<path d="M8 11.25h.01" />
		</svg>
	);
}

export function BranchIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 20 20" aria-hidden="true">
			<path d="M5 3v11m0 0c0-6 10-2 10-8" />
			<circle cx="5" cy="16" r="2" />
			<circle cx="15" cy="4" r="2" />
		</svg>
	);
}

export function TerminalIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<rect x="2" y="3" width="12" height="10" rx="1.5" />
			<path d="M5 6.25 7.25 8 5 9.75M8.5 10h2.5" />
		</svg>
	);
}

export function RefreshIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M13 6a5.4 5.4 0 1 0 .1 3.9M13 2.5V6H9.5" />
		</svg>
	);
}

export function ProgressIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<circle cx="8" cy="8" r="5.5" opacity=".22" />
			<path d="M8 2.5A5.5 5.5 0 0 1 13.5 8" />
		</svg>
	);
}

export function ArchiveIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<rect x="2.25" y="2.75" width="11.5" height="3" rx="0.75" />
			<path d="M3.25 5.75v6.5a1 1 0 0 0 1 1h7.5a1 1 0 0 0 1-1v-6.5" />
			<path d="M6.25 8.5h3.5" />
		</svg>
	);
}

export function UnarchiveIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<rect x="2.25" y="2.75" width="11.5" height="3" rx="0.75" />
			<path d="M3.25 5.75v6.5a1 1 0 0 0 1 1h7.5a1 1 0 0 0 1-1v-6.5" />
			<path d="M8 11.25V7.75" />
			<path d="M6.25 9.25 8 7.5l1.75 1.75" />
		</svg>
	);
}

export function TrashIcon(props: IconProps): JSX.Element {
	return (
		<svg class={props.class ?? 'icon'} viewBox="0 0 16 16" aria-hidden="true">
			<path d="M3 4.5h10" />
			<path d="M6 4.5V3.25a.75.75 0 0 1 .75-.75h2.5a.75.75 0 0 1 .75.75V4.5" />
			<path d="M4.25 4.5 4.9 12.6a1 1 0 0 0 1 .9h4.2a1 1 0 0 0 1-.9l.65-8.1" />
			<path d="M6.75 7v4M9.25 7v4" />
		</svg>
	);
}

export function AgentBrandIcon(props: { agent: 'codex' | 'agy' | 'copilot' | 'freehand' | 'terminal'; class?: string }): JSX.Element {
	// The other agents use the same bundled SVG masks as the Worktrees commands.
	return (
		<span class={`icon agent-brand-icon ${props.class ?? ''}`} data-agent={props.agent} aria-hidden="true">
			<svg viewBox="0 0 20 20">
				<path d={props.agent === 'copilot'
					? 'M3 8Q3 3 10 3t7 5v6q-7 6-14 0ZM1 10v3m18-3v3M3 6l5-1 2 2 2-2 5 1m-14 2q5 4 7-1 2 5 7 1m-10 3v2m6-2v2'
					: 'M3 4h14v12H3z M6 8l2.5 2.5L6 13m4.5 0h3.5'} />
			</svg>
		</span>
	);
}
