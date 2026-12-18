import test from 'node:test';
import assert from 'node:assert/strict';
import { TFile, useTransport, notices } from 'obsidian';
import InfostackerPlugin from '../main.ts';
import { migratePublicationMarkers } from '../src/migration';
import { createClient } from '../src/infostacker';
import { AttachmentError, FileSizeLimitError, MissingVersionError, PublicationConflictError, PublicationMarkerError, PublishingError } from '../src/errors';

const id = 'a0c87265-956c-4001-b940-85208ca591ed';
globalThis.window = new EventTarget();
const published = { status: 200, json: { id }, headers: { ETag: '"v1"' } };

function fixture(initial = { posts: {} }) {
	const vault = {
		content: 'Test note',
		getFileByPath: path => path === file.path ? file : null,
		getMarkdownFiles: () => [file],
		cachedRead: target => vault.read(target),
		read: async target => target === file ? vault.content : target.content ?? 'Test note',
		process: async (target, change) => {
			if (target === file) return vault.content = change(vault.content);
			return target.content = change(target.content ?? 'Test note');
		},
		readBinary: async () => new TextEncoder().encode('image bytes').buffer,
		getAbstractFileByPath: path => path === 'picture.png' ? new TFile(path, vault) : null,
	};
	const file = new TFile('Folder/Note.md', vault);
	let disk = structuredClone(initial);
	const read = async () => structuredClone(disk);
	const save = async next => { disk = structuredClone(next); };
	const load = (write = save) => createClient(read, write);
	return { vault, file, read, save, load };
}

test('simultaneous clicks share one POST and already published files reuse the link', async () => {
	const { file, load, read } = fixture();
	let calls = 0;
	useTransport(async request => {
		calls++;
		assert.equal(request.method, 'POST');
		const key = request.headers['Idempotency-Key'];
		assert.match(key, /^[a-f0-9]{32}$/);
		assert.equal((await read()).pending[file.path], key);
		return published;
	});
	const client = await load();
	const results = await Promise.all([client.createPost(file), client.createPost(file)]);
	assert.equal(results[0], results[1]);
	assert.equal(await (await load()).createPost(file), results[0]);
	assert.equal(calls, 1);
	assert.deepEqual((await read()).posts[file.path], { id, etag: '"v1"' });
	assert.deepEqual((await read()).pending, {});
});

test('a lost response and a failed final save both reuse the persisted key on restart', async () => {
	const { file, load, save } = fixture();
	const keys = [];
	useTransport(async request => {
		if (request.method === 'GET') return published;
		keys.push(request.headers['Idempotency-Key']);
		if (keys.length === 1) throw new Error('response lost');
		return published;
	});
	await assert.rejects((await load()).createPost(file), /response lost/);
	const failedSave = await load(async data => {
		if (data.posts[file.path]) throw new Error('save failed');
		await save(data);
	});
	await assert.rejects(failedSave.createPost(file), /save failed/);
	assert.equal(failedSave.getUrl(file), null);
	await (await load()).createPost(file);
	assert.equal(keys.length, 2);
	assert.equal(new Set(keys).size, 1);
});

test('failed key storage prevents any network request', async () => {
	const { file, load } = fixture();
	let sent = false;
	useTransport(async () => { sent = true; });
	const client = await load(async () => { throw new Error('cannot save'); });
	await assert.rejects(client.createPost(file), /cannot save/);
	assert.equal(sent, false);
});

test('conflicts retain the original key, removal starts a new publication', async () => {
	const { file, load } = fixture();
	const keys = [];
	useTransport(async request => {
		if (request.method === 'DELETE') {
			assert.equal(request.body, undefined);
			return { status: 200 };
		}
		keys.push(request.headers['Idempotency-Key']);
		return keys.length === 1 ? { status: 409, headers: {} } : published;
	});
	const client = await load();
	await assert.rejects(client.createPost(file), { status: 409 });
	await client.createPost(file);
	await client.deletePost(file);
	await client.createPost(file);
	assert.equal(keys[0], keys[1]);
	assert.notEqual(keys[1], keys[2]);
});

test('delete replay clears local state only for a confirmed missing note', async () => {
	const { file, load } = fixture({ posts: { 'Folder/Note.md': { id } } });
	const client = await load();
	useTransport(async () => ({ status: 404, headers: {} }));
	await assert.rejects(client.deletePost(file), { status: 404 });
	assert.ok(client.getUrl(file));
	useTransport(async () => ({
		status: 404,
		headers: { 'Content-Type': 'application/problem+json' },
		json: { code: 'note_not_found' },
	}));
	await client.deletePost(file);
	assert.equal((await load()).getUrl(file), null);
});

test('legacy posts fetch one version, update with the quoted tag and persist the next tag', async () => {
	const old = { id, secret: 'legacy' };
	const { file, load, read } = fixture({ posts: { 'Folder/Note.md': old } });
	const calls = [];
	useTransport(async request => {
		calls.push(request.method);
		if (request.method === 'GET') return { status: 200, headers: { etag: '"old"' } };
		assert.equal(request.headers['If-Match'], calls.length === 2 ? '"old"' : '"next"');
		assert.doesNotMatch(new TextDecoder().decode(request.body), /name="secret"/);
		return { status: 200, headers: { ETAG: '"next"' } };
	});
	await (await load()).updatePost(file);
	assert.deepEqual((await read()).posts[file.path], { ...old, etag: '"next"' });
	await (await load()).updatePost(file);
	assert.deepEqual(calls, ['GET', 'PUT', 'PUT']);
});

test('missing and stale versions cannot trigger an unconditional write or new POST', async () => {
	const { file, load } = fixture({ posts: { 'Folder/Note.md': { id } } });
	const client = await load();
	useTransport(async request => {
		assert.equal(request.method, 'GET');
		return { status: 200, headers: {} };
	});
	await assert.rejects(client.updatePost(file), MissingVersionError);
	useTransport(async request => {
		if (request.method === 'GET') return published;
		assert.equal(request.method, 'PUT');
		assert.equal(request.headers['If-Match'], '"v1"');
		return { status: 412, headers: {} };
	});
	await assert.rejects(client.updatePost(file), { status: 412 });
	assert.equal(client.data().posts[file.path].etag, '"v1"');
});

test('unreadable attachments never publish partial data and repeated embeds upload once', async () => {
	const { vault, file, load } = fixture();
	const client = await load();
	vault.content = '![[picture.png]] ![[picture.png|220]]';
	let calls = 0;
	useTransport(async request => {
		calls++;
		const body = new TextDecoder().decode(request.body);
		assert.equal(body.match(/name="files"/g).length, 1);
		return published;
	});
	const read = vault.readBinary;
	vault.readBinary = async () => { throw new Error('read failed'); };
	await assert.rejects(client.createPost(file), AttachmentError);
	assert.equal(calls, 0);
	vault.readBinary = read;
	await client.createPost(file);
	assert.equal(calls, 1);
});

test('moves preserve pending and published records across restarts', async () => {
	const { file, load } = fixture();
	const client = await load();
	const keys = [];
	useTransport(async request => {
		keys.push(request.headers['Idempotency-Key']);
		if (keys.length === 1) throw new Error('offline');
		return published;
	});
	await assert.rejects(client.createPost(file));
	file.path = 'Moved/Note.md';
	await client.renamePath('Folder', 'Moved');
	await client.createPost(file);
	assert.equal(keys[0], keys[1]);
	file.path = 'Moved/New.md';
	await client.renamePath('Moved/Note.md', file.path);
	assert.ok((await load()).getUrl(file).endsWith(id));
});

test('independent notes get distinct keys and cannot overwrite each other in plugin data', async () => {
	const { file, vault, load, read } = fixture();
	const client = await load();
	const keys = new Set();
	useTransport(async request => {
		keys.add(request.headers['Idempotency-Key']);
		return published;
	});
	await Promise.all([client.createPost(file), client.createPost(new TFile('Second.md', vault))]);
	assert.equal(keys.size, 2);
	assert.equal(Object.keys((await read()).posts).length, 2);
});

test('a short storage delay replays the exact guarded POST once and preserves the pending key', async () => {
	const { file, load, read } = fixture();
	const calls = [];
	useTransport(async request => {
		calls.push(request);
		return { status: 503, headers: { 'Retry-After': '0' } };
	});
	const client = await load();
	await assert.rejects(client.createPost(file), { status: 503 });
	assert.equal(calls.length, 2);
	assert.deepEqual(calls[0].headers, calls[1].headers);
	assert.deepEqual(calls[0].body, calls[1].body);
	assert.equal(calls[1].headers['Idempotency-Key'], (await read()).pending[file.path]);
});

test('rate limits, busy storage and size limits reach the caller', async () => {
	const { file, load } = fixture();
	const client = await load();
	for (const status of [429, 503, 413]) {
		useTransport(async () => ({ status, headers: { 'Retry-After': '13' } }));
		await assert.rejects(client.createPost(file), error => status === 413
			? error instanceof FileSizeLimitError
			: error instanceof PublishingError && error.status === status && error.retryAfter === '13');
	}
});

test('another device reconnects after editing and moving a synced note without uploading a second copy', async () => {
	const first = fixture();
	const second = fixture();
	const original = '---\r\nnote: private\r\n---\r\nExample\r\n';
	first.vault.content = original;
	const requests = [];
	useTransport(async request => {
		requests.push(request.method);
		if (request.method === 'POST') {
			assert.ok(request.url.endsWith('/sharing/publish'));
			const key = request.headers['Idempotency-Key'];
			assert.ok(first.vault.content.includes('%% infostacker:pending ' + key + ' %%'));
			assert.match(request.headers['Infostacker-Note-Fingerprint'], /^[a-f0-9]{64}$/);
			assert.ok(new TextDecoder().decode(request.body).includes(original));
		}
		if (request.method === 'PUT') assert.equal(request.headers['If-Match'], '"v1"');
		if (request.body) assert.doesNotMatch(new TextDecoder().decode(request.body), /infostacker:|Folder\/Note\.md/);
		return published;
	});

	const url = await (await first.load()).createPost(first.file);
	assert.ok(first.vault.content.includes('%% infostacker:published ' + id + ' %%'));
	second.vault.content = first.vault.content + '\r\nEdited later';
	second.file.path = 'Moved/Renamed.md';
	const other = await second.load();
	assert.equal(await other.createPost(second.file), url);
	assert.equal(other.getUrl(second.file), url);
	await other.updatePost(second.file);
	await other.deletePost(second.file);
	assert.equal(second.vault.content, original + '\r\nEdited later');
	assert.deepEqual(requests, ['POST', 'GET', 'PUT', 'DELETE']);
});

test('a different device can finish a publication after a lost response using only Markdown', async () => {
	const first = fixture();
	const second = fixture();
	const keys = [];
	useTransport(async request => {
		keys.push(request.headers['Idempotency-Key']);
		if (keys.length === 1) throw new Error('dropped');
		return published;
	});
	await assert.rejects((await first.load()).createPost(first.file), /dropped/);
	second.vault.content = first.vault.content;
	await (await second.load()).createPost(second.file);
	assert.equal(keys.length, 2);
	assert.equal(keys[0], keys[1]);
	assert.ok(second.vault.content.includes('published ' + id));
});

test('unmarked copies match across line endings and Unicode normalization, but different paths stay independent', async () => {
	const seen = [];
	useTransport(async request => {
		seen.push(request.headers);
		return published;
	});
	for (const [path, content] of [['Café/A.md', 'a\r\nb'], ['Cafe\u0301/A.md', 'a\nb'], ['Other/A.md', 'a\nb']]) {
		const device = fixture();
		device.file.path = path;
		device.vault.content = content;
		await (await device.load()).createPost(device.file);
	}
	const fingerprints = seen.map(request => request['Infostacker-Note-Fingerprint']);
	assert.equal(fingerprints[0], fingerprints[1]);
	assert.notEqual(fingerprints[0], fingerprints[2]);
	assert.notEqual(seen[0]['Idempotency-Key'], seen[1]['Idempotency-Key']);
});

test('a marker write failure, malformed markers and conflicts with a local post stop before network I/O', async () => {
	const { file, vault, load } = fixture();
	let calls = 0;
	useTransport(async () => { calls++; return published; });
	const client = await load();
	vault.content = '%% infostacker:pending broken %%';
	await assert.rejects(client.createPost(file), PublicationMarkerError);
	const marker = '%% infostacker:published ' + id + ' %%';
	vault.content = marker + '\n\n' + marker;
	await assert.rejects(client.createPost(file), PublicationMarkerError);
	vault.content = marker;
	const local = fixture({ posts: { [file.path]: { id: 'different' } } });
	const known = await local.load();
	await assert.rejects(known.updatePost(file), PublicationMarkerError);
	await assert.rejects(known.deletePost(file), PublicationMarkerError);
	vault.content = 'Note';
	vault.process = async () => { throw new Error('read only'); };
	await assert.rejects(client.createPost(file), /read only/);
	assert.equal(calls, 0);
});

test('syncing an older link verifies the publication without uploading content or refreshing a stale ETag', async () => {
	const old = { id, etag: '"prior"' };
	const device = fixture({ posts: { 'Folder/Note.md': old } });
	const client = await device.load();
	useTransport(async request => {
		assert.equal(request.method, 'GET');
		return published;
	});
	await client.syncLink(device.file);
	assert.ok(device.vault.content.includes('published ' + id));
	assert.deepEqual((await device.read()).posts[device.file.path], old);
	const other = fixture();
	other.vault.content = device.vault.content;
	await (await other.load()).syncLink(other.file);
	assert.equal((await other.read()).posts[other.file.path].id, id);
});

test('sync replaces an old local link only after the service confirms deletion', async () => {
	const previous = 'a0c87265-956c-4001-b940-85208ca591ef';
	const device = fixture({ posts: { 'Folder/Note.md': { id: previous } } });
	device.vault.content += '\n\n%% infostacker:published ' + id + ' %%';
	const client = await device.load();
	let oldResponse = published;
	useTransport(async request => {
		assert.equal(request.method, 'GET');
		return request.url.endsWith(previous) ? oldResponse : published;
	});
	await assert.rejects(client.syncLink(device.file), PublicationMarkerError);
	oldResponse = { status: 404, headers: {} };
	await assert.rejects(client.syncLink(device.file), { status: 404 });
	assert.ok(client.getUrl(device.file).endsWith(previous));
	oldResponse = {
		status: 404, headers: { 'content-type': 'application/problem+json' }, json: { code: 'note_not_found' },
	};
	await client.syncLink(device.file);
	assert.ok(client.getUrl(device.file).endsWith(id));
});

test('a stale shared link never falls back to creating another post', async () => {
	const device = fixture();
	device.vault.content += '\n\n%% infostacker:published ' + id + ' %%';
	useTransport(async request => {
		assert.equal(request.method, 'GET');
		return { status: 404, headers: {} };
	});
	await assert.rejects((await device.load()).createPost(device.file), { status: 404 });
	assert.deepEqual((await device.read()).posts, {});
});

async function startPlugin(device) {
	const plugin = new InfostackerPlugin();
	let ready;
	const handlers = new Map();
	function on(event, handler) {
		if (!handlers.has(event)) handlers.set(event, new Set());
		handlers.get(event).add(handler);
		return () => handlers.get(event).delete(handler);
	}
	const emit = (event, ...args) => Promise.all(Array.from(handlers.get(event) ?? [], fn => fn(...args)));
	device.vault.on = on;
	plugin.registerDomEvent = (target, event, callback) => plugin.register(on(event, callback));
	plugin.app = {
		vault: device.vault,
		workspace: { on, getActiveFile: () => device.active ?? null, onLayoutReady(callback) { ready = callback; } },
	};
	plugin.loadData = device.read;
	plugin.saveData = device.save;
	await plugin.onload();
	return { plugin, ready, emit };
}

const marked = (publication = id) => 'Local draft\n\n%% infostacker:published ' + publication + ' %%';

test('a fresh device discovers unopened publications and immediately offers copy, update and remove', async () => {
	const device = fixture();
	const { file, vault } = device;
	const active = new TFile('Active.md', vault);
	const activeId = crypto.randomUUID();
	active.content = marked(activeId);
	device.active = active;
	vault.content = marked();
	vault.getMarkdownFiles = () => [file, active];
	vault.getFileByPath = path => [file, active].find(f => f.path === path);
	let writes = 0;
	vault.process = async () => { writes++; };
	const requests = [];
	useTransport(async request => { requests.push(request); return published; });
	const { plugin, ready, emit } = await startPlugin(device);
	await ready();
	const client = plugin.InfostackerClient;
	assert.deepEqual(requests.map(r => [r.method, r.url.split('/').pop()]), [['GET', activeId], ['GET', id]]);
	assert.ok(requests.every(r => !r.body));
	assert.equal(writes, 0);
	assert.ok(client.getUrl(file).endsWith(id));
	assert.deepEqual(client.data().posts[file.path], { id, etag: '"v1"' });
	assert.deepEqual((await device.read()).posts, client.data().posts);
	const enabled = name => plugin.commands.get('action.' + name).editorCheckCallback(true, null, { file });
	assert.equal(enabled('create'), false);
	for (const name of ['copyUrl', 'update', 'remove']) assert.equal(enabled(name), true);
	const titles = [];
	const menu = {
		addSeparator() {},
		addItem(callback) {
			callback({
				setTitle(title) { titles.push(title); return this; },
				setIcon() { return this; },
				onClick() {},
			});
			return this;
		},
	};
	await emit('file-menu', menu, file);
	assert.deepEqual(titles, ['update', 'copyUrl', 'remove'].map(name => plugin.commands.get('action.' + name).name));
	plugin.unload();
	const restarted = await startPlugin(device);
	await restarted.ready();
	assert.equal(restarted.plugin.InfostackerClient.getUrl(file), client.getUrl(file));
	assert.equal(requests.length, 2);
	restarted.plugin.unload();
});

test('file events recognize synced markers, coalesce repeat events and preserve the original version', async () => {
	for (const event of ['create', 'modify', 'file-open', 'rename']) {
		const device = fixture();
		const { file, vault } = device;
		const calls = [];
		useTransport(async request => { calls.push(request); return published; });
		const { plugin, ready, emit } = await startPlugin(device);
		await ready();
		assert.equal(calls.length, 0);
		vault.content = marked();
		await emit(event, file, 'From.md');
		assert.ok(plugin.InfostackerClient.getUrl(file)?.endsWith(id), event);
		vault.content += '\nLocal edit';
		await Promise.all([emit('modify', file), emit('modify', file), emit('file-open', file)]);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].method, 'GET');
		useTransport(async request => {
			calls.push(request);
			return { status: 412, headers: {} };
		});
		await assert.rejects(plugin.InfostackerClient.updatePost(file), { status: 412 });
		assert.equal(calls[1].method, 'PUT');
		assert.equal(calls[1].headers['If-Match'], '"v1"');
		assert.doesNotMatch(new TextDecoder().decode(calls[1].body), /infostacker:published/);
		plugin.unload();
	}
});

test('pending, malformed, conflicting and removed markers cannot register a publication', async () => {
	const pending = '1'.repeat(32);
	const device = fixture({ posts: {}, pending: { 'Folder/Note.md': pending } });
	let calls = 0;
	useTransport(async () => {
		calls++;
		return { status: 404, headers: { 'content-type': 'application/problem+json' }, json: { code: 'note_not_found' } };
	});
	const { plugin, ready, emit } = await startPlugin(device);
	await ready();
	for (const text of ['%% infostacker:pending ' + pending + ' %%', '%% infostacker:published invalid %%', marked() + '\n' + marked()]) {
		device.vault.content = text;
		await emit('modify', device.file);
	}
	assert.equal(calls, 0);
	device.vault.content = marked();
	await emit('modify', device.file);
	assert.equal(calls, 1);
	assert.equal(plugin.InfostackerClient.getUrl(device.file), null);
	assert.equal((await device.read()).pending[device.file.path], pending);
	useTransport(async () => published);
	await emit('file-open', device.file);
	assert.equal((await device.read()).posts[device.file.path].id, id);
	assert.deepEqual((await device.read()).pending, {});
	plugin.unload();
});

test('reconnecting automatically verifies missed links and never refreshes a known version', async () => {
	const device = fixture();
	device.vault.content = marked();
	let calls = 0;
	useTransport(async () => {
		if (++calls === 1) throw new Error('offline');
		return published;
	});
	const { plugin, ready, emit } = await startPlugin(device);
	await ready();
	assert.equal(plugin.InfostackerClient.getUrl(device.file), null);
	await emit('online');
	assert.ok(plugin.InfostackerClient.getUrl(device.file).endsWith(id));
	await emit('online');
	assert.equal(calls, 2);
	plugin.unload();
});

test('discovery switches IDs only once the old link is confirmed removed', async () => {
	const device = fixture();
	device.vault.content = marked();
	const replacement = crypto.randomUUID();
	let previous = published;
	useTransport(async request => request.url.endsWith(id) ? previous : published);
	const { plugin, ready, emit } = await startPlugin(device);
	await ready();
	device.vault.content = marked(replacement);
	await emit('modify', device.file);
	assert.equal((await device.read()).posts[device.file.path].id, id);
	previous = { status: 404, headers: {} };
	await emit('file-open', device.file);
	assert.equal((await device.read()).posts[device.file.path].id, id);
	previous = { status: 404, headers: { 'content-type': 'application/problem+json' }, json: { code: 'note_not_found' } };
	await emit('file-open', device.file);
	assert.equal((await device.read()).posts[device.file.path].id, replacement);
	plugin.unload();
});

test('delayed verification cannot cache a changed marker or a replaced, moved or unloaded file', async () => {
	for (const action of ['change', 'replace', 'move', 'unload']) {
		const device = fixture();
		const { file, vault } = device;
		vault.content = marked();
		const { plugin, ready } = await startPlugin(device);
		useTransport(async () => {
			if (action === 'change') vault.content = marked(crypto.randomUUID());
			if (action === 'replace') vault.getFileByPath = path => new TFile(path, vault);
			if (action === 'move') file.path = 'Moved.md';
			if (action === 'unload') plugin.unload();
			return published;
		});
		await ready();
		assert.deepEqual((await device.read()).posts, {}, action);
	}
});

test('background discovery retries a rate limit and recovers a failed local save on file open', async () => {
	const device = fixture();
	device.vault.content = marked();
	let calls = 0;
	useTransport(async () => ++calls === 1 ? { status: 429, headers: { 'Retry-After': '0' } } : published);
	const { plugin, ready, emit } = await startPlugin(device);
	plugin.saveData = async () => { throw new Error('disk full'); };
	await ready();
	assert.equal(calls, 2);
	assert.equal(plugin.InfostackerClient.getUrl(device.file), null);
	plugin.saveData = device.save;
	await emit('file-open', device.file);
	assert.equal(calls, 3);
	assert.equal((await device.read()).posts[device.file.path].id, id);
	plugin.unload();
});

test('layout readiness automatically verifies and marks all legacy links once without changing plugin data', async () => {
	const other = crypto.randomUUID();
	const initial = { posts: {
		'Folder/Note.md': { id, secret: 'private', etag: '"older"' },
		'Another.md': { id: other },
	} };
	const device = fixture(initial);
	const { file, vault } = device;
	const second = new TFile('Another.md', vault);
	vault.getFileByPath = path => path === file.path ? file : path === second.path ? second : null;
	const original = '---\r\nkey: value\r\n---\r\n\r\n![[unavailable.png]]\r\n';
	vault.content = original;
	const requests = [];
	const writes = [];
	const process = vault.process;
	vault.process = (file, change) => {
		writes.push(file.path);
		return process(file, change);
	};
	useTransport(async request => {
		requests.push(request);
		return published;
	});
	notices.length = 0;
	const first = await startPlugin(device);
	assert.equal(requests.length, 0);
	await first.ready();
	assert.equal(vault.content, original + '\r\n\r\n%% infostacker:published ' + id + ' %%');
	assert.equal(second.content, 'Test note\n\n%% infostacker:published ' + other + ' %%');
	assert.deepEqual(await device.read(), initial);
	first.plugin.unload();
	const next = await startPlugin(device);
	await next.ready();
	assert.deepEqual(requests.map(r => r.method), ['GET', 'GET']);
	assert.ok(requests.every(r => !r.body && !r.url.includes('private')));
	assert.deepEqual(writes, [file.path, second.path]);
	assert.equal(notices.length, 1);
	assert.ok(notices[0].includes('2'));
	assert.ok(!notices[0].includes(id) && !notices[0].includes(file.path));
	next.plugin.unload();
});

test('migration ignores missing, pending, malformed, conflicting and unrelated files', async () => {
	const pending = '1'.repeat(32);
	const contents = {
		'Already.md': '%% infostacker:published ' + id + ' %%',
		'Conflict.md': '%% infostacker:published ' + crypto.randomUUID() + ' %%',
		'Pending.md': '%% infostacker:pending ' + pending + ' %%',
		'Malformed.md': '%% infostacker:published broken %%',
		'CorruptData.md': 'Unchanged',
		'LocalPending.md': 'Pending upload',
		'Unrelated.md': 'Private note',
		'Picture.png': 'Binary',
	};
	const posts = Object.fromEntries(Object.keys(contents).map(path => [path, { id }]));
	delete posts['Unrelated.md'];
	posts['CorruptData.md'] = { id: '../invalid' };
	posts['Missing.md'] = { id };
	const device = fixture({ posts, pending: { 'LocalPending.md': pending } });
	const files = Object.entries(contents).map(([path, content]) => Object.assign(new TFile(path, device.vault), { content }));
	device.vault.getFileByPath = path => files.find(file => file.path === path);
	let calls = 0;
	useTransport(async () => { calls++; return published; });
	const run = await startPlugin(device);
	await run.ready();
	assert.equal(calls, 0);
	for (const file of files) assert.equal(file.content, contents[file.path]);
	run.plugin.unload();
});

test('one failed write or stale link does not prevent other notes migrating, and restart resumes unfinished work', async () => {
	const gone = crypto.randomUUID();
	const good = crypto.randomUUID();
	const device = fixture({ posts: {
		'Folder/Note.md': { id }, 'Removed.md': { id: gone }, 'Good.md': { id: good },
	} });
	const { vault, file } = device;
	const removed = new TFile('Removed.md', vault);
	const ok = new TFile('Good.md', vault);
	vault.getFileByPath = path => [file, removed, ok].find(f => f.path === path);
	const process = vault.process;
	vault.process = (target, change) => {
		if (target === file) throw new Error('read only');
		return process(target, change);
	};
	const calls = [];
	useTransport(async request => {
		calls.push(request.url.split('/').pop());
		if (request.url.endsWith(gone)) return {
			status: 404, headers: { 'content-type': 'application/problem+json' }, json: { code: 'note_not_found' },
		};
		return published;
	});
	const run = () => device.load().then(client => migratePublicationMarkers(client, vault, new AbortController().signal));
	assert.deepEqual(await run(), { added: 1, deferred: 1 });
	assert.equal(vault.content, 'Test note');
	assert.ok(ok.content.includes(good));
	assert.equal(removed.content, undefined);
	vault.process = process;
	assert.equal((await run()).added, 1);
	assert.ok(vault.content.includes(id));
	assert.deepEqual(calls, [id, gone, good, id, gone]);
});

test('unloading, editing, moving or replacing the file during verification cannot attach a stale link', async () => {
	for (const action of ['unload', 'edit', 'rename', 'replace']) {
		const device = fixture({ posts: { 'Folder/Note.md': { id } } });
		const { file, vault } = device;
		const { plugin, ready } = await startPlugin(device);
		useTransport(async () => {
			if (action === 'unload') plugin.unload();
			if (action === 'edit') vault.content = 'Concurrent edit';
			if (action === 'rename') file.path = 'New.md';
			if (action === 'replace') vault.getFileByPath = path => new TFile(path, vault);
			return published;
		});
		await ready();
		assert.equal(vault.content, action === 'edit' ? 'Concurrent edit' : 'Test note', action);
	}
});

test('a queued migration rechecks file identity and cancellation inside the atomic edit', async () => {
	for (const action of ['unload', 'replace']) {
		const device = fixture({ posts: { 'Folder/Note.md': { id } } });
		const { plugin, ready } = await startPlugin(device);
		const process = device.vault.process;
		let attempted = false;
		device.vault.process = (file, change) => {
			attempted = true;
			if (action === 'unload') plugin.unload();
			if (action === 'replace') device.vault.getFileByPath = path => new TFile(path, device.vault);
			return process(file, change);
		};
		useTransport(async () => published);
		await ready();
		assert.ok(attempted);
		assert.equal(device.vault.content, 'Test note');
	}
});

test('a user can remove a publication during background verification without restoring its marker', async () => {
	const device = fixture({ posts: { 'Folder/Note.md': { id } } });
	const { plugin, ready } = await startPlugin(device);
	const client = plugin.InfostackerClient;
	const requests = [];
	useTransport(async request => {
		requests.push(request.method);
		if (request.method === 'GET') await client.deletePost(device.file);
		return published;
	});
	await ready();
	assert.deepEqual(requests, ['GET', 'DELETE']);
	assert.equal(client.getUrl(device.file), null);
	assert.equal(device.vault.content, 'Test note');
	plugin.unload();
});

test('background verification respects throttling and stops after one retry', async () => {
	const device = fixture({ posts: { 'Folder/Note.md': { id } } });
	let calls = 0;
	useTransport(async () => {
		calls++;
		return { status: 429, headers: { 'Retry-After': '0' } };
	});
	const { plugin, ready } = await startPlugin(device);
	await ready();
	assert.equal(calls, 2);
	assert.equal(device.vault.content, 'Test note');
	plugin.unload();
});

// Opt in only with a disposable local service. Never forward test notes to production.
const local = process.env.INFOSTACKER_TEST_URL;
if (local) {
	assert.match(local, /^http:\/\/127\.0\.0\.1:\d+$/);
	async function sendLocal(request) {
		const path = new URL(request.url).pathname;
		const response = await fetch(local + path, {
			method: request.method,
			headers: {
				...request.headers,
				...(request.contentType && { 'Content-Type': request.contentType }),
			},
			body: request.body,
			redirect: 'error',
		});
		const text = await response.text();
		return {
			headers: Object.fromEntries(response.headers),
			status: response.status,
			get json() { return JSON.parse(text); },
		};
	}

	test('a legacy upload gains a marker on startup and a clean device reconnects with GET only', async () => {
		const form = new FormData();
		form.append('markdown', 'Note\n\nOriginal text');
		const legacy = await fetch(local + '/sharing/uploadmarkdownwithfiles', {
			method: 'POST', body: form, redirect: 'error',
		});
		assert.ok(legacy.ok);
		const { id } = await legacy.json();
		const original = fixture({ posts: { 'Folder/Note.md': { id, secret: 'legacy' } } });
		const other = fixture();
		const calls = [];
		useTransport(request => {
			calls.push(request.method);
			return sendLocal(request);
		});
		try {
			const { plugin, ready } = await startPlugin(original);
			await ready();
			plugin.unload();
			assert.ok(original.vault.content.includes('published ' + id));
			other.vault.content = original.vault.content;
			const fresh = await startPlugin(other);
			await fresh.ready();
			assert.ok(fresh.plugin.InfostackerClient.getUrl(other.file).endsWith(id));
			assert.equal((await other.read()).posts[other.file.path].etag, legacy.headers.get('etag'));
			fresh.plugin.unload();
			assert.deepEqual(calls, ['GET', 'GET']);
			const live = await fetch(local + '/sharing/' + id);
			assert.equal(live.headers.get('etag'), legacy.headers.get('etag'));
			assert.match(await live.text(), /Original text/);
		} finally {
			await fetch(local + '/sharing/' + id, { method: 'DELETE', redirect: 'error' });
		}
	});

	test('two device-local data stores race before sync, reconnect after sync, and republish after removal', async () => {
		const devices = [fixture(), fixture()];
		const body = 'Test note ' + crypto.randomUUID();
		for (const device of devices) device.vault.content = body;
		const clients = await Promise.all(devices.map(device => device.load()));
		const calls = [];
		useTransport(request => {
			calls.push(request.method);
			return sendLocal(request);
		});
		const results = await Promise.allSettled(clients.map((client, i) => client.createPost(devices[i].file)));
		assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
		const winner = results.findIndex(result => result.status === 'fulfilled');
		const loser = 1 - winner;
		const url = results[winner].value;
		assert.ok(results[loser].reason instanceof PublicationConflictError);
		assert.equal(devices[loser].vault.content, body);
		assert.deepEqual((await devices[loser].read()).pending, {});
		const remote = await fetch(local + new URL(url).pathname);
		assert.equal(remote.status, 200);
		assert.doesNotMatch(await remote.text(), /infostacker:(?:published|pending)/);

		const synced = await startPlugin(devices[loser]);
		await synced.ready();
		devices[loser].vault.content = devices[winner].vault.content;
		await synced.emit('modify', devices[loser].file);
		clients[loser] = synced.plugin.InfostackerClient;
		assert.equal(clients[loser].getUrl(devices[loser].file), url);
		assert.equal(calls.at(-1), 'GET');
		assert.ok(calls.slice(0, -1).every(method => method === 'POST'));
		assert.ok(calls.length === 3 || calls.length === 4);
		await clients[loser].deletePost(devices[loser].file);
		const fresh = await clients[loser].createPost(devices[loser].file);
		assert.notEqual(fresh, url);
		await clients[loser].deletePost(devices[loser].file);
		synced.plugin.unload();
	});

	test('local service recovers a lost POST, rejects stale edits and preserves links', async () => {
		const { file, vault, load, read } = fixture();
		vault.content = '![[picture.png]] ![[picture.png|220]]';
		const created = [];
		useTransport(async request => {
			const result = await sendLocal(request);
			if (request.method === 'POST' && result.status === 200) {
				created.push(result.json.id);
				if (created.length === 1) throw new Error('dropped response');
			}
			return result;
		});

		await assert.rejects((await load()).createPost(file), /dropped response/);
		const client = await load();
		const link = await client.createPost(file);
		assert.equal(created.length, 2);
		assert.equal(created[0], created[1]);
		assert.ok(link.endsWith(created[0]));
		const path = new URL(link).pathname;
		const before = await fetch(local + path);
		assert.equal(before.headers.get('etag'), (await read()).posts[file.path].etag);
		const html = await before.text();
		const images = Array.from(html.matchAll(/<img src="([^"]+picture\.png)"/g), match => match[1]);
		assert.equal(images.length, 2);
		assert.equal(images[0], images[1]);

		const stale = await load();
		vault.content += '\nUpdated content';
		await client.updatePost(file);
		const latest = (await read()).posts[file.path].etag;
		assert.notEqual(latest, before.headers.get('etag'));
		vault.content = 'Older edit';
		await assert.rejects(stale.updatePost(file), { status: 412 });
		assert.equal((await read()).posts[file.path].etag, latest);
		assert.match(await (await fetch(local + path)).text(), /Updated content/);
		assert.equal(await (await fetch(local + new URL(images[0]).pathname)).text(), 'image bytes');
		await client.deletePost(file);
		assert.equal((await fetch(local + path)).status, 404);
		await stale.deletePost(file);
		assert.equal(stale.getUrl(file), null);

		// Plain notes without attachments must work with the same multipart contract.
		const replacement = await client.createPost(file);
		assert.notEqual(replacement, link);
		await client.deletePost(file);
	});
}
