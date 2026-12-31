import { WorktreePicker } from './WorktreePicker';
import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import {
	AgentBrandIcon,
	ArrowUpIcon,
	BranchIcon,
	CheckIcon,
	CloseIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	ImageIcon,
	RefreshIcon,
	SearchIcon,
	TerminalIcon,
	ThinkingIcon,
} from '../icons';
import type {
	AgentOption,
	ChatAgentId,
	DraftImage,
	HomeRecentItem,
	HomeWorktreeOption,
	HostMessage,
	ModelPickerState,
	PermissionPickerState,
	PickerOption,
	VsCodeApi,
	WebviewMessage,
} from '../types';
import { IMAGE_ACCEPT, imageDataUrl, isImageFile, normalizeEffortTier, readFileAsBase64, restoreValidImages, supportedImageMime } from '../utils';
import { ImagePreview } from './ImagePreviewDialog';
import { PermissionPicker } from './PermissionPicker';
import { SessionBrowser, SessionRow, sessionAgentLabel } from './SessionBrowser';

const recentPlaceholders = [0, 1, 2];

function createFallbackVsCodeApi(): VsCodeApi {
	return {
		postMessage: () => {},
		getState: () => undefined,
		setState: () => {},
	};
}

export function SessionHome(props: { sidebarId?: string; cwd: string }): JSX.Element {
	const vscode: VsCodeApi = typeof window.acquireVsCodeApi === 'function'
		? window.acquireVsCodeApi()
		: createFallbackVsCodeApi();
	const previous = vscode.getState();
	const otherDrafts = { ...previous?.otherHomeDrafts };
	if (previous?.homeDraft?.cwd) otherDrafts[previous.homeDraft.cwd] = previous.homeDraft;
	let draftTargetCwd = props.cwd || previous?.homeDraft?.cwd || '';
	const savedDraft = draftTargetCwd ? otherDrafts[draftTargetCwd] : previous?.homeDraft;
	delete otherDrafts[draftTargetCwd];

	const [worktrees, setWorktrees] = createSignal<HomeWorktreeOption[]>([]);
	const [selectedCwd, setSelectedCwd] = createSignal(draftTargetCwd);
	const [manualWorktree, setManualWorktree] = createSignal(Boolean(draftTargetCwd));
	const [needsWorktreeChoice, setNeedsWorktreeChoice] = createSignal(false);
	const [agents, setAgents] = createSignal<AgentOption[]>([
		{ id: 'codex', label: 'Codex' },
		{ id: 'agy', label: 'Antigravity' },
		{ id: 'copilot', label: 'Copilot' },
	]);
	const [selectedAgent, setSelectedAgent] = createSignal<ChatAgentId>('codex');
	const [modelPicker, setModelPicker] = createSignal<ModelPickerState | undefined>(undefined);
	const [permissionPicker, setPermissionPicker] = createSignal<PermissionPickerState | undefined>(undefined);
	const [recent, setRecent] = createSignal<HomeRecentItem[]>([]);
	const [recentExpanded, setRecentExpanded] = createSignal(false);
	const [recentLoading, setRecentLoading] = createSignal(false);
	const [showRecentProgress, setShowRecentProgress] = createSignal(false);
	const [recentErrors, setRecentErrors] = createSignal<Partial<Record<ChatAgentId, string>>>({});
	const [error, setError] = createSignal('');
	const [draft, setDraft] = createSignal(typeof savedDraft?.text === 'string' ? savedDraft.text : '');
	const [images, setImages] = createSignal<DraftImage[]>(restoreValidImages(savedDraft?.images));
	const [readingImages, setReadingImages] = createSignal(false);
	const [imageError, setImageError] = createSignal('');
	const [dropActive, setDropActive] = createSignal(false);
	const [previewImage, setPreviewImage] = createSignal<{ src: string; name: string } | null>(null);
	const [submitting, setSubmitting] = createSignal(false);
	const [openingId, setOpeningId] = createSignal('');
	const [mutatingId, setMutatingId] = createSignal('');
	const [browser, setBrowser] = createSignal<{ cwd?: string } | null>(null);
	let browserRequest = 0;
	let browserTrigger: HTMLButtonElement | undefined;
	let homeScroll = 0;
	const [openMenu, setOpenMenu] = createSignal<'agent' | 'model' | 'effort' | 'permission' | null>(null);
	const [modelQuery, setModelQuery] = createSignal('');

	let promptEl: HTMLTextAreaElement | undefined;
	let pickerGroupEl: HTMLDivElement | undefined;
	let fileInputEl: HTMLInputElement | undefined;
	let dropDepth = 0;
	let disposed = false;
	let draftTimer: ReturnType<typeof setTimeout> | undefined;
	let requestedCwd = '';
	let requestedAgent: ChatAgentId | undefined;
	let requestedRecentExpanded: boolean | undefined;
	const imageQueue: File[] = [];
	let processingImages = false;

	function post(msg: WebviewMessage): void {
		vscode.postMessage({ ...msg, sidebarId: props.sidebarId });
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
		() => hasWorktree() && Boolean(selectedCwd()) && (Boolean(draft().trim()) || images().length > 0) && !submitting() && !readingImages() && !modelPicker()?.busy && !permissionPicker()?.busy,
	);
	const hasRecentRows = () => recent().length > 0;
	const recentStatus = () => recentLoading()
		? (hasRecentRows() ? 'Refreshing recent sessions…' : 'Loading recent sessions…')
		: '';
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

	createEffect(
		() => recentLoading() && recentExpanded(),
		(loading) => {
			setShowRecentProgress(false);
			if (!loading) return;
			const timer = setTimeout(() => setShowRecentProgress(true), 130);
			return () => clearTimeout(timer);
		},
	);

	function changeRecentWorktree(cwd: string): void {
		setRecent([]);
		setRecentErrors({});
		setOpeningId('');
		setRecentLoading(Boolean(cwd && recentExpanded()));
	}

	function persistDraft(text: string, nextImages: DraftImage[], cwd = selectedCwd()): void {
		if (draftTimer !== undefined) {
			clearTimeout(draftTimer);
			draftTimer = undefined;
		}
		if (cwd) draftTargetCwd = cwd;
		vscode.setState({
			...vscode.getState(),
			otherHomeDrafts: otherDrafts,
			homeDraft: text || nextImages.length ? { text, images: nextImages, cwd: draftTargetCwd } : undefined,
		});
	}

	function updateDraft(text: string): void {
		setDraft(text);
		if (draftTimer !== undefined) clearTimeout(draftTimer);
		draftTimer = setTimeout(() => persistDraft(draft(), images()), 160);
	}

	function removeImage(id: string): void {
		if (submitting()) return;
		const next = images().filter(image => image.id !== id);
		setImages(next);
		setImageError('');
		persistDraft(draft(), next);
		promptEl?.focus();
	}

	async function addImageFiles(files: File[]): Promise<void> {
		if (!files.length || submitting() || !hasWorktree()) return;
		imageQueue.push(...files);
		if (processingImages) return;
		processingImages = true;
		setReadingImages(true);
		setImageError('');
		const added: DraftImage[] = [];
		let issue = '';
		try {
			while (imageQueue.length && !disposed) {
				const file = imageQueue.shift()!;
				const mimeType = supportedImageMime(file);
				if (!mimeType || !file.size) {
					issue = 'Attach a PNG, JPEG, GIF, or WebP image.';
					continue;
				}
				const name = file.name || 'Clipboard image';
				try {
					const image: DraftImage = { id: crypto.randomUUID(), name, mimeType, data: await readFileAsBase64(file) };
					const preview = new Image();
					preview.src = imageDataUrl(image);
					await preview.decode();
					added.push(image);
				} catch {
					issue = `Could not read image ${name}.`;
				}
			}
		} finally {
			processingImages = false;
			if (!disposed) {
				setImageError(issue);
				setReadingImages(false);
				if (added.length) {
					const next = [...images(), ...added];
					setImages(next);
					persistDraft(draft(), next);
				}
			}
		}
	}

	function pasteImages(event: ClipboardEvent): void {
		const transfer = event.clipboardData;
		if (!transfer) return;
		const listed = Array.from(transfer.files);
		const files = (listed.length ? listed : Array.from(transfer.items, item => item.getAsFile()).filter((file): file is File => file !== null))
			.filter(isImageFile);
		if (!files.length) return;
		event.preventDefault();
		void addImageFiles(files);
	}

	function handleDrag(event: DragEvent): void {
		const transfer = event.dataTransfer;
		if (!transfer || (!transfer.types.includes('Files') && !(event.type === 'dragleave' && dropDepth))) return;
		event.preventDefault();
		if (event.type === 'dragenter') {
			dropDepth++;
			if (!submitting()) setDropActive(true);
		} else if (event.type === 'dragleave') {
			dropDepth = Math.max(0, dropDepth - 1);
			if (!dropDepth) setDropActive(false);
		} else if (event.type === 'dragover') {
			transfer.dropEffect = submitting() || readingImages() ? 'none' : 'copy';
		} else if (event.type === 'drop') {
			dropDepth = 0;
			setDropActive(false);
			void addImageFiles(Array.from(transfer.files));
		}
	}

	function submitTask(): void {
		const text = draft().trim();
		const cwd = selectedCwd();
		if (!cwd || !canSubmit()) return;
		setSubmitting(true);
		persistDraft(draft(), images());
		setOpenMenu(null);
		setError('');
		const model = activeModel()?.value;
		const effort = activeEffort()?.value;
		post({
			type: 'startTask', cwd, agent: selectedAgent(), text, model, effort,
			permission: permissionPicker()?.selected || undefined,
			images: images().length ? images() : undefined,
		});
	}

	function chooseWorktree(cwd: string): void {
		if (!cwd || cwd === selectedCwd()) return;
		const oldCwd = selectedCwd() || draftTargetCwd;
		setSelectedCwd(cwd);
		setManualWorktree(true);
		if (needsWorktreeChoice() && !otherDrafts[cwd]) {
			otherDrafts[cwd] = { cwd, text: draft(), images: images() };
		} else if (oldCwd && (draft() || images().length)) {
			otherDrafts[oldCwd] = { cwd: oldCwd, text: draft(), images: images() };
		}
		setNeedsWorktreeChoice(false);
		const next = otherDrafts[cwd];
		delete otherDrafts[cwd];
		const restored = restoreValidImages(next?.images);
		setDraft(next?.text ?? '');
		setImages(restored);
		setImageError('');
		persistDraft(next?.text ?? '', restored, cwd);
		changeRecentWorktree(cwd);
		requestWorktree(cwd);
	}

	function requestWorktree(cwd: string): void {
		requestedCwd = cwd;
		post({ type: 'selectWorktree', cwd });
	}

	function toggleRecent(): void {
		const next = !recentExpanded();
		setRecentExpanded(next);
		requestedRecentExpanded = next;
		if (!next) setRecentLoading(false);
		else if (!hasRecentRows() && selectedCwd()) setRecentLoading(true);
		post({ type: 'toggleRecent', expanded: next });
	}

	function togglePicker(kind: 'agent' | 'model' | 'effort'): void {
		const next = openMenu() === kind ? null : kind;
		setOpenMenu(next);
		if (!next) return;
		requestAnimationFrame(() => {
			if (openMenu() !== next) return;
			const menu = pickerGroupEl?.querySelector('.picker-menu:not([hidden])');
			const target = menu?.querySelector<HTMLElement>('.picker-search')
				?? menu?.querySelector<HTMLElement>('[aria-selected="true"]')
				?? menu?.querySelector<HTMLElement>('.picker-option');
			target?.focus();
		});
	}

	function handlePickerKey(event: KeyboardEvent): void {
		if (!openMenu() || openMenu() === 'permission' || event.isComposing || event.keyCode === 229) return;
		const target = event.target as HTMLElement;
		const menu = target.closest('.picker-menu');
		if (!menu) return;
		const options = Array.from(menu.querySelectorAll<HTMLButtonElement>('.picker-option'));
		if (event.key === 'Enter' && target.matches('.picker-search')) {
			// Do not let Enter in the model filter submit the surrounding task form.
			event.preventDefault();
			options[0]?.click();
		} else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			if (!options.length) return;
			const index = options.findIndex(option => option === target);
			const next = event.key === 'ArrowDown' ? index + 1 : index < 0 ? options.length - 1 : index - 1;
			options[(next + options.length) % options.length].focus();
		}
	}

	function chooseAgent(agent: ChatAgentId): void {
		setOpenMenu(null);
		if (agent !== selectedAgent()) {
			requestedAgent = agent;
			setSelectedAgent(agent);
			setModelPicker(undefined);
			setPermissionPicker(undefined);
			post({ type: 'selectAgent', agent });
		}
		promptEl?.focus();
	}

	function chooseModel(option: PickerOption): void {
		setOpenMenu(null);
		setModelPicker(prev => prev ? { ...prev, busy: true } : prev);
		post({ type: 'selectModel', model: option.value });
		promptEl?.focus();
	}

	function chooseEffort(option: PickerOption): void {
		setOpenMenu(null);
		setModelPicker(prev => prev ? { ...prev, busy: true } : prev);
		post({ type: 'selectEffort', effort: option.value });
		promptEl?.focus();
	}

	function choosePermission(permission: string, confirmed?: boolean): void {
		setOpenMenu(null);
		setPermissionPicker(prev => prev ? { ...prev, busy: true } : prev);
		post({ type: 'selectPermission', permission, confirmed });
	}

	function openRecentItem(item: HomeRecentItem): void {
		if (openingId() || mutatingId()) return;
		if (draftTimer !== undefined) persistDraft(draft(), images());
		setOpeningId(item.id);
		post({
			type: 'openRecent',
			id: item.id,
			state: item.state,
			agent: item.agent,
			cwd: item.cwd,
			nativeId: item.nativeId,
			archived: item.archived,
		});
	}

	function mutateRecentItem(item: HomeRecentItem, action: 'archive' | 'delete'): void {
		if (openingId() || mutatingId()) return;
		setMutatingId(item.id);
		setError('');
		post({
			type: action === 'archive' ? 'archiveHomeSession' : 'deleteHomeSession',
			id: item.id,
		});
	}

	function showSessionBrowser(trigger?: HTMLButtonElement, cwd?: string) {
		browserTrigger = trigger;
		homeScroll = window.scrollY;
		if (draftTimer !== undefined) persistDraft(draft(), images());
		setOpenMenu(null);
		setBrowser({ cwd });
	}

	function closeSessionBrowser() {
		post({ type: 'closeHomeSessions' });
		setBrowser(null);
		requestAnimationFrame(() => {
			(browserTrigger ?? promptEl)?.focus({ preventScroll: true });
			window.scrollTo(0, homeScroll);
		});
	}

	onSettled(() => {
		const handleMessage = (event: MessageEvent<HostMessage>) => {
			const data = event.data;
			if (data?.type === 'showHistory') {
				if (!browser()) showSessionBrowser(undefined, data.cwd);
				return;
			}
			if (data?.type === 'focusHome') {
				if (browser()) closeSessionBrowser();
				requestAnimationFrame(() => promptEl?.focus());
				return;
			}
			if (data?.type === 'homeSessionOpened' && openingId() === data.id) {
				setOpeningId('');
				setError(data.error ?? '');
			}
			if (data?.type === 'homeSessionMutated') {
				if (mutatingId() === data.id) setMutatingId('');
				if (data.error) setError(data.error);
				if (data.done) setRecent(prev => prev.filter(item => item.id !== data.id));
			}
			if (!data || data.type !== 'homeState') return;
			const nextWorktrees = Array.isArray(data.worktrees) ? data.worktrees : [];
			setWorktrees(nextWorktrees);

			const current = selectedCwd();
			let resolvedCwd = current;
			const stillValid = nextWorktrees.some(item => item.cwd === current);
			const hasDraft = Boolean(draft().trim()) || images().length > 0 || readingImages();
			const protectWorktree = hasDraft || manualWorktree();
			if (current && current === data.selectedCwd) requestedCwd = '';
			if (!stillValid && hasDraft && (current || needsWorktreeChoice())) {
				// Do not move an existing draft to a different repository implicitly.
				resolvedCwd = '';
				setSelectedCwd(resolvedCwd);
				setNeedsWorktreeChoice(true);
			} else if (!stillValid) {
				setManualWorktree(false);
				setNeedsWorktreeChoice(false);
				const preferred = nextWorktrees.find(item => item.cwd === data.selectedCwd)
					?? nextWorktrees.find(item => item.selected)
					?? nextWorktrees[0];
				const nextCwd = preferred?.cwd ?? '';
				resolvedCwd = nextCwd;
				setSelectedCwd(resolvedCwd);
				if (nextCwd && nextCwd !== data.selectedCwd) {
					requestWorktree(nextCwd);
				}
			} else if (!protectWorktree && data.selectedCwd && data.selectedCwd !== current && nextWorktrees.some(item => item.cwd === data.selectedCwd)) {
				resolvedCwd = data.selectedCwd;
				setSelectedCwd(resolvedCwd);
			} else if (protectWorktree && current !== data.selectedCwd && current !== requestedCwd) {
				requestWorktree(current);
			}

			if (Array.isArray(data.agents) && data.agents.length) {
				setAgents(data.agents);
			}
			if (!requestedAgent || data.selectedAgent === requestedAgent) {
				requestedAgent = undefined;
				if (data.selectedAgent) setSelectedAgent(data.selectedAgent);
				setModelPicker(data.modelPicker);
				setPermissionPicker(data.permissionPicker);
			}
			if (resolvedCwd !== current) changeRecentWorktree(resolvedCwd);
			let expanded = recentExpanded();
			const staleExpansion = requestedRecentExpanded !== undefined &&
				typeof data.recentExpanded === 'boolean' && data.recentExpanded !== requestedRecentExpanded;
			if (!staleExpansion && typeof data.recentExpanded === 'boolean') {
				requestedRecentExpanded = undefined;
				expanded = data.recentExpanded;
				setRecentExpanded(expanded);
			}
			const recentCwd = data.recentCwd ?? data.selectedCwd;
			if (!staleExpansion && resolvedCwd && recentCwd === resolvedCwd) {
				const incoming = Array.isArray(data.recent) ? data.recent.filter(item => item.cwd === resolvedCwd) : [];
				const loading = expanded && Boolean(data.recentLoading);
				if (!loading || incoming.length || resolvedCwd !== current) setRecent(incoming);
				setRecentLoading(loading);
				setRecentErrors(data.recentErrors ?? {});
			} else if (resolvedCwd && expanded && resolvedCwd !== current) {
				setRecentLoading(true);
			}
			setError(data.error ?? '');
			// Model/history refreshes can arrive before the launch has finished.
			if (data.taskResult && submitting()) {
				if (data.taskResult === 'started') {
					setDraft('');
					setImages([]);
					setImageError('');
					persistDraft('', []);
				}
				setSubmitting(false);
				if (data.taskResult === 'rejected') requestAnimationFrame(() => promptEl?.focus());
			}
		};

		const onPointerDown = (event: PointerEvent) => {
			if (!openMenu()) return;
			const target = event.target as Node | null;
			if (pickerGroupEl?.contains(target)) return;
			setOpenMenu(null);
		};

		const onKeyDown = (event: KeyboardEvent) => {
			if (openMenu() && openMenu() !== 'permission' && event.key === 'Escape') {
				event.preventDefault();
				pickerGroupEl?.querySelector<HTMLButtonElement>('.picker-trigger[aria-expanded="true"]')?.focus();
				setOpenMenu(null);
			}
		};

		const storePendingDraft = () => {
			if (draftTimer !== undefined) persistDraft(draft(), images());
		};
		window.addEventListener('pagehide', storePendingDraft);
		window.addEventListener('message', handleMessage);
		document.addEventListener('pointerdown', onPointerDown);
		document.addEventListener('keydown', onKeyDown);
		post({ type: 'ready' });

		return () => {
			disposed = true;
			storePendingDraft();
			window.removeEventListener('pagehide', storePendingDraft);
			window.removeEventListener('message', handleMessage);
			document.removeEventListener('pointerdown', onPointerDown);
			document.removeEventListener('keydown', onKeyDown);
		};
	});

	return [
		<Show when={browser()} keyed>
			{scope => <SessionBrowser
				initialCwd={scope.cwd}
				worktrees={worktrees()}
				nextRequest={() => ++browserRequest}
				post={post}
				close={closeSessionBrowser}
			/>}
		</Show>,
		<div class="home-shell" id="session-home" hidden={Boolean(browser())}>
			<ImagePreview image={previewImage()} close={() => setPreviewImage(null)} />
			<Show when={!hasWorktree()}>
				<div class="home-empty-worktrees">
					<BranchIcon class="icon home-empty-icon" />
					<span>Open a local Git worktree to start a session.</span>
				</div>
			</Show>

			<Show when={hasWorktree()}>
				<section class="home-section home-recent-section">
					<div class="home-section-header">
						<button
							type="button"
							class="ghost home-section-toggle"
							aria-expanded={recentExpanded() ? 'true' : 'false'}
							aria-controls="home-recent-content"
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
									disabled={recentLoading() || !selectedCwd()}
									aria-label="Refresh recent sessions"
									title="Refresh recent sessions"
									onClick={() => {
										setRecentLoading(true);
										post({ type: 'refreshRecent' });
									}}
								>
									<RefreshIcon class={`icon${showRecentProgress() && hasRecentRows() ? ' home-spin' : ''}`} />
								</button>
							</Show>
							<button
								type="button"
								class="ghost home-inline-action"
								aria-label="Search sessions"
								disabled={Boolean(openingId()) || submitting()}
								title="Search sessions"
								onClick={event => showSessionBrowser(event.currentTarget, selectedCwd())}
							>
								<SearchIcon />
							</button>
						</div>
					</div>

					<Show when={recentExpanded()}>
						<span class="home-recent-sr-only" role="status">{recentStatus()}</span>
						<div id="home-recent-content" aria-busy={recentLoading() ? 'true' : 'false'}>
							<Show when={recentLoading() && !hasRecentRows()}>
								<div class="home-recent-list home-recent-skeleton" data-visible={showRecentProgress() ? 'true' : 'false'} aria-hidden="true">
									<For each={recentPlaceholders}>
										{row => (
											<div class="home-recent-skeleton-row" data-row={row}>
												<span class="home-recent-skeleton-icon" />
												<span class="home-recent-skeleton-body">
													<span class="home-recent-skeleton-title" />
													<span class="home-recent-skeleton-meta" />
												</span>
											</div>
										)}
									</For>
								</div>
							</Show>

							<Show when={!recentLoading() && !hasRecentRows()}>
								<div class="home-muted">{selectedCwd() ? 'No recent sessions in this worktree yet.' : 'Select a worktree to see recent sessions.'}</div>
							</Show>

							<div class="home-recent-list">
								<For each={recent()} keyed={item => item.id}>
									{item => (
										<SessionRow
											item={item()}
											openingId={openingId()}
											mutatingId={mutatingId()}
											open={() => openRecentItem(item())}
											onArchive={() => mutateRecentItem(item(), 'archive')}
											onDelete={() => mutateRecentItem(item(), 'delete')}
										/>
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
												Retry {sessionAgentLabel(agent)}
											</button>
										)}
									</For>
								</div>
							</Show>

							<button
								type="button"
								class="ghost home-view-all"
								disabled={Boolean(openingId()) || submitting()}
								onClick={event => showSessionBrowser(event.currentTarget)}
							>
								<span>View all sessions</span>
								<span aria-hidden="true">→</span>
							</button>
						</div>
					</Show>
				</section>

				<Show when={needsWorktreeChoice()}>
					<div class="home-error" role="status">The draft’s original worktree is unavailable. Select a worktree before sending.</div>
				</Show>
				<form
					class={["home-composer", { "home-drop-active": dropActive() }]}
					onDragEnter={handleDrag}
					onDragOver={handleDrag}
					onDragLeave={handleDrag}
					onDrop={handleDrag}
					onSubmit={(event) => {
						event.preventDefault();
						if (!openMenu()) submitTask();
					}}
				>
					<Show when={images().length > 0}>
						<ul class="home-image-attachments" aria-label="Image attachments">
							<For each={images()} keyed={image => image.id}>
								{image => (
									<li>
										<button
											type="button"
											class="home-image-thumbnail"
											aria-label={`Preview ${image().name}`}
											onClick={() => setPreviewImage({ src: imageDataUrl(image()), name: image().name })}
										>
											<img src={imageDataUrl(image())} alt="" draggable={false} />
										</button>
										<span class="home-image-name" title={image().name}>{image().name}</span>
										<button
											type="button"
											class="ghost home-image-remove"
											aria-label={`Remove ${image().name}`}
											title={`Remove ${image().name}`}
											disabled={submitting()}
											onClick={() => removeImage(image().id)}
										>
											<CloseIcon />
										</button>
									</li>
								)}
							</For>
						</ul>
					</Show>
					<Show when={imageError()}>
						<div class="home-image-error" role="alert">{imageError()}</div>
					</Show>
					<Show when={readingImages()}>
						<div class="home-image-error" role="status">Reading images…</div>
					</Show>
					<textarea
						id="home-prompt"
						ref={(el) => { promptEl = el; el.value = draft(); }}
						rows={3}
						placeholder={`Describe a task for ${currentAgentLabel()}…`}
						aria-label={`Describe a task for ${currentAgentLabel()}`}
						disabled={submitting()}
						onInput={(event) => updateDraft(event.currentTarget.value)}
						onPaste={pasteImages}
						onKeyDown={(event) => {
							if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.isComposing && event.keyCode !== 229) {
								event.preventDefault();
								submitTask();
							}
						}}
					/>
					<WorktreePicker worktrees={worktrees()} cwd={selectedCwd()} disabled={submitting() || readingImages()} onSelect={chooseWorktree} />
					<div class="home-composer-bar">
						<div
							class="picker-group home-pickers"
							ref={(el) => { pickerGroupEl = el; }}
							onKeyDown={handlePickerKey}
							onFocusOut={(event) => {
								if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) {
									setOpenMenu(null);
								}
							}}
						>
							<div class="picker">
								<button
									type="button"
									class="ghost picker-trigger picker-agent-trigger"
									disabled={submitting()}
									aria-label={`Agent: ${currentAgentLabel()}`}
									title={`Agent: ${currentAgentLabel()}`}
									aria-haspopup="listbox"
									aria-expanded={openMenu() === 'agent' ? 'true' : 'false'}
									onClick={(event) => {
										event.stopPropagation();
										togglePicker('agent');
									}}
								>
									<AgentBrandIcon agent={selectedAgent()} />
									<span class="picker-label">{currentAgentLabel()}</span>
									<ChevronDownIcon />
								</button>
								<div class="picker-menu picker-menu-compact home-picker-menu" hidden={openMenu() !== 'agent'}>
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
									disabled={submitting() || modelPicker()?.busy || !models().length}
									aria-label={`Model: ${activeModel()?.label ?? 'Default'}`}
									title={modelPicker()?.unavailableReason ?? `Model: ${activeModel()?.label ?? 'Default'}`}
									onClick={(event) => {
										event.stopPropagation();
										if (!models().length) return;
										setModelQuery('');
										togglePicker('model');
									}}
								>
									<span class="picker-label">
										{activeModel()?.label ?? (modelPicker()?.loading ? 'Loading…' : 'Default')}
									</span>
									<Show when={models().length > 0}>
										<ChevronDownIcon />
									</Show>
								</button>
								<div class="picker-menu home-picker-menu" hidden={openMenu() !== 'model'}>
									<Show when={showModelSearch()}>
										<div class="picker-search-wrap">
											<SearchIcon />
											<input
												class="picker-search"
												type="text"
												placeholder="Search models…"
												aria-label="Search models"
												value={modelQuery()}
												onInput={(event) => setModelQuery(event.currentTarget.value)}
											/>
										</div>
									</Show>
									<Show when={!filteredModels().length}>
										<div class="picker-empty" role="status">No matching models</div>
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
										disabled={submitting() || modelPicker()?.busy}
										aria-label={`Reasoning effort: ${activeEffort()?.label ?? efforts()[0]?.label}`}
										title={`Reasoning effort: ${activeEffort()?.label ?? efforts()[0]?.label}`}
										aria-haspopup="listbox"
										aria-expanded={openMenu() === 'effort' ? 'true' : 'false'}
										data-tier={normalizeEffortTier(activeEffort()?.value)}
										onClick={(event) => {
											event.stopPropagation();
											togglePicker('effort');
										}}
									>
										<ThinkingIcon />
										<span class="picker-label">{activeEffort()?.label ?? efforts()[0]?.label ?? ''}</span>
										<ChevronDownIcon />
									</button>
									<div class="picker-menu picker-menu-compact home-picker-menu" hidden={openMenu() !== 'effort'}>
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
							<PermissionPicker
								id="home-permissions"
								home
								picker={permissionPicker()}
								disabled={submitting() || !selectedCwd()}
								open={openMenu() === 'permission'}
								openMenu={() => setOpenMenu('permission')}
								closeMenu={() => {
									if (openMenu() === 'permission') setOpenMenu(null);
								}}
								choose={choosePermission}
							/>
						</div>

						<button
							type="button"
							class="ghost home-image-add"
							aria-label="Attach images"
							title="Attach images (or paste or drop)"
							disabled={submitting() || readingImages()}
							onClick={() => fileInputEl?.click()}
						>
							<ImageIcon />
						</button>
						<input
							ref={(el) => { fileInputEl = el; }}
							type="file"
							multiple
							accept={IMAGE_ACCEPT}
							hidden
							onChange={(event) => {
								const files = Array.from(event.currentTarget.files ?? []);
								event.currentTarget.value = '';
								void addImageFiles(files);
								promptEl?.focus();
							}}
						/>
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
					<Show when={permissionPicker()?.busy || modelPicker()?.busy || modelPicker()?.unavailableReason}>
						<div class="home-composer-hint" role="status">
							{permissionPicker()?.busy ? 'Updating permissions…' : modelPicker()?.busy ? 'Updating model settings…' : modelPicker()?.unavailableReason}
						</div>
					</Show>
				</form>

				<Show when={error()}>
					<div class="home-error" role="alert">{error()} <button type="button" class="ghost" onClick={() => post({ type: 'manageAgents' })}>Manage Agents</button></div>
				</Show>

				<footer class="home-footer">
					<button type="button" class="ghost home-footer-btn" onClick={() => post({ type: 'manageAgents' })}>Manage Agents</button>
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
	];
}
