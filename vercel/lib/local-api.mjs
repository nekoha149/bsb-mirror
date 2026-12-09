// Vercel 侧的“本地服务层”：在共享代理的基础上，用 Turso 提供可持久化的读服务与写入兜底。
// 语义对齐 vps/server.mjs 的 skipSegments / vote 路径，但保持异步（每次查询都是 HTTP roundtrip）。

import {
	createMirrorDb,
	normalizeStrongEtag,
	segmentRowToApi,
	sha256Hex,
	videoPrefix4,
} from "./db.mjs";
import { createTursoDriver } from "./turso.mjs";

const PREFIX_PATTERN = /^[0-9a-f]{4,32}$/i;
const SNAPSHOT_ENDPOINT = "skipSegments";

export function corsHeaders(extra = {}) {
	return {
		"Access-Control-Allow-Origin": "*",
		"Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS",
		"Access-Control-Allow-Headers":
			"*, Authorization, Content-Type, X-Ext-Version, X-SKIP-CACHE",
		"Access-Control-Max-Age": "86400",
		...extra,
	};
}

function jsonResponse(payload, { status = 200, method = "GET", headers = {} } = {}) {
	const body = method === "HEAD" ? null : JSON.stringify(payload);
	return new Response(body, {
		status,
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			...corsHeaders(),
			...headers,
		},
	});
}

function textResponse(text, { status = 200, method = "GET", headers = {} } = {}) {
	return new Response(method === "HEAD" ? null : text, {
		status,
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			...corsHeaders(),
			...headers,
		},
	});
}

function parseArrayParam(searchParams, singularKey, pluralKey) {
	const plural = searchParams.get(pluralKey);
	if (plural !== null) {
		const parsed = JSON.parse(plural);
		if (!Array.isArray(parsed) || parsed.some((v) => typeof v !== "string")) {
			throw new Error(`Invalid ${pluralKey}`);
		}
		return parsed;
	}
	const singulars = searchParams.getAll(singularKey);
	if (singulars.length > 0) return singulars;
	return null;
}

function generateSegmentUuid() {
	const bytes = new Uint8Array(32);
	if (!globalThis.crypto?.getRandomValues) {
		throw new Error("crypto_get_random_values_unavailable");
	}
	globalThis.crypto.getRandomValues(bytes);
	let hex = "";
	for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
	// 65 hex characters matching bsb-server's /^[a-f0-9]{65}$/ format
	return `${hex}0`;
}

function normalizeVideoID(value) {
	return String(value ?? "").trim();
}

function prefixFromPath(pathname) {
	if (pathname === "/api/skipSegments") return null;
	const prefix = pathname.slice("/api/skipSegments/".length);
	return prefix;
}

export function mergeAndFilterSegments({
	snapshotItems,
	prefix4,
	fullPrefix = null,
	exactVideoID = null,
	cid = null,
	categories = null,
	actionTypes = null,
	localRows = [],
	votesMap = new Map(),
}) {
	const byVideo = new Map();
	const seenUuids = new Set();

	for (const entry of snapshotItems || []) {
		if (!entry?.videoID || !Array.isArray(entry.segments)) continue;
		if (exactVideoID && entry.videoID !== exactVideoID) continue;
		if (fullPrefix && fullPrefix.length > 4) {
			if (!sha256Hex(entry.videoID).startsWith(fullPrefix)) continue;
		}
		const list = [];
		for (const seg of entry.segments) {
			if (seg?.UUID) seenUuids.add(seg.UUID);
			list.push({ ...seg });
		}
		byVideo.set(entry.videoID, list);
	}

	for (const row of localRows || []) {
		if (!row || row.hidden) continue;
		if (exactVideoID && row.video_id !== exactVideoID) continue;
		if (fullPrefix && fullPrefix.length > 4) {
			if (!sha256Hex(row.video_id).startsWith(fullPrefix)) continue;
		}
		if (seenUuids.has(row.uuid)) continue;
		seenUuids.add(row.uuid);
		let list = byVideo.get(row.video_id);
		if (!list) {
			list = [];
			byVideo.set(row.video_id, list);
		}
		list.push(segmentRowToApi(row));
	}

	const output = [];
	for (const [videoID, segments] of byVideo.entries()) {
		const filtered = [];
		for (const seg of segments) {
			const delta = votesMap.get(seg.UUID) || 0;
			const effectiveVotes = Number(seg.votes ?? 0) + delta;
			if (effectiveVotes <= -2) continue;
			if (cid && String(seg.cid) !== String(cid)) continue;
			if (categories && !categories.includes(seg.category)) continue;
			if (actionTypes && !actionTypes.includes(seg.actionType)) continue;
			filtered.push(delta !== 0 ? { ...seg, votes: effectiveVotes } : seg);
		}
		if (filtered.length > 0) {
			output.push({ videoID, segments: filtered });
		}
	}
	return output;
}

function collectUuids(output) {
	const uuids = [];
	for (const entry of output) {
		for (const seg of entry.segments) {
			if (seg?.UUID) uuids.push(seg.UUID);
		}
	}
	return uuids;
}

export function createLocalApi({ db, env = {}, now = () => Date.now() }) {
	const mode = String(env.BSB_DB_MODE || "fallback").toLowerCase();
	const survivalWrites =
		String(env.BSB_SURVIVAL_WRITES ?? "true").toLowerCase() !== "false";
	const cacheUpstream =
		String(env.BSB_DB_CACHE_UPSTREAM ?? "true").toLowerCase() !== "false";
	const parsedMaxAge = Number(env.BSB_DB_MAX_AGE_SEC ?? 300);
	const maxAgeMs =
		Number.isFinite(parsedMaxAge) && parsedMaxAge > 0 ? parsedMaxAge * 1000 : 300_000;

	function describe() {
		return {
			mode,
			survivalWrites,
			cacheUpstream,
			maxAgeSec: Math.round(maxAgeMs / 1000),
		};
	}

	function parseReadRequest(url, method) {
		const prefixParam = prefixFromPath(url.pathname);
		const parsed = {
			prefixParam,
			fullPrefix: null,
			prefix4: null,
			exactVideoID: null,
			cid: null,
			categories: null,
			actionTypes: null,
		};

		if (prefixParam !== null) {
			if (!PREFIX_PATTERN.test(prefixParam)) {
				return {
					error: textResponse("Hash prefix does not match format requirements.", {
						status: 400,
						method,
					}),
				};
			}
			parsed.fullPrefix = prefixParam.toLowerCase();
			parsed.prefix4 = parsed.fullPrefix.slice(0, 4);
		} else {
			parsed.exactVideoID = normalizeVideoID(url.searchParams.get("videoID"));
			if (!parsed.exactVideoID) {
				return {
					error: textResponse("videoID not specified", { status: 400, method }),
				};
			}
			parsed.cid = url.searchParams.get("cid") || null;
			parsed.prefix4 = videoPrefix4(parsed.exactVideoID);
		}

		try {
			parsed.categories = parseArrayParam(url.searchParams, "category", "categories");
			parsed.actionTypes = parseArrayParam(
				url.searchParams,
				"actionType",
				"actionTypes",
			);
		} catch {
			return {
				error: textResponse("Invalid query parameter format.", {
					status: 400,
					method,
				}),
			};
		}

		return { parsed };
	}

	async function readSkipSegments({ url, method, requireFresh }) {
		const { parsed, error } = parseReadRequest(url, method);
		if (error) return { error };

		const { snapshot, localRows, revision } = await db.fetchPrefixContext(
			SNAPSHOT_ENDPOINT,
			parsed.prefix4,
		);
		const updatedAt = snapshot?.updatedAt || 0;
		const fresh = Boolean(snapshot) && now() - updatedAt <= maxAgeMs;

		if (requireFresh && !fresh) return {};

		const mergeArgs = {
			snapshotItems: snapshot?.items || [],
			prefix4: parsed.prefix4,
			fullPrefix: parsed.fullPrefix,
			exactVideoID: parsed.exactVideoID,
			cid: parsed.cid,
			categories: parsed.categories,
			actionTypes: parsed.actionTypes,
			localRows,
		};

		let output = mergeAndFilterSegments(mergeArgs);
		const uuids = collectUuids(output);
		if (uuids.length > 0) {
			const votesMap = await db.getLocalVotesMap(uuids);
			if (votesMap.size > 0) {
				output = mergeAndFilterSegments({ ...mergeArgs, votesMap });
			}
		}

		const cacheControl =
			output.length > 0
				? "public, max-age=30, s-maxage=60, stale-while-revalidate=120, stale-if-error=86400"
				: "no-store";

		if (parsed.prefixParam !== null) {
			return {
				output,
				etag: `"mirror-skipSegments;${parsed.prefix4};${updatedAt};${revision}"`,
				cacheControl,
			};
		}
		return { segments: output[0]?.segments || [], cacheControl };
	}

	async function serveReads({ url, method, request, skipCache, requireFresh }) {
		if (
			url.pathname !== "/api/skipSegments" &&
			!url.pathname.startsWith("/api/skipSegments/")
		) {
			return null;
		}
		const result = await readSkipSegments({ url, method, requireFresh });
		if (!result || result.error) return result?.error || null;
		if (result.output === undefined && result.segments === undefined) return null;

		if (result.etag) {
			if (!skipCache && request.headers.get("if-none-match") === result.etag) {
				return new Response(null, {
					status: 304,
					headers: {
						ETag: result.etag,
						"Cache-Control": "no-cache",
						...corsHeaders({ "X-BSB-Data-Source": "local-db" }),
					},
				});
			}
			return jsonResponse(result.output, {
				method,
				headers: {
					ETag: result.etag,
					"Cache-Control": skipCache ? "no-store" : result.cacheControl,
					"X-BSB-Data-Source": "local-db",
				},
			});
		}

		return jsonResponse(result.segments, {
			method,
			headers: {
				"Cache-Control": skipCache ? "no-store" : result.cacheControl,
				"X-BSB-Data-Source": "local-db",
			},
		});
	}

	async function handleSubmit({ url, method, body }) {
		if (url.pathname !== "/api/skipSegments") return null;
		if (!survivalWrites) {
			return jsonResponse(
				{ ok: false, error: "mirror_read_only_offline" },
				{ status: 503, method },
			);
		}

		let parsed = {};
		if (body && body.byteLength > 0) {
			try {
				parsed = JSON.parse(new TextDecoder().decode(body));
			} catch {
				return textResponse("Invalid JSON body.", { status: 400, method });
			}
		}

		const videoID = normalizeVideoID(
			parsed.videoID || url.searchParams.get("videoID"),
		);
		const cid = String(parsed.cid || url.searchParams.get("cid") || "");
		const userID = String(parsed.userID || url.searchParams.get("userID") || "");
		const videoDuration =
			Number(parsed.videoDuration ?? url.searchParams.get("videoDuration") ?? 0) || 0;

		let rawSegments = Array.isArray(parsed.segments) ? parsed.segments : null;
		if (
			!rawSegments &&
			url.searchParams.has("startTime") &&
			url.searchParams.has("endTime")
		) {
			rawSegments = [
				{
					segment: [
						Number(url.searchParams.get("startTime")),
						Number(url.searchParams.get("endTime")),
					],
					category: url.searchParams.get("category") || "sponsor",
					actionType: url.searchParams.get("actionType") || "skip",
					description: url.searchParams.get("description") || "",
				},
			];
		}

		if (!videoID || !Array.isArray(rawSegments) || rawSegments.length === 0) {
			return textResponse("Invalid submission payload.", { status: 400, method });
		}

		const created = [];
		const prefix4 = videoPrefix4(videoID);
		for (const item of rawSegments) {
			if (!item || !Array.isArray(item.segment) || item.segment.length !== 2) {
				return textResponse("Invalid segment tuple.", { status: 400, method });
			}
			const startTime = Number(item.segment[0]);
			const endTime = Number(item.segment[1]);
			const category = String(item.category || "").trim();
			const actionType = String(item.actionType || "skip").trim();
			if (
				!Number.isFinite(startTime) ||
				!Number.isFinite(endTime) ||
				startTime < 0 ||
				endTime < startTime ||
				!category
			) {
				return textResponse("Invalid segment bounds or category.", {
					status: 400,
					method,
				});
			}
			const uuid = generateSegmentUuid();
			await db.insertLocalSegment({
				uuid,
				prefix: prefix4,
				videoID,
				cid,
				category,
				actionType,
				startTime,
				endTime,
				videoDuration,
				locked: 0,
				votes: 0,
				description: String(item.description || ""),
				userID: userID ? sha256Hex(userID) : "",
				timeSubmitted: now(),
			});
			created.push({ UUID: uuid, category, segment: [startTime, endTime] });
		}

		return jsonResponse(created, {
			method,
			headers: {
				"Cache-Control": "no-store",
				"X-BSB-Data-Source": "local-db",
			},
		});
	}

	async function handleVote({ url, method, body }) {
		if (url.pathname === "/api/viewedVideoSponsorTime") {
			return textResponse("OK", {
				method,
				headers: { "Cache-Control": "no-store", "X-BSB-Data-Source": "local-db" },
			});
		}
		if (url.pathname !== "/api/voteOnSponsorTime") return null;
		if (!survivalWrites) {
			return jsonResponse(
				{ ok: false, error: "mirror_read_only_offline" },
				{ status: 503, method },
			);
		}

		let parsed = {};
		if (body && body.byteLength > 0) {
			try {
				parsed = JSON.parse(new TextDecoder().decode(body));
			} catch {
				parsed = {};
			}
		}
		const uuid = String(parsed.UUID || url.searchParams.get("UUID") || "").trim();
		const voteType = Number(parsed.type ?? url.searchParams.get("type"));
		if (!uuid || ![0, 1, 20].includes(voteType)) {
			return textResponse("Invalid vote parameters.", { status: 400, method });
		}
		await db.applyLocalVote(uuid, voteType);
		return textResponse("OK", {
			method,
			headers: { "Cache-Control": "no-store", "X-BSB-Data-Source": "local-db" },
		});
	}

	async function handle({ request, url, method, body, cacheable, skipCache, phase }) {
		const isRead = method === "GET" || method === "HEAD";

		if (isRead) {
			if (!cacheable) return null;
			if (phase === "pre") {
				// local-first 才会在上游之前响应，且只回应仍在有效期内的快照
				if (mode !== "local-first") return null;
				return serveReads({
					url,
					method,
					request,
					skipCache,
					requireFresh: true,
				});
			}
			if (phase === "no-upstream" || phase === "upstream-failed") {
				return serveReads({ url, method, request, skipCache, requireFresh: false });
			}
			return null;
		}

		if (phase !== "no-upstream" && phase !== "upstream-failed") return null;
		if (url.pathname === "/api/skipSegments") {
			return handleSubmit({ url, method, body });
		}
		if (
			url.pathname === "/api/voteOnSponsorTime" ||
			url.pathname === "/api/viewedVideoSponsorTime"
		) {
			return handleVote({ url, method, body });
		}
		return null;
	}

	async function cacheUpstreamResponse({ url, method, response, cacheable }) {
		if (!cacheUpstream || !cacheable) return;
		if (method !== "GET") return;
		if (!response || response.status !== 200) return;
		const prefixParam = prefixFromPath(url.pathname);
		if (!prefixParam || !PREFIX_PATTERN.test(prefixParam)) return;
		const prefix4 = prefixParam.toLowerCase().slice(0, 4);
		const contentType = response.headers.get("content-type") || "";
		if (!contentType.includes("json")) return;
		try {
			const items = await response.clone().json();
			if (!Array.isArray(items)) return;
			await db.putPrefixSnapshot(
				SNAPSHOT_ENDPOINT,
				prefix4,
				items,
				normalizeStrongEtag(response.headers.get("etag")),
				now(),
			);
		} catch {
			// 缓存失败不影响主流程
		}
	}

	return {
		mode,
		describe,
		handle,
		cacheUpstreamResponse,
		db,
	};
}

const TURSO_URL_KEYS = [
	"TURSO_DATABASE_URL",
	"BSB_TURSO_DATABASE_URL",
	"TURSO_DB_URL",
	"LIBSQL_URL",
];
const TURSO_TOKEN_KEYS = [
	"TURSO_AUTH_TOKEN",
	"BSB_TURSO_AUTH_TOKEN",
	"TURSO_DB_AUTH_TOKEN",
	"TURSO_DATABASE_AUTH_TOKEN",
	"LIBSQL_AUTH_TOKEN",
];

function pickEnv(env, exactKeys, suffix) {
	for (const key of exactKeys) {
		const value = env[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	// Vercel Marketplace 可能按连接名加前缀注入（如 BSB_TURSO_DATABASE_URL），做一次后缀匹配
	for (const key of Object.keys(env)) {
		if (!key.endsWith(suffix)) continue;
		const value = env[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return "";
}

export function resolveTursoConfig(env = {}) {
	return {
		url: pickEnv(env, TURSO_URL_KEYS, "_TURSO_DATABASE_URL"),
		authToken: pickEnv(env, TURSO_TOKEN_KEYS, "_TURSO_AUTH_TOKEN"),
	};
}

export function createLocalApiFromEnv(env = {}, deps = {}) {
	const mode = String(env.BSB_DB_MODE || "fallback").toLowerCase();
	if (mode === "off") return null;
	const { url, authToken } = resolveTursoConfig(env);
	if (!url) return null;
	const driver =
		deps.driver ||
		createTursoDriver({
			url,
			authToken,
			fetchImpl: deps.fetchImpl || globalThis.fetch,
			timeoutMs: Number(env.BSB_DB_TIMEOUT_MS) > 0 ? Number(env.BSB_DB_TIMEOUT_MS) : undefined,
		});
	const db = deps.db || createMirrorDb(driver, { now: deps.now });
	return createLocalApi({ db, env, now: deps.now });
}
