import type { JSX } from '@solidjs/web';
import { HistoryIcon, MoreIcon, PlusIcon } from '../icons';
import { useChat } from '../store/chatStore';

export function Header(): JSX.Element {
	const chat = useChat();

	return (
		<header>
			<div class="worktree" title={chat.boot.cwd}>
				<span class="agent-name">{chat.boot.agent}</span>
				<span class="worktree-sep" aria-hidden="true">·</span>
				<strong id="chat-title" data-branch={chat.boot.branch}>{chat.chatTitle()}</strong>
			</div>
			<div class="header-actions">
				<button
					id="new-chat"
					class="ghost"
					type="button"
					title="Start a new chat"
					onClick={() => chat.postMessage({ type: 'newChat' })}
				>
					<PlusIcon />
					<span>New chat</span>
				</button>
				<button
					id="history"
					hidden={chat.boot.agent === 'Copilot'}
					class="ghost"
					type="button"
					title="Browse session history"
					disabled={chat.isWaiting() || chat.isActionInProgress()}
					onClick={() => chat.openHistory()}
				>
					<HistoryIcon />
					<span>History</span>
				</button>
				<button
					id="chat-actions"
					hidden={chat.boot.agent === 'Copilot'}
					class="ghost icon-btn"
					type="button"
					aria-label="Chat actions"
					title="Chat actions"
					disabled={chat.isWaiting() || chat.isActionInProgress()}
					onClick={() => chat.postMessage({ type: 'chatActions' })}
				>
					<MoreIcon />
				</button>
			</div>
		</header>
	);
}
