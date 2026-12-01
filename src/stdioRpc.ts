import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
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

type Launch = {
	executable: string;
	args: string[];
	cwd: string;
	label: string;
	jsonrpc?: '2.0';
	env?: NodeJS.ProcessEnv;
};

export class StdioRpc {
	private readonly child: ChildProcessWithoutNullStreams;
	private readonly pending = new Map<number, {
		resolve(value: unknown): void;
		reject(error: Error): void;
		timer?: NodeJS.Timeout;
	}>();
	private nextId = 0;
	private stopped = false;

	constructor(
		private readonly launch: Launch,
		private readonly onEvent: (event: ServerEvent) => void,
		private readonly onClose: (error: Error) => void,
		log: (line: string) => void,
	) {
		const { executable, args, cwd, env, label } = launch;
		this.child = spawn(executable, args, {
			cwd, env,
			windowsHide: true,
			detached: process.platform !== 'win32',
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity, terminal: false });
		lines.on('line', line => this.receive(line));
		this.child.stderr.setEncoding('utf8').on('data', chunk => log(String(chunk).trimEnd()));
		this.child.stdin.on('error', error => this.close(new Error(`${label} input failed: ${message(error)}`)));
		this.child.on('error', error => this.close(new Error(`Could not start ${label}: ${message(error)}`)));
		this.child.on('close', (code, signal) => this.close(new Error(`${label} exited (${signal ?? code}). See the Worktrees log for details.`)));
	}

	request(method: string, params: object, timeout: number | null = 30000): Promise<unknown> {
		return new Promise((resolve, reject) => {
			const id = ++this.nextId;
			const timer = timeout === null ? undefined : setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`${this.launch.label} did not respond to ${method} within ${timeout / 1000}s.`));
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

	notify(method: string, params?: object): void {
		this.write({ method, params });
	}

	reply(id: RpcId, result: object): void {
		this.write({ id, result });
	}

	reject(id: RpcId, error: string): void {
		this.write({ id, error: { code: -32601, message: error } });
	}

	private write(payload: object): void {
		if (this.stopped || !this.child.stdin.writable) {
			throw new Error(`${this.launch.label} disconnected.`);
		}
		this.child.stdin.write(JSON.stringify({ jsonrpc: this.launch.jsonrpc, ...payload }) + '\n');
	}

	private receive(line: string): void {
		if (!line.trim() || this.stopped) {
			return;
		}
		let frame: ReturnType<typeof record>;
		try {
			frame = record(JSON.parse(line));
		} catch {
			this.close(new Error(`${this.launch.label} sent an invalid JSON message.`));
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
				this.close(new Error(`Could not handle ${this.launch.label} event ${method}: ${message(error)}`));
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
			pending.reject(new RpcError(error.code, typeof error.message === 'string' ? error.message : `${this.launch.label} request failed.`));
		} else {
			pending.resolve(frame.result);
		}
	}

	close(error = new Error(`${this.launch.label} closed.`)): void {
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
