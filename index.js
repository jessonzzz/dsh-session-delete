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
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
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
		.description("How old a projection-cache entry must be before the sweep may remove it.")
});

/** Convert configured minutes to the millisecond limits the sweep uses. */
function limitsOf(config) {
	const minutes = (value, fallback) => {
		const parsed = typeof value === "number" && Number.isFinite(value) ? value : fallback;
		return Math.max(0, parsed) * 60 * 1000;
	};
	return {
		sweepIntervalMs: Math.max(1, minutes(config?.sweepIntervalMinutes, 720)),
		orphanGraceMs: minutes(config?.orphanGraceMinutes, 10),
		subagentGraceMs: minutes(config?.subagentGraceMinutes, 60),
		cacheGraceMs: minutes(config?.cacheGraceMinutes, 10)
	};
}
const ENDPOINT = `${NAMESPACE}/delete`;

/** Longest Session id a caller may send; real ids are 36-44 characters. */
const MAX_SESSION_ID = 256;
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
		stopActivity: z.boolean().optional().describe("Stop running work instead of refusing; omission defaults to true.")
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
		message: z.string().optional().describe("Failure reason when ok is false.")
	});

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
				stopActivity: { type: "boolean", description: "Stop running work instead of refusing; omission defaults to true." }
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
				message: { type: "string" }
			},
			required: ["ok", "sessionId", "stopped", "filesRemoved", "filesRemaining", "memoryResident", "subagentsRemoved"],
			additionalProperties: false
		}
	);

/** The Host invocation descriptor read by strict Remote dispatch. */
const deleteInvocation = {
	id: `${PACKAGE_NAME}#${ENDPOINT}`,
	service: SERVICE_KEY,
	namespace: NAMESPACE,
	method: "delete",
	description: "Permanently delete one Session: stop its running work, remove its stored data, and drop its registry rows.",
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
				description: "Permanently deletes one Session's registry rows and stored data.",
				members: [
					{
						name: "delete",
						signature: "delete(request: SessionDeleteRequest, signal?: AbortSignal): Promise<SessionDeleteResult>",
						kind: "method"
					}
				],
				types: [
					{
						name: "SessionDeleteResult",
						declaration:
							"interface SessionDeleteResult { ok: boolean; sessionId: string; stopped: boolean; filesRemoved: boolean; filesRemaining: string[]; message?: string }"
					}
				]
			}
		],
		events: [],
		objects: []
	},
	invocations: [deleteInvocation]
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

/**
 * The deletion itself. Steps never throw for one session's bookkeeping: every
 * outcome is collected so registry rows are always cleaned up and the caller
 * learns exactly what remained.
 */
async function deleteOne(ctx, sessionId, stopActivity, signal, settings) {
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
	try {
		for (const entry of await readdir(root, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const dir = join(root, entry.name, encoded);
			if (!(await isDirectory(dir))) continue;
			const outcome = await removeWithRetry(dir);
			if (outcome !== true) {
				remaining.push(dir);
				ctx.logger?.warn?.(`session-delete: removing ${dir} failed: ${String(outcome)}`);
			}
		}
	} catch {
		/* an absent root means nothing is stored */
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
	// sidebar row disappears everywhere even when some files remain.
	if (registry !== undefined) {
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
	if (registry !== undefined) {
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

/** Delete one Session and, with it, every subagent Session it spawned. */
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
		(request.stopActivity === undefined || typeof request.stopActivity === "boolean");
	if (!validRequest) {
		return {
			ok: false,
			sessionId: typeof request?.sessionId === "string" ? previewId(request.sessionId) : "",
			stopped: false,
			filesRemoved: true,
			filesRemaining: [],
			memoryResident: false,
			subagentsRemoved: 0,
			message: INVALID_REQUEST_MESSAGE
		};
	}
	const stopActivity = request.stopActivity !== false;
	// `stopActivity: false` refuses instead of stopping, and the refusal must
	// happen before anything is touched: a subagent child is not running, so
	// deleting it first would leave the family half removed. A live copy is
	// treated as running because idleness cannot be proven from here.
	if (!stopActivity) {
		const refuse = (reason) => ({
			ok: false,
			sessionId: request.sessionId,
			stopped: false,
			filesRemoved: true,
			filesRemaining: [],
			memoryResident: false,
			subagentsRemoved: 0,
			message: reason
		});
		let live = false;
		try {
			live =
				ctx.get("agents")?.get?.(request.sessionId) !== undefined ||
				ctx.get("sessions")?.get?.(request.sessionId) !== undefined;
		} catch {
			live = false;
		}
		if (live) return refuse(`session ${JSON.stringify(previewId(request.sessionId))} is live; stop it first`);
		const registry = ctx.get("workspaceRegistry");
		if (registry !== undefined) {
			try {
				await registry.archiveSession(request.sessionId, { stopActivity: false });
			} catch (error) {
				return refuse(`session ${JSON.stringify(previewId(request.sessionId))} has running work; stop it first`);
			}
		}
	}
	// Subagent children are the Session's work products and are deleted with it;
	// fork children are independent conversations and stay. Children go first
	// so the target's report reflects a fully cleaned family.
	const family = await collectSubagentFamily(ctx, request.sessionId);
	let subagentsRemoved = 0;
	for (let index = family.length - 1; index >= 1; index--) {
		const child = await deleteOne(ctx, family[index], stopActivity, signal, settings);
		if (child.ok) subagentsRemoved += 1;
	}
	const result = await deleteOne(ctx, family[0], stopActivity, signal, settings);
	result.subagentsRemoved = subagentsRemoved;
	return result;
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
			return deleteSession(ctx, request, signal, settings);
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

	// Background cleanup runs even when the Remote descriptor cannot register:
	// it depends only on the session store and the workspace registry.
	ctx.effect(() => {
		const run = () =>
			sweepLeftovers(ctx, settings).catch((error) => {
				ctx.logger?.warn?.(`session-delete: leftover sweep failed: ${String(error)}`);
			});
		const initial = setTimeout(run, 60 * 1000);
		const timer = setInterval(run, settings.sweepIntervalMs);
		return () => {
			clearTimeout(initial);
			clearInterval(timer);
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
