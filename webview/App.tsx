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
	return (
		<ChatContext value={props.store}>
			<ChatShell />
		</ChatContext>
	);
}
