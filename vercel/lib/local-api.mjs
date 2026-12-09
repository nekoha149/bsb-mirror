// Vercel 侧的“节点”实现：所有 /api/* 由本层自己回应，Turso 是唯一的存储。
// 上游只作为数据来源（按需回源一个 prefix 并缓存），绝不再把上游响应原样转发给客户端。
// 唯一的例外是显式声明的写入中继（提交/投票必须到达权威服务器），
// 以及用 BSB_RELAY_PATHS 显式开启的元数据端点。

import { resolveUpstreams } from "../../functions/_proxy.js";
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
const DEFAULT_UPSTREAM_TIMEOUT_MS = 5000;

export const SUPPORTED_ENDPOINTS = [
	"/",
	"/mirror",
	"/api/capabilities",
	"/api/status",
	"/api/ready",
	"/api/servers",
	"/api/servers.json",
	"/api/skipSegments",
	"/api/skipSegments/:hashPrefix",
	"/api/segmentInfo",
	"/api/voteOnSponsorTime",
	"/api/viewedVideoSponsorTime",
	"/api/update",
];

const UPDATE_CACHE_KEY = "api/update";
const UPDATE_TTL_MS = 6 * 60 * 60 * 1000;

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
	return new Response(method === "HEAD" ? null : JSON.stringify(payload), {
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

function prefixFromPath(pathname) {
	if (pathname === "/api/skipSegments") return null;
	if (!pathname.startsWith("/api/skipSegments/")) return null;
	return pathname.slice("/api/skipSegments/".length);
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

export function createLocalApi({
	db,
	env = {},
	now = () => Date.now(),
	fetchImpl,
} = {}) {
	const mode = String(env.BSB_DB_MODE || "fallback").toLowerCase();
	const survivalWrites =
		String(env.BSB_SURVIVAL_WRITES ?? "true").toLowerCase() !== "false";
	const parsedMaxAge = Number(env.BSB_DB_MAX_AGE_SEC ?? 300);
	const maxAgeMs =
		Number.isFinite(parsedMaxAge) && parsedMaxAge > 0 ? parsedMaxAge * 1000 : 300_000;
	const parsedTimeout = Number(env.BSB_UPSTREAM_TIMEOUT_MS ?? DEFAULT_UPSTREAM_TIMEOUT_MS);
	const upstreamTimeoutMs =
		Number.isFinite(parsedTimeout) && parsedTimeout > 0
			? parsedTimeout
			: DEFAULT_UPSTREAM_TIMEOUT_MS;
	const relayPaths = String(env.BSB_RELAY_PATHS ?? "")
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);

	// 最近一次回源结果，供 /api/status 的 upstreamHealthy 如实反映
	let lastRefresh = null;

	function describe() {
		return {
			mode,
			storage: "turso",
			survivalWrites,
			maxAgeSec: Math.round(maxAgeMs / 1000),
			upstreamTimeoutMs,
			relayPaths,
		};
	}

	// fetch 在调用时解析，方便注入与测试
	function resolveFetch() {
		const fn = fetchImpl || globalThis.fetch;
		if (typeof fn !== "function") throw new Error("fetch_unavailable");
		return fn;
	}

	async function fetchUpstream(url, init = {}) {
		const controller =
			typeof AbortController === "function" ? new AbortController() : null;
		const timer = controller
			? setTimeout(() => controller.abort(), upstreamTimeoutMs)
			: null;
		try {
			return await resolveFetch()(url, {
				...init,
				redirect: "manual",
				...(controller ? { signal: controller.signal } : {}),
			});
		} finally {
			if (timer !== null) clearTimeout(timer);
		}
	}

	// 回源只做一件事：抓一个 prefix 的快照写进数据库，绝不把上游响应直接回给客户端
	async function refreshPrefix(prefix4, scopedEnv) {
		const upstreams = resolveUpstreams(scopedEnv, "GET", true);
		for (const { origin } of upstreams) {
			try {
				const res = await fetchUpstream(`${origin}/api/skipSegments/${prefix4}`, {
					headers: { accept: "application/json" },
				});
				if (!res.ok) continue;
				const items = await res.json();
				if (!Array.isArray(items)) continue;
				await db.putPrefixSnapshot(
					SNAPSHOT_ENDPOINT,
					prefix4,
					items,
					normalizeStrongEtag(res.headers.get("etag")),
					now(),
				);
				lastRefresh = { at: now(), ok: true, prefix: prefix4 };
				return true;
			} catch {
				continue;
			}
		}
		lastRefresh = { at: now(), ok: false, prefix: prefix4 };
		return false;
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
			parsed.exactVideoID = String(url.searchParams.get("videoID") ?? "").trim();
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

	async function readSkipSegments({ url, method, skipCache, scopedEnv }) {
		const { parsed, error } = parseReadRequest(url, method);
		if (error) return { error };

		let context = await db.fetchPrefixContext(SNAPSHOT_ENDPOINT, parsed.prefix4);
		const updatedAt = context.snapshot?.updatedAt || 0;
		const stale = !context.snapshot || now() - updatedAt > maxAgeMs;

		if (skipCache || stale) {
			const refreshed = await refreshPrefix(parsed.prefix4, scopedEnv);
			if (refreshed) {
				context = await db.fetchPrefixContext(SNAPSHOT_ENDPOINT, parsed.prefix4);
			}
		}

		const mergeArgs = {
			snapshotItems: context.snapshot?.items || [],
			prefix4: parsed.prefix4,
			fullPrefix: parsed.fullPrefix,
			exactVideoID: parsed.exactVideoID,
			cid: parsed.cid,
			categories: parsed.categories,
			actionTypes: parsed.actionTypes,
			localRows: context.localRows,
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
				etag: `"mirror-skipSegments;${parsed.prefix4};${context.snapshot?.updatedAt || 0};${context.revision}"`,
				cacheControl,
			};
		}
		return { segments: output[0]?.segments || [], cacheControl };
	}

	async function serveSkipSegments({ url, method, request, skipCache, scopedEnv }) {
		const result = await readSkipSegments({ url, method, skipCache, scopedEnv });
		if (result.error) return result.error;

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

	async function relayWrite({ request, url, method, body, scopedEnv }) {
		const upstreams = resolveUpstreams(scopedEnv, method, false);
		const authorization = request.headers.get("authorization");
		for (const { origin } of upstreams) {
			try {
				const res = await fetchUpstream(`${origin}${url.pathname}${url.search}`, {
					method,
					body,
					headers: {
						"content-type":
							request.headers.get("content-type") || "application/json",
						accept: "application/json",
						...(authorization ? { authorization } : {}),
					},
				});
				if (res.status < 500) return res;
			} catch {
				continue;
			}
		}
		return null;
	}

	async function handleSubmit({ request, url, method, body, scopedEnv }) {
		const relayed = await relayWrite({ request, url, method, body, scopedEnv });
		if (relayed) {
			const text = await relayed.text();
			return new Response(text, {
				status: relayed.status,
				headers: {
					"Content-Type":
						relayed.headers.get("content-type") || "application/json; charset=utf-8",
					"Cache-Control": "no-store",
					...corsHeaders({ "X-BSB-Data-Source": "upstream-relay" }),
				},
			});
		}

		if (!survivalWrites) {
			return jsonResponse(
				{ ok: false, error: "mirror_read_only_offline" },
				{ status: 503, method, headers: { "Cache-Control": "no-store" } },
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

		const videoID = String(
			parsed.videoID || url.searchParams.get("videoID") || "",
		).trim();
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

	async function handleVote({ request, url, method, body, scopedEnv }) {
		const relayed = await relayWrite({ request, url, method, body, scopedEnv });
		if (relayed) {
			const text = await relayed.text();
			return new Response(text, {
				status: relayed.status,
				headers: {
					"Content-Type":
						relayed.headers.get("content-type") || "text/plain; charset=utf-8",
					"Cache-Control": "no-store",
					...corsHeaders({ "X-BSB-Data-Source": "upstream-relay" }),
				},
			});
		}

		if (!survivalWrites) {
			return jsonResponse(
				{ ok: false, error: "mirror_read_only_offline" },
				{ status: 503, method, headers: { "Cache-Control": "no-store" } },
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

	async function handleSegmentInfo({ url, method }) {
		let uuids = [];
		try {
			if (url.searchParams.has("UUIDs")) {
				uuids = JSON.parse(url.searchParams.get("UUIDs"));
			} else {
				uuids = url.searchParams.getAll("UUID");
			}
		} catch {
			return textResponse("Invalid UUIDs parameter.", { status: 400, method });
		}
		if (!Array.isArray(uuids) || uuids.length === 0) {
			return jsonResponse([], {
				method,
				headers: { "Cache-Control": "no-store", "X-BSB-Data-Source": "local-db" },
			});
		}
		const rows = await db.getLocalSegmentsByUuids(uuids);
		const payload = rows.map((row) => ({
			videoID: row.video_id,
			cid: row.cid,
			startTime: Number(row.start_time),
			endTime: Number(row.end_time),
			votes: Number(row.votes) || 0,
			locked: Number(row.locked) || 0,
			UUID: row.uuid,
			userID: row.user_id,
			timeSubmitted: Number(row.time_submitted),
			category: row.category,
			actionType: row.action_type,
			videoDuration: Number(row.video_duration) || 0,
			description: row.description,
		}));
		return jsonResponse(payload, {
			method,
			headers: { "Cache-Control": "no-store", "X-BSB-Data-Source": "local-db" },
		});
	}

	function isRelayed(pathname) {
		return relayPaths.some(
			(prefix) => pathname === prefix || pathname.startsWith(prefix),
		);
	}

	async function relayMetadata({ url, method, scopedEnv }) {
		const upstreams = resolveUpstreams(scopedEnv, method, false);
		let lastError = null;
		for (const { origin } of upstreams) {
			try {
				const res = await fetchUpstream(`${origin}${url.pathname}${url.search}`, {
					method,
					headers: { accept: "application/json" },
				});
				if (res.status >= 500) {
					lastError = new Error(`upstream ${res.status}`);
					continue;
				}
				const text = method === "HEAD" ? null : await res.text();
				return new Response(text, {
					status: res.status,
					headers: {
						"Content-Type":
							res.headers.get("content-type") || "application/json; charset=utf-8",
						"Cache-Control": "no-store",
						...corsHeaders({ "X-BSB-Data-Source": "upstream-relay" }),
					},
				});
			} catch (err) {
				lastError = err;
				continue;
			}
		}
		return jsonResponse(
			{
				ok: false,
				error: "upstream_unavailable",
				detail: lastError instanceof Error ? lastError.message : "unknown_error",
			},
			{
				status: 502,
				method,
				headers: { "Cache-Control": "no-store" },
			},
		);
	}

	function deny(pathname, method) {
		return jsonResponse(
			{
				ok: false,
				error: "endpoint_not_implemented",
				endpoint: pathname,
				role: "mirror",
				detail:
					"本节点只回应自己实现的端点，不透传上游 API。需要转发请用 BSB_RELAY_PATHS 显式声明。",
				supported: SUPPORTED_ENDPOINTS,
				...(relayPaths.length > 0 ? { relayPaths } : {}),
			},
			{
				status: 501,
				method,
				headers: { "Cache-Control": "no-store", "X-BSB-Data-Source": "mirror-local" },
			},
		);
	}

	// /api/update 与其他元数据端点同样不透传：回源一次，存进 kv_cache，之后由本地回应
	async function handleUpdate({ url, method, scopedEnv, skipCache }) {
		const cached = await db.getKvCache(UPDATE_CACHE_KEY);
		const fresh = cached && now() - cached.updatedAt <= UPDATE_TTL_MS;

		if (!fresh || skipCache) {
			const upstreams = resolveUpstreams(scopedEnv, "GET", true);
			for (const { origin } of upstreams) {
				try {
					const res = await fetchUpstream(`${origin}/api/update`, {
						headers: { accept: "application/json" },
					});
					if (!res.ok) continue;
					const text = await res.text();
					JSON.parse(text); // 只缓存合法 JSON
					await db.putKvCache(
						UPDATE_CACHE_KEY,
						res.status,
						res.headers.get("content-type") || "application/json; charset=utf-8",
						text,
						res.headers.get("etag"),
						now(),
					);
					return jsonResponse(JSON.parse(text), {
						method,
						headers: {
							"Cache-Control": "public, max-age=300, s-maxage=600",
							"X-BSB-Data-Source": "local-db",
						},
					});
				} catch {
					continue;
				}
			}
			if (cached) return serveCachedUpdate(cached, method);
			return jsonResponse(
				{ ok: false, error: "upstream_unavailable" },
				{ status: 502, method, headers: { "Cache-Control": "no-store" } },
			);
		}

		return serveCachedUpdate(cached, method);
	}

	function serveCachedUpdate(cached, method) {
		return new Response(method === "HEAD" ? null : cached.body.toString("utf8"), {
			status: cached.status,
			headers: {
				"Content-Type": cached.contentType,
				"Cache-Control": "public, max-age=300, s-maxage=600",
				...(cached.etag ? { ETag: cached.etag } : {}),
				...corsHeaders({ "X-BSB-Data-Source": "local-db" }),
			},
		});
	}

	async function ownApi({ request, url, method, body, skipCache, env: callEnv }) {
		const isRead = method === "GET" || method === "HEAD";
		const pathname = url.pathname;
		// 上游链按请求级 env 解析，方便部署后热改变量
		const scopedEnv = callEnv || env;

		if (pathname === "/api/skipSegments" || prefixFromPath(pathname) !== null) {
			if (isRead) {
				return serveSkipSegments({ url, method, request, skipCache, scopedEnv });
			}
			if (pathname === "/api/skipSegments" && method === "POST") {
				return handleSubmit({ request, url, method, body, scopedEnv });
			}
			return deny(pathname, method);
		}

		if (pathname === "/api/update" && isRead) {
			return handleUpdate({ url, method, scopedEnv, skipCache });
		}

		if (pathname === "/api/segmentInfo" && isRead) {
			return handleSegmentInfo({ url, method });
		}

		if (pathname === "/api/voteOnSponsorTime") {
			if (method === "GET" || method === "POST") {
				return handleVote({ request, url, method, body, scopedEnv });
			}
			return deny(pathname, method);
		}

		if (pathname === "/api/viewedVideoSponsorTime") {
			const relayed = await relayWrite({ request, url, method, body, scopedEnv });
			if (relayed) {
				await relayed.text();
				return textResponse("OK", {
					method,
					headers: { "Cache-Control": "no-store", "X-BSB-Data-Source": "upstream-relay" },
				});
			}
			return textResponse("OK", {
				method,
				headers: { "Cache-Control": "no-store", "X-BSB-Data-Source": "local-db" },
			});
		}

		if (isRelayed(pathname)) {
			return relayMetadata({ url, method, scopedEnv });
		}

		return deny(pathname, method);
	}

	async function statusExtra() {
		const stats = await db.getStats();
		return {
			storage: "turso",
			...stats,
			upstreamHealthy: lastRefresh ? lastRefresh.ok : null,
			lastRefreshAt: lastRefresh ? lastRefresh.at : null,
			lastRefreshPrefix: lastRefresh ? lastRefresh.prefix : null,
		};
	}

	return {
		ownsApi: true,
		mode,
		describe,
		statusExtra,
		ownApi,
		db,
		// 兼容共享代理的旧钩子：node 模式下只会走 ownApi
		async handle(payload) {
			if (payload.phase !== "own") return null;
			return ownApi(payload);
		},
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
			timeoutMs:
				Number(env.BSB_DB_TIMEOUT_MS) > 0 ? Number(env.BSB_DB_TIMEOUT_MS) : undefined,
		});
	const db = deps.db || createMirrorDb(driver, { now: deps.now });
	return createLocalApi({
		db,
		env,
		now: deps.now,
		fetchImpl: deps.upstreamFetch,
	});
}
