const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');
const { restoreAgyImages } = require('../out/agyImages');

const sqlite = process.getBuiltinModule?.('node:sqlite');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jLC0AAAAASUVORK5CYII=';

function varint(n) {
	const bytes = [];
	while (n >= 128) {
		bytes.push((n & 127) | 128);
		n >>>= 7;
	}
	return Buffer.from([...bytes, n]);
}

function field(id, ...parts) {
	const bytes = Buffer.concat(parts.map(part => Buffer.from(part)));
	return Buffer.concat([varint(id * 8 + 2), varint(bytes.length), bytes]);
}

test('restores omitted agy attachments only on the corresponding replayed user message', { skip: !sqlite }, t => {
	const root = mkdtempSync(path.join(tmpdir(), 'agy-replay-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const session = randomUUID();
	const db = new sqlite.DatabaseSync(path.join(root, session + '.db'));
	db.exec('CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_format INTEGER, step_payload BLOB)');
	const insert = db.prepare('INSERT INTO steps VALUES (?, 14, 0, ?)');
	const workspace = field(12, field(12, pathToFileURL(root).href));
	const image = field(9, field(1, 'image/png'), field(2, Buffer.from(png, 'base64')));
	insert.run(0, field(19, field(2, 'repeat'), workspace));
	insert.run(5, field(19, field(2, 'repeat'), image, image, workspace));
	db.close();
	const rows = [{ label: 'You', text: 'repeat' }, { label: 'Antigravity', text: 'answer' }, { label: 'You', text: 'repeat' }];
	assert.deepEqual(restoreAgyImages(root, session, rows, root), [rows[2]]);
	assert.deepEqual(rows[2].images, Array(2).fill('data:image/png;base64,' + png));
	assert.equal(rows[0].images, undefined);
	assert.deepEqual(restoreAgyImages(root, session, rows, root), []);
	delete rows[2].images;
	assert.deepEqual(restoreAgyImages('/other', session, rows, root), []);
	assert.deepEqual(restoreAgyImages(root, session, rows.slice(2), root), []);
	rows[2].text = 'different';
	assert.deepEqual(restoreAgyImages(root, session, rows, root), []);
});
