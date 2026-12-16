import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import {
	AgentBrandIcon,
	ArrowUpIcon,
	BranchIcon,
	CheckIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	SearchIcon,
	TerminalIcon,
	ThinkingIcon,
} from '../icons';
import type {
	AgentOption,
	ChatAgentId,
	HomeRecentItem,
	HomeWorktreeOption,
	HostMessage,
	ModelPickerState,
	PickerOption,
	VsCodeApi,
	WebviewMessage,
} from '../types';
import { normalizeEffortTier } from '../utils';

function createFallbackVsCodeApi(): VsCodeApi {
	return {
		postMessage: () => {},
		getState: () => undefined,
		setState: () => {},
	};
}

export function SessionHome(): JSX.Element {
	const vscode: VsCodeApi = typeof window.acquireVsCodeApi === 'function'
		? window.acquireVsCodeApi()
		: createFallbackVsCodeApi();

	const [worktrees, setWorktrees] = createSignal<HomeWorktreeOption[]>([]);
	const [selectedCwd, setSelectedCwd] = createSignal('');
	const [manualWorktree, setManualWorktree] = createSignal(false);
	const [agents, setAgents] = createSignal<AgentOption[]>([
		{ id: 'codex', label: 'Codex' },
		{ id: 'agy', label: 'Antigravity' },
		{ id: 'copilot', label: 'Copilot' },
	]);
	const [selectedAgent, setSelectedAgent] = createSignal<ChatAgentId>('codex');
	const [modelPicker, setModelPicker] = createSignal<ModelPickerState | undefined>(undefined);
	const [recent, setRecent] = createSignal<HomeRecentItem[]>([]);
	const [recentExpanded, setRecentExpanded] = createSignal(false);
	const [recentLoading, setRecentLoading] = createSignal(false);
	const [recentErrors, setRecentErrors] = createSignal<Partial<Record<ChatAgentId, string>>>({});
	const [error, setError] = createSignal('');
	const [draft, setDraft] = createSignal('');
	const [submitting, setSubmitting] = createSignal(false);
	const [openingId, setOpeningId] = createSignal('');
	const [openMenu, setOpenMenu] = createSignal<'agent' | 'model' | 'effort' | null>(null);
	const [modelQuery, setModelQuery] = createSignal('');

	let promptEl: HTMLTextAreaElement | undefined;
	let pickerGroupEl: HTMLDivElement | undefined;

	function post(msg: WebviewMessage): void {
		vscode.postMessage(msg);
	}

	const hasWorktree = createMemo(() => worktrees().length > 0);
	const currentAgentLabel = createMemo(
		() => agents().find(item => item.id === selectedAgent())?.label ?? 'Codex',
	);
	const activeModel = createMemo(() => modelPicker()?.model);
	const activeEffort = createMemo(() => modelPicker()?.effort);
	const efforts = createMemo(() => modelPicker()?.efforts ?? []);
	const models = createMemo(() => modelPicker()?.models ?? []);
	const showModelSearch = createMemo(() => models().length >= 7);
	const filteredModels = createMemo<PickerOption[]>(() => {
		const list = models();
		const q = showModelSearch() ? modelQuery().trim().toLowerCase() : '';
		if (!q) return list;
		return list.filter(item =>
			item.label.toLowerCase().includes(q)
			|| item.value.toLowerCase().includes(q)
			|| (item.description ?? '').toLowerCase().includes(q),
		);
	});
	const canSubmit = createMemo(
		() => hasWorktree() && Boolean(selectedCwd()) && Boolean(draft().trim()) && !submitting(),
	);
	const errorEntries = createMemo(() =>
		Object.entries(recentErrors()).filter(([, msg]) => Boolean(msg)) as [ChatAgentId, string][],
	);

	createEffect(
		() => draft(),
		(value) => {
			if (promptEl && promptEl.value !== value) {
				promptEl.value = value;
			}
		},
	);

	function submitTask(): void {
		const text = draft().trim();
		const cwd = selectedCwd();
		if (!text || !cwd || submitting()) return;
		setSubmitting(true);
		setOpenMenu(null);
		setError('');
		const model = activeModel()?.value;
		const effort = activeEffort()?.value;
		setDraft('');
		post({ type: 'startTask', cwd, agent: selectedAgent(), text, model, effort });
	}

	function chooseWorktree(cwd: string): void {
		if (!cwd || cwd === selectedCwd()) return;
		setSelectedCwd(cwd);
		setManualWorktree(true);
		if (recentExpanded()) {
			setRecentLoading(true);
		}
		post({ type: 'selectWorktree', cwd });
	}

	function toggleRecent(): void {
		const next = !recentExpanded();
		setRecentExpanded(next);
		if (next && !recent().length) {
			setRecentLoading(true);
		}
		post({ type: 'toggleRecent', expanded: next });
	}

	function chooseAgent(agent: ChatAgentId): void {
		setOpenMenu(null);
		if (agent === selectedAgent()) return;
		setSelectedAgent(agent);
		post({ type: 'selectAgent', agent });
		promptEl?.focus();
	}

	function chooseModel(option: PickerOption): void {
		setOpenMenu(null);
		post({ type: 'selectModel', model: option.value });
		promptEl?.focus();
	}

	function chooseEffort(option: PickerOption): void {
		setOpenMenu(null);
		post({ type: 'selectEffort', effort: option.value });
		promptEl?.focus();
	}

	function openRecentItem(item: HomeRecentItem): void {
		if (openingId()) return;
		setOpeningId(item.id);
		post({
			type: 'openRecent',
			id: item.id,
			state: item.state,
			agent: item.agent,
			cwd: item.cwd,
			nativeId: item.nativeId,
		});
	}

	function agentLabel(id: string): string {
		switch (id) {
			case 'codex': return 'Codex';
			case 'agy': return 'Antigravity';
			case 'copilot': return 'Copilot';
			case 'freehand': return 'Freehand';
			default: return 'Terminal';
		}
	}

	onSettled(() => {
		const handleMessage = (event: MessageEvent<HostMessage>) => {
			const data = event.data;
			if (!data || data.type !== 'homeState') return;
			const nextWorktrees = Array.isArray(data.worktrees) ? data.worktrees : [];
			setWorktrees(nextWorktrees);

			const current = selectedCwd();
			const stillValid = nextWorktrees.some(item => item.cwd === current);
			const protectWorktree = Boolean(draft().trim()) || manualWorktree();
			if (!stillValid) {
				setManualWorktree(false);
				const preferred = nextWorktrees.find(item => item.cwd === data.selectedCwd)
					?? nextWorktrees.find(item => item.selected)
					?? nextWorktrees[0];
				const nextCwd = preferred?.cwd ?? '';
				setSelectedCwd(nextCwd);
				if (nextCwd && nextCwd !== data.selectedCwd) {
					post({ type: 'selectWorktree', cwd: nextCwd });
				}
			} else if (!protectWorktree && data.selectedCwd && data.selectedCwd !== current && nextWorktrees.some(item => item.cwd === data.selectedCwd)) {
				setSelectedCwd(data.selectedCwd);
			}

			if (Array.isArray(data.agents) && data.agents.length) {
				setAgents(data.agents);
			}
			if (data.selectedAgent) {
				setSelectedAgent(data.selectedAgent);
			}
			setModelPicker(data.modelPicker);
			setRecent(Array.isArray(data.recent) ? data.recent : []);
			if (typeof data.recentExpanded === 'boolean') {
				setRecentExpanded(data.recentExpanded);
			}
			setRecentLoading(Boolean(data.recentLoading));
			setRecentErrors(data.recentErrors ?? {});
			setError(data.error ?? '');
			setSubmitting(false);
			setOpeningId('');
		};

		const onPointerDown = (event: PointerEvent) => {
			if (!openMenu()) return;
			const target = event.target as Node | null;
			if (pickerGroupEl?.contains(target)) return;
			setOpenMenu(null);
		};

		const onKeyDown = (event: KeyboardEvent) => {
			if (openMenu() && event.key === 'Escape') {
				event.preventDefault();
				setOpenMenu(null);
			}
		};

		window.addEventListener('message', handleMessage);
		document.addEventListener('pointerdown', onPointerDown);
		document.addEventListener('keydown', onKeyDown);
		post({ type: 'ready' });

		return () => {
			window.removeEventListener('message', handleMessage);
			document.removeEventListener('pointerdown', onPointerDown);
			document.removeEventListener('keydown', onKeyDown);
		};
	});

	return (
		<div class="home-shell" id="session-home">
			<section class="home-section">
				<Show
					when={hasWorktree()}
					fallback={
						<div class="home-empty-worktrees">
							<BranchIcon class="icon home-empty-icon" />
							<span>Open a local Git worktree to start a session.</span>
						</div>
					}
				>
					<div class="home-worktree-picker">
						<BranchIcon class="icon home-worktree-icon" />
						<select
							id="home-worktree"
							aria-label="Worktree"
							value={selectedCwd()}
							onChange={(event) => chooseWorktree(event.currentTarget.value)}
						>
							<For each={worktrees()}>
								{wt => (
									<option value={wt.cwd} selected={wt.cwd === selectedCwd()}>
										{wt.description ? `${wt.label} — ${wt.description}` : wt.label}
									</option>
								)}
							</For>
						</select>
						<ChevronDownIcon class="icon home-worktree-chevron" />
					</div>
				</Show>
			</section>

			<Show when={hasWorktree()}>
				<form
					class="home-composer"
					onSubmit={(event) => {
						event.preventDefault();
						submitTask();
					}}
				>
					<textarea
						id="home-prompt"
						ref={(el) => { promptEl = el; }}
						rows={3}
						placeholder={`Describe a task for ${currentAgentLabel()}…`}
						aria-label={`Describe a task for ${currentAgentLabel()}`}
						disabled={submitting()}
						onInput={(event) => setDraft(event.currentTarget.value)}
						onKeyDown={(event) => {
							if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.isComposing && event.keyCode !== 229) {
								event.preventDefault();
								submitTask();
							}
						}}
					/>
					<div class="home-composer-bar">
						<div class="picker-group home-pickers" ref={(el) => { pickerGroupEl = el; }}>
							<div class="picker">
								<button
									type="button"
									class="ghost picker-trigger picker-agent-trigger"
									aria-haspopup="listbox"
									aria-expanded={openMenu() === 'agent' ? 'true' : 'false'}
									onClick={(event) => {
										event.stopPropagation();
										setOpenMenu(openMenu() === 'agent' ? null : 'agent');
									}}
								>
									<AgentBrandIcon agent={selectedAgent()} />
									<span class="picker-label">{currentAgentLabel()}</span>
									<ChevronDownIcon />
								</button>
								<div class="picker-menu picker-menu-compact home-menu-down" hidden={openMenu() !== 'agent'}>
									<div class="picker-header">Agent</div>
									<div class="picker-list" role="listbox">
										<For each={agents()} keyed={item => item.id}>
											{item => {
												const isSelected = createMemo(() => item().id === selectedAgent());
												return (
													<button
														type="button"
														class="picker-option picker-option-compact"
														role="option"
														aria-selected={isSelected() ? 'true' : 'false'}
														onClick={() => chooseAgent(item().id)}
													>
														<span class="picker-option-body">
															<span class="picker-option-title-row">
																<AgentBrandIcon agent={item().id} />
																<span class="picker-option-title">{item().label}</span>
															</span>
														</span>
														<span class="picker-check-slot">
															<Show when={isSelected()}>
																<CheckIcon />
															</Show>
														</span>
													</button>
												);
											}}
										</For>
									</div>
								</div>
							</div>

							<div class="picker">
								<button
									type="button"
									class="ghost picker-trigger"
									aria-haspopup="listbox"
									aria-expanded={openMenu() === 'model' ? 'true' : 'false'}
									disabled={!models().length && !modelPicker()?.loading}
									title={activeModel() ? `${activeModel()!.label}` : 'Model'}
									onClick={(event) => {
										event.stopPropagation();
										if (!models().length) return;
										setModelQuery('');
										setOpenMenu(openMenu() === 'model' ? null : 'model');
									}}
								>
									<span class="picker-label">
										{activeModel()?.label ?? (modelPicker()?.loading ? 'Loading…' : 'Default')}
									</span>
									<Show when={models().length > 0}>
										<ChevronDownIcon />
									</Show>
								</button>
								<div class="picker-menu home-menu-down" hidden={openMenu() !== 'model'}>
									<Show when={showModelSearch()}>
										<div class="picker-search-wrap">
											<SearchIcon />
											<input
												class="picker-search"
												type="text"
												placeholder="Search models…"
												value={modelQuery()}
												onInput={(event) => setModelQuery(event.currentTarget.value)}
											/>
										</div>
									</Show>
									<div class="picker-list" role="listbox">
										<For each={filteredModels()} keyed={item => item.value}>
											{item => {
												const isSelected = createMemo(() => item().value === activeModel()?.value);
												return (
													<button
														type="button"
														class="picker-option"
														role="option"
														aria-selected={isSelected() ? 'true' : 'false'}
														onClick={() => chooseModel(item())}
													>
														<span class="picker-option-body">
															<span class="picker-option-title-row">
																<span class="picker-option-title">{item().label}</span>
																<Show when={item().default}>
																	<span class="picker-badge">Default</span>
																</Show>
															</span>
														</span>
														<span class="picker-check-slot">
															<Show when={isSelected()}>
																<CheckIcon />
															</Show>
														</span>
													</button>
												);
											}}
										</For>
									</div>
								</div>
							</div>

							<Show when={efforts().length > 0}>
								<div class="picker">
									<button
										type="button"
										class="ghost picker-trigger picker-effort-trigger"
										aria-haspopup="listbox"
										aria-expanded={openMenu() === 'effort' ? 'true' : 'false'}
										data-tier={normalizeEffortTier(activeEffort()?.value)}
										onClick={(event) => {
											event.stopPropagation();
											setOpenMenu(openMenu() === 'effort' ? null : 'effort');
										}}
									>
										<ThinkingIcon />
										<span class="picker-label">{activeEffort()?.label ?? efforts()[0]?.label ?? ''}</span>
										<ChevronDownIcon />
									</button>
									<div class="picker-menu picker-menu-compact home-menu-down" hidden={openMenu() !== 'effort'}>
										<div class="picker-header">{modelPicker()?.effortLabel || 'Reasoning effort'}</div>
										<div class="picker-list" role="listbox">
											<For each={efforts()} keyed={item => item.value}>
												{item => {
													const isSelected = createMemo(() => item().value === activeEffort()?.value);
													const tier = createMemo(() => normalizeEffortTier(item().value));
													return (
														<button
															type="button"
															class="picker-option picker-option-compact"
															role="option"
															aria-selected={isSelected() ? 'true' : 'false'}
															onClick={() => chooseEffort(item())}
														>
															<span class="picker-option-body">
																<span class="picker-option-title-row">
																	<span class="effort-dot" data-tier={tier() || undefined} />
																	<span class="picker-option-title">{item().label}</span>
																</span>
															</span>
															<span class="picker-check-slot">
																<Show when={isSelected()}>
																	<CheckIcon />
																</Show>
															</span>
														</button>
													);
												}}
											</For>
										</div>
									</div>
								</div>
							</Show>
						</div>

						<button
							id="home-send"
							type="submit"
							class="home-send-btn"
							aria-label="Start session"
							title="Start session"
							disabled={!canSubmit()}
						>
							<ArrowUpIcon />
						</button>
					</div>
				</form>

				<Show when={error()}>
					<div class="home-error" role="alert">{error()}</div>
				</Show>

				<section class="home-section home-recent-section">
					<div class="home-section-header">
						<button
							type="button"
							class="ghost home-section-toggle"
							aria-expanded={recentExpanded() ? 'true' : 'false'}
							onClick={() => toggleRecent()}
						>
							<ChevronRightIcon class={`icon home-section-chevron${recentExpanded() ? ' expanded' : ''}`} />
							<span class="home-section-label">Recent Sessions</span>
						</button>
						<div class="home-section-actions">
							<Show when={recentExpanded()}>
								<button
									type="button"
									class="ghost home-inline-action"
									disabled={recentLoading()}
									title="Refresh recent sessions"
									onClick={() => {
										setRecentLoading(true);
										post({ type: 'refreshRecent' });
									}}
								>
									<span>{recentLoading() ? 'Loading…' : 'Refresh'}</span>
								</button>
							</Show>
							<button
								type="button"
								class="ghost home-inline-action"
								onClick={() => post({ type: 'searchSessions', cwd: selectedCwd() })}
							>
								<SearchIcon />
								<span>Search</span>
							</button>
						</div>
					</div>

					<Show when={recentExpanded()}>
						<Show when={recentLoading() && !recent().length}>
							<div class="home-muted">Loading recent sessions…</div>
						</Show>

						<Show when={!recentLoading() && !recent().length}>
							<div class="home-muted">No recent sessions in this worktree yet.</div>
						</Show>

						<div class="home-recent-list">
							<For each={recent()} keyed={item => item.id}>
								{item => (
									<button
										type="button"
										class="home-recent-item"
										disabled={Boolean(openingId())}
										data-state={item().state}
										onClick={() => openRecentItem(item())}
									>
										<AgentBrandIcon agent={item().agent} class="icon home-recent-icon" />
										<span class="home-recent-body">
											<span class="home-recent-title">
												{openingId() === item().id ? 'Opening…' : item().title}
											</span>
											<span class="home-recent-meta">
												{item().worktreeLabel} · {agentLabel(item().agent)}
											</span>
										</span>
										<span class="home-recent-status">
											<Show when={item().waitingApproval}>
												<span class="home-badge home-badge-warn" title="Waiting for approval">!</span>
											</Show>
											<Show when={!item().waitingApproval && item().working}>
												<span class="home-badge home-badge-working" title="Working">⟳</span>
											</Show>
											<Show when={!item().waitingApproval && !item().working && item().unread}>
												<span class="home-badge home-badge-unread" title="Unread">●</span>
											</Show>
											<Show when={item().state === 'history' && item().timeLabel}>
												<span class="home-time">{item().timeLabel}</span>
											</Show>
										</span>
									</button>
								)}
							</For>
						</div>

						<Show when={errorEntries().length > 0}>
							<div class="home-retry-row">
								<For each={errorEntries()}>
									{([agent, err]) => (
										<button
											type="button"
											class="ghost home-retry-btn"
											title={err}
											onClick={() => post({ type: 'retryHomeHistory', cwd: selectedCwd(), agent })}
										>
											Retry {agentLabel(agent)}
										</button>
									)}
								</For>
							</div>
						</Show>

						<button
							type="button"
							class="ghost home-view-all"
							onClick={() => post({ type: 'viewAllSessions' })}
						>
							<span>View all sessions</span>
							<span aria-hidden="true">→</span>
						</button>
					</Show>
				</section>

				<footer class="home-footer">
					<button
						type="button"
						class="ghost home-footer-btn"
						onClick={() => post({ type: 'openTui', cwd: selectedCwd() })}
					>
						<TerminalIcon />
						<span>TUI</span>
					</button>
					<button
						type="button"
						class="ghost home-footer-btn"
						onClick={() => post({ type: 'openFreehand', cwd: selectedCwd() })}
					>
						<AgentBrandIcon agent="freehand" />
						<span>Freehand</span>
					</button>
				</footer>
			</Show>
		</div>
	);
}
