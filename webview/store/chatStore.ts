import { createContext, createMemo, createSignal, createStore, flush, onSettled, snapshot, useContext } from 'solid-js';
import type {
	AgentOption,
	ApprovalFormSubmission,
	ApprovalRequest,
	BootConfig,
	ChatAgentId,
	ChatIdentity,
	ChatState,
	CompletionItem,
	CompletionKind,
	Delta,
	DraftImage,
	EntryRecord,
	HomeWorktreeOption,
	HostMessage,
	ModelPickerState,
	PersistedWebviewState,
	PickerOption,
	QueuedItem,
	Row,
	TurnActivity,
	TurnRecord,
	VsCodeApi,
	WebviewMessage,
} from '../types';
import {
	DATA_IMAGE_URL_RE,
	imageDataUrl,
	isImageFile,
	readFileAsBase64,
	restoreValidImages,
	supportedImageMime,
	withFileReferences,
} from '../utils';

declare global {
	interface Window {
		acquireVsCodeApi?: () => VsCodeApi;
	}
}

export type TopLevelItem =
	| { kind: 'turn'; id: string }
	| { kind: 'entry'; id: string };

export type PendingSubmission = {
	id: string;
	mode: 'send' | 'queue' | 'steer';
	text: string;
	formattedText: string;
	images: DraftImage[];
	files: string[];
	startedAt: number;
	revised: boolean;
	sawBusy: boolean;
	turnConfirmed?: boolean;
	optimisticTurnId?: string;
	optimisticEntryId?: string;
};

type TimedOutSubmission = {
	id: string;
	text: string;
	images: DraftImage[];
	files: string[];
	revised: boolean;
};

export type CompletionToken = {
	kind: 'reference' | 'skill';
	query: string;
	start: number;
	end: number;
};

export type CompletionPopupState = {
	open: boolean;
	title: string;
	items: CompletionItem[];
	status: string;
	activeIndex: number;
	token?: CompletionToken;
	request?: string;
};

export type PreviewImageState = {
	src: string;
	name: string;
} | null;

type StoreData = {
	topOrder: TopLevelItem[];
	turns: Record<string, TurnRecord>;
	entries: Record<string, EntryRecord>;
	activeTurn: string;
	serverState: ChatState | undefined;
	queue: QueuedItem[];
	approvals: ApprovalRequest[];
	attachments: string[];
};

function createFallbackVsCodeApi(): VsCodeApi {
	let mem: PersistedWebviewState | undefined;
	return {
		postMessage: () => {},
		getState: () => mem,
		setState: (state) => {
			mem = state;
		},
	};
}

export const SEND_ACK_TIMEOUT_MS = 45_000;

export function createChatStore(boot: BootConfig, options?: { sendAckTimeoutMs?: number }) {
	const sendAckTimeoutMs = options?.sendAckTimeoutMs ?? SEND_ACK_TIMEOUT_MS;
	const vscode: VsCodeApi = typeof window.acquireVsCodeApi === 'function'
		? window.acquireVsCodeApi()
		: createFallbackVsCodeApi();

	const previous = vscode.getState();
	const saved = previous?.chat?.key === boot.key ? previous : undefined;

	const [store, setStore] = createStore<StoreData>({
		topOrder: [],
		turns: {},
		entries: {},
		activeTurn: '',
		serverState: undefined,
		queue: [],
		approvals: [],
		attachments: [],
	});

	const [promptText, setPromptText] = createSignal(saved?.draft ?? '');
	const [draftImages, setDraftImages] = createSignal<DraftImage[]>([]);
	const [imageReadError, setImageError] = createSignal('');
	const imageError = createMemo(() => draftImages().length && !store.serverState?.preparing && store.serverState?.canImages === false
		? 'This model does not support images. Choose an image-capable model or remove the attachments to send.'
		: imageReadError());
	const [readingImages, setReadingImages] = createSignal(false);
	const [previewImage, setPreviewImage] = createSignal<PreviewImageState>(null);

	const [stopping, setStopping] = createSignal(false);
	const [loadingOlder, setLoadingOlder] = createSignal(false);
	const [loadingHistory, setLoadingHistory] = createSignal(false);
	const [choosingPermission, setChoosingPermission] = createSignal(false);
	const [completionPending, setCompletionPending] = createSignal(false);
	const [fileDragging, setFileDragging] = createSignal(false);

	const [openMenu, setOpenMenu] = createSignal<'agent' | 'model' | 'effort' | 'permission' | 'newChat' | null>(null);
	const [switchingAgent, setSwitchingAgent] = createSignal(false);
	let pendingAutoSend: { text: string; images: DraftImage[] } | undefined;
	let launchAutoSendSeen = false;
	const [optimisticModel, setOptimisticModel] = createSignal<{ value: string; label: string } | null>(null);
	const [optimisticEffort, setOptimisticEffort] = createSignal<{ value: string; label: string } | null>(null);
	const [disabledApprovals, setDisabledApprovals] = createSignal<Record<string, boolean>>({});
	const [approvalErrors, setApprovalErrors] = createSignal<Record<string, string>>({});
	const inFlightApprovals = new Set<string>();
	const [pendingSubmission, setPendingSubmission] = createSignal<PendingSubmission | undefined>(undefined);
	const [danglingOptimisticEntry, setDanglingOptimisticEntry] = createSignal<{ turnId: string; entryId: string } | undefined>(undefined);
	const [clientError, setClientError] = createSignal('');
	const displayError = createMemo(() => store.serverState?.error || clientError());

	// Shared 1Hz clock for live elapsed turn timers (only ticks while an active turn is running).
	const [nowMs, setNowMs] = createSignal(Date.now());

	// External callbacks wired by UI components (scroll preservation, prompt focus, completion, inline markdown images).
	let onBeforeOlderPrepend: (() => { height: number; offset: number }) | undefined;
	let onAfterOlderPrepend: ((snapshot: { height: number; offset: number }) => void) | undefined;
	let onScrollToBottom: ((force?: boolean) => void) | undefined;
	let onFocusPrompt: (() => void) | undefined;
	let onCompletionMessage: ((msg: HostMessage) => boolean) | undefined;
	let onChatImageMessage: ((msg: Extract<HostMessage, { type: 'chatImage' }>) => void) | undefined;
	let onCloseCompletion: (() => void) | undefined;
	let onOpenCompletion: ((kind: 'reference' | 'skill') => void) | undefined;
	let onResetScroll: (() => void) | undefined;

	let chatIdentity: ChatIdentity | undefined = saved?.chat;
	let homeDraft = previous?.homeDraft;
	const [worktrees, setWorktrees] = createSignal<HomeWorktreeOption[]>([]);
	const [history, setHistory] = createSignal<{ cwd?: string } | null>(null);
	let persistedAgent = boot.agentId;
	let disposed = false;
	let receivedDraft = false;
	let draftTimer: ReturnType<typeof setTimeout> | undefined;
	let pendingAckTimer: ReturnType<typeof setTimeout> | undefined;
	let timedOutSubmission: TimedOutSubmission | undefined;
	let lastPersistedDraft = saved?.draft ?? '';
	let elapsedInterval: ReturnType<typeof setInterval> | undefined;

	function shouldArmPendingAckTimer(pending: PendingSubmission): boolean {
		return !document.hidden && !(pending.mode === 'send' && pending.turnConfirmed);
	}

	function clearPendingAckTimer(): void {
		if (pendingAckTimer !== undefined) {
			clearTimeout(pendingAckTimer);
			pendingAckTimer = undefined;
		}
	}

	function armPendingAckTimer(submissionId: string): void {
		clearPendingAckTimer();
		if (sendAckTimeoutMs <= 0 || document.hidden) return;
		pendingAckTimer = setTimeout(() => {
			pendingAckTimer = undefined;
			if (disposed) return;
			const pending = pendingSubmission();
			if (!pending || pending.id !== submissionId || !shouldArmPendingAckTimer(pending)) return;
			timedOutSubmission = {
				id: pending.id,
				text: pending.text,
				images: pending.images,
				files: pending.files,
				revised: pending.revised,
			};
			setStore((draft) => {
				rollbackPendingSubmission(draft, pending);
			});
			setClientError('The extension host did not respond to your message. Reload the window or reopen this chat from History.');
			syncElapsedTimer(Boolean(effectiveActiveTurn()));
		}, sendAckTimeoutMs);
	}

	function postMessage(msg: WebviewMessage): void {
		if (boot.sidebarId && ['newChat', 'closeChat', 'history', 'selectWorktree'].includes(msg.type)) flushDraftPersist(true);
		vscode.postMessage(boot.sidebarId ? { ...msg, sidebarId: boot.sidebarId } : msg);
	}

	// Saving the editor snapshot must not cancel the debounced draft message to the host.
	function saveWebviewState(text: string, pending: PendingSubmission | undefined): void {
		vscode.setState({
			homeDraft,
			otherHomeDrafts: previous?.otherHomeDrafts,
			agent: persistedAgent,
			draft: text,
			chat: chatIdentity,
			pending: pending
				? { id: pending.id, revised: pending.revised, images: pending.images.map(image => image.id) }
				: undefined,
		});
	}

	function flushDraftPersist(report: boolean, text = promptText()): void {
		if (draftTimer !== undefined) {
			clearTimeout(draftTimer);
			draftTimer = undefined;
		}
		saveWebviewState(text, pendingSubmission());
		if (report && text !== lastPersistedDraft) {
			lastPersistedDraft = text;
			postMessage({ type: 'draft', text });
		}
	}

	function scheduleDraftPersist(report = true): void {
		if (draftTimer !== undefined) {
			clearTimeout(draftTimer);
		}
		draftTimer = setTimeout(() => flushDraftPersist(report), 150);
	}

	function updatePromptText(next: string, report = true): void {
		pendingAutoSend = undefined;
		const pending = pendingSubmission();
		if (pending && !pending.revised) {
			setPendingSubmission({ ...pending, revised: true });
		}
		if (timedOutSubmission && !timedOutSubmission.revised) {
			timedOutSubmission.revised = true;
		}
		setPromptText(next);
		if (report) {
			if (boot.sidebarId) flushDraftPersist(true, next);
			else scheduleDraftPersist(true);
		} else {
			lastPersistedDraft = next;
			flushDraftPersist(false, next);
		}
	}

	// Derived pickers & control availability
	const pickerState = createMemo<ModelPickerState>(() => {
		const picker = store.serverState?.modelPicker;
		if (picker) {
			return picker;
		}
		const fallback = store.serverState?.model;
		return {
			loading: false,
			busy: false,
			model: fallback?.model ? { value: fallback.model, label: fallback.model } : undefined,
			effort: fallback?.effort ? { value: fallback.effort, label: fallback.effort } : undefined,
			models: [],
			efforts: [],
			effortLabel: 'Reasoning effort',
		};
	});

	const displayedModel = createMemo(() => optimisticModel() ?? pickerState().model);
	const displayedEffort = createMemo(() => optimisticEffort() ?? pickerState().effort);

	const effectiveActiveTurn = createMemo(() => {
		if (store.activeTurn) {
			return store.activeTurn;
		}
		const pending = pendingSubmission();
		if (pending?.mode === 'send' && pending.optimisticTurnId) {
			return pending.optimisticTurnId;
		}
		return '';
	});

	const hasAnyEntries = createMemo(() => store.topOrder.length > 0);

	const isEmptyVisible = createMemo(() => {
		const state = store.serverState;
		return !hasAnyEntries() && Boolean(state) && !state?.busy && !state?.error && !pendingSubmission();
	});

	const isWaiting = createMemo(() => {
		const state = store.serverState;
		const pending = pendingSubmission();
		return !state || state.busy || pending?.mode === 'send';
	});

	const isActionInProgress = createMemo(
		() => switchingAgent() || loadingHistory() || loadingOlder() || choosingPermission() || completionPending(),
	);

	const isComposeBlocked = createMemo(() => {
		const state = store.serverState;
		const pending = pendingSubmission();
		if (!state) {
			return true;
		}
		// While an initial idle send is awaiting turn/start, block submitting another until canQueue arrives,
		// EXCEPT user can keep typing in the textarea!
		if (pending?.mode === 'send') {
			return true;
		}
		return Boolean(state.busy && !state.canQueue);
	});

	const canSubmit = createMemo(() => {
		const state = store.serverState;
		if (!state || isActionInProgress() || readingImages()) {
			return false;
		}
		const pending = pendingSubmission();
		if (pending) {
			return false;
		}
		if (state.busy && !state.canQueue) {
			return false;
		}
		if (draftImages().length && (state.preparing || state.canImages === false)) return false;
		return Boolean(promptText().trim()) || draftImages().length > 0;
	});

	const canSteer = createMemo(() => canSubmit() && Boolean(store.serverState?.canSteer));

	const canAttachImages = createMemo(() => {
		const state = store.serverState;
		const pending = pendingSubmission();
		const available = state?.canImages !== false;
		const enabled = Boolean(state && !switchingAgent() && !pending && (!state.busy || state.canQueue));
		return { available, enabled };
	});

	const statusText = createMemo(() => {
		const state = store.serverState;
		if (!state) {
			return '';
		}
		if (effectiveActiveTurn()) {
			return '';
		}
		return state.busy || state.preparing ? state.status : '';
	});

	const chatTitle = createMemo(() => store.serverState?.chatName || boot.branch);
	const activeAgentId = createMemo<ChatAgentId>(() => store.serverState?.agentId ?? boot.agentId);
	const activeAgentLabel = createMemo(() => store.serverState?.agentLabel ?? boot.agent);
	const availableAgents = createMemo<AgentOption[]>(() => store.serverState?.availableAgents ?? []);
	const permissionPicker = createMemo(() => store.serverState?.permissionPicker);
	const hasConversation = createMemo(() => Boolean(
		store.serverState?.hasConversation || hasAnyEntries() || pendingSubmission() || store.queue.length > 0,
	));
	const canDropFiles = createMemo(() => !switchingAgent() && (store.serverState?.canDropFiles ?? boot.files));
	const canChooseAgent = createMemo(() => !switchingAgent() && !choosingPermission() && !readingImages() && !pendingSubmission());

	// Manage shared 1s elapsed timer cleanly without polling when idle or hidden.
	function syncElapsedTimer(active: boolean): void {
		if (active && !elapsedInterval) {
			setNowMs(Date.now());
			elapsedInterval = setInterval(() => {
				if (!document.hidden) {
					setNowMs(Date.now());
				}
			}, 1000);
		} else if (!active && elapsedInterval) {
			clearInterval(elapsedInterval);
			elapsedInterval = undefined;
		}
	}

	function ensureTurnInDraft(draft: StoreData, turnId: string, prepend: boolean): TurnRecord {
		let turn = draft.turns[turnId];
		if (!turn) {
			turn = { id: turnId, entryIds: [] };
			draft.turns[turnId] = turn;
			if (prepend) {
				draft.topOrder.unshift({ kind: 'turn', id: turnId });
			} else {
				draft.topOrder.push({ kind: 'turn', id: turnId });
			}
		}
		return turn;
	}

	function upsertRowInDraft(
		draft: StoreData,
		row: Row,
		mode: 'append' | 'prepend',
		prependState?: {
			buckets: Map<string, string[]>;
			top: TopLevelItem[];
			newTurns: Set<string>;
		},
		replaceOptimisticEntry?: { turnId: string; entryId: string; onReplaced: () => void },
	): void {
		const validImages: string[] = [];
		const validImagePaths: string[] = [];
		if (Array.isArray(row.images)) {
			const rawPaths = Array.isArray(row.imagePaths) ? row.imagePaths : [];
			for (let i = 0; i < row.images.length; i++) {
				const url = row.images[i];
				if (DATA_IMAGE_URL_RE.test(url)) {
					validImages.push(url);
					validImagePaths.push(typeof rawPaths[i] === 'string' ? rawPaths[i] : '');
				}
			}
		}
		const turnId = row.turnId ?? '';
		const existing = draft.entries[row.id];

		if (existing) {
			existing.label = row.label;
			existing.text = row.text;
			existing.detail = row.detail ?? '';
			existing.folded = Boolean(row.folded);
			existing.status = row.status ?? '';
			existing.turnId = turnId;
			existing.hasDiff = Boolean(row.hasDiff);
			if (validImages.length && (validImages.length >= existing.images.length)) {
				existing.images = validImages;
				if (validImagePaths.some(Boolean)) {
					existing.imagePaths = validImagePaths;
				}
			}
			existing.phase = row.phase ?? '';
			existing.activityKind = row.activityKind ?? '';
			existing.optimistic = false;
			return;
		}

		const nextEntry: EntryRecord = {
			id: row.id,
			label: row.label,
			text: row.text,
			detail: row.detail ?? '',
			folded: Boolean(row.folded),
			status: row.status ?? '',
			turnId,
			hasDiff: Boolean(row.hasDiff),
			images: validImages,
			imagePaths: validImagePaths,
			phase: row.phase ?? '',
			activityKind: row.activityKind ?? '',
		};

		// Seamlessly replace an optimistic 'You' bubble in-place so there is zero flicker or duplication.
		if (
			mode === 'append'
			&& replaceOptimisticEntry
			&& row.label === 'You'
			&& (!turnId || turnId === replaceOptimisticEntry.turnId)
		) {
			const optId = replaceOptimisticEntry.entryId;
			const targetTurn = draft.turns[replaceOptimisticEntry.turnId];
			if (targetTurn) {
				const idx = targetTurn.entryIds.indexOf(optId);
				if (idx >= 0) {
					const optEntry = draft.entries[optId];
					if (optEntry?.imageNames?.length && nextEntry.images.length === optEntry.imageNames.length) {
						nextEntry.imageNames = optEntry.imageNames;
					}
					delete draft.entries[optId];
					draft.entries[row.id] = nextEntry;
					targetTurn.entryIds[idx] = row.id;
					replaceOptimisticEntry.onReplaced();
					return;
				}
			}
		}

		draft.entries[row.id] = nextEntry;

		if (mode === 'prepend' && prependState) {
			if (turnId) {
				if (prependState.newTurns.has(turnId)) {
					draft.turns[turnId].entryIds.push(row.id);
				} else if (draft.turns[turnId]) {
					let bucket = prependState.buckets.get(turnId);
					if (!bucket) {
						bucket = [];
						prependState.buckets.set(turnId, bucket);
					}
					bucket.push(row.id);
				} else {
					draft.turns[turnId] = { id: turnId, entryIds: [row.id] };
					prependState.newTurns.add(turnId);
					prependState.top.push({ kind: 'turn', id: turnId });
				}
			} else {
				prependState.top.push({ kind: 'entry', id: row.id });
			}
			return;
		}

		if (turnId) {
			const turn = ensureTurnInDraft(draft, turnId, false);
			turn.entryIds.push(row.id);
		} else {
			draft.topOrder.push({ kind: 'entry', id: row.id });
		}
	}

	function removeOptimisticFromDraft(draft: StoreData, turnId?: string, entryId?: string): void {
		if (entryId) {
			delete draft.entries[entryId];
		}
		if (turnId) {
			const turn = draft.turns[turnId];
			if (turn) {
				if (entryId) {
					const idx = turn.entryIds.indexOf(entryId);
					if (idx >= 0) {
						turn.entryIds.splice(idx, 1);
					}
				}
				if (turn.entryIds.length === 0 && turn.optimistic) {
					delete draft.turns[turnId];
					const topIdx = draft.topOrder.findIndex(item => item.kind === 'turn' && item.id === turnId);
					if (topIdx >= 0) {
						draft.topOrder.splice(topIdx, 1);
					}
				}
			}
		}
	}

	function rollbackPendingSubmission(draft: StoreData, pending: PendingSubmission): void {
		removeOptimisticFromDraft(draft, pending.optimisticTurnId, pending.optimisticEntryId);
		if (pending.mode === 'queue') {
			const idx = draft.queue.findIndex(item => item.id === pending.id);
			if (idx >= 0) {
				draft.queue.splice(idx, 1);
			}
		}
		if (!pending.revised && !promptText()) {
			setPromptText(pending.text);
			if (pending.images.length) {
				setDraftImages(pending.images);
			}
			if (pending.files.length) {
				const existing = new Set(draft.attachments);
				for (const file of pending.files) {
					if (!existing.has(file)) {
						draft.attachments.push(file);
					}
				}
			}
		}
		clearPendingAckTimer();
		setPendingSubmission(undefined);
		setDanglingOptimisticEntry(undefined);
		scheduleDraftPersist(true);
	}

	function sameImages(left: readonly DraftImage[], right: readonly DraftImage[]): boolean {
		return left.length === right.length && left.every((image, index) => image.id === right[index].id);
	}

	function tryAutoSend(): void {
		if (!pendingAutoSend) return;
		// Solid 2 batches writes. Commit this one-off prompt and readiness update before
		// checking canSubmit(), without forcing synchronous renders during streaming.
		flush();
		const state = store.serverState;
		if (!state || ((state.busy || state.preparing) && !state.error)) return;
		const { text, images } = pendingAutoSend;
		pendingAutoSend = undefined;
		if (!state.error && promptText() === text && sameImages(draftImages(), images) && !store.attachments.length) {
			submit(false);
		}
	}

	function receiveHostMessage(update: HostMessage): void {
		if (!update || typeof update !== 'object') {
			return;
		}
		if (update.type === 'sidebarContext' || update.type === 'showHistory') {
			setWorktrees(update.worktrees);
			if (update.type === 'showHistory') {
				setOpenMenu(null);
				onCloseCompletion?.();
				setLoadingHistory(false);
				setHistory({ cwd: update.cwd });
			}
			return;
		}
		if (update.type === 'addReference') {
			const draft = promptText();
			const next = (draft ? draft + '\n' : '') + update.text + '\n';
			updatePromptText(next);
			flushDraftPersist(true, next);
			onFocusPrompt?.();
			return;
		}
		if (onCompletionMessage?.(update)) {
			return;
		}
		if (update.type === 'chatImage') {
			onChatImageMessage?.(update);
			return;
		}
		if (update.type === 'permissionsDone') {
			setChoosingPermission(false);
			return;
		}
		if (update.type === 'historyDone') {
			setLoadingHistory(false);
			return;
		}
		if (update.type === 'agentSwitchDone') {
			setSwitchingAgent(false);
			return;
		}
		if (update.type === 'autoSend') {
			if (launchAutoSendSeen) return;
			launchAutoSendSeen = true;
			flush();
			const images = restoreValidImages(update.images);
			if ((!update.text.trim() && !images.length) || pendingSubmission() || switchingAgent() || readingImages()) return;
			const existing = draftImages();
			if ((promptText() && promptText() !== update.text) || (existing.length && !sameImages(existing, images))) return;
			pendingAutoSend = { text: update.text, images };
			setPromptText(update.text);
			if (!existing.length && images.length) {
				setDraftImages(images);
				postMessage({ type: 'draftImages', images });
			}
			if (homeDraft && homeDraft.cwd === boot.cwd && homeDraft.text.trim() === update.text.trim() && sameImages(homeDraft.images ?? [], images)) homeDraft = undefined;
			flushDraftPersist(true, update.text);
			tryAutoSend();
			return;
		}
		if (update.type === 'approvalReset') {
			if (update.key) {
				inFlightApprovals.delete(update.key);
				const { key, error } = update;
				if (error) {
					setApprovalErrors(prev => ({ ...prev, [key]: error }));
				} else {
					clearApprovalError(update.key);
				}
			} else {
				inFlightApprovals.clear();
				setApprovalErrors({});
			}
			setDisabledApprovals((prev) => {
				if (!update.key) return {};
				if (!(update.key in prev)) return prev;
				const next = { ...prev };
				delete next[update.key];
				return next;
			});
			return;
		}
		if (update.type === 'sendRejected') {
			if (timedOutSubmission?.id === update.submission) {
				timedOutSubmission = undefined;
			}
			const pending = pendingSubmission();
			if (pending && pending.id === update.submission) {
				setStore((draft) => {
					rollbackPendingSubmission(draft, pending);
				});
				syncElapsedTimer(Boolean(effectiveActiveTurn()));
			}
			return;
		}
		if (update.type !== 'update') {
			return;
		}
		setClientError('');

		if (update.chat) {
			const identityChanged = Boolean(chatIdentity && chatIdentity.key !== update.chat.key);
			chatIdentity = update.chat;
			persistedAgent = update.state?.agentId ?? persistedAgent;
			let nextDraft = promptText();
			if (identityChanged) {
				pendingAutoSend = undefined;
				timedOutSubmission = undefined;
			}
			if (!receivedDraft || (identityChanged && update.reset)) {
				const currentPending = pendingSubmission();
				if (typeof update.draft === 'string' && (!promptText() || currentPending || identityChanged)) {
					nextDraft = update.draft;
					setPromptText(nextDraft);
					lastPersistedDraft = nextDraft;
				}
				if (update.draftImages !== undefined) {
					setDraftImages(restoreValidImages(update.draftImages));
				} else if (identityChanged && update.reset && update.state?.canImages === false && draftImages().length) {
					setDraftImages([]);
					setImageError('Image attachments were cleared because the selected agent does not support images.');
				}
			}
			receivedDraft = true;
			saveWebviewState(nextDraft, update.reset ? undefined : pendingSubmission());
		}

		const hasOlderRows = Boolean(update.older?.length);
		const scrollSnapshot = hasOlderRows && !update.reset ? onBeforeOlderPrepend?.() : undefined;

		let pending = pendingSubmission();
		let dangling = danglingOptimisticEntry();
		let replacedOptimistic = false;

		setStore((draft) => {
			if (update.reset) {
				draft.topOrder = [];
				draft.turns = {};
				draft.entries = {};
				draft.activeTurn = '';
				if (pending) {
					clearPendingAckTimer();
					setPendingSubmission(undefined);
					pending = undefined;
				}
				if (dangling) {
					setDanglingOptimisticEntry(undefined);
					dangling = undefined;
				}
				onResetScroll?.();
			}

			// Migrate optimistic turn ID to the real turn ID as soon as the host announces it.
			const incomingTurnId = update.activeTurn
				|| update.rows?.find(r => r.turnId && !draft.turns[r.turnId])?.turnId
				|| '';
			if (
				pending?.mode === 'send'
				&& pending.optimisticTurnId
				&& incomingTurnId
				&& incomingTurnId !== pending.optimisticTurnId
			) {
				const optTurnId = pending.optimisticTurnId;
				const optTurn = draft.turns[optTurnId];
				if (optTurn && !draft.turns[incomingTurnId]) {
					delete draft.turns[optTurnId];
					optTurn.id = incomingTurnId;
					optTurn.optimistic = false;
					if (optTurn.activity) {
						optTurn.activity.id = incomingTurnId;
					}
					draft.turns[incomingTurnId] = optTurn;
					const topItem = draft.topOrder.find(item => item.kind === 'turn' && item.id === optTurnId);
					if (topItem) {
						topItem.id = incomingTurnId;
					}
					for (const entryId of optTurn.entryIds) {
						const entry = draft.entries[entryId];
						if (entry) {
							entry.turnId = incomingTurnId;
						}
					}
					pending = { ...pending, optimisticTurnId: incomingTurnId };
					setPendingSubmission(pending);
				}
			}
			if (pending?.mode === 'send' && update.activeTurn && !pending.turnConfirmed) {
				clearPendingAckTimer();
				pending = { ...pending, turnConfirmed: true };
				setPendingSubmission(pending);
			}

			if (hasOlderRows && update.older) {
				const prependState = {
					buckets: new Map<string, string[]>(),
					top: [] as TopLevelItem[],
					newTurns: new Set<string>(),
				};
				for (const row of update.older) {
					upsertRowInDraft(draft, row, 'prepend', prependState);
				}
				for (const [turnId, entryIds] of prependState.buckets) {
					const turn = draft.turns[turnId];
					if (turn) {
						turn.entryIds.unshift(...entryIds);
					}
				}
				if (prependState.top.length) {
					draft.topOrder.unshift(...prependState.top);
				}
			}

			const activeOptimistic = (pending?.optimisticEntryId && pending.optimisticTurnId)
				? {
					turnId: pending.optimisticTurnId,
					entryId: pending.optimisticEntryId,
					onReplaced: () => {
						replacedOptimistic = true;
						if (pending) {
							pending = { ...pending, optimisticEntryId: undefined };
							setPendingSubmission(pending);
						}
					},
				}
				: dangling
					? {
						turnId: dangling.turnId,
						entryId: dangling.entryId,
						onReplaced: () => {
							replacedOptimistic = true;
							dangling = undefined;
							setDanglingOptimisticEntry(undefined);
						},
					}
					: undefined;

			for (const row of update.rows ?? []) {
				upsertRowInDraft(draft, row, 'append', undefined, activeOptimistic);
			}

			for (const delta of update.deltas ?? []) {
				const entry = draft.entries[delta.id];
				if (!entry) {
					continue;
				}
				if (delta.text) {
					entry.text += delta.text;
				}
				if (delta.detail) {
					entry.detail += delta.detail;
				}
			}

			for (const activity of update.turns ?? []) {
				let turn = draft.turns[activity.id];
				if (!turn && activity.id === update.activeTurn) {
					turn = ensureTurnInDraft(draft, activity.id, false);
				}
				if (turn) {
					// Preserve earlier optimistic startedAt so the live timer never jumps backwards.
					const prevStartedAt = turn.activity?.startedAt;
					const nextStartedAt = activity.startedAt ?? prevStartedAt;
					turn.activity = {
						id: activity.id,
						status: activity.status,
						startedAt: nextStartedAt,
						durationMs: activity.durationMs,
					};
				}
			}

			const nextActiveTurn = update.activeTurn ?? '';
			draft.activeTurn = nextActiveTurn;
			if (nextActiveTurn) {
				ensureTurnInDraft(draft, nextActiveTurn, false);
			}

			if (update.queue) {
				// Keep unacknowledged optimistic queued item if host hasn't processed it yet.
				const incomingQueue = update.queue.map(item => ({ ...item }));
				if (
					pending?.mode === 'queue'
					&& update.sent !== pending.id
					&& !update.state?.error
					&& !incomingQueue.some(item => item.id === pending!.id)
				) {
					incomingQueue.push({ id: pending.id, text: pending.text, failed: false });
				}
				draft.queue = incomingQueue;
			}

			if (update.approvals) {
				const nextKeys = new Set(update.approvals.map(item => item.key));
				for (const key of inFlightApprovals) {
					if (!nextKeys.has(key)) inFlightApprovals.delete(key);
				}
				setApprovalErrors(prev => Object.fromEntries(Object.entries(prev).filter(([key]) => nextKeys.has(key))));
				draft.approvals = update.approvals.map(item => ({
					key: item.key,
					kind: item.kind,
					title: item.title,
					detail: item.detail,
					decisions: item.decisions.map(d => ({ ...d })),
					form: item.form
						? {
							...item.form,
							fields: item.form.fields.map(field => ({
								...field,
								options: field.options?.map(opt => ({ ...opt })),
								defaultValue: Array.isArray(field.defaultValue) ? [...field.defaultValue] : field.defaultValue,
							})),
						}
						: undefined,
				}));
				setDisabledApprovals((prev) => {
					const filtered: Record<string, boolean> = {};
					for (const key of Object.keys(prev)) {
						if (nextKeys.has(key)) {
							filtered[key] = prev[key];
						}
					}
					return filtered;
				});
			}

			if (update.attachments) {
				if (pending && update.sent !== pending.id && !update.state?.error && pending.files.length) {
					const sentFiles = new Set(pending.files);
					draft.attachments = update.attachments.filter(file => !sentFiles.has(file));
				} else {
					draft.attachments = [...update.attachments];
				}
			}

			// Reconcile acknowledged submission
			if (pending && update.sent === pending.id) {
				timedOutSubmission = undefined;
				const remainingImages = draftImages().filter(img => !pending!.images.some(sent => sent.id === img.id));
				setDraftImages(remainingImages);
				postMessage({ type: 'draftImages', images: remainingImages });
				if (!pending.revised) {
					setPromptText('');
					lastPersistedDraft = '';
					postMessage({ type: 'draft', text: '' });
				}
				if (pending.optimisticEntryId && pending.optimisticTurnId && !replacedOptimistic) {
					setDanglingOptimisticEntry({ turnId: pending.optimisticTurnId, entryId: pending.optimisticEntryId });
				}
				saveWebviewState(pending.revised ? promptText() : '', undefined);
				clearPendingAckTimer();
				setPendingSubmission(undefined);
				pending = undefined;
			} else if (timedOutSubmission && update.sent === timedOutSubmission.id) {
				const late = timedOutSubmission;
				timedOutSubmission = undefined;
				const currentImages = draftImages();
				const remainingImages = currentImages.filter(img => !late.images.some(sent => sent.id === img.id));
				if (remainingImages.length !== currentImages.length) {
					setDraftImages(remainingImages);
					postMessage({ type: 'draftImages', images: remainingImages });
				}
				let nextDraftText = promptText();
				if (!late.revised && nextDraftText === late.text) {
					nextDraftText = '';
					setPromptText('');
					lastPersistedDraft = '';
					postMessage({ type: 'draft', text: '' });
				}
				if (!update.attachments && late.files.length) {
					const sentFiles = new Set(late.files);
					draft.attachments = draft.attachments.filter(file => !sentFiles.has(file));
				}
				saveWebviewState(nextDraftText, undefined);
			}

			if (update.state) {
				draft.serverState = update.state;
				setOptimisticModel(null);
				setOptimisticEffort(null);

				if (pending) {
					if (update.state.busy) {
						pending = { ...pending, sawBusy: true };
						setPendingSubmission(pending);
					}
					if (update.state.error || (pending.sawBusy && !update.state.busy)) {
						rollbackPendingSubmission(draft, pending);
						pending = undefined;
					}
				}

				if (update.state.error) {
					inFlightApprovals.clear();
					setDisabledApprovals({});
				}
				if (!update.state.canStop || update.state.error) {
					setStopping(false);
				}
				if (!update.state.busy) {
					setLoadingOlder(false);
					setLoadingHistory(false);
				}
			}
		});

		// Only flush synchronously when we must measure DOM height immediately for older-message scroll anchoring;
		// normal streaming deltas let Solid 2 coalesce updates cleanly in its microtask batcher.
		if (scrollSnapshot) {
			flush();
			onAfterOlderPrepend?.(scrollSnapshot);
		} else if ((update.rows?.length || update.deltas?.length || update.reset) && !hasOlderRows) {
			onScrollToBottom?.(Boolean(update.reset));
		}

		syncElapsedTimer(Boolean(update.activeTurn || (pending?.mode === 'send' && pending.optimisticTurnId)));

		if (update.state && pendingAutoSend) tryAutoSend();
	}

	function submit(steering: boolean): void {
		if (steering ? !canSteer() : !canSubmit()) {
			return;
		}
		const state = store.serverState;
		if (!state) {
			return;
		}
		const text = promptText();
		const images = draftImages();
		if (!text.trim() && images.length === 0) {
			return;
		}

		setOpenMenu(null);
		onCloseCompletion?.();
		flushDraftPersist(false);

		pendingAutoSend = undefined;
		timedOutSubmission = undefined;
		const id = crypto.randomUUID();
		const startedAt = Date.now();
		const files = [...store.attachments];
		const formattedText = withFileReferences(text, files);
		const mode: PendingSubmission['mode'] = steering
			? 'steer'
			: state.canQueue
				? 'queue'
				: 'send';

		const optimisticTurnId = mode === 'send'
			? `optimistic:${id}`
			: mode === 'steer' && store.activeTurn
				? store.activeTurn
				: undefined;
		const optimisticEntryId = (mode === 'send' || (mode === 'steer' && store.activeTurn))
			? `optimistic-user:${id}`
			: undefined;

		const nextPending: PendingSubmission = {
			id,
			mode,
			text,
			formattedText,
			images,
			files,
			startedAt,
			revised: false,
			sawBusy: false,
			optimisticTurnId,
			optimisticEntryId,
		};

		// Immediate 0ms optimistic UI update!
		setClientError('');
		setPendingSubmission(nextPending);
		armPendingAckTimer(id);
		setPromptText('');
		setDraftImages([]);
		setImageError('');

		setStore((draft) => {
			if (files.length) {
				draft.attachments = [];
			}
			if (mode === 'send' && optimisticTurnId && optimisticEntryId) {
				const entry: EntryRecord = {
					id: optimisticEntryId,
					label: 'You',
					text: formattedText,
					detail: '',
					folded: false,
					status: '',
					turnId: optimisticTurnId,
					hasDiff: false,
					images: images.map(imageDataUrl),
					imagePaths: [],
					imageNames: images.map(image => image.name),
					phase: '',
					activityKind: '',
					optimistic: true,
				};
				draft.entries[optimisticEntryId] = entry;
				draft.turns[optimisticTurnId] = {
					id: optimisticTurnId,
					entryIds: [optimisticEntryId],
					activity: { id: optimisticTurnId, status: 'inProgress', startedAt },
					optimistic: true,
				};
				draft.topOrder.push({ kind: 'turn', id: optimisticTurnId });
			} else if (mode === 'queue') {
				draft.queue.push({ id, text, failed: false });
			} else if (mode === 'steer' && optimisticTurnId && optimisticEntryId) {
				const turn = draft.turns[optimisticTurnId];
				if (turn) {
					draft.entries[optimisticEntryId] = {
						id: optimisticEntryId,
						label: 'You',
						text: formattedText,
						detail: '',
						folded: false,
						status: '',
						turnId: optimisticTurnId,
						hasDiff: false,
						images: images.map(imageDataUrl),
						imagePaths: [],
						imageNames: images.map(image => image.name),
						phase: '',
						activityKind: '',
						optimistic: true,
					};
					turn.entryIds.push(optimisticEntryId);
				}
			}
		});

		flush();
		syncElapsedTimer(Boolean(effectiveActiveTurn()));
		if (mode === 'send' || mode === 'steer') {
			onScrollToBottom?.(true);
		}
		onFocusPrompt?.();

		saveWebviewState('', nextPending);
		postMessage({ type: 'send', text, submission: id, steer: steering, images });
	}

	function stopTurn(): void {
		if (stopping()) {
			return;
		}
		setStopping(true);
		postMessage({ type: 'stop' });
	}

	function removeAttachment(relative: string): void {
		// Optimistic removal for 0ms feel
		setStore((draft) => {
			const idx = draft.attachments.indexOf(relative);
			if (idx >= 0) {
				draft.attachments.splice(idx, 1);
			}
		});
		postMessage({ type: 'removeFile', relative });
		onFocusPrompt?.();
	}

	function queueAction(
		action: 'editStart' | 'editCancel' | 'edit' | 'up' | 'down' | 'remove' | 'retry',
		id: string,
		text?: string,
	): void {
		// Optimistic local mutation for snappy queue controls
		setStore((draft) => {
			const idx = draft.queue.findIndex(item => item.id === id);
			if (idx < 0) {
				return;
			}
			if (action === 'remove') {
				draft.queue.splice(idx, 1);
			} else if (action === 'up' && idx > 0) {
				const [item] = draft.queue.splice(idx, 1);
				draft.queue.splice(idx - 1, 0, item);
			} else if (action === 'down' && idx < draft.queue.length - 1) {
				const [item] = draft.queue.splice(idx, 1);
				draft.queue.splice(idx + 1, 0, item);
			} else if (action === 'edit' && text !== undefined) {
				draft.queue[idx].text = text;
			} else if (action === 'retry') {
				draft.queue[idx].failed = false;
			}
		});
		postMessage({ type: 'queue', action, id, text });
	}

	function clearApprovalError(key: string): void {
		setApprovalErrors(prev => {
			if (!Object.hasOwn(prev, key)) return prev;
			const next = { ...prev };
			delete next[key];
			return next;
		});
	}

	function beginApproval(key: string): boolean {
		if (inFlightApprovals.has(key)) return false;
		inFlightApprovals.add(key);
		clearApprovalError(key);
		setDisabledApprovals(prev => ({ ...prev, [key]: true }));
		return true;
	}

	function decideApproval(key: string, decision: string): void {
		if (beginApproval(key)) postMessage({ type: 'approve', key, decision });
	}

	function submitApprovalForm(key: string, submission: ApprovalFormSubmission): void {
		if (beginApproval(key)) postMessage({ type: 'approve', key, decision: submission.action, submission });
	}

	function chooseAgent(agent: ChatAgentId): void {
		setOpenMenu(null);
		onFocusPrompt?.();
		if (agent === activeAgentId() || !canChooseAgent()) {
			return;
		}
		pendingAutoSend = undefined;
		flushDraftPersist(true);
		setSwitchingAgent(true);
		postMessage({ type: 'selectAgent', agent });
	}

	function chooseModel(item: PickerOption): void {
		const picker = pickerState();
		setOpenMenu(null);
		onFocusPrompt?.();
		if (item.value === picker.model?.value) {
			return;
		}
		setOptimisticModel({ value: item.value, label: item.label });
		postMessage({ type: 'selectModel', model: item.value });
	}

	function chooseEffort(item: PickerOption): void {
		const picker = pickerState();
		setOpenMenu(null);
		onFocusPrompt?.();
		if (item.value === picker.effort?.value) {
			return;
		}
		setOptimisticEffort({ value: item.value, label: item.label });
		postMessage({ type: 'selectEffort', effort: item.value });
	}

	function openPermissions(): void {
		if (permissionPicker()?.options.length) setOpenMenu(openMenu() === 'permission' ? null : 'permission');
	}

	function choosePermission(mode: string, confirmed = false): void {
		const picker = permissionPicker();
		const option = picker?.options.find(item => item.value === mode);
		if (!picker || picker.busy || !option || option.value === picker.selected || (option.requiresConfirmation && !confirmed)
			|| choosingPermission() || switchingAgent() || pendingSubmission()) return;
		setOpenMenu(null);
		setChoosingPermission(true);
		postMessage({ type: 'selectPermission', permission: mode, confirmed: confirmed ? true : undefined });
	}

	function openHistory(): void {
		setOpenMenu(null);
		setLoadingHistory(true);
		postMessage({ type: 'history' });
	}

	function loadOlder(): void {
		if (loadingOlder() || !store.serverState?.hasOlder) {
			return;
		}
		setLoadingOlder(true);
		postMessage({ type: 'older' });
	}

	async function addImageFiles(files: File[]): Promise<void> {
		const availability = canAttachImages();
		if (!files.length || !availability.available || !availability.enabled || readingImages()) {
			return;
		}
		pendingAutoSend = undefined;
		setReadingImages(true);
		const key = chatIdentity?.key;
		let problem = '';
		const added: DraftImage[] = [];
		try {
			for (const file of files) {
				const mimeType = supportedImageMime(file);
				if (!mimeType) {
					problem = 'Attach a PNG, JPEG, GIF, or WebP image.';
					continue;
				}
				if (!file.size) {
					problem = 'Attach a PNG, JPEG, GIF, or WebP image.';
					continue;
				}
				const name = file.name || 'Clipboard image';
				try {
					const image: DraftImage = {
						id: crypto.randomUUID(),
						name,
						mimeType,
						data: await readFileAsBase64(file),
					};
					const preview = new Image();
					preview.src = imageDataUrl(image);
					await preview.decode();
					added.push(image);
				} catch {
					problem = `Could not read image ${name}.`;
				}
			}
		} finally {
			if (!disposed) {
				setReadingImages(false);
				if (key === chatIdentity?.key && canAttachImages().available) {
					setImageError(problem);
					if (added.length) {
						// The user may have removed earlier attachments while these decoded.
						const nextImages = [...draftImages(), ...added];
						setDraftImages(nextImages);
						postMessage({ type: 'draftImages', images: nextImages });
					}
				}
			}
		}
	}

	function removeDraftImage(id: string): void {
		const next = draftImages().filter(item => item.id !== id);
		setDraftImages(next);
		setImageError('');
		postMessage({ type: 'draftImages', images: next });
		onFocusPrompt?.();
	}

	function handleDroppedFiles(transfer: DataTransfer | null): boolean {
		const imageFiles = Array.from(transfer?.files ?? []).filter(isImageFile);
		if (imageFiles.length) {
			const availability = canAttachImages();
			if (availability.available && availability.enabled) {
				void addImageFiles(imageFiles);
			}
			return true;
		}
		return false;
	}

	// Setup window message listener and lifecycle inside owned component root via onSettled.
	function mountListeners(): void {
		onSettled(() => {
			const handleMessage = (event: MessageEvent<HostMessage>) => {
				receiveHostMessage(event.data);
			};
			const handleVisibility = () => {
				if (document.hidden) {
					flushDraftPersist(true);
					clearPendingAckTimer();
				} else {
					if (effectiveActiveTurn()) {
						setNowMs(Date.now());
					}
					const pending = pendingSubmission();
					if (pending && shouldArmPendingAckTimer(pending)) {
						armPendingAckTimer(pending.id);
					}
				}
			};
			const handlePageHide = () => flushDraftPersist(true);

			window.addEventListener('message', handleMessage);
			document.addEventListener('visibilitychange', handleVisibility);
			window.addEventListener('pagehide', handlePageHide);

			postMessage({ type: 'ready' });

			return () => {
				disposed = true;
				window.removeEventListener('message', handleMessage);
				document.removeEventListener('visibilitychange', handleVisibility);
				window.removeEventListener('pagehide', handlePageHide);
				if (draftTimer !== undefined) {
					clearTimeout(draftTimer);
				}
				clearPendingAckTimer();
				if (elapsedInterval !== undefined) {
					clearInterval(elapsedInterval);
				}
			};
		});
	}

	return {
		boot,
		worktrees,
		history,
		setHistory,
		store,
		promptText,
		updatePromptText,
		draftImages,
		imageError,
		readingImages,
		previewImage,
		setPreviewImage,
		stopping,
		loadingOlder,
		loadingHistory,
		choosingPermission,
		completionPending,
		setCompletionPending,
		fileDragging,
		setFileDragging,
		openMenu,
		setOpenMenu,
		switchingAgent,
		activeAgentId,
		activeAgentLabel,
		availableAgents,
		hasConversation,
		canDropFiles,
		canChooseAgent,
		displayedModel,
		displayedEffort,
		pickerState,
		effectiveActiveTurn,
		hasAnyEntries,
		isEmptyVisible,
		isWaiting,
		isActionInProgress,
		isComposeBlocked,
		canSubmit,
		canSteer,
		canAttachImages,
		statusText,
		displayError,
		chatTitle,
		disabledApprovals,
		approvalErrors,
		clearApprovalError,
		nowMs,
		postMessage,
		submit,
		stopTurn,
		removeAttachment,
		queueAction,
		decideApproval,
		submitApprovalForm,
		chooseAgent,
		chooseModel,
		chooseEffort,
		permissionPicker,
		choosePermission,
		openPermissions,
		openHistory,
		loadOlder,
		addImageFiles,
		removeDraftImage,
		handleDroppedFiles,
		flushDraftPersist,
		mountListeners,
		getSnapshot: () => snapshot(store),
		hooks: {
			setScrollHooks(hooks: {
				beforeOlder: () => { height: number; offset: number };
				afterOlder: (snap: { height: number; offset: number }) => void;
				scrollToBottom: (force?: boolean) => void;
				resetScroll: () => void;
			}) {
				onBeforeOlderPrepend = hooks.beforeOlder;
				onAfterOlderPrepend = hooks.afterOlder;
				onScrollToBottom = hooks.scrollToBottom;
				onResetScroll = hooks.resetScroll;
			},
			setPromptFocus(fn: () => void) {
				onFocusPrompt = fn;
			},
			setCompletionHooks(hooks: {
				receive: (msg: HostMessage) => boolean;
				close: () => void;
				open: (kind: 'reference' | 'skill') => void;
			}) {
				onCompletionMessage = hooks.receive;
				onCloseCompletion = hooks.close;
				onOpenCompletion = hooks.open;
			},
			setChatImageReceiver(fn: (msg: Extract<HostMessage, { type: 'chatImage' }>) => void) {
				onChatImageMessage = fn;
			},
			openCompletion(kind: 'reference' | 'skill') {
				setOpenMenu(null);
				onOpenCompletion?.(kind);
			},
			closeCompletion() {
				onCloseCompletion?.();
			},
			focusPrompt() {
				onFocusPrompt?.();
			},
		},
	};
}

export type ChatStore = ReturnType<typeof createChatStore>;

export const ChatContext = createContext<ChatStore>();

export function useChat(): ChatStore {
	return useContext(ChatContext);
}
