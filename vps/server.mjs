import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeStrongEtag, openMirrorDb, sha256Hex, videoPrefix4 } from "./db.mjs";
import { createSyncer } from "./sync.mjs";

const MAX_BODY_BYTES = 512 * 1024;
const MAX_INFLIGHT_SWR = 64;
const PREFIX_REGEX = /^[0-9a-f]{4,32}$/i;
const BREAKER_BACKOFF_MS = [60_000, 120_000, 300_000];
const SERVER_LIST_URL =
	"https://testingcf.jsdelivr.net/gh/BilibiliSponsorBlock/server_list/data/servers.json";
const SERVER_LIST_TTL_MS = 5 * 60 * 1000;

let serverListCache = null;

const KV_CACHEABLE_PATHS = new Set([
	"/api/overview",
	"/api/communityStats",
	"/api/leaderboard",
	"/api/contentLabels/categories",
	"/api/contentLabels/list",
	"/api/contentLabels",
]);

function corsHeaders(extra = {}) {
	return {
		"Access-Control-Allow-Origin": "*",
		"Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS",
		"Access-Control-Allow-Headers":
			"*, Authorization, Content-Type, X-Ext-Version, X-SKIP-CACHE",
		"Access-Control-Max-Age": "86400",
		"X-BSB-Mirror": "bsb-vps-mirror",
		...extra,
	};
}

function sendJson(res, status, data, extraHeaders = {}, isHead = false) {
	const body = JSON.stringify(data);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
		...corsHeaders(extraHeaders),
	});
	res.end(isHead ? undefined : body);
}

function sendText(res, status, text, extraHeaders = {}, isHead = false) {
	res.writeHead(status, {
		"Content-Type": "text/plain; charset=utf-8",
		"Cache-Control": "no-store",
		...corsHeaders(extraHeaders),
	});
	res.end(isHead ? undefined : text);
}

async function getServerList() {
	const now = Date.now();
	if (serverListCache && serverListCache.expiresAt > now) {
		return serverListCache.data;
	}

	const controller =
		typeof AbortController === "function" ? new AbortController() : null;
	const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
	let payload;
	try {
		const res = await fetch(SERVER_LIST_URL, {
			headers: { accept: "application/json" },
			...(controller ? { signal: controller.signal } : {}),
		});
		if (!res.ok) {
			throw new Error(`server list returned HTTP ${res.status}`);
		}
		payload = await res.json();
	} finally {
		if (timer !== null) clearTimeout(timer);
	}

	const servers = Array.isArray(payload?.servers) ? payload.servers : [];
	const primary = servers.find(
		(s) => s?.role === "primary" && typeof s.url === "string" && s.url,
	)?.url;
	if (!primary) {
		throw new Error("server list has no primary");
	}
	const mirrors = [
		...new Set(
			servers
				.filter((s) => s?.role === "mirror" && typeof s.url === "string" && s.url)
				.map((s) => s.url),
		),
	];

	const data = { schemaVersion: 1, primary, mirrors };
	serverListCache = { expiresAt: now + SERVER_LIST_TTL_MS, data };
	return data;
}

async function readBodyBuffer(req, maxBytes = MAX_BODY_BYTES) {
	const chunks = [];
	let total = 0;
	for await (const chunk of req) {
		total += chunk.length;
		if (total > maxBytes) {
			const err = new Error("Payload too large");
			err.statusCode = 413;
			throw err;
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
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
	if (singulars.length > 0) {
		return singulars;
	}
	return null;
}

const KV_MAX_ENTRIES_DEFAULT = 5000;
// /api/contentLabels 以影片為單位（?videoID=），正常流量下不同參數的數量遠多於統計類路徑，
// 每筆回應也很小，因此預設上限較高
const KV_MAX_ENTRIES_CONTENT_LABELS_DEFAULT = 50_000;
const KV_MAX_ENTRIES_MIN = 100;

// 啟動清理每批最多刪除的筆數；計畫只排序一次，之後每批依主鍵刪除，批次之間讓出事件循環
const KV_STARTUP_PRUNE_BATCH = 10_000;

// KV 上限設定：未設定時用預設值；不是純十進位正整數（含小數、0x、5e3 等寫法）或超出安全整數範圍時用預設值，
// 低於下限時調整為下限，調整時記警告
function resolveKvLimit(name, raw, defaultValue, logger) {
	if (raw === undefined || raw === null || String(raw).trim() === "") {
		return defaultValue;
	}
	const text = String(raw).trim();
	const parsed = /^\d+$/.test(text) ? Number(text) : Number.NaN;
	if (!Number.isSafeInteger(parsed) || parsed <= 0) {
		logger.warn?.(`[kv] ${name}=${raw} is invalid; using default ${defaultValue}`);
		return defaultValue;
	}
	if (parsed < KV_MAX_ENTRIES_MIN) {
		logger.warn?.(`[kv] ${name}=${raw} is below minimum; using ${KV_MAX_ENTRIES_MIN}`);
		return KV_MAX_ENTRIES_MIN;
	}
	return parsed;
}

function generateSegmentUuid() {
	// 65 hex characters matching bsb-server's /^[a-f0-9]{65}$/ format
	return `${crypto.randomBytes(32).toString("hex")}0`;
}

export function createMirrorServer(options = {}) {
	const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || "./data");
	const dbPath = path.resolve(
		options.dbPath ||
			process.env.DB_PATH ||
			path.join(dataDir, "bsb-mirror.sqlite"),
	);
	const host = options.host ?? process.env.HOST ?? "0.0.0.0";
	const port = Number(options.port ?? process.env.PORT ?? 9876);
	const upstreamPrimary = String(
		options.upstreamPrimary ?? process.env.UPSTREAM_PRIMARY ?? "",
	)
		.trim()
		.replace(/\/+$/, "");
	const hasUpstream = Boolean(upstreamPrimary);
	const upstreamTimeoutMs = Number(
		options.upstreamTimeoutMs ?? process.env.UPSTREAM_TIMEOUT_MS ?? 5000,
	);
	const serveStrategy = String(
		options.serveStrategy || process.env.SERVE_STRATEGY || "local-first",
	).toLowerCase();
	const cacheTtlMs =
		Number(options.cacheTtlSec ?? process.env.CACHE_TTL_SEC ?? 300) * 1000;
	const kvTtlMs =
		Number(options.kvTtlSec ?? process.env.KV_TTL_SEC ?? 300) * 1000;
	const survivalWrites =
		options.survivalWrites ?? process.env.SURVIVAL_WRITES !== "false";
	const syncDumpUrl = String(
		options.syncDumpUrl ?? process.env.SYNC_DUMP_URL ?? "",
	).trim();
	const rawSyncMode = String(
		options.syncMode ?? process.env.SYNC_MODE ?? "",
	)
		.trim()
		.toLowerCase();
	const validSyncModes = new Set(["on-demand", "off", "dump", "once"]);
	const probeIntervalMs = Number(options.probeIntervalMs ?? 60_000);
	const fetchImpl = options.fetchImpl || globalThis.fetch;
	const logger = options.logger || console;

	let syncMode;
	if (!rawSyncMode) {
		syncMode = syncDumpUrl ? "dump" : "on-demand";
	} else if (validSyncModes.has(rawSyncMode)) {
		syncMode = rawSyncMode;
	} else {
		logger.warn?.(
			`[sync] Invalid SYNC_MODE='${rawSyncMode}'; falling back to 'on-demand'.`,
		);
		syncMode = "on-demand";
	}

	const rawSyncEnabled = options.syncEnabled ?? process.env.SYNC_ENABLED;
	const syncEnabledExplicitFalse =
		rawSyncEnabled === false ||
		String(rawSyncEnabled ?? "").trim().toLowerCase() === "false";
	const syncEnabled =
		!syncEnabledExplicitFalse &&
		(syncMode === "dump" || syncMode === "once");
	const legacySyncEnabledIgnored =
		hasUpstream &&
		!rawSyncMode &&
		!syncDumpUrl &&
		(options.syncEnabled === true ||
			String(process.env.SYNC_ENABLED ?? "").trim().toLowerCase() === "true");

	const kvMaxEntries = resolveKvLimit(
		"KV_MAX_ENTRIES",
		options.kvMaxEntries ?? process.env.KV_MAX_ENTRIES,
		KV_MAX_ENTRIES_DEFAULT,
		logger,
	);
	const kvPathLimits = {
		"/api/contentLabels": resolveKvLimit(
			"KV_MAX_ENTRIES_CONTENT_LABELS",
			options.kvMaxEntriesContentLabels ??
				process.env.KV_MAX_ENTRIES_CONTENT_LABELS,
			KV_MAX_ENTRIES_CONTENT_LABELS_DEFAULT,
			logger,
		),
	};
	let kvPutsSincePrune = 0;
	// 自上次清理以來有新寫入、帶查詢參數的路徑；例行清理只處理這些路徑
	const kvDirtyPaths = new Set();

	const db = openMirrorDb(dbPath);
	const startTime = Date.now();

	const breaker = {
		consecutiveFailures: 0,
		openUntil: 0,
		backoffLevel: 0,
		lastOkAt: 0,
		lastError: null,
	};

	const inflightSWR = new Map();
	const inflightPrefixFetch = new Map();

	function isUpstreamBlocked() {
		if (!hasUpstream) return true;
		return Date.now() < breaker.openUntil;
	}

	function isUpstreamHealthy() {
		if (!hasUpstream) return false;
		return !isUpstreamBlocked() && breaker.consecutiveFailures < 3;
	}

	function isSurvivalMode() {
		return !isUpstreamHealthy();
	}

	function recordUpstreamSuccess() {
		breaker.consecutiveFailures = 0;
		breaker.openUntil = 0;
		breaker.backoffLevel = 0;
		breaker.lastOkAt = Date.now();
		breaker.lastError = null;
	}

	function recordUpstreamFailure(err) {
		breaker.consecutiveFailures += 1;
		breaker.lastError = err instanceof Error ? err.message : String(err);
		if (breaker.consecutiveFailures >= 3) {
			const delay =
				BREAKER_BACKOFF_MS[
					Math.min(breaker.backoffLevel, BREAKER_BACKOFF_MS.length - 1)
				];
			breaker.openUntil = Date.now() + delay;
			breaker.backoffLevel = Math.min(
				breaker.backoffLevel + 1,
				BREAKER_BACKOFF_MS.length - 1,
			);
		}
	}

	async function fetchFromUpstream(pathnameAndSearch, init = {}) {
		if (!hasUpstream) {
			throw new Error("Upstream is not configured");
		}
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), upstreamTimeoutMs);
		if (typeof timer.unref === "function") timer.unref();
		try {
			const res = await fetchImpl(`${upstreamPrimary}${pathnameAndSearch}`, {
				...init,
				signal: controller.signal,
			});
			if (res.status >= 500) {
				const err = new Error(`Upstream returned HTTP ${res.status}`);
				err.status = res.status;
				recordUpstreamFailure(err);
			} else {
				recordUpstreamSuccess();
			}
			return res;
		} catch (err) {
			recordUpstreamFailure(err);
			throw err;
		} finally {
			clearTimeout(timer);
		}
	}

	const probeTimer = setInterval(async () => {
		if (!hasUpstream) return;
		if (!isUpstreamBlocked() && breaker.consecutiveFailures === 0) return;
		try {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), upstreamTimeoutMs);
			if (typeof timer.unref === "function") timer.unref();
			try {
				const res = await fetchImpl(`${upstreamPrimary}/api/ready`, {
					method: "GET",
					signal: controller.signal,
				});
				if (res.ok) {
					recordUpstreamSuccess();
				}
			} finally {
				clearTimeout(timer);
			}
		} catch {
			// Keep circuit open until next probe
		}
	}, probeIntervalMs);
	if (typeof probeTimer.unref === "function") probeTimer.unref();

	const syncer = createSyncer({
		db,
		upstreamOrigin: upstreamPrimary,
		mode: syncMode,
		dumpUrl: syncDumpUrl,
		ratePerSec: Number(
			options.syncRatePerSec ?? process.env.SYNC_RATE_PER_SEC ?? 2,
		),
		concurrency: Number(
			options.syncConcurrency ?? process.env.SYNC_CONCURRENCY ?? 1,
		),
		intervalHours: Number(
			options.syncIntervalHours ?? process.env.SYNC_INTERVAL_HOURS ?? 24,
		),
		syncSupplementary:
			options.syncSupplementary ?? process.env.SYNC_SUPPLEMENTARY === "true",
		minFreeDiskMb: Number(
			options.minFreeDiskMb ?? process.env.MIN_FREE_DISK_MB ?? 512,
		),
		fetchImpl,
		isUpstreamBlocked,
		onUpstreamSuccess: recordUpstreamSuccess,
		onUpstreamFailure: recordUpstreamFailure,
		logger,
	});

	async function refreshPrefixFromUpstream(endpoint, prefix4) {
		const key = `${endpoint}:${prefix4}`;
		if (inflightPrefixFetch.has(key)) {
			return inflightPrefixFetch.get(key);
		}
		const promise = (async () => {
			const existing = db.getPrefixSnapshot(endpoint, prefix4);
			const headers = { Accept: "application/json" };
			const strongEtag = normalizeStrongEtag(existing?.etag);
			if (strongEtag) headers["If-None-Match"] = strongEtag;

			const res = await fetchFromUpstream(`/api/${endpoint}/${prefix4}`, {
				method: "GET",
				headers,
			});
			const now = Date.now();
			const respEtag = res.headers.get("etag");

			if (res.status === 304 && existing) {
				db.touchPrefixSnapshot(endpoint, prefix4, respEtag, now);
				return {
					snapshot: db.getPrefixSnapshot(endpoint, prefix4),
					source: "upstream-304",
				};
			}
			if (res.status === 404) {
				db.putPrefixSnapshot(endpoint, prefix4, [], respEtag, now);
				return {
					snapshot: db.getPrefixSnapshot(endpoint, prefix4),
					source: "upstream-live",
				};
			}
			if (!res.ok) {
				throw new Error(`Upstream ${endpoint}/${prefix4} HTTP ${res.status}`);
			}
			const text = await res.text();
			db.putPrefixSnapshot(endpoint, prefix4, text, respEtag, now);
			return {
				snapshot: db.getPrefixSnapshot(endpoint, prefix4),
				source: "upstream-live",
			};
		})().finally(() => {
			inflightPrefixFetch.delete(key);
		});
		inflightPrefixFetch.set(key, promise);
		return promise;
	}

	function scheduleBackgroundRefresh(endpoint, prefix4) {
		const key = `${endpoint}:${prefix4}`;
		if (
			isUpstreamBlocked() ||
			inflightSWR.has(key) ||
			inflightSWR.size >= MAX_INFLIGHT_SWR
		) {
			return;
		}
		const task = refreshPrefixFromUpstream(endpoint, prefix4)
			.catch(() => {})
			.finally(() => {
				inflightSWR.delete(key);
			});
		inflightSWR.set(key, task);
	}

	async function resolvePrefixSnapshot(endpoint, prefix4, skipCache) {
		const existing = db.getPrefixSnapshot(endpoint, prefix4);

		if (skipCache && !isUpstreamBlocked()) {
			try {
				return await refreshPrefixFromUpstream(endpoint, prefix4);
			} catch {
				if (existing) return { snapshot: existing, source: "local-sqlite" };
				return { snapshot: { items: [], etag: null, updatedAt: 0 }, source: "local-survival" };
			}
		}

		if (serveStrategy === "upstream-first" && !isUpstreamBlocked()) {
			try {
				return await refreshPrefixFromUpstream(endpoint, prefix4);
			} catch {
				if (existing) return { snapshot: existing, source: "local-sqlite" };
				return { snapshot: { items: [], etag: null, updatedAt: 0 }, source: "local-survival" };
			}
		}

		if (existing) {
			if (Date.now() - existing.updatedAt > cacheTtlMs) {
				scheduleBackgroundRefresh(endpoint, prefix4);
			}
			return { snapshot: existing, source: "local-sqlite" };
		}

		if (!isUpstreamBlocked()) {
			try {
				return await refreshPrefixFromUpstream(endpoint, prefix4);
			} catch {
				return {
					snapshot: { items: [], etag: null, updatedAt: 0 },
					source: "local-survival",
				};
			}
		}

		return {
			snapshot: { items: [], etag: null, updatedAt: 0 },
			source: "local-survival",
		};
	}

	function mergeAndFilterSkipSegments({
		snapshotItems,
		prefix4,
		fullPrefix,
		exactVideoID,
		cid,
		categories,
		actionTypes,
	}) {
		const byVideo = new Map();
		const seenUuids = new Set();

		for (const videoEntry of snapshotItems) {
			if (!videoEntry?.videoID || !Array.isArray(videoEntry.segments)) continue;
			if (exactVideoID && videoEntry.videoID !== exactVideoID) continue;
			if (
				fullPrefix &&
				fullPrefix.length > 4 &&
				!sha256Hex(videoEntry.videoID).startsWith(fullPrefix)
			) {
				continue;
			}
			const list = [];
			for (const seg of videoEntry.segments) {
				if (seg?.UUID) seenUuids.add(seg.UUID);
				list.push({ ...seg });
			}
			byVideo.set(videoEntry.videoID, list);
		}

		const localRows = exactVideoID
			? db.getLocalSegmentsByVideo(exactVideoID)
			: db.getLocalSegmentsByPrefix(prefix4);
		for (const row of localRows) {
			if (
				fullPrefix &&
				fullPrefix.length > 4 &&
				!sha256Hex(row.video_id).startsWith(fullPrefix)
			) {
				continue;
			}
			if (seenUuids.has(row.uuid)) continue;
			seenUuids.add(row.uuid);
			let list = byVideo.get(row.video_id);
			if (!list) {
				list = [];
				byVideo.set(row.video_id, list);
			}
			list.push({
				cid: row.cid,
				category: row.category,
				actionType: row.action_type,
				segment: [row.start_time, row.end_time],
				UUID: row.uuid,
				videoDuration: row.video_duration,
				locked: row.locked,
				votes: row.votes,
				description: row.description,
			});
		}

		const votesMap = db.getLocalVotesMap([...seenUuids]);
		const output = [];

		for (const [videoID, segs] of byVideo.entries()) {
			const filtered = [];
			for (const seg of segs) {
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

	async function handleSkipSegmentsGet(req, res, url, prefixParam, isHead) {
		const skipCache = ["1", "true"].includes(
			String(req.headers["x-skip-cache"] || "").toLowerCase(),
		);
		let categories = null;
		let actionTypes = null;
		try {
			categories = parseArrayParam(url.searchParams, "category", "categories");
			actionTypes = parseArrayParam(
				url.searchParams,
				"actionType",
				"actionTypes",
			);
		} catch {
			return sendText(res, 400, "Invalid query parameter format.", {}, isHead);
		}

		if (prefixParam !== null) {
			if (!PREFIX_REGEX.test(prefixParam)) {
				return sendText(
					res,
					400,
					"Hash prefix does not match format requirements.",
					{},
					isHead,
				);
			}
			const fullPrefix = prefixParam.toLowerCase();
			const prefix4 = fullPrefix.slice(0, 4);
			const { snapshot, source } = await resolvePrefixSnapshot(
				"skipSegments",
				prefix4,
				skipCache,
			);
			const localRev = db.getMeta("local_revision", "0");
			const etag = `"mirror-skipSegments;${prefix4};${snapshot.updatedAt};${localRev}"`;

			if (!skipCache && req.headers["if-none-match"] === etag) {
				res.writeHead(304, {
					ETag: etag,
					"Cache-Control": "no-cache",
					...corsHeaders({ "X-BSB-Data-Source": source }),
				});
				res.end();
				return;
			}

			const output = mergeAndFilterSkipSegments({
				snapshotItems: snapshot.items,
				prefix4,
				fullPrefix,
				cid: null,
				categories,
				actionTypes,
			});

			res.writeHead(200, {
				"Content-Type": "application/json; charset=utf-8",
				"Cache-Control": skipCache ? "no-store" : "no-cache",
				ETag: etag,
				...corsHeaders({ "X-BSB-Data-Source": source }),
			});
			res.end(isHead ? undefined : JSON.stringify(output));
			return;
		}

		const videoID = url.searchParams.get("videoID");
		if (!videoID) {
			return sendText(res, 400, "videoID not specified", {}, isHead);
		}
		const cid = url.searchParams.get("cid") || null;
		const prefix4 = videoPrefix4(videoID);
		const { snapshot, source } = await resolvePrefixSnapshot(
			"skipSegments",
			prefix4,
			skipCache,
		);
		const output = mergeAndFilterSkipSegments({
			snapshotItems: snapshot.items,
			prefix4,
			fullPrefix: null,
			exactVideoID: videoID,
			cid,
			categories,
			actionTypes,
		});
		const segments = output[0]?.segments || [];
		return sendJson(
			res,
			200,
			segments,
			{ "X-BSB-Data-Source": source },
			isHead,
		);
	}

	async function handleSecondaryPrefixGet(
		req,
		res,
		url,
		endpoint,
		prefixParam,
		isHead,
	) {
		const skipCache = ["1", "true"].includes(
			String(req.headers["x-skip-cache"] || "").toLowerCase(),
		);
		let actionTypes = null;
		if (endpoint === "lockCategories") {
			try {
				actionTypes =
					parseArrayParam(url.searchParams, "actionType", "actionTypes") || [
						"skip",
						"mute",
					];
			} catch {
				return sendText(res, 400, "Invalid actionTypes parameter.", {}, isHead);
			}
		}

		if (prefixParam !== null) {
			if (!PREFIX_REGEX.test(prefixParam)) {
				return sendText(
					res,
					400,
					"Hash prefix does not match format requirements.",
					{},
					isHead,
				);
			}
			const fullPrefix = prefixParam.toLowerCase();
			const prefix4 = fullPrefix.slice(0, 4);
			const { snapshot, source } = await resolvePrefixSnapshot(
				endpoint,
				prefix4,
				skipCache,
			);
			const filtered = snapshot.items.filter((item) => {
				const vid = item?.videoID || item?.bvID;
				if (!vid) return false;
				if (fullPrefix.length > 4 && !sha256Hex(vid).startsWith(fullPrefix)) {
					return false;
				}
				if (
					endpoint === "lockCategories" &&
					Array.isArray(item.actionTypes) &&
					actionTypes
				) {
					return item.actionTypes.some((a) => actionTypes.includes(a));
				}
				return true;
			});
			return sendJson(
				res,
				200,
				filtered,
				{ "X-BSB-Data-Source": source },
				isHead,
			);
		}

		const videoID = url.searchParams.get("videoID");
		if (!videoID) {
			return sendText(res, 400, "videoID not specified", {}, isHead);
		}
		const prefix4 = videoPrefix4(videoID);
		const { snapshot, source } = await resolvePrefixSnapshot(
			endpoint,
			prefix4,
			skipCache,
		);
		const cid = url.searchParams.get("cid") || null;

		if (endpoint === "videoLabels") {
			const match = snapshot.items.find((item) => item?.videoID === videoID);
			return sendJson(
				res,
				200,
				match?.segments || [],
				{ "X-BSB-Data-Source": source },
				isHead,
			);
		}
		if (endpoint === "lockCategories") {
			const match = snapshot.items.find((item) => item?.videoID === videoID);
			if (!match || !Array.isArray(match.categories) || match.categories.length === 0) {
				return sendText(res, 404, "Not Found", { "X-BSB-Data-Source": source }, isHead);
			}
			return sendJson(
				res,
				200,
				{
					reason: match.reason || "",
					categories: match.categories,
					actionTypes,
				},
				{ "X-BSB-Data-Source": source },
				isHead,
			);
		}
		if (endpoint === "portVideo") {
			const match = snapshot.items.find(
				(item) =>
					(item?.bvID === videoID || item?.videoID === videoID) &&
					(!cid || String(item.cid) === String(cid)),
			);
			if (!match) {
				return sendText(res, 404, "Not Found", { "X-BSB-Data-Source": source }, isHead);
			}
			return sendJson(res, 200, match, { "X-BSB-Data-Source": source }, isHead);
		}
	}

	async function handleKvGet(req, res, url, isHead) {
		const key = `${url.pathname}${url.search}`;
		const cached = db.getKvCache(key);

		const shouldTryUpstream =
			!isUpstreamBlocked() &&
			(serveStrategy === "upstream-first" ||
				!cached ||
				Date.now() - cached.updatedAt > kvTtlMs);

		if (shouldTryUpstream) {
			try {
				const headers = { Accept: "application/json" };
				if (cached?.etag) headers["If-None-Match"] = cached.etag;
				const upstreamRes = await fetchFromUpstream(key, {
					method: "GET",
					headers,
				});
				if (upstreamRes.status === 304 && cached) {
					db.putKvCache(
						key,
						cached.status,
						cached.contentType,
						cached.body,
						upstreamRes.headers.get("etag") || cached.etag,
						Date.now(),
					);
					res.writeHead(cached.status, {
						"Content-Type": cached.contentType,
						"Cache-Control": "public, max-age=60",
						...corsHeaders({ "X-BSB-Data-Source": "local-kv-304" }),
					});
					res.end(isHead ? undefined : cached.body);
					return;
				}
				if (upstreamRes.ok) {
					const buf = Buffer.from(await upstreamRes.arrayBuffer());
					const contentType =
						upstreamRes.headers.get("content-type") ||
						"application/json; charset=utf-8";
					db.putKvCache(
						key,
						upstreamRes.status,
						contentType,
						buf,
						upstreamRes.headers.get("etag"),
						Date.now(),
					);
					res.writeHead(upstreamRes.status, {
						"Content-Type": contentType,
						"Cache-Control": "public, max-age=60",
						...corsHeaders({ "X-BSB-Data-Source": "upstream-live" }),
					});
					res.end(isHead ? undefined : buf);
					// 回應送出後再清理；清理失敗只記日誌，不影響本次請求
					if (url.search) kvDirtyPaths.add(url.pathname);
					kvPutsSincePrune += 1;
					if (kvPutsSincePrune >= 100) {
						kvPutsSincePrune = 0;
						for (const p of kvDirtyPaths) {
							try {
								db.pruneKvPath(p, kvPathLimits[p] ?? kvMaxEntries);
							} catch (err) {
								logger.warn?.(`[kv] pruneKvPath failed: ${err?.message || err}`);
							}
						}
						kvDirtyPaths.clear();
					}
					return;
				}
			} catch {
				// Fall back to cached KV below
			}
		}

		if (cached) {
			res.writeHead(cached.status, {
				"Content-Type": cached.contentType,
				"Cache-Control": "public, max-age=30",
				...corsHeaders({ "X-BSB-Data-Source": "local-kv-fallback" }),
			});
			res.end(isHead ? undefined : cached.body);
			return;
		}

		return sendJson(
			res,
			503,
			{ ok: false, error: "upstream_unavailable_no_cache" },
			{ "X-BSB-Data-Source": "local-survival" },
			isHead,
		);
	}

	async function proxyUpstreamRequest(req, res, url, method, bodyBuf, isHead) {
		const forwardHeaders = {};
		for (const name of [
			"accept",
			"accept-language",
			"authorization",
			"content-type",
			"user-agent",
			"x-ext-version",
		]) {
			if (req.headers[name]) forwardHeaders[name] = String(req.headers[name]);
		}
		const upstreamRes = await fetchFromUpstream(`${url.pathname}${url.search}`, {
			method,
			headers: forwardHeaders,
			body:
				method === "GET" || method === "HEAD" || bodyBuf.length === 0
					? undefined
					: bodyBuf,
		});
		if (upstreamRes.status >= 500) {
			throw new Error(`Upstream HTTP ${upstreamRes.status}`);
		}
		const respBuf = Buffer.from(await upstreamRes.arrayBuffer());
		const contentType =
			upstreamRes.headers.get("content-type") || "application/json; charset=utf-8";
		res.writeHead(upstreamRes.status, {
			"Content-Type": contentType,
			"Cache-Control": "no-store",
			...corsHeaders({ "X-BSB-Data-Source": "upstream-proxy" }),
		});
		res.end(isHead ? undefined : respBuf);
		return upstreamRes.status;
	}

	async function handlePostSkipSegments(req, res, url, bodyBuf) {
		if (!isUpstreamBlocked()) {
			try {
				const status = await proxyUpstreamRequest(req, res, url, "POST", bodyBuf, false);
				if (status >= 200 && status < 300) {
					try {
						const parsed = bodyBuf.length > 0 ? JSON.parse(bodyBuf.toString("utf8")) : {};
						const vid = parsed.videoID || url.searchParams.get("videoID");
						if (vid) {
							scheduleBackgroundRefresh("skipSegments", videoPrefix4(vid));
						}
					} catch {
						// ignore
					}
				}
				return;
			} catch {
				// Fall through to survival writes
			}
		}

		if (!survivalWrites) {
			return sendJson(res, 503, {
				ok: false,
				error: "mirror_read_only_offline",
			});
		}

		let body = {};
		if (bodyBuf.length > 0) {
			try {
				body = JSON.parse(bodyBuf.toString("utf8"));
			} catch {
				return sendText(res, 400, "Invalid JSON body.");
			}
		}

		const videoID = String(body.videoID || url.searchParams.get("videoID") || "").trim();
		const cid = String(body.cid || url.searchParams.get("cid") || "");
		const userID = String(body.userID || url.searchParams.get("userID") || "");
		const videoDuration =
			Number(body.videoDuration ?? url.searchParams.get("videoDuration") ?? 0) || 0;

		let rawSegments = Array.isArray(body.segments) ? body.segments : null;
		if (!rawSegments && url.searchParams.has("startTime") && url.searchParams.has("endTime")) {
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
			return sendText(res, 400, "Invalid submission payload.");
		}

		const prefix4 = videoPrefix4(videoID);
		const rows = [];
		for (const item of rawSegments) {
			if (!item || !Array.isArray(item.segment) || item.segment.length !== 2) {
				return sendText(res, 400, "Invalid segment tuple.");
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
				return sendText(res, 400, "Invalid segment bounds or category.");
			}

			rows.push({
				uuid: generateSegmentUuid(),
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
				timeSubmitted: Date.now(),
			});
		}

		// 全部校验通过后再一次性落库：任何异常都不会留下半截写入
		const inserted = db.insertLocalSegmentsBatch(rows);
		return sendJson(
			res,
			200,
			inserted.map((row) => ({
				UUID: row.uuid,
				category: row.category,
				segment: [row.startTime, row.endTime],
			})),
			{ "X-BSB-Data-Source": "local-survival" },
		);
	}

	async function handleVote(req, res, url, method, bodyBuf, isHead) {
		if (!isUpstreamBlocked()) {
			try {
				await proxyUpstreamRequest(req, res, url, method, bodyBuf, isHead);
				return;
			} catch {
				// Fall through to survival vote
			}
		}

		if (!survivalWrites) {
			return sendJson(
				res,
				503,
				{ ok: false, error: "mirror_read_only_offline" },
				{},
				isHead,
			);
		}

		let body = {};
		if (bodyBuf.length > 0) {
			try {
				body = JSON.parse(bodyBuf.toString("utf8"));
			} catch {
				body = {};
			}
		}
		const uuid = String(body.UUID || url.searchParams.get("UUID") || "").trim();
		const voteType = Number(body.type ?? url.searchParams.get("type"));
		if (!uuid || ![0, 1, 20].includes(voteType)) {
			return sendText(res, 400, "Invalid vote parameters.", {}, isHead);
		}

		db.applyLocalVote(uuid, voteType);
		return sendText(
			res,
			200,
			"OK",
			{ "X-BSB-Data-Source": "local-survival" },
			isHead,
		);
	}

	async function handleViewed(req, res, url, method, bodyBuf, isHead) {
		if (!isUpstreamBlocked()) {
			try {
				await proxyUpstreamRequest(req, res, url, method, bodyBuf, isHead);
				return;
			} catch {
				// Best-effort telemetry in survival mode
			}
		}
		return sendText(
			res,
			200,
			"OK",
			{ "X-BSB-Data-Source": "local-survival" },
			isHead,
		);
	}

	function buildStatusPayload() {
		const stats = db.getStats();
		const mem = process.memoryUsage();
		const skipCount = stats.endpoints.skipSegments?.prefixes || 0;
		return {
			uptime: process.uptime(),
			role: "mirror",
			db: 47,
			startTime,
			loadavg: os.loadavg().slice(1),
			hostname: os.hostname(),
			upstreamConfigured: hasUpstream,
			upstreamPrimary: upstreamPrimary || null,
			upstreamHealthy: isUpstreamHealthy(),
			survivalMode: isSurvivalMode(),
			serveStrategy,
			survivalWrites,
			circuitBreaker: { ...breaker },
			sync: {
				mode: syncMode,
				skipSegmentsSynced: skipCount,
				skipSegmentsTotal: 65536,
				skipSegmentsCoveragePct: Number(((skipCount / 65536) * 100).toFixed(2)),
				videoLabelsSynced: stats.endpoints.videoLabels?.prefixes || 0,
				lockCategoriesSynced: stats.endpoints.lockCategories?.prefixes || 0,
				portVideoSynced: stats.endpoints.portVideo?.prefixes || 0,
				sync200Count: Number(stats.meta.sync_200_count || 0),
				sync304Count: Number(stats.meta.sync_304_count || 0),
				lastFullSyncAt: stats.meta.last_full_sync_at
					? Number(stats.meta.last_full_sync_at)
					: null,
				lastDumpSyncAt: stats.meta.last_dump_sync_at
					? Number(stats.meta.last_dump_sync_at)
					: null,
				worker: syncer.getStatus(),
			},
			localSegments: stats.localSegments,
			kvEntries: stats.kvEntries,
			memoryRssMB: Number((mem.rss / (1024 * 1024)).toFixed(2)),
			dbSizeMB: Number((stats.dbBytes / (1024 * 1024)).toFixed(2)),
			walSizeMB: Number((stats.walBytes / (1024 * 1024)).toFixed(2)),
		};
	}

	async function handleRequest(req, res) {
		const method = (req.method || "GET").toUpperCase();
		const isHead = method === "HEAD";

		if (method === "OPTIONS") {
			res.writeHead(204, corsHeaders());
			res.end();
			return;
		}

		const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
		const pathname = url.pathname;

		if ((method === "GET" || isHead) && pathname === "/api/ready") {
			if (db.healthCheck()) {
				return sendText(
					res,
					200,
					"OK",
					{ "X-BSB-Data-Source": "local-sqlite" },
					isHead,
				);
			}
			return sendText(res, 503, "DB unavailable", {}, isHead);
		}

		if ((method === "GET" || isHead) && pathname === "/api/servers.json") {
			res.writeHead(302, {
				Location: "/api/servers",
				...corsHeaders(),
			});
			res.end();
			return;
		}

		if ((method === "GET" || isHead) && pathname === "/api/servers") {
			try {
				const data = await getServerList();
				return sendJson(
					res,
					200,
					data,
					{
						"Cache-Control":
							"public, max-age=300, s-maxage=300, stale-if-error=86400",
						"X-BSB-Data-Source": "server-list",
					},
					isHead,
				);
			} catch (err) {
				return sendJson(
					res,
					502,
					{
						ok: false,
						error: "server_list_unavailable",
						detail: err instanceof Error ? err.message : "unknown_error",
					},
					{},
					isHead,
				);
			}
		}

		if ((method === "GET" || isHead) && pathname === "/api/capabilities") {
			const survival = isSurvivalMode();
			return sendJson(
				res,
				200,
				{
					apiVersion: 1,
					role: "mirror",
					readOnly: survival && !survivalWrites,
					writePolicy: survival
						? survivalWrites
							? "local-survival"
							: "disabled"
						: "upstream-proxy",
					dataSource: hasUpstream ? "mirror" : "local",
					upstreamConfigured: hasUpstream,
					upstreamHealthy: !survival,
					survivalMode: survival,
					cidReplacement: {
						reporting: false,
						endpoint: "/api/cidReplacement",
						requiresVIP: true,
						singlePartOnly: true,
					},
					contentLabels: {
						enabled: true,
						categoriesEndpoint: "/api/contentLabels/categories",
						labelEndpoint: "/api/contentLabels",
						feedEndpoint: "/api/contentLabels/list",
						voteEndpoint: "/api/contentLabels/vote",
					},
				},
				{ "X-BSB-Data-Source": "mirror-capabilities" },
				isHead,
			);
		}

		if (
			(method === "GET" || isHead) &&
			(pathname === "/api/status" || pathname.startsWith("/api/status/"))
		) {
			const statusObj = buildStatusPayload();
			const field = pathname.slice("/api/status/".length);
			if (field && Object.prototype.hasOwnProperty.call(statusObj, field)) {
				const value = statusObj[field];
				if (field === "uptime") {
					return sendText(
						res,
						200,
						Number(value).toFixed(3),
						{ "X-BSB-Data-Source": "mirror-status" },
						isHead,
					);
				}
				if (value === null || typeof value !== "object") {
					return sendText(
						res,
						200,
						JSON.stringify(value),
						{ "X-BSB-Data-Source": "mirror-status" },
						isHead,
					);
				}
				return sendJson(
					res,
					200,
					value,
					{ "X-BSB-Data-Source": "mirror-status" },
					isHead,
				);
			}
			return sendJson(
				res,
				200,
				statusObj,
				{ "X-BSB-Data-Source": "mirror-status" },
				isHead,
			);
		}

		if (
			(method === "GET" || isHead) &&
			(pathname === "/" || pathname === "/mirror" || pathname === "/mirror/")
		) {
			return sendJson(
				res,
				200,
				{
					service: "BilibiliSponsorBlock Standalone VPS Mirror",
					...buildStatusPayload(),
				},
				{ "X-BSB-Data-Source": "mirror-status" },
				isHead,
			);
		}

		if (method === "GET" || isHead) {
			if (pathname === "/api/skipSegments") {
				return handleSkipSegmentsGet(req, res, url, null, isHead);
			}
			if (pathname.startsWith("/api/skipSegments/")) {
				return handleSkipSegmentsGet(
					req,
					res,
					url,
					pathname.slice("/api/skipSegments/".length),
					isHead,
				);
			}

			for (const ep of ["videoLabels", "lockCategories", "portVideo"]) {
				if (pathname === `/api/${ep}`) {
					return handleSecondaryPrefixGet(req, res, url, ep, null, isHead);
				}
				if (pathname.startsWith(`/api/${ep}/`)) {
					return handleSecondaryPrefixGet(
						req,
						res,
						url,
						ep,
						pathname.slice(`/api/${ep}/`.length),
						isHead,
					);
				}
			}

			if (KV_CACHEABLE_PATHS.has(pathname)) {
				return handleKvGet(req, res, url, isHead);
			}
		}

		let bodyBuf = Buffer.alloc(0);
		if (method !== "GET" && method !== "HEAD") {
			try {
				bodyBuf = await readBodyBuffer(req);
			} catch (err) {
				return sendText(
					res,
					err.statusCode || 413,
					err.message || "Payload too large",
				);
			}
		}

		if (method === "POST" && pathname === "/api/skipSegments") {
			return handlePostSkipSegments(req, res, url, bodyBuf);
		}

		if (
			(method === "GET" || method === "POST") &&
			pathname === "/api/voteOnSponsorTime"
		) {
			return handleVote(req, res, url, method, bodyBuf, isHead);
		}

		if (
			(method === "GET" || method === "POST") &&
			pathname === "/api/viewedVideoSponsorTime"
		) {
			return handleViewed(req, res, url, method, bodyBuf, isHead);
		}

		if (!isUpstreamBlocked()) {
			try {
				await proxyUpstreamRequest(req, res, url, method, bodyBuf, isHead);
				return;
			} catch {
				// Fall through to offline fallback
			}
		}

		if ((method === "GET" || isHead) && pathname === "/api/segmentInfo") {
			let uuids = [];
			try {
				if (url.searchParams.has("UUIDs")) {
					uuids = JSON.parse(url.searchParams.get("UUIDs"));
				} else {
					uuids = url.searchParams.getAll("UUID");
				}
			} catch {
				return sendText(res, 400, "Invalid UUIDs parameter.", {}, isHead);
			}
			const found = uuids
				.map((u) => db.getLocalSegmentByUuid(u))
				.filter(Boolean)
				.map((row) => ({
					videoID: row.video_id,
					cid: row.cid,
					startTime: row.start_time,
					endTime: row.end_time,
					votes: row.votes,
					locked: row.locked,
					UUID: row.uuid,
					userID: row.user_id,
					timeSubmitted: row.time_submitted,
					category: row.category,
					actionType: row.action_type,
					videoDuration: row.video_duration,
					description: row.description,
				}));
			if (found.length > 0) {
				return sendJson(
					res,
					200,
					found,
					{ "X-BSB-Data-Source": "local-survival" },
					isHead,
				);
			}
		}

		return sendJson(
			res,
			503,
			{
				ok: false,
				error: "upstream_offline",
				survivalMode: true,
			},
			{ "X-BSB-Data-Source": "local-survival" },
			isHead,
		);
	}

	const server = http.createServer((req, res) => {
		handleRequest(req, res).catch((err) => {
			logger.error?.(`[server] Unhandled error: ${err?.stack || err}`);
			if (!res.headersSent) {
				sendJson(res, 500, { ok: false, error: "internal_error" });
			} else {
				res.end();
			}
		});
	});

	server.keepAliveTimeout = 65_000;
	server.headersTimeout = 66_000;

	let closing = false;
	let startupPrune = Promise.resolve(0);

	// 啟動後在背景分批清理，處理舊版本或上限調小後已累積的快取；
	// 不阻塞監聽與就緒檢查，關閉時中止
	async function pruneKvCacheOnStartup() {
		let total = 0;
		try {
			await new Promise((resolve) => setImmediate(resolve));
			if (closing) return 0;
			// 只排序一次；之後每批依主鍵刪除，不再重新排序整張表
			if (db.planKvPrune(kvMaxEntries, kvPathLimits) > 0) {
				while (!closing) {
					const { removed, done } = db.runKvPrunePlan(KV_STARTUP_PRUNE_BATCH);
					total += removed;
					if (done) break;
					await new Promise((resolve) => setImmediate(resolve));
				}
			}
		} catch (err) {
			logger.warn?.(`[kv] startup prune failed: ${err?.message || err}`);
		}
		if (total > 0) {
			logger.info?.(`[kv] pruned ${total} cached entries on startup`);
		}
		return total;
	}

	async function start() {
		await new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(port, host, () => {
				server.off("error", reject);
				resolve();
			});
		});
		if (
			syncEnabled &&
			((syncMode === "dump" && syncDumpUrl) ||
				(syncMode === "once" && hasUpstream))
		) {
			syncer.start();
		} else if (!hasUpstream && syncMode !== "dump") {
			logger.info?.(
				"[bsb-mirror] No UPSTREAM_PRIMARY configured; running in standalone local-only mode.",
			);
		} else if (legacySyncEnabledIgnored) {
			logger.info?.(
				"[bsb-mirror] Periodic 65,536-prefix full crawl is disabled by default (ignoring legacy SYNC_ENABLED=true without SYNC_MODE); serving via on-demand read-through + SWR.",
			);
		} else if (hasUpstream) {
			logger.info?.(
				`[bsb-mirror] Sync mode is '${syncMode}'; serving via on-demand read-through + SWR caching (no periodic full crawl).`,
			);
		}
		startupPrune = pruneKvCacheOnStartup();
		return server.address();
	}

	async function close() {
		closing = true;
		await startupPrune;
		clearInterval(probeTimer);
		await syncer.stop();
		await new Promise((resolve) => {
			server.close(() => resolve());
		});
		db.close();
	}

	return {
		server,
		db,
		syncer,
		start,
		close,
		waitForStartupPrune: () => startupPrune,
		getState: () => ({
			isUpstreamHealthy: isUpstreamHealthy(),
			isSurvivalMode: isSurvivalMode(),
			breaker: { ...breaker },
		}),
	};
}

const isCliEntry =
	process.argv[1] &&
	import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isCliEntry) {
	const instance = createMirrorServer();
	const addr = await instance.start();
	console.log(
		`[bsb-mirror] Listening on http://${addr.address}:${addr.port} (db=${instance.db.dbPath})`,
	);

	let shuttingDown = false;
	const shutdown = async (signal) => {
		if (shuttingDown) return;
		shuttingDown = true;
		console.log(`[bsb-mirror] Received ${signal}, shutting down...`);
		await instance.close();
		process.exit(0);
	};
	process.on("SIGINT", () => shutdown("SIGINT"));
	process.on("SIGTERM", () => shutdown("SIGTERM"));
}
