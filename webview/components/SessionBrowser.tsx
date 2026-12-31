import { WorktreePicker } from './WorktreePicker';
import { createMemo, createSignal, For, onSettled, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { AgentBrandIcon, AlertIcon, ArchiveIcon, ProgressIcon, RefreshIcon, SearchIcon, TrashIcon, UnarchiveIcon } from '../icons';
import type { HomeRecentItem, HomeWorktreeOption, HostMessage, WebviewMessage } from '../types';

export function sessionAgentLabel(agent: string): string {
	switch (agent) {
		case 'codex': return 'Codex';
		case 'agy': return 'Antigravity';
		case 'copilot': return 'Copilot';
		case 'freehand': return 'Freehand';
		default: return 'Terminal';
	}
}

function isManageableSession(item: HomeRecentItem): boolean {
	return Boolean(item.nativeId && (item.agent === 'codex' || item.agent === 'agy' || item.agent === 'copilot'));
}

export function SessionRow(props: {
	item: HomeRecentItem;
	openingId: string;
	mutatingId?: string;
	open: () => void;
	onArchive?: () => void;
	onUnarchive?: () => void;
	onDelete?: () => void;
	showState?: boolean;
}): JSX.Element {
	const disabled = () => Boolean(props.openingId || props.mutatingId);
	const isThisMutating = () => props.mutatingId === props.item.id;
	const showArchive = () => isManageableSession(props.item) && !props.item.archived && Boolean(props.onArchive);
	const showUnarchive = () => isManageableSession(props.item) && Boolean(props.item.archived) && Boolean(props.onUnarchive);
	const showDelete = () => isManageableSession(props.item) && Boolean(props.onDelete);
	const hasActions = () => showArchive() || showUnarchive() || showDelete();

	return (
		<div
			class={`home-recent-row${hasActions() ? ' has-actions' : ''}`}
			data-state={props.item.state}
			data-archived={props.item.archived ? 'true' : undefined}
			data-vscode-context={props.item.state === 'history' ? JSON.stringify({
				webviewSection: props.item.archived ? 'archivedSession' : 'historySession',
				historyItemId: props.item.id,
				preventDefaultContextMenuItems: true,
			}) : undefined}
		>
			<button
				type="button"
				class="home-recent-item"
				aria-disabled={disabled() ? 'true' : 'false'}
				data-state={props.item.state}
				title={`${props.item.title} · ${props.item.cwd}`}
				onClick={() => { if (!disabled()) props.open(); }}
			>
				<AgentBrandIcon agent={props.item.agent} class="home-recent-icon" />
				<span class="home-recent-body">
					<span class="home-recent-title">
						{props.openingId === props.item.id
							? 'Opening…'
							: isThisMutating()
								? 'Updating…'
								: props.item.title}
					</span>
					<span class="home-recent-meta">
						{props.item.worktreeLabel} · {sessionAgentLabel(props.item.agent)}
						{props.showState && props.item.location ? (props.item.location === 'sidebar' ? ' · Side Bar' : ' · Editor') : ''}
					</span>
				</span>
				<span class="home-recent-status">
					<Show when={props.item.waitingApproval}>
						<span class="home-badge home-badge-warn" role="img" aria-label="Waiting for approval" title="Waiting for approval"><AlertIcon class="icon" /></span>
					</Show>
					<Show when={!props.item.waitingApproval && props.item.working}>
						<span class="home-badge home-badge-working" role="img" aria-label="Working" title="Working"><ProgressIcon class="icon home-spin" /></span>
					</Show>
					<Show when={!props.item.waitingApproval && !props.item.working && props.item.unread}>
						<span class="home-badge home-badge-unread" role="img" aria-label="Unread" title="Unread" />
					</Show>
					<Show when={props.item.state === 'history' && props.item.timeLabel}>
						<span class="home-time">{props.item.timeLabel}</span>
					</Show>
				</span>
			</button>
			<Show when={hasActions()}>
				<div class="home-recent-row-actions">
					<Show when={showArchive()}>
						<button
							type="button"
							class="ghost home-row-action"
							title="Archive session"
							aria-label={`Archive ${props.item.title}`}
							disabled={disabled()}
							onClick={event => {
								event.stopPropagation();
								if (!disabled()) props.onArchive?.();
							}}
						>
							<ArchiveIcon />
						</button>
					</Show>
					<Show when={showUnarchive()}>
						<button
							type="button"
							class="ghost home-row-action"
							title="Unarchive session"
							aria-label={`Unarchive ${props.item.title}`}
							disabled={disabled()}
							onClick={event => {
								event.stopPropagation();
								if (!disabled()) props.onUnarchive?.();
							}}
						>
							<UnarchiveIcon />
						</button>
					</Show>
					<Show when={showDelete()}>
						<button
							type="button"
							class="ghost home-row-action home-row-action-danger"
							title="Delete session"
							aria-label={`Delete ${props.item.title}`}
							disabled={disabled()}
							onClick={event => {
								event.stopPropagation();
								if (!disabled()) props.onDelete?.();
							}}
						>
							<TrashIcon />
						</button>
					</Show>
				</div>
			</Show>
		</div>
	);
}

type SessionResults = Extract<HostMessage, { type: 'homeSessionResults' }>;

export function SessionBrowser(props: {
	initialCwd?: string;
	worktrees: HomeWorktreeOption[];
	nextRequest: () => number;
	post: (msg: WebviewMessage) => void;
	close: () => void;
}): JSX.Element {
	let requestedCwd = props.initialCwd ?? '';
	let requestedQuery = '';
	let requestedArchived = false;
	const [cwd, setCwd] = createSignal(requestedCwd);
	const [query, setQuery] = createSignal('');
	const [archived, setArchived] = createSignal(false);
	const [result, setResult] = createSignal<SessionResults | undefined>(undefined);
	const [loading, setLoading] = createSignal(true);
	const [sending, setSending] = createSignal(false);
	const [openingId, setOpeningId] = createSignal('');
	const [mutatingId, setMutatingId] = createSignal('');
	const [openError, setOpenError] = createSignal('');
	const [limit, setLimit] = createSignal(80);
	let request = 0;
	let debounce: ReturnType<typeof setTimeout> | undefined;
	let searchEl!: HTMLInputElement;
	let resultsEl!: HTMLDivElement;

	const active = createMemo(() => result()?.items.filter(item => item.state === 'active') ?? []);
	const history = createMemo(() => result()?.items.filter(item => item.state === 'history') ?? []);
	const failures = createMemo(() => Object.entries(result()?.errors ?? {}));
	const busyAction = () => Boolean(openingId() || mutatingId());

	function load(mode: 'query' | 'refresh' | 'more' = 'query', wait = false) {
		clearTimeout(debounce);
		request = props.nextRequest();
		setOpenError('');
		setLoading(true);
		setSending(true);
		if (mode === 'query') {
			setResult(undefined);
			setLimit(80);
			if (resultsEl) resultsEl.scrollTop = 0;
		}
		const req = request;
		// Solid 2 applies signal writes after event handlers; use the selected DOM value immediately.
		const scope = requestedCwd;
		const term = requestedQuery;
		const showArchived = requestedArchived;
		const send = () => {
			props.post({
				type: 'queryHomeSessions', request: req, cwd: scope || undefined, query: term,
				archived: showArchived || undefined,
				force: mode === 'refresh', loadMore: mode === 'more',
			});
		};
		if (wait) debounce = setTimeout(send, 230);
		else send();
	}

	function switchScope(nextArchived: boolean) {
		if (nextArchived === requestedArchived || busyAction()) return;
		requestedArchived = nextArchived;
		setArchived(nextArchived);
		load();
	}

	function open(item: HomeRecentItem) {
		if (busyAction() || sending()) return;
		setOpenError('');
		setOpeningId(item.id);
		props.post({ type: 'openHomeSession', request, id: item.id });
	}

	function mutate(item: HomeRecentItem, action: 'archive' | 'unarchive' | 'delete') {
		if (busyAction() || sending()) return;
		setOpenError('');
		setMutatingId(item.id);
		const type = action === 'archive'
			? 'archiveHomeSession'
			: action === 'unarchive'
				? 'unarchiveHomeSession'
				: 'deleteHomeSession';
		props.post({ type, request, id: item.id });
	}

	onSettled(() => {
		const onMessage = (event: MessageEvent<HostMessage>) => {
			const data = event.data;
			if (data?.type === 'homeSessionResults' && data.request === request) {
				setResult(data);
				setSending(false);
				setLoading(data.loading);
			} else if (data?.type === 'homeSessionOpened' && data.id === openingId()) {
				setOpeningId('');
				setOpenError(data.error ?? '');
				if (data.current && !data.error) props.close();
				// Terminal opens do not replace the WebView. Leave the list available.
			} else if (data?.type === 'homeSessionMutated') {
				if (mutatingId() === data.id) setMutatingId('');
				setOpenError(data.error ?? '');
				if (data.done) {
					setResult(prev => prev ? { ...prev, items: prev.items.filter(item => item.id !== data.id) } : prev);
				}
			}
		};
		window.addEventListener('message', onMessage);
		window.scrollTo(0, 0);
		searchEl.focus();
		load();
		return () => {
			clearTimeout(debounce);
			window.removeEventListener('message', onMessage);
		};
	});

	function onKeyDown(event: KeyboardEvent) {
		if (event.isComposing || event.keyCode === 229) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			props.close();
			return;
		}
		const target = event.target as HTMLElement;
		if (target !== searchEl && !target.matches('.home-recent-item')) return;
		if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
		if (event.key === 'Enter' && target !== searchEl) return;
		const rows = Array.from(resultsEl.querySelectorAll<HTMLButtonElement>('.home-recent-item[aria-disabled="false"]'));
		if (!rows.length) return;
		event.preventDefault();
		if (event.key === 'Enter') rows[0].click();
		else if (event.key === 'ArrowDown') rows[rows.indexOf(target as HTMLButtonElement) + 1]?.focus();
		else if (target === searchEl) rows.at(-1)?.focus();
		else (rows[rows.indexOf(target as HTMLButtonElement) - 1] ?? searchEl).focus();
	}

	return (
		<section class="home-shell session-browser" aria-labelledby="session-browser-title" onKeyDown={onKeyDown}>
			<header class="session-browser-header">
				<button type="button" class="ghost session-browser-back" onClick={props.close}><span aria-hidden="true">←</span> Back</button>
				<h2 id="session-browser-title">{cwd() ? 'Worktree sessions' : 'All sessions'}</h2>
				<button
					type="button" class="ghost home-inline-action"
					title="Refresh sessions" aria-label="Refresh sessions"
					disabled={loading() || busyAction()} onClick={() => load('refresh')}
				><RefreshIcon /></button>
			</header>
			<div class="session-browser-tabs" role="tablist" aria-label="Session view">
				<button
					type="button"
					role="tab"
					class="session-browser-tab"
					aria-selected={!archived() ? 'true' : 'false'}
					disabled={busyAction()}
					onClick={() => switchScope(false)}
				>
					Sessions
				</button>
				<button
					type="button"
					role="tab"
					class="session-browser-tab"
					aria-selected={archived() ? 'true' : 'false'}
					disabled={busyAction()}
					onClick={() => switchScope(true)}
				>
					Archived
				</button>
			</div>
			<label class="session-browser-search">
				<SearchIcon />
				<input ref={searchEl} type="text" aria-label={archived() ? 'Search archived sessions' : 'Search sessions'}
					placeholder={archived() ? 'Search archived sessions…' : 'Search sessions…'} maxlength={250}
					value={query()} readonly={busyAction()} onInput={event => {
						requestedQuery = event.currentTarget.value;
						setQuery(requestedQuery);
						load('query', true);
					}}
				/>
			</label>
			<WorktreePicker all worktrees={props.worktrees} cwd={cwd()} disabled={busyAction()}
				onSelect={next => {
					requestedCwd = next;
					setCwd(next);
					load();
				}} />

			<div class="session-browser-status" role="status">
				{openError() || result()?.error || (loading() ? (archived() ? 'Loading archived sessions…' : 'Loading sessions…') : '')}
			</div>
			<div ref={resultsEl} class="session-browser-results" aria-busy={loading() ? 'true' : 'false'}>
				<Show when={!archived() && active().length > 0}>
					<h3>Active</h3>
					<div class="home-recent-list">
						<For each={active()} keyed={item => item.id}>
							{item => (
								<SessionRow
									item={item()}
									openingId={openingId() || (sending() ? 'loading' : '')}
									mutatingId={mutatingId()}
									open={() => open(item())}
									onArchive={() => mutate(item(), 'archive')}
									onDelete={() => mutate(item(), 'delete')}
									showState
								/>
							)}
						</For>
					</div>
				</Show>
				<Show when={history().length > 0}>
					<h3>{archived() ? 'Archived' : 'History'}</h3>
					<div class="home-recent-list">
						<For each={history().slice(0, limit())} keyed={item => item.id}>
							{item => (
								<SessionRow
									item={item()}
									openingId={openingId() || (sending() ? 'loading' : '')}
									mutatingId={mutatingId()}
									open={() => open(item())}
									onArchive={!archived() ? () => mutate(item(), 'archive') : undefined}
									onUnarchive={archived() ? () => mutate(item(), 'unarchive') : undefined}
									onDelete={() => mutate(item(), 'delete')}
								/>
							)}
						</For>
					</div>
				</Show>
				<Show when={!loading() && !active().length && !history().length && !result()?.error && !failures().length}>
					<p class="home-muted">
						{archived()
							? (query().trim() ? 'No matching archived sessions.' : 'No archived sessions in this scope.')
							: (query().trim() ? 'No matching sessions.' : 'No sessions in this scope yet.')}
					</p>
				</Show>
				<Show when={!loading() && failures().length > 0}>
					<div class="session-browser-notice">
						<span>{failures().map(([agent]) => sessionAgentLabel(agent)).join(', ')} history could not be loaded.</span>
						<button type="button" class="ghost home-retry-btn" onClick={() => load('refresh')}>Retry history</button>
					</div>
				</Show>
				<Show when={history().length > limit() || result()?.hasMore}>
					<button type="button" class="ghost home-view-all" disabled={loading() || busyAction()}
						onClick={() => history().length > limit() ? setLimit(limit() + 80) : load('more')}>
						{history().length > limit() ? 'Show more sessions' : 'Load older sessions'}
					</button>
				</Show>
			</div>
		</section>
	);
}
