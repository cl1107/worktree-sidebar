import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function record(value: unknown): Record<string, unknown> | undefined {
	return isRecord(value) ? value : undefined;
}

export function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export type RpcId = string | number;
export type ServerEvent = { method: string; params: Record<string, unknown>; id?: RpcId };

export class RpcError extends Error {
	constructor(readonly code: unknown, text: string) {
		super(text);
	}
}

export class CodexRpc {
	private readonly child: ChildProcessWithoutNullStreams;
	private readonly pending = new Map<number, {
		resolve(value: unknown): void;
		reject(error: Error): void;
		timer: NodeJS.Timeout;
	}>();
	private nextId = 0;
	private stopped = false;
	readonly ready: Promise<void>;

	constructor(
		executable: string,
		version: string,
		private readonly onEvent: (event: ServerEvent) => void,
		private readonly onClose: (error: Error) => void,
		log: (line: string) => void,
	) {
		const home = process.env.CODEX_HOME;
		this.child = spawn(executable, ['app-server'], {
			cwd: home && isAbsolute(home) && existsSync(home) ? home : homedir(),
			windowsHide: true,
			detached: process.platform !== 'win32',
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity, terminal: false });
		lines.on('line', line => this.receive(line));
		this.child.stderr.setEncoding('utf8').on('data', chunk => log(String(chunk).trimEnd()));
		this.child.stdin.on('error', error => this.close(new Error(`Codex app-server input failed: ${message(error)}`)));
		this.child.on('error', error => this.close(new Error(`Could not start Codex app-server: ${message(error)}`)));
		this.child.on('close', (code, signal) => this.close(new Error(`Codex app-server exited (${signal ?? code}). See the Worktrees log for details.`)));
		this.ready = this.request('initialize', {
			clientInfo: { name: 'worktree_sidebar', title: 'Worktrees', version },
		}).then(() => this.write({ method: 'initialized' })).catch(error => {
			const failure = new Error(`Codex app-server initialization failed: ${message(error)}`);
			this.close(failure);
			throw failure;
		});
	}

	request(method: string, params: object, timeout = 30000): Promise<unknown> {
		return new Promise((resolve, reject) => {
			const id = ++this.nextId;
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`Codex did not respond to ${method} within ${timeout / 1000}s.`));
			}, timeout);
			this.pending.set(id, { resolve, reject, timer });
			try {
				this.write({ id, method, params });
			} catch (error) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(error);
			}
		});
	}

	reply(id: RpcId, result: object): void {
		this.write({ id, result });
	}

	reject(id: RpcId, error: string): void {
		this.write({ id, error: { code: -32601, message: error } });
	}

	private write(payload: object): void {
		if (this.stopped || !this.child.stdin.writable) {
			throw new Error('Codex app-server disconnected.');
		}
		this.child.stdin.write(JSON.stringify(payload) + '\n');
	}

	private receive(line: string): void {
		if (!line.trim() || this.stopped) {
			return;
		}
		let frame: ReturnType<typeof record>;
		try {
			frame = record(JSON.parse(line));
		} catch {
			this.close(new Error('Codex app-server sent an invalid JSON message.'));
			return;
		}
		if (!frame) {
			return;
		}
		const { id, method } = frame;
		if (typeof method === 'string') {
			try {
				this.onEvent({
					method,
					params: record(frame.params) ?? {},
					id: typeof id === 'number' || typeof id === 'string' ? id : undefined,
				});
			} catch (error) {
				this.close(new Error(`Could not handle Codex event ${method}: ${message(error)}`));
			}
			return;
		}
		const pending = typeof id === 'number' ? this.pending.get(id) : undefined;
		if (!pending || typeof id !== 'number') {
			return;
		}
		this.pending.delete(id);
		clearTimeout(pending.timer);
		const error = record(frame.error);
		if (error) {
			pending.reject(new RpcError(error.code, typeof error.message === 'string' ? error.message : 'Codex request failed.'));
		} else {
			pending.resolve(frame.result);
		}
	}

	close(error = new Error('Codex app-server closed.')): void {
		if (this.stopped) {
			return;
		}
		this.stopped = true;
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.pending.clear();
		this.child.stdin.end();
		if (process.platform !== 'win32' && this.child.pid) {
			try {
				process.kill(-this.child.pid, 'SIGTERM');
			} catch (error) {
				if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
					this.child.kill();
				}
			}
		} else {
			this.child.kill();
		}
		this.onClose(error);
	}
}
