const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const { webcrypto } = require('node:crypto');
global.crypto = webcrypto;
global.window = { localStorage: { getItem: () => 'en' }, setTimeout: (...args) => { const timer = setTimeout(...args); timer.unref(); return timer; }, clearTimeout, setInterval: () => 1 };

class TFile {
	constructor(path, text = '') { this.path = path; this.data = bytes(text); this.stat = { mtime: 1, size: this.data.byteLength }; }
	get name() { return this.path.split('/').pop(); }
	get extension() { return this.name.split('.').pop(); }
}
class TFolder { constructor(path) { this.path = path; this.children = []; } }
class FileView {}
const notices = [];
const obsidian = {
	TFile, TFolder, FileView, normalizePath: (p) => p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''),
	Notice: class { constructor(text) { notices.push(text); } hide() {} setMessage() {} },
	Platform: { isMobile: true }, moment: { locale: () => 'en' },
};
const originalLoad = Module._load;
Module._load = function(name, ...args) { return name === 'obsidian' ? obsidian : originalLoad.call(this, name, ...args); };
require.extensions['.ts'] = (mod, filename) => mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
	compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText, filename);

const { UploadQueue } = require('../src/upload-queue.ts');
const { SyncEngine } = require('../src/sync-engine.ts');
const { FileIndex } = require('../src/file-index.ts');
const { VaultOps, Suppressor } = require('../src/vault-ops.ts');
const { StatusDisplay } = require('../src/status.ts');
const { DEFAULT_SETTINGS, applySharedSettings } = require('../src/types.ts');
const { MountMigration } = require('../src/mount-migration.ts');
const { rewriteLink } = require('../src/link-rewrite.ts');
const paths = require('../src/sync-paths.ts');
const { syncInactiveReason } = require('../src/sync-readiness.ts');

function bytes(value) { return typeof value === 'string' ? new TextEncoder().encode(value).buffer : value.slice(0); }
function text(file) { return new TextDecoder().decode(file.data); }
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

function legacyEmpty(f, rel) {
	return f.track(rel, { fileId: '', dirty: true, hydrated: true, syncState: 'localChanged', revision: 1,
		remoteMd5: null, remoteSize: 0, hydratedMd5: undefined,
		localMd5: 'd41d8cd98f00b204e9800998ecf8427e', localSize: 0 });
}

function recoveryDrive(f, contents) {
	const hash = require('../src/content-md5.ts').md5Hex;
	const metadata = new Map(Object.entries(contents).map(([rel, data]) => ['id-' + rel, {
		id: 'id-' + rel, name: rel.split('/').pop(), mimeType: 'application/octet-stream', parents: ['root'],
		size: String(bytes(data).byteLength), md5Checksum: hash(bytes(data)), modifiedTime: '2026-10-20T00:00:00Z',
	}]));
	const writes = [];
	f.drive.getMeta = async id => { if (!metadata.has(id)) throw Error('not found'); return { ...metadata.get(id) }; };
	f.drive.getConditionalFileVersion = async id => metadata.has(id) ? { etag: '"recovery-version"', md5Checksum: metadata.get(id).md5Checksum } : null;
	f.drive.download = async id => bytes(contents[id.slice(3)]);
	for (const name of ['upload', 'trash', 'patchMeta', 'createFolder']) f.drive[name] = async () => { writes.push(name); throw Error('unexpected remote write'); };
	return { metadata, writes };
}

function desktopReference(f, rel, content, extra = {}) {
	const md5 = require('../src/content-md5.ts').md5Hex(bytes(content));
	f.disk.set('.obsidian/plugins/gdsync/desktop-reference.json', JSON.stringify({ version: 1, rootId: 'root',
		files: [{ rel, fileId: 'id-' + rel, md5, bytes: bytes(content).byteLength, remoteModifiedTime: '2026-10-20T00:00:00Z', ...extra }] }));
}

async function duplicateNoteFixture() {
	const f = await fixture({ 'GDrive/UX UI.md': 'same note', 'GDrive/UX_UI.md': '' });
	f.track('UX UI.md', { dirty: true, fileId: '', hydratedMd5: undefined });
	const drive = recoveryDrive(f, { 'UX UI.md': 'same note' });
	const meta = drive.metadata.get('id-UX UI.md'); meta.name = 'UX/UI.md';
	f.track('UX_UI.md', { fileId: meta.id, hydrated: false, hydratedMd5: undefined, localSize: 0, remoteMd5: meta.md5Checksum });
	f.drive.findChildrenByName = async () => [meta];
	return { f, drive, meta };
}

function remoteChange(rel = 'a.md', extra = {}) {
	return { fileId: 'remote-' + rel, removed: false, file: { id: 'remote-' + rel, name: rel,
		mimeType: 'text/markdown', parents: ['root'], size: '6', md5Checksum: 'remote-hash', ...extra } };
}

async function fixture(initial = {}, mode = 'subfolder') {
	const files = new Map(); const disk = new Map(); let plugin;
	const folder = (p) => {
		if (!p || files.has(p)) return;
		folder(path.posix.dirname(p) === '.' ? '' : path.posix.dirname(p));
		files.set(p, new TFolder(p));
	};
	const rebuild = () => {
		for (const f of files.values()) if (f instanceof TFolder) f.children = [...files.values()].filter(c => c.path !== f.path && path.posix.dirname(c.path) === f.path);
	};
	const put = (p, data) => { folder(path.posix.dirname(p) === '.' ? '' : path.posix.dirname(p)); const f = new TFile(p, data); files.set(p, f); rebuild(); return f; };
	for (const [p, data] of Object.entries(initial)) put(p, data);
	const adapter = {
		list: async p => ({ files: [...files.values()].filter(f => f instanceof TFile && path.posix.dirname(f.path) === p).map(f => f.path), folders: [...files.values()].filter(f => f instanceof TFolder && path.posix.dirname(f.path) === p).map(f => f.path) }),
		exists: async p => disk.has(p), read: async p => { if (!disk.has(p)) throw Error('Missing ' + p); return disk.get(p); },
		write: async (p, data) => { disk.set(p, data); },
		writeBinary: async (p, data) => { disk.set(p, bytes(data)); },
		readBinary: async p => bytes(disk.get(p)), mkdir: async p => { disk.set(p, ''); },
	};
	const vault = {
		adapter, configDir: '.obsidian',
		getFiles: () => [...files.values()].filter(f => f instanceof TFile),
		getAllLoadedFiles: () => [...files.values()],
		getMarkdownFiles: () => vault.getFiles().filter(f => f.extension === 'md'),
		getAbstractFileByPath: p => files.get(p) ?? null,
		readBinary: async f => bytes(f.data), read: async f => text(f),
		createFolder: async p => { folder(p); rebuild(); plugin?.ops.suppressor.consume(p); return files.get(p); },
		create: async (p, data) => { const f = put(p, data); if (plugin?.isActive()) plugin.engine.onCreate(f); return f; },
		createBinary: async (p, data) => vault.create(p, data),
		modifyBinary: async (f, data) => { f.data = bytes(data); f.stat = { mtime: f.stat.mtime + 1, size: data.byteLength }; if (plugin?.isActive()) plugin.engine.onModify(f); require('../src/attachment-links.ts').recordParsedText(f, text(f)); },
		process: async (f, fn) => { const value = fn(text(f)); await vault.modifyBinary(f, bytes(value)); return value; },
		rename: async (f, to) => {
			if (files.has(to)) throw Error('Destination exists');
			const old = f.path; files.delete(old); f.path = to; files.set(to, f); rebuild();
			if (plugin?.isActive()) plugin.engine.onRename(f, old);
		},
		delete: async f => { files.delete(f.path); rebuild(); },
	};
	const metadataCache = {
		getFileCache: f => {
			const embeds = [], links = [];
			for (const match of text(f).matchAll(/!?\[\[([^\]]+)\]\]/g)) {
				const original = match[0]; const link = match[1].split('|')[0];
				(original.startsWith('!') ? embeds : links).push({ link, original, position: { start: { offset: match.index }, end: { offset: match.index + original.length } } });
			}
			return { embeds, links };
		},
		getFirstLinkpathDest: (link, source) => {
			const p = link.split('#')[0];
			const candidates = [p, p + '.md', path.posix.normalize(path.posix.join(path.posix.dirname(source), p))];
			return candidates.map(p => files.get(p)).find(f => f instanceof TFile) ?? vault.getFiles().find(f => f.name === p) ?? null;
		},
	};
	const app = { vault, metadataCache, workspace: { iterateAllLeaves: () => {} }, fileManager: { trashFile: vault.delete } };
	plugin = { app, manifest: { dir: '.obsidian/plugins/gdsync' }, settings: { ...DEFAULT_SETTINGS, rootFolderId: 'root', tokens: {}, mountMode: mode }, saveSettings: async () => {} };
	plugin.index = new FileIndex(plugin); await plugin.index.load();
	plugin.ops = new VaultOps(app, new Suppressor());
	plugin.status = new StatusDisplay(plugin);
	let ids = 0;
	const drive = {
		findChildrenByName: async () => [],
		generateId: async () => 'generated-' + ++ids,
		createFolder: async (_, __, id) => id,
		getMeta: async id => ({ id, mimeType: 'application/vnd.google-apps.folder', parents: [], name: 'root' }),
		getStartPageToken: async () => 'start', listAll: async () => [],
		listChanges: async () => ({ changes: [], newStartPageToken: 'next' }),
		getConditionalFileVersion: async () => null,
		upload: async p => ({ id: p.fileId ?? p.creationId ?? 'new', md5Checksum: 'uploaded', size: String(p.data.byteLength) }),
		download: async () => bytes('remote'), trash: async () => {}, patchMeta: async () => ({}),
	};
	plugin.engine = new SyncEngine(plugin, drive, plugin.index, plugin.ops, plugin.status);
	plugin.getInactiveReason = () => syncInactiveReason(plugin.settings, plugin.index.data,
		plugin.index.ready, plugin.engine.migrating, obsidian.Platform.isMobile, plugin.engine.basePath());
	plugin.isActive = () => plugin.getInactiveReason() === null;
	plugin.index.data.rootFolderId = 'root';
	plugin.index.data.mountBase = plugin.engine.basePath();
	plugin.index.data.changesPageToken = 'old';
	plugin.index.data.inventoryVersion = 1;
	plugin.index.data.lastFullScan = Date.now();
	const track = (p, overrides = {}) => {
		const f = files.get(plugin.engine.toVault(p));
		plugin.index.setFile(p, { fileId: 'id-' + p, hydrated: true, dirty: false, remoteMd5: 'base', hydratedMd5: 'base', remoteSize: f?.stat.size ?? 0,
			remoteModifiedTime: 0, lastAccess: 0, localMtime: f?.stat.mtime, localSize: f?.stat.size, ...overrides });
		return plugin.index.getFile(p);
	};
	return { ...plugin, plugin, files, disk, drive, track, put, close: () => plugin.engine.queue.clear() };
}

test('ordinary sync clears only conflicts with matching content and reports the remaining paths', async () => {
	const f = await fixture({ 'GDrive/matching.md': 'same', 'GDrive/different.md': 'mine' });
	f.track('matching.md', { dirty: true, syncState: 'conflict' });
	f.track('different.md', { dirty: true, syncState: 'conflict' });
	const drive = recoveryDrive(f, { 'matching.md': 'same', 'different.md': 'them' });
	await f.engine.syncNow();
	assert.deepEqual(f.index.dirtyPaths(), ['different.md']);
	assert.equal(f.index.getFile('matching.md').syncState, 'clean');
	assert.equal(text(f.files.get('GDrive/different.md')), 'mine');
	assert.deepEqual(drive.writes, []);
	assert.ok(f.engine.getDiagnostics().includes('different.md'));
	f.close();
});

test('conflict recheck retains an edit made while Drive metadata is loading', async () => {
	const f = await fixture({ 'GDrive/a.md': 'same' });
	const entry = f.track('a.md', { dirty: true, syncState: 'conflict' });
	const { metadata } = recoveryDrive(f, { 'a.md': 'same' });
	f.drive.getMeta = async id => {
		await f.plugin.app.vault.modifyBinary(f.files.get('GDrive/a.md'), bytes('same'));
		return metadata.get(id);
	};
	await f.engine.performUpload('a.md');
	assert.equal(entry.dirty, true);
	assert.equal(entry.syncState, 'conflict');
	f.close();
});

test('a repeated unchanged sync does not rewrite the index checkpoint', async () => {
	const f = await fixture({ 'GDrive/a.md': 'same' });
	const hash = require('../src/content-md5.ts').md5Hex(bytes('same'));
	f.track('a.md', { hydratedMd5: hash, remoteMd5: hash });
	await f.engine.syncNow();
	const writes = [];
	const adapter = f.plugin.app.vault.adapter;
	const write = adapter.write;
	adapter.write = async (path, data) => { writes.push(path); await write(path, data); };
	await f.engine.syncNow();
	assert.deepEqual(writes, []);
	f.index.data.changesPageToken = 'different';
	f.index.markDirty();
	await f.index.flush();
	assert.ok(writes.some(path => path.endsWith('/index.json')));
	f.close();
});

test('startup and resume skip verified files; idle and explicit checks detect same-stat edits', async (ctx) => {
	const f = await fixture({ 'GDrive/a.md': 'base', 'GDrive/b.md': 'base' });
	ctx.after(f.close);
	const hash = require('../src/content-md5.ts').md5Hex(bytes('base'));
	const a = f.track('a.md', { hydratedMd5: hash, remoteMd5: hash, localMd5: hash, syncState: 'clean' });
	const b = f.track('b.md', { hydratedMd5: hash, remoteMd5: hash, localMd5: hash, syncState: 'clean' });
	let reads = 0;
	const read = f.ops.readBinary.bind(f.ops);
	f.ops.readBinary = async file => { reads++; return read(file); };
	await f.engine.syncNow({ reason: 'startup' });
	await f.engine.syncNow({ reason: 'resume' });
	assert.equal(reads, 0);
	const file = f.files.get('GDrive/a.md');
	file.data = bytes('edit');
	await f.engine.auditLocalInBackground();
	assert.equal(a.dirty, true);
	assert.equal(text(file), 'edit');
	assert.ok(reads > 0);
	const second = f.files.get('GDrive/b.md');
	second.data = bytes('mine');
	f.drive.getMeta = async () => ({ md5Checksum: hash, size: '4' });
	await f.engine.syncNow({ fullLocalCheck: true });
	assert.equal(text(second), 'mine');
	assert.notEqual(b.localMd5, hash);
});

test('an edit during explicit local hashing prevents application of prefetched remote removal', async (ctx) => {
	const f = await fixture({ 'GDrive/a.md': 'base' });
	ctx.after(f.close);
	const file = f.files.get('GDrive/a.md');
	const hash = require('../src/content-md5.ts').md5Hex(bytes('base'));
	const entry = f.track('a.md', { hydratedMd5: hash, remoteMd5: hash, localMd5: hash, syncState: 'clean' });
	f.ops.readBinary = async () => {
		const old = bytes(file.data);
		await f.app.vault.modifyBinary(file, bytes('edit'));
		return old;
	};
	let calls = 0;
	f.drive.listChanges = async () => { calls++; return { changes: [{ fileId: entry.fileId, removed: true }], newStartPageToken: 'next' }; };
	await f.engine.syncNow({ fullLocalCheck: true });
	assert.equal(calls, 1);
	assert.equal(f.index.data.changesPageToken, 'old');
	assert.equal(entry.dirty, true);
	assert.equal(text(file), 'edit');
});

test('Drive changes are requested concurrently with local content reconciliation', async (ctx) => {
	const f = await fixture({ 'GDrive/a.md': 'base' });
	ctx.after(f.close);
	const hash = require('../src/content-md5.ts').md5Hex(bytes('base'));
	f.track('a.md', { hydratedMd5: hash, remoteMd5: hash });
	const response = deferred(), reading = deferred();
	let requests = 0;
	f.drive.listChanges = async () => { requests++; return response.promise; };
	const read = f.ops.readBinary.bind(f.ops);
	f.ops.readBinary = async file => { reading.resolve(); return read(file); };
	const cycle = f.engine.syncNow();
	await reading.promise;
	assert.equal(requests, 1);
	assert.equal(f.index.data.changesPageToken, 'old');
	response.resolve({ changes: [], newStartPageToken: 'next' });
	await cycle;
	assert.equal(f.index.data.changesPageToken, 'next');
});

test('idle auditing advances in bounded batches and stops when paused', async (ctx) => {
	const f = await fixture();
	ctx.after(f.close);
	const hash = require('../src/content-md5.ts').md5Hex(bytes('base'));
	for (let i = 0; i < 65; i++) {
		const rel = i + '.md';
		f.put('GDrive/' + rel, 'base');
		f.track(rel, { hydratedMd5: hash, remoteMd5: hash, localMd5: hash, syncState: 'clean' });
	}
	await f.engine.syncNow();
	let reads = 0;
	const read = f.ops.readBinary.bind(f.ops);
	f.ops.readBinary = async file => { reads++; return read(file); };
	await f.engine.auditLocalInBackground();
	assert.ok(reads > 1 && reads <= 32);
	const first = reads;
	await f.engine.auditLocalInBackground();
	assert.ok(reads > first && reads <= 64);
	await f.engine.setPaused(true);
	const beforePause = reads;
	await f.engine.auditLocalInBackground();
	assert.equal(reads, beforePause);
});

test('background verification skips thousands of stubs and shows the real content count', async (ctx) => {
	const f = await fixture({ 'GDrive/cached.md': 'base' });
	ctx.after(f.close);
	const hash = require('../src/content-md5.ts').md5Hex(bytes('base'));
	f.track('cached.md', { hydratedMd5: hash, remoteMd5: hash, localMd5: hash, syncState: 'clean' });
	for (let i = 0; i < 12149; i++) {
		const rel = 'stub-' + i + '.md';
		f.files.set('GDrive/' + rel, new TFile('GDrive/' + rel));
		f.track(rel, { hydrated: false, remoteSize: 4, hydratedMd5: undefined, syncState: 'clean' });
	}
	await f.engine.syncNow();
	let reads = 0;
	const read = f.ops.readBinary.bind(f.ops);
	f.ops.readBinary = async file => { reads++; return read(file); };
	// A missed event which put real bytes in an unhydrated stub still needs examination.
	const edited = f.files.get('GDrive/stub-0.md');
	edited.data = bytes('mine'); edited.stat.size = 4;
	await f.engine.auditLocalInBackground();
	assert.equal(reads, 2);
	assert.equal(f.engine.audit, undefined);
	assert.equal(f.index.getFile('stub-0.md').dirty, true);
	assert.ok(f.engine.getDiagnostics().some(line => /Last background check: 2\/2 content reads/.test(line)));
	assert.ok(f.engine.getDiagnostics().includes('stub-0.md'));
});

test('background progress is visible in the status bar while foreground sync is idle', async (ctx) => {
	const f = await fixture();
	ctx.after(f.close);
	const hash = require('../src/content-md5.ts').md5Hex(bytes('base'));
	for (let i = 0; i < 40; i++) {
		const rel = i + '.md';
		f.put('GDrive/' + rel, 'base');
		f.track(rel, { hydratedMd5: hash, remoteMd5: hash, localMd5: hash, syncState: 'clean' });
	}
	const labels = [];
	f.status.el = { setText: label => labels.push(label) };
	await f.engine.syncNow();
	await f.engine.auditLocalInBackground();
	assert.match(labels.at(-1), /Background content check: .*\/40 candidates/);
	await f.engine.setPaused(true);
	assert.doesNotMatch(labels.at(-1), /Background content check/);
});

test('prefetched changes are discarded if local structural changes are sent', async (ctx) => {
	const f = await fixture({ 'GDrive/a.md': 'base', 'GDrive/b.md': 'base' });
	ctx.after(f.close);
	const hash = require('../src/content-md5.ts').md5Hex(bytes('base'));
	const a = f.track('a.md', { hydratedMd5: hash, remoteMd5: hash, localMd5: hash, syncState: 'clean' });
	f.track('b.md', { hydratedMd5: hash, remoteMd5: hash });
	let calls = 0;
	f.drive.listChanges = async () => {
		calls++;
		return { changes: calls === 1 ? [{ fileId: a.fileId, removed: true }] : [], newStartPageToken: 'next' };
	};
	const read = f.ops.readBinary.bind(f.ops);
	let changed = false, flushed = false;
	f.ops.readBinary = async file => {
		if (!changed) {
			changed = true;
			f.index.data.pendingOps.push({ kind: 'trashRemote', fileId: 'unrelated' });
			f.index.markDirty();
		}
		return read(file);
	};
	f.drive.trash = async () => { flushed = true; };
	await f.engine.syncNow();
	assert.equal(calls, 2);
	assert.equal(flushed, true);
	assert.equal(text(f.files.get('GDrive/a.md')), 'base');
	assert.equal(f.index.data.changesPageToken, 'next');
});

test('fast sync protects a same-stat edit when the corresponding Drive file is removed', async (ctx) => {
	const f = await fixture({ 'GDrive/a.md': 'base' });
	ctx.after(f.close);
	const hash = require('../src/content-md5.ts').md5Hex(bytes('base'));
	const entry = f.track('a.md', { hydratedMd5: hash, remoteMd5: hash, localMd5: hash, syncState: 'clean' });
	const file = f.files.get('GDrive/a.md');
	file.data = bytes('edit');
	f.drive.listChanges = async () => ({ changes: [{ fileId: entry.fileId, removed: true }], newStartPageToken: 'next' });
	f.drive.upload = async () => { throw Error('offline'); };
	await f.engine.syncNow({ reason: 'resume' });
	assert.equal(text(f.files.get('GDrive/a.md')), 'edit');
	assert.equal(entry.dirty, true);
	assert.equal(entry.fileId, '');
});

test('applying a remote folder removal verifies file bytes and keeps unnoticed edits', async (ctx) => {
	const f = await fixture({ 'GDrive/docs/edit.md': 'base', 'GDrive/docs/clean.md': 'base' });
	ctx.after(f.close);
	const hash = require('../src/content-md5.ts').md5Hex(bytes('base'));
	for (const rel of ['docs/edit.md', 'docs/clean.md']) f.track(rel, { hydratedMd5: hash, remoteMd5: hash });
	f.index.setFolder('docs', 'folder');
	await f.engine.syncNow();
	f.files.get('GDrive/docs/edit.md').data = bytes('edit');
	f.drive.listChanges = async () => ({
		changes: [{ fileId: 'folder', removed: true }], newStartPageToken: 'after-delete',
	});
	await f.engine.pullChanges();
	assert.equal(text(f.files.get('GDrive/docs/edit.md')), 'edit');
	assert.equal(f.index.getFile('docs/edit.md').dirty, true);
	assert.equal(f.index.getFile('docs/edit.md').fileId, '');
	assert.equal(f.index.getFolderId('docs'), '');
	assert.equal(f.files.has('GDrive/docs/clean.md'), false);
});

test('incoming download retains same-size local edits without a modify event', async (ctx) => {
	const f = await fixture({ 'GDrive/a.md': 'base' });
	ctx.after(f.close);
	const file = f.files.get('GDrive/a.md');
	const hash = require('../src/content-md5.ts').md5Hex(bytes('base'));
	const entry = f.track('a.md', { hydratedMd5: hash });
	f.drive.download = async () => { file.data = bytes('edit'); return bytes('remote'); };
	assert.equal(await f.engine.downloadInto(file, entry), false);
	assert.equal(text(file), 'edit');
	assert.equal(entry.dirty, true);
});

test('remote removal remains pending if the local file cannot be verified', async (ctx) => {
	const f = await fixture({ 'GDrive/a.md': 'base' });
	ctx.after(f.close);
	const entry = f.track('a.md');
	f.ops.readBinary = async () => { throw Error('read failed'); };
	f.drive.listChanges = async () => ({
		changes: [{ fileId: entry.fileId, removed: true }], newStartPageToken: 'after-delete',
	});
	await f.engine.pullChanges();
	assert.equal(text(f.files.get('GDrive/a.md')), 'base');
	assert.equal(f.index.data.incoming.length, 1);
	assert.match(f.index.data.incomingErrors[entry.fileId], /read failed/);
});

test('the status bar returns to the current sync step after a transfer', async (ctx) => {
	const f = await fixture();
	ctx.after(f.close);
	const labels = [];
	f.status.el = { setText: label => labels.push(label) };
	f.drive.listChanges = async () => {
		assert.match(labels.at(-1), /Fetching Drive changes/);
		const transfer = f.status.downloadStarting('a.md');
		assert.match(labels.at(-1), /a\.md/);
		f.status.downloadFinished(transfer, true);
		assert.match(labels.at(-1), /Fetching Drive changes/);
		return { changes: [], newStartPageToken: 'next' };
	};
	await f.engine.syncNow({ notify: true });
	assert.ok(labels.some(label => /Checking local files/.test(label)));
	assert.ok(labels.some(label => /Saving sync records/.test(label)));
	assert.equal(labels.at(-1), '');
});

test('cooperative MD5 matches Node crypto across padding and yield boundaries', async () => {
	const { createHash } = require('node:crypto');
	const { md5Hex, md5HexCooperative } = require('../src/content-md5.ts');
	for (const size of [0, 55, 56, 63, 64, 65, 262143, 262144, 524289]) {
		const data = Uint8Array.from({ length: size }, (_, i) => i % 251);
		const expected = createHash('md5').update(data).digest('hex');
		let checkpoints = 0;
		assert.equal(await md5HexCooperative(data.buffer, async () => { checkpoints++; }), expected);
		assert.equal(md5Hex(data.buffer), expected);
		if (size >= 262144) assert.ok(checkpoints > 0);
	}
});

test('bulk Drive recovery backs up both sides, restores empty misregistrations and conflicts without remote writes', async () => {
	const f = await fixture({ 'GDrive/a.md': '', 'GDrive/b.jpg': 'laptop image' });
	f.track('a.md', { dirty: true, syncState: 'unknown', hydratedMd5: undefined });
	f.track('b.jpg', { dirty: true, syncState: 'conflict' });
	const drive = recoveryDrive(f, { 'a.md': 'desktop note', 'b.jpg': 'desktop image' });
	const before = JSON.stringify(f.index.data);
	const plan = await f.engine.inspectPendingRecovery();
	assert.equal(JSON.stringify(f.index.data), before);
	assert.equal(plan.rows.filter(r => r.ready).length, 2);
	const result = await f.engine.restorePendingFromDrive(plan, ['a.md', 'b.jpg']);
	assert.deepEqual(result.restored, ['a.md', 'b.jpg']); assert.deepEqual(result.skipped, []);
	assert.equal(text(f.files.get('GDrive/a.md')), 'desktop note');
	assert.equal(text(f.files.get('GDrive/b.jpg')), 'desktop image');
	assert.equal(new TextDecoder().decode(f.disk.get(result.backup + '/1.local.bin')), 'laptop image');
	assert.equal(f.disk.get(result.backup + '/index-before.json'), before);
	assert.equal(f.index.dirtyPaths().length, 0);
	assert.equal(f.index.getFile('b.jpg').hydratedMd5, drive.metadata.get('id-b.jpg').md5Checksum);
	assert.deepEqual(drive.writes, []); f.close();
});

test('bulk recovery keeps nonempty local content when Drive is empty, and skips unknown identities', async () => {
	const f = await fixture({ 'GDrive/a.md': 'only surviving content', 'GDrive/new.md': 'new note' });
	f.track('a.md', { dirty: true, syncState: 'conflict' });
	f.track('new.md', { dirty: true, fileId: '' });
	recoveryDrive(f, { 'a.md': '' });
	const plan = await f.engine.inspectPendingRecovery();
	assert.equal(plan.rows.every(r => !r.ready), true);
	assert.match(plan.rows[0].reason, /Drive側は空/);
	assert.equal(f.index.dirtyPaths().length, 2);
	assert.equal(text(f.files.get('GDrive/a.md')), 'only surviving content'); f.close();
});

test('bulk recovery acknowledges matching bytes without rewriting them and retains recovery copies', async () => {
	const f = await fixture({ 'GDrive/a.md': 'same note', 'GDrive/a (conflict).md': 'older laptop' });
	f.track('a.md', { dirty: true, syncState: 'conflict', conflictCopy: { rel: 'a (conflict).md', revision: 1 } });
	f.track('a (conflict).md');
	recoveryDrive(f, { 'a.md': 'same note' });
	const stamp = f.files.get('GDrive/a.md').stat.mtime;
	const plan = await f.engine.inspectPendingRecovery();
	const result = await f.engine.restorePendingFromDrive(plan, ['a.md']);
	assert.equal(result.restored.length, 1);
	assert.equal(f.files.get('GDrive/a.md').stat.mtime, stamp);
	assert.equal(text(f.files.get('GDrive/a (conflict).md')), 'older laptop'); f.close();
});

test('bulk recovery rejects edits and changed Drive content after preview while completing independent rows', async () => {
	const f = await fixture({ 'GDrive/a.md': 'local a', 'GDrive/b.md': 'local b', 'GDrive/c.md': 'local c' });
	for (const rel of ['a.md', 'b.md', 'c.md']) f.track(rel, { dirty: true, syncState: 'conflict' });
	const drive = recoveryDrive(f, { 'a.md': 'desktop a', 'b.md': 'desktop b', 'c.md': 'desktop c' });
	const plan = await f.engine.inspectPendingRecovery();
	await f.app.vault.modifyBinary(f.files.get('GDrive/a.md'), bytes('new laptop edit'));
	drive.metadata.get('id-b.md').md5Checksum = 'new remote revision';
	const result = await f.engine.restorePendingFromDrive(plan, ['a.md', 'b.md', 'c.md']);
	assert.deepEqual(result.restored, ['c.md']); assert.equal(result.skipped.length, 2);
	assert.equal(text(f.files.get('GDrive/a.md')), 'new laptop edit');
	assert.equal(text(f.files.get('GDrive/b.md')), 'local b'); assert.deepEqual(drive.writes, []); f.close();
});

test('bulk recovery refuses a download whose checksum disagrees with current metadata', async () => {
	const f = await fixture({ 'GDrive/a.md': 'laptop content' });
	f.track('a.md', { dirty: true, syncState: 'conflict' });
	recoveryDrive(f, { 'a.md': 'desktop content' });
	const plan = await f.engine.inspectPendingRecovery();
	f.drive.download = async () => bytes('corrupt');
	const result = await f.engine.restorePendingFromDrive(plan, ['a.md']);
	assert.equal(result.restored.length, 0); assert.equal(result.skipped.length, 1);
	assert.equal(text(f.files.get('GDrive/a.md')), 'laptop content'); assert.equal(f.index.getFile('a.md').dirty, true); f.close();
});

test('failed or unreadable local backups block bulk replacement', async () => {
	const f = await fixture({ 'GDrive/a.md': 'laptop content' });
	f.track('a.md', { dirty: true, syncState: 'conflict' });
	recoveryDrive(f, { 'a.md': 'desktop content' });
	const plan = await f.engine.inspectPendingRecovery();
	const readBinary = f.app.vault.adapter.readBinary;
	f.app.vault.adapter.readBinary = async p => p.endsWith('.local.bin') ? bytes('damaged backup') : readBinary(p);
	const result = await f.engine.restorePendingFromDrive(plan, ['a.md']);
	assert.equal(result.restored.length, 0); assert.match(result.skipped[0], /退避内容/);
	assert.equal(text(f.files.get('GDrive/a.md')), 'laptop content'); f.close();
});

test('an edit during bulk backup remains dirty and is not overwritten', async () => {
	const f = await fixture({ 'GDrive/a.md': 'laptop content' });
	f.track('a.md', { dirty: true, syncState: 'conflict' });
	recoveryDrive(f, { 'a.md': 'desktop content' });
	const plan = await f.engine.inspectPendingRecovery();
	const write = f.app.vault.adapter.write;
	f.app.vault.adapter.write = async (p, value) => {
		await write(p, value);
		if (p.endsWith('/0.json')) await f.app.vault.modifyBinary(f.files.get('GDrive/a.md'), bytes('edit during backup'));
	};
	const result = await f.engine.restorePendingFromDrive(plan, ['a.md']);
	assert.equal(result.restored.length, 0); assert.equal(result.skipped.length, 1);
	assert.equal(text(f.files.get('GDrive/a.md')), 'edit during backup'); assert.equal(f.index.getFile('a.md').dirty, true); f.close();
});

test('bulk recovery excludes moved or oversized remote files and protected local paths', async () => {
	const f = await fixture({ 'GDrive/a.md': 'local', 'GDrive/b.md': 'local', 'GDrive/private/a.md': 'local' });
	for (const rel of ['a.md', 'b.md', 'private/a.md']) f.track(rel, { dirty: true });
	f.settings.excludePatterns += '\nprivate/';
	const drive = recoveryDrive(f, { 'a.md': 'desktop', 'b.md': 'desktop', 'private/a.md': 'desktop' });
	drive.metadata.get('id-a.md').name = 'renamed.md';
	drive.metadata.get('id-b.md').size = '999999999';
	const plan = await f.engine.inspectPendingRecovery();
	assert.equal(plan.rows.some(r => r.ready), false);
	assert.equal(f.index.dirtyPaths().length, 3); f.close();
});

test('bulk recovery refuses concurrent sync, changed targets and pending structure operations', async () => {
	const f = await fixture({ 'GDrive/a.md': 'local' });
	f.track('a.md', { dirty: true }); recoveryDrive(f, { 'a.md': 'desktop' });
	const plan = await f.engine.inspectPendingRecovery();
	f.engine.syncing = true;
	await assert.rejects(f.engine.inspectPendingRecovery(), /sync|Fetching/i); f.engine.syncing = false;
	await assert.rejects(f.engine.restorePendingFromDrive({ ...plan, rootId: 'other' }, ['a.md']), /同期先/);
	f.index.data.pendingOps.push({ kind: 'trashRemote', fileId: 'other' });
	await assert.rejects(f.engine.restorePendingFromDrive(plan, ['a.md']), /構造変更/);
	assert.equal(text(f.files.get('GDrive/a.md')), 'local'); f.close();
});

test('closing bulk recovery stops before the next file and retains a result report', async () => {
	const f = await fixture({ 'GDrive/a.md': 'laptop a', 'GDrive/b.md': 'laptop b' });
	for (const rel of ['a.md', 'b.md']) f.track(rel, { dirty: true, syncState: 'conflict' });
	recoveryDrive(f, { 'a.md': 'desktop a', 'b.md': 'desktop b' });
	const plan = await f.engine.inspectPendingRecovery();
	let progressCalls = 0;
	const result = await f.engine.restorePendingFromDrive(plan, ['a.md', 'b.md'], () => ++progressCalls < 2);
	assert.deepEqual(result.restored, ['a.md']);
	assert.equal(result.skipped.length, 1); assert.match(result.skipped[0], /未処理/);
	assert.equal(text(f.files.get('GDrive/b.md')), 'laptop b');
	assert.equal(JSON.parse(f.disk.get(result.backup + '/result.json')).restored.length, 1); f.close();
});

test('a failed checkpoint after bulk replacement retains unresolved state and both content backups', async () => {
	const f = await fixture({ 'GDrive/a.md': 'laptop a' });
	f.track('a.md', { dirty: true, syncState: 'conflict' });
	recoveryDrive(f, { 'a.md': 'desktop a' });
	const plan = await f.engine.inspectPendingRecovery();
	const write = f.app.vault.adapter.write;
	f.app.vault.adapter.write = async (p, data) => {
		if (p === '.obsidian/plugins/gdsync/index.json') throw Error('checkpoint disk full');
		await write(p, data);
	};
	const result = await f.engine.restorePendingFromDrive(plan, ['a.md']);
	assert.equal(result.restored.length, 0); assert.match(result.skipped[0], /checkpoint disk full/);
	assert.equal(f.index.getFile('a.md').dirty, true); assert.equal(f.index.getFile('a.md').syncState, 'conflict');
	assert.equal(new TextDecoder().decode(f.disk.get(result.backup + '/0.local.bin')), 'laptop a');
	assert.equal(new TextDecoder().decode(f.disk.get(result.backup + '/0.drive.bin')), 'desktop a'); f.close();
});

test('bulk diagnosis verifies live ancestry without creating folders or mutating the index', async () => {
	const f = await fixture({ 'GDrive/nested/a.md': 'local' });
	f.track('nested/a.md', { dirty: true, syncState: 'conflict' });
	recoveryDrive(f, { 'nested/a.md': 'desktop' });
	const getMeta = f.drive.getMeta;
	f.drive.getMeta = async id => {
		if (id === 'folder') return { id, name: 'nested', mimeType: 'application/vnd.google-apps.folder', parents: ['outside-root'] };
		const meta = await getMeta(id); return { ...meta, parents: ['folder'] };
	};
	const before = JSON.stringify(f.index.data);
	const plan = await f.engine.inspectPendingRecovery();
	assert.equal(plan.rows[0].ready, false);
	assert.equal(JSON.stringify(f.index.data), before);
	f.index.setFolder('nested', 'folder');
	const beforeKnown = JSON.stringify(f.index.data);
	const movedPlan = await f.engine.inspectPendingRecovery();
	assert.equal(movedPlan.rows[0].ready, false);
	assert.equal(JSON.stringify(f.index.data), beforeKnown); f.close();
});

test('bulk recovery recognizes a persisted ordinal alias without confusing a different file ID', async () => {
	const f = await fixture({ 'GDrive/a.md': 'canonical note', 'GDrive/a (1).md': 'old duplicate' });
	f.track('a.md', { fileId: 'other-canonical' });
	f.track('a (1).md', { dirty: true, syncState: 'conflict', fileId: 'id-a.md' });
	recoveryDrive(f, { 'a.md': 'desktop duplicate' });
	const plan = await f.engine.inspectPendingRecovery();
	assert.equal(plan.rows[0].ready, true);
	const result = await f.engine.restorePendingFromDrive(plan, ['a (1).md']);
	assert.equal(result.restored.length, 1);
	assert.equal(text(f.files.get('GDrive/a.md')), 'canonical note');
	assert.equal(text(f.files.get('GDrive/a (1).md')), 'desktop duplicate'); f.close();
});

test('full scan keeps known duplicate folder IDs even when ID ordering favors the empty folder', async () => {
	const f = await fixture({ 'GDrive/Photos/a.jpg': 'good image', 'GDrive/Photos (1)/a.jpg': '' });
	const hash = require('../src/content-md5.ts').md5Hex;
	f.index.setFolder('Photos', 'z-good-folder');
	f.index.setFolder('Photos (1)', 'a-empty-folder');
	f.track('Photos/a.jpg', { fileId: 'good-image', hydratedMd5: hash(bytes('good image')), remoteMd5: hash(bytes('good image')) });
	f.track('Photos (1)/a.jpg', { fileId: 'empty-image', hydrated: false, hydratedMd5: undefined });
	f.drive.listAll = async () => [
		{ id: 'a-empty-folder', name: 'Photos', mimeType: 'application/vnd.google-apps.folder', parents: ['root'] },
		{ id: 'z-good-folder', name: 'Photos', mimeType: 'application/vnd.google-apps.folder', parents: ['root'] },
		{ id: 'empty-image', name: 'a.jpg', mimeType: 'image/jpeg', parents: ['a-empty-folder'], size: '0', md5Checksum: hash(bytes('')) },
		{ id: 'good-image', name: 'a.jpg', mimeType: 'image/jpeg', parents: ['z-good-folder'], size: '10', md5Checksum: hash(bytes('good image')) },
	];
	await f.engine.fullScan();
	assert.equal(f.index.getFolderId('Photos'), 'z-good-folder');
	assert.equal(f.index.getFolderId('Photos (1)'), 'a-empty-folder');
	assert.equal(f.index.getFile('Photos/a.jpg').fileId, 'good-image');
	assert.equal(f.index.getFile('Photos/a.jpg').dirty, false);
	assert.equal(text(f.files.get('GDrive/Photos/a.jpg')), 'good image');
	assert.equal(f.index.pathById('z-good-folder'), 'Photos'); f.close();
});

test('a repeated change for a known duplicate folder preserves its ordinal alias', async () => {
	const f = await fixture({ 'GDrive/Photos/a.md': 'main', 'GDrive/Photos (1)/b.md': 'duplicate' });
	f.index.setFolder('Photos', 'main-folder'); f.index.setFolder('Photos (1)', 'other-folder');
	await f.engine.applyChange({ fileId: 'other-folder', file: { id: 'other-folder', name: 'Photos', parents: ['root'], mimeType: 'application/vnd.google-apps.folder' } });
	assert.equal(f.index.getFolderId('Photos'), 'main-folder');
	assert.equal(f.index.getFolderId('Photos (1)'), 'other-folder');
	assert.equal(text(f.files.get('GDrive/Photos (1)/b.md')), 'duplicate'); f.close();
});

test('a missing previously empty orphan is restored from Drive without discarding possible local edits', async () => {
	const f = await fixture();
	f.track('a.jpg', { dirty: true, hydrated: true, hydratedMd5: undefined, revision: 1, syncState: 'unknown', localSize: 0,
		localMd5: 'd41d8cd98f00b204e9800998ecf8427e' });
	f.track('edited.jpg', { dirty: true, hydratedMd5: undefined, revision: 2, syncState: 'unknown', localSize: 100 });
	const drive = recoveryDrive(f, { 'a.jpg': 'desktop image' });
	const plan = await f.engine.inspectPendingRecovery();
	assert.equal(plan.rows[0].action, 'restore-missing'); assert.equal(plan.rows[0].ready, true);
	assert.equal(plan.rows[1].ready, false);
	const result = await f.engine.restorePendingFromDrive(plan, ['a.jpg']);
	assert.deepEqual(result.restored, ['a.jpg']);
	assert.equal(text(f.files.get('GDrive/a.jpg')), 'desktop image');
	assert.equal(JSON.parse(f.disk.get(result.backup + '/0.json')).localMissing, true);
	assert.equal(f.index.getFile('a.jpg').dirty, false); assert.deepEqual(drive.writes, []); f.close();
});

test('a new local file appearing during missing-stub recovery is never overwritten', async () => {
	const f = await fixture();
	f.track('a.jpg', { dirty: true, hydratedMd5: undefined, revision: 1, syncState: 'unknown', localSize: 0,
		localMd5: 'd41d8cd98f00b204e9800998ecf8427e' });
	recoveryDrive(f, { 'a.jpg': 'desktop image' });
	const plan = await f.engine.inspectPendingRecovery();
	const write = f.app.vault.adapter.write;
	f.app.vault.adapter.write = async (p, value) => { await write(p, value); if (p.endsWith('/0.json')) f.put('GDrive/a.jpg', 'new content'); };
	const result = await f.engine.restorePendingFromDrive(plan, ['a.jpg']);
	assert.equal(result.restored.length, 0); assert.equal(text(f.files.get('GDrive/a.jpg')), 'new content'); f.close();
});

test('a unique same-parent same-content Drive file repairs a missing ID without uploading', async () => {
	const f = await fixture({ 'GDrive/a.md': 'same note' });
	f.track('a.md', { dirty: true, fileId: '', hydratedMd5: undefined });
	const drive = recoveryDrive(f, { 'a.md': 'same note' });
	f.drive.findChildrenByName = async (parent, name) => { assert.equal(parent, 'root'); assert.equal(name, 'a.md'); return [drive.metadata.get('id-a.md')]; };
	const plan = await f.engine.inspectPendingRecovery();
	assert.equal(plan.rows[0].action, 'link-drive');
	const result = await f.engine.restorePendingFromDrive(plan, ['a.md']);
	assert.equal(result.restored.length, 1); assert.equal(f.index.getFile('a.md').fileId, 'id-a.md');
	assert.equal(f.index.pathById('id-a.md'), 'a.md'); assert.deepEqual(drive.writes, []); f.close();
});

test('unlinked recovery refuses ambiguous matches and IDs already used by another local path', async () => {
	const f = await fixture({ 'GDrive/a.md': 'same note', 'GDrive/other.md': 'same note' });
	f.track('a.md', { dirty: true, fileId: '' });
	const drive = recoveryDrive(f, { 'a.md': 'same note' });
	f.drive.findChildrenByName = async () => [drive.metadata.get('id-a.md'), { ...drive.metadata.get('id-a.md'), id: 'second' }];
	assert.equal((await f.engine.inspectPendingRecovery()).rows[0].ready, false);
	f.track('other.md', { fileId: 'id-a.md' });
	f.drive.findChildrenByName = async () => [drive.metadata.get('id-a.md')];
	assert.equal((await f.engine.inspectPendingRecovery()).rows[0].ready, false); assert.deepEqual(drive.writes, []); f.close();
});

test('a uniquely named but unlinked empty or divergent conflict can be restored with both versions backed up', async () => {
	const f = await fixture({ 'GDrive/empty.md': '', 'GDrive/different.md': 'local edit' });
	try {
		for (const rel of ['empty.md', 'different.md']) f.track(rel, { fileId: '', dirty: true, syncState: 'conflict' });
		const drive = recoveryDrive(f, { 'empty.md': 'remote empty original', 'different.md': 'remote revision' });
		f.drive.findChildrenByName = async (_, name) => [...drive.metadata.values()].filter(meta => meta.name === name);
		const plan = await f.engine.inspectPendingRecovery();
		assert.ok(plan.rows.every(row => row.ready && row.action === 'link-drive'));
		const result = await f.engine.restorePendingFromDrive(plan, ['empty.md', 'different.md']);
		assert.deepEqual(result.restored, ['empty.md', 'different.md']);
		assert.equal(text(f.files.get('GDrive/empty.md')), 'remote empty original');
		assert.equal(text(f.files.get('GDrive/different.md')), 'remote revision');
		assert.equal(new TextDecoder().decode(f.disk.get(result.backup + '/1.local.bin')), 'local edit');
		assert.equal(f.index.dirtyPaths().length, 0); assert.deepEqual(drive.writes, []);
	} finally { f.close(); }
});

test('an unlinked Drive alias is retained locally with its backup and never creates another cloud file', async () => {
	const alias = 'a (Drive id-a).png';
	const { md5Hex } = require('../src/content-md5.ts');
	const f = await fixture({ 'GDrive/a.png': 'original', ['GDrive/' + alias]: 'local edit' });
	try {
		const drive = recoveryDrive(f, { 'a.png': 'original' });
		const meta = drive.metadata.get('id-a.png');
		meta.id = 'id-a';
		drive.metadata.set(meta.id, meta);
		f.drive.download = async () => bytes('original');
		f.track('a.png', { fileId: meta.id, hydratedMd5: md5Hex(bytes('original')) });
		f.track(alias, { fileId: '', dirty: true, syncState: 'conflict' });
		const plan = await f.engine.inspectPendingRecovery();
		assert.equal(plan.rows[0].action, 'retain-alias');
		const result = await f.engine.restorePendingFromDrive(plan, [alias]);
		assert.deepEqual(result.restored, [alias]);
		assert.equal(f.index.pathById(meta.id), 'a.png');
		assert.equal(f.index.getFile(alias).recoveryOnly, true);
		assert.equal(text(f.files.get('GDrive/' + alias)), 'local edit');
		assert.equal(new TextDecoder().decode(f.disk.get(result.backup + '/0.local.bin')), 'local edit');
		await f.app.vault.modifyBinary(f.files.get('GDrive/' + alias), bytes('another local edit'));
		assert.equal(f.index.getFile(alias).dirty, false); assert.deepEqual(drive.writes, []);
	} finally { f.close(); }
});

test('restoring empty Drive content requires current desktop evidence and explicit write opt-in', async () => {
	const f = await fixture({ 'GDrive/a.jpg': 'desktop verified image' });
	f.track('a.jpg', { dirty: true, syncState: 'conflict' });
	const contents = { 'a.jpg': '' }; const drive = recoveryDrive(f, contents);
	desktopReference(f, 'a.jpg', 'desktop verified image');
	const plan = await f.engine.inspectPendingRecovery();
	assert.equal(plan.rows[0].action, 'restore-empty-drive'); assert.equal(plan.rows[0].ready, true);
	await assert.rejects(f.engine.restorePendingFromDrive(plan, ['a.jpg']), /明示選択/);
	let uploads = 0;
	f.drive.upload = async p => {
		uploads++; assert.equal(p.fileId, 'id-a.jpg');
		assert.equal(p.ifMatchV2, '"recovery-version"');
		assert.equal(new TextDecoder().decode(f.disk.get([...f.disk.keys()].find(k => k.endsWith('/0.local.bin')))), 'desktop verified image');
		contents['a.jpg'] = new TextDecoder().decode(p.data);
		drive.metadata.get('id-a.jpg').size = String(p.data.byteLength);
		drive.metadata.get('id-a.jpg').md5Checksum = require('../src/content-md5.ts').md5Hex(p.data);
		return drive.metadata.get('id-a.jpg');
	};
	const result = await f.engine.restorePendingFromDrive(plan, ['a.jpg'], undefined, true);
	assert.equal(uploads, 1); assert.deepEqual(result.restored, ['a.jpg']);
	assert.equal(f.index.getFile('a.jpg').dirty, false);
	assert.equal(new TextDecoder().decode(f.disk.get(result.backup + '/0.drive.bin')), ''); f.close();
});

test('empty-Drive repair refuses a conditional write if the version cannot be verified', async () => {
	const f = await fixture({ 'GDrive/a.jpg': 'local image' });
	try {
		f.track('a.jpg', { dirty: true, syncState: 'conflict' });
		const drive = recoveryDrive(f, { 'a.jpg': '' }); desktopReference(f, 'a.jpg', 'local image');
		const plan = await f.engine.inspectPendingRecovery();
		f.drive.getConditionalFileVersion = async () => ({ etag: '"newer"', md5Checksum: 'changed' });
		const result = await f.engine.restorePendingFromDrive(plan, ['a.jpg'], undefined, true);
		assert.equal(result.restored.length, 0); assert.deepEqual(drive.writes, []);
		assert.equal(f.index.getFile('a.jpg').dirty, true);
		assert.equal(text(f.files.get('GDrive/a.jpg')), 'local image');
	} finally { f.close(); }
});

test('desktop reference mismatches and a nonempty remote cannot enable empty-Drive restoration', async () => {
	const f = await fixture({ 'GDrive/a.jpg': 'local image' });
	f.track('a.jpg', { dirty: true, syncState: 'conflict' });
	recoveryDrive(f, { 'a.jpg': '' });
	desktopReference(f, 'a.jpg', 'different desktop image');
	assert.equal((await f.engine.inspectPendingRecovery()).rows[0].ready, false);
	desktopReference(f, 'a.jpg', 'local image', { fileId: 'other-id' });
	assert.equal((await f.engine.inspectPendingRecovery()).rows[0].ready, false);
	desktopReference(f, 'a.jpg', 'local image', { remoteModifiedTime: 'old timestamp' });
	assert.equal((await f.engine.inspectPendingRecovery()).rows[0].ready, false); f.close();
});

test('backup verification failure prevents any empty-Drive upload', async () => {
	const f = await fixture({ 'GDrive/a.jpg': 'local image' });
	f.track('a.jpg', { dirty: true, syncState: 'conflict' });
	const drive = recoveryDrive(f, { 'a.jpg': '' }); desktopReference(f, 'a.jpg', 'local image');
	const plan = await f.engine.inspectPendingRecovery();
	const read = f.app.vault.adapter.readBinary;
	f.app.vault.adapter.readBinary = async p => p.endsWith('/0.local.bin') ? bytes('bad backup') : read(p);
	const result = await f.engine.restorePendingFromDrive(plan, ['a.jpg'], undefined, true);
	assert.equal(result.restored.length, 0); assert.deepEqual(drive.writes, []); f.close();
});

test('an uncertain empty-Drive upload is not retried, and a new diagnosis can acknowledge the completed bytes', async () => {
	const f = await fixture({ 'GDrive/a.jpg': 'local image' });
	f.track('a.jpg', { dirty: true, syncState: 'conflict' });
	const contents = { 'a.jpg': '' }; const drive = recoveryDrive(f, contents);
	desktopReference(f, 'a.jpg', 'local image');
	const plan = await f.engine.inspectPendingRecovery(); let uploads = 0;
	f.drive.upload = async p => {
		uploads++; contents['a.jpg'] = new TextDecoder().decode(p.data);
		drive.metadata.get('id-a.jpg').size = String(p.data.byteLength);
		drive.metadata.get('id-a.jpg').md5Checksum = require('../src/content-md5.ts').md5Hex(p.data);
		throw Error('write response lost');
	};
	const result = await f.engine.restorePendingFromDrive(plan, ['a.jpg'], undefined, true);
	assert.equal(result.restored.length, 0); assert.equal(uploads, 1); assert.equal(f.index.getFile('a.jpg').dirty, true);
	const next = await f.engine.inspectPendingRecovery(); assert.equal(next.rows[0].action, 'adopt-drive');
	const acknowledged = await f.engine.restorePendingFromDrive(next, ['a.jpg']);
	assert.equal(acknowledged.restored.length, 1); assert.equal(uploads, 1); f.close();
});

test('Drive name matching keeps its query parent-scoped, escaped and paginated', async () => {
	const { DriveClient } = require('../src/drive-client.ts');
	const client = new DriveClient({}); const queries = [];
	client.call = async params => {
		const query = new URL(params.url).searchParams; queries.push(query);
		return { json: query.has('pageToken') ? { files: [{ id: 'second' }] } : { files: [{ id: 'first' }], nextPageToken: 'page2' } };
	};
	const files = await client.findChildrenByName('folder', "a'b.md");
	assert.equal(files.length, 2); assert.equal(queries[0].get('q'), "'folder' in parents and name='a\\'b.md' and trashed=false");
	assert.equal(queries[1].get('pageToken'), 'page2');
});

test('equivalent timestamp spellings do not incorrectly reject verified desktop evidence', async () => {
	const f = await fixture({ 'GDrive/a.jpg': 'local image' });
	f.track('a.jpg', { dirty: true, syncState: 'conflict' });
	recoveryDrive(f, { 'a.jpg': '' });
	desktopReference(f, 'a.jpg', 'local image', { remoteModifiedTime: '2026-10-20T00:00:00.000Z' });
	assert.equal((await f.engine.inspectPendingRecovery()).rows[0].action, 'restore-empty-drive'); f.close();
});

test('a remote edit during repair preparation prevents the empty-Drive upload', async () => {
	const f = await fixture({ 'GDrive/a.jpg': 'local image' });
	f.track('a.jpg', { dirty: true, syncState: 'conflict' });
	const drive = recoveryDrive(f, { 'a.jpg': '' }); desktopReference(f, 'a.jpg', 'local image');
	const plan = await f.engine.inspectPendingRecovery();
	const write = f.app.vault.adapter.write;
	f.app.vault.adapter.write = async (p, value) => {
		await write(p, value);
		if (p.endsWith('.write-started.json')) Object.assign(drive.metadata.get('id-a.jpg'), { size: '7', md5Checksum: 'new-remote-data' });
	};
	const result = await f.engine.restorePendingFromDrive(plan, ['a.jpg'], undefined, true);
	assert.equal(result.restored.length, 0); assert.equal(result.skipped.length, 1);
	assert.deepEqual(drive.writes, []); assert.equal(text(f.files.get('GDrive/a.jpg')), 'local image'); f.close();
});

test('repair mode never trusts desktop evidence carried only in a stale or edited plan', async () => {
	const f = await fixture({ 'GDrive/a.jpg': 'local image' });
	f.track('a.jpg', { dirty: true, syncState: 'conflict' });
	const drive = recoveryDrive(f, { 'a.jpg': '' }); desktopReference(f, 'a.jpg', 'local image');
	const plan = await f.engine.inspectPendingRecovery();
	f.disk.delete('.obsidian/plugins/gdsync/desktop-reference.json');
	const result = await f.engine.restorePendingFromDrive(plan, ['a.jpg'], undefined, true);
	assert.equal(result.restored.length, 0); assert.deepEqual(drive.writes, []); f.close();
});

test('legacy space substitutions link a Drive slash-name and remain stable through changes and scans', async () => {
	const f = await fixture({ 'GDrive/UX UI.md': 'same note' });
	const md5 = require('../src/content-md5.ts').md5Hex(bytes('same note'));
	f.track('UX UI.md', { dirty: true, fileId: '', hydratedMd5: undefined });
	const meta = { id: 'raw-slash-name', name: 'UX/UI.md', mimeType: 'text/markdown', parents: ['root'], size: '9', md5Checksum: md5 };
	const originalGetMeta = f.drive.getMeta;
	f.drive.getMeta = async id => id === 'root' ? originalGetMeta(id) : { ...meta };
	f.drive.download = async () => bytes('same note');
	f.drive.findChildrenByName = async (parent, name, legacy) => { assert.equal(legacy, true); return [meta]; };
	const plan = await f.engine.inspectPendingRecovery();
	assert.equal(plan.rows[0].action, 'link-drive');
	assert.equal((await f.engine.restorePendingFromDrive(plan, ['UX UI.md'])).restored.length, 1);
	await f.engine.applyChange({ fileId: meta.id, file: meta });
	f.drive.listAll = async () => [meta]; await f.engine.fullScan();
	assert.equal(f.index.getFile('UX UI.md').fileId, meta.id);
	assert.equal(f.index.getFile('UX_UI.md'), undefined);
	assert.equal(text(f.files.get('GDrive/UX UI.md')), 'same note'); f.close();
});

test('legacy child lookup remains parent-scoped and filters names after collecting pages', async () => {
	const { DriveClient } = require('../src/drive-client.ts');
	const client = new DriveClient({});
	client.call = async params => {
		const query = new URL(params.url).searchParams;
		assert.equal(query.get('q'), "'folder' in parents and trashed=false");
		return { json: { files: [{ id: 'slash', name: 'UX/UI.md' }, { id: 'unrelated', name: 'elsewhere.md' }] } };
	};
	assert.deepEqual((await client.findChildrenByName('folder', 'UX UI.md', true)).map(item => item.id), ['slash']);
});

test('an unlinked note merges only an unused empty stub while preserving the original note object and bytes', async () => {
	const { f, drive, meta } = await duplicateNoteFixture(); const original = f.files.get('GDrive/UX UI.md');
	const plan = await f.engine.inspectPendingRecovery(); assert.equal(plan.rows[0].action, 'merge-stub');
	const result = await f.engine.restorePendingFromDrive(plan, ['UX UI.md']);
	assert.deepEqual(result.restored, ['UX UI.md']);
	assert.equal(f.files.get('GDrive/UX UI.md'), original); assert.equal(text(original), 'same note');
	assert.equal(f.files.has('GDrive/UX_UI.md'), false); assert.equal(f.index.getFile('UX_UI.md'), undefined);
	assert.equal(f.index.pathById(meta.id), 'UX UI.md'); assert.equal(f.index.getFile('UX UI.md').dirty, false);
	assert.equal(f.disk.get(result.backup + '/0.duplicate.bin').byteLength, 0);
	assert.equal(JSON.parse(f.disk.get(result.backup + '/0.duplicate.json')).entry.fileId, meta.id);
	assert.deepEqual(drive.writes, []); f.close();
});

test('a hydrated verified alias can be retained while an empty canonical conflict is restored', async () => {
	const hash = require('../src/content-md5.ts').md5Hex;
	const f = await fixture({ 'GDrive/a.md': '', 'GDrive/a (Drive id-a).md': 'remote version' });
	try {
		const drive = recoveryDrive(f, { 'a.md': 'remote version' });
		const meta = drive.metadata.get('id-a.md'); meta.id = 'id-a'; drive.metadata.set(meta.id, meta);
		f.drive.download = async () => bytes('remote version');
		f.drive.findChildrenByName = async (_, name) => name === 'a.md' ? [meta] : [];
		f.track('a.md', { fileId: '', dirty: true, syncState: 'conflict' });
		f.track('a (Drive id-a).md', { fileId: meta.id, hydratedMd5: hash(bytes('remote version')), remoteMd5: meta.md5Checksum });
		const plan = await f.engine.inspectPendingRecovery();
		assert.equal(plan.rows[0].action, 'merge-stub'); assert.equal(plan.rows[0].duplicateStub.retained, true);
		const result = await f.engine.restorePendingFromDrive(plan, ['a.md']);
		assert.deepEqual(result.restored, ['a.md']);
		assert.equal(f.index.pathById(meta.id), 'a.md');
		assert.equal(f.index.getFile('a (Drive id-a).md').recoveryOnly, true);
		assert.equal(text(f.files.get('GDrive/a.md')), 'remote version');
		assert.equal(text(f.files.get('GDrive/a (Drive id-a).md')), 'remote version');
		assert.equal(new TextDecoder().decode(f.disk.get(result.backup + '/0.duplicate.bin')), 'remote version');
		assert.deepEqual(drive.writes, []);
	} finally { f.close(); }
});

test('a referenced, open or nonempty registered stub cannot be merged', async () => {
	const { f } = await duplicateNoteFixture();
	f.app.metadataCache.resolvedLinks = { 'another.md': { 'GDrive/UX_UI.md': 1 } };
	assert.equal((await f.engine.inspectPendingRecovery()).rows[0].ready, false);
	f.app.metadataCache.resolvedLinks = {};
	f.engine.isFileOpenPublic = () => true;
	assert.equal((await f.engine.inspectPendingRecovery()).rows[0].ready, false);
	f.engine.isFileOpenPublic = () => false;
	f.put('GDrive/UX_UI.md', 'other content');
	assert.equal((await f.engine.inspectPendingRecovery()).rows[0].ready, false); f.close();
});

test('editing a duplicate stub during backup prevents its removal and preserves both notes', async () => {
	const { f, drive } = await duplicateNoteFixture();
	const plan = await f.engine.inspectPendingRecovery(); const write = f.app.vault.adapter.write;
	f.app.vault.adapter.write = async (p, data) => {
		await write(p, data);
		if (p.endsWith('.duplicate.json')) await f.app.vault.modifyBinary(f.files.get('GDrive/UX_UI.md'), bytes('new edit'));
	};
	const result = await f.engine.restorePendingFromDrive(plan, ['UX UI.md']);
	assert.equal(result.restored.length, 0); assert.equal(text(f.files.get('GDrive/UX_UI.md')), 'new edit');
	assert.equal(text(f.files.get('GDrive/UX UI.md')), 'same note'); assert.deepEqual(drive.writes, []); f.close();
});

test('a failed merge checkpoint restores both ID bindings and can be safely resumed with the original note intact', async () => {
	const { f, meta } = await duplicateNoteFixture();
	const plan = await f.engine.inspectPendingRecovery(); const write = f.app.vault.adapter.write;
	f.app.vault.adapter.write = async (p, data) => { if (p === '.obsidian/plugins/gdsync/index.json') throw Error('disk full'); await write(p, data); };
	const result = await f.engine.restorePendingFromDrive(plan, ['UX UI.md']);
	assert.equal(result.restored.length, 0);
	assert.equal(f.index.pathById(meta.id), 'UX_UI.md'); assert.equal(f.index.getFile('UX UI.md').fileId, '');
	assert.equal(text(f.files.get('GDrive/UX UI.md')), 'same note');
	f.app.vault.adapter.write = write;
	const retry = await f.engine.inspectPendingRecovery();
	assert.equal(retry.rows[0].action, 'merge-stub');
	assert.equal((await f.engine.restorePendingFromDrive(retry, ['UX UI.md'])).restored.length, 1);
	assert.equal(f.index.pathById(meta.id), 'UX UI.md'); f.close();
});

test('inactive reasons distinguish desktop settings, initialization, migration and target mismatch', () => {
	const settings = { ...DEFAULT_SETTINGS, tokens: {}, rootFolderId: 'root' };
	const index = { rootFolderId: 'root', mountBase: 'GDrive' };
	const reason = (s = settings, d = index, ready = true, migrating = false, mobile = false, error = '') =>
		syncInactiveReason(s, d, ready, migrating, mobile, 'GDrive', error);
	assert.match(reason(), /Desktop sync is disabled/);
	assert.equal(reason({ ...settings, enableOnDesktop: true }), null);
	assert.equal(reason(settings, index, true, false, true), null);
	assert.match(reason(settings, index, false, false, false, 'checkpoint failed'), /Initialization failed: checkpoint failed/);
	assert.match(reason(settings, index, false), /Initialization is not complete/);
	assert.match(reason(settings, index, true, true), /migration/i);
	assert.match(reason({ ...settings, tokens: null }), /authentication/);
	assert.match(reason({ ...settings, rootFolderId: '' }), /Select/);
	assert.match(reason({ ...settings, baseFolder: '' }), /subfolder/);
	assert.match(reason(settings, { ...index, mountBase: '' }), /target/i);
	assert.match(reason(settings, { ...index, rootFolderId: 'other' }), /target/i);
});

test('disabled desktop sync and migration report the actionable reason without touching files', async () => {
	const f = await fixture({ 'GDrive/a.md': 'correct local content' });
	f.track('a.md');
	const before = JSON.stringify(f.index.data);
	obsidian.Platform.isMobile = false;
	try {
		await f.engine.syncNow({ notify: true });
		assert.match(f.engine.getDiagnostics().join('\n'), /Desktop sync is disabled/);
		await assert.rejects(f.engine.migrateToRoot(), /Desktop sync is disabled/);
		assert.equal(text(f.files.get('GDrive/a.md')), 'correct local content');
		assert.equal(JSON.stringify(f.index.data), before);
		assert.equal(f.disk.has('.obsidian/plugins/gdsync/mount-migration.json'), false);
	} finally { obsidian.Platform.isMobile = true; f.close(); }
});

test('pending migration cannot resume with an uninitialized index', async () => {
	const f = await fixture({ 'GDrive/a.md': 'correct local content' });
	f.index.ready = false;
	f.engine.migrating = true;
	f.disk.set('.obsidian/plugins/gdsync/mount-migration.json', JSON.stringify({ version: 1, phase: 'moving', rootId: 'root', files: [], folders: [] }));
	const before = JSON.stringify(f.index.data);
	await assert.rejects(f.engine.migrateToRoot(), /Initialization/);
	assert.equal(JSON.stringify(f.index.data), before);
	assert.equal(text(f.files.get('GDrive/a.md')), 'correct local content');
	assert.equal(f.settings.mountMode, 'subfolder'); f.close();
});

test('target changes distinguish failed initialization from indexed folders and pending work', async () => {
	const f = await fixture(); const before = JSON.stringify(f.index.data);
	assert.equal(f.engine.canChangeTarget(), true);
	f.index.ready = false;
	assert.match(f.engine.targetChangeBlockReason(), /Initialization/);
	assert.equal(f.engine.canChangeTarget(), false);
	f.index.ready = true;
	f.index.data.folders.A = 'folder-id';
	assert.match(f.engine.targetChangeBlockReason(), /0 indexed files, 1 folders/);
	assert.equal(f.engine.canChangeTarget(), false);
	delete f.index.data.folders.A;
	f.index.data.incoming = [remoteChange()];
	assert.match(f.engine.targetChangeBlockReason(), /1 incoming changes/);
	f.index.data.incoming = [];
	f.index.data.pendingOps = [{ type: 'trash', fileId: 'remote-a' }];
	assert.match(f.engine.targetChangeBlockReason(), /1 pending operations/);
	f.index.data.pendingOps = [];
	f.engine.migrating = true;
	assert.match(f.engine.targetChangeBlockReason(), /migration/i);
	f.engine.migrating = false;
	f.engine.syncing = true;
	assert.match(f.engine.targetChangeBlockReason(), /already running/i);
	f.engine.syncing = false;
	// Reading the reason never clears the original registrations or queues.
	f.index.data.incoming = undefined;
	assert.equal(JSON.stringify(f.index.data), before); f.close();
});

test('folder-only checkpoint can switch to root without resetting Drive identities or touching files', async () => {
	const f = await fixture({ 'Notes/a.md': 'correct contents' });
	for (let i = 0; i < 24; i++) f.index.data.folders['folder-' + i] = 'drive-folder-' + i;
	const folders = JSON.stringify(f.index.data.folders);
	f.index.data.folderCreationIds = { 'folder-0': 'reserved-id' };
	let writes = 0;
	f.drive.upload = async () => { writes++; throw Error('Unexpected remote write'); };
	f.drive.patchMeta = f.drive.trash = f.drive.createFolder = f.drive.upload;
	assert.equal(f.engine.canChangeTarget(), false); // A different Drive root stays locked.
	assert.equal(f.engine.mountChangeBlockReason('vaultRoot', 'GDrive'), null);
	await f.engine.changeMount('vaultRoot', 'GDrive');
	assert.equal(f.settings.mountMode, 'vaultRoot'); assert.equal(f.index.data.mountBase, '');
	assert.equal(f.index.data.rootFolderId, 'root'); assert.equal(f.settings.rootFolderId, 'root');
	assert.equal(JSON.stringify(f.index.data.folders), folders);
	assert.equal(f.index.data.folderCreationIds['folder-0'], 'reserved-id');
	assert.equal(f.index.data.changesPageToken, null);
	assert.equal(text(f.files.get('Notes/a.md')), 'correct contents');
	assert.equal(writes, 0); assert.equal(Object.keys(f.index.data.files).length, 0);
	const checkpoint = JSON.parse(f.disk.get('.obsidian/plugins/gdsync/index.json'));
	assert.equal(checkpoint.mountBase, ''); assert.deepEqual(checkpoint.folders, f.index.data.folders);
	f.close();
});

test('wrong Drive root can be corrected with folder-only records after a verified local backup', async () => {
	const f = await fixture({ 'a.md': 'correct vault contents' });
	for (let i = 0; i < 24; i++) f.index.data.folders['folder-' + i] = 'old-drive-id-' + i;
	f.index.data.folderCreationIds = { Notes: 'old-creation-id' };
	const before = JSON.stringify(f.index.data);
	let writes = 0;
	f.drive.upload = f.drive.patchMeta = f.drive.trash = f.drive.createFolder = async () => { writes++; throw Error('No Drive writes'); };
	f.drive.getMeta = async id => ({ id, name: 'Correct vault', mimeType: 'application/vnd.google-apps.folder' });
	await f.engine.changeDriveFolder('correct-root');
	assert.equal(f.settings.rootFolderId, 'correct-root'); assert.equal(f.settings.rootFolderName, 'Correct vault');
	assert.equal(f.index.data.rootFolderId, 'correct-root'); assert.equal(f.index.data.mountBase, 'GDrive');
	assert.deepEqual(f.index.data.folders, {}); assert.equal(f.index.data.folderCreationIds, undefined);
	assert.equal(f.index.data.changesPageToken, null); assert.equal(text(f.files.get('a.md')), 'correct vault contents');
	assert.equal(writes, 0);
	const backupPath = [...f.disk.keys()].find(p => p.startsWith('.obsidian/plugins/gdsync/target-change-backup/') && p.endsWith('.json'));
	const backup = JSON.parse(f.disk.get(backupPath));
	assert.equal(JSON.stringify(backup.index), before); assert.equal(backup.settings.rootFolderId, 'root');
	assert.equal('tokens' in backup.settings, false); assert.equal('clientSecret' in backup.settings, false);
	assert.equal(f.engine.canChangeTarget(), true); f.close();
});

test('Drive root correction refuses inaccessible folders, unsafe state and failed backup without clearing anything', async () => {
	for (const failure of ['inaccessible', 'file', 'trashed', 'backup', 'verify', 'registered', 'incoming', 'pending', 'migration', 'initialization', 'race']) {
		const f = await fixture({ 'a.md': 'correct vault contents' }); f.index.data.folders.Notes = 'old-notes';
		if (failure === 'registered') f.track('a.md');
		if (failure === 'incoming') f.index.data.incoming = [remoteChange()];
		if (failure === 'pending') f.index.data.pendingOps.push({ kind: 'trashRemote', fileId: 'remote' });
		if (failure === 'migration') f.engine.migrating = true;
		if (failure === 'initialization') f.index.ready = false;
		f.drive.getMeta = async id => {
			if (failure === 'inaccessible') throw Error('404 inaccessible');
			if (failure === 'race') { f.index.data.incoming = [remoteChange()]; }
			return { id, name: 'Correct vault', mimeType: failure === 'file' ? 'text/plain' : 'application/vnd.google-apps.folder', trashed: failure === 'trashed' };
		};
		const adapter = f.app.vault.adapter; const write = adapter.write; const read = adapter.read;
		adapter.write = async (p, value) => { if (failure === 'backup' && p.includes('target-change-backup/')) throw Error('disk full'); return write(p, value); };
		adapter.read = async p => failure === 'verify' && p.includes('target-change-backup/') ? 'damaged' : read(p);
		const before = JSON.stringify(f.index.data);
		await assert.rejects(f.engine.changeDriveFolder('correct-root'));
		assert.equal(f.settings.rootFolderId, 'root'); assert.equal(f.index.data.rootFolderId, 'root');
		assert.equal(f.index.data.folders.Notes, 'old-notes'); assert.equal(text(f.files.get('a.md')), 'correct vault contents');
		if (failure !== 'race') assert.equal(JSON.stringify(f.index.data), before);
		else assert.equal(f.index.data.incoming.length, 1);
		f.close();
	}
});

test('failed target checkpoint writes stop sync until reload and retain the old-target backup', async () => {
	const f = await fixture(); f.index.data.folders.Notes = 'old-notes';
	const write = f.app.vault.adapter.write;
	f.app.vault.adapter.write = async (p, value) => { if (p.endsWith('index.json.tmp')) throw Error('disk full'); return write(p, value); };
	await assert.rejects(f.engine.changeDriveFolder('correct-root'), /disk full/);
	assert.equal(f.index.ready, false); assert.equal(f.plugin.isActive(), false);
	assert.ok([...f.disk.keys()].some(p => p.includes('target-change-backup/') && p.endsWith('.json'))); f.close();
});

test('a bad root fails validation before indexing local root files', async () => {
	const { ApiError } = require('../src/drive-client.ts');
	const f = await fixture({ 'a.md': 'correct vault contents' }, 'vaultRoot');
	f.index.data.changesPageToken = null;
	f.drive.getMeta = async () => { throw new ApiError(404, 'inaccessible root'); };
	await f.engine.syncNow();
	assert.equal(Object.keys(f.index.data.files).length, 0);
	assert.equal(text(f.files.get('a.md')), 'correct vault contents'); f.close();
});

test('wrong-root correction then root-layout sync adopts the existing nested Drive file', async () => {
	const { md5Hex } = require('../src/content-md5.ts');
	const f = await fixture({ 'Notes/a.md': 'correct contents' });
	for (let i = 0; i < 24; i++) f.index.data.folders['old-' + i] = 'old-drive-' + i;
	const meta = { id: 'existing-note', name: 'a.md', mimeType: 'text/markdown', parents: ['correct-notes'], size: '16', md5Checksum: md5Hex(bytes('correct contents')) };
	f.drive.getMeta = async id => id === 'correct-root' ? { id, name: 'Correct vault', mimeType: 'application/vnd.google-apps.folder' } : meta;
	f.drive.listAll = async () => [meta, { id: 'correct-notes', name: 'Notes', mimeType: 'application/vnd.google-apps.folder', parents: ['correct-root'] }];
	let writes = 0;
	f.drive.upload = f.drive.createFolder = f.drive.patchMeta = f.drive.trash = async () => { writes++; throw Error('No duplicate writes'); };
	await f.engine.changeDriveFolder('correct-root');
	await f.engine.changeMount('vaultRoot', 'GDrive');
	await f.engine.syncNow();
	assert.equal(f.index.data.rootFolderId, 'correct-root'); assert.equal(f.index.data.mountBase, '');
	assert.equal(f.index.data.folders.Notes, 'correct-notes');
	assert.equal(f.index.getFile('Notes/a.md').fileId, 'existing-note');
	assert.equal(f.index.getFile('Notes/a.md').dirty, false); assert.equal(writes, 0);
	assert.ok(f.status.getSnapshot().lastSuccessAt);
	assert.equal(text(f.files.get('Notes/a.md')), 'correct contents'); f.close();
});

test('layout changes retain locks for old mirror contents, registered files and pending work', async () => {
	for (const initial of [{ 'GDrive/a.md': 'unsent' }, { 'GDrive/a.md': '' }]) {
		const f = await fixture(initial); f.index.data.folders.Notes = 'remote-notes';
		await assert.rejects(f.engine.changeMount('vaultRoot', 'GDrive'), /Files remain/);
		assert.equal(f.settings.mountMode, 'subfolder'); assert.equal(f.index.data.mountBase, 'GDrive'); f.close();
	}
	for (const state of ['registered', 'pending', 'incoming', 'migration', 'initialization', 'mismatch', 'collision']) {
		const f = await fixture({ 'a.md': 'correct contents' }); f.index.data.folders.Notes = 'remote-notes';
		if (state === 'registered') f.track('missing.md');
		if (state === 'pending') f.index.data.pendingOps.push({ type: 'trash', fileId: 'remote' });
		if (state === 'incoming') f.index.data.incoming = [remoteChange()];
		if (state === 'migration') f.engine.migrating = true;
		if (state === 'initialization') f.index.ready = false;
		if (state === 'mismatch') f.index.data.rootFolderId = 'other';
		if (state === 'collision') f.put('Notes', 'file occupying folder destination');
		const before = JSON.stringify(f.index.data);
		await assert.rejects(f.engine.changeMount('vaultRoot', 'GDrive'));
		assert.equal(JSON.stringify(f.index.data), before);
		assert.equal(f.settings.mountMode, 'subfolder'); assert.equal(text(f.files.get('a.md')), 'correct contents'); f.close();
	}
});

test('initial scan includes nested Drive folders and excludes native documents', async () => {
	const f = await fixture({}, 'vaultRoot');
	try {
		const mimeType = 'application/vnd.google-apps.folder';
		f.drive.getMeta = async () => ({ id: 'root', mimeType });
		f.drive.getStartPageToken = async () => 'start';
		f.drive.listAll = async () => [
			remoteChange('top.md').file,
			{ id: 'p', name: 'Notes', parents: ['root'], mimeType },
			{ id: 'q', name: '2026', parents: ['p'], mimeType },
			remoteChange('inside.md', { parents: ['q'] }).file,
			remoteChange('doc', { parents: ['q'], mimeType: 'application/vnd.google-apps.document' }).file,
		];
		await f.engine.fullScan();
		assert.ok(f.files.has('top.md'));
		assert.ok(f.files.has('Notes/2026/inside.md'));
		assert.equal(f.index.getFile('Notes/2026/inside.md').hydrated, false);
		assert.equal(f.files.has('Notes/2026/doc'), false);
	} finally { f.close(); }
});

test('upgrade repairs an incomplete index before any upload even when a missing note has no recent changes', async () => {
	const { md5Hex } = require('../src/content-md5.ts');
	const rel = '取材メモ/2026/過去の取材メモ.md';
	const body = 'archived note body';
	const f = await fixture({ 'local.md': 'existing local note' }, 'vaultRoot');
	try {
		f.index.data.inventoryVersion = undefined;
		f.track('local.md', { dirty: true, fileId: '', hydratedMd5: undefined });
		const folder = 'application/vnd.google-apps.folder';
		const remote = { ...remoteChange('過去の取材メモ.md').file, parents: ['year'], size: String(bytes(body).byteLength), md5Checksum: md5Hex(bytes(body)) };
		const existing = { ...remoteChange('local.md').file, size: String(bytes('existing local note').byteLength), md5Checksum: md5Hex(bytes('existing local note')) };
		let scans = 0, writes = 0;
		f.drive.listAll = async (_, __, root) => {
			assert.equal(root, 'root'); scans++;
			return [existing, remote, { id: 'notes', name: '取材メモ', parents: ['root'], mimeType: folder },
				{ id: 'year', name: '2026', parents: ['notes'], mimeType: folder }];
		};
		f.drive.download = async () => bytes(body);
		f.drive.upload = async () => { writes++; throw Error('Unexpected upload'); };
		await f.engine.performUpload('local.md');
		assert.equal(writes, 0);
		await f.engine.syncNow();
		assert.equal(scans, 1); assert.equal(writes, 0);
		assert.equal(f.index.getFile('local.md').fileId, existing.id);
		assert.equal(f.index.getFile(rel).fileId, remote.id);
		assert.equal(f.index.data.inventoryFileCount, 2);
		await f.engine.onFileOpen(f.files.get(rel));
		assert.equal(text(f.files.get(rel)), body);
		await f.engine.syncNow(); assert.equal(scans, 1);
	} finally { f.close(); }
});

test('ordinary synchronization restores a missing clean indexed stub but holds missing unsent content', async () => {
	const f = await fixture({}, 'vaultRoot');
	try {
		const body = 'remote body'; const { md5Hex } = require('../src/content-md5.ts');
		const meta = { ...remoteChange('missing.md').file, md5Checksum: md5Hex(bytes(body)), size: String(bytes(body).byteLength) };
		f.track('missing.md', { fileId: meta.id });
		f.track('unsent.md', { fileId: 'unsent', dirty: true });
		f.drive.getMeta = async id => { assert.equal(id, meta.id); return meta; };
		f.drive.download = async () => bytes(body);
		f.drive.upload = async () => { throw Error('Unexpected upload'); };
		await f.engine.syncNow();
		assert.equal(f.index.getFile('missing.md').hydrated, false);
		assert.ok(f.files.has('missing.md'));
		assert.equal(f.files.has('unsent.md'), false); assert.equal(f.index.getFile('unsent.md').dirty, true);
		assert.match(f.engine.getDiagnostics().join('\n'), /unsent\.md.*missing/);
		await f.engine.onFileOpen(f.files.get('missing.md')); assert.equal(text(f.files.get('missing.md')), body);
	} finally { f.close(); }
});

test('a full inventory never detaches a dirty file or deletes clean cached data just because an ID is absent', async () => {
	const f = await fixture({ 'a.md': 'unsent', 'b.md': 'cached' }, 'vaultRoot');
	try {
		f.track('a.md', { dirty: true });
		f.track('b.md', { hydratedMd5: require('../src/content-md5.ts').md5Hex(bytes('cached')) });
		f.index.data.inventoryVersion = undefined;
		f.drive.listAll = async () => [];
		f.drive.getMeta = async id => id === 'root' ? { id, mimeType: 'application/vnd.google-apps.folder' } : { id, trashed: false };
		f.drive.upload = async () => { throw Error('Unexpected upload'); };
		await f.engine.fullScan();
		assert.deepEqual(f.index.data.inventoryUnverified.sort(), ['a.md', 'b.md']);
		assert.equal(f.index.getFile('a.md').fileId, 'id-a.md');
		assert.equal(f.index.getFile('a.md').syncState, 'conflict');
		assert.equal(f.index.getFile('b.md').fileId, 'id-b.md');
		assert.equal(text(f.files.get('a.md')), 'unsent'); assert.equal(text(f.files.get('b.md')), 'cached');
	} finally { f.close(); }
});

test('Drive inventory visits subtree parent batches and refuses an incomplete search', async () => {
	const { DriveClient, FOLDER_MIME } = require('../src/drive-client.ts');
	const client = new DriveClient({}); const queries = [];
	let incomplete = false;
	client.call = async p => {
		const params = new URL(p.url).searchParams; const query = params.get('q'); queries.push(query);
		assert.ok(params.get('fields').includes('incompleteSearch'));
		if (incomplete) return { json: { incompleteSearch: true, files: [] } };
		if (query.includes("'root' in parents")) return { json: { files: [
			{ id: 'one', name: 'One', mimeType: FOLDER_MIME, parents: ['root'] },
			{ id: 'hidden', name: '.obsidian', mimeType: FOLDER_MIME, parents: ['root'] },
		] } };
		if (query.includes("'one' in parents")) return { json: { files: [{ id: 'two', name: 'Two', mimeType: FOLDER_MIME, parents: ['one'] }] } };
		assert.ok(query.includes("'two' in parents")); return { json: { files: [remoteChange('nested.md', { parents: ['two'] }).file] } };
	};
	assert.equal((await client.listAll(undefined, undefined, 'root')).length, 4);
	assert.equal(queries.length, 3); assert.ok(queries.every(query => !query.includes("'hidden' in parents")));
	incomplete = true;
	await assert.rejects(client.listAll(undefined, undefined, 'root'), /incomplete file inventory/);
});

test('first sync after folder-only remount scans and adopts identical root files without duplicates', async () => {
	const { md5Hex } = require('../src/content-md5.ts');
	const f = await fixture({ 'Notes/a.md': 'correct contents' }); f.index.data.folders.Notes = 'remote-notes';
	let scans = 0, uploads = 0;
	const meta = { id: 'existing-a', name: 'a.md', mimeType: 'text/markdown', parents: ['remote-notes'], size: '16', md5Checksum: md5Hex(bytes('correct contents')) };
	f.drive.listAll = async () => { scans++; return [meta,
		{ id: 'remote-notes', name: 'Notes', mimeType: 'application/vnd.google-apps.folder', parents: ['root'] },
		{ id: 'google-doc', name: 'Native document', mimeType: 'application/vnd.google-apps.document', parents: ['remote-notes'] }]; };
	f.drive.getMeta = async id => id === 'root' ? { id, mimeType: 'application/vnd.google-apps.folder' } : meta;
	f.drive.upload = async () => { uploads++; throw Error('Must not create duplicate'); };
	await f.engine.changeMount('vaultRoot', 'GDrive');
	await f.engine.syncNow();
	assert.equal(scans, 1); assert.equal(uploads, 0);
	assert.equal(f.index.getFile('Notes/a.md').fileId, 'existing-a');
	assert.equal(f.index.getFile('Notes/a.md').dirty, false);
	assert.equal(f.index.data.folders.Notes, 'remote-notes');
	assert.equal(f.index.getFile('Notes/Native document'), undefined);
	assert.equal(text(f.files.get('Notes/a.md')), 'correct contents'); f.close();
});

test('root and subfolder paths reject traversal; connection codes do not remount existing targets', () => {
	assert.equal(paths.vaultPath('', 'A/image.png'), 'A/image.png');
	assert.equal(paths.relativePath('GDrive', 'GDrive/A.md'), 'A.md');
	assert.equal(paths.relativePath('GDrive', 'GDriveOther/A.md'), null);
	assert.throws(() => paths.vaultPath('', '../.obsidian/data.json'));
	assert.equal(paths.protectedPath('.obsidian-x/a', '.obsidian-x'), true);
	const target = { ...DEFAULT_SETTINGS, rootFolderId: 'existing' };
	applySharedSettings(target, { rootFolderId: 'other', baseFolder: 'other' });
	assert.equal(target.rootFolderId, 'existing'); assert.equal(target.baseFolder, 'GDrive');
});

test('first sync keeps the actual scan failure instead of replacing it with not-ready', async () => {
	const { ApiError, NetworkError } = require('../src/drive-client.ts');
	for (const error of [new ApiError(403, 'Drive access denied'), new NetworkError('connection timed out'), new Error('token refresh failed')]) {
		const f = await fixture({ 'a.md': 'correct vault-root content' });
		f.index.data.changesPageToken = null;
		let writes = 0;
		f.drive.getMeta = async () => { throw error; };
		f.drive.upload = async () => { writes++; throw Error('Must not upload'); };
		await f.engine.syncNow({ notify: true });
		assert.ok(f.engine.getDiagnostics().some(line => line.includes(error.message)));
		assert.ok(!f.engine.getDiagnostics().some(line => line.includes('not initialized')));
		assert.equal(f.index.data.changesPageToken, null);
		assert.equal(Object.keys(f.index.data.files).length, 0);
		assert.equal(text(f.files.get('a.md')), 'correct vault-root content');
		assert.equal(writes, 0); assert.equal(f.status.getSnapshot().lastSuccessAt, undefined);
		assert.equal(f.engine.isBusy(), false); f.close();
	}
});

test('invalid Drive root and standalone scan failures remain visible in diagnostics', async () => {
	const { ApiError } = require('../src/drive-client.ts');
	for (const invalid of ['missing', 'file', 'trashed']) {
		const f = await fixture(); f.index.data.changesPageToken = null;
		f.drive.getMeta = async () => {
			if (invalid === 'missing') throw new ApiError(404, 'not found');
			return { id: 'root', mimeType: invalid === 'file' ? 'text/plain' : 'application/vnd.google-apps.folder', trashed: invalid === 'trashed' };
		};
		await f.engine.syncNow();
		assert.match(f.engine.getDiagnostics().join('\n'), invalid === 'missing' ? /not found|does not exist/ : /not a valid Drive folder/);
		assert.equal(f.status.getSnapshot().lastSuccessAt, undefined); f.close();
	}
	const f = await fixture();
	f.drive.listAll = async () => { throw Error('listing failed'); };
	await f.engine.fullScan();
	assert.match(f.engine.getDiagnostics().join('\n'), /listing failed/); f.close();
});

test('legacy empty orphan is backed up and restored from Drive without uploading an empty duplicate', async () => {
	const f = await fixture({ 'GDrive/a.md': '' }); legacyEmpty(f, 'a.md');
	const change = remoteChange(); let uploads = 0;
	f.drive.upload = async () => { uploads++; throw Error('Must not send'); };
	f.drive.listChanges = async () => ({ changes: [change], newStartPageToken: 'next' });
	await f.engine.syncNow({ notify: true });
	assert.equal(text(f.files.get('GDrive/a.md')), 'remote');
	assert.equal(f.index.getFile('a.md').fileId, change.fileId);
	assert.equal(f.index.dirtyPaths().length, 0); assert.equal(f.index.data.incoming.length, 0);
	assert.equal(uploads, 0); assert.ok(f.status.getSnapshot().lastSuccessAt);
	const backup = JSON.parse(f.disk.get('.obsidian/plugins/gdsync/stub-recovery/remote-a_md.json'));
	assert.equal(backup.entry.fileId, ''); assert.equal(backup.entry.dirty, true);
	assert.equal(f.disk.get('.obsidian/plugins/gdsync/stub-recovery/remote-a_md.bin').byteLength, 0); f.close();
});

test('a differing unlinked local file is held while Drive is received under an alias', async () => {
	for (const [data, localOrigin] of [['', true], ['user content', false]]) {
		const f = await fixture({ 'GDrive/a.md': data }); const e = legacyEmpty(f, 'a.md'); e.localOrigin = localOrigin;
		const change = remoteChange();
		let uploads = 0;
		f.drive.upload = async () => { uploads++; throw new Error('Must not send unlinked bytes'); };
		f.drive.listChanges = async () => ({ changes: [change], newStartPageToken: 'next' });
		try {
			await f.engine.syncNow();
			assert.equal(text(f.files.get('GDrive/a.md')), data);
			assert.equal(e.fileId, '');
			assert.equal(e.syncState, 'conflict');
			assert.equal(e.dirty, true);
			assert.equal(f.index.data.incoming.length, 0);
			assert.ok(f.index.pathById(change.fileId).startsWith('a (Drive '));
			assert.equal(uploads, 0);
		} finally {
			f.close();
		}
	}
});

test('a matching unlinked local file is bound in place without sending or downloading bytes', async () => {
	const content = 'same bytes';
	const f = await fixture({ 'GDrive/a.md': content });
	const { md5Hex } = require('../src/content-md5.ts');
	const change = remoteChange('a.md', { size: String(content.length), md5Checksum: md5Hex(bytes(content)) });
	const file = f.files.get('GDrive/a.md');
	let transfers = 0;
	f.drive.download = f.drive.upload = async () => { transfers++; throw new Error('Unexpected file transfer'); };
	f.drive.listChanges = async () => ({ changes: [change], newStartPageToken: 'next' });
	try {
		await f.engine.syncNow();
		assert.equal(f.index.pathById(change.fileId), 'a.md');
		assert.equal(f.index.getFile('a.md').dirty, false);
		assert.equal(f.index.data.incoming.length, 0);
		assert.equal(f.files.get('GDrive/a.md'), file);
		assert.equal(transfers, 0);
	} finally {
		f.close();
	}
});

test('recovery refuses to mutate identity when its backup fails', async () => {
	const f = await fixture({ 'GDrive/a.md': '' }); const e = legacyEmpty(f, 'a.md');
	f.app.vault.adapter.writeBinary = async () => { throw Error('disk full'); };
	await assert.rejects(f.engine.applyChange(remoteChange()), /disk full/);
	assert.equal(e.fileId, ''); assert.equal(e.dirty, true); assert.equal(text(f.files.get('GDrive/a.md')), ''); f.close();
});

test('recovery keeps edits arriving during download and retains the incoming change', async () => {
	const f = await fixture({ 'GDrive/a.md': '' }); const e = legacyEmpty(f, 'a.md');
	f.drive.listChanges = async () => ({ changes: [remoteChange()], newStartPageToken: 'next' });
	f.drive.download = async () => { await f.app.vault.modifyBinary(f.files.get('GDrive/a.md'), bytes('new edit')); return bytes('remote'); };
	await f.engine.pullChanges();
	assert.equal(text(f.files.get('GDrive/a.md')), 'new edit'); assert.equal(e.dirty, true);
	assert.equal(f.index.data.incoming.length, 1); assert.match(f.engine.getDiagnostics().join(' '), /Recovery download deferred/); f.close();
});

test('a failed recovery download can resume after reloading the saved checkpoint', async () => {
	const f = await fixture({ 'GDrive/a.md': '' }); legacyEmpty(f, 'a.md');
	f.drive.listChanges = async () => ({ changes: [remoteChange()], newStartPageToken: 'next' });
	f.drive.download = async () => { throw Error('offline'); };
	await f.engine.pullChanges();
	assert.equal(f.index.getFile('a.md').recoveryPending, true);
	f.index.data = JSON.parse(f.disk.get('.obsidian/plugins/gdsync/index.json')); f.index.rebuildReverseMap();
	f.drive.download = async () => bytes('remote'); await f.engine.pullChanges();
	assert.equal(text(f.files.get('GDrive/a.md')), 'remote'); assert.equal(f.index.getFile('a.md').recoveryPending, false);
	assert.equal(f.index.data.incoming.length, 0); f.close();
});

test('excluded ancestry is skipped and its shared metadata is fetched only once per cycle', async () => {
	const f = await fixture(); let reads = 0;
	f.drive.getMeta = async id => { reads++; return { id, name: '.obsidian', parents: ['root'], mimeType: 'application/vnd.google-apps.folder' }; };
	f.drive.listChanges = async () => ({ changes: Array.from({ length: 60 }, (_, i) => remoteChange('plugin' + i + '.js', { parents: ['hidden'] })), newStartPageToken: 'next' });
	await f.engine.syncNow(); assert.equal(reads, 1); assert.equal(f.index.data.incoming.length, 0);
	assert.equal(Object.keys(f.index.data.files).length, 0); f.close();
});

test('busy manual sync reports its current wait and completion releases the flag', async () => {
	const f = await fixture(); const hold = deferred(); f.drive.listChanges = async () => { await hold.promise; return { changes: [], newStartPageToken: 'next' }; };
	const task = f.engine.syncNow(); await tick();
	await f.engine.syncNow({ notify: true }); assert.match(notices.at(-1), /Fetching Drive changes/);
	hold.resolve(); await task; assert.equal(f.engine.isBusy(), false); assert.equal(f.engine.getDiagnostics()[0], 'Idle'); f.close();
});

test('sync refreshes cached plugin ledgers even when they are not open or configured eager', async () => {
	const f = await fixture({ 'GDrive/projects.json': 'old ledger' });
	const baseline = require('../src/content-md5.ts').md5Hex(bytes('old ledger'));
	const e = f.track('projects.json', { hydratedMd5: baseline, remoteMd5: baseline });
	f.drive.listChanges = async () => ({ changes: [{ ...remoteChange('projects.json', { mimeType: 'application/json' }), fileId: e.fileId }], newStartPageToken: 'next' });
	f.drive.download = async () => bytes('new ledger'); await f.engine.syncNow();
	assert.equal(text(f.files.get('GDrive/projects.json')), 'new ledger'); assert.equal(e.dirty, false);
	assert.equal(f.index.data.incoming.length, 0); f.close();
});

test('offline recovery stops the batch and preserves all unprocessed changes for another attempt', async () => {
	const f = await fixture({ 'GDrive/a.md': '', 'GDrive/b.md': '' }); legacyEmpty(f, 'a.md'); legacyEmpty(f, 'b.md');
	f.drive.listChanges = async () => ({ changes: [remoteChange('a.md'), remoteChange('b.md')], newStartPageToken: 'next' });
	let attempts = 0; f.drive.download = async () => { attempts++; throw new (require('../src/drive-client.ts').NetworkError)('offline'); };
	await f.engine.syncNow(); assert.equal(attempts, 1); assert.equal(f.index.data.incoming.length, 2);
	assert.equal(f.status.getSnapshot().lastSuccessAt, undefined); assert.equal(f.engine.isBusy(), false); f.close();
});

test('full scan restores legacy orphans as well as incremental changes', async () => {
	const f = await fixture({ 'GDrive/a.md': '' }); legacyEmpty(f, 'a.md');
	f.drive.listAll = async () => [remoteChange().file]; await f.engine.fullScan();
	assert.equal(text(f.files.get('GDrive/a.md')), 'remote'); assert.equal(f.index.getFile('a.md').dirty, false); f.close();
});

test('distinct Drive files with the same name survive incremental sync and a later full scan', async () => {
	const f = await fixture({ 'GDrive/a.md': '' }); legacyEmpty(f, 'a.md');
	const first = remoteChange(); const second = { ...remoteChange(), fileId: 'other', file: { ...remoteChange().file, id: 'other' } };
	f.drive.listChanges = async () => ({ changes: [first, second], newStartPageToken: 'next' });
	await f.engine.syncNow();
	assert.equal(f.index.data.incoming.length, 0);
	assert.equal(f.index.pathById('remote-a.md'), 'a.md'); assert.equal(f.index.pathById('other'), 'a (Drive other).md');
	f.drive.listAll = async () => [first.file, second.file]; await f.engine.fullScan();
	assert.equal(f.index.pathById('remote-a.md'), 'a.md'); assert.equal(f.index.pathById('other'), 'a (Drive other).md'); f.close();
});

test('a pending Drive duplicate gets a free path when its ID-based alias is occupied', async () => {
	const f = await fixture({
		'GDrive/014.png': 'canonical file',
		'GDrive/014 (Drive duplicate).png': 'existing alias',
		'GDrive/014 (Drive duplicate) (1).PNG': 'another local file',
	});
	const { md5Hex } = require('../src/content-md5.ts');
	const first = remoteChange('014.png', { mimeType: 'image/png', size: '14', md5Checksum: md5Hex(bytes('canonical file')) });
	const duplicate = { ...first, fileId: 'duplicate', file: { ...first.file, id: 'duplicate' } };
	const literal = { ...first, fileId: 'alias-owner', file: { ...first.file, id: 'alias-owner', name: '014 (Drive duplicate).png', md5Checksum: md5Hex(bytes('existing alias')) } };
	const destination = '014 (Drive duplicate) (2).png';
	f.track('014.png', { fileId: first.fileId, syncState: 'clean', hydratedMd5: first.file.md5Checksum, remoteMd5: first.file.md5Checksum });
	f.track('014 (Drive duplicate).png', { fileId: literal.fileId, syncState: 'clean', hydratedMd5: literal.file.md5Checksum, remoteMd5: literal.file.md5Checksum });
	f.settings.excludePatterns += '\n014 (Drive duplicate) (1).PNG';
	f.index.data.incoming = [duplicate];
	f.index.data.incomingErrors = { [duplicate.fileId]: 'File path collision' };
	let uploads = 0;
	f.drive.upload = async () => { uploads++; throw new Error('Applying an incoming collision must not upload'); };
	try {
		await f.engine.syncNow();
		assert.equal(f.index.data.incoming.length, 0);
		assert.deepEqual(f.index.data.incomingErrors, {});
		assert.equal(f.index.pathById(duplicate.fileId), destination);
		const stub = f.files.get('GDrive/' + destination);
		assert.ok(stub);
		await f.engine.applyChange(duplicate);
		f.drive.listAll = async () => [literal.file, first.file, duplicate.file];
		await f.engine.fullScan();
		assert.equal(f.index.pathById(duplicate.fileId), destination);
		assert.equal(f.files.get('GDrive/' + destination), stub);
		assert.equal(text(f.files.get('GDrive/014.png')), 'canonical file');
		assert.equal(text(f.files.get('GDrive/014 (Drive duplicate).png')), 'existing alias');
		assert.equal(text(f.files.get('GDrive/014 (Drive duplicate) (1).PNG')), 'another local file');
		assert.equal(uploads, 0);
	} finally {
		f.close();
	}
});

test('verified empty conflicts restore the original paths and preserve aliases without any Drive writes', async () => {
	const { md5Hex } = require('../src/content-md5.ts');
	const f = await fixture({
		'GDrive/empty.md': '', 'GDrive/empty (Drive good).md': '',
		'GDrive/cached.md': '', 'GDrive/cached (Drive cached-id).md': 'cached contents',
		'GDrive/edited.md': 'new local edit', 'GDrive/edited (Drive edited-id).md': '',
		'GDrive/changed.md': '', 'GDrive/changed (Drive changed-id).md': '',
	});
	const hashes = new Map();
	for (const [stem, fileId, content] of [
		['empty', 'good', 'remote'], ['cached', 'cached-id', 'cached contents'],
		['edited', 'edited-id', 'remote'], ['changed', 'changed-id', 'stale'],
	]) {
		const rel = `${stem}.md`;
		const alias = `${stem} (Drive ${fileId}).md`;
		const md5 = md5Hex(bytes(content));
		legacyEmpty(f, rel).syncState = 'conflict';
		f.track(alias, { fileId, hydrated: stem === 'cached', remoteMd5: md5, remoteSize: content.length });
		hashes.set(fileId, { ...remoteChange(rel).file, id: fileId, size: String(content.length),
			md5Checksum: stem === 'changed' ? md5Hex(bytes('other')) : md5 });
	}
	f.drive.getMeta = async id => hashes.get(id);
	f.drive.findChildrenByName = async (_, name) => [...hashes.values()].filter(meta => meta.name === name);
	let writes = 0;
	for (const method of ['upload', 'trash', 'patchMeta', 'createFolder']) f.drive[method] = async () => { writes++; throw Error('Unexpected write'); };
	try {
		assert.deepEqual(await f.engine.restoreVerifiedEmptyConflicts(), { restored: 2, skipped: 2 });
		assert.equal(f.index.pathById('good'), 'empty.md');
		assert.equal(f.index.pathById('cached-id'), 'cached.md');
		assert.equal(f.index.getFile('empty.md').dirty, false);
		assert.equal(f.index.getFile('empty.md').hydrated, false);
		assert.equal(f.index.getFile('cached (Drive cached-id).md').recoveryOnly, true);
		assert.equal(text(f.files.get('GDrive/cached (Drive cached-id).md')), 'cached contents');
		assert.equal(text(f.files.get('GDrive/edited.md')), 'new local edit');
		assert.equal(f.index.getFile('edited.md').dirty, true);
		assert.equal(f.index.getFile('changed.md').dirty, true);
		assert.ok([...f.disk.keys()].some(key => key.includes('empty-conflict-index-backup-')));
		assert.deepEqual(await f.engine.restoreVerifiedEmptyConflicts(), { restored: 0, skipped: 2 });
		assert.equal(writes, 0);
	} finally {
		f.close();
	}
});

test('Markdown versions differing only in BOM and line endings do not create conflict copies', async () => {
	const { md5Hex } = require('../src/content-md5.ts');
	const local = '\uFEFFone\ntwo\n';
	const remote = 'one\r\ntwo\r\n';
	const f = await fixture({ 'GDrive/a.md': local });
	const remoteHash = md5Hex(bytes(remote));
	const e = f.track('a.md', { dirty: true });
	f.drive.getMeta = async () => ({ id: e.fileId, size: String(remote.length), md5Checksum: remoteHash });
	f.drive.download = async () => bytes(remote);
	let uploads = 0;
	f.drive.upload = async () => { uploads++; throw Error('Must not upload'); };
	try {
		await f.engine.syncNow();
		assert.equal(uploads, 0);
		assert.equal(e.dirty, false);
		assert.equal(e.hydratedMd5, remoteHash);
		assert.deepEqual([...f.files.keys()].filter(p => p.endsWith('.md')), ['GDrive/a.md']);
		assert.deepEqual(f.files.get('GDrive/a.md').data, bytes(remote));
	} finally { f.close(); }
});

test('Writing Ex additions on both devices are merged and uploaded with a Drive revision guard', async () => {
	const { md5Hex } = require('../src/content-md5.ts');
	const { WRITING_EX_LEDGER } = require('../src/writing-ex-ledger.ts');
	const path = 'GDrive/' + WRITING_EX_LEDGER;
	const project = id => ({ id, name: id, status: 'active', files: [] });
	const make = ids => JSON.stringify({ version: 2, projects: ids.map(project), serials: [], deletedProjects: [], deletedSerials: [] });
	const base = make(['shared']);
	const f = await fixture({ [path]: base });
	const baseHash = md5Hex(bytes(base));
	const e = f.track(WRITING_EX_LEDGER, { syncState: 'clean', hydratedMd5: baseHash, remoteMd5: baseHash, localMd5: baseHash });
	let remote = base;
	let etag;
	f.drive.getMeta = async () => ({ id: e.fileId, size: String(remote.length), md5Checksum: md5Hex(bytes(remote)), etag });
	f.drive.download = async () => bytes(remote);
	const uploads = [];
	f.drive.upload = async request => {
		uploads.push(request);
		remote = new TextDecoder().decode(request.data);
		return { id: request.fileId, size: String(remote.length), md5Checksum: md5Hex(request.data) };
	};
	try {
		await f.engine.syncNow();
		assert.equal(e.ledgerBase, base);
		f.put(path, make(['shared', 'laptop']));
		remote = make(['shared', 'desktop']);
		await f.engine.syncNow();
		await f.engine.syncNow();
		assert.equal(uploads.length, 0);
		assert.equal(e.ledgerMergePending, true);
		assert.deepEqual(JSON.parse(text(f.files.get(path))).projects.map(p => p.id), ['shared', 'desktop', 'laptop']);
		etag = 'current-revision';
		await f.engine.syncNow();
		assert.equal(uploads.length, 1);
		assert.equal(uploads[0].ifMatch, 'current-revision');
		assert.deepEqual(JSON.parse(remote).projects.map(p => p.id), ['shared', 'desktop', 'laptop']);
		assert.equal(text(f.files.get(path)), remote);
		assert.equal(e.dirty, false);
		assert.equal(f.index.dirtyPaths().length, 0);
	} finally { f.close(); }
});

test('Writing Ex merges and uploads with a v2 conditional version when v3 supplies no ETag', async (ctx) => {
	const { md5Hex } = require('../src/content-md5.ts');
	const { WRITING_EX_LEDGER } = require('../src/writing-ex-ledger.ts');
	const { ApiError } = require('../src/drive-client.ts');
	const path = 'GDrive/' + WRITING_EX_LEDGER;
	const make = ids => JSON.stringify({ version: 2, projects: ids.map(id => ({ id, name: id, status: 'active', files: [] })), serials: [], deletedProjects: [], deletedSerials: [] });
	const base = make(['shared']);
	const f = await fixture({ [path]: base });
	ctx.after(f.close);
	const baseHash = md5Hex(bytes(base));
	const e = f.track(WRITING_EX_LEDGER, { syncState: 'clean', hydratedMd5: baseHash, remoteMd5: baseHash, localMd5: baseHash });
	let remote = base;
	let version = '"A"';
	f.drive.getMeta = async () => ({ id: e.fileId, size: String(bytes(remote).byteLength), md5Checksum: md5Hex(bytes(remote)) });
	f.drive.download = async () => bytes(remote);
	let versionMismatch = true, rejected = false;
	f.drive.getConditionalFileVersion = async () => ({
		etag: version, md5Checksum: versionMismatch ? 'different-from-v3-observation' : md5Hex(bytes(remote)),
	});
	const attempts = [];
	f.drive.upload = async p => {
		attempts.push(p);
		assert.equal(p.ifMatch, undefined);
		assert.equal(p.ifMatchV2, version);
		if (!rejected) {
			rejected = true;
			version = '"B"';
			remote = make(['shared', 'desktop', 'newer']);
			throw new ApiError(412, 'Precondition failed');
		}
		remote = new TextDecoder().decode(p.data);
		return { id: p.fileId, md5Checksum: md5Hex(p.data), size: String(p.data.byteLength) };
	};
	await f.engine.syncNow();
	await f.app.vault.modifyBinary(f.files.get(path), bytes(make(['shared', 'laptop'])));
	remote = make(['shared', 'desktop']);
	await f.engine.syncNow();
	await f.engine.syncNow();
	assert.equal(attempts.length, 0);
	assert.equal(e.ledgerMergePending, true);
	assert.ok(JSON.parse(text(f.files.get(path))).projects.some(project => project.id === 'laptop'));
	versionMismatch = false;
	await f.engine.syncNow();
	assert.equal(attempts.length, 1);
	assert.equal(e.dirty, true);
	assert.equal(e.ledgerMergePending, true);
	// Re-read the new Drive revision, merge it and condition the next write on B.
	await f.engine.syncNow();
	await f.engine.syncNow();
	assert.equal(attempts.length, 2);
	assert.equal(attempts[1].ifMatchV2, '"B"');
	assert.deepEqual(JSON.parse(remote).projects.map(p => p.id).sort(), ['desktop', 'laptop', 'newer', 'shared']);
	assert.equal(text(f.files.get(path)), remote);
	assert.equal(e.dirty, false);
	assert.equal(e.ledgerMergePending, undefined);
});

test('v2 conditional media upload uses the checked ETag and refuses unavailable versions', async () => {
	const { DriveClient } = require('../src/drive-client.ts');
	const client = new DriveClient({});
	const calls = [];
	let valid = true;
	client.call = async (params, transfer) => {
		calls.push({ params, transfer });
		if (params.method === 'PUT') return { json: { id: 'file-1', md5Checksum: 'uploaded', fileSize: '3', modifiedDate: '2026-12-22T00:00:00Z' } };
		return { json: { id: 'file-1', md5Checksum: 'baseline', labels: { trashed: false }, etag: valid ? '"exact-tag"' : 'W/"weak"' } };
	};
	const version = await client.getConditionalFileVersion('file-1');
	assert.deepEqual(version, { etag: '"exact-tag"', md5Checksum: 'baseline' });
	assert.match(calls[0].params.url, /\/drive\/v2\/files\/file-1/);
	const result = await client.upload({ fileId: 'file-1', ifMatchV2: version.etag, mimeType: 'application/json', data: bytes('abc') });
	assert.equal(calls[1].params.method, 'PUT');
	assert.equal(calls[1].params.headers['If-Match'], '"exact-tag"');
	assert.match(calls[1].params.url, /\/upload\/drive\/v2\/files\/file-1\?uploadType=media&newRevision=true/);
	assert.equal(calls[1].transfer, true);
	assert.equal(result.size, '3');
	assert.equal(result.modifiedTime, '2026-12-22T00:00:00Z');
	valid = false;
	assert.equal(await client.getConditionalFileVersion('file-1'), null);
	await assert.rejects(client.upload({ fileId: 'file-1', ifMatchV2: 'W/"weak"', mimeType: 'application/json', data: bytes('abc') }));
	assert.equal(calls.length, 3);
});

test('Writing Ex keeps conflicting edits and explicit deletion races for review', () => {
	const { mergeWritingExLedger } = require('../src/writing-ex-ledger.ts');
	const project = name => ({ id: 'p', name, status: 'active', files: [] });
	const make = (items, deletedProjects = []) => JSON.stringify({ version: 2, projects: items, serials: [], deletedProjects, deletedSerials: [] });
	const base = make([project('base')]);
	const edit = make([project('left')]);
	assert.equal(mergeWritingExLedger(base, edit, make([project('right')])), null);
	assert.equal(mergeWritingExLedger(base, edit, make([], ['p'])), null);
	assert.equal(mergeWritingExLedger(undefined, edit, base), null);
	assert.deepEqual(JSON.parse(mergeWritingExLedger(base, base, make([], ['p']))).deletedProjects, ['p']);
});

test('same-name Drive folders retain separate children and identities', async () => {
	const f = await fixture(); const folder = id => ({ id, name: 'images', mimeType: 'application/vnd.google-apps.folder', parents: ['root'] });
	f.drive.listChanges = async () => ({ changes: ['one', 'two'].map(id => ({ fileId: id, file: folder(id), removed: false })).concat([
		remoteChange('p.png', { parents: ['one'] }), { ...remoteChange('q.png', { parents: ['two'] }) }
	]), newStartPageToken: 'next' });
	await f.engine.syncNow(); assert.equal(f.index.data.incoming.length, 0);
	assert.equal(f.index.pathById('one'), 'images'); assert.equal(f.index.pathById('two'), 'images (Drive two)');
	assert.ok(f.index.getFile('images/p.png')); assert.ok(f.index.getFile('images (Drive two)/q.png')); f.close();
});

test('an unchanged legacy empty file can acknowledge an identical empty Drive file without downloading or uploading', async () => {
	const f = await fixture({ 'GDrive/a.md': '' }); legacyEmpty(f, 'a.md');
	f.drive.download = async () => { throw Error('Must not download'); };
	await f.engine.applyChange(remoteChange('a.md', { size: '0', md5Checksum: 'd41d8cd98f00b204e9800998ecf8427e' }));
	assert.equal(f.index.getFile('a.md').fileId, 'remote-a.md'); assert.equal(f.index.getFile('a.md').dirty, false);
	assert.equal(text(f.files.get('GDrive/a.md')), ''); f.close();
});

test('timed-out reads reject without applying late results; write requests retain their lock until completion', async () => {
	const { readWithTimeout } = require('../src/request-timeout.ts'); const hold = deferred();
	let applied = false; const task = readWithTimeout(hold.promise, 'read', 5).then(() => { applied = true; });
	await assert.rejects(task, /timed out/); hold.resolve('late'); await tick(); assert.equal(applied, false);
	const { DriveClient } = require('../src/drive-client.ts'); const write = deferred(); let finished = false;
	obsidian.requestUrl = async () => write.promise;
	const client = new DriveClient({ getAccessToken: async () => 'test' });
	const upload = client.upload({ fileId: 'existing', mimeType: 'image/png', data: bytes('data') }).then(() => { finished = true; });
	await tick(); assert.equal(finished, false); write.resolve({ status: 200, json: { id: 'existing' } }); await upload;
});

test('drain waits for a new attempt of a previously completed path', async () => {
	const hold = deferred(); let calls = 0;
	const q = new UploadQueue(async () => { if (++calls === 2) await hold.promise; return true; }, () => 1);
	q.schedule('a', true); await tick();
	q.schedule('a', true); let finished = false;
	const drain = q.drainPending().then(() => { finished = true; });
	await tick(); assert.equal(calls, 2); assert.equal(finished, false);
	hold.resolve(); await drain; q.clear();
});

test('failed attempts settle the current drain without waiting through retry backoff', async () => {
	const q = new UploadQueue(async () => false, () => 10000);
	q.schedule('a', true); const drain = q.drainPending(); await tick(); await drain;
	assert.equal(q.has('a'), true); q.clear();
});

test('queue limits concurrent transfers and never runs the same path twice concurrently', async () => {
	const hold = deferred(); let active = 0, max = 0;
	const q = new UploadQueue(async () => { max = Math.max(max, ++active); await hold.promise; active--; return true; }, () => 1);
	for (let i = 0; i < 8; i++) q.schedule(String(i), true);
	await tick(); q.schedule('0', true); await tick(); assert.equal(max, 3);
	hold.resolve(); await q.drainPending(); q.clear(); assert.equal(max, 3);
});

test('an edit during remote metadata lookup stays pending without sending stale bytes', async () => {
	const f = await fixture({ 'GDrive/a.md': 'old' });
	const entry = f.track('a.md', { dirty: true, revision: 1 });
	f.drive.getMeta = async () => { await f.app.vault.modifyBinary(f.files.get('GDrive/a.md'), bytes('new')); return { md5Checksum: 'base' }; };
	let uploaded;
	f.drive.upload = async p => { uploaded = new TextDecoder().decode(p.data); return { id: 'id-a.md', md5Checksum: 'old-hash' }; };
	await f.engine.performUpload('a.md');
	assert.equal(uploaded, undefined); assert.equal(entry.dirty, true); assert.equal(text(f.files.get('GDrive/a.md')), 'new'); f.close();
});

test('a second device adopts an identical file in an existing folder without a Drive write', async () => {
	const f = await fixture({ 'GDrive/写真/旅.jpg': 'image' });
	const entry = f.track('写真/旅.jpg', { fileId: '', dirty: true });
	const drive = recoveryDrive(f, { '写真/旅.jpg': 'image' });
	const meta = drive.metadata.get('id-写真/旅.jpg');
	meta.parents = ['folder'];
	const queries = [];
	f.drive.findChildrenByName = async (parent, name) => {
		queries.push([parent, name]);
		return parent === 'root' ? [{ id: 'folder', mimeType: 'application/vnd.google-apps.folder' }] : [meta];
	};
	f.status.beginSync();
	assert.equal(await f.engine.performUpload('写真/旅.jpg'), true);
	assert.match(f.status.endSync(), /Already identical on Drive: 1/);
	assert.equal(f.status.getSnapshot().uploaded, 0);
	assert.deepEqual(queries, [['root', '写真'], ['folder', '旅.jpg']]);
	assert.deepEqual(drive.writes, []);
	assert.equal(entry.dirty, false);
	assert.equal(f.index.pathById(meta.id), '写真/旅.jpg');
	assert.equal(f.index.getFolderId('写真'), 'folder');
	f.close();
});

test('different or ambiguous same-name files stay pending with a diagnostic across attempts', async () => {
	const f = await fixture({ 'GDrive/a.jpg': 'local' });
	const entry = f.track('a.jpg', { fileId: '', dirty: true });
	const drive = recoveryDrive(f, { 'a.jpg': 'remote' });
	const meta = drive.metadata.get('id-a.jpg');
	for (const matches of [[meta], [meta, { ...meta, id: 'other' }]]) {
		f.drive.findChildrenByName = async () => matches;
		await f.engine.performUpload('a.jpg');
		assert.equal(entry.fileId, '');
		assert.equal(entry.dirty, true);
		assert.match(f.engine.getDiagnostics().join('\n'), /a.jpg.*same-name/);
	}
	assert.deepEqual(drive.writes, []);
	assert.equal(text(f.files.get('GDrive/a.jpg')), 'local');
	f.close();
});

test('a legacy sanitized local filename is matched without creating another Drive object', async () => {
	const f = await fixture({ 'GDrive/UX UI.md': 'same note' });
	try {
		const entry = f.track('UX UI.md', { dirty: true, fileId: '' });
		const drive = recoveryDrive(f, { 'UX UI.md': 'same note' });
		const remote = drive.metadata.get('id-UX UI.md'); remote.name = 'UX/UI.md';
		f.drive.findChildrenByName = async (_, __, includeLegacy) => includeLegacy ? [remote] : [];
		await f.engine.performUpload('UX UI.md');
		assert.equal(entry.fileId, remote.id); assert.equal(entry.dirty, false); assert.deepEqual(drive.writes, []);
	} finally { f.close(); }
});

test('aliases with lost index identities cannot be uploaded as duplicate or empty Drive files', async () => {
	const { md5Hex } = require('../src/content-md5.ts');
	const originals = ['a', 'b', 'c'].map(name => ({ id: 'remote-' + name, name: name + '.png',
		mimeType: 'image/png', parents: ['root'], size: '8', md5Checksum: md5Hex(bytes('original')) }));
	const aliasContents = { 'a (Drive remote-a).png': 'original', 'b (Drive remote-b).png': '',
		'c (Drive remote-c) (1).png': 'edited locally' };
	const f = await fixture({ 'a.png': 'original', 'b.png': 'original', 'c.png': 'original', ...aliasContents }, 'vaultRoot');
	try {
		f.index.data.changesPageToken = null;
		f.drive.listAll = async () => originals;
		f.drive.findChildrenByName = async (parent, name) => originals.filter(item => item.parents[0] === parent && item.name === name);
		f.drive.getMeta = async id => originals.find(item => item.id === id) ?? { id, mimeType: 'application/vnd.google-apps.folder' };
		let writes = 0;
		f.drive.upload = async () => { writes++; throw Error('Unexpected duplicate upload'); };
		await f.engine.syncNow();
		assert.equal(writes, 0);
		for (const [name, content] of Object.entries(aliasContents)) {
			assert.equal(text(f.files.get(name)), content);
			assert.equal(f.index.getFile(name).dirty, true);
			assert.equal(f.index.getFile(name).fileId, '');
		}
		for (const original of originals) assert.equal(f.index.getFile(original.name).fileId, original.id);
		assert.match(f.engine.getDiagnostics().join('\n'), /duplicate creation is paused/);
	} finally { f.close(); }
});

test('a stale alias and a generated remote recovery copy cannot become new uploads after index loss', async () => {
	const f = await fixture({ 'GDrive/a (Drive old-id).png': '', 'GDrive/a (remote conflict 2026-12-23 0953-123456789).md': 'saved remote text' });
	try {
		const { ApiError } = require('../src/drive-client.ts');
		for (const rel of ['a (Drive old-id).png', 'a (remote conflict 2026-12-23 0953-123456789).md']) f.track(rel, { fileId: '', dirty: true });
		f.drive.getMeta = async () => { throw new ApiError(404, 'origin unavailable'); };
		let writes = 0; f.drive.upload = async () => { writes++; throw Error('Unexpected upload'); };
		await f.engine.syncNow();
		assert.equal(writes, 0);
		assert.equal(f.index.dirtyPaths().length, 2);
		assert.match(f.engine.getDiagnostics().join('\n'), /recovery copy.*duplicate creation is paused/);
	} finally { f.close(); }
});

test('an orphaned folder alias cannot create another Drive folder when its original exists', async () => {
	const f = await fixture({ 'Photos (Drive remote-folder)/photo.png': 'local photo', 'ordinary.png': 'normal upload' }, 'vaultRoot');
	try {
		f.drive.getMeta = async id => ({ id, name: 'Photos', mimeType: 'application/vnd.google-apps.folder', parents: ['root'] });
		f.drive.createFolder = async () => { throw Error('Unexpected duplicate folder'); };
		await assert.rejects(f.engine.ensureRemoteFolder('Photos (Drive remote-folder)'), /duplicate creation is paused/);
		assert.equal(f.index.getFolderId('Photos (Drive remote-folder)'), undefined);
		f.index.setFolder('Photos (Drive remote-folder)', '');
		f.drive.listChanges = async () => ({ changes: [remoteChange('incoming.png')], newStartPageToken: 'next' });
		const uploaded = [];
		f.drive.upload = async p => { uploaded.push(p.name); return { id: p.creationId, size: String(p.data.byteLength) }; };
		await f.engine.syncNow();
		assert.deepEqual(uploaded, ['ordinary.png']);
		assert.ok(f.files.has('incoming.png'));
		assert.equal(text(f.files.get('Photos (Drive remote-folder)/photo.png')), 'local photo');
		assert.equal(f.index.getFile('Photos (Drive remote-folder)/photo.png').dirty, true);
	} finally { f.close(); }
});

test('an intervening remote update causes a conditional upload to retry and converge', async () => {
	const f = await fixture({ 'GDrive/a.jpg': 'edited' });
	const entry = f.track('a.jpg', { dirty: true });
	const hash = require('../src/content-md5.ts').md5Hex(bytes('edited'));
	let remoteHash = 'base';
	f.drive.getMeta = async () => ({ md5Checksum: remoteHash, etag: '"first"' });
	let writes = 0;
	f.drive.upload = async p => {
		writes++;
		assert.equal(p.ifMatch, '"first"');
		remoteHash = hash;
		throw new (require('../src/drive-client.ts').ApiError)(412, 'precondition failed');
	};
	assert.equal(await f.engine.performUpload('a.jpg'), false);
	assert.equal(entry.dirty, true);
	assert.equal(await f.engine.performUpload('a.jpg'), true);
	assert.equal(entry.dirty, false);
	assert.equal(writes, 1);
	f.close();
});

test('an ordinary existing file uses a verified v2 version instead of an unconditional upload', async () => {
	const f = await fixture({ 'GDrive/a.jpg': 'local edit' });
	try {
		const entry = f.track('a.jpg', { dirty: true, hydratedMd5: 'base' });
		f.drive.getMeta = async () => ({ md5Checksum: 'base' });
		let writes = 0;
		f.drive.upload = async p => {
			writes++;
			assert.equal(p.ifMatchV2, '"valid"');
			return { id: entry.fileId, md5Checksum: require('../src/content-md5.ts').md5Hex(p.data), size: String(p.data.byteLength) };
		};
		await f.engine.performUpload('a.jpg'); assert.equal(writes, 0); assert.equal(entry.dirty, true);
		f.drive.getConditionalFileVersion = async () => ({ etag: '"newer"', md5Checksum: 'changed' });
		await f.engine.performUpload('a.jpg'); assert.equal(writes, 0); assert.equal(entry.dirty, true);
		f.drive.getConditionalFileVersion = async () => ({ etag: '"valid"', md5Checksum: 'base' });
		await f.engine.performUpload('a.jpg'); assert.equal(writes, 1); assert.equal(entry.dirty, false);
	} finally { f.close(); }
});

test('remote-only changes retain the pending edit on download failure and baseline the bytes received on retry', async () => {
	const f = await fixture({ 'GDrive/a.jpg': 'base' });
	const hash = require('../src/content-md5.ts').md5Hex;
	const entry = f.track('a.jpg', { dirty: true, hydratedMd5: hash(bytes('base')) });
	f.drive.getMeta = async () => ({ md5Checksum: hash(bytes('remote version one')) });
	f.drive.download = async () => { assert.equal(entry.dirty, true); throw Error('offline'); };
	assert.equal(await f.engine.performUpload('a.jpg'), false);
	assert.equal(entry.dirty, true);
	f.drive.download = async () => bytes('remote version two');
	assert.equal(await f.engine.performUpload('a.jpg'), true);
	assert.equal(entry.dirty, false);
	assert.equal(entry.hydratedMd5, hash(bytes('remote version two')));
	assert.equal(text(f.files.get('GDrive/a.jpg')), 'remote version two');
	f.close();
});

test('download does not overwrite an edit made during the network request', async () => {
	const f = await fixture({ 'GDrive/a.md': 'local' }); const entry = f.track('a.md');
	f.drive.download = async () => { await f.app.vault.modifyBinary(f.files.get('GDrive/a.md'), bytes('edited')); return bytes('remote'); };
	assert.equal(await f.engine.downloadInto(f.files.get('GDrive/a.md'), entry), false);
	assert.equal(text(f.files.get('GDrive/a.md')), 'edited'); assert.equal(entry.dirty, true); f.close();
});

test('text downloads preserve Windows BOMs and non-UTF-8 document bytes', async () => {
	const f = await fixture({ 'GDrive/a.txt': '' });
	const entry = f.track('a.txt', { hydrated: false, hydratedMd5: undefined });
	const file = f.files.get('GDrive/a.txt');
	for (const data of [bytes('\uFEFF日本語\r\n'), Uint8Array.of(0x82, 0xa0, 13, 10).buffer]) {
		f.drive.download = async () => data;
		assert.equal(await f.engine.downloadInto(file, entry), true);
		assert.deepEqual(new Uint8Array(file.data), new Uint8Array(data));
		assert.equal(entry.hydratedMd5, require('../src/content-md5.ts').md5Hex(file.data));
	}
	f.close();
});

test('received changes are persisted before application and failures survive another pull', async () => {
	const f = await fixture();
	f.drive.listChanges = async () => ({ changes: [{ fileId: 'new', file: { id: 'new' } }], newStartPageToken: 'next' });
	let persisted;
	f.engine.applyChange = async () => { persisted = JSON.parse(f.disk.get('.obsidian/plugins/gdsync/index.json')); throw Error('disk full'); };
	await f.engine.pullChanges();
	assert.equal(persisted.changesPageToken, 'next'); assert.equal(persisted.incoming.length, 1);
	assert.equal(f.index.data.incoming.length, 1);
	f.drive.listChanges = async () => ({ changes: [], newStartPageToken: 'later' });
	f.engine.applyChange = async () => {};
	await f.engine.pullChanges(); assert.equal(f.index.data.incoming.length, 0); f.close();
});

test('full scan never turns an untracked local file into an empty stub', async () => {
	const f = await fixture({ 'GDrive/a.md': 'unsent local contents' });
	f.drive.listAll = async () => [{ id: 'remote-a', name: 'a.md', mimeType: 'text/markdown', parents: ['root'], size: '10', md5Checksum: 'remote-hash' }];
	await f.engine.fullScan();
	assert.equal(text(f.files.get('GDrive/a.md')), 'unsent local contents');
	assert.equal(f.index.getFile('a.md').dirty, true);
	assert.equal(f.index.getFile('a.md').hydrated, true);
	assert.equal(f.index.getFile('a.md').fileId, '');
	assert.equal(f.index.pathById('remote-a'), 'a (Drive remote-a).md');
	assert.ok(f.files.has('GDrive/a (Drive remote-a).md'));
	f.close();
});

test('concurrent uploads share one folder creation with a persisted ID', async () => {
	const f = await fixture(); let creates = 0;
	f.drive.createFolder = async (_, __, id) => { creates++; assert.equal(f.index.data.folderCreationIds.assets, id); return id; };
	const ids = await Promise.all([f.engine.ensureRemoteFolder('assets'), f.engine.ensureRemoteFolder('assets')]);
	assert.equal(creates, 1); assert.equal(ids[0], ids[1]); f.close();
});

test('outside attachments block note upload and diagnostic identifies the reference', async () => {
	const f = await fixture({ 'GDrive/a.md': '![[image.png]]', 'image.png': 'image' });
	f.track('a.md', { dirty: true }); let sends = 0;
	f.drive.upload = async () => { sends++; return {}; };
	assert.equal(await f.engine.performUpload('a.md'), false); assert.equal(sends, 0);
	assert.match((await f.engine.diagnoseAttachments()).join('\n'), /Outside sync scope/); f.close();
});

test('pending results never update the successful-sync timestamp', () => {
	const status = new StatusDisplay({}); status.beginSync();
	assert.match(status.endSync({ pending: 1, ops: 0, incoming: 0, failed: false }), /pending/);
	assert.equal(status.getSnapshot().lastSuccessAt, undefined);
	status.beginSync(); status.endSync({ pending: 0, ops: 0, incoming: 0, failed: false });
	assert.ok(status.getSnapshot().lastSuccessAt);
});

test('link rewriting preserves aliases, image sizes, fragments and Markdown titles', () => {
	assert.equal(rewriteLink('![[GDrive/assets/a.png#part|300]]', 'assets/a.png', 'Notes/a.md'), '![[assets/a.png#part|300]]');
	assert.equal(rewriteLink('[label](<GDrive/assets/a b.png#part> "title")', 'assets/a b.png', 'Notes/a.md'), '[label](<../assets/a%20b.png#part> "title")');
	assert.equal(rewriteLink('[[GDrive/a#Heading|Alias]]', 'a.md', 'b.md'), '[[a#Heading|Alias]]');
});

test('migration preserves image bytes, rewrites note links and retains backups', async () => {
	const f = await fixture({ 'GDrive/Notes/a.md': '![[GDrive/assets/a.png|300]]', 'GDrive/assets/a.png': 'image bytes' });
	f.track('Notes/a.md'); f.track('assets/a.png'); f.engine.migrating = true;
	const warnings = await new MountMigration(f.plugin).run();
	assert.deepEqual(warnings, []);
	assert.equal(text(f.files.get('Notes/a.md')), '![[assets/a.png|300]]');
	assert.equal(text(f.files.get('assets/a.png')), 'image bytes');
	assert.equal(f.settings.mountMode, 'vaultRoot'); assert.equal(f.index.data.mountBase, '');
	assert.equal(f.index.getFile('Notes/a.md').dirty, true);
	assert.ok(f.disk.has('.obsidian/plugins/gdsync/migration-backup/0.bin')); f.close();
});

test('migration refuses a destination collision before moving files', async () => {
	const f = await fixture({ 'GDrive/a.md': 'source', 'a.md': 'existing' }); f.track('a.md'); f.engine.migrating = true;
	await assert.rejects(new MountMigration(f.plugin).run(), /Destination already exists/);
	assert.equal(text(f.files.get('GDrive/a.md')), 'source'); assert.equal(text(f.files.get('a.md')), 'existing'); f.close();
});

test('migration resumes after a move succeeds but the text write fails', async () => {
	const f = await fixture({ 'GDrive/a.md': '![[GDrive/p.png]]', 'GDrive/p.png': 'image' }); f.track('a.md'); f.track('p.png'); f.engine.migrating = true;
	const process = f.app.vault.process;
	f.app.vault.process = async () => { throw Error('interrupted'); };
	await assert.rejects(new MountMigration(f.plugin).run(), /interrupted/);
	assert.equal(await new MountMigration(f.plugin).pending(), true);
	f.app.vault.process = process;
	await new MountMigration(f.plugin).run();
	assert.equal(text(f.files.get('a.md')), '![[p.png]]');
	assert.equal(await new MountMigration(f.plugin).pending(), false); f.close();
});

test('index checkpoints are serialized, with the newest mutation saved last', async () => {
	const f = await fixture(); const hold = deferred(); const originalWrite = f.app.vault.adapter.write; let writes = 0;
	f.app.vault.adapter.write = async (p, value) => { if (p.endsWith('/index.json') && ++writes === 1) await hold.promise; return originalWrite(p, value); };
	f.index.data.lastFullScan = 1; f.index.markDirty(); const first = f.index.flush();
	await tick(); f.index.data.lastFullScan = 2; f.index.markDirty(); const second = f.index.flush();
	await tick(); assert.equal(writes, 1); hold.resolve(); await Promise.all([first, second]);
	assert.equal(JSON.parse(f.disk.get('.obsidian/plugins/gdsync/index.json')).lastFullScan, 2); f.close();
});

test('root sync uploads a new attachment before its referring note and reports success', async () => {
	const f = await fixture({ 'Notes/a.md': '![[assets/p.png]]', 'assets/p.png': 'new picture' }, 'vaultRoot');
	const sent = [];
	f.drive.upload = async p => { sent.push(p.name); return { id: p.creationId, md5Checksum: 'uploaded', size: String(p.data.byteLength) }; };
	await f.engine.syncNow({ awaitUploads: true });
	assert.deepEqual(sent, ['p.png', 'a.md']);
	assert.equal(f.index.dirtyPaths().length, 0);
	assert.ok(f.status.getSnapshot().lastSuccessAt); f.close();
});

test('offline sync finishes promptly with dirty state, not a success timestamp', async () => {
	const f = await fixture({ 'a.md': 'offline note' }, 'vaultRoot'); f.track('a.md', { dirty: true });
	f.drive.listChanges = async () => { throw new (require('../src/drive-client.ts').NetworkError)('offline'); };
	await f.engine.syncNow({ notify: true });
	assert.equal(f.index.getFile('a.md').dirty, true);
	assert.equal(f.status.getSnapshot().lastSuccessAt, undefined);
	assert.match(f.status.getSnapshot().lastSummary, /pending/); f.close();
});

test('rescheduled and overlapping drains wait for the replacement attempt', async () => {
	const hold = deferred(); const q = new UploadQueue(async () => { await hold.promise; return true; }, () => 10000);
	q.schedule('a'); let firstDone = false, secondDone = false;
	const first = q.drainPending().then(() => { firstDone = true; });
	q.schedule('a', true);
	const second = q.drainPending().then(() => { secondDone = true; });
	await tick(); assert.equal(firstDone, false); assert.equal(secondDone, false);
	hold.resolve(); await Promise.all([first, second]); q.clear();
});

test('clear settles pending drains without executing cancelled work', async () => {
	let calls = 0; const q = new UploadQueue(async () => { calls++; return true; }, () => 10000);
	q.schedule('a'); const drain = q.drainPending(); q.clear(); await drain; assert.equal(calls, 0);
});

test('a rename during upload cannot resurrect the old index path', async () => {
	const f = await fixture({ 'GDrive/a.md': 'note' }); f.track('a.md', { dirty: true });
	f.drive.getMeta = async () => ({ md5Checksum: 'base', etag: '"base"' });
	f.drive.upload = async () => { await f.app.vault.rename(f.files.get('GDrive/a.md'), 'GDrive/b.md'); return { id: 'id-a.md', md5Checksum: 'sent' }; };
	await f.engine.performUpload('a.md');
	assert.equal(f.index.getFile('a.md'), undefined); assert.equal(f.index.getFile('b.md').fileId, 'id-a.md');
	await f.engine.flushPendingOps(); f.close();
});

test('a newly created remote file deleted locally during upload is queued for trash', async () => {
	const f = await fixture({ 'GDrive/a.md': 'note' }); f.track('a.md', { dirty: true, fileId: '' });
	const trashed = [];
	f.drive.trash = async id => { trashed.push(id); };
	f.drive.upload = async p => { const file = f.files.get('GDrive/a.md'); f.engine.onDelete(file); await f.app.vault.delete(file); return { id: p.creationId, md5Checksum: 'sent' }; };
	await f.engine.performUpload('a.md'); await f.engine.flushPendingOps();
	assert.equal(f.index.getFile('a.md'), undefined); assert.equal(trashed.length, 1); f.close();
});

test('child-before-parent changes resolve ancestry instead of discarding the child', async () => {
	const f = await fixture();
	f.drive.getMeta = async id => id === 'parent'
		? { id, name: 'assets', mimeType: 'application/vnd.google-apps.folder', parents: ['root'] } : {};
	f.drive.listChanges = async () => ({ changes: [{ fileId: 'photo', removed: false, file: { id: 'photo', name: 'p.png', mimeType: 'image/png', parents: ['parent'] } }], newStartPageToken: 'next' });
	await f.engine.pullChanges();
	assert.equal(f.index.getFolderId('assets'), 'parent'); assert.equal(f.index.getFile('assets/p.png').fileId, 'photo');
	assert.equal(f.index.data.incoming.length, 0); f.close();
});

test('remote folder removal preserves unindexed local files in that folder', async () => {
	const f = await fixture({ 'GDrive/assets/known.png': 'known', 'GDrive/assets/private.txt': 'private' });
	f.track('assets/known.png'); f.index.setFolder('assets', 'folder');
	await f.engine.removeRemoteFolderLocally('assets');
	assert.equal(text(f.files.get('GDrive/assets/private.txt')), 'private'); assert.ok(f.files.get('GDrive/assets')); f.close();
});

test('cache eviction updates its local fingerprint so the empty stub is not reuploaded', async () => {
	const f = await fixture({ 'GDrive/a.md': 'cached' });
	const hash = require('../src/content-md5.ts').md5Hex(bytes('cached'));
	f.track('a.md', { hydratedMd5: hash, remoteMd5: hash });
	await f.engine.evictCache(); assert.equal(text(f.files.get('GDrive/a.md')), '');
	await f.engine.reconcileLocal(); assert.equal(f.index.getFile('a.md').dirty, false); assert.equal(f.index.getFile('a.md').hydrated, false); f.close();
});

test('a delayed modify event on an empty stub leaves it eligible for download', async () => {
	const f = await fixture({ 'GDrive/a.md': '' });
	const entry = f.track('a.md', { hydrated: false, hydratedMd5: undefined, remoteSize: 6 });
	const file = f.files.get('GDrive/a.md');
	const noticeCount = notices.length;
	await f.app.vault.modifyBinary(file, bytes(''));
	assert.equal(notices.length, noticeCount);
	assert.equal(entry.hydrated, false);
	assert.equal(entry.dirty, false);
	assert.equal(f.engine.queue.has('a.md'), false);
	await f.engine.onFileOpen(file);
	assert.equal(text(file), 'remote');
	assert.equal(entry.hydrated, true);
	f.close();
});

test('local content written to an unhydrated stub retains conflict protection', async () => {
	const f = await fixture({ 'GDrive/a.md': '' });
	const entry = f.track('a.md', { hydrated: false, hydratedMd5: undefined, remoteSize: 6 });
	const file = f.files.get('GDrive/a.md');
	await f.app.vault.modifyBinary(file, bytes('local content'));
	assert.match(notices.at(-1), /a\.md/);
	assert.equal(entry.hydrated, true);
	assert.equal(entry.dirty, true);
	assert.equal(entry.hydratedMd5, undefined);
	assert.equal(f.engine.queue.has('a.md'), true);
	await f.engine.onFileOpen(file);
	assert.equal(text(file), 'local content');
	f.close();
});

test('corrupt index recovers the durable incoming queue from the temporary checkpoint', async () => {
	const f = await fixture(); const saved = { ...f.index.data, incoming: [{ fileId: 'pending', removed: true }] };
	f.disk.set('.obsidian/plugins/gdsync/index.json', '{');
	f.disk.set('.obsidian/plugins/gdsync/index.json.tmp', JSON.stringify(saved));
	const index = new FileIndex(f.plugin); await index.load();
	assert.equal(index.data.incoming[0].fileId, 'pending'); assert.equal(index.ready, true);
	assert.equal(f.disk.get('.obsidian/plugins/gdsync/index.json.corrupt'), '{'); f.close();
});

test('damaged checkpoints never silently reset to an empty writable index', async () => {
	const f = await fixture(); f.disk.set('.obsidian/plugins/gdsync/index.json', '{');
	const index = new FileIndex(f.plugin); await assert.rejects(index.load(), /could not be recovered/);
	assert.equal(index.ready, false); f.close();
});

test('a conflict is preserved locally before attempting to upload its copy', async () => {
	const f = await fixture({ 'GDrive/a.md': 'local version' }); const entry = f.track('a.md', { dirty: true, revision: 1 });
	f.drive.getMeta = async () => ({ md5Checksum: 'other-version', size: '6' });
	f.drive.upload = async p => {
		const copy = f.files.get('GDrive/' + p.name); assert.equal(text(copy), 'local version');
		throw Error('upload interrupted');
	};
	await f.engine.performUpload('a.md');
	assert.equal(text(f.files.get('GDrive/a.md')), 'local version');
	assert.ok(entry.conflictCopy); assert.equal(f.index.getFile(entry.conflictCopy.rel).dirty, true); f.close();
});

test('Drive retries a creation using the same ID and recovers a 409 without a second POST', async () => {
	const { DriveClient } = require('../src/drive-client.ts'); const requests = [];
	obsidian.requestUrl = async p => {
		requests.push(p);
		return p.method === 'POST' ? { status: 409, json: { error: { message: 'exists' } }, text: '' }
			: { status: 200, json: { id: 'reserved', md5Checksum: 'existing' } };
	};
	const drive = new DriveClient({ getAccessToken: async () => 'test' });
	const result = await drive.upload({ creationId: 'reserved', name: 'a.png', mimeType: 'image/png', data: bytes('picture') });
	assert.equal(result.id, 'reserved'); assert.equal(result.gdsyncRecovered, true);
	assert.equal(requests.filter(p => p.method === 'POST').length, 1);
	assert.match(new TextDecoder().decode(requests[0].body), /"id":"reserved"/);
});

test('concurrent activity survives cycle completion and handles duplicate display names', () => {
	const status = new StatusDisplay({}); const first = status.uploadStarting('image.png'); const second = status.uploadStarting('image.png');
	status.beginSync(); status.endSync({ pending: 1, ops: 0, incoming: 0, failed: false });
	status.uploadFinished(first, true); assert.equal(status.getSnapshot().phase, 'uploading');
	status.uploadFinished(second, true); assert.equal(status.getSnapshot().phase, 'idle');
});

test('a note waits for metadata for its latest edit before checking attachments', async () => {
	const f = await fixture({ 'GDrive/a.md': 'new text' }); f.track('a.md', { dirty: true });
	const { invalidateLinkCache, recordParsedText } = require('../src/attachment-links.ts');
	const file = f.files.get('GDrive/a.md'); invalidateLinkCache(file);
	let sends = 0;
	f.drive.getMeta = async () => ({ md5Checksum: 'base', etag: '"base"' });
	f.drive.upload = async () => { sends++; return { id: 'id-a.md', md5Checksum: 'uploaded' }; };
	assert.equal(await f.engine.performUpload('a.md'), false); assert.equal(sends, 0);
	recordParsedText(file, 'new text'); await f.engine.performUpload('a.md'); assert.equal(sends, 1); f.close();
});

test('migration does not overwrite an edit arriving between validation and process', async () => {
	const f = await fixture({ 'GDrive/a.md': '![[GDrive/p.png]]', 'GDrive/p.png': 'image' });
	f.track('a.md'); f.track('p.png'); f.engine.migrating = true;
	const read = f.app.vault.read;
	f.app.vault.read = async file => { await f.app.vault.modifyBinary(file, bytes('new user edit')); return read(file); };
	await assert.rejects(new MountMigration(f.plugin).run(), /Edited during migration/);
	assert.equal(text(f.files.get('a.md')), 'new user edit'); assert.equal(await new MountMigration(f.plugin).pending(), true); f.close();
});

test('failed incoming file creation remains durable even when the full scan advances its cursor', async () => {
	const f = await fixture();
	f.drive.listAll = async () => [{ id: 'a', name: 'a.md', mimeType: 'text/markdown', parents: ['root'] }];
	f.ops.createStub = async () => { throw Error('disk full'); };
	await f.engine.fullScan();
	assert.equal(f.index.data.changesPageToken, 'start');
	assert.equal(f.index.data.incoming[0].fileId, 'a'); f.close();
});

test('persistent pause blocks sync and scans but preserves local structural edits', async () => {
	const f = await fixture({ 'GDrive/a.md': 'mine' }); f.track('a.md');
	let requests = 0; f.drive.listChanges = f.drive.listAll = async () => { requests++; throw Error('unexpected network'); };
	let saved = 0; f.plugin.saveSettings = async () => { saved++; };
	await f.engine.setPaused(true);
	await f.engine.syncNow(); await f.engine.fullScan();
	await f.app.vault.rename(f.files.get('GDrive/a.md'), 'GDrive/renamed.md');
	assert.equal(requests, 0); assert.equal(saved, 1);
	assert.equal(f.plugin.settings.syncPaused, true);
	assert.equal(f.index.data.pendingOps[0].kind, 'renameRemote');
	assert.equal(f.engine.isBusy(), false);
	const reloaded = new SyncEngine(f.plugin, f.drive, f.index, f.ops, f.status);
	let ran = false; reloaded.queue.schedule('renamed.md', true);
	f.drive.upload = async () => { ran = true; throw Error('unexpected upload'); };
	await tick(); assert.equal(ran, false); reloaded.queue.clear(); f.close();
});

test('pause during a full listing does not advance the scan cursor or discard notes', async () => {
	const f = await fixture({ 'GDrive/local.md': 'unsent' }); f.track('local.md', { dirty: true });
	f.index.data.changesPageToken = null;
	const listing = deferred(), entered = deferred();
	f.drive.listAll = async () => { entered.resolve(); return listing.promise; };
	const cycle = f.engine.syncNow(); await entered.promise;
	await f.engine.setPaused(true);
	await assert.rejects(f.engine.setPaused(false), /Stopping sync/);
	listing.resolve([]); await cycle;
	assert.equal(f.engine.isBusy(), false);
	assert.equal(f.index.data.changesPageToken, null);
	assert.equal(text(f.files.get('GDrive/local.md')), 'unsent');
	assert.equal(f.index.getFile('local.md').dirty, true);
	assert.equal(f.status.getSnapshot().lastSuccessAt, undefined); f.close();
});

test('pause after applying one incoming change preserves the rest across resume', async () => {
	const f = await fixture();
	f.drive.listChanges = async () => ({ changes: [remoteChange('a.md'), remoteChange('b.md')], newStartPageToken: 'next' });
	const applied = [];
	f.engine.applyChange = async c => { applied.push(c.fileId); await f.engine.setPaused(true); };
	await f.engine.syncNow();
	assert.deepEqual(applied, ['remote-a.md']);
	assert.equal(f.index.data.incoming.length, 1);
	const persisted = JSON.parse(f.disk.get('.obsidian/plugins/gdsync/index.json'));
	assert.equal(persisted.incoming[0].fileId, 'remote-b.md');
	f.drive.listChanges = async () => ({ changes: [], newStartPageToken: 'next' });
	f.engine.applyChange = async c => { applied.push(c.fileId); };
	await f.engine.setPaused(false); await f.engine.syncNow();
	assert.deepEqual(applied, ['remote-a.md', 'remote-b.md']);
	assert.equal(f.index.data.incoming.length, 0); f.close();
});

test('pausing a queue releases runNow without discarding pending transfers', async () => {
	const write = deferred(); let started = 0;
	const q = new UploadQueue(async () => { started++; await write.promise; return true; }, () => 1);
	const drain = q.runNow(['a', 'b', 'c', 'd']); await tick();
	assert.equal(started, 3);
	const stopped = q.pause(); await drain;
	assert.equal(q.has('d'), true);
	write.resolve(); await stopped; assert.equal(started, 3);
	q.resume(); await q.drainPending(); assert.equal(started, 4); q.clear();
});

test('Drive listings stop between pages when a pause is requested', async () => {
	const { DriveClient } = require('../src/drive-client.ts');
	const client = new DriveClient({ getAccessToken: async () => 'test' });
	let requests = 0, paused = false;
	obsidian.requestUrl = async () => { requests++; paused = true; return { status: 200, json: { nextPageToken: 'more', files: [], changes: [] } }; };
	const checkpoint = () => { if (paused) throw Error('paused'); };
	await assert.rejects(client.listAll(undefined, checkpoint), /paused/); assert.equal(requests, 1);
	paused = false; requests = 0;
	await assert.rejects(client.listChanges('old', checkpoint), /paused/); assert.equal(requests, 1);
});

test('startup initializes settings access without automatically syncing by default', async () => {
	obsidian.Plugin = class {}; obsidian.Modal = class {}; obsidian.FuzzySuggestModal = class {}; obsidian.PluginSettingTab = class {};
	const Plugin = require('../src/main.ts').default;
	const f = await fixture(); let cycles = 0;
	f.app.workspace.on = f.app.vault.on = f.app.metadataCache.on = () => ({});
	f.registerEvent = f.registerDomEvent = f.registerInterval = () => {};
	f.engine.syncNow = async () => { cycles++; };
	global.document = { visibilityState: 'visible' };
	try {
		await Plugin.prototype.startup.call(f);
		assert.equal(f.index.ready, true); assert.equal(cycles, 0);
		f.settings.syncOnStartup = true;
		await Plugin.prototype.startup.call(f); assert.equal(cycles, 1);
		await f.engine.setPaused(true);
		await Plugin.prototype.startup.call(f); assert.equal(cycles, 1);
	} finally { delete global.document; f.close(); }
});

test('Android startup leaves an absent mirror alone and a full scan creates it with a media marker', async () => {
	obsidian.Plugin = class {}; obsidian.Modal = class {}; obsidian.FuzzySuggestModal = class {}; obsidian.PluginSettingTab = class {};
	const Plugin = require('../src/main.ts').default;
	const f = await fixture();
	f.app.workspace.on = f.app.vault.on = f.app.metadataCache.on = () => ({});
	f.registerEvent = f.registerDomEvent = f.registerInterval = () => {};
	global.document = { visibilityState: 'visible' };
	obsidian.Platform.isAndroidApp = true;
	try {
		await Plugin.prototype.startup.call(f);
		assert.equal(f.files.has('GDrive'), false);
		assert.equal(f.disk.has('GDrive'), false);
		assert.equal(f.disk.has('GDrive/.nomedia'), false);
		await f.engine.fullScan();
		assert.ok(f.files.has('GDrive'));
		assert.equal(f.disk.get('GDrive/.nomedia'), '');
	} finally { delete global.document; delete obsidian.Platform.isAndroidApp; f.close(); }
});

test('pause during an upload keeps relocation blocked until its result is acknowledged', async () => {
	const f = await fixture({ 'GDrive/a.txt': 'mine' });
	f.track('a.txt', { dirty: true });
	const writing = deferred(), entered = deferred();
	f.drive.getMeta = async () => ({ md5Checksum: 'base', etag: '"base"' });
	f.drive.upload = async () => { entered.resolve(); return writing.promise; };
	const cycle = f.engine.syncNow(); await entered.promise;
	await f.engine.setPaused(true); await cycle;
	assert.equal(f.engine.isBusy(), true);
	assert.match(f.engine.mountChangeBlockReason('vaultRoot', ''), /already running/i);
	writing.resolve({ id: 'id-a.txt', md5Checksum: require('../src/content-md5.ts').md5Hex(bytes('mine')), size: '4' });
	await tick();
	assert.equal(f.engine.isBusy(), false);
	assert.equal(f.index.getFile('a.txt').dirty, false);
	assert.equal(f.status.getSnapshot().lastSuccessAt, undefined); f.close();
});

test('a paused engine can migrate existing files while keeping automatic transfers paused', async () => {
	const f = await fixture({ 'GDrive/a.md': 'mine' }); f.track('a.md');
	await f.engine.setPaused(true);
	await f.engine.migrateToRoot();
	assert.equal(f.settings.mountMode, 'vaultRoot');
	assert.equal(f.settings.syncPaused, true);
	assert.equal(text(f.files.get('a.md')), 'mine');
	assert.equal(f.index.getFile('a.md').fileId, 'id-a.md'); f.close();
});

test('root rebuild discards stuck pending work locally and full scan creates fresh root stubs without Drive writes', async () => {
 const f = await fixture({ 'GDrive/a.md': '', 'GDrive/image.png': 'image', 'outside.md': 'unsent', '.obsidian/keep.json': 'settings' });
 f.track('a.md', { dirty: true, hydrated: false });
 f.index.data.pendingOps = [{ kind: 'trashRemote', fileId: 'remote-a' }];
 f.index.data.incoming = [remoteChange()];
 const writes = [];
 for (const name of ['upload', 'trash', 'patchMeta', 'createFolder', 'download']) f.drive[name] = async () => { writes.push(name); throw Error(name); };
 f.engine.queue.schedule('a.md');
 const backup = await f.engine.rebuildAtRoot();
 assert.equal(f.settings.mountMode, 'vaultRoot');
 assert.equal(f.settings.syncPaused, true);
 assert.equal(f.settings.syncOnStartup, false);
 assert.deepEqual(f.index.data.files, {});
 assert.deepEqual(f.index.data.pendingOps, []);
 assert.equal(f.index.data.incoming, undefined);
 assert.equal(f.index.pathById('id-a.md'), undefined);
 assert.equal(f.files.has('GDrive/a.md'), false);
 assert.equal(f.files.has('outside.md'), false);
 assert.equal(text(f.files.get('.obsidian/keep.json')), 'settings');
 const j = JSON.parse(f.disk.get('.obsidian/plugins/gdsync/root-rebuild.json'));
 assert.equal(new TextDecoder().decode(f.disk.get(`${backup}/${j.files.indexOf('outside.md')}.bin`)), 'unsent');
 f.drive.listAll = async () => [remoteChange('a.md').file];
 await f.engine.setPaused(false);
 await f.engine.fullScan();
 assert.ok(f.files.has('a.md'));
 assert.equal(f.index.getFile('a.md').hydrated, false);
 assert.equal(f.index.getFile('a.md').dirty, false);
 assert.deepEqual(writes, []);
 f.close();
});

test('root rebuild resumes after interrupted local deletion and retains configuration', async () => {
 const f = await fixture({ 'GDrive/a.md': 'local', 'GDrive/b.md': '' });
 f.track('a.md', { dirty: true });
 const del = f.app.vault.delete;
 let fail = true;
 f.app.vault.delete = async file => { if (file.path.endsWith('b.md') && fail) { fail = false; throw Error('interrupted'); } await del(file); };
 await assert.rejects(f.engine.rebuildAtRoot(), /interrupted/);
 assert.equal(f.settings.syncPaused, true);
 assert.equal(f.engine.migrating, true);
 await f.engine.restoreMigrationState();
 assert.equal(f.engine.migrating, true);
 await f.engine.rebuildAtRoot();
 assert.equal(f.engine.migrating, false);
 assert.equal(f.settings.rootFolderId, 'root');
 assert.deepEqual(f.settings.tokens, {});
 f.close();
});

test('root rebuild does not delete a file when backup verification fails', async () => {
 const f = await fixture({ 'GDrive/a.md': 'only copy' });
 f.track('a.md', { dirty: true });
 f.app.vault.adapter.readBinary = async () => bytes('corrupt backup');
 await assert.rejects(f.engine.rebuildAtRoot(), /検証/);
 assert.equal(text(f.files.get('GDrive/a.md')), 'only copy');
 assert.equal(f.settings.mountMode, 'subfolder');
 assert.equal(f.settings.syncPaused, true);
 f.close();
});

test('root rebuild supersedes an interrupted conventional migration and archives files on both sides', async () => {
 const f = await fixture({ 'GDrive/a.md': '', 'b.md': 'already moved' });
 f.disk.set('.obsidian/plugins/gdsync/mount-migration.json', JSON.stringify({ version: 1, rootId: 'root', phase: 'moving', files: [], folders: [] }));
 await f.engine.restoreMigrationState();
 await f.engine.rebuildAtRoot();
 assert.equal(f.engine.migrating, false);
 assert.equal(await new MountMigration(f.plugin).pending(), false);
 assert.equal(f.files.has('b.md'), false);
 f.close();
});

test('root rebuild waits for an in-flight write to settle before resetting its index', async () => {
 const f = await fixture({ 'GDrive/a.md': 'local' });
 f.track('a.md', { dirty: true });
 const started = deferred(), finish = deferred();
	f.drive.getMeta = async () => ({ md5Checksum: 'base', etag: '"base"' });
 f.drive.upload = async p => { started.resolve(); await finish.promise; return { id: p.fileId, md5Checksum: 'new', size: String(p.data.byteLength) }; };
 f.engine.queue.schedule('a.md', true);
 await started.promise;
 const reset = f.engine.rebuildAtRoot();
 await tick();
 assert.ok(f.files.has('GDrive/a.md'));
 assert.equal(f.settings.mountMode, 'subfolder');
 finish.resolve();
 await reset;
 assert.deepEqual(f.index.data.files, {});
 assert.equal(f.settings.mountMode, 'vaultRoot');
 f.close();
});

test('files created during rebuild can be archived by resuming the same action', async () => {
 const f = await fixture({ 'GDrive/a.md': 'local' });
 const del = f.app.vault.delete;
 let added = false;
 f.app.vault.delete = async file => { await del(file); if (!added) { added = true; f.put('late.md', 'arrived'); } };
 await assert.rejects(f.engine.rebuildAtRoot(), /ファイルが作成/);
 assert.equal(f.settings.syncPaused, true);
 const directory = await f.engine.rebuildAtRoot();
 const j = JSON.parse(f.disk.get('.obsidian/plugins/gdsync/root-rebuild.json'));
 assert.equal(new TextDecoder().decode(f.disk.get(`${directory}/${j.files.indexOf('late.md')}.bin`)), 'arrived');
 assert.equal(f.files.has('late.md'), false);
 f.close();
});

test('root rebuild preserves hidden folder contents that Obsidian does not index', async () => {
 const f = await fixture({ 'GDrive/a.md': '' });
 const list = f.app.vault.adapter.list;
 f.app.vault.adapter.list = async path => path === 'GDrive' ? { files: ['GDrive/.keep'], folders: [] } : list(path);
 await f.engine.rebuildAtRoot();
 assert.ok(f.files.has('GDrive'));
 assert.equal(f.files.has('GDrive/a.md'), false);
 assert.equal(f.settings.mountMode, 'vaultRoot');
 f.close();
});

test('root rebuild skips the Vault root and invalid cleanup paths when resuming a 0.9.5 checkpoint', async () => {
	const f = await fixture({ 'GDrive/a.md': 'archived note', '.obsidian/keep.json': 'settings' });
	const { vault } = f.app;
	const getAllLoadedFiles = vault.getAllLoadedFiles;
	vault.getAllLoadedFiles = () => [...getAllLoadedFiles(), new TFolder('/')];
	const list = vault.adapter.list;
	vault.adapter.list = async () => { throw Error('interrupted after archiving files'); };
	await assert.rejects(f.engine.rebuildAtRoot(), /interrupted after archiving/);
	assert.equal(f.files.has('GDrive/a.md'), false);

	const journalPath = '.obsidian/plugins/gdsync/root-rebuild.json';
	const journal = JSON.parse(f.disk.get(journalPath));
	assert.equal(journal.folders.includes('/'), false);
	journal.folders.unshift('/', 'old:folder', '.obsidian');
	f.disk.set(journalPath, JSON.stringify(journal));
	vault.adapter.list = async path => {
		assert.equal(path, 'GDrive');
		return list(path);
	};

	await f.engine.restoreMigrationState();
	assert.equal(await f.engine.rebuildAtRoot(), journal.directory);
	assert.equal(f.settings.mountMode, 'vaultRoot');
	assert.equal(f.engine.migrating, false);
	assert.equal(new TextDecoder().decode(f.disk.get(`${journal.directory}/0.bin`)), 'archived note');
	assert.equal(text(f.files.get('.obsidian/keep.json')), 'settings');
	f.close();
});

test('device reset clears a pending Drive creation collision and rebuilds the same mirror from Drive', async () => {
	const f = await fixture({
		'GDrive/a.md': 'unsent edit',
		'GDrive/private/local.md': 'excluded',
		'outside.md': 'outside mirror',
	});
	f.settings.excludePatterns += '\nprivate/';
	f.track('a.md', { fileId: '', dirty: true, creationId: 'pending-create' });
	const change = remoteChange();
	f.index.data.incoming = [change];
	f.index.data.pendingOps = [{ kind: 'trashRemote', fileId: 'unrelated' }];
	await assert.rejects(f.engine.applyChange(change), /Local Drive creation is pending/);
	const driveCalls = [];
	for (const name of Object.keys(f.drive)) {
		f.drive[name] = async () => { driveCalls.push(name); throw Error(name); };
	}

	const backup = await f.engine.resetDeviceSync();
	assert.deepEqual(driveCalls, []);
	assert.equal(f.settings.mountMode, 'subfolder');
	assert.equal(f.settings.syncPaused, true);
	assert.equal(f.index.data.mountBase, 'GDrive');
	assert.deepEqual(f.index.data.pendingOps, []);
	assert.equal(f.index.data.incoming, undefined);
	assert.equal(f.files.has('GDrive/a.md'), false);
	assert.equal(text(f.files.get('GDrive/private/local.md')), 'excluded');
	assert.equal(text(f.files.get('outside.md')), 'outside mirror');
	assert.equal(new TextDecoder().decode(f.disk.get(`${backup}/0.bin`)), 'unsent edit');
	assert.deepEqual(JSON.parse(f.disk.get(`${backup}/paths.json`)).files, ['GDrive/a.md']);

	f.drive.getMeta = async () => ({ id: 'root', mimeType: 'application/vnd.google-apps.folder' });
	f.drive.getStartPageToken = async () => 'start';
	f.drive.listAll = async () => [change.file];
	await f.engine.setPaused(false);
	await f.engine.fullScan();
	assert.equal(text(f.files.get('GDrive/a.md')), '');
	assert.equal(f.index.getFile('a.md').fileId, change.fileId);
	assert.deepEqual(driveCalls, []);
	f.close();
});

test('device reset after a completed root migration makes a fresh backup each time', async () => {
	const f = await fixture({ 'GDrive/a.md': 'first copy' });
	const first = await f.engine.rebuildAtRoot();
	f.put('a.md', 'second copy');
	const second = await f.engine.resetDeviceSync();
	f.put('a.md', 'third copy');
	const third = await f.engine.resetDeviceSync();

	assert.equal(new Set([first, second, third]).size, 3);
	for (const [directory, content] of [[first, 'first copy'], [second, 'second copy'], [third, 'third copy']]) {
		assert.equal(new TextDecoder().decode(f.disk.get(`${directory}/0.bin`)), content);
	}
	assert.equal(f.files.has('a.md'), false);
	assert.equal(f.settings.mountMode, 'vaultRoot');
	f.close();
});
