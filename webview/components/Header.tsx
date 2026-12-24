import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { CloseIcon, HistoryIcon, MoreIcon, PlusIcon } from '../icons';
import { useChat } from '../store/chatStore';

export function Header(): JSX.Element {
	const chat = useChat();

	return (
		<header class="chat-header">
			<div class="worktree" title={chat.boot.cwd}>
				<span class="agent-name">{chat.activeAgentLabel()}</span>
				<span class="worktree-sep" aria-hidden="true">·</span>
				<strong id="chat-title" data-branch={chat.boot.branch}>{chat.chatTitle()}</strong>
			</div>
			<div class="header-actions">
				<button
					id="new-chat"
					class="ghost"
					type="button"
					title={chat.boot.sidebarId ? 'Start a new chat and keep this one in the background' : 'Start a new chat'}
					onClick={() => chat.postMessage({ type: 'newChat' })}
				>
					<PlusIcon />
					<span>New chat</span>
				</button>
				<button
					id="history"
					class="ghost"
					type="button"
					title="Browse session history"
					disabled={chat.isActionInProgress()}
					onClick={() => chat.openHistory()}
				>
					<HistoryIcon />
					<span>History</span>
				</button>
				<button
					id="chat-actions"
					class="ghost icon-btn"
					type="button"
					aria-label="Chat actions"
					title="Chat actions"
					disabled={chat.isWaiting() || chat.isActionInProgress()}
					onClick={() => chat.postMessage({ type: 'chatActions' })}
				>
					<MoreIcon />
				</button>
				<Show when={chat.boot.sidebarId}>
					<button
						class="ghost icon-btn"
						type="button"
						aria-label="Close session"
						title="Close session and return to home"
						onClick={() => chat.postMessage({ type: 'closeChat' })}
					>
						<CloseIcon />
					</button>
				</Show>
			</div>
		</header>
	);
}
