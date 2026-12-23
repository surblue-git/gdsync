import { FileView, Notice, TFile, TFolder } from "obsidian";
import { AuthError } from "./auth";
import {
	ApiError,
	DriveClient,
	FOLDER_MIME,
	GOOGLE_APPS_PREFIX,
	NetworkError,
} from "./drive-client";
import { FileIndex } from "./file-index";
import { t } from "./i18n";
import { StatusDisplay } from "./status";
import { DriveChange, DriveItemMeta, IndexEntry } from "./types";
import { UploadQueue } from "./upload-queue";
import { sanitizeName, legacySpacedName, VaultOps } from "./vault-ops";
import type GdsyncPlugin from "./main";
import { mountBase, relativePath, vaultPath, protectedPath, driveAliasId } from "./sync-paths";
import type { MountMode } from "./sync-paths";
import { attachmentReferences, freshLinkCache, invalidateLinkCache } from "./attachment-links";
import { MountMigration } from "./mount-migration";
import { RootRebuild } from "./root-rebuild";
import { md5Hex, md5HexCooperative } from "./content-md5";
import { MAX_LEDGER_BYTES, mergeWritingExLedger, WRITING_EX_LEDGER } from "./writing-ex-ledger";
import { PendingRecovery, RecoveryPlan, RecoveryProgress, RecoveryResult } from "./pending-recovery";

const MIME_BY_EXT: Record<string, string> = {
	md: "text/markdown",
	txt: "text/plain",
	json: "application/json",
	canvas: "application/json",
	csv: "text/csv",
	html: "text/html",
	css: "text/css",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	svg: "image/svg+xml",
	pdf: "application/pdf",
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	wav: "audio/wav",
	mp4: "video/mp4",
	mov: "video/quicktime",
};

function mimeFor(ext: string): string {
	return MIME_BY_EXT[ext.toLowerCase()] || "application/octet-stream";
}

function ts(s?: string): number {
	return s ? new Date(s).getTime() : 0;
}

function num(s?: string): number {
	return s ? parseInt(s, 10) || 0 : 0;
}

function parentOf(rel: string): string {
	const i = rel.lastIndexOf("/");
	return i < 0 ? "" : rel.slice(0, i);
}

function joinPath(parent: string, name: string): string {
	return parent ? `${parent}/${name}` : name;
}

function baseName(p: string): string {
	const i = p.lastIndexOf("/");
	return i < 0 ? p : p.slice(i + 1);
}

/** Drive permits identical sibling names. Keep each remote identity separately. */
function driveAliasName(name: string, id: string): string {
	const dot = name.lastIndexOf(".");
	const ext = dot > 0 ? name.slice(dot) : "";
	let stem = dot > 0 ? name.slice(0, dot) : name;
	while (new TextEncoder().encode(stem).byteLength > 150) stem = Array.from(stem).slice(0, -1).join("");
	return `${stem} (Drive ${id.replace(/[^a-zA-Z0-9_-]/g, "_")})${ext}`;
}

/** Older scans used ordinal aliases; keep their ID binding until explicitly repaired. */
export function legacyDriveAlias(alias: string, name: string): boolean {
	const dot = name.lastIndexOf(".");
	const stem = dot > 0 ? name.slice(0, dot) : name;
	const ext = dot > 0 ? name.slice(dot) : "";
	if (!alias.startsWith(`${stem} (`) || !alias.endsWith(`)${ext}`)) return false;
	const ordinal = alias.slice(stem.length + 2, alias.length - ext.length - 1);
	return /^[1-9][0-9]*$/.test(ordinal);
}

function ordinalName(name: string, ordinal: number): string {
	const dot = name.lastIndexOf(".");
	return dot > 0 ? `${name.slice(0, dot)} (${ordinal})${name.slice(dot)}` : `${name} (${ordinal})`;
}

function isDriveAlias(candidate: string, name: string, id: string): boolean {
	const alias = driveAliasName(name, id);
	return candidate === alias || legacyDriveAlias(candidate, alias);
}

function utf8(data: ArrayBuffer): string | undefined {
	try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data); }
	catch { return undefined; }
}

function rememberLedgerBase(rel: string | null, entry: IndexEntry, data: ArrayBuffer, hash: string): void {
	if (rel === WRITING_EX_LEDGER && data.byteLength <= MAX_LEDGER_BYTES && entry.hydratedMd5 === hash) {
		entry.ledgerBase = utf8(data);
	}
}

function conflictStamp(): string {
	const d = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function yieldToUI(): Promise<void> {
	const scheduler = (globalThis as typeof globalThis & { scheduler?: { yield?: () => Promise<void> } }).scheduler;
	if (scheduler?.yield) return scheduler.yield();
	return new Promise((resolve) => setTimeout(resolve, 0));
}

const FULL_LOCAL_CHECK_INTERVAL_MS = 10 * 60 * 1000;
const LOCAL_AUDIT_BATCH_SIZE = 32;
const LOCAL_AUDIT_SLICE_MS = 40;
const INVENTORY_VERSION = 1;
const INVENTORY_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

type DriveChanges = Awaited<ReturnType<DriveClient["listChanges"]>>;
type PrefetchedChanges = {
	token: string;
	structureRevision: number;
	response: Promise<{ result: DriveChanges } | { error: unknown }>;
};

class SyncPausedError extends Error {}
class RemoteAliasError extends Error {}

export class SyncEngine {
	queue: UploadQueue;
	private locks = new Map<string, Promise<void>>();
	private lockKeys = new WeakMap<IndexEntry, string>();
	private nextLock = 0;
	private scanning = false;
	private syncing = false;
	private folderTasks = new Map<string, Promise<string>>();
	private opsTask: Promise<void> | null = null;
	migrating = false;
	private pendingIssues = new Set<string>();
	private openAttachments = new Set<string>();
	private migrationRunning = false;
	private recoveryRunning = false;
	private step = "";
	private stepAt = 0;
	private recovered = 0;
	private lastError = "";
	private networkFailed = false;
	private parentMetas = new Map<string, Promise<DriveItemMeta>>();
	private parentPaths = new Map<string, string | undefined>();
	private yieldAt = 0;
	private lastFullLocalCheck: number | undefined;
	private audit: { files: TFile[]; cursor: number; checked: number; failed: boolean } | undefined;
	private lastAudit: { checked: number; candidates: number; failed: boolean } | undefined;
	private auditRunning = false;
	private auditEnabled = false;
	private disposed = false;
	private structureRevision = 0;
	private lastProgressAt = 0;
	private metrics: {
		start: number; reason: string; phases: Record<string, number>;
		files: number; bytes: number; hashMs: number; pages: number;
		firstRequestMs?: number; firstTransferMs?: number;
	} | undefined;
	private phaseStarted = 0;
	private phase = "";
	private recentTimings: string[] = [];

	private setStep(text: string): void {
		this.finishPhase();
		this.phase = text;
		this.phaseStarted = performance.now();
		this.lastProgressAt = this.phaseStarted;
		this.step = text;
		this.stepAt = Date.now();
		this.status.setSyncStep(text);
	}

	private updateStep(text: string, complete = false): void {
		const now = performance.now();
		if (!complete && now - this.lastProgressAt < 200) return;
		this.lastProgressAt = now;
		this.step = text;
		this.status.setSyncStep(text);
	}

	private finishPhase(): void {
		if (this.metrics && this.phase) {
			const phases = this.metrics.phases;
			phases[this.phase] = (phases[this.phase] ?? 0) + performance.now() - this.phaseStarted;
		}
	}

	getDiagnostics(): string[] {
		const snap = this.status.getSnapshot();
		const inactive = this.plugin.getInactiveReason();
		const dirty = this.index.dirtyPaths();
		const conflicts = dirty.filter(path => this.index.getFile(path)?.syncState === "conflict");
		return [
			...(inactive ? [inactive] : []),
			this.paused ? (this.isBusy() ? t.syncStopping : t.syncPaused) :
				this.migrating || this.migrationRunning ? t.migrationResume : this.step || t.syncIdle,
			...(this.step ? [t.syncElapsed(Math.floor((Date.now() - this.stepAt) / 1000))] : []),
			...(snap.currentFile ? [snap.currentFile] : []),
			t.syncCounts(Object.keys(this.index.data.files).length, dirty.length,
				this.index.data.incoming?.length ?? 0, this.locks.size),
			...(this.index.data.inventoryVersion === INVENTORY_VERSION ? [
				t.syncInventoryCount(this.index.data.inventoryFileCount ?? 0),
				...(this.index.data.inventoryUnverified?.length ? [t.syncInventoryUnverified(this.index.data.inventoryUnverified.length), ...this.index.data.inventoryUnverified.slice(0, 5)] : []),
			] : [t.syncInventoryRequired]),
			t.syncRecovered(this.recovered),
			...(this.audit ? [t.syncBackgroundCheck(this.audit.cursor, this.audit.files.length),
				t.syncBackgroundReads(this.audit.checked)] : this.lastAudit ? [
				t.syncBackgroundLast(this.lastAudit.checked, this.lastAudit.candidates, this.lastAudit.failed)
			] : []),
			...(dirty.length ? [t.syncPendingFiles, ...dirty.slice(0, 8)] : []),
			...(conflicts.length ? [t.syncConflictDetails(conflicts.length), ...conflicts.slice(0, 8)] : []),
			...(this.lastError ? [this.lastError] : []),
			...Object.values(this.index.data.incomingErrors ?? {}).slice(0, 8),
			...this.recentTimings,
		];
	}

	constructor(
		private plugin: GdsyncPlugin,
		private drive: DriveClient,
		private index: FileIndex,
		private ops: VaultOps,
		private status: StatusDisplay
	) {
		this.drive.onRequest = (transfer) => {
			const metrics = this.metrics;
			if (!metrics) return;
			const elapsed = performance.now() - metrics.start;
			metrics.firstRequestMs ??= elapsed;
			if (transfer) metrics.firstTransferMs ??= elapsed;
		};
		this.queue = new UploadQueue(
			(path) => this.performUpload(path),
			() => this.plugin.settings.uploadDebounceSec * 1000
		);
		if (this.paused) void this.queue.pause();
	}

	get paused(): boolean { return this.plugin.settings.syncPaused === true; }

	/** Persist the pause immediately; finish any in-flight write before allowing relocation. */
	async setPaused(paused: boolean): Promise<void> {
		if (this.migrationRunning || this.recoveryRunning) throw new Error(t.syncAlreadyRunning);
		if (!paused && this.isBusy()) throw new Error(t.syncStopping);
		this.plugin.settings.syncPaused = paused;
		this.lastFullLocalCheck = undefined;
		this.audit = undefined;
		this.status.setBackgroundCheck("");
		if (paused) void this.queue.pause();
		await this.plugin.saveSettings();
		if (!paused) this.resumeQueue();
	}

	private checkpoint(): void {
		if (this.paused || this.disposed) throw new SyncPausedError(t.syncPaused);
	}

	private async checkpointUI(): Promise<void> {
		if (performance.now() >= this.yieldAt) {
			await yieldToUI();
			this.yieldAt = performance.now() + 25;
		}
		this.checkpoint();
	}

	private resumeQueue(): void {
		if (!this.paused && this.index.data.inventoryVersion === INVENTORY_VERSION) this.queue.resume();
	}

	// ---------------- パスヘルパー ----------------

	basePath(): string {
		return mountBase(this.plugin.settings.mountMode, this.plugin.settings.baseFolder);
	}

	toVault(rel: string): string {
		return vaultPath(this.basePath(), rel);
	}

	/** Vault パス → ベースフォルダ相対パス。対象外なら null、ベース自身は "" */
	toRel(vaultPath: string): string | null {
		return relativePath(this.basePath(), vaultPath);
	}

	private assertTarget(): void {
		const reason = this.plugin.getInactiveReason();
		if (reason) throw new Error(reason);
	}

	canChangeTarget(): boolean {
		return this.targetChangeBlockReason() === null;
	}

	targetChangeBlockReason(): string | null {
		if (!this.index.ready) return this.plugin.getInactiveReason() ?? t.syncInitializing;
		if (this.migrating || this.migrationRunning) return t.migrationResume;
		if (this.isBusy()) return t.syncAlreadyRunning;
		const data = this.index.data;
		const files = Object.keys(data.files).length;
		const folders = Object.keys(data.folders).length;
		const incoming = data.incoming?.length ?? 0;
		const pending = data.pendingOps.length;
		return files || folders || incoming || pending ? t.targetRegistered(files, folders, pending, incoming) : null;
	}

	rootChangeBlockReason(): string | null {
		const blocked = this.targetChangeBlockReason();
		const data = this.index.data;
		return !this.index.ready || this.isBusy() || Object.keys(data.files).length ||
			data.pendingOps.length || data.incoming?.length ? blocked : null;
	}

	/** Correct an unpopulated target only after validating it and saving its old IDs. */
	async changeDriveFolder(id: string, displayName?: string): Promise<void> {
		if (id === this.plugin.settings.rootFolderId && id === this.index.data.rootFolderId) return;
		const blocked = this.rootChangeBlockReason();
		if (blocked) throw new Error(blocked);
		const meta = await this.drive.getMeta(id, "id,name,mimeType,trashed");
		if (meta.trashed || meta.mimeType !== FOLDER_MIME) throw new Error(t.rootNotFolder(id));
		// A scan/edit might have started while metadata was being fetched.
		const changed = this.rootChangeBlockReason();
		if (changed) throw new Error(changed);
		this.migrating = true;
		let replaced = false;
		try {
			await this.queue.pause();
			const adapter = this.plugin.app.vault.adapter;
			const directory = `${this.plugin.manifest.dir}/target-change-backup`;
			if (!await adapter.exists(directory)) await adapter.mkdir(directory);
			const backup = `${directory}/${Date.now()}-${crypto.getRandomValues(new Uint32Array(1))[0]}.json`;
			const snapshot = JSON.stringify({ index: this.index.data, settings: {
				rootFolderId: this.plugin.settings.rootFolderId, rootFolderName: this.plugin.settings.rootFolderName,
				mountMode: this.plugin.settings.mountMode, baseFolder: this.plugin.settings.baseFolder,
			} });
			await adapter.write(backup, snapshot);
			if (await adapter.read(backup) !== snapshot) throw new Error("Target backup verification failed");
			// Old folder IDs belong to the old Drive root; never reuse them in the new root.
			replaced = true;
			this.index.reset(id);
			this.index.data.mountBase = this.basePath();
			this.plugin.settings.rootFolderId = id;
			this.plugin.settings.rootFolderName = displayName ?? meta.name;
			await this.index.flush();
			await this.plugin.saveSettings();
		} catch (error) {
			// If either checkpoint write failed, require a reload before any Drive writes.
			if (replaced) this.index.ready = false;
			throw error;
		} finally {
			this.migrating = false;
			this.resumeQueue();
		}
	}

	/** A folder-only checkpoint has no file baselines to relocate. Keep its Drive IDs. */
	mountChangeBlockReason(mode: MountMode, baseFolder: string): string | null {
		const blocked = this.targetChangeBlockReason();
		const data = this.index.data;
		if (!this.index.ready || this.isBusy() || Object.keys(data.files).length ||
			data.pendingOps.length || data.incoming?.length) return blocked;
		if ((data.rootFolderId && data.rootFolderId !== this.plugin.settings.rootFolderId) ||
			(data.mountBase !== undefined && data.mountBase !== this.basePath())) return t.targetChanged;
		let nextBase: string;
		try { nextBase = mountBase(mode, baseFolder); } catch { return t.syncBaseMissing; }
		const oldBase = this.basePath();
		if (nextBase === oldBase) return null;
		// Even unindexed/empty files require the existing content-preserving migration.
		if (this.plugin.app.vault.getFiles().some(file => relativePath(oldBase, file.path) !== null)) {
			return t.mountFilesPresent;
		}
		for (const rel of Object.keys(data.folders)) {
			let destination: string;
			try { destination = vaultPath(nextBase, rel); } catch { return t.targetChanged; }
			if (destination && protectedPath(destination, this.plugin.app.vault.configDir)) return t.targetChanged;
			for (const path of [destination, ...destination.split("/").map((_, i, parts) => parts.slice(0, i).join("/"))]) {
				if (path && this.plugin.app.vault.getAbstractFileByPath(path) instanceof TFile) return t.mountFolderCollision(path);
			}
		}
		return null;
	}

	async changeMount(mode: MountMode, baseFolder: string): Promise<void> {
		const blocked = this.mountChangeBlockReason(mode, baseFolder);
		if (blocked) throw new Error(blocked);
		const oldBase = this.basePath();
		const nextBase = mountBase(mode, baseFolder);
		this.plugin.settings.mountMode = mode;
		this.plugin.settings.baseFolder = baseFolder;
		this.index.data.mountBase = nextBase;
		if (nextBase !== oldBase) {
			// Match the existing root files to Drive identities before allowing uploads.
			this.index.data.changesPageToken = null;
			this.index.data.lastFullScan = 0;
		}
		this.index.markDirty();
		await this.index.flush();
		await this.plugin.saveSettings();
	}

	isBusy(): boolean {
		return this.scanning || this.syncing || this.migrating || this.migrationRunning || !!this.opsTask || this.locks.size > 0 || this.folderTasks.size > 0;
	}

	private async runPendingRecovery<T>(work: (recovery: PendingRecovery) => Promise<T>): Promise<T> {
		this.assertTarget();
		if (this.isBusy()) throw new Error(t.syncAlreadyRunning);
		this.syncing = this.recoveryRunning = true;
		try {
			await this.queue.pause();
			await Promise.all(Array.from(this.locks.values()));
			// Diagnosis must not use parentPathOf(): that normal-sync helper can create folders.
			const checkedFolders = new Map<string, Promise<boolean>>();
			const verifyFolder = async (path: string, id: string | undefined): Promise<boolean> => {
				if (!path) return id === this.plugin.settings.rootFolderId;
				if (!id || this.index.getFolderId(path) !== id) return false;
				let request = checkedFolders.get(path);
				if (!request) {
					request = (async () => {
						const folder = await this.drive.getMeta(id, "id,name,mimeType,parents,trashed");
						const name = sanitizeName(folder.name);
						return folder.id === id && !folder.trashed && folder.mimeType === FOLDER_MIME &&
							(baseName(path) === name || baseName(path) === driveAliasName(name, id) || legacyDriveAlias(baseName(path), name)) &&
							await verifyFolder(parentOf(path), folder.parents?.[0]);
					})();
					checkedFolders.set(path, request);
				}
				return request;
			};
			const recovery = new PendingRecovery(this.plugin, this.drive, async (rel, meta) => {
				const name = sanitizeName(meta.name);
				return (baseName(rel) === name || baseName(rel) === legacySpacedName(meta.name) || isDriveAlias(baseName(rel), name, meta.id) ||
					(this.index.pathById(meta.id) === rel && legacyDriveAlias(baseName(rel), name))) &&
					await verifyFolder(parentOf(rel), meta.parents?.[0]);
			}, rel => this.isExcluded(rel));
			return await work(recovery);
		} finally {
			this.syncing = this.recoveryRunning = false;
			this.resumeQueue();
		}
	}

	inspectPendingRecovery(progress?: RecoveryProgress): Promise<RecoveryPlan> {
		return this.runPendingRecovery(recovery => recovery.inspect(progress));
	}

	restorePendingFromDrive(plan: RecoveryPlan, selected: string[], progress?: RecoveryProgress, allowDriveRepair = false): Promise<RecoveryResult> {
		return this.runPendingRecovery(recovery => recovery.apply(plan, selected, progress, allowDriveRepair));
	}

	private rememberLocal(file: TFile, entry: IndexEntry): void {
		entry.localMtime = file.stat.mtime;
		entry.localSize = file.stat.size;
	}

	async restoreMigrationState(): Promise<void> {
		this.migrating = await new RootRebuild(this.plugin).pending() || await new MountMigration(this.plugin).pending();
		if (this.migrating) new Notice(t.migrationResume, 15000);
	}

	rebuildAtRoot(): Promise<string> {
		return this.rebuildDevice();
	}

	async resetDeviceSync(): Promise<string> {
		return this.rebuildDevice(this.basePath());
	}

	/** Escape a broken sync without uploading old edits, deletes or empty stubs. */
	private async rebuildDevice(base?: string): Promise<string> {
		if (!this.index.ready) throw new Error("GDSync: 同期記録の初期化を待ってから実行してください。");
		if (this.migrationRunning || this.recoveryRunning) throw new Error(t.syncAlreadyRunning);
		if (!this.plugin.settings.rootFolderId) throw new Error(t.noFolderSelected);
		this.migrationRunning = true;
		this.plugin.settings.syncPaused = true;
		this.plugin.settings.syncOnStartup = false;
		const rebuild = new RootRebuild(this.plugin);
		try {
			await this.plugin.saveSettings();
			await this.queue.pause();
			while (this.syncing || this.scanning) await new Promise(resolve => setTimeout(resolve, 25));
			await Promise.all([...this.locks.values(), ...this.folderTasks.values()]);
			if (this.opsTask) await this.opsTask;
			if (base !== undefined && await new MountMigration(this.plugin).pending()) throw new Error(t.resetResumeOriginal);
			this.migrating = true;
			for (const path of this.index.dirtyPaths()) this.queue.cancel(path);
			const directory = await rebuild.run(base, rel => this.isExcluded(rel));
			this.pendingIssues.clear();
			this.parentMetas.clear();
			this.parentPaths.clear();
			this.ops.suppressor.clear();
			return directory;
		} finally {
			try { this.migrating = await rebuild.pending() || await new MountMigration(this.plugin).pending(); }
			finally { this.migrationRunning = false; this.status.endProgress(); }
		}
	}

	async migrateToRoot(): Promise<string[]> {
		// A resumable journal must never bypass a failed index initialization.
		if (!this.index.ready) throw new Error(this.plugin.getInactiveReason() ?? t.syncInitializing);
		if (this.syncing || this.scanning || this.migrationRunning) throw new Error(t.syncAlreadyRunning);
		this.migrationRunning = true;
		const migration = new MountMigration(this.plugin);
		try {
			const pending = await migration.pending();
			if (!pending) this.assertTarget();
			if (this.index.data.pendingOps.length || this.index.data.incoming?.length) throw new Error(t.migrationPendingOps);
			this.migrating = true;
			try {
				await this.queue.pause();
				await Promise.all(Array.from(this.locks.values()));
				if (this.opsTask) await this.opsTask;
				if (!pending) {
					for (const [rel, entry] of Object.entries(this.index.data.files)) {
						if (!/\.(md|canvas)$/i.test(rel) || entry.hydrated) continue;
						this.status.progress(`${t.migrateRoot}: ${rel}`);
						await this.hydrateStubRel(rel);
						if (!entry.hydrated) throw new Error(`${t.uncheckedStub}: ${rel}`);
					}
					await new Promise((resolve) => setTimeout(resolve, 250));
				}
				const warnings = await migration.run();
				this.migrating = false;
				this.ops.suppressor.clear();
				return warnings;
			} finally {
				this.migrating = await migration.pending();
				this.status.endProgress();
				if (!this.migrating) this.resumeQueue();
			}
		} finally { this.migrationRunning = false; }
	}

	/**
	 * Detect edits made while the app was closed. Stat values are only hints: the
	 * content hash is authoritative so same-size edits with a preserved mtime are safe.
	 */
	private fileGuard(rel: string, file: TFile, entry: IndexEntry): () => boolean {
		const { mtime, size } = file.stat;
		const { path } = file;
		const { revision, fileId, dirty } = entry;
		return () => this.index.getFile(rel) === entry && entry.fileId === fileId &&
			entry.revision === revision && entry.dirty === dirty &&
			file.path === path && this.ops.getFile(path) === file &&
			file.stat.mtime === mtime && file.stat.size === size;
	}

	/** Stat and event bookkeeping identify the files that need a content check. */
	private needsLocalCheck(file: TFile, rel: string, entry: IndexEntry, full: boolean): boolean {
		if (entry.recoveryOnly || (!entry.hydrated && file.stat.size === 0)) return false;
		return full || !(entry.hydrated && entry.syncState === "clean" && !entry.dirty && entry.fileId &&
			entry.hydratedMd5 && entry.localMd5 === entry.hydratedMd5 &&
			entry.localMtime === file.stat.mtime && entry.localSize === file.stat.size &&
			(rel !== WRITING_EX_LEDGER || entry.ledgerBase));
	}

	private async reconcileLocal(full = true): Promise<void> {
		const candidates: TFile[] = [];
		this.setStep(t.syncInspectingLocal);
		for (const file of this.plugin.app.vault.getFiles()) {
			await this.checkpointUI();
			const rel = this.toRel(file.path);
			if (!rel || this.isExcluded(rel) || this.ops.getFile(file.path) !== file) continue;
			const entry = this.index.getFile(rel);
			if (!entry) { this.trackNewLocalFile(rel); continue; }
			if (this.needsLocalCheck(file, rel, entry, full)) candidates.push(file);
			else if (entry.recoveryOnly || !entry.hydrated) this.rememberLocal(file, entry);
		}
		this.setStep(t.syncReconciling);
		let checked = 0;
		for (const file of candidates) {
			await this.checkpointUI();
			this.updateStep(t.syncCheckProgress(++checked, candidates.length));
			const rel = this.toRel(file.path);
			if (!rel || this.isExcluded(rel) || this.ops.getFile(file.path) !== file) continue;
			const e = this.index.getFile(rel);
			if (!e || !this.needsLocalCheck(file, rel, e, full)) continue;
			const current = this.fileGuard(rel, file, e);
			const data = await this.ops.readBinary(file);
			const started = performance.now();
			const localMd5 = await md5HexCooperative(data, () => this.checkpointUI());
			if (this.metrics) {
				this.metrics.files++;
				this.metrics.bytes += data.byteLength;
				this.metrics.hashMs += performance.now() - started;
			}
			this.checkpoint();
			if (!current()) throw new Error(t.syncLocalChanged(rel));
			if (rel === WRITING_EX_LEDGER && e.fileId && !e.ledgerBase && localMd5 === e.hydratedMd5) {
				rememberLedgerBase(rel, e, data, localMd5);
				if (e.ledgerBase !== undefined) this.index.markDirty();
			}
			if (e.hydrated && e.syncState === "clean" && !e.dirty && e.fileId &&
				localMd5 === e.hydratedMd5 && localMd5 === e.localMd5 &&
				e.localMtime === file.stat.mtime && e.localSize === file.stat.size) continue;
			const previousObserved = e.localMd5 ?? e.hydratedMd5;
			const changedSinceObservation = previousObserved !== undefined && previousObserved !== localMd5;
			e.hydrated = true;
			e.localMd5 = localMd5;
			this.rememberLocal(file, e);

			if (e.syncState === "conflict") {
				e.dirty = true;
			} else if (!e.fileId) {
				e.dirty = true;
				e.syncState = "localChanged";
			} else if (e.hydratedMd5 !== undefined) {
				e.dirty = localMd5 !== e.hydratedMd5;
				e.syncState = e.dirty ? "localChanged" : "clean";
			} else if (e.remoteMd5 && localMd5 === e.remoteMd5) {
				// Legacy entries without a baseline can be proven clean when their bytes
				// match Drive's last observed checksum.
				e.hydratedMd5 = e.remoteMd5;
				e.dirty = false;
				e.syncState = "clean";
			} else {
				// There is no trustworthy common ancestor. Preserve the local bytes and
				// require three-way conflict handling before either side is replaced.
				e.dirty = true;
				e.syncState = "unknown";
			}
			if (changedSinceObservation) e.revision = (e.revision ?? 0) + 1;
			this.index.markDirty();
		}
		this.updateStep(t.syncCheckProgress(candidates.length, candidates.length), true);
		await this.flushIndex();
		if (full) {
			this.lastFullLocalCheck = Date.now();
			this.audit = undefined;
			this.status.setBackgroundCheck("");
			this.auditEnabled = true;
		}
	}

	/** Select registered files whose local bytes can actually be checked. */
	private auditTarget(file: TFile): { rel: string; entry: IndexEntry } | undefined {
		const rel = this.toRel(file.path);
		if (!rel || this.isExcluded(rel) || this.ops.getFile(file.path) !== file) return undefined;
		const entry = this.index.getFile(rel);
		if (!entry || entry.recoveryOnly || entry.dirty || !entry.fileId ||
			(!entry.hydrated && file.stat.size === 0) || (entry.hydrated && !entry.hydratedMd5)) return undefined;
		return { rel, entry };
	}

	/** Verify clean files in short idle batches. Never clear dirty state here. */
	async auditLocalInBackground(): Promise<void> {
		if (!this.auditEnabled || this.disposed || this.paused || this.auditRunning || this.isBusy() ||
			!this.plugin.isActive() || !this.index.data.changesPageToken) return;
		if (!this.audit) {
			if (this.lastFullLocalCheck !== undefined &&
				Date.now() - this.lastFullLocalCheck < FULL_LOCAL_CHECK_INTERVAL_MS) return;
			// Zero-byte placeholders require no content read. They must not consume
			// the per-batch budget or inflate content-verification progress.
			this.audit = {
				files: this.plugin.app.vault.getFiles().filter(file => this.auditTarget(file)),
				cursor: 0, checked: 0, failed: false,
			};
		}
		const audit = this.audit;
		this.auditRunning = true;
		this.status.setBackgroundCheck(audit.files.length ? t.syncBackgroundCheck(audit.cursor, audit.files.length) : "");
		const start = performance.now();
		try {
			for (let n = 0; n < LOCAL_AUDIT_BATCH_SIZE && audit.cursor < audit.files.length; n++) {
				if (this.disposed || this.paused || this.isBusy() || this.audit !== audit ||
					!this.plugin.isActive() || performance.now() - start >= LOCAL_AUDIT_SLICE_MS) break;
				const file = audit.files[audit.cursor++];
				const target = this.auditTarget(file);
				if (!target) continue;
				const { rel, entry } = target;
				// A per-file lock serializes auditing with download, eviction and upload.
				try {
					await this.withLock(rel, async () => {
						if (this.disposed || this.paused || this.index.getFile(rel) !== entry ||
							entry.dirty || this.ops.getFile(file.path) !== file || this.toRel(file.path) !== rel) return;
						audit.checked++;
						if (!await this.verifyLocalBaseline(rel, file, entry)) await this.index.flush();
					});
					// Let withLock remove its settled promise before testing whether the engine is idle again.
					await Promise.resolve();
				} catch (e) {
					audit.failed = true;
					if (!(e instanceof SyncPausedError)) console.warn("gdsync: background local check failed", rel, e);
				}
			}
			if (this.audit === audit && audit.cursor === audit.files.length) {
				this.lastFullLocalCheck = audit.failed ? undefined : Date.now();
				this.lastAudit = { checked: audit.checked, candidates: audit.files.length, failed: audit.failed };
				this.audit = undefined;
			}
		} finally {
			this.auditRunning = false;
			this.status.setBackgroundCheck(this.audit ? t.syncBackgroundCheck(this.audit.cursor, this.audit.files.length) : "");
		}
	}

	dispose(): void {
		this.disposed = true;
		this.audit = undefined;
		this.status.setBackgroundCheck("");
		this.queue.clear();
	}

	private async flushIndex(): Promise<void> {
		const started = performance.now();
		try { await this.index.flush(); }
		finally {
			if (this.metrics) {
				const phases = this.metrics.phases;
				phases.indexFlush = (phases.indexFlush ?? 0) + performance.now() - started;
			}
		}
	}

	private isExcluded(rel: string): boolean {
		if (protectedPath(rel, this.plugin.app.vault.configDir) ||
			protectedPath(this.toVault(rel), this.plugin.app.vault.configDir)) return true;
		const patterns = this.plugin.settings.excludePatterns
			.split("\n")
			.map((p) => p.trim())
			.filter((p) => p.length > 0);
		if (patterns.some((p) => rel === p || rel.includes(p))) return true;
		// 自己増殖ガード: Drive ツリー内にミラー先と同名のフォルダが現れた場合は必ず除外する。
		// baseFolder が PC 側で Drive 同期対象と重なっていると、GDSync が作ったローカルの
		// ミラーフォルダを外部の同期クライアント(Drive for Desktop等)が拾ってDriveへ
		// アップロードしてしまい、次のスキャンでそれを再度ミラーする無限入れ子ループが起きる。
		const baseName = this.basePath().split("/").pop()?.toLowerCase();
		if (baseName) {
			const segments = rel.toLowerCase().split("/");
			if (segments.includes(baseName)) return true;
		}
		return false;
	}

	/** 常時フル同期パターンに一致するか（スタブにせず実体を保つ対象） */
	private isEager(rel: string): boolean {
		const patterns = this.plugin.settings.eagerSyncPatterns
			.split("\n")
			.map((p) => p.trim())
			.filter((p) => p.length > 0);
		if (patterns.length === 0) return false;
		return patterns.some((p) => rel === p || rel.includes(p));
	}

	/**
	 * まだ実体を持たない1ファイル（スタブ）を即時ハイドレートする。
	 * 呼び出し側で当該 rel のロックを取得していないこと（内部で withLock を取る）。
	 */
	private async hydrateStubRel(rel: string): Promise<void> {
		const file = this.ops.getFile(this.toVault(rel));
		if (!file) return;
		await this.withLock(rel, async () => {
			// 別経路で状態が変わっている場合に備えロック取得後に再判定
			const e = this.index.getFile(rel);
			if (!e || !e.fileId || e.hydrated || e.dirty || e.tooLarge) return;
			await this.downloadInto(file, e);
		});
	}

	/** eager 指定に一致するスタブを一括で実体化する（フルスキャン後・起動時・設定変更時） */
	async hydrateEagerFiles(): Promise<void> {
		if (this.paused || !this.plugin.settings.eagerSyncPatterns.trim()) return;
		for (const rel of Object.keys(this.index.data.files)) {
			if (this.paused) return;
			if (this.isEager(rel)) await this.hydrateStubRel(rel);
		}
	}

	/**
	 * 開いたノートが埋め込む/リンクする添付（画像等）をハイドレートする。
	 * 埋め込み画像は Obsidian のレンダラが直接読むだけで file-open が発火しないため、
	 * スタブのままだと表示されない。ノートを開いた時にその添付だけを取得する
	 * （オンデマンドの利点を保ったまま、見ているノートの画像は自動で揃う）。
	 */
	async hydrateEmbedsOf(file: TFile): Promise<void> {
		if (this.paused || this.migrating || this.scanning) return;
		if (file.extension !== "md") return;
		const cache = this.plugin.app.metadataCache.getFileCache(file);
		if (!cache) return;
		const refs = [...(cache.embeds ?? []), ...(cache.links ?? [])];
		if (refs.length === 0) return;
		const seen = new Set<string>();
		for (const ref of refs) {
			if (this.paused) return;
			const dest = this.plugin.app.metadataCache.getFirstLinkpathDest(
				ref.link,
				file.path
			);
			if (!dest || dest.path === file.path) continue;
			const rel = this.toRel(dest.path);
			if (rel === null || rel === "" || this.isExcluded(rel)) continue;
			if (seen.has(rel)) continue;
			seen.add(rel);
			const entry = this.index.getFile(rel);
			if (!entry || !entry.fileId || entry.dirty || entry.tooLarge) {
				continue;
			}
			this.openAttachments.add(rel);
			entry.lastAccess = Date.now();
			if (dest.extension === "md") await this.hydrateStubRel(rel);
			else await this.onFileOpen(dest);
		}
	}

	async diagnoseAttachments(): Promise<string[]> {
		const issues: string[] = [];
		for (const file of this.plugin.app.vault.getMarkdownFiles()) {
			const rel = this.toRel(file.path);
			if (!rel || this.isExcluded(rel)) continue;
			const entry = this.index.getFile(rel);
			if (entry && !entry.hydrated) { issues.push(`${file.path}: ${t.uncheckedStub}`); continue; }
			for (const ref of attachmentReferences(this.plugin.app, file)) {
				const target = ref.file ? this.toRel(ref.file.path) : null;
				const reason = !ref.file ? t.linkMissing : !target || this.isExcluded(target) ? t.linkOutside
					: this.index.getFile(target)?.dirty ? t.linkPending : null;
				if (reason) issues.push(`${file.path} → ${ref.link}: ${reason}`);
			}
		}
		return issues;
	}

	private async uploadAttachments(file: TFile, text: string): Promise<boolean> {
		if (file.extension !== "md") return true;
		if (!freshLinkCache(this.plugin.app, file, text)) return false;
		for (const ref of attachmentReferences(this.plugin.app, file)) {
			const rel = ref.file ? this.toRel(ref.file.path) : null;
			if (!ref.file || !rel || this.isExcluded(rel)) { this.pendingIssues.add(file.path); return false; }
			if (!this.index.getFile(rel)) this.trackNewLocalFile(rel);
			if (this.index.getFile(rel)?.dirty) await this.performUpload(rel);
			if (this.index.getFile(rel)?.dirty || !this.index.getFile(rel)?.fileId) return false;
		}
		return true;
	}

	/** per-file 直列化。ハイドレートとアップロードの競走を防ぐ */
	private withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
		const entry = this.index.getFile(key);
		if (entry) {
			let stableKey = this.lockKeys.get(entry);
			if (!stableKey) { stableKey = `file:${++this.nextLock}`; this.lockKeys.set(entry, stableKey); }
			key = stableKey;
		}
		const prev = this.locks.get(key) || Promise.resolve();
		const run = prev.then(fn, fn);
		const settled = run.then(() => undefined, () => undefined);
		this.locks.set(key, settled);
		void settled.then(() => { if (this.locks.get(key) === settled) this.locks.delete(key); });
		return run;
	}

	private isFileOpen(rel: string): boolean {
		const vaultPath = this.toVault(rel);
		let open = false;
		this.plugin.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view instanceof FileView && leaf.view.file?.path === vaultPath) {
				open = true;
			}
		});
		return open;
	}

	/** rel のファイルがいずれかのリーフで開かれているか（外部イベントからの利用可）。 */
	isFileOpenPublic(rel: string): boolean {
		return this.isFileOpen(rel);
	}

	// ---------------- 初回/フルスキャン ----------------

	/**
	 * Drive 全体を一括リストしてツリーを再構成し、スタブを生成する。
	 * 冪等: 既存スタブ・既存インデックスとの差分のみ適用。
	 */
	async fullScan(internal = false): Promise<void> {
		if (this.paused) return;
		try { this.assertTarget(); } catch (e) {
			if (internal) throw e;
			this.notifyError(t.scanFailed, e); return;
		}
		const s = this.plugin.settings;
		if (!s.rootFolderId) {
			new Notice(t.noFolderSelected);
			return;
		}
		if (this.scanning || this.migrationRunning || (this.syncing && !internal)) {
			new Notice(t.scanAlreadyRunning);
			return;
		}
		this.scanning = true;
		this.setStep(t.syncScanning);
		try {
			await this.queue.pause();
			await Promise.all(Array.from(this.locks.values()));
			if (this.opsTask) await this.opsTask;
			// ルートフォルダの実在＆種別を検証。無効なIDだと BFS が空振りして
			// 「既存は見えるが新規だけ永遠に同期されない」紛らわしい失敗になるため、
			// リスト取得の前に弾いて明確に通知する。
			try {
				const rootMeta = await this.drive.getMeta(
					s.rootFolderId,
					"id,mimeType,trashed"
				);
				if (rootMeta.trashed || rootMeta.mimeType !== FOLDER_MIME) {
					throw new Error(t.rootNotFolder(s.rootFolderId));
				}
			} catch (e) {
				if (e instanceof ApiError && e.status === 404) {
					throw new Error(t.rootNotFound(s.rootFolderId));
				}
				throw e;
			}
			if (this.index.data.changesPageToken && this.index.data.inventoryVersion !== INVENTORY_VERSION) {
				// Keep the old partial checkpoint independently of the rolling index.json.bak.
				const adapter = this.plugin.app.vault.adapter;
				const directory = `${this.plugin.manifest.dir}/inventory-backup`;
				if (!await adapter.exists(directory)) await adapter.mkdir(directory);
				const path = `${directory}/${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
				const snapshot = JSON.stringify(this.index.data);
				await adapter.write(path, snapshot);
				if (await adapter.read(path) !== snapshot) throw new Error(t.indexRecoveryFailed);
			}
			// An invalid root must not populate an otherwise empty local checkpoint.
			await this.reconcileLocal();
			this.setStep(t.syncScanning);
			this.status.progress(t.listingDriveFiles);
			const scanRevision = this.structureRevision;
			const checkInventory = () => {
				this.checkpoint();
				this.assertTarget();
				if (this.structureRevision !== scanRevision) throw new Error(t.syncLocalChanged(this.basePath()));
			};
			// リスト取得前にトークンを確保 → スキャン中の変更を取りこぼさない
			const startToken = await this.drive.getStartPageToken();
			const items = await this.drive.listAll((count) =>
				this.status.progress(t.listingDriveFilesCount(count)),
				checkInventory, s.rootFolderId
			);
			checkInventory();
			this.parentMetas.clear();
			this.parentPaths.clear();

			// parents ポインタからツリー再構成（BFS）
			const children = new Map<string, DriveItemMeta[]>();
			for (const it of items) {
				await this.checkpointUI();
				const p = it.parents?.[0];
				if (!p) continue;
				let list = children.get(p);
				if (!list) {
					list = [];
					children.set(p, list);
				}
				list.push(it);
			}

			const remoteFiles = new Map<string, DriveItemMeta>(); // rel → meta
			const remoteFolders = new Map<string, string>(); // rel → id
			const remoteIds = new Set<string>();
			const pendingIds = new Set(this.index.data.pendingOps.map(op => op.fileId));
			const deferredFolders: DriveChange[] = [];
			const scanIncoming = new Map((this.index.data.incoming ?? []).map(change => [change.fileId, change]));
			const queue: Array<{ id: string; rel: string }> = [
				{ id: s.rootFolderId, rel: "" },
			];
			for (let cursor = 0; cursor < queue.length; cursor++) {
				await this.checkpointUI();
				checkInventory();
				const cur = queue[cursor];
				const kids = (children.get(cur.id) || []).sort((a, b) => a.id.localeCompare(b.id));
				const usedNames = new Set<string>();
				const reservedNames = new Map<string, string>();
				for (const kid of kids) {
					const known = this.index.pathById(kid.id);
					if (known && parentOf(known) === cur.rel && isDriveAlias(baseName(known), sanitizeName(kid.name), kid.id)) {
						reservedNames.set(baseName(known).toLowerCase(), kid.id);
					}
				}
				for (const kid of kids) {
					if (kid.trashed) continue;
					if (remoteIds.has(kid.id)) continue;
					const isFolder = kid.mimeType === FOLDER_MIME;
					{
						if (!isFolder && kid.mimeType.startsWith(GOOGLE_APPS_PREFIX)) continue;
						if (kid.shortcutDetails) continue;
					}
					let name = sanitizeName(kid.name);
					{
						const canonical = joinPath(cur.rel, name);
						const known = this.index.pathById(kid.id);
						const alias = driveAliasName(name, kid.id);
						const occupantId = this.index.getFolderId(canonical) || this.index.getFile(canonical)?.fileId;
						if (known && parentOf(known) === cur.rel && (legacyDriveAlias(baseName(known), name) ||
							baseName(known) === legacySpacedName(kid.name) || isDriveAlias(baseName(known), name, kid.id))) name = baseName(known);
						else if ((occupantId && occupantId !== kid.id) ||
							(isFolder ? !!this.ops.getFile(this.toVault(canonical)) : !!this.ops.getFolder(this.toVault(canonical)))) name = alias;
					}
					const nameTaken = (candidate: string) => {
						const key = candidate.toLowerCase();
						return usedNames.has(key) || (reservedNames.has(key) && reservedNames.get(key) !== kid.id);
					};
					// Drive permits duplicate names, including names that resemble our aliases.
					if (nameTaken(name)) {
						let n = 1;
						while (nameTaken(ordinalName(name, n))) n++;
						name = ordinalName(name, n);
					}
					usedNames.add(name.toLowerCase());
					let rel = joinPath(cur.rel, name);
					if (this.isExcluded(rel)) continue;
					remoteIds.add(kid.id);
					const known = this.index.pathById(kid.id);
					if (pendingIds.has(kid.id) && !known) continue;
					if (isFolder) {
						// Keep a known folder identity and its local descendants until the change
						// can be applied by the normal structure handler. Never bind the same ID twice.
						if (known && known !== rel && this.index.getFolderId(known) === kid.id) {
							if (!pendingIds.has(kid.id)) deferredFolders.push({ fileId: kid.id, file: kid, removed: false });
							rel = known;
						}
						remoteFolders.set(rel, kid.id);
						queue.push({ id: kid.id, rel });
					} else {
						remoteFiles.set(rel, kid);
					}
				}
			}

			// 診断ログ（開発者コンソール用）
			console.debug(
				`gdsync: fullScan — total items=${items.length}, ` +
				`folders=${remoteFolders.size}, files=${remoteFiles.size}`
			);
			if (remoteFiles.size === 0 && remoteFolders.size > 0) {
				new Notice(t.foldersNoFiles, 15000);
			}

			// --- ローカルへ反映 ---
			this.status.progress(t.creatingFolders);
			await this.ops.ensureFolder(this.basePath());
			await this.ops.ensureNoMedia(this.basePath());
			const sortedFolders = Array.from(remoteFolders.keys()).sort(
				(a, b) => a.split("/").length - b.split("/").length
			);
			for (const rel of sortedFolders) {
				await this.checkpointUI();
				checkInventory();
				const id = remoteFolders.get(rel)!;
				const known = this.index.pathById(id);
				const occupied = this.index.getFolderId(rel);
				if ((known !== undefined && known !== rel) || (occupied && occupied !== id)) throw new Error(t.syncLocalChanged(rel));
				await this.ops.ensureFolder(this.toVault(rel));
				checkInventory();
				this.index.setFolder(rel, id);
				if (!pendingIds.has(id)) scanIncoming.delete(id);
			}
			for (const change of deferredFolders) scanIncoming.set(change.fileId, change);

			const maxSize = s.maxFileSizeMB * 1024 * 1024;
			let created = 0;
			let failed = 0;
			let firstError: string | null = null;
			let i = 0;
			for (const [rel, meta] of remoteFiles) {
				await this.checkpointUI();
				checkInventory();
				i++;
				try {
					if (pendingIds.has(meta.id)) continue;
					const known = this.index.pathById(meta.id);
					if (known && known !== rel) {
						await this.applyChange({ fileId: meta.id, file: meta, removed: false });
						scanIncoming.delete(meta.id);
						continue;
					}
					let existing = this.index.getFile(rel);
					if (!existing && this.ops.getFile(this.toVault(rel))) {
						this.trackNewLocalFile(rel);
						existing = this.index.getFile(rel);
					}
					if (!existing) {
						await this.ops.createStub(this.toVault(rel));
						this.index.setFile(rel, {
							fileId: meta.id,
							remoteMd5: meta.md5Checksum ?? null,
							remoteModifiedTime: ts(meta.modifiedTime),
							remoteSize: num(meta.size),
							hydrated: false,
							dirty: false,
							syncState: "clean",
							lastAccess: 0,
							tooLarge: num(meta.size) > maxSize,
						});
						created++;
					} else {
						const localFile = this.ops.getFile(this.toVault(rel));
						if (existing.fileId !== meta.id) {
							await this.applyChange({ fileId: meta.id, file: meta, removed: false });
							scanIncoming.delete(meta.id);
							continue;
						}
						await this.applyChange({ fileId: meta.id, file: meta, removed: false });
						if (!localFile) created++;
					}
					scanIncoming.delete(meta.id);
				} catch (e) {
					// 1ファイルの失敗で全体を止めない。詳細は集計して最後に通知する
					failed++;
					if (!firstError) {
						firstError = `${rel}: ${e instanceof Error ? e.message : String(e)}`;
					}
					console.error("gdsync: failed to create stub", rel, e);
					this.pendingIssues.add(rel);
					scanIncoming.set(meta.id, { fileId: meta.id, file: meta, removed: false });
				}
				if (i % 50 === 0) {
					this.status.progress(t.creatingStubs(i, remoteFiles.size));
					await yieldToUI();
				}
			}

			// A missing name/path in a listing is insufficient evidence for deletion.
			// Preserve IDs and local bytes; only confirmed trashed items can be removed.
			const unverified: string[] = [];
			for (const rel of Object.keys(this.index.data.files)) {
				await this.checkpointUI();
				checkInventory();
				if (this.isExcluded(rel)) continue;
				const entry = this.index.getFile(rel)!;
				if (!entry.fileId || entry.recoveryOnly || remoteIds.has(entry.fileId) || pendingIds.has(entry.fileId)) continue;
				let confirmedTrashed = false;
				try { confirmedTrashed = (await this.drive.getMeta(entry.fileId, "id,trashed")).trashed === true; }
				catch (e) { if (e instanceof NetworkError) throw e; }
				checkInventory();
				if (this.index.getFile(rel) !== entry) throw new Error(t.syncLocalChanged(rel));
				if (confirmedTrashed && !entry.dirty) await this.removeRemoteFileLocally(rel);
				else {
					unverified.push(rel);
					if (entry.dirty) { entry.syncState = "conflict"; this.index.markDirty(); }
				}
			}
			for (const rel of Object.keys(this.index.data.folders)) {
				await this.checkpointUI();
				checkInventory();
				const id = this.index.getFolderId(rel);
				if (id && rel && !this.isExcluded(rel) && !remoteIds.has(id) && !pendingIds.has(id)) unverified.push(rel);
			}

			// eager 指定ファイルはスタブのままにせず実体化しておく
			await this.hydrateEagerFiles();
			checkInventory();

			const before = { rootFolderId: this.index.data.rootFolderId, mountBase: this.index.data.mountBase,
				changesPageToken: this.index.data.changesPageToken, lastFullScan: this.index.data.lastFullScan,
				inventoryVersion: this.index.data.inventoryVersion, inventoryFileCount: this.index.data.inventoryFileCount,
				inventoryUnverified: this.index.data.inventoryUnverified, incoming: this.index.data.incoming,
				incomingErrors: this.index.data.incomingErrors };
			Object.assign(this.index.data, { rootFolderId: s.rootFolderId, mountBase: this.basePath(), changesPageToken: startToken,
				lastFullScan: Date.now(), inventoryVersion: INVENTORY_VERSION, inventoryFileCount: remoteFiles.size, inventoryUnverified: unverified,
				incoming: [...scanIncoming.values()], incomingErrors: Object.fromEntries(Object.entries(before.incomingErrors ?? {}).filter(([id]) => scanIncoming.has(id))) });
			if (unverified.length) this.pendingIssues.add("inventory");
			this.index.markDirty();
			try { await this.index.flush(); }
			catch (e) { Object.assign(this.index.data, before); this.index.markDirty(); throw e; }
			this.status.endProgress();
			if (failed > 0 || unverified.length) {
				new Notice(
					t.scanFinishedWithFailures(created, remoteFiles.size, failed + unverified.length, firstError ?? t.syncInventoryUnverified(unverified.length)),
					15000
				);
			} else {
				new Notice(t.scanFinished(remoteFiles.size, created), 8000);
			}
		} catch (e) {
			this.status.endProgress();
			if (e instanceof SyncPausedError) return;
			this.pendingIssues.add("scan");
			if (internal) throw e;
			this.notifyError(t.scanFailed, e);
		} finally {
			if (this.paused) await this.index.flush();
			this.scanning = false;
			if (!this.syncing) this.step = "";
			if (!internal) this.resumeQueue();
		}
	}

	// ---------------- ハイドレート ----------------

	async onFileOpen(file: TFile): Promise<void> {
		if (this.paused || this.scanning || this.migrating || this.recoveryRunning) return;
		this.assertTarget();
		const rel = this.toRel(file.path);
		if (rel === null || rel === "") return;
		const entry = this.index.getFile(rel);
		if (!entry) return;
		entry.lastAccess = Date.now();
		this.index.markDirty();
		if (!entry.fileId) return; // ローカル新規（リモート未作成）
		// 開いたノートの埋め込み添付（画像等）も取得する。ノート本文がまだ
		// スタブなら metadataCache に埋め込みが無いので、ダウンロード後に
		// 発火する metadataCache "changed" 側でも拾う（main.ts で登録）。
		if (file.extension === "md") void this.hydrateEmbedsOf(file);
		await this.withLock(rel, async () => {
			if (entry.tooLarge) {
				new Notice(t.tooLargeOnOpen(file.name, this.plugin.settings.maxFileSizeMB));
				return;
			}
			if (!entry.hydrated) {
				await this.downloadInto(file, entry);
				return;
			}
			if (entry.dirty) return; // ローカル編集を優先。競合はアップロード側で処理
			const ttlMs = this.plugin.settings.freshnessTtlMin * 60 * 1000;
			if (Date.now() - (entry.lastFreshCheck ?? 0) < ttlMs) return;
			try {
				const meta = await this.drive.getMeta(
					entry.fileId,
					"md5Checksum,modifiedTime,size,trashed"
				);
				entry.lastFreshCheck = Date.now();
				if (meta.trashed) return; // 削除反映は changes に任せる
				entry.remoteMd5 = meta.md5Checksum ?? null;
				entry.remoteModifiedTime = ts(meta.modifiedTime);
				entry.remoteSize = num(meta.size);
				this.index.markDirty();
				if (entry.remoteMd5 && entry.remoteMd5 !== entry.hydratedMd5) {
					await this.downloadInto(file, entry);
				}
			} catch (e) {
				// オフライン等 → キャッシュのまま表示
			}
		});
	}

	/** 実体をダウンロードしてファイルへ書き込む。呼び出し側でロック取得済みであること */
	private async downloadInto(file: TFile, entry: IndexEntry, expectedDirty = false): Promise<boolean> {
		const rel = this.toRel(file.path);
		if (!rel) return false;
		const current = this.fileGuard(rel, file, entry);
		const revision = entry.revision ?? 0;
		const expectedMtime = file.stat.mtime;
		const expectedPath = file.path;
		const maxSize = this.plugin.settings.maxFileSizeMB * 1024 * 1024;
		if (entry.remoteSize > maxSize) {
			entry.tooLarge = true;
			this.index.markDirty();
			new Notice(t.tooLarge(file.name));
			return false;
		}
		const transfer = this.status.downloadStarting(file.path);
		let ok = false;
		try {
			const data = await this.drive.download(entry.fileId);
			const localMd5 = md5Hex(data);
			const unchanged = () => (entry.revision ?? 0) === revision &&
				file.path === expectedPath && file.stat.mtime === expectedMtime && entry.dirty === expectedDirty && current();
			if (!unchanged() || !await this.verifyLocalBaseline(rel, file, entry, expectedDirty)) return false;
			if (!await this.ops.writeContent(file, data, unchanged)) return false;
			if ((entry.revision ?? 0) !== revision || file.path !== expectedPath ||
				this.ops.getFile(expectedPath) !== file) return false;
			entry.hydrated = true;
			entry.hydratedMd5 = localMd5;
			rememberLedgerBase(this.toRel(expectedPath), entry, data, localMd5);
			entry.remoteMd5 = localMd5;
			entry.remoteSize = data.byteLength;
			entry.localMd5 = localMd5;
			entry.dirty = false;
			entry.syncState = "clean";
			entry.ledgerMergePending = undefined;
			entry.lastAccess = Date.now();
			entry.lastFreshCheck = Date.now();
			this.rememberLocal(file, entry);
			this.index.markDirty();
			await this.index.flush();
			ok = true;
			return true;
		} catch (e) {
			this.pendingIssues.add(expectedPath);
			if (e instanceof NetworkError) { this.networkFailed = true; this.lastError = e.message; }
			this.notifyError(t.downloadFailed(file.name), e);
			return false;
		} finally {
			this.status.downloadFinished(transfer, ok);
		}
	}

	// ---------------- Vault イベント ----------------

	onModify(file: TFile): void {
		invalidateLinkCache(file);
		if (this.ops.suppressor.consume(file.path)) return;
		const rel = this.toRel(file.path);
		if (rel === null || rel === "") return;
		if (this.isExcluded(rel)) return;
		const entry = this.index.getFile(rel);
		if (!entry) {
			this.trackNewLocalFile(rel);
			return;
		}
		if (entry.recoveryOnly) {
			entry.revision = (entry.revision ?? 0) + 1;
			entry.dirty = false;
			entry.localMd5 = undefined;
			this.rememberLocal(file, entry);
			this.index.markDirty();
			return;
		}
		if (!entry.hydrated && entry.fileId) {
			// An empty stub can emit a modify event without any change to its bytes.
			if (file.stat.size === 0) return;
			new Notice(t.stubEditWarning(rel));
			// Preserve the edit. With no baseline, upload creates a conflict copy.
			entry.hydrated = true;
			entry.hydratedMd5 = undefined;
			entry.syncState = "unknown";
		}
		entry.dirty = true;
		if (entry.syncState !== "conflict") entry.syncState = "localChanged";
		entry.revision = (entry.revision ?? 0) + 1;
		this.rememberLocal(file, entry);
		this.index.markDirty();
		this.queue.schedule(rel);
	}

	onCreate(af: TFile | TFolder): void {
		if (this.ops.suppressor.consume(af.path)) return;
		const rel = this.toRel(af.path);
		if (rel === null || rel === "") return;
		if (this.isExcluded(rel)) return;
		if (af instanceof TFolder) {
			this.structureRevision++;
			if (this.index.getFolderId(rel) === undefined) {
				this.index.setFolder(rel, "");
				if (!this.paused && !this.scanning && !this.syncing) void this.tryEnsureRemoteFolders().catch((e) => this.notifyError(t.syncFailed, e));
			}
			return;
		}
		if (this.index.getFile(rel)) return;
		this.trackNewLocalFile(rel);
	}

	private trackNewLocalFile(rel: string): void {
		const file = this.ops.getFile(this.toVault(rel));
		this.index.setFile(rel, {
			fileId: "",
			remoteMd5: null,
			remoteModifiedTime: 0,
			remoteSize: 0,
			hydrated: true, // ローカル生まれ = ローカルが実体
			localOrigin: true,
			dirty: true,
			syncState: "localChanged",
			revision: 1,
			localMtime: file?.stat.mtime,
			localSize: file?.stat.size,
			lastAccess: Date.now(),
		});
		this.queue.schedule(rel);
	}

	onDelete(af: TFile | TFolder): void {
		if (this.ops.suppressor.consume(af.path)) return;
		const rel = this.toRel(af.path);
		if (rel === null || rel === "") return;
		this.structureRevision++;
		if (af instanceof TFolder || this.index.getFolderId(rel) !== undefined) {
			this.dropLocalFolderTree(rel, true);
		} else {
			const entry = this.index.getFile(rel);
			if (!entry) return;
			this.queue.cancel(rel);
			if (entry.fileId) {
				this.index.data.pendingOps.push({
					kind: "trashRemote",
					fileId: entry.fileId,
				});
			}
			this.index.deleteFile(rel);
		}
		this.index.markDirty();
		if (!this.paused && !this.scanning && !this.syncing) void this.flushPendingOps().catch((e) => this.notifyError(t.syncFailed, e));
	}

	/** ローカルで消えたフォルダ配下のインデックスを整理。trashRemote=true ならリモートもゴミ箱へ */
	private dropLocalFolderTree(rel: string, trashRemote: boolean): void {
		const folderId = this.index.getFolderId(rel);
		const { files, folders } = this.index.pathsUnder(rel);
		for (const f of files) {
			this.queue.cancel(f);
			this.index.deleteFile(f);
		}
		for (const fo of folders) this.index.deleteFolder(fo);
		if (trashRemote && folderId) {
			// フォルダごとゴミ箱へ（配下は Drive 側でまとめて trash される）
			this.index.data.pendingOps.push({ kind: "trashRemote", fileId: folderId });
		}
	}

	onRename(af: TFile | TFolder, oldPath: string): void {
		// 自分の rename は新パスに、自分の trash（.trash への移動が rename として
		// 発火する場合）は旧パスに抑制が積まれているため両方を確認する
		if (
			this.ops.suppressor.consume(af.path) ||
			this.ops.suppressor.consume(oldPath)
		) {
			return;
		}
		// ベースフォルダ自体のリネームは設定へ追従
		if (oldPath === this.basePath() && af instanceof TFolder) {
			this.structureRevision++;
			this.plugin.settings.baseFolder = af.path;
			this.index.data.mountBase = af.path;
			this.index.markDirty();
			void this.plugin.saveSettings();
			return;
		}
		const oldRel = this.toRel(oldPath);
		const newRel = this.toRel(af.path);
		if (oldRel !== null || newRel !== null) this.structureRevision++;

		if (oldRel !== null && oldRel !== "" && newRel !== null && newRel !== "") {
			// ベース内での移動/リネーム
			if (af instanceof TFolder) {
				const id = this.index.getFolderId(oldRel);
				this.index.renameFolderPrefix(oldRel, newRel);
				if (id) {
					this.index.data.pendingOps.push({
						kind: "renameRemote",
						fileId: id,
						newName: baseName(af.path),
						newParentPath: parentOf(newRel),
					});
				}
				// キュー内の dirty ファイルを新キーで再スケジュール
				for (const p of this.index.pathsUnder(newRel).files) {
					if (this.index.getFile(p)?.dirty) this.queue.schedule(p);
				}
			} else {
				const entry = this.index.getFile(oldRel);
				if (!entry) {
					this.trackNewLocalFile(newRel);
					return;
				}
				this.index.renameFile(oldRel, newRel);
				this.queue.rename(oldRel, newRel);
				if (entry.fileId) {
					this.index.data.pendingOps.push({
						kind: "renameRemote",
						fileId: entry.fileId,
						newName: baseName(af.path),
						newParentPath: parentOf(newRel),
					});
				}
			}
			this.index.markDirty();
			if (!this.paused && !this.scanning && !this.syncing) void this.flushPendingOps().catch((e) => this.notifyError(t.syncFailed, e));
		} else if (oldRel !== null && oldRel !== "" && newRel === null) {
			// ベース外へ移動 → Drive 上はゴミ箱へ（復元可能な保険）
			if (af instanceof TFolder) {
				this.dropLocalFolderTree(oldRel, true);
			} else {
				const entry = this.index.getFile(oldRel);
				if (entry) {
					this.queue.cancel(oldRel);
					if (entry.fileId) {
						this.index.data.pendingOps.push({
							kind: "trashRemote",
							fileId: entry.fileId,
						});
					}
					this.index.deleteFile(oldRel);
				}
			}
			this.index.markDirty();
			if (!this.paused && !this.scanning && !this.syncing) void this.flushPendingOps().catch((e) => this.notifyError(t.syncFailed, e));
		} else if (oldRel === null && newRel !== null && newRel !== "") {
			// ベース外から移入 → 新規としてアップロード対象に
			if (af instanceof TFolder) {
				this.registerMovedInFolder(af);
			} else if (af instanceof TFile) {
				this.trackNewLocalFile(newRel);
			}
			this.index.markDirty();
		}
	}

	/** ベース外から移入されたフォルダを再帰登録 */
	private registerMovedInFolder(folder: TFolder): void {
		const rel = this.toRel(folder.path);
		if (rel === null || rel === "" || this.isExcluded(rel)) return;
		if (this.index.getFolderId(rel) === undefined) this.index.setFolder(rel, "");
		for (const child of folder.children) {
			if (child instanceof TFolder) {
				this.registerMovedInFolder(child);
			} else if (child instanceof TFile) {
				const childRel = this.toRel(child.path);
				if (childRel && !this.isExcluded(childRel) && !this.index.getFile(childRel)) {
					this.trackNewLocalFile(childRel);
				}
			}
		}
		if (!this.paused && !this.scanning && !this.syncing) void this.tryEnsureRemoteFolders().catch((e) => this.notifyError(t.syncFailed, e));
	}

	// ---------------- アップロード ----------------

	/** UploadQueue から呼ばれる。true=完了(またはリトライ不要)、false=リトライ */
	private async performUpload(rel: string): Promise<boolean> {
		return this.withLock(rel, async () => {
			this.assertTarget();
			if (this.index.data.inventoryVersion !== INVENTORY_VERSION) return true;
			if (this.isExcluded(rel)) return true;
			const entry = this.index.getFile(rel);
			if (!entry || !entry.dirty) return true;
			if (entry.recoveryOnly) return true;
			if (entry.fileId && this.index.pathById(entry.fileId) !== rel) {
				entry.syncState = "conflict";
				this.index.markDirty();
				this.pendingIssues.add(rel);
				this.lastError = t.syncNameCollision(rel);
				return true;
			}
			if (entry.syncState === "conflict") return this.recheckConflict(rel, entry);
			if (!entry.hydrated) return true; // ガード2: 実体なしは絶対に送らない
			const file = this.ops.getFile(this.toVault(rel));
			if (!file) return true; // 既に消えていた
			const revision = entry.revision ?? 0;
			const mtimeBeforeUpload = file.stat.mtime;
			const stillCurrent = () => this.index.getFile(rel) === entry &&
				this.ops.getFile(this.toVault(rel)) === file &&
				(entry.revision ?? 0) === revision && file.stat.mtime === mtimeBeforeUpload;
			let data: ArrayBuffer;
			try {
				data = await this.ops.readBinary(file);
			} catch (e) {
				return false;
			}
			const localMd5 = md5Hex(data);
			entry.localMd5 = localMd5;
			if (!entry.fileId && data.byteLength === 0 && this.index.data.incoming?.some(c =>
				c.file && num(c.file.size) > 0 && sanitizeName(c.file.name) === file.name)) {
				this.pendingIssues.add(rel);
				this.lastError = `${rel}: ${t.syncEmptyBlocked}`;
				return true;
			}
			if (file.extension === "md" && !await this.uploadAttachments(file, new TextDecoder().decode(data))) return false;
			if (!stillCurrent()) return false;
			// ガード3: ローカルが空でリモートに内容がある場合は事故防止のため送らない
			if (data.byteLength === 0 && entry.remoteSize > 0 && !entry.hydratedMd5) {
				this.pendingIssues.add(rel);
				this.lastError = t.emptyUploadCancelled(file.path);
				return true;
			}
			const transfer = this.status.uploadStarting(file.path);
			let ifMatch: string | undefined;
			let ifMatchV2: string | undefined;
			let comparedRemoteMd5: string | undefined;
			let ok: boolean | "matched" | "downloaded" = false;
			try {
				if (entry.fileId) {
					// 競合チェック（他端末の更新を上書きしない）
					let remote: DriveItemMeta | null = null;
					try {
						remote = await this.drive.getMeta(
							entry.fileId,
							"md5Checksum,modifiedTime,size,trashed"
						);
					} catch (e) {
						if (!stillCurrent()) return false;
						if (e instanceof ApiError && e.status === 404) {
							if (entry.ledgerMergePending) { this.pendingIssues.add(rel); return true; }
							entry.creationId = undefined;
							entry.fileId = ""; // リモートで完全削除済み → 新規作成
						} else {
							throw e;
						}
					}
					if (!stillCurrent()) return false;
					if (remote) {
						ifMatch = remote.etag;
						comparedRemoteMd5 = remote.md5Checksum;
						if (remote.trashed) {
							if (entry.ledgerMergePending) { this.pendingIssues.add(rel); return true; }
							entry.creationId = undefined;
							entry.fileId = ""; // ゴミ箱行き → 新規作成で復活
						} else if (remote.md5Checksum) {
							const baseMd5 = entry.hydratedMd5;
							const localChanged = baseMd5 === undefined || localMd5 !== baseMd5;
							const remoteChanged = baseMd5 === undefined || remote.md5Checksum !== baseMd5;

							if (localMd5 === remote.md5Checksum) {
								// Both sides already contain identical bytes.
								entry.hydratedMd5 = remote.md5Checksum;
								rememberLedgerBase(rel, entry, data, localMd5);
								entry.remoteMd5 = remote.md5Checksum;
								entry.remoteModifiedTime = ts(remote.modifiedTime);
								entry.remoteSize = num(remote.size);
								entry.dirty = false;
								entry.syncState = "clean";
								entry.ledgerMergePending = undefined;
								entry.conflictCopy = undefined;
								this.rememberLocal(file, entry);
								this.index.markDirty();
								await this.index.flush();
								ok = "matched";
								return true;
							}
							if (localChanged && remoteChanged) {
								const reconciled = await this.reconcileEquivalentOrLedger(rel, file, entry, data, remote, stillCurrent);
								if (typeof reconciled === "boolean") {
									if (reconciled) ok = "downloaded";
									return reconciled;
								}
								await this.resolveConflict(rel, file, entry, data, remote, revision, reconciled);
								ok = true;
								return true;
							}
							if (!localChanged && remoteChanged) {
								entry.remoteMd5 = remote.md5Checksum;
								entry.remoteModifiedTime = ts(remote.modifiedTime);
								entry.remoteSize = num(remote.size);
								if (!await this.downloadInto(file, entry, true)) return false;
								ok = "downloaded";
								return true;
							}
						}
					}
				}
				// An existing file must never overwrite a newer remote revision.
				if (entry.ledgerMergePending || entry.fileId) {
					const unavailable = rel === WRITING_EX_LEDGER ? t.syncLedgerVersionUnavailable(rel) : t.syncVersionUnavailable(rel);
					if (!entry.fileId || !comparedRemoteMd5) {
						this.pendingIssues.add(rel);
						this.lastError = unavailable;
						return true;
					}
					if (!ifMatch || ifMatch.startsWith("W/")) {
						ifMatch = undefined;
						const version = await this.drive.getConditionalFileVersion(entry.fileId);
						if (!stillCurrent()) return false;
						if (!version) {
							this.pendingIssues.add(rel);
							this.lastError = unavailable;
							return true;
						}
						// Never use an ETag from a newer body than the one used for conflict resolution.
						if (version.md5Checksum !== comparedRemoteMd5) {
							this.lastError = t.syncChangedDuringUpload(rel);
							return false;
						}
						ifMatchV2 = version.etag;
					}
					// Recheck bytes even if their stat values were preserved by the editor.
					if (md5Hex(await this.ops.readBinary(file)) !== localMd5 || !stillCurrent()) return false;
				}
				const isNew = !entry.fileId;
				const parentId = isNew
					? await this.ensureRemoteFolder(parentOf(rel))
					: undefined;
				if (parentId) {
					let matches = await this.drive.findChildrenByName(parentId, file.name);
					if (!matches.length) matches = await this.drive.findChildrenByName(parentId, file.name, true);
					if (!stillCurrent()) return false;
					const alias = driveAliasId(file.name);
					const remoteConflictCopy = / \(remote conflict \d{4}-\d{2}-\d{2} \d{4}-\d+(?:-\d+)?\)(?:\.[^.]*)?$/.test(file.name);
					if (!matches.length && (alias || remoteConflictCopy)) {
						const confirmed = alias && await this.hasRemoteAliasOrigin(parentId, file.name);
						if (!stillCurrent()) return false;
						this.pendingIssues.add(rel);
						this.lastError = confirmed ? t.syncAliasUploadBlocked(rel) : t.syncRecoveryCopyBlocked(rel);
						return true;
					}
					if (!stillCurrent()) return false;
					if (matches.length && !(matches.length === 1 && matches[0].id === entry.creationId)) {
						const match = matches[0];
						if (matches.length !== 1 || match.mimeType.startsWith(GOOGLE_APPS_PREFIX) ||
							match.md5Checksum !== localMd5 || !this.canAdopt(rel, match)) {
							this.pendingIssues.add(rel);
							this.lastError = t.syncNameCollision(rel);
							return true;
						}
						entry.fileId = match.id;
						entry.hydratedMd5 = entry.remoteMd5 = localMd5;
						entry.remoteSize = num(match.size);
						entry.remoteModifiedTime = ts(match.modifiedTime);
						entry.dirty = false;
						entry.syncState = "clean";
						entry.creationId = undefined;
						this.rememberLocal(file, entry);
						this.index.setFile(rel, entry);
						await this.index.flush();
						ok = "matched";
						return true;
					}
				}
				if (isNew && !entry.creationId) {
					entry.creationId = await this.drive.generateId();
					this.index.markDirty();
					await this.index.flush();
				}
				if (!stillCurrent()) return false;
				const res = await this.drive.upload({
					ifMatch,
					ifMatchV2,
					creationId: entry.creationId,
					fileId: entry.fileId || undefined,
					name: isNew ? file.name : undefined,
					parentId,
					mimeType: mimeFor(file.extension),
					data,
				});
				if (ifMatchV2 && (res.id !== entry.fileId || res.md5Checksum !== localMd5)) {
					this.lastError = rel === WRITING_EX_LEDGER ? t.syncLedgerVersionUnavailable(rel) : t.syncVersionUnavailable(rel);
					return false; // An uncertain acknowledgement keeps local content dirty.
				}
				// A user may rename/delete the file while the request is in flight.
				const currentRel = this.toRel(file.path);
				if (!currentRel || this.index.getFile(currentRel) !== entry) {
					this.index.data.pendingOps.push({ kind: "trashRemote", fileId: res.id });
					this.index.markDirty();
					await this.index.flush();
					return true;
				}
				if (currentRel !== rel) {
					this.index.data.pendingOps.push({
						kind: "renameRemote", fileId: res.id,
						newName: file.name, newParentPath: parentOf(currentRel)
					});
				}
				entry.fileId = res.id;
				entry.remoteMd5 = res.md5Checksum ?? null;
				entry.remoteModifiedTime = ts(res.modifiedTime);
				entry.remoteSize = num(res.size);
				if (!res.gdsyncRecovered) {
					entry.hydratedMd5 = res.md5Checksum;
					entry.ledgerMergePending = undefined;
					rememberLedgerBase(currentRel, entry, data, localMd5);
					entry.localMd5 = localMd5;
				}
				// アップロード中に再編集されていたら dirty を維持して再送
				const nowFile = this.ops.getFile(this.toVault(currentRel));
				const editedMeanwhile =
					!!res.gdsyncRecovered ||
					(entry.revision ?? 0) !== revision ||
					!!nowFile && nowFile.stat.mtime !== mtimeBeforeUpload;
				entry.dirty = editedMeanwhile;
				entry.syncState = editedMeanwhile ? "localChanged" : "clean";
				if (nowFile && !editedMeanwhile) this.rememberLocal(nowFile, entry);
				this.index.setFile(currentRel, entry);
				await this.index.flush();
				if (editedMeanwhile) this.queue.schedule(currentRel);
				ok = true;
				return true;
			} catch (e) {
				if (e instanceof RemoteAliasError) {
					this.pendingIssues.add(rel);
					this.lastError = e.message;
					return true;
				}
				if (e instanceof ApiError && e.status === 412) {
					this.lastError = t.syncChangedDuringUpload(rel);
					return false;
				}
				if (e instanceof AuthError) {
					new Notice(`GDSync: ${e.message}`);
					ok = false; // 未送信（要再認証）: 再認証されるまでリトライしない
					return true;
				}
				if (e instanceof NetworkError) {
					this.status.setOffline();
					ok = false; // バックオフでリトライ
					return false;
				}
				this.notifyError(t.uploadFailed(file.name), e);
				ok = false;
				return false;
			} finally {
				this.status.uploadFinished(transfer, ok);
			}
		});
	}

	/** Take Drive's representation when text is equivalent, or stage a conservative Writing Ex merge. */
	private async reconcileEquivalentOrLedger(rel: string, file: TFile, entry: IndexEntry, local: ArrayBuffer,
		remote: DriveItemMeta, stillCurrent: () => boolean): Promise<boolean | ArrayBuffer | undefined> {
		const ledger = rel === WRITING_EX_LEDGER;
		const markdown = file.extension.toLowerCase() === "md";
		if ((!ledger && !markdown) || local.byteLength > MAX_LEDGER_BYTES || num(remote.size) > MAX_LEDGER_BYTES) return undefined;
		const localText = utf8(local);
		if (localText === undefined) return undefined;
		const incoming = await this.drive.download(entry.fileId);
		if (!stillCurrent()) return false;
		if (incoming.byteLength !== num(remote.size) || md5Hex(incoming) !== remote.md5Checksum) return undefined;
		const remoteText = utf8(incoming);
		if (remoteText === undefined) return incoming;
		const normalize = (text: string) => text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
		let merged: string | null = null;
		if (markdown && normalize(localText) === normalize(remoteText)) merged = remoteText;
		if (ledger) {
			const base = entry.ledgerBase && md5Hex(new TextEncoder().encode(entry.ledgerBase).buffer) === entry.hydratedMd5
				? entry.ledgerBase : undefined;
			merged = mergeWritingExLedger(base, localText, remoteText);
		}
		if (merged === null) return incoming;
		const data = merged === remoteText ? incoming : new TextEncoder().encode(merged).buffer;
		const revision = entry.revision;
		if (!await this.ops.writeContent(file, data, stillCurrent)) return false;
		if (this.index.getFile(rel) !== entry || this.ops.getFile(this.toVault(rel)) !== file || entry.revision !== revision) return false;
		entry.remoteMd5 = entry.hydratedMd5 = remote.md5Checksum;
		entry.remoteModifiedTime = ts(remote.modifiedTime);
		entry.remoteSize = incoming.byteLength;
		if (ledger) entry.ledgerBase = remoteText;
		entry.localMd5 = md5Hex(data);
		entry.dirty = merged !== remoteText;
		if (ledger) entry.ledgerMergePending = entry.dirty || undefined;
		entry.syncState = entry.dirty ? "localChanged" : "clean";
		entry.conflictCopy = undefined;
		this.rememberLocal(file, entry);
		this.index.markDirty();
		await this.index.flush();
		if (entry.dirty) this.queue.schedule(rel, true);
		return true;
	}

	/** A conflict can be acknowledged without replacing either version if the bytes now agree. */
	private async recheckConflict(rel: string, entry: IndexEntry): Promise<boolean> {
		const file = this.ops.getFile(this.toVault(rel));
		const fileId = entry.fileId;
		if (file && fileId && entry.hydrated) {
			const revision = entry.revision;
			const mtime = file.stat.mtime;
			let remote: DriveItemMeta | undefined;
			try {
				remote = await this.drive.getMeta(fileId, "md5Checksum,modifiedTime,size,trashed");
			} catch (error) {
				this.lastError = `${rel}: ${error instanceof Error ? error.message : String(error)}`;
			}
			const data = remote?.md5Checksum && !remote.trashed ? await this.ops.readBinary(file) : undefined;
			if (data && remote?.md5Checksum && md5Hex(data) === remote.md5Checksum) {
				this.assertTarget();
				if (this.index.getFile(rel) === entry && this.ops.getFile(this.toVault(rel)) === file &&
					entry.fileId === fileId && entry.syncState === "conflict" &&
					entry.revision === revision && file.stat.mtime === mtime && !this.isExcluded(rel)) {
					entry.localMd5 = entry.remoteMd5 = entry.hydratedMd5 = remote.md5Checksum;
					rememberLedgerBase(rel, entry, data, remote.md5Checksum);
					entry.ledgerMergePending = undefined;
					entry.remoteModifiedTime = ts(remote.modifiedTime);
					entry.remoteSize = num(remote.size);
					entry.dirty = false;
					entry.syncState = "clean";
					entry.conflictCopy = undefined;
					this.rememberLocal(file, entry);
					this.pendingIssues.delete(rel);
					this.index.markDirty();
					await this.index.flush();
					return true;
				}
			}
		}
		this.pendingIssues.add(rel);
		return true;
	}

	/**
	 * 競合: ローカル版を別名でDriveへ保全し、リモート版もローカルの
	 * recovery copyへ保存する。編集中の元ファイルは変更せず、明示的な
	 * 「アップロード」または「再ダウンロード」まで保留する。
	 */
	private async resolveConflict(
		rel: string,
		file: TFile,
		entry: IndexEntry,
		localData: ArrayBuffer,
		remote: DriveItemMeta,
		revision: number,
		verifiedDriveData?: ArrayBuffer
	): Promise<void> {
		if (!entry.conflictCopy || entry.conflictCopy.revision !== revision) {
			const dot = file.name.lastIndexOf('.');
			const stem = dot > 0 ? file.name.slice(0, dot) : file.name;
			const ext = dot > 0 ? file.name.slice(dot) : '';
			const creationId = await this.drive.generateId();
			const name = stem + ' (conflict ' + conflictStamp() + '-' + Date.now() + ')' + ext;
			entry.conflictCopy = { rel: joinPath(parentOf(rel), name), creationId, revision };
			this.index.markDirty();
			await this.index.flush();
		}
		const copy = entry.conflictCopy;
		const conflictName = baseName(copy.rel);
		let localCopy = this.ops.getFile(this.toVault(copy.rel));
		if (!localCopy) localCopy = await this.ops.createWithContent(this.toVault(copy.rel), localData);
		let copyEntry = this.index.getFile(copy.rel);
		if (!copyEntry) {
			copyEntry = {
				fileId: '', creationId: copy.creationId, hydrated: true, dirty: true,
				remoteMd5: null, remoteSize: 0, remoteModifiedTime: 0, lastAccess: Date.now(), revision: 1,
				localMd5: md5Hex(localData), syncState: "localChanged"
			};
			this.rememberLocal(localCopy, copyEntry);
			this.index.setFile(copy.rel, copyEntry);
			await this.index.flush();
		}
		if (!copyEntry.fileId) {
			const stamp = localCopy.stat.mtime;
			const parentId = await this.ensureRemoteFolder(parentOf(copy.rel));
			const uploaded = await this.drive.upload({
				creationId: copy.creationId, name: conflictName,
				parentId, mimeType: mimeFor(file.extension), data: localData
			});
			copyEntry.fileId = uploaded.id;
			copyEntry.remoteMd5 = uploaded.md5Checksum ?? null;
			copyEntry.hydratedMd5 = uploaded.md5Checksum;
			copyEntry.localMd5 = md5Hex(localData);
			copyEntry.remoteSize = num(uploaded.size);
			copyEntry.dirty = localCopy.stat.mtime !== stamp;
			copyEntry.syncState = copyEntry.dirty ? "localChanged" : "clean";
			this.index.setFile(copy.rel, copyEntry);
			await this.index.flush();
		}

		// Preserve the remote side locally without replacing the original editor buffer.
		if (!copy.remoteRel) {
			const dot = file.name.lastIndexOf('.');
			const stem = dot > 0 ? file.name.slice(0, dot) : file.name;
			const ext = dot > 0 ? file.name.slice(dot) : '';
			let name = `${stem} (remote conflict ${conflictStamp()}-${Date.now()})${ext}`;
			let remoteRel = joinPath(parentOf(rel), name);
			let suffix = 1;
			while (this.ops.exists(this.toVault(remoteRel))) {
				name = `${stem} (remote conflict ${conflictStamp()}-${Date.now()}-${suffix++})${ext}`;
				remoteRel = joinPath(parentOf(rel), name);
			}
			copy.remoteRel = remoteRel;
			this.index.markDirty();
			await this.index.flush();
		}
		if (!this.ops.getFile(this.toVault(copy.remoteRel))) {
			const remoteData = verifiedDriveData ?? await this.drive.download(entry.fileId);
			const remoteCopy = await this.ops.createWithContent(this.toVault(copy.remoteRel), remoteData);
			const remoteHash = md5Hex(remoteData);
			const remoteCopyEntry: IndexEntry = {
				fileId: '', remoteMd5: null, remoteModifiedTime: 0, remoteSize: remoteData.byteLength,
				hydrated: true, dirty: false, localMd5: remoteHash, syncState: "clean",
				recoveryOnly: true, lastAccess: Date.now(), revision: 0
			};
			this.rememberLocal(remoteCopy, remoteCopyEntry);
			this.index.setFile(copy.remoteRel, remoteCopyEntry);
			await this.index.flush();
		}

		entry.remoteMd5 = remote.md5Checksum ?? null;
		entry.remoteModifiedTime = ts(remote.modifiedTime);
		entry.remoteSize = num(remote.size);
		entry.localMd5 = md5Hex(await this.ops.readBinary(file));
		entry.dirty = true;
		entry.syncState = "conflict";
		this.pendingIssues.add(rel);
		this.index.markDirty();
		await this.index.flush();
		new Notice(t.conflictDetected(conflictName, baseName(copy.remoteRel), file.name));
	}

	// ---------------- リモートフォルダ解決 ----------------

	/** ベース相対フォルダパス → Drive folderId（必要なら作成） */
	async ensureRemoteFolder(rel: string): Promise<string> {
		if (rel === "") return this.plugin.settings.rootFolderId;
		const running = this.folderTasks.get(rel);
		if (running) return running;
		const task = this.createRemoteFolder(rel);
		this.folderTasks.set(rel, task);
		try { return await task; } finally { this.folderTasks.delete(rel); }
	}

	private async createRemoteFolder(rel: string): Promise<string> {
		this.assertTarget();
		if (this.isExcluded(rel)) throw new Error(t.targetChanged);
		const existing = this.index.getFolderId(rel);
		if (existing) return existing;
		this.structureRevision++;
		const parentId = await this.ensureRemoteFolder(parentOf(rel));
		let matches = await this.drive.findChildrenByName(parentId, baseName(rel));
		if (!matches.length) matches = await this.drive.findChildrenByName(parentId, baseName(rel), true);
		if (matches.length) {
			const match = matches[0];
			if (matches.length !== 1 || match.mimeType !== FOLDER_MIME || !this.canAdopt(rel, match))
				throw new Error(t.syncNameCollision(rel));
			this.index.setFolder(rel, match.id);
			await this.index.flush();
			return match.id;
		}
		if (driveAliasId(baseName(rel))) {
			const confirmed = await this.hasRemoteAliasOrigin(parentId, baseName(rel));
			throw new RemoteAliasError(confirmed ? t.syncAliasUploadBlocked(rel) : t.syncRecoveryCopyBlocked(rel));
		}
		const ids = this.index.data.folderCreationIds ?? (this.index.data.folderCreationIds = {});
		if (!ids[rel]) {
			ids[rel] = await this.drive.generateId();
			this.index.markDirty();
			await this.index.flush();
		}
		const id = await this.drive.createFolder(baseName(rel), parentId, ids[rel]);
		this.index.setFolder(rel, id);
		await this.index.flush();
		this.status.opFlushed();
		return id;
	}

	private canAdopt(rel: string, match: DriveItemMeta): boolean {
		const known = this.index.pathById(match.id);
		return (!known || known === rel) && !this.index.data.pendingOps.some(op => op.fileId === match.id);
	}

	/** A local alias can outlive its index. Verify its embedded Drive identity before creating another item. */
	private async hasRemoteAliasOrigin(parentId: string, name: string): Promise<boolean> {
		const id = driveAliasId(name);
		if (!id) return false;
		try {
			const meta = await this.drive.getMeta(id);
			return meta.id === id && !meta.trashed && meta.parents?.includes(parentId) === true &&
				isDriveAlias(name, sanitizeName(meta.name), id);
		} catch (e) {
			if (e instanceof ApiError && e.status === 404) return false;
			throw e;
		}
	}

	/** ローカルで作成された未同期フォルダ（id=''）をリモートに作成 */
	async tryEnsureRemoteFolders(): Promise<void> {
		if (this.paused || this.index.data.inventoryVersion !== INVENTORY_VERSION) return;
		const pending = Object.entries(this.index.data.folders)
			.filter(([, id]) => !id)
			.map(([p]) => p)
			.sort((a, b) => a.split("/").length - b.split("/").length);
		for (const rel of pending) {
			this.checkpoint();
			try {
				await this.ensureRemoteFolder(rel);
			} catch (e) {
				if (e instanceof RemoteAliasError) {
					this.pendingIssues.add(rel);
					this.lastError = e.message;
					continue;
				}
				throw e;
			}
		}
	}

	// ---------------- 保留中の構造変更 ----------------

	async flushPendingOps(): Promise<void> {
		if (this.paused || this.index.data.inventoryVersion !== INVENTORY_VERSION) return;
		if (this.opsTask) return this.opsTask;
		const task = this.performPendingOps();
		this.opsTask = task;
		try { await task; } finally { this.opsTask = null; }
	}
	private async performPendingOps(): Promise<void> {
		this.assertTarget();
		await this.flushIndex();
		await Promise.all(Array.from(this.locks.values()));
		try {
			while (this.index.data.pendingOps.length > 0) {
				this.checkpoint();
				const op = this.index.data.pendingOps[0];
				this.structureRevision++;
				try {
					if (op.kind === "trashRemote") {
						await this.drive.trash(op.fileId);
					} else {
						const parentId = await this.ensureRemoteFolder(op.newParentPath);
						const meta = await this.drive.getMeta(op.fileId, "parents");
						const oldParent = meta.parents?.[0];
						const query: Record<string, string> = {};
						if (oldParent && oldParent !== parentId) {
							query.addParents = parentId;
							query.removeParents = oldParent;
						}
						await this.drive.patchMeta(op.fileId, { name: op.newName }, query);
					}
					this.index.data.pendingOps.shift();
					this.index.markDirty();
					this.status.opFlushed();
				} catch (e) {
					if (e instanceof ApiError && e.status === 404) {
						// 対象が既に存在しない → スキップ
						this.index.data.pendingOps.shift();
						this.index.markDirty();
						this.status.opFlushed();
						continue;
					}
					throw e;
				}
			}
		} finally {
			await this.flushIndex();
		}
	}

	// ---------------- リモート差分（changes API） ----------------

	private prefetchChanges(): PrefetchedChanges | undefined {
		const token = this.index.data.changesPageToken;
		if (!token || this.index.data.pendingOps.length || this.folderTasks.size ||
			Object.values(this.index.data.folders).some(id => !id)) return undefined;
		const metrics = this.metrics;
		this.setStep(t.syncReceiving);
		return {
			token,
			structureRevision: this.structureRevision,
			response: this.drive.listChanges(token, () => {
				this.checkpoint();
				if (this.metrics !== metrics) throw new SyncPausedError(t.syncStopping);
			}, () => {
				if (metrics) metrics.pages++;
			}).then(result => ({ result }), error => ({ error })),
		};
	}

	async pullChanges(prefetch?: PrefetchedChanges): Promise<void> {
		this.networkFailed = false;
		const token = this.index.data.changesPageToken;
		if (!token) return; // フルスキャン前
		this.setStep(t.syncReceiving);
		let result;
		try {
			const response = prefetch?.token === token && prefetch.structureRevision === this.structureRevision
				? await prefetch.response : undefined;
			this.checkpoint();
			if (response && prefetch?.structureRevision === this.structureRevision && !this.folderTasks.size) {
				if ("error" in response) throw response.error;
				result = response.result;
			} else {
				result = await this.drive.listChanges(token, () => this.checkpoint(), () => {
					if (this.metrics) this.metrics.pages++;
				});
			}
		} catch (e) {
			if (e instanceof ApiError && [400, 404, 410].includes(e.status)) {
				new Notice(t.changeTokenExpired);
				await this.fullScan(true);
				return;
			}
			throw e;
		}
		if (result.newStartPageToken === token && !result.changes.length &&
			!this.index.data.incoming?.length && !Object.keys(this.index.data.incomingErrors ?? {}).length) return;
		this.parentMetas.clear();
		this.parentPaths.clear();
		const latest = new Map<string, DriveChange>();
		for (const c of [...(this.index.data.incoming ?? []), ...result.changes]) latest.set(c.fileId, c);
		this.index.data.incoming = Array.from(latest.values());
		this.index.data.changesPageToken = result.newStartPageToken;
		this.index.markDirty();
		await this.flushIndex(); // Durable receipt BEFORE advancing through application.
		const changes = [...this.index.data.incoming].sort((a, b) =>
			Number(b.file?.mimeType === FOLDER_MIME) - Number(a.file?.mimeType === FOLDER_MIME));
		for (const c of changes) if (c.file?.mimeType === FOLDER_MIME && !c.removed && !c.file.trashed)
			this.parentMetas.set(c.fileId, Promise.resolve(c.file));
		const errors = this.index.data.incomingErrors ?? (this.index.data.incomingErrors = {});
		const retained = new Set(changes.map(c => c.fileId));
		for (const id of Object.keys(errors)) if (!retained.has(id)) delete errors[id];
		let n = 0;
		if (changes.length) this.setStep(t.syncApplyChanges);
		for (const c of changes) {
			this.checkpoint();
			this.updateStep(t.syncApplying(++n, changes.length), n === changes.length);
			try {
				const previousPath = this.index.pathById(c.fileId);
				await this.applyChange(c);
				if (previousPath && this.index.data.inventoryUnverified?.includes(previousPath)) {
					this.index.data.inventoryUnverified = this.index.data.inventoryUnverified.filter(path => path !== previousPath);
				}
				this.index.data.incoming = this.index.data.incoming!.filter((item) => item !== c);
				delete errors[c.fileId];
				this.index.markDirty();
			} catch (e) {
				errors[c.fileId] = `${c.file?.name ?? c.fileId}: ${e instanceof Error ? e.message : String(e)}`;
				this.index.markDirty();
				console.error('gdsync: incoming change retained', c.fileId, e);
				if (e instanceof NetworkError || this.networkFailed) break;
			}
			if (n % 25 === 0) { this.index.markDirty(); await this.flushIndex(); await yieldToUI(); }
		}
		this.index.markDirty();
		await this.flushIndex();
	}

	/** 親フォルダID → ベース相対パス（ツリー外なら undefined） */
	private async parentPathOf(meta: DriveItemMeta, visited = new Set<string>()): Promise<string | undefined> {
		const pid = meta.parents?.[0];
		if (!pid) return undefined;
		if (pid === this.plugin.settings.rootFolderId) return '';
		const known = this.index.pathById(pid);
		if (known !== undefined && this.index.getFolderId(known) !== undefined) return known;
		if (visited.has(pid)) throw new Error('Cyclic Drive ancestry');
		visited.add(pid);
		if (this.parentPaths.has(pid)) return this.parentPaths.get(pid);
		let request = this.parentMetas.get(pid);
		if (!request) { request = this.drive.getMeta(pid); this.parentMetas.set(pid, request); }
		const parent = await request;
		const ancestor = await this.parentPathOf(parent, visited);
		if (ancestor === undefined) { this.parentPaths.set(pid, undefined); return undefined; }
		let rel = joinPath(ancestor, sanitizeName(parent.name));
		if (this.isExcluded(rel)) { this.parentPaths.set(pid, undefined); return undefined; }
		const occupied = this.index.getFolderId(rel);
		if (occupied && occupied !== pid) rel = joinPath(ancestor, driveAliasName(sanitizeName(parent.name), pid));
		if (this.index.getFolderId(rel) && this.index.getFolderId(rel) !== pid) throw new Error('Folder path collision: ' + rel);
		await this.ops.ensureFolder(this.toVault(rel));
		this.index.setFolder(rel, pid);
		this.parentPaths.set(pid, rel);
		return rel;
	}

	/** Restore only unchanged legacy empty orphans, after a durable local backup. */
	private async recoverEmptyStub(rel: string, meta: DriveItemMeta): Promise<boolean> {
		const entry = this.index.getFile(rel);
		if (!entry || entry.fileId || entry.creationId || entry.localOrigin || entry.recoveryOnly ||
			!entry.dirty || entry.syncState !== "localChanged" || entry.revision !== 1 ||
			entry.localSize !== 0 || entry.localMd5 !== md5Hex(new ArrayBuffer(0)) ||
			entry.hydratedMd5 !== undefined || (num(meta.size) === 0 && meta.md5Checksum !== entry.localMd5)) return false;
		return this.withLock(rel, async () => {
			const file = this.ops.getFile(this.toVault(rel));
			if (!file || this.index.getFile(rel) !== entry || entry.fileId || entry.revision !== 1) return false;
			const mtime = file.stat.mtime;
			const data = await this.ops.readBinary(file);
			if (data.byteLength !== 0) return false;
			const adapter = this.plugin.app.vault.adapter;
			const dir = `${this.plugin.manifest.dir}/stub-recovery`;
			if (!await adapter.exists(dir)) await adapter.mkdir(dir);
			const backup = `${dir}/${meta.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
			if (!await adapter.exists(backup + ".json")) {
				await adapter.writeBinary(backup + ".bin", data);
				await adapter.write(backup + ".json", JSON.stringify({ rel, entry, remote: meta }));
			}
			const saved = JSON.parse(await adapter.read(backup + ".json"));
			if (saved.rel !== rel || saved.remote.id !== meta.id ||
				md5Hex(await adapter.readBinary(backup + ".bin")) !== md5Hex(data)) throw new Error(`Invalid recovery backup: ${rel}`);
			if (file.stat.mtime !== mtime || entry.revision !== 1 || entry.fileId ||
				(await this.ops.readBinary(file)).byteLength !== 0) return false;
			entry.fileId = meta.id;
			entry.remoteMd5 = meta.md5Checksum ?? null;
			entry.remoteSize = num(meta.size);
			entry.remoteModifiedTime = ts(meta.modifiedTime);
			entry.hydrated = false;
			entry.dirty = false;
			entry.syncState = "clean";
			entry.recoveryPending = true;
			this.index.setFile(rel, entry);
			await this.index.flush();
			this.recovered++;
			if (entry.remoteSize === 0) {
				entry.hydrated = true;
				entry.hydratedMd5 = entry.remoteMd5 ?? undefined;
				entry.recoveryPending = false;
				this.index.markDirty();
				await this.index.flush();
				return true;
			}
			if (entry.remoteSize > this.plugin.settings.maxFileSizeMB * 1024 * 1024) {
				entry.tooLarge = true;
				entry.recoveryPending = false;
				this.index.markDirty();
				await this.index.flush();
				return true;
			}
			if (!await this.downloadInto(file, entry)) throw new Error(`Recovery download deferred: ${rel}`);
			entry.recoveryPending = false;
			this.index.markDirty();
			await this.index.flush();
			return true;
		});
	}

	/** Bind an unlinked file only if its current bytes match the received Drive revision. */
	private async linkMatchingLocalFile(rel: string, entry: IndexEntry, meta: DriveItemMeta): Promise<boolean> {
		return this.withLock(rel, async () => {
			const file = this.ops.getFile(this.toVault(rel));
			if (!file || !meta.md5Checksum || file.stat.size !== num(meta.size)) return false;
			const revision = entry.revision;
			const mtime = file.stat.mtime;
			const data = await this.ops.readBinary(file);
			this.assertTarget();
			if (this.index.getFile(rel) !== entry || entry.fileId || entry.creationId || entry.revision !== revision ||
				this.ops.getFile(this.toVault(rel)) !== file || file.stat.mtime !== mtime) throw new Error("Local file changed during collision check: " + rel);
			if (data.byteLength !== num(meta.size) || md5Hex(data) !== meta.md5Checksum) return false;
			entry.fileId = meta.id;
			entry.localMd5 = entry.hydratedMd5 = entry.remoteMd5 = meta.md5Checksum;
			entry.remoteSize = data.byteLength;
			entry.remoteModifiedTime = ts(meta.modifiedTime);
			entry.hydrated = true;
			entry.tooLarge = data.byteLength > this.plugin.settings.maxFileSizeMB * 1024 * 1024;
			entry.dirty = false;
			entry.syncState = "clean";
			entry.conflictCopy = undefined;
			this.rememberLocal(file, entry);
			this.queue.cancel(rel);
			this.pendingIssues.delete(rel);
			this.index.setFile(rel, entry);
			return true;
		});
	}

	async restoreVerifiedEmptyConflicts(): Promise<{ restored: number; skipped: number }> {
		this.assertTarget();
		if (this.isBusy()) throw new Error(t.syncAlreadyRunning);
		this.syncing = true;
		try {
			await this.queue.pause();
			this.checkpoint();
			await Promise.all(Array.from(this.locks.values()));
			if (this.index.data.pendingOps.length || this.index.data.incoming?.length) {
				throw new Error("構造変更と受信差分を先に同期してください。");
			}
			const adapter = this.plugin.app.vault.adapter;
			const directory = this.plugin.manifest.dir;
			const rootId = this.plugin.settings.rootFolderId;
			const aliasesByParent = new Map<string, Array<[string, IndexEntry]>>();
			for (const [path, entry] of Object.entries(this.index.data.files)) {
				if (!entry.fileId || !baseName(path).includes(" (Drive ")) continue;
				const parent = parentOf(path);
				const aliases = aliasesByParent.get(parent) ?? [];
				aliases.push([path, entry]);
				aliasesByParent.set(parent, aliases);
			}
			const emptyMd5 = md5Hex(new ArrayBuffer(0));
			const paths = this.index.dirtyPaths().filter(path => {
				const entry = this.index.getFile(path);
				return entry?.syncState === "conflict" && !entry.fileId && entry.localSize === 0 && entry.localMd5 === emptyMd5;
			});
			const result = { restored: 0, skipped: 0 };
			if (!paths.length) return result;
			const backupPath = `${directory}/empty-conflict-index-backup-${Date.now()}.json`;
			const backup = JSON.stringify(this.index.data);
			await adapter.write(backupPath, backup);
			if (await adapter.read(backupPath) !== backup) throw new Error("同期インデックスのバックアップを確認できません。");

			for (const rel of paths) {
				this.checkpoint();
				const original = this.index.getFile(rel);
				const parent = parentOf(rel);
				const candidates = (aliasesByParent.get(parent) ?? []).filter(([alias, entry]) => isDriveAlias(baseName(alias), baseName(rel), entry.fileId));
				if (candidates.length !== 1) { result.skipped++; continue; }
				const [alias, alternate] = candidates[0];
				const { fileId, remoteSize: bytes, remoteMd5: md5 } = alternate;
				const target = this.ops.getFile(this.toVault(rel));
				const source = this.ops.getFile(this.toVault(alias));
				const parentId = parent ? this.index.getFolderId(parent) : rootId;
				if (!original?.dirty || original.syncState !== "conflict" || original.fileId || original.creationId ||
					original.localSize !== 0 || original.localMd5 !== emptyMd5 ||
					alternate.dirty || alternate.recoveryOnly || !md5 || !Number.isSafeInteger(bytes) || bytes <= 0 || !parentId ||
					!target || target.stat.size !== 0 || !source || this.isExcluded(rel) || this.isExcluded(alias) ||
					this.isFileOpen(rel) || this.isFileOpen(alias) || this.index.pathById(fileId) !== alias) {
					result.skipped++;
					continue;
				}
				const targetTime = target.stat.mtime;
				const sourceTime = source.stat.mtime;
				const revision = original.revision;
				let meta: DriveItemMeta;
				try {
					meta = await this.drive.getMeta(fileId, "id,name,mimeType,parents,trashed,shortcutDetails,size,md5Checksum,modifiedTime");
					const matches = await this.drive.findChildrenByName(parentId, meta.name);
					if (matches.length !== 1 || matches[0].id !== fileId || matches[0].md5Checksum !== md5) {
						result.skipped++;
						continue;
					}
				} catch (error) {
					if (error instanceof NetworkError) throw error;
					result.skipped++;
					continue;
				}
				const sourceBytes = await this.ops.readBinary(source);
				const targetBytes = await this.ops.readBinary(target);
				this.checkpoint();
				this.assertTarget();
				const aliasVaultPath = this.toVault(alias);
				const aliasReferenced = !alternate.hydrated && [this.plugin.app.metadataCache.resolvedLinks, this.plugin.app.metadataCache.unresolvedLinks]
					.some(linkMap => Object.values(linkMap ?? {}).some(links => (links[aliasVaultPath] ?? 0) > 0));
				if (meta.id !== fileId || meta.trashed || meta.shortcutDetails || meta.mimeType.startsWith(GOOGLE_APPS_PREFIX) ||
					(meta.parents ?? []).length !== 1 || meta.parents?.[0] !== parentId || sanitizeName(meta.name) !== baseName(rel) ||
					num(meta.size) !== bytes || meta.md5Checksum !== md5 || targetBytes.byteLength !== 0 ||
					(alternate.hydrated ? sourceBytes.byteLength !== bytes || md5Hex(sourceBytes) !== md5 : sourceBytes.byteLength !== 0) ||
					aliasReferenced || this.index.getFile(rel) !== original || original.revision !== revision || original.fileId || original.creationId ||
					this.index.getFile(alias) !== alternate || alternate.dirty || alternate.remoteMd5 !== md5 || this.index.pathById(fileId) !== alias ||
					this.ops.getFile(this.toVault(rel)) !== target || target.stat.mtime !== targetTime || this.isFileOpen(rel) ||
					this.ops.getFile(this.toVault(alias)) !== source || source.stat.mtime !== sourceTime || this.isFileOpen(alias)) {
					result.skipped++;
					continue;
				}
				this.index.setFile(alias, { ...alternate, fileId: "", creationId: undefined, recoveryOnly: true, recoveryPending: false });
				this.index.setFile(rel, {
					fileId, remoteMd5: md5, remoteSize: bytes, remoteModifiedTime: ts(meta.modifiedTime), hydrated: false,
					dirty: false, syncState: "clean", localMtime: targetTime, localSize: 0, lastAccess: 0,
					tooLarge: bytes > this.plugin.settings.maxFileSizeMB * 1024 * 1024,
				});
				try {
					await this.index.flush();
				} catch (error) {
					this.index.setFile(rel, original);
					this.index.setFile(alias, alternate);
					throw error;
				}
				this.queue.cancel(rel);
				this.pendingIssues.delete(rel);
				result.restored++;
			}
			return result;
		} finally {
			this.syncing = false;
			this.resumeQueue();
		}
	}

	private async applyChange(c: DriveChange): Promise<void> {
		if (this.index.data.pendingOps.some((op) => op.fileId === c.fileId)) throw new Error("Local structure change is pending");
		const knownPath = this.index.pathById(c.fileId);
		const meta = c.file;
		if (knownPath !== undefined && this.isExcluded(knownPath)) return;

		// ルートフォルダ自体の削除は無視（誤爆防止）
		if (c.fileId === this.plugin.settings.rootFolderId) return;

		if (c.removed || meta?.trashed) {
			if (knownPath === undefined) return;
			if (this.index.getFolderId(knownPath) !== undefined) {
				await this.removeRemoteFolderLocally(knownPath);
			} else {
				await this.removeRemoteFileLocally(knownPath);
			}
			this.status.remoteChange("removed");
			return;
		}
		if (!meta) return;

		if (meta.mimeType === FOLDER_MIME) {
			const parentPath = await this.parentPathOf(meta);
			if (knownPath !== undefined) {
				if (parentPath === undefined) {
					// 対象ツリー外へ移動された
					await this.removeRemoteFolderLocally(knownPath);
					this.status.remoteChange("removed");
					return;
				}
				const newRel = joinPath(parentPath, sanitizeName(meta.name));
				if (newRel !== knownPath && !this.isExcluded(newRel)) {
					const occupant = this.index.getFolderId(newRel);
					if (occupant && occupant !== meta.id) {
						const name = sanitizeName(meta.name);
						if (parentOf(knownPath) === parentPath && (baseName(knownPath) === driveAliasName(name, meta.id) || legacyDriveAlias(baseName(knownPath), name))) return;
						throw new Error("Folder path collision: " + newRel);
					}
					const folder = this.ops.getFolder(this.toVault(knownPath));
					if (folder) await this.ops.renameLocal(folder, this.toVault(newRel));
					this.index.renameFolderPrefix(knownPath, newRel);
					this.status.remoteChange("updated");
				}
			} else {
				if (parentPath === undefined) return; // ツリー外
				let rel = joinPath(parentPath, sanitizeName(meta.name));
				if (this.isExcluded(rel)) return;
				const occupied = this.index.getFolderId(rel);
				if (occupied && occupied !== meta.id) rel = joinPath(parentPath, driveAliasName(sanitizeName(meta.name), meta.id));
				if (this.index.getFolderId(rel) && this.index.getFolderId(rel) !== meta.id) throw new Error('Folder path collision: ' + rel);
				await this.ops.ensureFolder(this.toVault(rel));
				this.index.setFolder(rel, meta.id);
				this.status.remoteChange("added");
			}
			return;
		}

		// 通常ファイル
		if (meta.mimeType.startsWith(GOOGLE_APPS_PREFIX) || meta.shortcutDetails) return;
		const parentPath = await this.parentPathOf(meta);

		if (knownPath !== undefined) {
			const entry = this.index.getFile(knownPath);
			if (!entry) return;
			if (parentPath === undefined) {
				await this.removeRemoteFileLocally(knownPath);
				this.status.remoteChange("removed");
				return;
			}
			// リネーム/移動
			let rel = knownPath;
			let changed = false;
			const name = sanitizeName(meta.name);
			const keepAlias = parentOf(knownPath) === parentPath && (baseName(knownPath) === legacySpacedName(meta.name) ||
				isDriveAlias(baseName(knownPath), name, meta.id));
			const newRel = keepAlias ? knownPath : joinPath(parentPath, name);
			if (newRel !== knownPath && !this.isExcluded(newRel) && !this.index.getFile(newRel) && !this.ops.exists(this.toVault(newRel))) {
				const f = this.ops.getFile(this.toVault(knownPath));
				if (f) await this.ops.renameLocal(f, this.toVault(newRel));
				this.index.renameFile(knownPath, newRel);
				this.queue.rename(knownPath, newRel);
				rel = newRel;
				changed = true;
			}
			// 内容更新
			entry.remoteMd5 = meta.md5Checksum ?? null;
			entry.remoteModifiedTime = ts(meta.modifiedTime);
			entry.remoteSize = num(meta.size);
			entry.tooLarge =
				num(meta.size) > this.plugin.settings.maxFileSizeMB * 1024 * 1024;
			this.index.markDirty();
			if (!this.ops.getFile(this.toVault(rel))) {
				if (entry.dirty) throw new Error(t.syncMissingUnsent(rel));
				const revision = entry.revision;
				await this.ops.createStub(this.toVault(rel));
				const restored = this.ops.getFile(this.toVault(rel));
				if (!restored || restored.stat.size !== 0 || this.index.getFile(rel) !== entry ||
					entry.dirty || entry.revision !== revision) throw new Error(t.syncLocalChanged(rel));
				entry.hydrated = false;
				entry.hydratedMd5 = entry.localMd5 = undefined;
				entry.syncState = "clean";
				this.rememberLocal(restored, entry);
				this.index.markDirty();
				this.status.remoteChange("added");
				if (!entry.recoveryPending && this.isEager(rel)) await this.hydrateStubRel(rel);
			}
			if (entry.recoveryPending) {
				await this.withLock(rel, async () => {
					const f = this.ops.getFile(this.toVault(rel));
					if (!f || entry.dirty || !await this.downloadInto(f, entry)) throw new Error(`Recovery download deferred: ${rel}`);
					entry.recoveryPending = false;
					this.index.markDirty();
				});
			}
			if (
				entry.hydrated &&
				!entry.dirty &&
				(entry.remoteMd5 ?? null) !== (entry.hydratedMd5 ?? null)
			) {
				changed = true;
				await this.withLock(rel, async () => {
					const f = this.ops.getFile(this.toVault(rel));
					if (!f || entry.dirty) return;
					// A cached body must not remain stale for plugins reading it without file-open.
					if (!await this.downloadInto(f, entry)) throw new Error(`Download deferred: ${rel}`);
				});
			}
			if (changed) this.status.remoteChange("updated");
		} else {
			if (parentPath === undefined) return;
			const name = sanitizeName(meta.name);
			let rel = joinPath(parentPath, name);
			if (this.isExcluded(rel)) return;
			if (!this.index.getFile(rel) && this.ops.getFile(this.toVault(rel))) this.trackNewLocalFile(rel);
			const occupied = this.index.getFile(rel);
			if (occupied && !occupied.fileId && !occupied.recoveryOnly) {
				if (occupied.creationId) throw new Error("Local Drive creation is pending: " + rel);
				if (await this.recoverEmptyStub(rel, meta) || await this.linkMatchingLocalFile(rel, occupied, meta)) {
					this.status.remoteChange("updated");
					return;
				}
				if (this.index.getFile(rel) !== occupied || occupied.fileId || occupied.creationId) {
					throw new Error("Local file changed during collision check: " + rel);
				}
				// Hold the original before accepting the alternate path. It has no verified Drive identity.
				occupied.dirty = true;
				occupied.syncState = "conflict";
				this.index.markDirty();
			}
			if (occupied || this.ops.exists(this.toVault(rel))) {
				const alias = driveAliasName(name, meta.id);
				rel = joinPath(parentPath, alias);
				if (this.isExcluded(rel)) return;
				const siblingNames = new Set(this.ops.getFolder(this.toVault(parentPath))?.children.map(file => file.name.toLowerCase()));
				if (this.index.getFile(rel) && await this.recoverEmptyStub(rel, meta)) {
					this.status.remoteChange("updated");
					return;
				}
				for (let ordinal = 1; this.index.getFile(rel) || this.index.getFolderId(rel) !== undefined ||
					this.ops.exists(this.toVault(rel)) || siblingNames.has(baseName(rel).toLowerCase()); ordinal++) {
					rel = joinPath(parentPath, ordinalName(alias, ordinal));
				}
				if (this.isExcluded(rel)) return;
			}
			await this.ops.createStub(this.toVault(rel));
			this.index.setFile(rel, {
				fileId: meta.id,
				remoteMd5: meta.md5Checksum ?? null,
				remoteModifiedTime: ts(meta.modifiedTime),
				remoteSize: num(meta.size),
				hydrated: false,
				dirty: false,
				syncState: "clean",
				lastAccess: 0,
				tooLarge:
					num(meta.size) > this.plugin.settings.maxFileSizeMB * 1024 * 1024,
			});
			this.status.remoteChange("added");
			// eager 指定なら新規スタブをその場で実体化
			if (this.paused) return;
			if (this.isEager(rel)) await this.hydrateStubRel(rel);
		}
	}

	/** Verify bytes before replacing or discarding an otherwise clean local file. */
	private async verifyLocalBaseline(rel: string, file: TFile, entry: IndexEntry, expectedDirty = false): Promise<boolean> {
		if (entry.dirty !== expectedDirty) return false;
		const current = this.fileGuard(rel, file, entry);
		if (!current()) throw new Error(t.syncLocalChanged(rel));
		const data = await this.ops.readBinary(file);
		const hash = await md5HexCooperative(data, () => this.checkpointUI());
		this.checkpoint();
		if (!current()) throw new Error(t.syncLocalChanged(rel));
		if (entry.hydrated ? hash === entry.hydratedMd5 : data.byteLength === 0) return true;
		entry.hydrated = true;
		entry.localMd5 = hash;
		entry.dirty = true;
		entry.syncState = entry.hydratedMd5 ? "localChanged" : "unknown";
		entry.revision = (entry.revision ?? 0) + 1;
		this.rememberLocal(file, entry);
		this.index.markDirty();
		if (!entry.recoveryOnly) this.queue.schedule(rel);
		return false;
	}

	/** リモートで削除されたファイルをローカルへ反映（dirty なら残して新規化） */
	private async removeRemoteFileLocally(rel: string): Promise<boolean> {
		const entry = this.index.getFile(rel);
		if (!entry) return false;
		const fileId = entry.fileId;
		return this.withLock(rel, async () => {
			this.checkpoint();
			if (this.index.getFile(rel) !== entry || entry.fileId !== fileId) throw new Error(t.syncLocalChanged(rel));
			if (entry.recoveryOnly) return true;
			const file = this.ops.getFile(this.toVault(rel));
			const current = file && this.fileGuard(rel, file, entry);
			const clean = !entry.dirty && (!file || await this.verifyLocalBaseline(rel, file, entry));
			if (!clean) {
				// ローカル編集を保護: 次回アップロードで新規作成される
				entry.fileId = "";
				entry.creationId = undefined;
				entry.syncState = "localChanged";
				this.index.setFile(rel, entry);
				return true;
			}
			if (file) {
				this.checkpoint();
				if (!current?.()) throw new Error(t.syncLocalChanged(rel));
				await this.ops.deleteLocal(file);
			}
			if (this.index.getFile(rel) === entry) this.index.deleteFile(rel);
			return false;
		});
	}

	/** リモートで削除されたフォルダをローカルへ反映（dirty ファイルは保護） */
	private async removeRemoteFolderLocally(rel: string): Promise<void> {
		const { files, folders } = this.index.pathsUnder(rel);
		const keptFiles: string[] = [];
		for (const f of files) {
			await this.checkpointUI();
			if (await this.removeRemoteFileLocally(f)) keptFiles.push(f);
		}
		// dirty ファイルの祖先フォルダは「未作成」として残し、それ以外は除去
		const needed = new Set<string>();
		for (const f of keptFiles) {
			let p = parentOf(f);
			while (p && (p === rel || p.startsWith(rel + "/"))) {
				needed.add(p);
				p = parentOf(p);
			}
		}
		if (keptFiles.length === 0) {
			for (const path of folders.sort((a, b) => b.length - a.length)) {
				this.checkpoint();
				const folder = this.ops.getFolder(this.toVault(path));
				if (folder && folder.children.length === 0) await this.ops.deleteLocal(folder);
			}
		}
		for (const fo of folders) {
			if (needed.has(fo)) this.index.setFolder(fo, "");
			else this.index.deleteFolder(fo);
		}
	}

	// ---------------- 同期・キャッシュ管理 ----------------
	/** Recover missing clean stubs even if Drive has issued no new changes for them. */
	private async repairMissingLocalEntries(): Promise<void> {
		const pending = new Set([
			...this.index.data.pendingOps.map(op => op.fileId),
			...(this.index.data.incoming ?? []).map(change => change.fileId),
		]);
		for (const [rel, entry] of Object.entries(this.index.data.files)) {
			await this.checkpointUI();
			if (!entry.fileId || entry.recoveryOnly || pending.has(entry.fileId) || this.isExcluded(rel) || this.ops.getFile(this.toVault(rel))) continue;
			if (entry.dirty) {
				this.pendingIssues.add(rel);
				this.lastError = t.syncMissingUnsent(rel);
				continue;
			}
			try {
				const meta = await this.drive.getMeta(entry.fileId);
				const parent = parentOf(rel);
				const parentId = parent ? this.index.getFolderId(parent) : this.plugin.settings.rootFolderId;
				const name = sanitizeName(meta.name);
				if (meta.id !== entry.fileId || meta.trashed || meta.shortcutDetails || meta.mimeType.startsWith(GOOGLE_APPS_PREFIX) ||
					!parentId || meta.parents?.[0] !== parentId ||
					!(baseName(rel) === name || baseName(rel) === legacySpacedName(meta.name) || isDriveAlias(baseName(rel), name, meta.id) || legacyDriveAlias(baseName(rel), name)))
					throw new Error(t.syncInventoryUnverified(1));
				if (this.index.getFile(rel) !== entry || entry.dirty || this.ops.getFile(this.toVault(rel))) continue;
				await this.applyChange({ fileId: meta.id, file: meta, removed: false });
			} catch (e) {
				if (e instanceof NetworkError || e instanceof SyncPausedError) throw e;
				this.pendingIssues.add(rel);
				this.lastError = `${rel}: ${e instanceof Error ? e.message : String(e)}`;
			}
		}
	}

	/**
	 * Each cycle attempts its current work once; failed retries continue in the queue.
	 * Automatic cycles stay quiet; manual cycles show the same pending/success result.
	 */
	async syncNow(opts?: {
		awaitUploads?: boolean;
		notify?: boolean;
		reason?: "startup" | "resume";
		fullLocalCheck?: boolean;
	}): Promise<void> {
		if (this.paused) { if (opts?.notify) new Notice(t.syncPaused); return; }
		if (this.scanning || this.syncing || this.migrating || this.migrationRunning) {
			if (opts?.notify) new Notice(this.getDiagnostics().join("\n"), 12000);
			return;
		}
		this.syncing = true;
		this.pendingIssues.clear();
		this.metrics = {
			start: performance.now(), reason: opts?.reason ?? (opts?.notify ? "manual" : "automatic"),
			phases: {}, files: 0, bytes: 0, hashMs: 0, pages: 0,
		};
		let failed = false;
		try {
			this.status.beginSync(opts?.notify);
			this.assertTarget();
			this.lastError = "";
			this.setStep(t.syncWaiting);
			await this.queue.pause();
			this.checkpoint();
			await Promise.all(Array.from(this.locks.values()));
			if (this.opsTask) await this.opsTask;
			if (!this.index.data.changesPageToken || this.index.data.inventoryVersion !== INVENTORY_VERSION ||
				Date.now() - this.index.data.lastFullScan >= INVENTORY_INTERVAL_MS) await this.fullScan(true);
			this.checkpoint();
			if (!this.index.data.changesPageToken || this.index.data.inventoryVersion !== INVENTORY_VERSION) throw new Error(t.syncNotReady);
			const prefetch = this.prefetchChanges();
			await this.reconcileLocal(opts?.fullLocalCheck === true);
			this.checkpoint();
			this.setStep(t.syncSending);
			await this.flushPendingOps();
			this.checkpoint();
			await this.tryEnsureRemoteFolders();
			this.checkpoint();
			await this.pullChanges(prefetch);
			this.checkpoint();
			if (this.networkFailed) throw new NetworkError(this.lastError);
			await this.repairMissingLocalEntries();
			this.setStep(t.syncReadingEmbeds);
			this.openAttachments.clear();
			const openNotes: TFile[] = [];
			this.plugin.app.workspace.iterateAllLeaves((leaf) => {
				if (leaf.view instanceof FileView && leaf.view.file?.extension === "md") openNotes.push(leaf.view.file);
			});
			for (const file of openNotes) await this.hydrateEmbedsOf(file);
			this.resumeQueue();
			this.setStep(t.syncSending);
			// Attachments first. A second phase reads current notes only after that attempt.
			await this.queue.runNow(this.index.dirtyPaths().filter((rel) => !rel.endsWith(".md")));
			this.checkpoint();
			await this.queue.runNow(this.index.dirtyPaths().filter((rel) => rel.endsWith(".md")));
			this.checkpoint();
			await this.flushPendingOps();
			this.checkpoint();
			this.setStep(t.syncSaving);
			await this.flushIndex();
			this.auditEnabled = true;
		} catch (e) {
			this.lastFullLocalCheck = undefined;
			failed = true;
			this.lastError = e instanceof Error ? e.message : String(e);
			if (e instanceof SyncPausedError) { /* Stopped at a durable boundary. */ }
			else if (e instanceof NetworkError) this.status.setOffline();
			else this.notifyError(t.syncFailed, e);
		} finally {
			if (this.paused) {
				try { await this.flushIndex(); }
				catch (e) { failed = true; this.notifyError(t.syncFailed, e); }
			}
			this.finishPhase();
			this.phase = "";
			const metrics = this.metrics;
			this.metrics = undefined;
			const duration = performance.now() - metrics.start;
			const ms = (value?: number) => value === undefined ? "—" : `${Math.round(value)}ms`;
			const stages = Object.entries(metrics.phases).map(([key, value]) => `${key} ${ms(value)}`);
			this.recentTimings.unshift(
				`${metrics.reason} ${ms(duration)} [${stages.join(" / ")}] · ` +
				`read ${metrics.files} / ${metrics.bytes} B · hash ${ms(metrics.hashMs)} · ` +
				`pages ${metrics.pages} · Drive ${ms(metrics.firstRequestMs)} · transfer ${ms(metrics.firstTransferMs)}`
			);
			this.recentTimings.length = Math.min(this.recentTimings.length, 3);
			this.syncing = false;
			this.step = "";
			this.resumeQueue();
			const pending = this.index.dirtyPaths().length;
			const ops = this.index.data.pendingOps.length + Object.values(this.index.data.folders).filter(id => !id).length;
			const incoming = this.index.data.incoming?.length ?? 0;
			const summary = this.status.endSync({ pending, ops, incoming, failed: this.paused || failed || this.pendingIssues.size > 0 || !!this.index.data.inventoryUnverified?.length });
			if (opts?.notify) new Notice(
				`GDSync: ${summary ?? t.syncNoChanges}（${t.syncDuration((duration / 1000).toFixed(1))}）`, 6000);
		}
	}

	/** 古い/多すぎるキャッシュを脱ハイドレート */
	async evictCache(): Promise<void> {
		if (this.paused) return;
		if (this.migrating || this.scanning || this.syncing) return;
		const s = this.plugin.settings;
		const now = Date.now();
		const candidates: Array<{ rel: string; entry: IndexEntry }> = [];
		for (const [rel, entry] of Object.entries(this.index.data.files)) {
			if (this.openAttachments.has(rel)) continue;
			if (!entry.hydrated || entry.dirty || !entry.fileId) continue;
			if (this.queue.has(rel)) continue;
			// アップロード済みでリモートと一致しているものだけ安全に破棄できる
			if ((entry.hydratedMd5 ?? null) !== (entry.remoteMd5 ?? null)) continue;
			if (this.isFileOpen(rel)) continue;
			if (this.isEager(rel)) continue; // eager 指定は常に実体を保つ
			candidates.push({ rel, entry });
		}
		const maxAgeMs = s.cacheMaxAgeDays * 24 * 60 * 60 * 1000;
		const evictSet = new Set(
			candidates.filter((c) => now - c.entry.lastAccess > maxAgeMs)
		);
		const excess = this.index.hydratedCount() - s.cacheMaxCount;
		if (excess > 0) {
			const sorted = [...candidates].sort(
				(a, b) => a.entry.lastAccess - b.entry.lastAccess
			);
			for (const c of sorted.slice(0, excess)) evictSet.add(c);
		}
		let evicted = 0;
		for (const { rel, entry } of evictSet) {
			if (this.paused) { await this.index.flush(); return; }
			await this.withLock(rel, async () => {
				if (!entry.hydrated || entry.dirty || entry.recoveryOnly) return;
				const f = this.ops.getFile(this.toVault(rel));
				if (!f) return;
				const current = this.fileGuard(rel, f, entry);
				if (!await this.verifyLocalBaseline(rel, f, entry) || !await this.ops.truncateToStub(f, current)) return;
				this.rememberLocal(f, entry);
				entry.hydrated = false;
				entry.hydratedMd5 = undefined;
				entry.localMd5 = undefined;
				entry.syncState = "clean";
				this.index.markDirty();
				evicted++;
			});
		}
		if (evicted > 0) await this.index.flush();
	}

	private notifyError(prefix: string, e: unknown): void {
		console.error(`gdsync: ${prefix}`, e);
		const detail = e instanceof Error ? e.message : String(e);
		this.lastError = e instanceof ApiError ? `HTTP ${e.status}: ${detail}` : detail;
		// モバイルでも読めるよう詳細を必ず表示し、15秒表示する
		if (e instanceof AuthError) {
			new Notice(`GDSync: ${e.message}`, 15000);
		} else if (e instanceof NetworkError) {
			new Notice(`GDSync: ${prefix} (${t.possiblyOffline})\n${detail}`, 15000);
		} else if (e instanceof ApiError) {
			new Notice(`GDSync: ${prefix} (HTTP ${e.status})\n${e.message}`, 15000);
		} else {
			new Notice(`GDSync: ${prefix}\n${detail}`, 15000);
		}
	}
}
