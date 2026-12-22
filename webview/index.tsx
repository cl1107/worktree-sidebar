import { render } from '@solidjs/web';
import { AgentManager } from './components/AgentManager';
import { App } from './App';
import { SessionHome } from './components/SessionHome';
import { createChatStore } from './store/chatStore';
import type { BootConfig, ChatAgentId } from './types';
import './styles/webview.css';

function parseAgentId(value: string | undefined, agentName: string): ChatAgentId {
	if (value === 'codex' || value === 'agy' || value === 'copilot') {
		return value;
	}
	if (agentName === 'Antigravity') return 'agy';
	if (agentName === 'Copilot') return 'copilot';
	return 'codex';
}

function readBootConfig(root: HTMLElement): BootConfig {
	const agent = root.dataset.agent || 'Agent';
	return {
		mode: root.dataset.mode === 'home' ? 'home' : 'chat',
		sidebarId: root.dataset.sidebarId,
		key: root.dataset.key ?? '',
		agent,
		agentId: parseAgentId(root.dataset.agentId, agent),
		branch: root.dataset.branch || '',
		cwd: root.dataset.cwd || '',
		files: root.dataset.files === 'enabled',
		model: root.dataset.model !== 'disabled',
	};
}

const root = document.getElementById('app');
if (root) {
	const boot = readBootConfig(root);
	if (root.dataset.mode === 'manager') {
		render(() => <AgentManager />, root);
	} else if (boot.mode === 'home') {
		render(() => <SessionHome cwd={boot.cwd} sidebarId={boot.sidebarId} />, root);
	} else {
		render(() => {
			const store = createChatStore(boot);
			store.mountListeners();
			return <App store={store} />;
		}, root);
	}
}
