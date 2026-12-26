import { createMemo, createSignal, For, onSettled, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import {
	AgentBrandIcon,
	BranchIcon,
	CheckIcon,
	ChevronDownIcon,
	PlusIcon,
	SearchIcon,
} from '../icons';
import { useChat } from '../store/chatStore';
import type { AgentOption, ChatAgentId, HomeWorktreeOption } from '../types';

const FALLBACK_AGENTS: AgentOption[] = [
	{ id: 'codex', label: 'Codex' },
	{ id: 'agy', label: 'Antigravity' },
	{ id: 'copilot', label: 'Copilot' },
];

function filterWorktrees(list: HomeWorktreeOption[], rawQuery: string): HomeWorktreeOption[] {
	const term = rawQuery.trim().toLowerCase();
	if (!term) return list;
	return list.filter(item =>
		[item.label, item.description, item.cwd].some(value => value?.toLowerCase().includes(term)),
	);
}

export function NewChatLauncher(): JSX.Element {
	const chat = useChat();
	const open = createMemo(() => chat.openMenu() === 'newChat');

	const [selectedAgent, setSelectedAgent] = createSignal<ChatAgentId>(chat.activeAgentId());
	const [selectedCwd, setSelectedCwd] = createSignal(chat.boot.cwd);
	const [query, setQuery] = createSignal('');
	const [activeIndex, setActiveIndex] = createSignal(0);

	let rootEl: HTMLDivElement | undefined;
	let toggleBtnEl: HTMLButtonElement | undefined;
	let menuEl: HTMLDivElement | undefined;
	let searchInputEl: HTMLInputElement | undefined;

	const agents = createMemo<AgentOption[]>(() => {
		const available = chat.availableAgents();
		return available.length ? available : FALLBACK_AGENTS;
	});

	const worktrees = createMemo<HomeWorktreeOption[]>(() => {
		const list = chat.worktrees();
		if (list.length) return list;
		return chat.boot.cwd ? [{ cwd: chat.boot.cwd, label: chat.boot.branch || chat.boot.cwd }] : [];
	});

	const matches = createMemo<HomeWorktreeOption[]>(() => filterWorktrees(worktrees(), query()));

	const effectiveCwd = createMemo(() => {
		const rows = matches();
		if (rows.some(item => item.cwd === selectedCwd())) return selectedCwd();
		if (rows.length) {
			const idx = Math.max(0, Math.min(activeIndex(), rows.length - 1));
			return rows[idx].cwd;
		}
		if (!query().trim() && worktrees().some(item => item.cwd === selectedCwd())) return selectedCwd();
		return '';
	});

	const selectedAgentLabel = createMemo(
		() => agents().find(item => item.id === selectedAgent())?.label ?? chat.activeAgentLabel(),
	);

	const selectedWorktreeLabel = createMemo(() => {
		const cwd = effectiveCwd();
		const list = worktrees();
		const selected = list.find(item => item.cwd === cwd);
		if (!selected) return cwd || 'worktree';
		if (!list.some(item => item.cwd !== cwd && item.label === selected.label)) return selected.label;
		return selected.label + ' · ' + (selected.description || selected.cwd.split(/[\\/]/).pop());
	});

	const showSearch = createMemo(() => worktrees().length > 1);
	const canStart = createMemo(() => Boolean(effectiveCwd()));

	function position(): void {
		if (!open() || !rootEl || !menuEl) return;
		const rect = rootEl.getBoundingClientRect();
		const menuWidth = menuEl.offsetWidth || Math.min(340, window.innerWidth - 16);
		const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
		const top = Math.max(8, rect.bottom + 6);
		const maxHeight = Math.max(160, window.innerHeight - top - 10);
		menuEl.style.left = `${Math.round(left)}px`;
		menuEl.style.top = `${Math.round(top)}px`;
		menuEl.style.maxHeight = `${Math.round(maxHeight)}px`;
	}

	function highlight(next: number, rows = matches()): void {
		setActiveIndex(next);
		if (rows[next]) {
			setSelectedCwd(rows[next].cwd);
		}
		requestAnimationFrame(() => {
			if (open()) document.getElementById(`new-chat-wt-${next}`)?.scrollIntoView({ block: 'nearest' });
		});
	}

	function close(restoreFocus = false): void {
		if (open()) {
			chat.setOpenMenu(null);
		}
		if (restoreFocus) {
			toggleBtnEl?.focus({ preventScroll: true });
		}
	}

	function openPopover(): void {
		chat.hooks.closeCompletion();
		const list = worktrees();
		const initialCwd = list.some(item => item.cwd === chat.boot.cwd)
			? chat.boot.cwd
			: (list[0]?.cwd ?? chat.boot.cwd);
		setSelectedAgent(chat.activeAgentId());
		setSelectedCwd(initialCwd);
		setQuery('');
		const idx = list.findIndex(item => item.cwd === initialCwd);
		const initialIndex = idx >= 0 ? idx : 0;
		setActiveIndex(initialIndex);
		chat.setOpenMenu('newChat');
		requestAnimationFrame(() => {
			if (!open()) return;
			position();
			if (showSearch() && searchInputEl) {
				searchInputEl.focus({ preventScroll: true });
			} else {
				menuEl?.focus({ preventScroll: true });
			}
			document.getElementById(`new-chat-wt-${initialIndex}`)?.scrollIntoView({ block: 'nearest' });
		});
	}

	function toggle(): void {
		if (open()) close(true);
		else openPopover();
	}

	function start(cwd = effectiveCwd(), agent = selectedAgent()): void {
		if (!cwd) return;
		close(false);
		chat.postMessage({ type: 'newChat', cwd, agent });
	}

	function handleMenuKeyDown(event: KeyboardEvent): void {
		if (!open() || event.isComposing || event.keyCode === 229) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			close(true);
			return;
		}
		const rows = matches();
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			event.stopPropagation();
			if (!rows.length) return;
			const cur = Math.max(0, Math.min(activeIndex(), rows.length - 1));
			const next = (cur + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
			highlight(next);
			return;
		}
		if (event.key === 'Enter') {
			const target = event.target as HTMLElement | null;
			if (target?.closest('.new-chat-agent-btn, #new-chat-confirm')) return;
			event.preventDefault();
			event.stopPropagation();
			if (rows.length && effectiveCwd()) {
				start(effectiveCwd(), selectedAgent());
			}
		}
	}

	onSettled(() => {
		const onPointerDown = (event: PointerEvent) => {
			if (!open()) return;
			if (!rootEl?.contains(event.target as Node | null)) close(false);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (open() && event.key === 'Escape') {
				event.preventDefault();
				close(true);
			}
		};
		const onViewportChange = () => {
			if (open()) position();
		};
		document.addEventListener('pointerdown', onPointerDown);
		document.addEventListener('keydown', onKeyDown);
		window.addEventListener('resize', onViewportChange, { passive: true });
		window.addEventListener('scroll', onViewportChange, true);
		return () => {
			document.removeEventListener('pointerdown', onPointerDown);
			document.removeEventListener('keydown', onKeyDown);
			window.removeEventListener('resize', onViewportChange);
			window.removeEventListener('scroll', onViewportChange, true);
		};
	});

	return (
		<div class="new-chat-split" ref={(el) => { rootEl = el; }}>
			<button
				id="new-chat"
				class="ghost new-chat-main"
				type="button"
				title={chat.boot.sidebarId ? 'Start a new chat and keep this one in the background' : 'Start a new chat in current worktree'}
				onClick={() => {
					close(false);
					chat.postMessage({ type: 'newChat' });
				}}
			>
				<PlusIcon />
				<span>New chat</span>
			</button>
			<button
				id="new-chat-options"
				ref={(el) => { toggleBtnEl = el; }}
				class="ghost new-chat-toggle"
				type="button"
				aria-label="New chat with worktree and agent"
				title="New chat with custom worktree and agent…"
				aria-haspopup="dialog"
				aria-expanded={open() ? 'true' : 'false'}
				aria-controls="new-chat-popover"
				onClick={(event) => {
					event.stopPropagation();
					toggle();
				}}
				onKeyDown={(event) => {
					if (event.key === 'ArrowDown') {
						event.preventDefault();
						if (!open()) openPopover();
					}
				}}
			>
				<ChevronDownIcon />
			</button>

			<div
				id="new-chat-popover"
				ref={(el) => { menuEl = el; }}
				class="new-chat-popover"
				role="dialog"
				aria-label="New chat in worktree"
				tabindex={-1}
				hidden={!open()}
				onKeyDown={handleMenuKeyDown}
			>
				<div class="new-chat-section">
					<div class="new-chat-section-label">Agent</div>
					<div class="new-chat-agents" role="radiogroup" aria-label="Agent">
						<For each={agents()} keyed={item => item.id}>
							{item => {
								const active = createMemo(() => item().id === selectedAgent());
								return (
									<button
										type="button"
										role="radio"
										aria-checked={active() ? 'true' : 'false'}
										class="ghost new-chat-agent-btn"
										data-selected={active() ? 'true' : 'false'}
										onClick={() => setSelectedAgent(item().id)}
									>
										<AgentBrandIcon agent={item().id} />
										<span>{item().label}</span>
									</button>
								);
							}}
						</For>
					</div>
				</div>

				<div class="new-chat-section new-chat-worktree-section">
					<div class="new-chat-section-label">Worktree</div>
					<Show when={showSearch()}>
						<label class="session-browser-search">
							<SearchIcon />
							<input
								ref={(el) => { searchInputEl = el; }}
								type="text"
								role="combobox"
								aria-label="Search worktrees"
								aria-expanded="true"
								aria-controls="new-chat-worktree-list"
								aria-activedescendant={matches()[activeIndex()] ? `new-chat-wt-${activeIndex()}` : undefined}
								autocomplete="off"
								placeholder="Search branches or paths…"
								value={query()}
								onInput={(event) => {
									const nextQuery = event.currentTarget.value;
									setQuery(nextQuery);
									const rows = filterWorktrees(worktrees(), nextQuery);
									const currentIdx = rows.findIndex(item => item.cwd === selectedCwd());
									highlight(currentIdx >= 0 ? currentIdx : 0, rows);
								}}
							/>
						</label>
					</Show>
					<div id="new-chat-worktree-list" class="new-chat-worktree-list" role="listbox" aria-label="Worktrees">
						<Show when={open()}>
							<For each={matches()} keyed={item => item.cwd}>
								{(item, i) => {
									const isSelected = createMemo(() => effectiveCwd() === item().cwd);
									const isCurrent = createMemo(() => item().cwd === chat.boot.cwd);
									return (
										<button
											type="button"
											role="option"
											tabindex={-1}
											id={`new-chat-wt-${i()}`}
											class="ghost wt-row new-chat-wt-row"
											data-active={activeIndex() === i() ? 'true' : 'false'}
											aria-selected={isSelected() ? 'true' : 'false'}
											onMouseDown={event => event.preventDefault()}
											onClick={() => {
												setSelectedCwd(item().cwd);
												setActiveIndex(i());
											}}
											onDblClick={() => start(item().cwd, selectedAgent())}
										>
											<span class="new-chat-wt-body">
												<span class="new-chat-wt-title-row">
													<BranchIcon class="icon new-chat-wt-icon" />
													<span class="new-chat-wt-title">{item().label}</span>
													<Show when={isCurrent()}>
														<span class="new-chat-current-badge">Current</span>
													</Show>
												</span>
												<small>{item().description ? `${item().description} · ${item().cwd}` : item().cwd}</small>
											</span>
											<Show when={isSelected()}>
												<CheckIcon />
											</Show>
										</button>
									);
								}}
							</For>
							<Show when={!matches().length}>
								<p class="home-muted" role="status">No matching worktrees.</p>
							</Show>
						</Show>
					</div>
				</div>

				<div class="new-chat-footer">
					<button
						id="new-chat-confirm"
						type="button"
						class="primary new-chat-confirm-btn"
						disabled={!canStart()}
						title={`New ${selectedAgentLabel()} chat in ${selectedWorktreeLabel()}`}
						onClick={() => start()}
					>
						<PlusIcon />
						<span>{selectedAgentLabel()} · {selectedWorktreeLabel()}</span>
					</button>
				</div>
			</div>
		</div>
	);
}
