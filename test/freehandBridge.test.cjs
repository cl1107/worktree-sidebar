const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const {
	FreehandBridge,
	parseFreehandWebOutput,
	rewriteFreehandBootstrapJs,
	rewriteFreehandCsp,
	rewriteFreehandIndexHtml,
} = require('../out/freehandBridge');

function request(port, reqPath, options = {}) {
	return new Promise((resolve, reject) => {
		const req = http.request({
			hostname: '127.0.0.1',
			port,
			path: reqPath,
			method: options.method ?? 'GET',
			headers: options.headers,
		}, res => {
			const chunks = [];
			res.on('data', chunk => chunks.push(chunk));
			res.on('end', () => resolve({
				status: res.statusCode,
				headers: res.headers,
				body: Buffer.concat(chunks).toString('utf8'),
			}));
		});
		req.on('error', reject);
		if (options.body) {
			req.write(options.body);
		}
		req.end();
	});
}

test('parseFreehandWebOutput validates loopback URL and token', () => {
	const parsed = parseFreehandWebOutput('noise\n{"url": "http://127.0.0.1:43210/?token=secret123", "version": "0.1.3", "reused": true}\n');
	assert.deepEqual(parsed, {
		host: '127.0.0.1',
		port: 43210,
		token: 'secret123',
		origin: 'http://127.0.0.1:43210',
		version: '0.1.3',
	});

	assert.throws(() => parseFreehandWebOutput('{"url": "http://example.com:43210/?token=secret"}'), /127\.0\.0\.1/);
	assert.throws(() => parseFreehandWebOutput('{"url": "http://127.0.0.1:43210/"}'), /token/);
	assert.throws(() => parseFreehandWebOutput('not json'), /did not report/);
});

test('HTML, CSP and bootstrap rewriters preserve security and worktree isolation', () => {
	const html = '<!doctype html><html><head><link rel="stylesheet" href="/app.css"></head><body><script src="/app.js"></script><img src="logo.svg"><a href="//example.com">ext</a></body></html>';
	const rewritten = rewriteFreehandIndexHtml(html, 'a'.repeat(64), 'nonce123');
	assert(rewritten.includes(`href="/_w/${'a'.repeat(64)}/app.css"`));
	assert(rewritten.includes(`src="/_w/${'a'.repeat(64)}/app.js"`));
	assert(rewritten.includes('src="logo.svg"'));
	assert(rewritten.includes('href="//example.com"'));
	assert(rewritten.includes('<script nonce="nonce123">'));

	const csp = rewriteFreehandCsp("default-src 'self'; img-src 'self' data:; frame-ancestors 'none'", 'nonce123');
	assert(csp.includes("script-src 'self' 'nonce-nonce123'"));
	assert(!csp.includes('frame-ancestors'));

	const bootstrap = rewriteFreehandBootstrapJs('window.freehandSavedState={"freehand.cwd":"/old","freehand.lastSession":"\\"old-id\\"","folded":"[]"};', '/worktrees/feat-a');
	const json = bootstrap.replace(/^window\.freehandSavedState=/, '').replace(/;$/, '');
	const state = JSON.parse(json);
	assert.equal(state['freehand.cwd'], '/worktrees/feat-a');
	assert.equal(state['freehand.lastSession'], '""');
	assert.equal(state.folded, '[]');
});

test('FreehandBridge enforces host/origin/token, isolates worktree cwds, streams SSE, and refreshes stale upstream', async t => {
	let currentToken = 'upstream-secret-1';
	let sseAborted = false;
	const upstream = http.createServer((req, res) => {
		if (req.headers.authorization !== `Bearer ${currentToken}`) {
			res.writeHead(403, { 'Content-Type': 'text/plain' });
			res.end('forbidden');
			return;
		}
		if (req.url === '/') {
			res.writeHead(200, {
				'Content-Type': 'text/html; charset=utf-8',
				'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
				'Set-Cookie': 'freehand_token=leak; HttpOnly',
			});
			res.end('<!doctype html><html><head><link rel="stylesheet" href="/app.css"></head><body><script src="/api/workbench/bootstrap.js"></script></body></html>');
			return;
		}
		if (req.url === '/api/workbench/bootstrap.js') {
			res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
			res.end('window.freehandSavedState={"freehand.cwd":"/wrong","freehand.lastSession":"\\"abc\\""};');
			return;
		}
		if (req.url === '/api/echo' && req.method === 'POST') {
			const chunks = [];
			req.on('data', chunk => chunks.push(chunk));
			req.on('end', () => {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({
					origin: req.headers.origin,
					body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
				}));
			});
			return;
		}
		if (req.url === '/api/sessions/s1/export') {
			res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
			res.end('# exported');
			return;
		}
		if (req.url === '/api/sessions/s1/events') {
			res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
			res.write('data: {"type":"hello"}\n\n');
			req.on('close', () => { sseAborted = true; });
			return;
		}
		res.writeHead(404);
		res.end('not found');
	});
	await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
	const upstreamPort = upstream.address().port;
	t.after(() => upstream.close());

	let resolveCalls = 0;
	const bridge = new FreehandBridge(async () => {
		resolveCalls++;
		return {
			host: '127.0.0.1',
			port: upstreamPort,
			token: currentToken,
			origin: `http://127.0.0.1:${upstreamPort}`,
		};
	});
	t.after(() => bridge.dispose());

	const panelA = await bridge.registerPanel('/repo/worktree-a', 'freehand');
	const panelB = await bridge.registerPanel('/repo/worktree-b', 'freehand');
	assert.equal(resolveCalls, 1);

	// Security checks: invalid host, invalid origin, missing token, bad POST
	const badHost = await request(panelA.port, `/_w/${panelA.token}/`, { headers: { Host: 'evil.local' } });
	assert.equal(badHost.status, 403);
	const badOrigin = await request(panelA.port, `/_w/${panelA.token}/`, {
		headers: { Host: `127.0.0.1:${panelA.port}`, Origin: 'https://evil.example' },
	});
	assert.equal(badOrigin.status, 403);
	const missingToken = await request(panelA.port, '/api/workbench/bootstrap.js');
	assert.equal(missingToken.status, 403);
	const badPost = await request(panelA.port, `/_w/${panelA.token}/api/echo`, {
		method: 'POST',
		headers: { 'Content-Type': 'text/plain', Origin: `http://127.0.0.1:${panelA.port}` },
		body: '{}',
	});
	assert.equal(badPost.status, 403);

	// Index HTML rewriting, CSP relaxation for VS Code webview, no upstream cookie leak
	const indexRes = await request(panelA.port, `/_w/${panelA.token}/`);
	assert.equal(indexRes.status, 200);
	assert(indexRes.body.includes(`href="/_w/${panelA.token}/app.css"`));
	assert(indexRes.body.includes(`src="/_w/${panelA.token}/api/workbench/bootstrap.js"`));
	assert(!indexRes.body.includes(currentToken));
	assert(!String(indexRes.headers['content-security-policy']).includes('frame-ancestors'));
	const setCookie = String(indexRes.headers['set-cookie']);
	assert(setCookie.includes(`worktree_fh_${panelA.port}=${panelA.token}`));
	assert(!setCookie.includes('freehand_token=leak'));

	// Worktree isolation via bootstrap.js
	const bootA = await request(panelA.port, `/_w/${panelA.token}/api/workbench/bootstrap.js`);
	const bootB = await request(panelB.port, `/_w/${panelB.token}/api/workbench/bootstrap.js`);
	assert(bootA.body.includes('"/repo/worktree-a"'));
	assert(bootB.body.includes('"/repo/worktree-b"'));
	assert(!bootB.body.includes('"/repo/worktree-a"'));

	// Valid POST proxies with rewritten upstream Origin and server-side Bearer token
	const postRes = await request(panelA.port, `/_w/${panelA.token}/api/echo`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Origin: `http://127.0.0.1:${panelA.port}`,
		},
		body: JSON.stringify({ hello: 'world' }),
	});
	assert.equal(postRes.status, 200);
	assert.deepEqual(JSON.parse(postRes.body), {
		origin: `http://127.0.0.1:${upstreamPort}`,
		body: { hello: 'world' },
	});

	// Cookie fallback works for root-relative downloads such as location.href = "/api/sessions/.../export"
	const exportRes = await request(panelA.port, '/api/sessions/s1/export', {
		headers: { Cookie: `worktree_fh_${panelA.port}=${panelA.token}` },
	});
	assert.equal(exportRes.status, 200);
	assert.equal(exportRes.body, '# exported');

	// SSE streaming delivers chunks immediately and cleans up upstream on client disconnect
	await new Promise((resolve, reject) => {
		const req = http.get({
			hostname: '127.0.0.1',
			port: panelA.port,
			path: `/_w/${panelA.token}/api/sessions/s1/events`,
		}, res => {
			assert.equal(res.statusCode, 200);
			res.once('data', chunk => {
				assert(chunk.toString('utf8').includes('"hello"'));
				req.destroy();
				resolve();
			});
		});
		req.on('error', err => {
			if (err.code !== 'ECONNRESET') {
				reject(err);
			}
		});
	});
	for (let i = 0; i < 20 && !sseAborted; i++) {
		await new Promise(resolve => setTimeout(resolve, 25));
	}
	assert.equal(sseAborted, true);

	// Stale upstream token triggers transparent re-resolution on GET
	currentToken = 'upstream-secret-2';
	const refreshed = await request(panelA.port, `/_w/${panelA.token}/api/sessions/s1/export`);
	assert.equal(refreshed.status, 200);
	assert.equal(refreshed.body, '# exported');
	assert.equal(resolveCalls, 2);

	// Unregistering a panel invalidates its token
	bridge.unregisterPanel(panelA.token);
	const revoked = await request(panelA.port, `/_w/${panelA.token}/`);
	assert.equal(revoked.status, 403);
});
