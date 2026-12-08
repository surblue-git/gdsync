export const WRITING_EX_LEDGER = "_plug-set/_writing-ex/projects.json";
export const MAX_LEDGER_BYTES = 512 * 1024;

type Item = Record<string, unknown> & { id: string };
type Ledger = { version: 2; projects: Item[]; serials: Item[]; deletedProjects: string[]; deletedSerials: string[] };
const keys = new Set(["version", "projects", "serials", "deletedProjects", "deletedSerials"]);
const statuses = new Set(["collecting", "active", "submitted", "archived"]);

function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function items(value: unknown): value is Item[] {
	return Array.isArray(value) && value.every(item => object(item) && typeof item.id === "string" && item.id.length > 0) &&
		new Set(value.map(item => item.id)).size === value.length;
}

function idList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(id => typeof id === "string" && id.length > 0);
}

function parse(raw: string): Ledger | null {
	try {
		const value: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
		if (!object(value) || value.version !== 2 || Object.keys(value).some(key => !keys.has(key))) return null;
		const { projects, serials } = value;
		const deletedProjects = value.deletedProjects ?? [];
		const deletedSerials = value.deletedSerials ?? [];
		if (!items(projects) || !items(serials) || !idList(deletedProjects) || !idList(deletedSerials)) return null;
		if (projects.some(p => typeof p.name !== "string" || typeof p.status !== "string" || !statuses.has(p.status) ||
			!Array.isArray(p.files) || p.files.some(f => !object(f) || typeof f.path !== "string"))) return null;
		if (serials.some(s => typeof s.name !== "string" || typeof s.nextIssue !== "number" || !Number.isSafeInteger(s.nextIssue) || s.nextIssue < 1)) return null;
		return { version: 2, projects, serials, deletedProjects, deletedSerials };
	} catch { return null; }
}

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (object(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
	return value;
}

function equal(a: unknown, b: unknown): boolean {
	return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/** Combine independent record edits. A deletion requires an explicit Writing Ex deletion record. */
function mergeItems(base: Item[], local: Item[], remote: Item[], deleted: Set<string>): Item[] | null {
	const before = new Map(base.map(record => [record.id, record]));
	const mine = new Map(local.map(record => [record.id, record]));
	const theirs = new Map(remote.map(record => [record.id, record]));
	const result: Item[] = [];
	for (const id of new Set([...theirs.keys(), ...mine.keys(), ...before.keys()])) {
		const previous = before.get(id);
		const left = mine.get(id);
		const right = theirs.get(id);
		if (deleted.has(id)) {
			if ((left && !equal(left, previous)) || (right && !equal(right, previous)) || (left && right)) return null;
			continue;
		}
		if (previous && (!left || !right)) return null;
		let chosen: Item | undefined;
		if (equal(left, right) || equal(right, previous)) chosen = left;
		else if (equal(left, previous)) chosen = right;
		else return null;
		if (chosen) result.push(chosen);
	}
	return result;
}

export function mergeWritingExLedger(baseRaw: string | undefined, localRaw: string, remoteRaw: string): string | null {
	const local = parse(localRaw);
	const remote = parse(remoteRaw);
	if (!local || !remote) return null;
	if (equal(local, remote)) return remoteRaw;
	const base = baseRaw === undefined ? null : parse(baseRaw);
	if (!base) return null;
	const deletedProjects = new Set([...base.deletedProjects, ...remote.deletedProjects, ...local.deletedProjects]);
	const deletedSerials = new Set([...base.deletedSerials, ...remote.deletedSerials, ...local.deletedSerials]);
	const projects = mergeItems(base.projects, local.projects, remote.projects, deletedProjects);
	const serials = mergeItems(base.serials, local.serials, remote.serials, deletedSerials);
	if (!projects || !serials) return null;
	const issues = new Set<string>();
	const series = new Set(serials.map(serial => serial.id));
	for (const project of projects) {
		const serial = project.serial;
		if (serial == null) continue;
		if (!object(serial) || typeof serial.serialId !== "string" || !series.has(serial.serialId) ||
			typeof serial.issue !== "number" || !Number.isSafeInteger(serial.issue) || serial.issue < 1) return null;
		const issue = JSON.stringify([serial.serialId, serial.issue]);
		if (issues.has(issue)) return null;
		issues.add(issue);
	}
	const result: Ledger = { version: 2, projects, serials, deletedProjects: [...deletedProjects], deletedSerials: [...deletedSerials] };
	return equal(result, remote) ? remoteRaw : JSON.stringify(result, null, 2);
}
