import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { AgentInfo, SessionState } from '@microsoft/agent-host-protocol' with { 'resolution-mode': 'import' };
import type { AhpTransport } from '@microsoft/agent-host-protocol/client' with { 'resolution-mode': 'import' };
import type { ChatModel } from './chatDrafts';
import type { ModelPickerState } from './codexModel';
import { CopilotOptions } from './copilotOptions';

type Catalog = { agents: AgentInfo[]; config?: SessionState['config'] };

export async function readCopilotHomeCatalog(transport: AhpTransport, cwd: string, signal: AbortSignal): Promise<Catalog> {
	const { AhpClient } = await import('@microsoft/agent-host-protocol/client');
	const { PROTOCOL_VERSION } = await import('@microsoft/agent-host-protocol');
	const client = new AhpClient(transport);
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
	const close = () => { void client.shutdown(); };
	deadline.addEventListener('abort', close, { once: true });
	try {
		deadline.throwIfAborted();
		client.connect();
		const root = 'ahp-root://';
		const initialized = await client.initialize({
			clientId: randomUUID(), protocolVersions: [PROTOCOL_VERSION], initialSubscriptions: [root],
		});
		const agents = initialized.snapshots.flatMap(({ state }) => 'agents' in state ? state.agents : []);
		deadline.throwIfAborted();
		// Read the configuration schema only; neither discoverer nor idle settings create a session.
		const config = await client.request('resolveSessionConfig', {
			channel: root, provider: 'copilotcli', workingDirectory: pathToFileURL(cwd).href, config: { isolation: 'folder' },
		}).catch(() => undefined);
		signal.throwIfAborted();
		return { agents, config };
	} finally {
		deadline.removeEventListener('abort', close);
		await client.shutdown();
	}
}

export class CopilotHomeCatalog {
	private readonly cache = new Map<string, { expiry: number; signal: AbortSignal; result: Promise<Catalog>; complete: boolean }>();

	constructor(private readonly connect: () => Promise<AhpTransport>) {}

	get(cwd: string, signal: AbortSignal): Promise<Catalog> {
		signal.throwIfAborted();
		const hit = this.cache.get(cwd);
		if (hit && hit.expiry > Date.now() && (hit.complete || !hit.signal.aborted)) return hit.result;
		const result = this.connect().then(transport => readCopilotHomeCatalog(transport, cwd, signal));
		if (this.cache.size >= 24) this.cache.delete(this.cache.keys().next().value!);
		const entry = { expiry: Date.now() + 30_000, signal, result, complete: false };
		this.cache.set(cwd, entry);
		void result.then(() => { entry.complete = true; }, () => {
			if (this.cache.get(cwd)?.result === result) this.cache.delete(cwd);
		});
		return result;
	}

	async picker(cwd: string, signal: AbortSignal, selection?: ChatModel): Promise<ModelPickerState> {
		const { agents } = await this.get(cwd, signal);
		const options = new CopilotOptions();
		options.catalog(agents);
		if (selection) options.restore(selection.model, selection.effort);
		return options.picker(false);
	}
}
