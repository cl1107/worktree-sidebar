import { Show } from 'solid-js';
import { SessionBrowser } from './components/SessionBrowser';
import type { JSX } from '@solidjs/web';
import { Approvals } from './components/Approvals';
import { Composer } from './components/Composer';
import { Header } from './components/Header';
import { ImagePreviewDialog } from './components/ImagePreviewDialog';
import { Transcript } from './components/Transcript';
import { ChatContext, type ChatStore } from './store/chatStore';

function ChatShell(): JSX.Element {
	return (
		<>
			<Header />
			<Transcript />
			<Approvals />
			<Composer />
			<ImagePreviewDialog />
		</>
	);
}

export function App(props: { store: ChatStore }): JSX.Element {
	const chat = props.store;
	let request = 0;
	function back() {
		chat.postMessage({ type: 'closeHomeSessions' });
		chat.setHistory(null);
		requestAnimationFrame(() => document.getElementById('history')?.focus());
	}
	return (
		<ChatContext value={props.store}>
			<div class="chat-shell" hidden={!!chat.history()}><ChatShell /></div>
			<Show when={chat.history()} keyed>
				{scope => <SessionBrowser initialCwd={scope.cwd} worktrees={chat.worktrees()}
					nextRequest={() => ++request} post={chat.postMessage} close={back} />}
			</Show>
		</ChatContext>
	);
}
