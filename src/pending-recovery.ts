import type GdsyncPlugin from "./main";
import type { DriveClient } from "./drive-client";
import type { DriveItemMeta, IndexEntry } from "./types";
import { md5Hex } from "./content-md5";
import { driveAliasId } from "./sync-paths";
import { GOOGLE_APPS_PREFIX } from "./drive-client";

type RecoveryAction = "adopt-drive" | "restore-missing" | "link-drive" | "merge-stub" | "restore-empty-drive" | "retain-alias";
interface DuplicateStub { rel: string; entryStamp: string; mtime?: number; missing: boolean; retained?: boolean; md5?: string }
interface DesktopEvidence {
	rel: string; fileId: string; md5: string; bytes: number; remoteModifiedTime: string;
}
interface DesktopReference { version: 1; rootId: string; files: DesktopEvidence[] }

export interface RecoveryRow {
	rel: string;
	localBytes: number;
	remoteBytes?: number;
	ready: boolean;
	reason: string;
	entryStamp: string;
	localMd5?: string;
	mtime?: number;
	remote?: DriveItemMeta;
	action?: RecoveryAction;
	localMissing?: boolean;
	desktopEvidence?: DesktopEvidence;
	duplicateStub?: DuplicateStub;
}
export interface RecoveryPlan {
	rootId: string;
	base: string;
	rows: RecoveryRow[];
}
export interface RecoveryResult {
	backup: string;
	restored: string[];
	skipped: string[];
}
export type RecoveryProgress = (text: string) => void | boolean;

/** Normal adoption only reads Drive. Restoring an empty Drive file requires a separate explicit choice. */
export class PendingRecovery {
	constructor(private plugin: GdsyncPlugin, private drive: DriveClient,
		private verifyPath: (rel: string, meta: DriveItemMeta) => Promise<boolean>,
		private excluded: (rel: string) => boolean) { }

	private stamp(entry: IndexEntry): string {
		const { lastAccess, lastFreshCheck, ...state } = entry;
		return JSON.stringify(state);
	}
	private remoteStamp(meta: DriveItemMeta): string {
		return JSON.stringify([meta.id, meta.name, meta.parents, meta.md5Checksum, meta.size, meta.trashed, meta.mimeType]);
	}
	private checkIdleState(): void {
		if (this.plugin.index.data.pendingOps.length || this.plugin.index.data.incoming?.length)
			throw new Error("保留中の構造変更・受信差分があります。通常同期で確認してから再診断してください。");
	}
	private async desktopReference(): Promise<DesktopReference | null> {
		const adapter = this.plugin.app.vault.adapter;
		const path = `${this.plugin.manifest.dir}/desktop-reference.json`;
		if (!await adapter.exists(path)) return null;
		const value = JSON.parse(await adapter.read(path)) as DesktopReference;
		if (value.version !== 1 || value.rootId !== this.plugin.settings.rootFolderId || !Array.isArray(value.files))
			throw new Error("デスクトップ照合表の形式または同期先が一致しません。");
		return value;
	}
	private referenceMatches(evidence: DesktopEvidence | undefined, rel: string, meta: DriveItemMeta, local: ArrayBuffer): boolean {
		return !!evidence && evidence.rel === rel && evidence.fileId === meta.id && evidence.bytes === local.byteLength &&
			evidence.md5 === md5Hex(local) && Number.isFinite(Date.parse(evidence.remoteModifiedTime)) &&
			Date.parse(evidence.remoteModifiedTime) === Date.parse(meta.modifiedTime ?? "") &&
			Number(meta.size) === 0 && meta.md5Checksum === md5Hex(new ArrayBuffer(0));
	}
	private async matchUnlinked(rel: string, local: ArrayBuffer): Promise<DriveItemMeta> {
		const slash = rel.lastIndexOf("/");
		const parent = slash < 0 ? this.plugin.settings.rootFolderId : this.plugin.index.getFolderId(rel.slice(0, slash));
		if (!parent) throw new Error("親フォルダとの対応が不明なため保留");
		const candidates = (await this.drive.findChildrenByName(parent, rel.slice(slash + 1), true)).filter(meta =>
			!meta.trashed && !meta.shortcutDetails && !meta.mimeType.startsWith(GOOGLE_APPS_PREFIX) && !!meta.md5Checksum);
		const matching = candidates.filter(meta => meta.md5Checksum === md5Hex(local) && Number(meta.size) === local.byteLength);
		const candidate = candidates.length === 1 ? candidates[0] : matching.length === 1 ? matching[0] : undefined;
		if (!candidate) throw new Error("同じ場所のDriveファイルを一意に確認できないため保留");
		await this.duplicateStub(rel, candidate);
		return candidate;
	}
	/** Retain an orphaned alias as a local recovery copy if its original is registered at another path. */
	private async registeredAliasOrigin(rel: string, entry: IndexEntry): Promise<DriveItemMeta | undefined> {
		const id = driveAliasId(rel.split("/").pop() ?? "");
		if (!id || entry.fileId || entry.creationId) return undefined;
		const other = this.plugin.index.pathById(id);
		if (!other || other === rel || this.plugin.index.getFile(other)?.fileId !== id || this.excluded(other)) return undefined;
		const meta = await this.remote(rel, { ...entry, fileId: id });
		if (!await this.verifyPath(other, meta)) return undefined;
		const name = rel.split("/").pop()!;
		if (!meta.parents?.[0] || (await this.drive.findChildrenByName(meta.parents[0], name)).length) return undefined;
		return meta;
	}
	private async duplicateStub(rel: string, meta: DriveItemMeta): Promise<DuplicateStub | undefined> {
		const { index, ops, engine } = this.plugin;
		const other = index.pathById(meta.id);
		if (!other || other === rel) return undefined;
		const entry = index.getFile(other);
		const file = ops.getFile(engine.toVault(other));
		const referenced = [this.plugin.app.metadataCache.resolvedLinks, this.plugin.app.metadataCache.unresolvedLinks]
			.some(map => Object.values(map ?? {}).some(links => (links[engine.toVault(other)] ?? 0) > 0));
		if (entry && !entry.dirty && entry.hydrated && !entry.recoveryOnly && file && !engine.isFileOpenPublic(other) &&
			await this.verifyPath(other, meta) && !!meta.md5Checksum && md5Hex(await ops.readBinary(file)) === meta.md5Checksum) {
			// A verified cached alias may contain useful content or be linked from notes.
			// Keep the file in place as a local recovery copy when moving its binding.
			return { rel: other, entryStamp: this.stamp(entry), mtime: file.stat.mtime, missing: false, retained: true, md5: meta.md5Checksum };
		}
		if (!entry || entry.dirty || entry.hydrated || entry.recoveryOnly || entry.hydratedMd5 || entry.localSize !== 0 ||
			referenced || engine.isFileOpenPublic(other) || (file && ((await ops.readBinary(file)).byteLength !== 0 || file.stat.size !== 0)))
			throw new Error(`同じDriveファイルは「${other}」に登録済みで、空の未取得スタブと確認できないため保留`);
		return { rel: other, entryStamp: this.stamp(entry), mtime: file?.stat.mtime, missing: !file };
	}
	private async remote(rel: string, entry: IndexEntry): Promise<DriveItemMeta> {
		if (!entry.fileId || entry.recoveryOnly) throw new Error("Driveとの対応がないため保留");
		const meta = await this.drive.getMeta(entry.fileId, "id,name,parents,mimeType,size,md5Checksum,modifiedTime,trashed,shortcutDetails");
		if (meta.id !== entry.fileId || meta.trashed || meta.shortcutDetails || !meta.md5Checksum ||
			!await this.verifyPath(rel, meta)) throw new Error("Drive側が削除・移動済み、または対応を確認できないため保留");
		const size = Number(meta.size);
		if (!Number.isSafeInteger(size) || size < 0) throw new Error("Drive側のサイズが不明なため保留");
		if (size > this.plugin.settings.maxFileSizeMB * 1024 * 1024) throw new Error("最大ファイルサイズを超えるため保留");
		return meta;
	}

	async inspect(progress: RecoveryProgress = () => {}): Promise<RecoveryPlan> {
		this.checkIdleState();
		const { index, engine, ops } = this.plugin;
		const reference = await this.desktopReference();
		const plan: RecoveryPlan = { rootId: this.plugin.settings.rootFolderId, base: engine.basePath(), rows: [] };
		const paths = index.dirtyPaths().sort();
		for (const rel of paths) {
			if (progress(`${plan.rows.length + 1}/${paths.length}: ${engine.toVault(rel)}`) === false) break;
			const entry = index.getFile(rel)!;
			const row: RecoveryRow = { rel, localBytes: 0, ready: false, reason: "", entryStamp: this.stamp(entry) };
			plan.rows.push(row);
			try {
				if (this.excluded(rel)) throw new Error("除外対象のため保留");
				const file = ops.getFile(engine.toVault(rel));
				if (!file && !(entry.fileId && entry.localSize === 0 && entry.localMd5 === md5Hex(new ArrayBuffer(0)) &&
					!entry.hydratedMd5 && entry.revision === 1 && entry.syncState !== "conflict"))
					throw new Error("ローカル内容があった可能性を否定できないため、欠落登録を保留");
				row.localMissing = !file;
				row.mtime = file?.stat.mtime;
				const data = file ? await ops.readBinary(file) : new ArrayBuffer(0);
				row.localBytes = data.byteLength;
				row.localMd5 = md5Hex(data);
				const aliasOrigin = await this.registeredAliasOrigin(rel, entry);
				const candidate = !entry.fileId && !aliasOrigin ? await this.matchUnlinked(rel, data) : null;
				if (candidate && entry.creationId && candidate.id !== entry.creationId && candidate.md5Checksum !== row.localMd5)
					throw new Error("未確認の送信が残っているため保留");
				if (candidate) row.duplicateStub = await this.duplicateStub(rel, candidate);
				row.remote = aliasOrigin ?? await this.remote(rel, candidate ? { ...entry, fileId: candidate.id } : entry);
				row.remoteBytes = Number(row.remote.size);
				if ((file ? ops.getFile(engine.toVault(rel)) !== file || file.stat.mtime !== row.mtime : !!ops.getFile(engine.toVault(rel))) ||
					index.getFile(rel) !== entry || this.stamp(entry) !== row.entryStamp)
					throw new Error("診断中に変更されたため再診断が必要");
				row.action = aliasOrigin ? "retain-alias" : row.localMissing ? "restore-missing" : row.duplicateStub ? "merge-stub" : candidate ? "link-drive" : "adopt-drive";
				if (row.remoteBytes === 0 && row.localBytes > 0 && !aliasOrigin) {
					const evidence = reference?.files.find(item => item.rel === rel);
					if (!this.referenceMatches(evidence, rel, row.remote, data)) throw new Error("Drive側は空。ローカル内容を保護して保留");
					row.desktopEvidence = evidence;
					row.action = "restore-empty-drive";
				}
				row.ready = true;
				row.reason = row.action === "retain-alias" ? "元ファイルは登録済み。別名をローカルの復旧用コピーとして保持（送信なし）" :
					row.action === "restore-empty-drive" ? "デスクトップと内容一致。空のDriveを復元可能（送信あり）" :
					row.localMissing ? "以前は空の仮ファイル。Drive版を再取得して登録を修復可能" :
					row.duplicateStub ? `別名「${row.duplicateStub.rel}」を${row.duplicateStub.retained ? "復旧用コピーとして保持" : "退避"}し、登録を統合（送信なし）` :
					candidate ? (row.localMd5 === row.remote.md5Checksum ? "同じ場所・同じ内容のDriveファイルと対応付け可能（送信不要）" : "同じ場所のDriveファイルを確認。両方を退避して登録・取得を修復可能") :
					row.localMd5 === row.remote.md5Checksum ? "内容一致・送信不要" : "退避してDrive版を取得可能";
			} catch (e) { row.reason = e instanceof Error ? e.message : String(e); }
		}
		return plan;
	}

	async apply(plan: RecoveryPlan, selected: string[], progress: RecoveryProgress = () => {}, allowDriveRepair = false): Promise<RecoveryResult> {
		this.checkIdleState();
		const { index, engine, ops, app } = this.plugin;
		if (plan.rootId !== this.plugin.settings.rootFolderId || plan.base !== engine.basePath()) throw new Error("同期先が変わっています。再診断してください。");
		const rows = selected.map(rel => plan.rows.find(row => row.rel === rel));
		if (new Set(selected).size !== selected.length || rows.some(row => !row?.ready)) throw new Error("選択を再確認してください。");
		if (!allowDriveRepair && rows.some(row => row?.action === "restore-empty-drive"))
			throw new Error("空のDriveを修復するには、送信を伴う修復の明示選択が必要です。");
		const reference = await this.desktopReference();
		const adapter = app.vault.adapter;
		const directory = `${this.plugin.manifest.dir}/recovery-backup`;
		if (!await adapter.exists(directory)) await adapter.mkdir(directory);
		const backup = `${directory}/${Date.now()}-${Math.random().toString(36).slice(2)}`;
		await adapter.mkdir(backup);
		const result: RecoveryResult = { backup, restored: [], skipped: [] };
		// A full index snapshot supports recovery even after an interrupted partial batch.
		const indexBefore = JSON.stringify(index.data);
		await adapter.write(`${backup}/index-before.json`, indexBefore);
		if (await adapter.read(`${backup}/index-before.json`) !== indexBefore) throw new Error("同期記録の退避を照合できません。");
		await adapter.write(`${backup}/plan.json`, JSON.stringify(plan, null, 2));
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i]!;
			if (progress(`${i + 1}/${rows.length}: ${engine.toVault(row.rel)}`) === false) {
				result.skipped.push(...rows.slice(i).map(pending => `${pending!.rel}: 中止しました（未処理）`));
				break;
			}
			try {
				this.checkIdleState();
				if (this.excluded(row.rel)) throw new Error("除外対象のため保留");
				const entry = index.getFile(row.rel);
				const path = engine.toVault(row.rel);
				let file = ops.getFile(path);
				if (!entry || this.stamp(entry) !== row.entryStamp ||
					(row.localMissing ? !!file : !file || file.stat.mtime !== row.mtime))
					throw new Error("診断後にローカル状態が変更されたため保留");
				const local = file ? await ops.readBinary(file) : new ArrayBuffer(0);
				if (md5Hex(local) !== row.localMd5) throw new Error("診断後にローカル内容が変更されたため保留");
				if (!entry.fileId && row.action !== "link-drive" && row.action !== "merge-stub" && row.action !== "retain-alias") throw new Error("Driveとの対応がないため保留");
				const boundEntry = entry.fileId ? entry : { ...entry, fileId: row.remote!.id };
				if (row.action === "retain-alias" && (await this.registeredAliasOrigin(row.rel, entry))?.id !== boundEntry.fileId)
					throw new Error("別名の参照先が変更されたため保留");
				if ((row.action === "link-drive" || row.action === "merge-stub") && await this.matchUnlinked(row.rel, local).then(item => item.id) !== boundEntry.fileId)
					throw new Error("Driveの対応候補が変わったため保留");
				if (row.action !== "retain-alias" && JSON.stringify(await this.duplicateStub(row.rel, row.remote!)) !== JSON.stringify(row.duplicateStub))
					throw new Error("対応する重複スタブの状態が変わったため保留");
				let meta = await this.remote(row.rel, boundEntry);
				if (this.remoteStamp(meta) !== this.remoteStamp(row.remote!)) throw new Error("診断後にDrive側が変更されたため再診断が必要");
				let data = await this.drive.download(meta.id);
				if (data.byteLength !== Number(meta.size) || md5Hex(data) !== meta.md5Checksum) throw new Error("取得したDrive内容を照合できません");
				if (data.byteLength === 0 && local.byteLength > 0 && row.action !== "restore-empty-drive" && row.action !== "retain-alias") throw new Error("Drive側は空のため保留");
				if (row.action === "restore-empty-drive" && !this.referenceMatches(reference?.files.find(item => item.rel === row.rel), row.rel, meta, local))
					throw new Error("現在のデスクトップ照合表と一致しないため保留");
				if (this.remoteStamp(await this.remote(row.rel, boundEntry)) !== this.remoteStamp(meta)) throw new Error("取得中にDrive側が変更されたため保留");
				const prefix = `${backup}/${i}`;
				await adapter.writeBinary(`${prefix}.local.bin`, local);
				await adapter.writeBinary(`${prefix}.drive.bin`, data);
				const record = JSON.stringify({ path, rel: row.rel, entry, remote: meta, localMissing: !!row.localMissing, action: row.action, desktopEvidence: row.desktopEvidence, localMd5: row.localMd5, remoteMd5: meta.md5Checksum });
				await adapter.write(`${prefix}.json`, record);
				if (md5Hex(await adapter.readBinary(`${prefix}.local.bin`)) !== row.localMd5 ||
					md5Hex(await adapter.readBinary(`${prefix}.drive.bin`)) !== meta.md5Checksum || await adapter.read(`${prefix}.json`) !== record)
					throw new Error("退避内容を照合できません");
				let previousDuplicate: IndexEntry | undefined;
				if (row.duplicateStub) {
					previousDuplicate = { ...index.getFile(row.duplicateStub.rel)! };
					const duplicateFile = ops.getFile(engine.toVault(row.duplicateStub.rel));
					const duplicateBytes = duplicateFile ? await ops.readBinary(duplicateFile) : new ArrayBuffer(0);
					const expected = row.duplicateStub.md5 ?? md5Hex(new ArrayBuffer(0));
					if (md5Hex(duplicateBytes) !== expected) throw new Error("重複スタブの内容が変わったため保留");
					const duplicateRecord = JSON.stringify({ ...row.duplicateStub, entry: previousDuplicate });
					await adapter.writeBinary(`${prefix}.duplicate.bin`, duplicateBytes);
					await adapter.write(`${prefix}.duplicate.json`, duplicateRecord);
					if (md5Hex(await adapter.readBinary(`${prefix}.duplicate.bin`)) !== expected || await adapter.read(`${prefix}.duplicate.json`) !== duplicateRecord)
						throw new Error("重複スタブの退避を照合できません");
				}
				const unchanged = () => index.getFile(row.rel) === entry && this.stamp(entry) === row.entryStamp &&
					(row.localMissing ? !ops.getFile(path) : !!file && ops.getFile(path) === file && file.path === engine.toVault(row.rel) && file.stat.mtime === row.mtime);
				if (!unchanged() || (file && md5Hex(await ops.readBinary(file)) !== row.localMd5)) throw new Error("退避中にローカルが変更されたため保留");
				if (this.remoteStamp(await this.remote(row.rel, boundEntry)) !== this.remoteStamp(meta) || !unchanged())
					throw new Error("退避中にDrive側またはローカルが変更されたため保留");
				if (row.action === "retain-alias") {
					if (!file || !unchanged() || (await this.registeredAliasOrigin(row.rel, entry))?.id !== meta.id ||
						md5Hex(await ops.readBinary(file)) !== row.localMd5 || !unchanged())
						throw new Error("別名の状態が変わったため保留");
					const retained: IndexEntry = { ...entry, recoveryOnly: true, dirty: false, syncState: "clean", creationId: undefined, localMd5: row.localMd5 };
					index.setFile(row.rel, retained);
					try { await index.flush(); }
					catch (e) { index.setFile(row.rel, entry); throw e; }
					engine.queue.cancel(row.rel);
					result.restored.push(row.rel);
					continue;
				}
				if (row.action === "restore-empty-drive") {
					// Recheck immediately before the sole remote write. Never retry an uncertain write.
					await adapter.write(`${prefix}.write-started.json`, JSON.stringify({ fileId: meta.id, md5: row.localMd5 }));
					const latest = await this.remote(row.rel, boundEntry);
					if (!unchanged() || this.remoteStamp(latest) !== this.remoteStamp(meta) ||
						!this.referenceMatches(reference?.files.find(item => item.rel === row.rel), row.rel, latest, local))
						throw new Error("送信直前に状態が変わったため保留");
					const version = await this.drive.getConditionalFileVersion(meta.id);
					if (!version || version.md5Checksum !== meta.md5Checksum || !unchanged() || !file || md5Hex(await ops.readBinary(file)) !== row.localMd5 || !unchanged())
						throw new Error("Driveの版を安全に確認できないため送信を保留");
					await this.drive.upload({ fileId: meta.id, mimeType: meta.mimeType, data: local, ifMatchV2: version.etag });
					meta = await this.remote(row.rel, boundEntry);
					data = await this.drive.download(meta.id);
					if (md5Hex(data) !== row.localMd5 || meta.md5Checksum !== row.localMd5 || data.byteLength !== local.byteLength)
						throw new Error("送信後の照合が未完了です。自動再送せず、再診断してください");
					if (!unchanged()) throw new Error("送信中にローカルが変更されました。元の編集を保持して保留");
				}
				if (row.localMissing) file = await ops.createWithContent(path, data);
				else if (row.localMd5 !== meta.md5Checksum && !await ops.writeContent(file!, data, unchanged)) throw new Error("書き込み中に変更されたため保留");
				if (!file) throw new Error("ローカルファイルの作成を確認できません");
				if (index.getFile(row.rel) !== entry || this.stamp(entry) !== row.entryStamp || md5Hex(await ops.readBinary(file)) !== meta.md5Checksum)
					throw new Error("反映後の状態が変わったため保留。退避内容を確認してください");
				if (row.duplicateStub) {
					if (JSON.stringify(await this.duplicateStub(row.rel, meta)) !== JSON.stringify(row.duplicateStub))
						throw new Error("重複スタブが変更されたため保留");
					const duplicateFile = ops.getFile(engine.toVault(row.duplicateStub.rel));
					if (duplicateFile && !row.duplicateStub.retained) await ops.deleteLocal(duplicateFile);
					if (index.getFile(row.rel) !== entry || this.stamp(entry) !== row.entryStamp || md5Hex(await ops.readBinary(file)) !== meta.md5Checksum)
						throw new Error("登録統合中に元のノートが変更されたため保留");
					if (row.duplicateStub.retained) index.setFile(row.duplicateStub.rel, { ...previousDuplicate!, fileId: "", creationId: undefined, recoveryOnly: true, dirty: false, syncState: "clean" });
					else index.deleteFile(row.duplicateStub.rel);
				}
				engine.queue.cancel(row.rel);
				const previous = { ...entry };
				entry.fileId = meta.id;
				entry.hydrated = true;
				entry.dirty = false;
				entry.syncState = "clean";
				entry.remoteMd5 = entry.hydratedMd5 = entry.localMd5 = meta.md5Checksum;
				entry.remoteSize = data.byteLength;
				entry.remoteModifiedTime = Date.parse(meta.modifiedTime ?? "") || 0;
				entry.localSize = file.stat.size;
				entry.localMtime = file.stat.mtime;
				entry.lastAccess = entry.lastFreshCheck = Date.now();
				entry.conflictCopy = undefined;
				entry.recoveryPending = false;
				index.setFile(row.rel, entry);
				try { await index.flush(); }
				catch (e) {
					index.setFile(row.rel, previous);
					if (row.duplicateStub && previousDuplicate) index.setFile(row.duplicateStub.rel, previousDuplicate);
					throw e;
				}
				result.restored.push(row.rel);
			} catch (e) {
				result.skipped.push(`${row.rel}: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		await adapter.write(`${backup}/result.json`, JSON.stringify(result, null, 2));
		return result;
	}
}
