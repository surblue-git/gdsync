import { requestUrl, RequestUrlParam, RequestUrlResponse } from "obsidian";
import { AuthManager } from "./auth";
import { t } from "./i18n";
import { DriveChange, DriveItemMeta } from "./types";
import { readWithTimeout } from "./request-timeout";
import { sanitizeName, legacySpacedName } from "./vault-ops";

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const V2_API = "https://www.googleapis.com/drive/v2";
const V2_UPLOAD_API = "https://www.googleapis.com/upload/drive/v2";

export const FOLDER_MIME = "application/vnd.google-apps.folder";
export const GOOGLE_APPS_PREFIX = "application/vnd.google-apps.";

const FILE_FIELDS =
	"id,name,mimeType,parents,md5Checksum,modifiedTime,size,trashed,shortcutDetails";

/** トランスポートレベルの失敗（オフライン等）。リトライ対象 */
export class NetworkError extends Error { }

/** HTTP エラー。status で分岐する */
export class ApiError extends Error {
	constructor(public status: number, message: string) {
		super(message);
	}
}

export interface UploadParams {
	ifMatch?: string;
	/** A v2 ETag is only valid on the v2 conditional media endpoint. */
	ifMatchV2?: string;
	/** 既存ファイルの更新なら指定 (PATCH)、新規なら undefined (POST) */
	fileId?: string;
	creationId?: string;
	name?: string;
	parentId?: string;
	mimeType: string;
	data: ArrayBuffer;
}

function extractErrorMessage(res: RequestUrlResponse): string {
	try {
		const j = res.json;
		if (j?.error?.message) return j.error.message;
	} catch (e) {
		/* JSONでないレスポンス */
	}
	try {
		return (res.text || "").slice(0, 300);
	} catch (e) {
		return "";
	}
}

/** multipart/related ボディを ArrayBuffer 連結で構築（requestUrl は FormData 不可） */
function buildMultipartBody(
	metadata: Record<string, unknown>,
	data: ArrayBuffer,
	contentType: string
): { body: ArrayBuffer; contentType: string } {
	const boundary = "gdsync_" + Math.random().toString(36).slice(2);
	const enc = new TextEncoder();
	const head = enc.encode(
		`--${boundary}\r\n` +
		`Content-Type: application/json; charset=UTF-8\r\n\r\n` +
		`${JSON.stringify(metadata)}\r\n` +
		`--${boundary}\r\n` +
		`Content-Type: ${contentType}\r\n\r\n`
	);
	const tail = enc.encode(`\r\n--${boundary}--`);
	const body = new Uint8Array(head.byteLength + data.byteLength + tail.byteLength);
	body.set(head, 0);
	body.set(new Uint8Array(data), head.byteLength);
	body.set(tail, head.byteLength + data.byteLength);
	return {
		body: body.buffer,
		contentType: `multipart/related; boundary=${boundary}`,
	};
}

export class DriveClient {
	onRequest?: (transfer: boolean) => void;
	constructor(private auth: AuthManager) { }

	/** 認証ヘッダ付与 + 401時1回だけリフレッシュ&リトライ + エラー分類 */
	private async call(
		params: Omit<RequestUrlParam, "throw">,
		transfer = false
	): Promise<RequestUrlResponse> {
		const exec = async (): Promise<RequestUrlResponse> => {
			const token = await this.auth.getAccessToken();
			const headers: Record<string, string> = {
				...(params.headers || {}),
				Authorization: `Bearer ${token}`,
			};
			try {
				this.onRequest?.(transfer);
				const request = requestUrl({ ...params, headers, throw: false });
				return await ((!params.method || params.method === "GET")
					? readWithTimeout(request, "Google Drive") : request);
			} catch (e) {
				throw new NetworkError(
					t.networkError(e instanceof Error ? e.message : String(e))
				);
			}
		};
		let res = await exec();
		if (res.status === 401) {
			await this.auth.forceRefresh();
			res = await exec();
		}
		if (res.status >= 400) {
			throw new ApiError(res.status, extractErrorMessage(res));
		}
		return res;
	}

	/** 接続テスト用 */
	async about(): Promise<{ displayName: string; emailAddress: string }> {
		const res = await this.call({
			url: `${API}/about?fields=${encodeURIComponent("user(displayName,emailAddress)")}`,
		});
		return res.json.user;
	}

	/** Inventory the configured subtree in parent batches. Capture the changes cursor before calling this. */
	async listAll(
		onPage?: (count: number) => void,
		checkpoint?: () => void,
		rootId?: string
	): Promise<DriveItemMeta[]> {
		const items: DriveItemMeta[] = [];
		const seen = new Set<string>();
		const folders = rootId ? [rootId] : [];
		if (rootId) seen.add(rootId);
		let cursor = 0;
		do {
			const parents = folders.slice(cursor, cursor + 20);
			cursor += parents.length;
			const query = rootId ? `trashed=false and (${parents.map(id => `'${id.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}' in parents`).join(" or ")})` : "trashed=false";
			let pageToken: string | undefined;
			const tokens = new Set<string>();
			do {
				checkpoint?.();
				const params = new URLSearchParams({ q: query, fields: `nextPageToken,incompleteSearch,files(${FILE_FIELDS})`, pageSize: "1000", spaces: "drive" });
				if (pageToken) params.set("pageToken", pageToken);
				const { json: data } = await this.call({ url: `${API}/files?${params.toString()}` });
				if (data.incompleteSearch) throw new Error("Google Drive returned an incomplete file inventory");
				for (const f of (data.files ?? []) as DriveItemMeta[]) {
					if (seen.has(f.id)) continue;
					seen.add(f.id);
					items.push(f);
					if (rootId && f.mimeType === FOLDER_MIME && !f.trashed && !f.name.startsWith(".")) folders.push(f.id);
				}
				pageToken = data.nextPageToken;
				if (pageToken && tokens.has(pageToken)) throw new Error("Google Drive repeated an inventory page");
				if (pageToken) tokens.add(pageToken);
				onPage?.(items.length);
			} while (pageToken);
		} while (rootId && cursor < folders.length);
		return items;
	}

	/** Read-only, parent-scoped lookup. Keep all pages to detect ambiguous same-name matches. */
	async findChildrenByName(parentId: string, name: string, includeLegacy = false): Promise<DriveItemMeta[]> {
		const escape = (value: string) => value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
		const items: DriveItemMeta[] = [];
		let pageToken: string | undefined;
		do {
			const params = new URLSearchParams({
				q: `'${escape(parentId)}' in parents${includeLegacy ? "" : ` and name='${escape(name)}'`} and trashed=false`,
				fields: `nextPageToken,incompleteSearch,files(${FILE_FIELDS})`, pageSize: "1000", spaces: "drive",
			});
			if (pageToken) params.set("pageToken", pageToken);
			const result = await this.call({ url: `${API}/files?${params.toString()}` });
			if (result.json.incompleteSearch) throw new Error("Google Drive returned an incomplete name lookup");
			items.push(...(result.json.files ?? []));
			pageToken = result.json.nextPageToken;
		} while (pageToken);
		return includeLegacy ? items.filter(item => item.name === name || sanitizeName(item.name) === name || legacySpacedName(item.name) === name) : items;
	}

	/** フォルダ選択UI用: 全フォルダ（id, name, parents） */
	async listAllFolders(): Promise<DriveItemMeta[]> {
		const items: DriveItemMeta[] = [];
		let pageToken: string | undefined;
		do {
			const params = new URLSearchParams({
				q: `mimeType='${FOLDER_MIME}' and trashed=false`,
				fields: "nextPageToken,files(id,name,parents)",
				pageSize: "1000",
			});
			if (pageToken) params.set("pageToken", pageToken);
			const res = await this.call({ url: `${API}/files?${params.toString()}` });
			const data = res.json;
			for (const f of data.files || []) items.push(f as DriveItemMeta);
			pageToken = data.nextPageToken;
		} while (pageToken);
		return items;
	}

	async getMeta(fileId: string, fields = FILE_FIELDS): Promise<DriveItemMeta> {
		const res = await this.call({
			url: `${API}/files/${fileId}?fields=${encodeURIComponent(fields)}`,
		});
		const etag = Object.entries(res.headers ?? {}).find(([key]) => key.toLowerCase() === "etag")?.[1];
		return { ...res.json, etag };
	}

	/** v3 can omit ETag. v2 returns the file version together with its content checksum. */
	async getConditionalFileVersion(fileId: string): Promise<{ etag: string; md5Checksum: string } | null> {
		const fields = encodeURIComponent("id,etag,md5Checksum,labels(trashed)");
		const response = await this.call({ url: `${V2_API}/files/${encodeURIComponent(fileId)}?fields=${fields}` });
		const file = response.json;
		if (file.id !== fileId || file.labels?.trashed !== false ||
			typeof file.etag !== "string" || !file.etag || file.etag.startsWith("W/") ||
			typeof file.md5Checksum !== "string" || !file.md5Checksum) return null;
		return { etag: file.etag, md5Checksum: file.md5Checksum };
	}

	private async uploadConditionalV2(p: UploadParams): Promise<DriveItemMeta> {
		if (!p.fileId || !p.ifMatchV2 || p.ifMatch || p.ifMatchV2.startsWith("W/"))
			throw new Error("A strong v2 ETag and existing file ID are required");
		const fields = encodeURIComponent("id,etag,md5Checksum,fileSize,modifiedDate");
		// newRevision retains the previous version. If-Match rejects a concurrent
		// write at the server, including a second writer using the same predecessor.
		const response = await this.call({
			url: `${V2_UPLOAD_API}/files/${encodeURIComponent(p.fileId)}?uploadType=media&newRevision=true&fields=${fields}`,
			method: "PUT",
			headers: { "If-Match": p.ifMatchV2 },
			contentType: p.mimeType,
			body: p.data,
		}, true);
		const meta = response.json;
		return { ...meta, size: meta.fileSize, modifiedTime: meta.modifiedDate };
	}

	async download(fileId: string): Promise<ArrayBuffer> {
		const res = await this.call({
			url: `${API}/files/${fileId}?alt=media`,
		}, true);
		return res.arrayBuffer;
	}

	async upload(p: UploadParams): Promise<DriveItemMeta> {
		if (p.ifMatchV2 !== undefined) return this.uploadConditionalV2(p);
		const metadata: Record<string, unknown> = {};
		if (!p.fileId && p.creationId) metadata.id = p.creationId;
		if (p.name) metadata.name = p.name;
		if (!p.fileId) {
			metadata.mimeType = p.mimeType;
			if (p.parentId) metadata.parents = [p.parentId];
		}
		const { body, contentType } = buildMultipartBody(metadata, p.data, p.mimeType);
		const fields = encodeURIComponent("id,name,md5Checksum,modifiedTime,size");
		const url = p.fileId
			? `${UPLOAD_API}/files/${p.fileId}?uploadType=multipart&fields=${fields}`
			: `${UPLOAD_API}/files?uploadType=multipart&fields=${fields}`;
		let res: RequestUrlResponse;
		try {
			res = await this.call({
				url,
				method: p.fileId ? "PATCH" : "POST",
				headers: p.fileId && p.ifMatch ? { "If-Match": p.ifMatch } : undefined,
				contentType,
				body,
			}, true);
		} catch (e) {
			if (e instanceof ApiError && e.status === 409 && p.creationId && !p.fileId) {
				// Recover the successful creation; the engine compares the actual bytes before ACK.
				return { ...await this.getMeta(p.creationId), gdsyncRecovered: true };
			}
			throw e;
		}
		return res.json as DriveItemMeta;
	}

	async generateId(): Promise<string> {
		const res = await this.call({ url: `${API}/files/generateIds?count=1&space=drive&type=files` });
		return res.json.ids[0];
	}

	async createFolder(name: string, parentId: string, creationId?: string): Promise<string> {
		try {
			const res = await this.call({
				url: `${API}/files?fields=id`,
				method: "POST",
				contentType: "application/json",
				body: JSON.stringify({
					id: creationId,
					name,
					mimeType: FOLDER_MIME,
					parents: [parentId],
				}),
			});
			return res.json.id as string;
		} catch (e) {
			if (e instanceof ApiError && e.status === 409 && creationId) return creationId;
			throw e;
		}
	}

	/** rename / move / trash 等のメタデータ更新 */
	async patchMeta(
		fileId: string,
		body: Record<string, unknown>,
		query?: Record<string, string>
	): Promise<DriveItemMeta> {
		const params = new URLSearchParams({ fields: FILE_FIELDS, ...(query || {}) });
		const res = await this.call({
			url: `${API}/files/${fileId}?${params.toString()}`,
			method: "PATCH",
			contentType: "application/json",
			body: JSON.stringify(body),
		});
		return res.json as DriveItemMeta;
	}

	async trash(fileId: string): Promise<void> {
		await this.patchMeta(fileId, { trashed: true });
	}

	async getStartPageToken(): Promise<string> {
		const res = await this.call({
			url: `${API}/changes/startPageToken`,
		});
		return res.json.startPageToken as string;
	}

	/**
	 * changes.list をページング吸収して差分一覧を返す。
	 * pageToken 失効（400/404/410）は ApiError のまま投げる → 呼び出し側でフル再スキャン
	 */
	async listChanges(
		pageToken: string,
		checkpoint?: () => void,
		onPage?: () => void
	): Promise<{ changes: DriveChange[]; newStartPageToken: string }> {
		const changes: DriveChange[] = [];
		let token = pageToken;
		let newStart = "";
		for (; ;) {
			checkpoint?.();
			const params = new URLSearchParams({
				pageToken: token,
				fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FILE_FIELDS}))`,
				pageSize: "1000",
				restrictToMyDrive: "true",
				spaces: "drive",
			});
			const res = await this.call({ url: `${API}/changes?${params.toString()}` });
			onPage?.();
			const data = res.json;
			for (const c of data.changes || []) changes.push(c as DriveChange);
			if (data.newStartPageToken) {
				newStart = data.newStartPageToken;
				break;
			}
			token = data.nextPageToken;
		}
		return { changes, newStartPageToken: newStart };
	}
}
