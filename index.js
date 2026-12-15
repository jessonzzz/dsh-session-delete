/**
 * Host half of `dsh-session-delete`.
 *
 * Registers the `sessionDelete` Cordis service, its Typert invocation
 * descriptor (read by `ctx.typert.local` for strict Remote dispatch), and the
 * `typertRemote` binding the API Gateway validates on every call. The delete
 * operation:
 *
 *   1. stops running work through the registry's archive gate
 *      (`workspaceRegistry.archiveSession(id, { stopActivity: true })`), which
 *      also durably blocks later wake-ups;
 *   2. best-effort closes this session's open persistence handles so its files
 *      can be removed while the Host is running;
 *   3. removes the stored session directory under the session-persistence root
 *      and the persisted projection-cache file;
 *   4. detaches the session from every workspace record and clears its
 *      registry-global pin/archive membership, which the workspace follow feed
 *      publishes so the sidebar row disappears in every open page.
 *
 * The sqlite search index is derived and drops sessions that leave the
 * persistence listing on its next sync, so it needs no explicit cleanup.
 */
import { randomBytes } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import schemastery from "@deepseek-ai/schemastery";
import { z } from "zod";

const PACKAGE_NAME = "dsh-session-delete";
const SERVICE_KEY = "sessionDelete";
const NAMESPACE = "sessionDelete";

/** Runtime schema of the plugin row's `config`; defaults keep the shipped behavior. */
export const Config = schemastery.object({
	sweepIntervalMinutes: schemastery
		.number()
		.min(1)
		.default(720)
		.description("How often the background leftover sweep runs."),
	orphanGraceMinutes: schemastery
		.number()
		.min(0)
		.default(10)
		.description("How long a blank unattached Session must sit before the sweep removes it."),
	subagentGraceMinutes: schemastery
		.number()
		.min(0)
		.default(60)
		.description("How long an orphaned subagent Session must sit before the sweep removes it."),
	cacheGraceMinutes: schemastery
		.number()
		.min(0)
		.default(10)
		.description("How old a projection-cache entry must be before the sweep may remove it."),
	trashRetentionDays: schemastery
		.number()
		.min(1)
		.max(3650)
		.default(7)
		.description("How many days a deleted Session stays recoverable in the recycle bin before it is purged.")
});

/** Convert configured minutes to the millisecond limits the sweep uses. */
function limitsOf(config) {
	const minutes = (value, fallback) => {
		const parsed = typeof value === "number" && Number.isFinite(value) ? value : fallback;
		return Math.max(0, parsed) * 60 * 1000;
	};
	const days =
		typeof config?.trashRetentionDays === "number" && Number.isFinite(config.trashRetentionDays)
			? config.trashRetentionDays
			: 7;
	const retentionDays = Math.min(3650, Math.max(1, days));
	return {
		sweepIntervalMs: Math.max(1, minutes(config?.sweepIntervalMinutes, 720)),
		orphanGraceMs: minutes(config?.orphanGraceMinutes, 10),
		subagentGraceMs: minutes(config?.subagentGraceMinutes, 60),
		cacheGraceMs: minutes(config?.cacheGraceMinutes, 10),
		trashRetentionDays: retentionDays,
		trashRetentionMs: retentionDays * 24 * 60 * 60 * 1000
	};
}
const ENDPOINT = `${NAMESPACE}/delete`;

/** Longest Session id a caller may send; real ids are 36-44 characters. */
const MAX_SESSION_ID = 256;
/** Recycle-bin batch ids look like b_20261215-181500_ab12cd. */
const MAX_BATCH_ID = 80;
const BATCH_ID_PATTERN = /^b_\d{8}-\d{6}_[0-9a-f]{6}$/;
const TRASH_SCHEMA = 1;
const TRASH_DIR_NAME = "trash";
const MAX_TITLE_LENGTH = 300;
const clipTitle = (value) => {
	const text = typeof value === "string" ? value : "";
	return text.length > MAX_TITLE_LENGTH ? `${text.slice(0, MAX_TITLE_LENGTH - 1)}\u2026` : text;
};
/** Serialize recycle-bin mutations so a restore cannot race a delete/purge. */
let trashQueue = Promise.resolve();
function withTrashLock(task) {
	const run = trashQueue.then(task, task);
	trashQueue = run.then(
		() => undefined,
		() => undefined
	);
	return run;
}
/** Kind of id shown in errors, logs, and toasts. */
const previewId = (value) => {
	const text = String(value);
	return text.length > 80 ? `${text.slice(0, 79)}\u2026` : text;
};
const INVALID_REQUEST_MESSAGE =
	"invalid request: sessionId must be a 1-256 character string and stopActivity a boolean";

/** Wire schema of one delete request. */
const requestSchema = () =>
	z.object({
		sessionId: z
			.string()
			.min(1)
			.max(MAX_SESSION_ID)
			.describe("Exact Session id, as listed in the sidebar."),
		stopActivity: z.boolean().optional().describe("Stop running work instead of refusing; omission defaults to true."),
		displayTitle: z
			.string()
			.max(MAX_TITLE_LENGTH)
			.optional()
			.describe("Display title snapshot fallback used when the projection cache has no title.")
	});

/** Wire schema of the delete outcome. */
const resultSchema = () =>
	z.object({
		ok: z.boolean().describe("Whether the Session was found and removed from every registry."),
		sessionId: z.string().describe("The requested Session id."),
		stopped: z.boolean().describe("Whether the archive gate stopped (or durably blocked) running work."),
		filesRemoved: z.boolean().describe("Whether every stored artifact was removed."),
		filesRemaining: z.array(z.string()).describe("Host paths that could not be removed, usually held open by a live handle."),
		memoryResident: z.boolean().describe("Whether an in-memory live copy could not be torn down; it clears on the next Harness restart."),
		subagentsRemoved: z.number().int().describe("How many subagent descendant Sessions were deleted along with the target."),
		trashed: z.boolean().describe("Whether the Session was moved into the recycle bin instead of being permanently erased."),
		batchId: z.string().optional().describe("Recycle-bin batch that now holds this Session family."),
		expiresAt: z.number().optional().describe("Epoch milliseconds after which the batch is purged permanently."),
		message: z.string().optional().describe("Failure reason when ok is false.")
	});

/** One recycle-bin batch as shown by the settings page. */
const batchViewSchema = () =>
	z.object({
		batchId: z.string(),
		title: z.string(),
		workspaceTitle: z.string().optional(),
		deletedAt: z.number(),
		expiresAt: z.number(),
		sessionCount: z.number().int(),
		subagentCount: z.number().int(),
		bytes: z.number().int()
	});

const listRequestSchema = () => z.object({});
const listResultSchema = () => z.object({ batches: z.array(batchViewSchema()) });
const batchRequestSchema = () =>
	z.object({ batchId: z.string().min(1).max(MAX_BATCH_ID).regex(BATCH_ID_PATTERN) });
const restoreResultSchema = () =>
	z.object({
		ok: z.boolean(),
		restored: z.number().int().optional(),
		sessionId: z.string().optional(),
		message: z.string().optional()
	});
const purgeResultSchema = () =>
	z.object({ ok: z.boolean(), purged: z.boolean().optional(), message: z.string().optional() });
const clearResultSchema = () =>
	z.object({ ok: z.boolean(), purged: z.number().int().optional(), message: z.string().optional() });

/** Build a strict Typert codec around a lazy Zod factory. */
function strictCodec(typeSymbol, create, description, jsonSchema) {
	return {
		mode: "strict",
		typeSymbol,
		create,
		description,
		jsonSchema
	};
}

const requestCodec = () =>
	strictCodec(
		`${PACKAGE_NAME}/types#SessionDeleteRequest`,
		requestSchema,
		"which Session to delete and whether to stop its running work.",
		{
			type: "object",
			properties: {
				sessionId: {
					type: "string",
					maxLength: MAX_SESSION_ID,
					description: "Exact Session id, as listed in the sidebar."
				},
				stopActivity: { type: "boolean", description: "Stop running work instead of refusing; omission defaults to true." },
				displayTitle: {
					type: "string",
					maxLength: MAX_TITLE_LENGTH,
					description: "Display title snapshot fallback used when the projection cache has no title."
				}
			},
			required: ["sessionId"],
			additionalProperties: false
		}
	);

const resultCodec = () =>
	strictCodec(
		`${PACKAGE_NAME}/types#SessionDeleteResult`,
		resultSchema,
		"deletion outcome: registry removal, stop status, and any files that could not be removed.",
		{
			type: "object",
			properties: {
				ok: { type: "boolean" },
				sessionId: { type: "string" },
				stopped: { type: "boolean" },
				filesRemoved: { type: "boolean" },
				filesRemaining: { type: "array", items: { type: "string" } },
				memoryResident: { type: "boolean" },
				subagentsRemoved: { type: "integer" },
				trashed: { type: "boolean" },
				batchId: { type: "string" },
				expiresAt: { type: "number" },
				message: { type: "string" }
			},
			required: [
				"ok",
				"sessionId",
				"stopped",
				"filesRemoved",
				"filesRemaining",
				"memoryResident",
				"subagentsRemoved",
				"trashed"
			],
			additionalProperties: false
		}
	);

const emptyObjectJsonSchema = { type: "object", properties: {}, required: [], additionalProperties: false };

const listRequestCodec = () =>
	strictCodec(`${PACKAGE_NAME}/types#TrashListRequest`, listRequestSchema, "list the recycle bin", emptyObjectJsonSchema);
const listResultCodec = () =>
	strictCodec(`${PACKAGE_NAME}/types#TrashListResult`, listResultSchema, "recycle-bin batches", {
		type: "object",
		properties: {
			batches: {
				type: "array",
				items: {
					type: "object",
					properties: {
						batchId: { type: "string" },
						title: { type: "string" },
						workspaceTitle: { type: "string" },
						deletedAt: { type: "number" },
						expiresAt: { type: "number" },
						sessionCount: { type: "integer" },
						subagentCount: { type: "integer" },
						bytes: { type: "integer" }
					},
					required: ["batchId", "title", "deletedAt", "expiresAt", "sessionCount", "subagentCount", "bytes"],
					additionalProperties: false
				}
			}
		},
		required: ["batches"],
		additionalProperties: false
	});
const batchRequestCodec = () =>
	strictCodec(`${PACKAGE_NAME}/types#TrashBatchRequest`, batchRequestSchema, "which recycle-bin batch to act on", {
		type: "object",
		properties: {
			batchId: { type: "string", maxLength: MAX_BATCH_ID, pattern: "^b_[0-9]{8}-[0-9]{6}_[0-9a-f]{6}$" }
		},
		required: ["batchId"],
		additionalProperties: false
	});
const restoreResultCodec = () =>
	strictCodec(`${PACKAGE_NAME}/types#TrashRestoreResult`, restoreResultSchema, "restore outcome", {
		type: "object",
		properties: {
			ok: { type: "boolean" },
			restored: { type: "integer" },
			sessionId: { type: "string" },
			message: { type: "string" }
		},
		required: ["ok"],
		additionalProperties: false
	});
const purgeResultCodec = () =>
	strictCodec(`${PACKAGE_NAME}/types#TrashPurgeResult`, purgeResultSchema, "purge outcome", {
		type: "object",
		properties: { ok: { type: "boolean" }, purged: { type: "boolean" }, message: { type: "string" } },
		required: ["ok"],
		additionalProperties: false
	});
const clearResultCodec = () =>
	strictCodec(`${PACKAGE_NAME}/types#TrashClearResult`, clearResultSchema, "clear outcome", {
		type: "object",
		properties: { ok: { type: "boolean" }, purged: { type: "integer" }, message: { type: "string" } },
		required: ["ok"],
		additionalProperties: false
	});

/** The Host invocation descriptor read by strict Remote dispatch. */
const deleteInvocation = {
	id: `${PACKAGE_NAME}#${ENDPOINT}`,
	service: SERVICE_KEY,
	namespace: NAMESPACE,
	method: "delete",
	description:
		"Move one Session and its subagents into the recycle bin: stop running work, move the stored data, and drop its registry rows.",
	invocation: { kind: "direct" },
	parameters: [
		{
			name: "request",
			description: "which Session to delete and whether to stop its running work.",
			wire: "request",
			source: "json",
			codec: requestCodec(),
			strictCodec: requestCodec()
		}
	],
	cancellation: { parameter: "signal" },
	result: resultCodec()
};

/** Build the Host invocation descriptor of one recycle-bin Remote method. */
function trashInvocation(method, description, requestCodecFactory, resultCodecFactory) {
	return {
		id: `${PACKAGE_NAME}#${NAMESPACE}/${method}`,
		service: SERVICE_KEY,
		namespace: NAMESPACE,
		method,
		description,
		invocation: { kind: "direct" },
		parameters: [
			{
				name: "request",
				description,
				wire: "request",
				source: "json",
				codec: requestCodecFactory(),
				strictCodec: requestCodecFactory()
			}
		],
		cancellation: { parameter: "signal" },
		result: resultCodecFactory()
	};
}

const listInvocation = trashInvocation(
	"list",
	"List the recycle-bin batches with their title, workspace, deletion time, expiry and size.",
	listRequestCodec,
	listResultCodec
);
const restoreInvocation = trashInvocation(
	"restore",
	"Restore one recycle-bin batch: move the stored Session logs back and re-attach them to their original workspace.",
	batchRequestCodec,
	restoreResultCodec
);
const purgeInvocation = trashInvocation(
	"purge",
	"Permanently erase one recycle-bin batch right now.",
	batchRequestCodec,
	purgeResultCodec
);
const clearInvocation = trashInvocation(
	"clear",
	"Permanently erase every batch in the recycle bin right now.",
	listRequestCodec,
	clearResultCodec
);

/** The `./typert`-style manifest registered into `ctx.typert`. */
const TYPERT = {
	package: PACKAGE_NAME,
	face: "host",
	schemas: [],
	model: {
		services: [
			{
				key: SERVICE_KEY,
				exportName: "sessionDelete",
				tags: [],
				description: "Moves a Session into the recycle bin, restores or purges batches, and lists the recycle bin.",
				members: [
					{
						name: "delete",
						signature: "delete(request: SessionDeleteRequest, signal?: AbortSignal): Promise<SessionDeleteResult>",
						kind: "method"
					},
					{
						name: "list",
						signature: "list(request: TrashListRequest, signal?: AbortSignal): Promise<TrashListResult>",
						kind: "method"
					},
					{
						name: "restore",
						signature: "restore(request: TrashBatchRequest, signal?: AbortSignal): Promise<TrashRestoreResult>",
						kind: "method"
					},
					{
						name: "purge",
						signature: "purge(request: TrashBatchRequest, signal?: AbortSignal): Promise<TrashPurgeResult>",
						kind: "method"
					},
					{
						name: "clear",
						signature: "clear(request: TrashClearRequest, signal?: AbortSignal): Promise<TrashClearResult>",
						kind: "method"
					}
				],
				types: [
					{
						name: "SessionDeleteResult",
						declaration:
							"interface SessionDeleteResult { ok: boolean; sessionId: string; stopped: boolean; filesRemoved: boolean; filesRemaining: string[]; memoryResident: boolean; subagentsRemoved: number; trashed: boolean; batchId?: string; expiresAt?: number; message?: string }"
					},
					{
						name: "TrashBatchView",
						declaration:
							"interface TrashBatchView { batchId: string; title: string; workspaceTitle?: string; deletedAt: number; expiresAt: number; sessionCount: number; subagentCount: number; bytes: number }"
					},
					{
						name: "TrashListResult",
						declaration: "interface TrashListResult { batches: TrashBatchView[] }"
					}
				]
			}
		],
		events: [],
		objects: []
	},
	invocations: [deleteInvocation, listInvocation, restoreInvocation, purgeInvocation, clearInvocation]
};

/**
 * Encode an arbitrary string as one safe path segment, exactly as
 * `@deepseek-ai/dsh-session-persistence-jsonl` does before filesystem use
 * (safe `[A-Za-z0-9._-]` units stay literal; every other unit, including `~`,
 * becomes `~XXXX`).
 */
function encodeSegment(raw) {
	if (raw.length === 0) throw new Error("cannot encode an empty path segment");
	if (raw === ".") return "~002E";
	if (raw === "..") return "~002E~002E";
	let out = "";
	for (let i = 0; i < raw.length; i++) {
		const code = raw.charCodeAt(i);
		const ch = String.fromCharCode(code);
		if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
		else out += "~" + code.toString(16).toUpperCase().padStart(4, "0");
	}
	return out;
}

async function isDirectory(path) {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

async function isFile(path) {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

/** `rm -rf` with a few retries: a live Windows handle may release just after the stop. */
async function removeWithRetry(target, attempts = 3, delayMs = 500) {
	let lastError;
	for (let attempt = 0; attempt < attempts; attempt++) {
		try {
			await rm(target, { recursive: true, force: true });
			return true;
		} catch (error) {
			lastError = error;
			if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, delayMs));
		}
	}
	return lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Resolve the DeepSeek Harness home (`$DSH_HOME`, else `~/.dsh`). */
function dshHome() {
	const configured = typeof process.env.DSH_HOME === "string" ? process.env.DSH_HOME.trim() : "";
	return configured !== "" ? configured : join(homedir(), ".dsh");
}

/** Root of the plugin-owned recycle bin (same volume as the default sessions root). */
function trashRoot() {
	return join(dshHome(), "storages", "session-delete", TRASH_DIR_NAME);
}

/**
 * After this plugin is disposed, wait briefly for the plugin manager to finish
 * removing the package. Only when the package directory is gone AND the profile
 * no longer lists `dsh-session-delete` as a dependency do we erase the
 * plugin-owned storage under DSH_HOME. A normal DSH shutdown, hot reload or
 * update leaves the package referenced, so the recycle bin survives restarts.
 */
function scheduleUninstallCleanup(ctx) {
	const packageDir = dirname(fileURLToPath(import.meta.url));
	const profileDir = resolve(packageDir, "..", "..");
	const timer = setTimeout(async () => {
		try {
			if (await pathExists(join(packageDir, "index.js"))) return;
			let referenced = false;
			try {
				const pkg = JSON.parse(await readFile(join(profileDir, "package.json"), "utf8"));
				const deps = pkg?.dependencies;
				if (deps !== null && typeof deps === "object") {
					for (const [name, spec] of Object.entries(deps)) {
						if (name === PACKAGE_NAME || (typeof spec === "string" && spec.includes(PACKAGE_NAME))) referenced = true;
					}
				}
			} catch {
				referenced = false;
			}
			if (referenced) return;
			await rm(join(dshHome(), "storages", "session-delete"), { recursive: true, force: true });
			ctx.logger?.info?.("session-delete: removed recycle-bin storage after uninstall");
		} catch (error) {
			ctx.logger?.warn?.(`session-delete: uninstall cleanup failed: ${String(error)}`);
		}
	}, 2000);
	timer.unref?.();
}

/** Resolve the session-persistence root the same way the Harness stores sessions. */
function sessionsRootOf(persistence) {
	return typeof persistence?.root === "string" && persistence.root !== "" ? persistence.root : join(dshHome(), "sessions");
}

function cacheDirOf() {
	return join(dshHome(), "storages", "session_projcache", "sessions");
}

async function pathExists(path) {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

/** Like pathExists, but does not follow symlinks/junctions. */
async function entryExists(path) {
	try {
		await lstat(path);
		return true;
	} catch {
		return false;
	}
}

/** Write JSON atomically: temp file in the same directory, then rename. */
async function atomicWriteJson(path, value) {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${randomBytes(4).toString("hex")}`;
	await writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
	await rename(tmp, path);
}

async function readJsonFile(path) {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch {
		return undefined;
	}
}

/** Move a path on the same volume with rename; across volumes copy then delete. */
async function movePath(src, dst) {
	await mkdir(dirname(dst), { recursive: true });
	try {
		await rename(src, dst);
	} catch (error) {
		if (error?.code !== "EXDEV") throw error;
		await cp(src, dst, { recursive: true, errorOnExist: true, force: false });
		await rm(src, { recursive: true, force: true });
	}
}

async function dirBytes(path) {
	let total = 0;
	let entries;
	try {
		entries = await readdir(path, { withFileTypes: true });
	} catch {
		return 0;
	}
	for (const entry of entries) {
		const child = join(path, entry.name);
		if (entry.isDirectory()) total += await dirBytes(child);
		else if (entry.isFile()) {
			try {
				total += (await stat(child)).size;
			} catch {
				/* a file that vanished contributes nothing */
			}
		}
	}
	return total;
}

function validBatchId(batchId) {
	return typeof batchId === "string" && batchId.length > 0 && batchId.length <= MAX_BATCH_ID && BATCH_ID_PATTERN.test(batchId);
}

function newBatchId(now = Date.now()) {
	const stamp = new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
	return `b_${stamp}_${randomBytes(3).toString("hex")}`;
}

function batchDirOf(batchId) {
	return join(trashRoot(), batchId);
}

async function readBatch(batchId) {
	if (!validBatchId(batchId)) return undefined;
	const batch = await readJsonFile(join(batchDirOf(batchId), "batch.json"));
	return batch !== null && typeof batch === "object" ? batch : undefined;
}

/** Read a Session's cached title (the projection cache is removed when the Session is trashed). */
async function titleFromCache(sessionId, encoded) {
	try {
		const record = await readJsonFile(join(cacheDirOf(), `${encoded ?? sessionId}.json`));
		const value = record?.record?.rows?.title?.val;
		return typeof value === "string" ? value : "";
	} catch {
		return "";
	}
}

/** True when the Session is known to memory, storage, a workspace slot, or a registry-global set. */
async function sessionExists(ctx, sessionId) {
	const registry = ctx.get("workspaceRegistry");
	const persistence = ctx.get("sessionPersistence");
	const sessionStore = ctx.get("sessions");
	let stored;
	try {
		stored = await persistence?.stat?.(sessionId);
	} catch {
		stored = undefined;
	}
	if (stored !== undefined) return true;
	try {
		if (sessionStore?.get?.(sessionId) !== undefined) return true;
	} catch {
		/* ignore */
	}
	if (registry !== undefined) {
		try {
			if (registry.archivedSessionIds.includes(sessionId) || registry.pinnedSessionIds.includes(sessionId)) return true;
			for (const workspace of registry.list()) {
				if (workspace.sessionIds.includes(sessionId) || workspace.record?.sessionIds?.includes(sessionId)) return true;
			}
		} catch {
			/* ignore */
		}
	}
	return false;
}

/** Header lookup across stored snapshots and live sessions. */
async function headersById(ctx) {
	const headers = new Map();
	try {
		for (const snapshot of (await ctx.get("sessionPersistence")?.list?.()) ?? []) {
			const header = snapshot?.header;
			if (header?.id !== undefined) headers.set(String(header.id), header);
		}
	} catch {
		/* a failing listing only drops optional metadata */
	}
	try {
		for (const session of ctx.get("sessions")?.list?.() ?? []) {
			const header = session?.header ?? session;
			if (header?.id !== undefined && !headers.has(String(header.id))) headers.set(String(header.id), header);
		}
	} catch {
		/* ignore */
	}
	return headers;
}

/** Snapshot the pre-delete state of every Session in one deletion batch. */
async function describeMembers(ctx, family, headers) {
	const registry = ctx.get("workspaceRegistry");
	const members = [];
	for (const sessionId of family) {
		const header = headers.get(sessionId);
		let encoded = sessionId;
		try {
			encoded = encodeSegment(sessionId);
		} catch {
			/* keep raw */
		}
		const title = clipTitle(await titleFromCache(sessionId, encoded));
		let attached = false;
		let workspaceId;
		let workspaceTitle;
		try {
			for (const workspace of registry?.list?.() ?? []) {
				if (workspace.sessionIds.includes(sessionId) || workspace.record?.sessionIds?.includes(sessionId)) {
					attached = true;
					workspaceId = workspace.id;
					workspaceTitle = workspace.title;
					break;
				}
			}
		} catch {
			/* treat an unreadable workspace as not attached */
		}
		members.push({
			sessionId,
			origin: header?.origin,
			parentSession: header?.parentSession,
			cwd: header?.cwd,
			title,
			attached,
			workspaceId,
			workspaceTitle,
			pinned: registry?.pinnedSessionIds?.includes(sessionId) === true,
			archived: registry?.archivedSessionIds?.includes(sessionId) === true,
			dirs: []
		});
	}
	return members;
}

/**
 * The deletion itself. Steps never throw for one session's bookkeeping: every
 * outcome is collected so registry rows are always cleaned up and the caller
 * learns exactly what remained.
 */
async function deleteOne(ctx, sessionId, stopActivity, signal, settings, trash) {
	const result = {
		ok: false,
		sessionId,
		stopped: false,
		filesRemoved: true,
		filesRemaining: [],
		memoryResident: false,
		subagentsRemoved: 0,
		message: undefined
	};
	signal?.throwIfAborted?.();

	// Ids become path segments for the stored log and its cache entry; refuse
	// anything that could escape the session tree instead of joining it.
	if (typeof sessionId !== "string" || sessionId === "" || sessionId === "." || sessionId === ".." || /[\\/]/.test(sessionId)) {
		result.message = `invalid session id ${JSON.stringify(previewId(sessionId))}`;
		return result;
	}

	const registry = ctx.get("workspaceRegistry");
	const persistence = ctx.get("sessionPersistence");
	const sessionStore = ctx.get("sessions");
	const agentStore = ctx.get("agents");

	// 1. Existence: the live store (a fresh fork/create may not be materialized
	// yet), a stored log, a workspace accounting slot (raw record included, even
	// when the membership getter filters the id), or registry-global sets.
	let stored;
	if (persistence !== undefined) {
		try {
			stored = await persistence.stat(sessionId);
		} catch {
			stored = undefined;
		}
	}
	let live;
	try {
		live = sessionStore?.get?.(sessionId);
	} catch {
		live = undefined;
	}
	const owners = [];
	if (registry !== undefined) {
		for (const workspace of registry.list()) {
			try {
				const raw = workspace.record?.sessionIds;
				if (workspace.sessionIds.includes(sessionId) || raw?.includes(sessionId)) owners.push(workspace);
			} catch {
				/* an unreadable workspace record cannot own a row the user sees */
			}
		}
	}
	const inGlobalSet =
		registry !== undefined &&
		(registry.archivedSessionIds.includes(sessionId) || registry.pinnedSessionIds.includes(sessionId));
	if (live === undefined && stored === undefined && owners.length === 0 && !inGlobalSet) {
		result.message = `session ${JSON.stringify(previewId(sessionId))} was not found`;
		return result;
	}

	// 2. Stop running work through the archive gate (also blocks later wake-ups).
	// `stopActivity: false` asks the gate to refuse instead of stopping, so a
	// session with running work is reported rather than torn down.
	if (registry !== undefined) {
		try {
			await registry.archiveSession(sessionId, { stopActivity });
			result.stopped = stopActivity;
		} catch (error) {
			if (stopActivity === false) {
				result.message = `session ${JSON.stringify(previewId(sessionId))} has running work; stop it first`;
				return result;
			}
			// Already-archived resolves without writing; an unknown session was
			// checked above. Anything else should not block removing the data.
			ctx.logger?.warn?.(`session-delete: stopping session ${JSON.stringify(sessionId)} reported: ${String(error)}`);
		}
	}
	signal?.throwIfAborted?.();

	// 3. Tear down a live in-memory copy so the row leaves the session list now
	// (session/disposed) and nothing can re-materialize the log later. This
	// mirrors the agent factory's teardown order; every step is best-effort and
	// feature-detected because these are internal shapes.
	try {
		const agent = agentStore?.get?.(sessionId);
		if (agent !== undefined) {
			try {
				await agent.cancel?.({ kind: "disposed" });
			} catch (error) {
				ctx.logger?.warn?.(`session-delete: cancelling agent ${JSON.stringify(sessionId)} failed: ${String(error)}`);
			}
			try {
				await agent.whenIdle?.();
			} catch (error) {
				ctx.logger?.warn?.(`session-delete: draining agent ${JSON.stringify(sessionId)} failed: ${String(error)}`);
			}
			try {
				await agent.scope?.dispose?.();
			} catch (error) {
				ctx.logger?.warn?.(`session-delete: disposing agent scope ${JSON.stringify(sessionId)} failed: ${String(error)}`);
			}
		}
	} catch (error) {
		ctx.logger?.warn?.(`session-delete: live agent teardown for ${JSON.stringify(sessionId)} failed: ${String(error)}`);
	}

	// 4. Best-effort close of this session's open persistence handles.
	const tracker = persistence !== undefined && typeof persistence === "object" ? persistence.tracker : undefined;
	if (tracker !== undefined && tracker.openHandles instanceof Set) {
		for (const handle of [...tracker.openHandles]) {
			if (handle === undefined || handle === null || handle.id !== sessionId) continue;
			try {
				await handle.close();
			} catch (error) {
				ctx.logger?.warn?.(`session-delete: closing a handle for ${JSON.stringify(sessionId)} failed: ${String(error)}`);
			}
		}
	}

	// 5. Detach the live store entries (emits session/disposed and
	// agent/disposed, which removes the row from the session list). The
	// factory's own later teardown re-runs these idempotent steps harmlessly.
	// Only a detached live Session makes the cache service write its disposal
	// checkpoint, so this flag decides whether step 9 has to watch the file.
	let detachedLive = false;
	try {
		const entry = agentStore?.store instanceof Map ? agentStore.store.get(sessionId) : undefined;
		if (entry !== undefined) agentStore.detachEntered(entry);
	} catch (error) {
		ctx.logger?.warn?.(`session-delete: detaching agent entry ${JSON.stringify(sessionId)} failed: ${String(error)}`);
	}
	try {
		const session = sessionStore?.get?.(sessionId);
		if (session !== undefined) {
			let entry;
			try {
				entry = sessionStore.liveEntryFor?.(session);
			} catch {
				entry = undefined;
			}
			entry ??= sessionStore.store instanceof Map ? sessionStore.store.get(sessionId) : undefined;
			if (entry !== undefined && typeof entry.detach === "function") {
				entry.detach();
				detachedLive = true;
			}
		}
	} catch (error) {
		ctx.logger?.warn?.(`session-delete: detaching session entry ${JSON.stringify(sessionId)} failed: ${String(error)}`);
	}

	// 6. Stored artifacts: <root>/<project-key>/<encoded id>/ plus the projection cache.
	const root =
		typeof persistence?.root === "string" && persistence.root !== ""
			? persistence.root
			: join(dshHome(), "sessions");
	let encoded = sessionId;
	try {
		encoded = encodeSegment(sessionId);
	} catch {
		encoded = "";
	}
	if (encoded === "") {
		// An empty segment would make every <root>/<slug> resolve to the slug
		// itself; refuse rather than remove a whole project directory.
		result.message = `invalid session id ${JSON.stringify(previewId(sessionId))}`;
		return result;
	}
	const remaining = [];
	const moved = [];
	try {
		for (const entry of await readdir(root, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const dir = join(root, entry.name, encoded);
			if (!(await isDirectory(dir))) continue;
			if (trash !== undefined) {
				// Recycle-bin mode: the session directory is moved intact into the
				// batch; its slug directory name is preserved so a restore can put
				// it back exactly where the Harness expects it.
				const destination = join(trash.dir, "sessions", entry.name, encoded);
				try {
					await movePath(dir, destination);
					moved.push({ slug: entry.name, encoded });
				} catch (error) {
					remaining.push(dir);
					ctx.logger?.warn?.(`session-delete: moving ${dir} into the recycle bin failed: ${String(error)}`);
				}
				continue;
			}
			const outcome = await removeWithRetry(dir);
			if (outcome !== true) {
				remaining.push(dir);
				ctx.logger?.warn?.(`session-delete: removing ${dir} failed: ${String(outcome)}`);
			}
		}
	} catch {
		/* an absent root means nothing is stored */
	}
	if (trash !== undefined) {
		trash.moved = moved;
		if (remaining.length > 0) {
			result.filesRemaining = remaining;
			result.filesRemoved = false;
			result.message = `some files of session ${JSON.stringify(previewId(sessionId))} could not be moved into the recycle bin`;
			return result;
		}
	}
	const cacheDir = join(dshHome(), "storages", "session_projcache", "sessions");
	for (const name of new Set([`${encoded}.json`, `${sessionId}.json`])) {
		const cachePath = join(cacheDir, name);
		try {
			await rm(cachePath, { force: true });
		} catch (error) {
			remaining.push(cachePath);
			ctx.logger?.warn?.(`session-delete: removing ${cachePath} failed: ${String(error)}`);
		}
	}
	result.filesRemaining = remaining;
	result.filesRemoved = remaining.length === 0;

	// 7. Registry rows: the workspace follow feed publishes each write, so the
	// sidebar row disappears everywhere even when some files remain. In
	// recycle-bin mode this is deferred until the whole batch is committed.
	if (trash === undefined && registry !== undefined) {
		for (const workspace of owners) {
			try {
				await workspace.detachSession(sessionId);
			} catch (error) {
				ctx.logger?.warn?.(`session-delete: detaching ${JSON.stringify(sessionId)} from workspace failed: ${String(error)}`);
			}
		}
		try {
			await registry.unpinSession(sessionId);
		} catch (error) {
			ctx.logger?.warn?.(`session-delete: unpinning ${JSON.stringify(sessionId)} failed: ${String(error)}`);
		}
	}

	// 8. A surviving in-memory copy (internal teardown unavailable) is kept
	// archived so the default list hides it, and is reported; it clears on the
	// next Harness restart because nothing durable remains.
	let stillLive;
	try {
		stillLive = sessionStore?.get?.(sessionId) !== undefined || agentStore?.get?.(sessionId) !== undefined;
	} catch {
		stillLive = false;
	}
	result.memoryResident = stillLive === true;
	if (trash !== undefined) {
		trash.stillLive = stillLive === true;
		trash.owners = owners;
	} else if (registry !== undefined) {
		if (stillLive) {
			try {
				await registry.archiveSession(sessionId, { stopActivity: true });
			} catch (error) {
				ctx.logger?.warn?.(`session-delete: hiding live leftover ${JSON.stringify(sessionId)} failed: ${String(error)}`);
			}
		} else {
			try {
				await registry.unarchiveSession(sessionId);
			} catch (error) {
				ctx.logger?.warn?.(`session-delete: unarchiving ${JSON.stringify(sessionId)} failed: ${String(error)}`);
			}
		}
	}

	// 9. Projection-cache tail: the cache service writes a mandatory,
	// fire-and-forget checkpoint when a live Session is disposed
	// (`session/disposed` → async `flushSoft`), and that write can land after
	// step 6 removed the file. Watch only when step 5 actually detached a live
	// Session — a cold Session never triggers the checkpoint — and stop as soon
	// as the file has stayed gone for a few polls instead of sleeping a fixed
	// interval. The orphan sweep below backstops a straggling late write.
	const cacheNames = new Set([`${encoded}.json`, `${sessionId}.json`]);
	const removeCacheFiles = async () => {
		let alive = false;
		for (const name of cacheNames) {
			const cachePath = join(cacheDir, name);
			try {
				await rm(cachePath, { force: true });
			} catch (error) {
				ctx.logger?.warn?.(`session-delete: re-removing ${cachePath} failed: ${String(error)}`);
			}
			if (await isFile(cachePath)) alive = true;
		}
		return alive;
	};
	if (detachedLive) {
		const deadline = Date.now() + 900;
		let quiet = 0;
		while (Date.now() < deadline && quiet < 3) {
			await new Promise((resolve) => setTimeout(resolve, 60));
			quiet = (await removeCacheFiles()) ? 0 : quiet + 1;
		}
	}
	for (const name of cacheNames) {
		const cachePath = join(cacheDir, name);
		if ((await isFile(cachePath)) && !remaining.includes(cachePath)) {
			remaining.push(cachePath);
			ctx.logger?.warn?.(`session-delete: ${cachePath} was rewritten by the cache writer and could not be removed`);
		}
	}
	result.filesRemaining = remaining;
	result.filesRemoved = remaining.length === 0;

	// 10. Sweep orphaned projection-cache entries. The Harness never evicts
	// this cache, so sessions deleted earlier — or removed by hand — keep
	// their entries forever. An entry is orphaned when its session id is
	// neither stored nor live in memory.
	//
	// A partial listing would make every other entry look orphaned, so the
	// sweep only runs when the listing succeeded, is non-empty, covers every
	// session directory on disk, and the entry is more than ten minutes old.
	try {
		const known = new Set();
		const remember = (id) => {
			const name = String(id);
			known.add(name);
			try {
				known.add(encodeSegment(name));
			} catch {
				/* the raw form is already recorded */
			}
		};
		let listedStored = 0;
		let storedComplete = true;
		try {
			for (const snapshot of (await persistence?.list?.()) ?? []) {
				const id = snapshot?.header?.id;
				if (id === undefined) continue;
				remember(id);
				listedStored += 1;
			}
		} catch (error) {
			storedComplete = false;
			ctx.logger?.warn?.(`session-delete: listing stored sessions for the cache sweep failed: ${String(error)}`);
		}
		try {
			for (const session of sessionStore?.list?.() ?? []) remember(session.id);
		} catch (error) {
			ctx.logger?.warn?.(`session-delete: listing live sessions for the cache sweep failed: ${String(error)}`);
		}

		let storedDirs = 0;
		try {
			for (const slug of await readdir(root, { withFileTypes: true })) {
				if (!slug.isDirectory()) continue;
				for (const child of await readdir(join(root, slug.name), { withFileTypes: true })) {
					if (child.isDirectory()) storedDirs += 1;
				}
			}
		} catch (error) {
			storedDirs = -1;
			ctx.logger?.warn?.(`session-delete: counting stored session directories failed: ${String(error)}`);
		}

		if (!storedComplete) {
			ctx.logger?.warn?.("session-delete: cache sweep skipped because the stored session listing failed");
		} else if (known.size === 0) {
			ctx.logger?.warn?.("session-delete: cache sweep skipped because no stored session was listed");
		} else if (storedDirs < 0 || listedStored < storedDirs) {
			ctx.logger?.warn?.(
				`session-delete: cache sweep skipped because the listing (${listedStored}) does not cover every session directory (${storedDirs})`
			);
		} else {
			const CACHE_GRACE_MS = settings?.cacheGraceMs ?? 10 * 60 * 1000;
			for (const entry of await readdir(cacheDir, { withFileTypes: true })) {
				if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
				if (known.has(entry.name.slice(0, -".json".length))) continue;
				const cachePath = join(cacheDir, entry.name);
				try {
					if (Date.now() - (await stat(cachePath)).mtimeMs < CACHE_GRACE_MS) continue;
					await rm(cachePath, { force: true });
					ctx.logger?.info?.(`session-delete: swept orphan projection cache ${entry.name}`);
				} catch (error) {
					ctx.logger?.warn?.(`session-delete: sweeping orphan cache ${entry.name} failed: ${String(error)}`);
				}
			}
		}
	} catch (error) {
		ctx.logger?.warn?.(`session-delete: orphan cache sweep failed: ${String(error)}`);
	}

	result.ok = true;
	return result;
}

/**
 * Collect the target Session plus its subagent descendants — transitively,
 * through any delegation depth. Subagent children are the parent's work
 * products and leave with it; fork children are independent conversations and
 * are never included.
 */
async function collectSubagentFamily(ctx, rootId) {
	const childrenOf = new Map();
	const consider = (header) => {
		if (header === undefined || header.origin !== "subagent" || header.parentSession === undefined) return;
		const siblings = childrenOf.get(header.parentSession) ?? [];
		if (!siblings.includes(header.id)) siblings.push(header.id);
		childrenOf.set(header.parentSession, siblings);
	};
	try {
		// `list()` is async: awaiting it is the whole point — iterating the
		// pending Promise used to throw and leave the family empty, so the
		// cascade silently did nothing.
		for (const snapshot of (await ctx.get("sessionPersistence")?.list?.()) ?? []) consider(snapshot?.header);
	} catch {
		/* a failing listing only narrows the family */
	}
	try {
		for (const session of ctx.get("sessions")?.list?.() ?? []) consider(session?.header);
	} catch {
		/* same */
	}
	const family = [rootId];
	for (let index = 0; index < family.length; index++) {
		for (const child of childrenOf.get(family[index]) ?? []) if (!family.includes(child)) family.push(child);
	}
	return family;
}

/** Result shell shared by the early-return delete paths (wire requires `trashed`). */
function baseDeleteResult(sessionId) {
	return {
		ok: false,
		sessionId,
		stopped: false,
		filesRemoved: true,
		filesRemaining: [],
		memoryResident: false,
		subagentsRemoved: 0,
		trashed: false
	};
}

function displayTitleOf(member) {
	return member !== undefined && typeof member.title === "string" && member.title !== ""
		? member.title
		: member?.sessionId ?? "session";
}

/**
 * Undo a staging batch: move every session directory still inside the batch
 * back to its original slug path, then drop the batch once it is empty. The
 * trash layout mirrors `sessions/<slug>/<encodedId>`, so no manifest is needed.
 */
async function rollbackStagingBatch(ctx, batchId) {
	const dir = batchDirOf(batchId);
	const root = sessionsRootOf(ctx.get("sessionPersistence"));
	let slugs = [];
	try {
		slugs = await readdir(join(dir, "sessions"), { withFileTypes: true });
	} catch {
		slugs = [];
	}
	let leftover = 0;
	for (const slug of slugs) {
		if (!slug.isDirectory()) continue;
		let children = [];
		try {
			children = await readdir(join(dir, "sessions", slug.name), { withFileTypes: true });
		} catch {
			continue;
		}
		for (const child of children) {
			if (!child.isDirectory()) continue;
			const src = join(dir, "sessions", slug.name, child.name);
			const dst = join(root, slug.name, child.name);
			try {
				if (!(await entryExists(dst))) await movePath(src, dst);
				else leftover += 1;
			} catch (error) {
				leftover += 1;
				ctx.logger?.warn?.(`session-delete: rolling back ${src} failed: ${String(error)}`);
			}
		}
	}
	if (leftover === 0) await rm(dir, { recursive: true, force: true });
	return leftover;
}

/** Move one Session and its subagent family into the recycle bin. */
async function deleteSession(ctx, request, signal, settings) {
	// The wire schema enforces this shape, but the service is also reachable
	// in-process, where a non-boolean stopActivity ("false", 0) would otherwise
	// read as "stop and delete" (fail-open). Reject it here instead, and never
	// echo an unbounded id back to the caller.
	const validRequest =
		request !== null &&
		typeof request === "object" &&
		typeof request.sessionId === "string" &&
		request.sessionId.length > 0 &&
		request.sessionId.length <= MAX_SESSION_ID &&
		(request.stopActivity === undefined || typeof request.stopActivity === "boolean") &&
		(request.displayTitle === undefined ||
			(typeof request.displayTitle === "string" && request.displayTitle.length <= MAX_TITLE_LENGTH));
	if (!validRequest) {
		return {
			...baseDeleteResult(typeof request?.sessionId === "string" ? previewId(request.sessionId) : ""),
			message: INVALID_REQUEST_MESSAGE
		};
	}
	const sessionId = request.sessionId;
	const stopActivity = request.stopActivity !== false;
	const registry = ctx.get("workspaceRegistry");
	if (sessionId === "." || sessionId === ".." || /[\\/]/.test(sessionId)) {
		return { ...baseDeleteResult(sessionId), message: `invalid session id ${JSON.stringify(previewId(sessionId))}` };
	}
	// Subagent children are the Session's work products and are moved with it;
	// fork children are independent conversations and stay. Snapshot the family
	// BEFORE any archive call: archiving drops a pin, and the snapshot must
	// record the state the user had before the deletion request.
	const family = await collectSubagentFamily(ctx, sessionId);
	const headers = await headersById(ctx);
	const members = await describeMembers(ctx, family, headers);
	// `stopActivity: false` refuses instead of stopping, and the refusal must
	// happen before anything is touched: a subagent child is not running, so
	// moving it first would leave the family half removed. A live copy is
	// treated as running because idleness cannot be proven from here.
	if (!stopActivity) {
		let live = false;
		try {
			live =
				ctx.get("agents")?.get?.(sessionId) !== undefined || ctx.get("sessions")?.get?.(sessionId) !== undefined;
		} catch {
			live = false;
		}
		if (live) {
			return {
				...baseDeleteResult(sessionId),
				message: `session ${JSON.stringify(previewId(sessionId))} is live; stop it first`
			};
		}
	}
	if (!(await sessionExists(ctx, sessionId))) {
		return {
			...baseDeleteResult(sessionId),
			message: `session ${JSON.stringify(previewId(sessionId))} was not found`
		};
	}
	if (!stopActivity && registry !== undefined) {
		try {
			await registry.archiveSession(sessionId, { stopActivity: false });
		} catch (error) {
			return {
				...baseDeleteResult(sessionId),
				message: `session ${JSON.stringify(previewId(sessionId))} has running work; stop it first`
			};
		}
	}
	// Stop the target's running work before touching anything, so its subagents
	// are not moved away from under a live parent.
	if (registry !== undefined) {
		try {
			await registry.archiveSession(sessionId, { stopActivity });
		} catch (error) {
			if (stopActivity === false) {
				return {
					...baseDeleteResult(sessionId),
					message: `session ${JSON.stringify(previewId(sessionId))} has running work; stop it first`
				};
			}
			ctx.logger?.warn?.(
				`session-delete: stopping session ${JSON.stringify(previewId(sessionId))} reported: ${String(error)}`
			);
		}
	}
	const now = Date.now();
	const retentionDays = settings?.trashRetentionDays ?? 7;
	const retentionMs = settings?.trashRetentionMs ?? retentionDays * 24 * 60 * 60 * 1000;
	const batchId = newBatchId(now);
	const dir = batchDirOf(batchId);
	const rootMember = members[0];
	const batch = {
		schema: TRASH_SCHEMA,
		batchId,
		state: "staging",
		deletedAt: now,
		expiresAt: now + retentionMs,
		retentionDays,
		title:
			typeof rootMember?.title === "string" && rootMember.title !== ""
				? rootMember.title
				: typeof request.displayTitle === "string" && request.displayTitle.trim() !== ""
					? clipTitle(request.displayTitle)
					: displayTitleOf(rootMember),
		workspaceId: rootMember.workspaceId,
		workspaceTitle: rootMember.workspaceTitle,
		members
	};
	try {
		await mkdir(join(dir, "sessions"), { recursive: true });
		await atomicWriteJson(join(dir, "batch.json"), batch);
	} catch (error) {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
		return { ...baseDeleteResult(sessionId), message: `cannot create recycle-bin batch: ${String(error)}` };
	}
	const ownersById = new Map();
	const stillLiveById = new Map();
	let subagentsRemoved = 0;
	let rootResult;
	let failed;
	for (let index = family.length - 1; index >= 0; index--) {
		const id = family[index];
		const trash = { dir, moved: [], stillLive: false, owners: [] };
		let result;
		try {
			result = await deleteOne(ctx, id, stopActivity, signal, settings, trash);
		} catch (error) {
			result = { ok: false, filesRemoved: false, message: String(error) };
		}
		const member = batch.members.find((entry) => entry.sessionId === id);
		if (member !== undefined) member.dirs = trash.moved.map((entry) => ({ slug: entry.slug, encoded: entry.encoded }));
		if (!result.ok) {
			if (typeof result.message === "string" && result.message.includes("was not found")) {
				const at = batch.members.indexOf(member);
				if (at >= 0) batch.members.splice(at, 1);
				continue;
			}
			failed = { id, result };
			break;
		}
		ownersById.set(id, trash.owners ?? []);
		stillLiveById.set(id, trash.stillLive === true);
		if (id === sessionId) rootResult = result;
		else subagentsRemoved += 1;
	}
	if (failed !== undefined || rootResult === undefined) {
		await rollbackStagingBatch(ctx, batchId);
		return {
			...baseDeleteResult(sessionId),
			filesRemoved: failed?.result?.filesRemoved === true,
			message:
				failed?.result?.message ??
				"delete failed: the target session disappeared while it was being moved into the recycle bin"
		};
	}
	batch.state = "complete";
	try {
		await atomicWriteJson(join(dir, "batch.json"), batch);
	} catch (error) {
		await rollbackStagingBatch(ctx, batchId);
		return { ...baseDeleteResult(sessionId), message: `cannot commit recycle-bin batch: ${String(error)}` };
	}
	// Registry rows disappear only after the batch is durably committed.
	if (registry !== undefined) {
		for (const member of batch.members) {
			const id = member.sessionId;
			for (const workspace of ownersById.get(id) ?? []) {
				try {
					await workspace.detachSession(id);
				} catch (error) {
					ctx.logger?.warn?.(
						`session-delete: detaching ${JSON.stringify(previewId(id))} from workspace failed: ${String(error)}`
					);
				}
			}
			try {
				await registry.unpinSession(id);
			} catch (error) {
				ctx.logger?.warn?.(`session-delete: unpinning ${JSON.stringify(previewId(id))} failed: ${String(error)}`);
			}
			try {
				if (stillLiveById.get(id)) await registry.archiveSession(id, { stopActivity: true });
				else await registry.unarchiveSession(id);
			} catch (error) {
				ctx.logger?.warn?.(
					`session-delete: finalizing registry rows of ${JSON.stringify(previewId(id))} failed: ${String(error)}`
				);
			}
		}
	}
	return {
		...rootResult,
		ok: true,
		trashed: true,
		batchId,
		expiresAt: batch.expiresAt,
		subagentsRemoved,
		filesRemaining: rootResult.filesRemaining ?? [],
		filesRemoved: rootResult.filesRemoved === true
	};
}

/** List every complete recycle-bin batch, newest first. */
async function listTrash(ctx, signal) {
	const root = trashRoot();
	let names = [];
	try {
		names = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
	} catch {
		return { batches: [] };
	}
	const batches = [];
	for (const batchId of names) {
		signal?.throwIfAborted?.();
		if (!validBatchId(batchId)) continue;
		const batch = await readBatch(batchId);
		if (batch === undefined || batch.state !== "complete" || !Array.isArray(batch.members)) continue;
		const subagentCount = batch.members.filter(
			(member) => member?.origin === "subagent" || member?.parentSession !== undefined
		).length;
		batches.push({
			batchId,
			title: clipTitle(batch.title) !== "" ? clipTitle(batch.title) : batchId,
			workspaceTitle: typeof batch.workspaceTitle === "string" ? batch.workspaceTitle : undefined,
			deletedAt: Number.isFinite(batch.deletedAt) ? batch.deletedAt : 0,
			expiresAt: Number.isFinite(batch.expiresAt) ? batch.expiresAt : 0,
			sessionCount: batch.members.length,
			subagentCount,
			bytes: await dirBytes(join(root, batchId, "sessions"))
		});
	}
	batches.sort((a, b) => b.deletedAt - a.deletedAt);
	return { batches };
}

function validMetaDir(member, dir) {
	if (dir === null || typeof dir !== "object") return false;
	let expected;
	try {
		expected = encodeSegment(member.sessionId);
	} catch {
		return false;
	}
	return (
		typeof dir.slug === "string" &&
		typeof dir.encoded === "string" &&
		/^[A-Za-z0-9._~-]+$/.test(dir.slug) &&
		dir.slug !== "." &&
		dir.slug !== ".." &&
		dir.encoded === expected
	);
}

function validMemberId(id) {
	return typeof id === "string" && id.length > 0 && id.length <= MAX_SESSION_ID && id !== "." && id !== ".." && !/[\\/]/.test(id);
}

/** Restore one recycle-bin batch back into the session store and its workspace. */
async function restoreTrash(ctx, request, signal) {
	const batchId = request?.batchId;
	if (!validBatchId(batchId)) return { ok: false, message: "invalid recycle-bin batch id" };
	const batch = await readBatch(batchId);
	if (batch === undefined || !Array.isArray(batch.members)) return { ok: false, message: "recycle-bin batch not found" };
	if (batch.state !== "complete") return { ok: false, message: "recycle-bin batch is incomplete" };
	const registry = ctx.get("workspaceRegistry");
	const persistence = ctx.get("sessionPersistence");
	const root = sessionsRootOf(persistence);
	const dir = batchDirOf(batchId);
	// Validate metadata and make sure nothing is overwritten.
	for (const member of batch.members) {
		if (member === null || typeof member !== "object" || !validMemberId(member.sessionId)) {
			return { ok: false, message: "recycle-bin batch metadata is invalid" };
		}
		for (const entry of member.dirs ?? []) {
			if (!validMetaDir(member, entry)) return { ok: false, message: "recycle-bin batch metadata is invalid" };
			const destination = join(root, entry.slug, entry.encoded);
			if (await entryExists(destination)) {
				return {
					ok: false,
					message: `session ${JSON.stringify(previewId(member.sessionId))} already exists; refusing to overwrite it`
				};
			}
		}
		if (persistence !== undefined) {
			let stored;
			try {
				stored = await persistence.stat(member.sessionId);
			} catch {
				stored = undefined;
			}
			if (stored !== undefined) {
				return {
					ok: false,
					message: `session ${JSON.stringify(previewId(member.sessionId))} still exists; refusing to overwrite it`
				};
			}
		}
	}
	signal?.throwIfAborted?.();
	// Move every directory back first. A failure rolls back what already moved.
	const moved = [];
	try {
		for (const member of batch.members) {
			signal?.throwIfAborted?.();
			for (const entry of member.dirs ?? []) {
				const src = join(dir, "sessions", entry.slug, entry.encoded);
				if (!(await entryExists(src))) continue;
				const destination = join(root, entry.slug, entry.encoded);
				await movePath(src, destination);
				moved.push({ src, destination });
			}
		}
	} catch (error) {
		for (const pair of moved.reverse()) {
			try {
				if (await entryExists(pair.destination)) await movePath(pair.destination, pair.src);
			} catch (rollbackError) {
				ctx.logger?.warn?.(`session-delete: rolling back restore failed: ${String(rollbackError)}`);
			}
		}
		return { ok: false, message: `restore failed: ${String(error)}` };
	}
	// Re-attach to the recorded workspace. When that workspace registration was
	// deleted, recreate it from the session's recorded directory (header.cwd):
	// the workspace registry filters out sessions whose recorded cwd does not
	// belong to the workspace, so attaching to an unrelated workspace would
	// leave the restored session invisible. Never guess another workspace.
	const created = [];
	let fallback = false;
	let attachProblem;
	if (registry !== undefined) {
		for (const member of batch.members) {
			const id = member.sessionId;
			if (member.attached === true) {
				let workspace = member.workspaceId !== undefined ? registry.get?.(member.workspaceId) : undefined;
				if (
					workspace === undefined &&
					typeof member.cwd === "string" &&
					member.cwd !== "" &&
					typeof registry.create === "function"
				) {
					try {
						workspace = await registry.create(
							member.cwd,
							typeof member.workspaceTitle === "string" ? member.workspaceTitle : undefined
						);
						fallback = true;
					} catch (error) {
						ctx.logger?.warn?.(
							`session-delete: recreating the original workspace ${JSON.stringify(member.cwd)} failed: ${String(error)}`
						);
					}
				}
				if (workspace === undefined) {
					attachProblem = new Error(
						"the original workspace no longer exists and could not be recreated; the session files were restored but are not attached to a workspace"
					);
				} else {
					try {
						await workspace.attachSession(id);
						created.push(id);
					} catch (error) {
						attachProblem = error instanceof Error ? error : new Error(String(error));
						ctx.logger?.warn?.(
							`session-delete: re-attaching ${JSON.stringify(previewId(id))} to its workspace failed: ${String(error)}`
						);
					}
				}
			}
			try {
				// A restored session should be visible. The client archives the
				// current session just before deleting it, so the archived flag
				// captured in the batch is not the user's intent; always clear it,
				// then re-apply a recorded pin.
				await registry.unarchiveSession(id);
				if (member.pinned === true && created.includes(id)) await registry.pinSession(id);
			} catch (error) {
				ctx.logger?.warn?.(
					`session-delete: restoring registry flags of ${JSON.stringify(previewId(id))} failed: ${String(error)}`
				);
			}
		}
	}
	let message;
	if (attachProblem !== undefined) message = `stored files restored, but re-attaching failed: ${attachProblem.message}`;
	else if (fallback) message = "the original workspace no longer exists; recreated it from the session's recorded directory";
	await rm(dir, { recursive: true, force: true });
	const primary = batch.members.find((member) => member.attached === true) ?? batch.members[0];
	return {
		ok: attachProblem === undefined,
		restored: batch.members.length,
		sessionId: typeof primary?.sessionId === "string" ? primary.sessionId : undefined,
		message
	};
}

/** Permanently erase one recycle-bin batch. */
async function purgeTrash(ctx, request) {
	const batchId = request?.batchId;
	if (!validBatchId(batchId)) return { ok: false, message: "invalid recycle-bin batch id" };
	const batch = await readBatch(batchId);
	if (batch === undefined) return { ok: false, message: "recycle-bin batch not found" };
	if (batch.state !== "complete") return { ok: false, message: "recycle-bin batch is incomplete" };
	try {
		await rm(batchDirOf(batchId), { recursive: true, force: true });
	} catch (error) {
		return { ok: false, message: `purging failed: ${String(error)}` };
	}
	return { ok: true, purged: true };
}

/** Permanently erase every complete batch in the recycle bin. */
async function clearTrash(ctx) {
	const root = trashRoot();
	let names = [];
	try {
		names = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
	} catch {
		return { ok: true, purged: 0 };
	}
	let purged = 0;
	for (const batchId of names) {
		if (!validBatchId(batchId)) continue;
		const batch = await readBatch(batchId);
		if (batch === undefined || batch.state !== "complete") continue;
		try {
			await rm(batchDirOf(batchId), { recursive: true, force: true });
			purged += 1;
		} catch (error) {
			ctx.logger?.warn?.(`session-delete: clearing recycle-bin batch ${batchId} failed: ${String(error)}`);
		}
	}
	return { ok: true, purged };
}

/**
 * Startup/hourly recycle-bin maintenance:
 *  - roll back batches that were interrupted while being moved in (staging);
 *  - finish registry cleanup for committed batches (idempotent);
 *  - permanently erase committed batches whose expiry has passed.
 */
async function maintainTrash(ctx, settings) {
	const root = trashRoot();
	let names = [];
	try {
		names = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
	} catch {
		return 0;
	}
	const now = Date.now();
	let purged = 0;
	for (const batchId of names) {
		if (!validBatchId(batchId)) continue;
		const dir = batchDirOf(batchId);
		const batch = await readJsonFile(join(dir, "batch.json"));
		if (batch === null || typeof batch !== "object" || !Array.isArray(batch.members)) continue;
		if (batch.state === "staging") {
			await rollbackStagingBatch(ctx, batchId);
			continue;
		}
		if (batch.state !== "complete") continue;
		const registry = ctx.get("workspaceRegistry");
		if (registry !== undefined) {
			for (const member of batch.members) {
				const id = member?.sessionId;
				if (!validMemberId(id)) continue;
				try {
					for (const workspace of registry.list?.() ?? []) {
						if (workspace.sessionIds.includes(id) || workspace.record?.sessionIds?.includes(id)) {
							await workspace.detachSession(id);
						}
					}
					await registry.unpinSession(id);
					await registry.unarchiveSession(id);
				} catch (error) {
					ctx.logger?.warn?.(`session-delete: recycle-bin cleanup for ${JSON.stringify(previewId(id))} failed: ${String(error)}`);
				}
			}
		}
		const expiresAt = Number(batch.expiresAt);
		if (Number.isFinite(expiresAt) && expiresAt > 0 && now >= expiresAt) {
			try {
				await rm(dir, { recursive: true, force: true });
				purged += 1;
				ctx.logger?.info?.(`session-delete: purged expired recycle-bin batch ${batchId}`);
			} catch (error) {
				ctx.logger?.warn?.(`session-delete: purging expired batch ${batchId} failed: ${String(error)}`);
			}
		}
	}
	return purged;
}

/**
 * Read-only scan of every stored Session that belongs to no workspace, with the
 * metadata the leftover sweep needs (origin, parent liveness, size, mtime).
 */
async function scanUnattached(ctx, signal) {
	const registry = ctx.get("workspaceRegistry");
	const persistence = ctx.get("sessionPersistence");
	const sessionStore = ctx.get("sessions");
	signal?.throwIfAborted?.();

	const members = new Set();
	try {
		for (const workspace of registry?.list?.() ?? []) {
			for (const id of workspace.record?.sessionIds ?? []) members.add(String(id));
			try {
				for (const id of workspace.sessionIds ?? []) members.add(String(id));
			} catch {
				/* the raw record above already covers it */
			}
		}
	} catch {
		/* an unreadable registry leaves nothing excluded */
	}
	const archived = new Set((registry?.archivedSessionIds ?? []).map(String));
	const pinned = new Set((registry?.pinnedSessionIds ?? []).map(String));

	let stored = [];
	try {
		stored = [...((await persistence?.list?.()) ?? [])];
	} catch {
		stored = [];
	}
	const known = new Set();
	let listedStored = 0;
	for (const snapshot of stored) {
		const id = snapshot?.header?.id;
		if (id !== undefined) {
			known.add(String(id));
			listedStored += 1;
		}
	}
	try {
		for (const session of sessionStore?.list?.() ?? []) known.add(String(session.id));
	} catch {
		/* live ids only widen the parent lookup */
	}

	const root =
		typeof persistence?.root === "string" && persistence.root !== ""
			? persistence.root
			: join(dshHome(), "sessions");
	const cacheDir = join(dshHome(), "storages", "session_projcache", "sessions");
	let slugs = [];
	try {
		slugs = (await readdir(root, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name);
	} catch {
		slugs = [];
	}

	const entries = [];
	for (const snapshot of stored) {
		const header = snapshot?.header;
		if (header === undefined) continue;
		const sessionId = String(header.id);
		if (members.has(sessionId) || archived.has(sessionId) || pinned.has(sessionId)) continue;
		signal?.throwIfAborted?.();

		let title = "";
		let turns = 0;
		let encoded = sessionId;
		try {
			encoded = encodeSegment(sessionId);
		} catch {
			/* keep the raw id for the stat probe */
		}
		try {
			const record = JSON.parse(await readFile(join(cacheDir, `${encoded}.json`), "utf8"));
			const rows = record?.record?.rows ?? {};
			if (typeof rows?.title?.val === "string") title = rows.title.val;
			const lastTurn = rows?.turnBoundary?.val?.lastTurn;
			if (typeof lastTurn === "number") turns = lastTurn;
		} catch {
			/* a missing cache just means the row has no cached hints */
		}

		let lastModifiedAt = 0;
		let bytes = 0;
		for (const slug of slugs) {
			const dir = join(root, slug, encoded);
			try {
				const info = await stat(dir);
				if (!info.isDirectory()) continue;
				lastModifiedAt = info.mtimeMs;
				for (const entry of await readdir(dir, { withFileTypes: true })) {
					if (!entry.isFile()) continue;
					try {
						bytes += (await stat(join(dir, entry.name))).size;
					} catch {
						/* a file that vanished contributes nothing */
					}
				}
				break;
			} catch {
				/* this slug does not hold the session */
			}
		}

		const origin = header.origin === "subagent" ? "subagent" : "root";
		const parentLive =
			header.parentSession !== undefined && known.has(String(header.parentSession));

		entries.push({
			sessionId,
			title,
			turns,
			createdAt: Number(header.createdAt ?? 0),
			lastModifiedAt: Math.round(lastModifiedAt),
			bytes,
			origin,
			parentLive
		});
	}
	// A partial listing makes children of a stored parent look orphaned, so the
	// sweep needs to know whether the listing covered every directory on disk.
	let storedDirs = 0;
	try {
		for (const slug of await readdir(root, { withFileTypes: true })) {
			if (!slug.isDirectory()) continue;
			for (const child of await readdir(join(root, slug.name), { withFileTypes: true })) {
				if (child.isDirectory()) storedDirs += 1;
			}
		}
	} catch {
		storedDirs = -1;
	}
	return { entries, complete: storedDirs >= 0 && listedStored >= storedDirs };
}

/**
 * Remove Sessions no workspace can show and nobody can reach:
 *   - blank roots whose workspace attach failed (invisible in the sidebar);
 *   - subagents whose parent is already gone (leftovers of an older build).
 * Both go through the same deletion path as a manual delete. A live copy is
 * skipped so running work finishes on its own.
 */
async function sweepLeftovers(ctx, settings) {
	const { entries, complete } = await scanUnattached(ctx);
	if (!complete) {
		ctx.logger?.warn?.(
			"session-delete: leftover sweep skipped because the stored listing does not cover every session directory"
		);
		return 0;
	}
	const now = Date.now();
	const orphanGraceMs = settings?.orphanGraceMs ?? 10 * 60 * 1000;
	const subagentGraceMs = settings?.subagentGraceMs ?? 60 * 60 * 1000;
	const candidates = entries.filter((entry) => {
		if (entry.origin === "subagent") return !entry.parentLive && now - entry.lastModifiedAt > subagentGraceMs;
		return entry.turns === 0 && entry.title === "" && now - entry.lastModifiedAt > orphanGraceMs;
	});
	let removed = 0;
	for (const entry of candidates) {
		try {
			if (ctx.get("sessions")?.get?.(entry.sessionId) !== undefined) continue;
			if (ctx.get("agents")?.get?.(entry.sessionId) !== undefined) continue;
		} catch {
			/* a lookup failure only skips this candidate */
		}
		try {
			const result = await deleteOne(ctx, entry.sessionId, true, undefined, settings);
			if (result.ok) removed += 1;
		} catch (error) {
			ctx.logger?.warn?.(`session-delete: sweeping ${JSON.stringify(entry.sessionId)} failed: ${String(error)}`);
		}
	}
	if (removed > 0) ctx.logger?.info?.(`session-delete: swept ${removed} leftover session(s)`);
	return removed;
}

/** The service object the Gateway dispatches to. */
function createService(ctx, settings) {
	const service = {
		delete(request, signal) {
			return withTrashLock(() => deleteSession(ctx, request, signal, settings));
		},
		list(request, signal) {
			return withTrashLock(() => listTrash(ctx, signal));
		},
		restore(request, signal) {
			return withTrashLock(() => restoreTrash(ctx, request, signal));
		},
		purge(request, signal) {
			return withTrashLock(() => purgeTrash(ctx, request));
		},
		clear(request, signal) {
			return withTrashLock(() => clearTrash(ctx));
		}
	};
	// The binding shape `bindTypertRemote()` produces: the Gateway validates
	// `service`/`serviceKey`/`namespace` on every invocation.
	service.typertRemote = Object.freeze({
		service,
		serviceKey: SERVICE_KEY,
		namespace: NAMESPACE
	});
	return service;
}

/** Host plugin entry: register the service, its strict descriptor, and nothing else. */
export function apply(ctx, config) {
	const settings = limitsOf(config);
	ctx.reflect.provide(SERVICE_KEY, createService(ctx, settings));

	// Plugin removal cleanup: erase the plugin-owned storage (see helper).
	ctx.effect(() => () => scheduleUninstallCleanup(ctx), "session-delete uninstall cleanup");

	// Background cleanup runs even when the Remote descriptor cannot register:
	// it depends only on the session store and the workspace registry.
	ctx.effect(() => {
		const run = () =>
			withTrashLock(() => sweepLeftovers(ctx, settings)).catch((error) => {
				ctx.logger?.warn?.(`session-delete: leftover sweep failed: ${String(error)}`);
			});
		const runTrash = () =>
			withTrashLock(() => maintainTrash(ctx, settings)).catch((error) => {
				ctx.logger?.warn?.(`session-delete: recycle-bin maintenance failed: ${String(error)}`);
			});
		const initial = setTimeout(run, 60 * 1000);
		const timer = setInterval(run, settings.sweepIntervalMs);
		// Recycle-bin maintenance: once shortly after startup, then hourly so an
		// expired batch is purged within an hour of its expiry while the Host runs.
		const initialTrash = setTimeout(runTrash, 5 * 1000);
		const trashTimer = setInterval(runTrash, 60 * 60 * 1000);
		return () => {
			clearTimeout(initial);
			clearInterval(timer);
			clearTimeout(initialTrash);
			clearInterval(trashTimer);
		};
	}, "session-delete leftover sweep");

	const typert = ctx.get("typert");
	if (typert === undefined) {
		ctx.logger?.warn?.("session-delete: typert registry unavailable; Remote dispatch for sessionDelete/delete will not resolve");
		return;
	}
	ctx.effect(() => typert.register(TYPERT), "session-delete typert contribution");
}

/** Hard dependencies of the deletion operation. */
export const inject = ["typert", "workspaceRegistry", "sessionPersistence"];
