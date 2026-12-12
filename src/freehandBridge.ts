import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as http from 'node:http';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface FreehandUpstream {
	readonly host: '127.0.0.1';
	readonly port: number;
	readonly token: string;
	readonly origin: string;
	readonly version?: string;
}

export interface PanelRegistration {
	readonly token: string;
	readonly cwd: string;
	readonly executable: string;
}

export type UpstreamResolver = (executable: string, cwd: string) => Promise<FreehandUpstream>;

const PANEL_PATH = /^\/_w\/([a-f0-9]{64})(\/.*)?$/;
const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const STARTUP_TIMEOUT_MS = 45000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseFreehandWebOutput(output: string): FreehandUpstream {
	const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
	for (let index = lines.length - 1; index >= 0; index--) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(lines[index]);
		} catch {
			continue;
		}
		if (!isRecord(parsed) || typeof parsed.url !== 'string') {
			continue;
		}
		let url: URL;
		try {
			url = new URL(parsed.url);
		} catch {
			throw new Error('Freehand returned an invalid server URL.');
		}
		const port = Number(url.port);
		const token = url.searchParams.get('token') ?? '';
		if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !Number.isInteger(port) || port <= 0 || port > 65535) {
			throw new Error('Freehand server URL must point to 127.0.0.1 with a valid port.');
		}
		if (!token) {
			throw new Error('Freehand server URL did not include an authentication token.');
		}
		return {
			host: '127.0.0.1',
			port,
			token,
			origin: `http://127.0.0.1:${port}`,
			version: typeof parsed.version === 'string' ? parsed.version : undefined,
		};
	}
	throw new Error('Freehand did not report a local Web UI address. Ensure freehand 0.1.3 or newer is installed.');
}

export async function startFreehandWebServer(executable: string, cwd: string): Promise<FreehandUpstream> {
	try {
		const { stdout } = await execFileAsync(executable, ['web', '--background'], {
			cwd,
			timeout: STARTUP_TIMEOUT_MS,
			maxBuffer: 1024 * 1024,
			env: process.env,
		});
		return parseFreehandWebOutput(stdout);
	} catch (error) {
		const stderr = error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string'
			? error.stderr.trim() : '';
		const detail = stderr || (error instanceof Error ? error.message : String(error));
		throw new Error(`Could not start Freehand Web UI (${path.basename(executable)} web --background): ${detail}`);
	}
}

export function rewriteFreehandCsp(csp: string | undefined, nonce: string): string {
	const fallback = `default-src 'self'; script-src 'self' 'nonce-${nonce}'; img-src 'self' data: blob: https://www.google.com https://*.gstatic.com; frame-src 'self' blob: http://localhost:* http://127.0.0.1:*`;
	if (!csp) {
		return fallback;
	}
	const directives = csp.split(';').map(part => part.trim()).filter(Boolean);
	let hasScriptSrc = false;
	const updated: string[] = [];
	for (const directive of directives) {
		if (/^frame-ancestors\b/i.test(directive)) {
			// VS Code desktop frames webviews under vscode-file:// -> vscode-webview://;
			// bridge access is already gated by the unguessable per-panel path token and Host/Origin checks.
			continue;
		}
		if (/^script-src\b/i.test(directive)) {
			hasScriptSrc = true;
			updated.push(`${directive} 'nonce-${nonce}'`);
			continue;
		}
		updated.push(directive);
	}
	if (!hasScriptSrc) {
		updated.push(`script-src 'self' 'nonce-${nonce}'`);
	}
	return updated.join('; ');
}

function stripFrameAncestors(csp: string): string {
	return csp.split(';').map(part => part.trim()).filter(part => part && !/^frame-ancestors\b/i.test(part)).join('; ');
}

function buildBridgeShim(token: string): string {
	return `(() => {
const prefix = ${JSON.stringify(`/_w/${token}`)};
const rewrite = (input) => {
  if (typeof input !== "string") return input;
  if (input.startsWith(prefix + "/") || input === prefix) return input;
  if (input.startsWith("/") && !input.startsWith("//")) return prefix + input;
  return input;
};
const rewriteUrl = (input) => {
  if (typeof input === "string") return rewrite(input);
  if (input instanceof URL && input.origin === location.origin) {
    const next = rewrite(input.pathname);
    if (next !== input.pathname) return new URL(next + input.search + input.hash, location.origin);
  }
  return input;
};
const origFetch = window.fetch.bind(window);
window.fetch = (input, init) => {
  if (input instanceof Request) {
    const u = new URL(input.url, location.href);
    if (u.origin === location.origin) {
      const next = rewrite(u.pathname);
      if (next !== u.pathname) {
        return origFetch(new Request(new URL(next + u.search + u.hash, location.origin), input), init);
      }
    }
    return origFetch(input, init);
  }
  return origFetch(rewriteUrl(input), init);
};
const OrigEventSource = window.EventSource;
if (OrigEventSource) {
  const WrappedEventSource = function(url, init) {
    return new OrigEventSource(rewriteUrl(url), init);
  };
  WrappedEventSource.prototype = OrigEventSource.prototype;
  Object.assign(WrappedEventSource, OrigEventSource);
  window.EventSource = WrappedEventSource;
}
const patchProp = (proto, prop) => {
  const desc = proto && Object.getOwnPropertyDescriptor(proto, prop);
  if (desc && desc.set) {
    Object.defineProperty(proto, prop, {
      configurable: true,
      enumerable: desc.enumerable,
      get: desc.get,
      set(value) { desc.set.call(this, typeof value === "string" ? rewrite(value) : value); },
    });
  }
};
patchProp(HTMLImageElement.prototype, "src");
patchProp(HTMLIFrameElement.prototype, "src");
patchProp(HTMLAnchorElement.prototype, "href");
const origSetAttr = Element.prototype.setAttribute;
Element.prototype.setAttribute = function(name, value) {
  if ((name === "src" || name === "href") && typeof value === "string") {
    value = rewrite(value);
  }
  return origSetAttr.call(this, name, value);
};
const origAddEventListener = window.addEventListener.bind(window);
window.addEventListener = function(type, listener, options) {
  if (type === "storage" && typeof listener === "function") {
    return origAddEventListener(type, function(event) {
      if (event.key === "freehand.cwd" || event.key === "freehand.lastSession") return;
      return listener.call(this, event);
    }, options);
  }
  return origAddEventListener(type, listener, options);
};
const notifyHash = () => {
  try { window.parent.postMessage({ type: "freehandHash", hash: location.hash }, "*"); } catch {}
};
for (const method of ["pushState", "replaceState"]) {
  const orig = history[method].bind(history);
  history[method] = function(state, title, url) {
    const result = orig(state, title, url);
    notifyHash();
    return result;
  };
}
origAddEventListener("hashchange", notifyHash);
origAddEventListener("message", event => {
  if (event.source !== window.parent || event.data?.type !== "addReference" || typeof event.data.text !== "string") return;
  const input = document.querySelector("textarea#input");
  if (!input) return;
  input.value += (input.value ? "\\n" : "") + event.data.text + "\\n";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.focus();
});
})();`;
}

export function rewriteFreehandIndexHtml(html: string, token: string, nonce: string): string {
	const prefix = `/_w/${token}/`;
	const rewritten = html
		.replace(/\b(href|src)="\/(?!\/)/g, `$1="${prefix}`)
		.replace(/\b(href|src)='\/(?!\/)/g, `$1='${prefix}`);
	const script = `<script nonce="${nonce}">${buildBridgeShim(token)}</script>`;
	if (/<head(?:\s[^>]*)?>/i.test(rewritten)) {
		return rewritten.replace(/<head(?:\s[^>]*)?>/i, match => `${match}\n${script}`);
	}
	return `${script}\n${rewritten}`;
}

export function rewriteFreehandBootstrapJs(script: string, cwd: string): string {
	let saved: Record<string, unknown> = {};
	const match = /window\.freehandSavedState\s*=\s*(\{[\s\S]*\})\s*;?/.exec(script);
	if (match) {
		try {
			const parsed: unknown = JSON.parse(match[1]);
			if (isRecord(parsed)) {
				saved = { ...parsed };
			}
		} catch {
			saved = {};
		}
	}
	saved['freehand.cwd'] = cwd;
	saved['freehand.lastSession'] = JSON.stringify('');
	const encoded = JSON.stringify(saved).replaceAll('<', '\\u003c');
	return `window.freehandSavedState=${encoded};`;
}

function readCookie(header: string | undefined, name: string): string | undefined {
	if (!header) {
		return undefined;
	}
	for (const part of header.split(';')) {
		const eq = part.indexOf('=');
		if (eq === -1) {
			continue;
		}
		if (part.slice(0, eq).trim() === name) {
			return part.slice(eq + 1).trim();
		}
	}
	return undefined;
}

function collectStream(stream: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		stream.on('data', (chunk: Buffer | string) => {
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			total += buffer.length;
			if (total > maxBytes) {
				stream.destroy();
				reject(new Error('Upstream response exceeded buffer limit.'));
				return;
			}
			chunks.push(buffer);
		});
		stream.on('end', () => resolve(Buffer.concat(chunks)));
		stream.on('error', reject);
	});
}

export class FreehandBridge {
	private server?: http.Server;
	private listening?: Promise<number>;
	private bridgePort?: number;
	private readonly panels = new Map<string, PanelRegistration>();
	private readonly upstreams = new Map<string, Promise<FreehandUpstream>>();
	private closed = false;

	constructor(
		private readonly resolveUpstream: UpstreamResolver = startFreehandWebServer,
		private readonly onDiagnostic?: (detail: string) => void,
	) {}

	private cookieName(): string {
		return `worktree_fh_${this.bridgePort ?? 0}`;
	}

	private async ensureListening(): Promise<number> {
		if (this.closed) {
			throw new Error('The Freehand Web bridge is closed.');
		}
		if (this.bridgePort !== undefined) {
			return this.bridgePort;
		}
		this.listening ??= new Promise<number>((resolve, reject) => {
			const server = http.createServer((req, res) => {
				void this.handleRequest(req, res);
			});
			server.on('error', reject);
			server.listen(0, '127.0.0.1', () => {
				const address = server.address();
				if (!address || typeof address === 'string') {
					server.close();
					reject(new Error('Failed to bind Freehand Web bridge to 127.0.0.1.'));
					return;
				}
				this.server = server;
				this.bridgePort = address.port;
				resolve(address.port);
			});
		}).catch(error => {
			this.listening = undefined;
			throw error;
		});
		return this.listening;
	}

	private ensureUpstream(executable: string, cwd: string, refresh = false): Promise<FreehandUpstream> {
		if (refresh) {
			this.upstreams.delete(executable);
		}
		let pending = this.upstreams.get(executable);
		if (!pending) {
			pending = this.resolveUpstream(executable, cwd).catch(error => {
				if (this.upstreams.get(executable) === pending) {
					this.upstreams.delete(executable);
				}
				throw error;
			});
			this.upstreams.set(executable, pending);
		}
		return pending;
	}

	async registerPanel(cwd: string, executable: string): Promise<{ port: number; token: string; url: string }> {
		const [port] = await Promise.all([
			this.ensureListening(),
			this.ensureUpstream(executable, cwd),
		]);
		const token = randomBytes(32).toString('hex');
		this.panels.set(token, { token, cwd, executable });
		return { port, token, url: `http://127.0.0.1:${port}/_w/${token}/` };
	}

	unregisterPanel(token: string): void {
		this.panels.delete(token);
	}

	private findPanel(candidate: string | undefined): PanelRegistration | undefined {
		if (!candidate || candidate.length !== 64) {
			return undefined;
		}
		const target = Buffer.from(candidate, 'utf8');
		for (const panel of this.panels.values()) {
			const known = Buffer.from(panel.token, 'utf8');
			if (known.length === target.length && timingSafeEqual(known, target)) {
				return panel;
			}
		}
		return undefined;
	}

	private sendText(res: http.ServerResponse, status: number, text: string): void {
		if (res.headersSent) {
			res.end();
			return;
		}
		const body = Buffer.from(text, 'utf8');
		res.writeHead(status, {
			'Content-Type': 'text/plain; charset=utf-8',
			'Content-Length': String(body.length),
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff',
		});
		res.end(body);
	}

	private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const port = this.bridgePort;
		if (port === undefined) {
			this.sendText(res, 503, 'Freehand bridge is not ready.');
			return;
		}
		const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
		const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
		const host = req.headers.host ?? '';
		if (!allowedHosts.has(host)) {
			this.onDiagnostic?.(`Rejected Freehand bridge request with invalid host: ${host}`);
			this.sendText(res, 403, 'Invalid host.');
			return;
		}
		const origin = req.headers.origin;
		if (origin !== undefined && !allowedOrigins.has(origin)) {
			this.onDiagnostic?.(`Rejected Freehand bridge request with invalid origin: ${origin}`);
			this.sendText(res, 403, 'Invalid origin.');
			return;
		}
		const method = (req.method ?? 'GET').toUpperCase();
		if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
			this.sendText(res, 405, 'Method not allowed.');
			return;
		}
		if (method === 'POST') {
			const contentType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
			if (!origin || !allowedOrigins.has(origin) || contentType !== 'application/json') {
				this.onDiagnostic?.(`Rejected Freehand bridge POST (origin=${origin ?? 'none'}, content-type=${contentType || 'none'})`);
				this.sendText(res, 403, 'Invalid request origin or content type.');
				return;
			}
		}

		let parsedUrl: URL;
		try {
			parsedUrl = new URL(req.url ?? '/', `http://${host}`);
		} catch {
			this.sendText(res, 400, 'Invalid request URL.');
			return;
		}

		const pathMatch = PANEL_PATH.exec(parsedUrl.pathname);
		const candidateToken = pathMatch ? pathMatch[1] : readCookie(req.headers.cookie, this.cookieName());
		const panel = this.findPanel(candidateToken);
		if (!panel) {
			this.onDiagnostic?.(`Rejected unauthorized Freehand bridge request: ${method} ${parsedUrl.pathname}`);
			this.sendText(res, 403, 'Unauthorized Freehand session.');
			return;
		}
		const upstreamPathname = pathMatch ? (pathMatch[2] || '/') : parsedUrl.pathname;
		const upstreamPath = upstreamPathname + parsedUrl.search;

		try {
			await this.forward(req, res, panel, method, upstreamPathname, upstreamPath, false);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			this.onDiagnostic?.(`Freehand bridge upstream error (${method} ${upstreamPathname}): ${detail}`);
			this.sendText(res, 502, detail);
		}
	}

	private async forward(
		req: http.IncomingMessage,
		res: http.ServerResponse,
		panel: PanelRegistration,
		method: string,
		upstreamPathname: string,
		upstreamPath: string,
		retried: boolean,
	): Promise<void> {
		const upstream = await this.ensureUpstream(panel.executable, panel.cwd, retried);
		const headers: http.OutgoingHttpHeaders = {
			host: `${upstream.host}:${upstream.port}`,
			authorization: `Bearer ${upstream.token}`,
		};
		if (req.headers.origin) {
			headers.origin = upstream.origin;
		}
		for (const name of ['accept', 'content-type', 'content-length', 'last-event-id', 'range']) {
			const value = req.headers[name];
			if (value !== undefined) {
				headers[name] = value;
			}
		}

		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const done = (error?: Error) => {
				if (!settled) {
					settled = true;
					if (error) {
						reject(error);
					} else {
						resolve();
					}
				}
			};

			const upstreamReq = http.request({
				hostname: upstream.host,
				port: upstream.port,
				method,
				path: upstreamPath,
				headers,
			}, upstreamRes => {
				const status = upstreamRes.statusCode ?? 502;
				if ((status === 401 || status === 403) && !retried && (method === 'GET' || method === 'HEAD')) {
					upstreamRes.resume();
					this.forward(req, res, panel, method, upstreamPathname, upstreamPath, true).then(() => done(), done);
					return;
				}
				void this.writeUpstreamResponse(upstreamRes, res, panel, method, upstreamPathname).then(() => done(), done);
			});

			const onClientClose = () => {
				if (!res.writableEnded) {
					upstreamReq.destroy();
					done();
				}
			};
			res.once('close', onClientClose);

			upstreamReq.on('error', error => {
				res.off('close', onClientClose);
				if (!retried && !res.headersSent && (method === 'GET' || method === 'HEAD')) {
					this.forward(req, res, panel, method, upstreamPathname, upstreamPath, true).then(() => done(), done);
					return;
				}
				done(error);
			});

			if (method === 'POST') {
				req.pipe(upstreamReq);
			} else {
				upstreamReq.end();
			}
		});
	}

	private async writeUpstreamResponse(
		upstreamRes: http.IncomingMessage,
		res: http.ServerResponse,
		panel: PanelRegistration,
		method: string,
		upstreamPathname: string,
	): Promise<void> {
		const status = upstreamRes.statusCode ?? 502;
		const contentType = String(upstreamRes.headers['content-type'] ?? '');
		const outHeaders: http.OutgoingHttpHeaders = {};
		for (const [key, value] of Object.entries(upstreamRes.headers)) {
			if (value === undefined) {
				continue;
			}
			const lower = key.toLowerCase();
			if (lower === 'set-cookie' || lower === 'connection' || lower === 'keep-alive' || lower === 'transfer-encoding') {
				continue;
			}
			outHeaders[key] = value;
		}

		if (method === 'GET' && status === 200 && upstreamPathname === '/' && contentType.includes('text/html')) {
			const html = (await collectStream(upstreamRes, MAX_BUFFER_BYTES)).toString('utf8');
			const nonce = randomBytes(16).toString('base64');
			const body = Buffer.from(rewriteFreehandIndexHtml(html, panel.token, nonce), 'utf8');
			outHeaders['content-security-policy'] = rewriteFreehandCsp(
				typeof upstreamRes.headers['content-security-policy'] === 'string'
					? upstreamRes.headers['content-security-policy'] : undefined,
				nonce,
			);
			outHeaders['set-cookie'] = `${this.cookieName()}=${panel.token}; HttpOnly; SameSite=None; Secure; Partitioned; Path=/`;
			outHeaders['content-length'] = String(body.length);
			if (typeof outHeaders['content-security-policy'] === 'string' && /frame-ancestors/i.test(outHeaders['content-security-policy'])) {
			const stripped = stripFrameAncestors(outHeaders['content-security-policy']);
			if (stripped) {
				outHeaders['content-security-policy'] = stripped;
			} else {
				delete outHeaders['content-security-policy'];
			}
		}
		res.writeHead(status, outHeaders);
			res.end(body);
			return;
		}

		if (method === 'GET' && status === 200 && upstreamPathname === '/api/workbench/bootstrap.js') {
			const script = (await collectStream(upstreamRes, MAX_BUFFER_BYTES)).toString('utf8');
			const body = Buffer.from(rewriteFreehandBootstrapJs(script, panel.cwd), 'utf8');
			outHeaders['content-length'] = String(body.length);
			if (typeof outHeaders['content-security-policy'] === 'string' && /frame-ancestors/i.test(outHeaders['content-security-policy'])) {
			const stripped = stripFrameAncestors(outHeaders['content-security-policy']);
			if (stripped) {
				outHeaders['content-security-policy'] = stripped;
			} else {
				delete outHeaders['content-security-policy'];
			}
		}
		res.writeHead(status, outHeaders);
			res.end(body);
			return;
		}

		if (typeof outHeaders['content-security-policy'] === 'string' && /frame-ancestors/i.test(outHeaders['content-security-policy'])) {
			const stripped = stripFrameAncestors(outHeaders['content-security-policy']);
			if (stripped) {
				outHeaders['content-security-policy'] = stripped;
			} else {
				delete outHeaders['content-security-policy'];
			}
		}
		res.writeHead(status, outHeaders);
		if (contentType.includes('text/event-stream')) {
			res.flushHeaders();
		}
		await new Promise<void>((resolve, reject) => {
			upstreamRes.on('error', reject);
			res.on('close', resolve);
			res.on('finish', resolve);
			upstreamRes.pipe(res);
		});
	}

	dispose(): void {
		this.closed = true;
		this.panels.clear();
		this.upstreams.clear();
		this.server?.close();
		this.server = undefined;
		this.bridgePort = undefined;
	}
}
