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
const DEFAULT_UPSTREAM_MAX_WAIT_MS = 5000;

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
	"/api/lockCategories",
	"/api/lockCategories/:hashPrefix",
	"/api/videoLabels",
	"/api/videoLabels/:hashPrefix",
	"/api/portVideo",
	"/api/portVideo/:hashPrefix",
	"/api/segmentInfo",
	"/api/voteOnSponsorTime",
	"/api/viewedVideoSponsorTime",
	"/api/update",
];

const UPDATE_CACHE_KEY = "api/update";
const UPDATE_TTL_MS = 6 * 60 * 60 * 1000;
const PUBLIC_READ_CACHE_CONTROL =
	"public, max-age=30, s-maxage=60, stale-while-revalidate=120, stale-if-error=86400";

// 补充端点：数据只从 Turso 快照出（离线导入或其他节点写入），本节点不回源、不刷新
const SUPPLEMENTARY_ENDPOINTS = ["lockCategories", "videoLabels", "portVideo"];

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

function segmentContentKey(videoID, start, end, category, actionType) {
	return [
		String(videoID ?? ""),
		Number(start),
		Number(end),
		String(category ?? ""),
		String(actionType ?? "skip"),
	].join("|");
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

function supplementaryFromPath(pathname) {
	for (const endpoint of SUPPLEMENTARY_ENDPOINTS) {
		if (pathname === `/api/${endpoint}`) return { endpoint, prefixParam: null };
		const prefix = `/api/${endpoint}/`;
		if (pathname.startsWith(prefix)) {
			return { endpoint, prefixParam: pathname.slice(prefix.length) };
		}
	}
	return null;
}

// 快照里 lockCategories 自带 videoID 的完整 hash，其余端点只有 videoID，按需现算
export function supplementaryHashOf(item) {
	const hash = String(item?.hash ?? "")
		.trim()
		.toLowerCase();
	if (/^[0-9a-f]{4,64}$/.test(hash)) return hash;
	const videoID = String(item?.videoID ?? "").trim();
	return videoID ? sha256Hex(videoID) : "";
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
	// 已经同步到上游的本地分段：上游快照里可能已经有一份，按内容去重，避免重复展示
	const syncedKeys = new Set();
	for (const row of localRows || []) {
		if (!row || row.hidden) continue;
		if (row.sync_state !== "synced") continue;
		syncedKeys.add(
			segmentContentKey(row.video_id, row.start_time, row.end_time, row.category, row.action_type),
		);
	}

	for (const entry of snapshotItems || []) {
		if (!entry?.videoID || !Array.isArray(entry.segments)) continue;
		if (exactVideoID && entry.videoID !== exactVideoID) continue;
		if (fullPrefix && fullPrefix.length > 4) {
			if (!sha256Hex(entry.videoID).startsWith(fullPrefix)) continue;
		}
		const list = [];
		for (const seg of entry.segments) {
			if (seg?.UUID) seenUuids.add(seg.UUID);
			if (
				syncedKeys.size > 0 &&
				Array.isArray(seg?.segment) &&
				syncedKeys.has(
					segmentContentKey(
						entry.videoID,
						seg.segment[0],
						seg.segment[1],
						seg.category,
						seg.actionType,
					),
				)
			) {
				continue;
			}
			list.push({ ...seg });
		}
		byVideo.set(entry.videoID, list);
	}

	// 本地行里带来的票数已经写进 votes 列，不能再叠一次 delta
	const localOrigin = new Set();
	for (const row of localRows || []) {
		if (!row || row.hidden) continue;
		if (exactVideoID && row.video_id !== exactVideoID) continue;
		if (fullPrefix && fullPrefix.length > 4) {
			if (!sha256Hex(row.video_id).startsWith(fullPrefix)) continue;
		}
		if (seenUuids.has(row.uuid)) continue;
		seenUuids.add(row.uuid);
		localOrigin.add(row.uuid);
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
			const delta = localOrigin.has(seg.UUID) ? 0 : votesMap.get(seg.UUID) || 0;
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
	const parsedMaxWait = Number(env.BSB_UPSTREAM_MAX_WAIT_MS ?? DEFAULT_UPSTREAM_MAX_WAIT_MS);
	const upstreamMaxWaitMs =
		Number.isFinite(parsedMaxWait) && parsedMaxWait > 0
			? parsedMaxWait
			: DEFAULT_UPSTREAM_MAX_WAIT_MS;
	const relayPaths = String(env.BSB_RELAY_PATHS ?? "")
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);

	// 写入模式：local-first（默认，先落库再同步上游）或 relay-first（旧行为，先中继）
	const writeMode =
		String(env.BSB_WRITE_MODE || "local-first").toLowerCase() === "relay-first"
			? "relay-first"
			: "local-first";
	const parsedRelayTimeout = Number(env.BSB_WRITE_RELAY_TIMEOUT_MS ?? 0);
	const writeRelayTimeoutMs =
		Number.isFinite(parsedRelayTimeout) && parsedRelayTimeout > 0
			? parsedRelayTimeout
			: Math.min(upstreamTimeoutMs, 3000);
	const parsedSyncInterval = Number(env.BSB_WRITE_SYNC_INTERVAL_SEC ?? 30);
	const syncIntervalMs =
		Number.isFinite(parsedSyncInterval) && parsedSyncInterval >= 0
			? parsedSyncInterval * 1000
			: 30_000;
	const parsedSyncBatch = Number(env.BSB_WRITE_SYNC_BATCH ?? 5);
	const syncBatch =
		Number.isFinite(parsedSyncBatch) && parsedSyncBatch > 0
			? Math.min(20, Math.trunc(parsedSyncBatch))
			: 5;
	const parsedSyncAttempts = Number(env.BSB_WRITE_SYNC_MAX_ATTEMPTS ?? 10);
	const syncMaxAttempts =
		Number.isFinite(parsedSyncAttempts) && parsedSyncAttempts > 0
			? Math.trunc(parsedSyncAttempts)
			: 10;

	// 最近一次回源结果，供 /api/status 的 upstreamHealthy 如实反映
	let lastRefresh = null;
	// 上一次补同步时间，避免每个请求都把 pending 队列扫一遍
	let lastSyncAt = now();

	function describe() {
		return {
			mode,
			storage: "turso",
			survivalWrites,
			writeMode,
			writeRelayTimeoutMs,
			syncIntervalSec: Math.round(syncIntervalMs / 1000),
			syncBatch,
			syncMaxAttempts,
			maxAgeSec: Math.round(maxAgeMs / 1000),
			upstreamTimeoutMs,
			maxWaitMs: upstreamMaxWaitMs,
			relayPaths,
		};
	}

	// fetch 在调用时解析，方便注入与测试
	function resolveFetch() {
		const fn = fetchImpl || globalThis.fetch;
		if (typeof fn !== "function") throw new Error("fetch_unavailable");
		return fn;
	}

	async function fetchUpstream(
		url,
		init = {},
		timeoutMs = upstreamTimeoutMs,
		controller = null,
	) {
		const ctrl =
			controller ||
			(typeof AbortController === "function" ? new AbortController() : null);
		const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
		try {
			return await resolveFetch()(url, {
				...init,
				redirect: "manual",
				...(ctrl ? { signal: ctrl.signal } : {}),
			});
		} finally {
			if (timer !== null) clearTimeout(timer);
		}
	}

	function cancelBody(res) {
		try {
			const body = res?.body;
			if (body) body.cancel().catch(() => {});
		} catch {
			// 丢弃不需要的响应体，只为了释放连接
		}
	}

	// 多上游并发：每个尝试独立超时，拿到第一个通过 validate 的结果后中止其余请求。
	// validate 返回 { value } 表示可用，返回 null 表示继续等别的上游。
	async function raceUpstreams(upstreams, buildUrl, init, validate, perAttemptMs) {
		const controllers = new Map();
		return new Promise((resolve) => {
			let pending = upstreams.length;
			let done = false;
			const finish = (winner) => {
				if (done) return;
				done = true;
				for (const [entry, controller] of controllers) {
					if (!winner || entry !== winner.entry) controller.abort();
				}
				resolve(winner);
			};
			if (pending === 0) {
				resolve(null);
				return;
			}
			for (const entry of upstreams) {
				const controller =
					typeof AbortController === "function" ? new AbortController() : null;
				if (controller) controllers.set(entry, controller);
				fetchUpstream(buildUrl(entry), init, perAttemptMs, controller)
					.then(async (res) => {
						if (done) {
							cancelBody(res);
							return;
						}
						const accepted = await validate(res);
						if (accepted) {
							finish({ entry, res, value: accepted.value });
						} else {
							cancelBody(res);
						}
					})
					.catch(() => null)
					.finally(() => {
						pending -= 1;
						if (pending === 0) finish(null);
					});
			}
		});
	}

	// 回源只做一件事：抓一个 prefix 的快照写进数据库，绝不把上游响应直接回给客户端
	async function refreshPrefix(prefix4, scopedEnv) {
		const upstreams = resolveUpstreams(scopedEnv, "GET", true);
		const winner = await raceUpstreams(
			upstreams,
			(entry) => `${entry.origin}/api/skipSegments/${prefix4}`,
			{ headers: { accept: "application/json" } },
			async (res) => {
				if (!res.ok) return null;
				const items = await res.json();
				return Array.isArray(items) ? { value: items } : null;
			},
			Math.min(upstreamTimeoutMs, upstreamMaxWaitMs),
		);
		if (winner) {
			await db.putPrefixSnapshot(
				SNAPSHOT_ENDPOINT,
				prefix4,
				winner.value,
				normalizeStrongEtag(winner.res.headers.get("etag")),
				now(),
			);
			lastRefresh = { at: now(), ok: true, prefix: prefix4 };
			return true;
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
			const votesMap = await db.getLocalVotesMap(uuids, {
				snapshotUpdatedAt: context.snapshot?.updatedAt || 0,
			});
			if (votesMap.size > 0) {
				output = mergeAndFilterSegments({ ...mergeArgs, votesMap });
			}
		}

		const cacheControl =
			output.length > 0 ? PUBLIC_READ_CACHE_CONTROL : "no-store";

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

	// /api/videoLabels?videoID= 比快照多出 UUID / 票数 / 时长：按 (cid, category) 关联
	// 同 prefix 的 skipSegments 快照把它们补齐，关联不到时保留空值，字段集合不变。
	async function enrichLabelSegments(videoID, entry) {
		let pool = [];
		try {
			const snapshot = await db.getPrefixSnapshot(SNAPSHOT_ENDPOINT, videoPrefix4(videoID));
			for (const video of snapshot?.items || []) {
				if (video?.videoID !== videoID || !Array.isArray(video.segments)) continue;
				pool = pool.concat(video.segments);
			}
		} catch {
			pool = [];
		}
		return (entry?.segments || []).map((label) => {
			const cid = String(label?.cid ?? "");
			const category = String(label?.category ?? "");
			const sameCid = pool.filter((seg) => String(seg?.cid ?? "") === cid);
			const match =
				sameCid.find((seg) => String(seg?.category ?? "") === category) ||
				sameCid[0] ||
				null;
			return {
				cid,
				category,
				UUID: match?.UUID ? String(match.UUID) : "",
				locked: Number(match?.locked) || 0,
				votes: Number(match?.votes) || 0,
				videoDuration: Number(match?.videoDuration) || 0,
			};
		});
	}

	async function readSupplementary({ endpoint, prefixParam, url, method }) {
		let prefix4;
		let fullPrefix = null;
		let videoID = null;

		if (prefixParam !== null) {
			if (!PREFIX_PATTERN.test(prefixParam)) {
				return {
					error: textResponse("Hash prefix does not match format requirements.", {
						status: 400,
						method,
					}),
				};
			}
			fullPrefix = prefixParam.toLowerCase();
			prefix4 = fullPrefix.slice(0, 4);
		} else {
			videoID = String(url.searchParams.get("videoID") ?? "").trim();
			if (!videoID) {
				return { error: textResponse("videoID not specified", { status: 400, method }) };
			}
			prefix4 = videoPrefix4(videoID);
		}

		const snapshot = await db.getPrefixSnapshot(endpoint, prefix4);
		const items = Array.isArray(snapshot?.items) ? snapshot.items : [];

		if (videoID === null) {
			const output = fullPrefix
				? items.filter((item) => supplementaryHashOf(item).startsWith(fullPrefix))
				: items;
			return {
				output,
				etag: `"mirror-${endpoint};${prefix4};${snapshot?.updatedAt || 0}"`,
				cacheControl: output.length > 0 ? PUBLIC_READ_CACHE_CONTROL : "no-store",
			};
		}

		const entry = items.find((item) => item?.videoID === videoID) || null;

		if (endpoint === "lockCategories") {
			// 上游行为：单视频没有锁定记录时 404 Not Found
			if (!entry) return { notFound: true };
			return {
				output: {
					reason: String(entry.reason ?? ""),
					categories: Array.isArray(entry.categories) ? entry.categories : [],
					actionTypes: Array.isArray(entry.actionTypes) ? entry.actionTypes : [],
				},
				cacheControl: "no-store",
			};
		}

		if (endpoint === "videoLabels") {
			return {
				output: entry ? await enrichLabelSegments(videoID, entry) : [],
				cacheControl: "no-store",
			};
		}

		// portVideo 没有单视频视图，快照里也只有空 prefix
		return { notFound: true };
	}

	async function serveSupplementary({ endpoint, prefixParam, url, method, request, skipCache }) {
		const result = await readSupplementary({ endpoint, prefixParam, url, method });
		if (result.error) return result.error;
		if (result.notFound) {
			return textResponse("Not Found", {
				status: 404,
				method,
				headers: { "Cache-Control": "no-store", "X-BSB-Data-Source": "local-db" },
			});
		}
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
		return jsonResponse(result.output, {
			method,
			headers: {
				"Cache-Control": skipCache ? "no-store" : result.cacheControl,
				"X-BSB-Data-Source": "local-db",
			},
		});
	}

	async function relayWrite({ request, url, method, body, scopedEnv, timeoutMs }) {
		const upstreams = resolveUpstreams(scopedEnv, method, false);
		const authorization = request.headers.get("authorization");
		const winner = await raceUpstreams(
			upstreams,
			(entry) => `${entry.origin}${url.pathname}${url.search}`,
			{
				method,
				body,
				headers: {
					"content-type":
						request.headers.get("content-type") || "application/json",
					accept: "application/json",
					...(authorization ? { authorization } : {}),
				},
			},
			async (res) => {
				if (res.status < 500) return { value: res };
				await consumeResponse(res);
				return null;
			},
			Math.min(timeoutMs ?? upstreamTimeoutMs, upstreamMaxWaitMs),
		);
		return winner ? winner.res : null;
	}

	async function consumeResponse(res) {
		try {
			await res.text();
		} catch {
			// 丢弃响应体：我们只用状态码
		}
		return res.status;
	}

	function readOnlyResponse(method) {
		return jsonResponse(
			{ ok: false, error: "mirror_read_only_offline" },
			{ status: 503, method, headers: { "Cache-Control": "no-store" } },
		);
	}

	function writeHeaders(state, upstreamStatus) {
		return {
			"Cache-Control": "no-store",
			"X-BSB-Data-Source": "local-db",
			"X-BSB-Write-Mode": writeMode,
			"X-BSB-Write-Sync": state,
			...(upstreamStatus ? { "X-BSB-Upstream-Status": String(upstreamStatus) } : {}),
		};
	}

	function decodeBodyText(body) {
		if (!body || body.byteLength === 0) return "";
		return new TextDecoder().decode(body);
	}

	// 把原始写请求存进 sync_payload，以便补同步时原样重放（不存 Authorization）
	function makeRelayPayload({ request, url, method, body }) {
		return JSON.stringify({
			path: `${url.pathname}${url.search}`,
			method,
			contentType: request.headers.get("content-type") || "application/json",
			body: decodeBodyText(body),
		});
	}

	function parseRelayPayload(raw, fallbackPath) {
		let meta = {};
		try {
			meta = JSON.parse(raw || "{}") || {};
		} catch {
			meta = {};
		}
		return {
			path:
				typeof meta.path === "string" && meta.path.startsWith("/api/")
					? meta.path
					: fallbackPath,
			method: typeof meta.method === "string" ? meta.method.toUpperCase() : "POST",
			contentType:
				typeof meta.contentType === "string" ? meta.contentType : "application/json",
			body: typeof meta.body === "string" ? meta.body : "",
		};
	}

	function parseSubmit({ url, method, body }) {
		let parsed = {};
		if (body && body.byteLength > 0) {
			try {
				parsed = JSON.parse(decodeBodyText(body));
			} catch {
				return { error: textResponse("Invalid JSON body.", { status: 400, method }) };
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
			return { error: textResponse("Invalid submission payload.", { status: 400, method }) };
		}

		const segments = [];
		for (const item of rawSegments) {
			if (!item || !Array.isArray(item.segment) || item.segment.length !== 2) {
				return { error: textResponse("Invalid segment tuple.", { status: 400, method }) };
			}
			const startTime = Number(item.segment[0]);
			const endTime = Number(item.segment[1]);
			const category = String(item.category || "").trim();
			const actionType = String(item.actionType || "skip").trim();
			if (
				!Number.isFinite(startTime) ||
				!Number.isFinite(endTime) ||
				startTime < 0 ||
				endTime <= startTime ||
				!category
			) {
				return {
					error: textResponse("Invalid segment bounds or category.", {
						status: 400,
						method,
					}),
				};
			}
			segments.push({
				startTime,
				endTime,
				category,
				actionType,
				description: String(item.description || ""),
			});
		}

		return { payload: { videoID, cid, userID, videoDuration, segments } };
	}

	function parseVote({ url, method, body }) {
		let parsed = {};
		if (body && body.byteLength > 0) {
			try {
				parsed = JSON.parse(decodeBodyText(body));
			} catch {
				parsed = {};
			}
		}
		const uuid = String(parsed.UUID || url.searchParams.get("UUID") || "").trim();
		const voteType = Number(parsed.type ?? url.searchParams.get("type"));
		if (!uuid || ![0, 1, 20].includes(voteType)) {
			return { error: textResponse("Invalid vote parameters.", { status: 400, method }) };
		}
		return { uuid, voteType };
	}

	async function commitLocalSegments({ payload, syncState, syncPayload }) {
		const prefix4 = videoPrefix4(payload.videoID);
		const timestamp = now();
		const rows = payload.segments.map((item) => ({
			uuid: generateSegmentUuid(),
			prefix: prefix4,
			videoID: payload.videoID,
			cid: payload.cid,
			category: item.category,
			actionType: item.actionType,
			startTime: item.startTime,
			endTime: item.endTime,
			videoDuration: payload.videoDuration,
			locked: 0,
			votes: 0,
			description: item.description,
			userID: payload.userID ? sha256Hex(payload.userID) : "",
			timeSubmitted: timestamp,
			syncState,
			syncPayload,
		}));
		// 整批写入：数据库异常时回滚，不会只落一半
		await db.insertLocalSegmentsBatch(rows, timestamp);
		return rows.map((row) => ({
			UUID: row.uuid,
			category: row.category,
			segment: [row.startTime, row.endTime],
		}));
	}

	async function handleSubmit({ request, url, method, body, scopedEnv }) {
		const parsedSubmit = parseSubmit({ url, method, body });
		if (parsedSubmit.error) return parsedSubmit.error;

		if (writeMode === "relay-first") {
			const relayed = await relayWrite({ request, url, method, body, scopedEnv });
			if (relayed) {
				const text = await relayed.text();
				return new Response(text, {
					status: relayed.status,
					headers: {
						"Content-Type":
							relayed.headers.get("content-type") ||
							"application/json; charset=utf-8",
						"Cache-Control": "no-store",
						...corsHeaders({ "X-BSB-Data-Source": "upstream-relay" }),
					},
				});
			}
			if (!survivalWrites) return readOnlyResponse(method);
			const created = await commitLocalSegments({
				payload: parsedSubmit.payload,
				syncState: "local",
				syncPayload: "",
			});
			return jsonResponse(created, {
				method,
				headers: { "Cache-Control": "no-store", "X-BSB-Data-Source": "local-db" },
			});
		}

		const upstreams = resolveUpstreams(scopedEnv, method, false);
		if (!survivalWrites && upstreams.length === 0) return readOnlyResponse(method);

		// 先落库：提交永远不因为上游抖动而丢失
		const created = await commitLocalSegments({
			payload: parsedSubmit.payload,
			syncState: "pending",
			syncPayload: makeRelayPayload({ request, url, method, body }),
		});
		const uuids = created.map((item) => item.UUID);

		// 再同步上游：失败只是标记 pending，不影响本次响应
		const relayed = await relayWrite({
			request,
			url,
			method,
			body,
			scopedEnv,
			timeoutMs: writeRelayTimeoutMs,
		});
		if (relayed) {
			const upstreamStatus = await consumeResponse(relayed);
			if (upstreamStatus < 500) {
				await db.markLocalSegmentsSynced(uuids, now());
				return jsonResponse(created, {
					method,
					headers: writeHeaders("synced", upstreamStatus),
				});
			}
			await db.recordLocalSegmentsSyncFailure(uuids, `upstream_${upstreamStatus}`);
			return jsonResponse(created, {
				method,
				headers: writeHeaders("pending", upstreamStatus),
			});
		}

		await db.recordLocalSegmentsSyncFailure(uuids, "upstream_unavailable");
		return jsonResponse(created, { method, headers: writeHeaders("pending") });
	}

	async function handleVote({ request, url, method, body, scopedEnv }) {
		const parsedVote = parseVote({ url, method, body });
		if (parsedVote.error) return parsedVote.error;

		if (writeMode === "relay-first") {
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
			if (!survivalWrites) return readOnlyResponse(method);
			await db.applyLocalVote(parsedVote.uuid, parsedVote.voteType);
			return textResponse("OK", {
				method,
				headers: { "Cache-Control": "no-store", "X-BSB-Data-Source": "local-db" },
			});
		}

		const upstreams = resolveUpstreams(scopedEnv, method, false);
		if (!survivalWrites && upstreams.length === 0) return readOnlyResponse(method);

		// 先落库（票数当场生效），再中继给权威上游
		await db.applyLocalVote(parsedVote.uuid, parsedVote.voteType, {
			syncState: "pending",
			syncPayload: makeRelayPayload({ request, url, method, body }),
		});

		const relayed = await relayWrite({
			request,
			url,
			method,
			body,
			scopedEnv,
			timeoutMs: writeRelayTimeoutMs,
		});
		let state = "pending";
		let upstreamStatus = 0;
		if (relayed) {
			upstreamStatus = await consumeResponse(relayed);
			if (upstreamStatus < 500) {
				await db.markLocalVoteSynced(parsedVote.uuid, now());
				state = "synced";
			} else {
				await db.recordLocalVoteSyncFailure(
					parsedVote.uuid,
					`upstream_${upstreamStatus}`,
				);
			}
		} else {
			await db.recordLocalVoteSyncFailure(parsedVote.uuid, "upstream_unavailable");
		}

		return textResponse("OK", {
			method,
			headers: writeHeaders(state, upstreamStatus),
		});
	}

	// 补同步：把 pending 队列里的写入按原始 payload 重放给上游（不带 Authorization）
	async function relayPendingWrite({ payload, upstreams, fallbackPath }) {
		const meta = parseRelayPayload(payload, fallbackPath);
		let lastError = "upstream_unavailable";
		for (const { origin } of upstreams) {
			try {
				const res = await fetchUpstream(
					`${origin}${meta.path}`,
					{
						method: meta.method,
						...(meta.body ? { body: meta.body } : {}),
						headers: {
							"content-type": meta.contentType,
							accept: "application/json",
						},
					},
					writeRelayTimeoutMs,
				);
				const status = await consumeResponse(res);
				if (status < 500) return { ok: true, status };
				lastError = `upstream_${status}`;
			} catch (err) {
				lastError = err instanceof Error ? err.message : "upstream_unavailable";
			}
		}
		return { ok: false, error: lastError };
	}

	async function flushPendingWrites(scopedEnv = env) {
		const upstreams = resolveUpstreams(scopedEnv, "POST", false);
		if (upstreams.length === 0) {
			return { upstreams: 0, segments: 0, votes: 0, attempted: 0, skipped: "no_upstream" };
		}
		const pendingSegments = await db.getPendingLocalSegments(syncBatch, syncMaxAttempts);
		const pendingVotes = await db.getPendingLocalVotes(syncBatch, syncMaxAttempts);
		let syncedSegments = 0;
		let syncedVotes = 0;

		for (const row of pendingSegments) {
			const result = await relayPendingWrite({
				payload: row.sync_payload,
				upstreams,
				fallbackPath: "/api/skipSegments",
			});
			if (result.ok) {
				await db.markLocalSegmentsSynced([row.uuid], now());
				syncedSegments += 1;
			} else {
				await db.recordLocalSegmentsSyncFailure([row.uuid], result.error);
			}
		}

		for (const row of pendingVotes) {
			const result = await relayPendingWrite({
				payload: row.sync_payload,
				upstreams,
				fallbackPath: "/api/voteOnSponsorTime",
			});
			if (result.ok) {
				await db.markLocalVoteSynced(row.uuid, now());
				syncedVotes += 1;
			} else {
				await db.recordLocalVoteSyncFailure(row.uuid, result.error);
			}
		}

		lastSyncAt = now();
		return {
			upstreams: upstreams.length,
			segments: syncedSegments,
			votes: syncedVotes,
			attempted: pendingSegments.length + pendingVotes.length,
		};
	}

	// 不阻塞响应：有 waitUntil 就交给平台，否则让它自生自灭，pending 行下次还会被捞出来
	function schedulePendingSync(scopedEnv) {
		if (writeMode !== "local-first") return;
		if (now() - lastSyncAt < syncIntervalMs) return;
		lastSyncAt = now();
		const promise = flushPendingWrites(scopedEnv).catch(() => {});
		const waitUntil = globalThis.waitUntil;
		if (typeof waitUntil === "function") {
			try {
				waitUntil.call(globalThis, promise);
				return;
			} catch {
				// 退化为普通后台任务
			}
		}
		void promise;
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
		const winner = await raceUpstreams(
			resolveUpstreams(scopedEnv, method, false),
			(entry) => `${entry.origin}${url.pathname}${url.search}`,
			{ method, headers: { accept: "application/json" } },
			async (res) => {
				if (res.status >= 500) return null;
				const text = method === "HEAD" ? null : await res.text();
				return { value: text };
			},
			Math.min(upstreamTimeoutMs, upstreamMaxWaitMs),
		);
		if (!winner) {
			return jsonResponse(
				{
					ok: false,
					error: "upstream_unavailable",
					detail: "all upstreams failed",
				},
				{
					status: 502,
					method,
					headers: { "Cache-Control": "no-store" },
				},
			);
		}
		return new Response(winner.value, {
			status: winner.res.status,
			headers: {
				"Content-Type":
					winner.res.headers.get("content-type") ||
					"application/json; charset=utf-8",
				"Cache-Control": "no-store",
				...corsHeaders({ "X-BSB-Data-Source": "upstream-relay" }),
			},
		});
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
			const winner = await raceUpstreams(
				resolveUpstreams(scopedEnv, "GET", true),
				(entry) => `${entry.origin}/api/update`,
				{ headers: { accept: "application/json" } },
				async (res) => {
					if (!res.ok) return null;
					const text = await res.text();
					const json = JSON.parse(text); // 只缓存合法 JSON
					return { value: { text, json } };
				},
				Math.min(upstreamTimeoutMs, upstreamMaxWaitMs),
			);
			if (winner) {
				const { text, json } = winner.value;
				await db.putKvCache(
					UPDATE_CACHE_KEY,
					winner.res.status,
					winner.res.headers.get("content-type") ||
						"application/json; charset=utf-8",
					text,
					winner.res.headers.get("etag"),
					now(),
				);
				return jsonResponse(json, {
					method,
					headers: {
						"Cache-Control": "public, max-age=300, s-maxage=600",
						"X-BSB-Data-Source": "local-db",
					},
				});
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
		// 顶多每个 syncIntervalSec 抽一次空，把 pending 写入补送给上游
		schedulePendingSync(scopedEnv);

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

		const supplementary = supplementaryFromPath(pathname);
		if (supplementary) {
			if (isRead) {
				return serveSupplementary({
					...supplementary,
					url,
					method,
					request,
					skipCache,
				});
			}
			return deny(pathname, method);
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

	function upstreamHealth() {
		return {
			upstreamHealthy: lastRefresh ? lastRefresh.ok : null,
			lastRefreshAt: lastRefresh ? lastRefresh.at : null,
			lastRefreshPrefix: lastRefresh ? lastRefresh.prefix : null,
		};
	}

	async function statusExtra() {
		const stats = await db.getStats();
		return {
			storage: "turso",
			...stats,
			...upstreamHealth(),
		};
	}

	return {
		ownsApi: true,
		mode,
		describe,
		statusExtra,
		upstreamHealth,
		ownApi,
		db,
		flushPendingWrites,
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
	const db =
		deps.db ||
		createMirrorDb(driver, {
			now: deps.now,
			statsCacheTtlSec:
				typeof env.BSB_STATS_CACHE_SEC === "string" && env.BSB_STATS_CACHE_SEC.trim()
					? Number(env.BSB_STATS_CACHE_SEC)
					: undefined,
		});
	return createLocalApi({
		db,
		env,
		now: deps.now,
		fetchImpl: deps.upstreamFetch,
	});
}
