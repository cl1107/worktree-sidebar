import { render } from '@solidjs/web';
import { App } from './App';
import { createChatStore } from './store/chatStore';
import type { BootConfig } from './types';
import './styles/webview.css';

function readBootConfig(root: HTMLElement): BootConfig {
	return {
		key: root.dataset.key ?? '',
		agent: root.dataset.agent || 'Agent',
		branch: root.dataset.branch || '',
		cwd: root.dataset.cwd || '',
		files: root.dataset.files === 'enabled',
		model: root.dataset.model !== 'disabled',
	};
}

const root = document.getElementById('app');
if (root) {
	const boot = readBootConfig(root);
	render(() => {
		const store = createChatStore(boot);
		store.mountListeners();
		return <App store={store} />;
	}, root);
}
