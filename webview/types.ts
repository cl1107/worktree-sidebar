export type ChatAgentId = 'codex' | 'agy' | 'copilot';
export type SessionAgentId = ChatAgentId | 'freehand' | 'terminal';

export type AgentOption = {
	id: ChatAgentId;
	label: string;
};

export type HomeWorktreeOption = {
	cwd: string;
	label: string;
	description?: string;
	selected?: boolean;
};

export type HomeRecentItem = {
	id: string;
	cwd: string;
	worktreeLabel: string;
	agent: SessionAgentId;
	nativeId?: string;
	title: string;
	timeLabel?: string;
	state: 'active' | 'history';
	archived?: boolean;
	location?: 'editor' | 'sidebar';
	working: boolean;
	waitingApproval: boolean;
	unread: boolean;
};

export type ChatIdentity = {
	cwd: string;
	nativeId?: string;
	key: string;
};

export type DraftImage = {
	id: string;
	name: string;
	mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
	data: string;
};

export type Row = {
	id: string;
	label: string;
	text: string;
	detail?: string;
	folded?: boolean;
	status?: string;
	turnId?: string;
	hasDiff?: boolean;
	images?: string[];
	imagePaths?: string[];
	phase?: string;
	activityKind?: string;
};

export type Delta = {
	id: string;
	text?: string;
	detail?: string;
};

export type TurnActivity = {
	id: string;
	status: string;
	startedAt?: number;
	durationMs?: number;
};

export type PickerOption = {
	value: string;
	label: string;
	description?: string;
	default?: boolean;
};

export type ModelPickerState = {
	loading: boolean;
	busy: boolean;
	model?: { value: string; label: string };
	effort?: { value: string; label: string };
	models: PickerOption[];
	efforts: PickerOption[];
	effortLabel?: string;
	unavailableReason?: string;
};

export type PermissionPickerState = {
	selected: string;
	options: { value: string; label: string; description?: string; requiresConfirmation?: boolean }[];
	busy?: boolean;
	unavailableReason?: string;
};

export type ContextUsage = {
	used: number;
	limit: number;
};

export type ChatState = {
	status: string;
	waitingApproval?: boolean;
	preparing?: boolean;
	busy: boolean;
	canStop?: boolean;
	chatName?: string;
	usage?: ContextUsage;
	canQueue?: boolean;
	canSteer?: boolean;
	model?: { model?: string; effort?: string };
	modelPicker?: ModelPickerState;
	permission?: string;
	permissionPicker?: PermissionPickerState;
	canImages?: boolean;
	canFork?: boolean;
	hasOlder?: boolean;
	error?: string;
	agentId?: ChatAgentId;
	agentLabel?: string;
	availableAgents?: AgentOption[];
	hasConversation?: boolean;
	canDropFiles?: boolean;
};

export type QueuedItem = {
	id: string;
	text: string;
	failed?: boolean;
};

export type ApprovalDecision = {
	id: string;
	label: string;
};

export type ApprovalFormOption = {
	value: string;
	label: string;
	description?: string;
	recommended?: boolean;
};

export type ApprovalFormField = {
	id: string;
	kind: 'text' | 'number' | 'integer' | 'boolean' | 'single-select' | 'multi-select';
	title?: string;
	description?: string;
	required?: boolean;
	allowEmpty?: boolean;
	secret?: boolean;
	allowCustom?: boolean;
	options?: ApprovalFormOption[];
	min?: number;
	max?: number;
	defaultValue?: string | number | boolean | string[];
};

export type ApprovalForm = {
	source?: string;
	message?: string;
	url?: string;
	fields: ApprovalFormField[];
	submitLabel?: string;
	dismissLabel?: string;
};

export type ApprovalFormFieldAnswer = {
	value?: string | number | boolean | string[];
	custom?: string;
	skipped?: boolean;
};

export type ApprovalFormSubmission = {
	action: 'accept' | 'decline' | 'cancel' | 'openUrl';
	answers?: Record<string, ApprovalFormFieldAnswer>;
	customReply?: string;
};

export type ApprovalRequest = {
	key: string;
	kind?: 'question';
	title: string;
	detail?: string;
	decisions: ApprovalDecision[];
	form?: ApprovalForm;
};

export type CompletionKind = 'file' | 'symbol' | 'directory' | 'skill' | 'command';

export type CompletionItem = {
	kind: CompletionKind;
	id: string;
	label: string;
	detail?: string;
};

export type HostMessage =
	| { type: 'sidebarContext'; worktrees: HomeWorktreeOption[] }
	| { type: 'showHistory'; cwd?: string; worktrees: HomeWorktreeOption[] }
	| { type: 'focusHome' }
	| { type: 'addReference'; text: string }
	| {
		type: 'update';
		reset?: boolean;
		chat?: ChatIdentity;
		draft?: string;
		draftImages?: DraftImage[];
		approvals?: ApprovalRequest[];
		attachments?: string[];
		sent?: string;
		queue?: QueuedItem[];
		rows?: Row[];
		turns?: TurnActivity[];
		activeTurn?: string;
		deltas?: Delta[];
		older?: Row[];
		state?: ChatState;
	}
	| {
		type: 'completionResults';
		request: string;
		items?: CompletionItem[];
		error?: string;
	}
	| {
		type: 'completionSelected';
		request: string;
		inserted?: string;
	}
	| {
		type: 'chatImage';
		request: string;
		src?: string;
	}
	| {
		type: 'permissionsDone';
	}
	| {
		type: 'historyDone';
	}
	| {
		type: 'agentSwitchDone';
	}
	| {
		type: 'autoSend';
		text: string;
		images?: DraftImage[];
	}
	| {
		type: 'sendRejected';
		submission: string;
	}
	| {
		type: 'approvalReset';
		key?: string;
		error?: string;
	}
	| { type: 'homeSessionOpened'; id: string; current?: boolean; error?: string }
	| { type: 'homeSessionMutated'; id: string; action: 'archive' | 'unarchive' | 'delete'; done: boolean; error?: string }
	| {
		type: 'homeSessionResults';
		request: number;
		items: HomeRecentItem[];
		errors: Partial<Record<ChatAgentId, string>>;
		hasMore: boolean;
		loading: boolean;
		error?: string;
	}
	| {
		type: 'homeState';
		taskResult?: 'started' | 'rejected';
		worktrees: HomeWorktreeOption[];
		selectedCwd: string;
		selectedAgent: ChatAgentId;
		agents: AgentOption[];
		modelPicker?: ModelPickerState;
		permissionPicker?: PermissionPickerState;
		recent: HomeRecentItem[];
		recentCwd?: string;
		recentExpanded?: boolean;
		recentLoading?: boolean;
		recentErrors?: Partial<Record<ChatAgentId, string>>;
		error?: string;
	};

export type WebviewMessage =
	| { type: 'ready' }
	| { type: 'manageAgents' }
	| { type: 'draft'; text: string }
	| { type: 'draftImages'; images: DraftImage[] }
	| { type: 'send'; text: string; submission: string; steer: boolean; images: DraftImage[] }
	| { type: 'stop' }
	| { type: 'newChat'; cwd?: string; agent?: ChatAgentId }
	| { type: 'closeChat' }
	| { type: 'history' }
	| { type: 'older' }
	| { type: 'chatActions' }
	| { type: 'permissions' }
	| { type: 'selectPermission'; permission: string; confirmed?: boolean }
	| { type: 'loadModels' }
	| { type: 'selectAgent'; agent: ChatAgentId }
	| { type: 'selectModel'; model: string }
	| { type: 'selectEffort'; effort: string }
	| { type: 'selectWorktree'; cwd: string }
	| { type: 'toggleRecent'; expanded: boolean }
	| { type: 'refreshRecent' }
	| { type: 'startTask'; cwd: string; agent: ChatAgentId; text: string; images?: DraftImage[]; model?: string; effort?: string; permission?: string }
	| { type: 'openRecent'; id: string; state: 'active' | 'history'; agent: SessionAgentId; cwd: string; nativeId?: string; archived?: boolean }
	| { type: 'queryHomeSessions'; request: number; cwd?: string; query: string; archived?: boolean; force?: boolean; loadMore?: boolean }
	| { type: 'openHomeSession'; request: number; id: string }
	| { type: 'archiveHomeSession'; request?: number; id: string }
	| { type: 'unarchiveHomeSession'; request?: number; id: string }
	| { type: 'deleteHomeSession'; request?: number; id: string }
	| { type: 'closeHomeSessions' }
	| { type: 'openTui'; cwd: string }
	| { type: 'openFreehand'; cwd: string }
	| { type: 'retryHomeHistory'; cwd: string; agent: ChatAgentId }
	| { type: 'approve'; key: string; decision: string; submission?: ApprovalFormSubmission }
	| { type: 'queue'; action: 'editStart' | 'editCancel' | 'edit' | 'up' | 'down' | 'remove' | 'retry'; id: string; text?: string }
	| { type: 'removeFile'; relative: string }
	| { type: 'dropFiles'; uris: string[] }
	| { type: 'copyResponse'; text: string }
	| { type: 'openLink'; href: string }
	| { type: 'openDiff'; id: string }
	| { type: 'rowFork'; id: string }
	| { type: 'rowRewind'; id: string }
	| { type: 'completionSearch'; request: string; kind: 'reference' | 'skill'; query: string }
	| { type: 'completionSelect'; request: string; kind: CompletionKind; id: string }
	| { type: 'readChatImage'; request: string; source: string };

export type HomeDraft = { text: string; images?: DraftImage[]; cwd?: string };

export type PersistedWebviewState = {
	homeDraft?: HomeDraft;
	otherHomeDrafts?: Record<string, HomeDraft>;
	agent?: ChatAgentId;
	draft?: string;
	chat?: ChatIdentity;
	pending?: {
		id: string;
		revised: boolean;
		images?: string[];
	};
};

export type VsCodeApi = {
	postMessage(message: WebviewMessage & { sidebarId?: string }): void;
	getState(): PersistedWebviewState | undefined;
	setState(state: PersistedWebviewState): void;
};

export type BootConfig = {
	sidebarId?: string;
	mode: 'chat' | 'home';
	key: string;
	agent: string;
	agentId: ChatAgentId;
	branch: string;
	cwd: string;
	files: boolean;
	model: boolean;
};

export type StatusTone = '' | 'error' | 'running' | 'done' | 'neutral';
export type EffortTier = '' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'max';

export type EntryRecord = {
	id: string;
	label: string;
	text: string;
	detail: string;
	folded: boolean;
	status: string;
	turnId: string;
	hasDiff: boolean;
	images: string[];
	imagePaths: string[];
	imageNames?: string[];
	phase: string;
	activityKind: string;
	optimistic?: boolean;
};

export type TurnRecord = {
	id: string;
	entryIds: string[];
	activity?: TurnActivity;
	optimistic?: boolean;
};
