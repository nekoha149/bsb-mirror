// BilibiliSponsorBlock EdgeOne Edge Mirror Proxy
// 查詢介面於 EdgeOne 邊緣節點短時快取以降低延遲，支援多上游故障切換。
// 不內建任何預設上游網域，所有上游均須由部署者透過環境變數自行指定。

const DEFAULT_MULTI_CACHEABLE_TIMEOUT_MS = 3000;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 5000;
const DEFAULT_UPSTREAM_MAX_WAIT_MS = 5000;
// 唯讀端點邊緣快取時間（秒）。分段資料變動不頻繁，20 分鐘換取命中率；
// 可用 BSB_EDGE_CACHE_TTL_SEC 覆寫，設 0 停用 Cache API 快取。
const DEFAULT_EDGE_CACHE_TTL_SEC = 1200;
const EDGE_CACHE_NAMESPACE = "bsb-mirror-v1";
const MAX_EDGE_CACHE_TTL_SEC = 3600;

const SERVER_LIST_URL =
	"https://testingcf.jsdelivr.net/gh/BilibiliSponsorBlock/server_list/data/servers.json";
const SERVER_LIST_TTL_MS = 5 * 60 * 1000;
const PROCESS_STARTED_AT = Date.now();

let serverListCache = null;

// 唯讀且適合短時邊緣快取的 API 路徑前綴（/api/update 為版本檢查，保持 no-store）
const CACHEABLE_PREFIXES = [
	"/api/skipSegments",
	"/api/lockCategories",
	"/api/getLockCategories",
	"/api/videoLabels",
	"/api/getVideoLabel",
	"/api/segmentInfo",
	"/api/searchSegments",
	"/api/portVideo",
	"/api/contentLabels",
	"/api/overview",
	"/api/communityStats",
	"/api/leaderboard",
];

const FORWARDED_REQUEST_HEADERS = [
	"accept",
	"accept-language",
	"authorization",
	"content-type",
	"if-none-match",
	"if-modified-since",
	"user-agent",
	"x-ext-version",
	"x-skip-cache",
];

const STRIPPED_RESPONSE_HEADERS = new Set([
	"alt-svc",
	"cf-cache-status",
	"cf-ray",
	"connection",
	"content-encoding",
	"content-length",
	"keep-alive",
	"nel",
	"report-to",
	"server",
	"transfer-encoding",
]);

function normalizeOrigin(raw) {
	if (typeof raw !== "string") return "";
	return raw.trim().replace(/\/+$/, "");
}

function getEnv(env, key, fallback = "") {
	const raw = env?.[key] ?? globalThis[key];
	const normalized = normalizeOrigin(raw);
	return normalized || fallback;
}

function getRawEnv(env, key, fallback = "") {
	const raw = env?.[key] ?? globalThis[key];
	return typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
}

function isCacheableRead(method, pathname) {
	if (method !== "GET" && method !== "HEAD") return false;
	return CACHEABLE_PREFIXES.some(
		(prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
	);
}

function hasSkipCacheHeader(request) {
	const val = request.headers.get("x-skip-cache");
	if (!val) return false;
	const normalized = val.trim().toLowerCase();
	return normalized === "1" || normalized === "true";
}

function getEdgeCacheTtlSec(env) {
	const raw = getRawEnv(env, "BSB_EDGE_CACHE_TTL_SEC", "");
	if (raw) {
		const parsed = Number(raw);
		if (Number.isFinite(parsed) && parsed >= 0)
			return Math.min(Math.floor(parsed), MAX_EDGE_CACHE_TTL_SEC);
	}
	return DEFAULT_EDGE_CACHE_TTL_SEC;
}

// EdgeOne 的函式回應不會只靠 s-maxage 進站點快取，必須顯式用 Cache API。
// 用非 default 命名空間走「邊緣函式獨立快取」，否則 put 會被拒（forbidden cdn cache）。
async function openEdgeCache() {
	try {
		if (typeof caches === "undefined" || !caches?.open) return null;
		return await caches.open(EDGE_CACHE_NAMESPACE);
	} catch {
		return null;
	}
}

// 規範化快取鍵：參數排序，避免同一查詢因參數順序不同打散快取。
function buildCacheKey(url) {
	const params = [...url.searchParams.entries()].sort(([a], [b]) =>
		a < b ? -1 : a > b ? 1 : 0,
	);
	const search = params.length
		? `?${new URLSearchParams(params).toString()}`
		: "";
	return new Request(`${url.origin}${url.pathname}${search}`, {
		method: "GET",
	});
}

function corsHeaders(extra = {}) {
	return {
		"Access-Control-Allow-Origin": "*",
		"Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS",
		"Access-Control-Allow-Headers":
			"*, Authorization, Content-Type, X-Ext-Version, X-SKIP-CACHE",
		"Access-Control-Max-Age": "86400",
		"X-BSB-Mirror": "bsb-edgeone-mirror",
		...extra,
	};
}

async function getServerList() {
	const now = Date.now();
	if (serverListCache && serverListCache.expiresAt > now) {
		return serverListCache.data;
	}

	const controller =
		typeof AbortController === "function" ? new AbortController() : null;
	const timer = controller
		? setTimeout(() => controller.abort(), DEFAULT_UPSTREAM_TIMEOUT_MS)
		: null;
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

function serverListResponse(data, method) {
	const headers = new Headers({
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control":
			"public, max-age=300, s-maxage=300, stale-if-error=86400",
		...corsHeaders(),
	});
	return new Response(method === "HEAD" ? null : JSON.stringify(data), {
		status: 200,
		headers,
	});
}

export function resolveUpstreams(env, method = "GET", isHashRead = false) {
	const customList = getRawEnv(env, "BSB_UPSTREAMS", "");
	if (customList) {
		const seen = new Set();
		const list = [];
		for (const item of customList.split(",")) {
			const origin = normalizeOrigin(item);
			if (!origin || seen.has(origin)) continue;
			seen.add(origin);
			list.push({ label: `upstream-${list.length + 1}`, origin });
		}
		if (list.length > 0) return list;
	}

	const primary = getEnv(env, "BSB_PRIMARY_ORIGIN", "");
	const vps = getEnv(env, "BSB_VPS_ORIGIN", "");
	const fallback = getEnv(env, "BSB_FALLBACK_ORIGIN", "");
	const mode = getRawEnv(env, "BSB_MIRROR_MODE", "primary-first").toLowerCase();
	const writePrimaryFirst =
		getRawEnv(env, "BSB_WRITE_PRIMARY_FIRST", "true").toLowerCase() !== "false";

	const upperMethod = String(method || "GET").toUpperCase();
	const isRead = isHashRead || upperMethod === "GET" || upperMethod === "HEAD";

	let candidates;
	if (mode === "vps-first" && (isRead || !writePrimaryFirst)) {
		candidates = [
			{ label: "vps", origin: vps },
			{ label: "primary", origin: primary },
			{ label: "fallback", origin: fallback },
		];
	} else {
		candidates = [
			{ label: "primary", origin: primary },
			{ label: "vps", origin: vps },
			{ label: "fallback", origin: fallback },
		];
	}

	const seen = new Set();
	const result = [];
	for (const entry of candidates) {
		if (!entry.origin || seen.has(entry.origin)) continue;
		seen.add(entry.origin);
		result.push(entry);
	}
	return result;
}

function getUpstreamTimeoutMs(env, cacheable, upstreamCount) {
	const raw = getRawEnv(env, "BSB_UPSTREAM_TIMEOUT_MS", "");
	if (raw) {
		const parsed = Number(raw);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	if (cacheable && upstreamCount > 1) {
		return DEFAULT_MULTI_CACHEABLE_TIMEOUT_MS;
	}
	return DEFAULT_UPSTREAM_TIMEOUT_MS;
}

// 整条上游链的总预算：单次尝试取 min(单次超时, 剩余预算)，用尽即停。
function getUpstreamMaxWaitMs(env) {
	const raw = getRawEnv(env, "BSB_UPSTREAM_MAX_WAIT_MS", "");
	if (raw) {
		const parsed = Number(raw);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return DEFAULT_UPSTREAM_MAX_WAIT_MS;
}

function buildUpstreamHeaders(request) {
	const out = new Headers();
	for (const name of FORWARDED_REQUEST_HEADERS) {
		const val = request.headers.get(name);
		if (val) out.set(name, val);
	}
	const clientIp =
		request.headers.get("eo-connecting-ip") ||
		request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
	if (clientIp) {
		out.set("x-forwarded-for", clientIp);
	}
	return out;
}

async function fetchUpstream(
	origin,
	pathname,
	search,
	method,
	headers,
	body,
	timeoutMs,
	controller = null,
) {
	const targetUrl = `${origin}${pathname}${search}`;
	const ctrl =
		controller ||
		(typeof AbortController === "function" ? new AbortController() : null);
	const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
	const init = {
		method,
		headers,
		redirect: "manual",
		...(ctrl ? { signal: ctrl.signal } : {}),
	};
	if (body !== null && method !== "GET" && method !== "HEAD") {
		init.body = body;
	}
	try {
		return await fetch(targetUrl, init);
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

function buildClientResponse(
	upstreamRes,
	{ method, cacheable, skipCache, upstreamLabel, edgeCacheTtlSec },
) {
	const headers = new Headers();
	for (const [key, value] of upstreamRes.headers.entries()) {
		if (!STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) {
			headers.set(key, value);
		}
	}

	for (const [k, v] of Object.entries(
		corsHeaders({ "X-BSB-Upstream": upstreamLabel }),
	)) {
		headers.set(k, v);
	}

	if (upstreamRes.status === 304) {
		if (skipCache) {
			headers.set("Cache-Control", "no-store");
		}
		return new Response(null, {
			status: 304,
			statusText: upstreamRes.statusText,
			headers,
		});
	}

	if (
		!skipCache &&
		cacheable &&
		edgeCacheTtlSec > 0 &&
		(upstreamRes.status === 200 || upstreamRes.status === 404)
	) {
		const sMaxAge =
			upstreamRes.status === 200
				? edgeCacheTtlSec
				: Math.min(300, edgeCacheTtlSec);
		headers.set(
			"Cache-Control",
			`public, max-age=30, s-maxage=${sMaxAge}, stale-while-revalidate=300, stale-if-error=86400`,
		);
	} else {
		headers.set("Cache-Control", "no-store");
	}

	return new Response(method === "HEAD" ? null : upstreamRes.body, {
		status: upstreamRes.status,
		statusText: upstreamRes.statusText,
		headers,
	});
}

async function tryLocal(localApi, payload) {
	try {
		return (await localApi.handle(payload)) || null;
	} catch (err) {
		// 不要把异常吞得无影无踪：Function 日志需要能看出是 DB 还是上游的问题
		console.error(
			`[bsb-mirror] local API failed for ${payload?.url?.pathname || "unknown"}: ${err?.stack || err}`,
		);
		return null;
	}
}

function mirrorJsonResponse(payload, method, { cacheControl, dataSource } = {}) {
	return new Response(method === "HEAD" ? null : JSON.stringify(payload), {
		status: 200,
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": cacheControl || "no-store",
			...corsHeaders(dataSource ? { "X-BSB-Data-Source": dataSource } : {}),
		},
	});
}

// bsb-server /api/* 响应的字段集合（镜像必须保持一致，不能省字段）
const DB_SCHEMA_VERSION = 47;
const SKIP_SEGMENTS_PREFIX_TOTAL = 65536;

let statusRequestCount = 0;

async function readRuntimeOs() {
	try {
		const os = await import("node:os");
		return { loadavg: os.loadavg().slice(1), hostname: os.hostname() };
	} catch {
		// EdgeOne / 边缘运行时没有 node:os
		return { loadavg: [0, 0], hostname: "" };
	}
}

function buildCapabilities({ env, localApi, stats = null } = {}) {
	const upstreams = resolveUpstreams(env, "GET", true);
	const storage = localApi?.describe ? localApi.describe() : null;
	return {
		apiVersion: 1,
		role: "mirror",
		readOnly: false,
		writePolicy: "upstream-proxy",
		dataSource: storage ? "mirror" : "mirror",
		upstreamConfigured: upstreams.length > 0,
		upstreamHealthy: stats?.upstreamHealthy ?? null,
		survivalMode: stats?.upstreamHealthy === false,
		survivalWrites: storage ? Boolean(storage.survivalWrites) : false,
		storage,
		upstreams: upstreams.map(({ label, origin }) => ({ label, origin })),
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
	};
}

function emptyTimings() {
	return {
		activeRequests: 0,
		avgReadTime: 0,
		avgWriteTime: 0,
		avgFailedTime: 0,
		pool: { total: 0, idle: 0, waiting: 0 },
	};
}

export async function buildStatusPayload({ env, localApi, url } = {}) {
	statusRequestCount += 1;
	const osInfo = await readRuntimeOs();
	const upstreams = resolveUpstreams(env, "GET", true);
	const storage = localApi?.describe ? localApi.describe() : null;
	let stats = null;
	if (localApi?.statusExtra) {
		try {
			stats = await localApi.statusExtra();
		} catch {
			stats = null;
		}
	}

	const endpoints = stats?.endpoints || {};
	const skipSynced = endpoints.skipSegments?.prefixes || 0;
	const skipItems = endpoints.skipSegments?.items || 0;
	const memoryRssMB = (() => {
		try {
			const usage = globalThis.process?.memoryUsage?.();
			return usage ? Number((usage.rss / (1024 * 1024)).toFixed(2)) : 0;
		} catch {
			return 0;
		}
	})();

	return {
		// ---- bsb-server /api/status 标准字段 ----
		uptime: Number(((Date.now() - PROCESS_STARTED_AT) / 1000).toFixed(3)),
		commit: env?.VERCEL_GIT_COMMIT_SHA || env?.BSB_COMMIT || env?.GIT_COMMIT || "",
		db: DB_SCHEMA_VERSION,
		startTime: PROCESS_STARTED_AT,
		processTime: 0,
		redisProcessTime: 0,
		loadavg: osInfo.loadavg,
		connections: 1,
		statusRequests: statusRequestCount,
		hostname: osInfo.hostname || (url ? url.hostname : ""),
		// 镜像节点没有 Postgres / Redis，但字段必须保留（全部为 0）
		postgresStats: emptyTimings(),
		postgresPrivateStats: emptyTimings(),
		redisStats: {
			activeRequests: 0,
			writeRequests: 0,
			avgReadTime: 0,
			avgWriteTime: 0,
			memoryCacheHits: 0,
			memoryCacheTotalHits: 0,
			memoryCacheLength: 0,
			memoryCacheSize: 0,
			lastInvalidation: 0,
			lastInvalidationMessage: 0,
		},
		role: "mirror",

		// ---- 镜像扩展字段（与 vps/server.mjs 的 buildStatusPayload 对齐）----
		service: "BSB Mirror Node",
		host: url ? url.hostname : null,
		configured: upstreams.length > 0 || Boolean(storage),
		upstreamConfigured: upstreams.length > 0,
		upstreamPrimary: upstreams[0]?.origin ?? null,
		upstreamHealthy: stats?.upstreamHealthy ?? null,
		survivalMode: stats?.upstreamHealthy === false,
		survivalWrites: storage ? Boolean(storage.survivalWrites) : false,
		serveStrategy: storage ? "local-db" : "none",
		lastRefreshAt: stats?.lastRefreshAt ?? null,
		lastRefreshPrefix: stats?.lastRefreshPrefix ?? null,
		upstreams: upstreams.map(({ label, origin }) => ({ label, origin })),
		storage,
		sync: {
			mode: "on-demand",
			skipSegmentsSynced: skipSynced,
			skipSegmentsTotal: SKIP_SEGMENTS_PREFIX_TOTAL,
			skipSegmentsCoveragePct: Number(
				((skipSynced / SKIP_SEGMENTS_PREFIX_TOTAL) * 100).toFixed(2),
			),
			skipSegmentsItems: skipItems,
			videoLabelsSynced: endpoints.videoLabels?.prefixes || 0,
			lockCategoriesSynced: endpoints.lockCategories?.prefixes || 0,
			portVideoSynced: endpoints.portVideo?.prefixes || 0,
			sync200Count: 0,
			sync304Count: 0,
			lastFullSyncAt: null,
			lastDumpSyncAt: null,
			worker: { running: false, mode: "on-demand" },
		},
		localSegments: stats?.localSegments ?? 0,
		localVotes: stats?.localVotes ?? 0,
		kvEntries: 0,
		memoryRssMB,
		// Turso 不暴露库文件大小，字段保留但为 null
		dbSizeMB: null,
		walSizeMB: null,
	};
}

function statusFieldResponse(statusObj, field, method) {
	if (!Object.prototype.hasOwnProperty.call(statusObj, field)) {
		return null;
	}
	const value = statusObj[field];
	if (field === "uptime") {
		return new Response(
			method === "HEAD" ? null : Number(value).toFixed(3),
			{
				status: 200,
				headers: {
					"Content-Type": "text/plain; charset=utf-8",
					"Cache-Control": "no-store",
					...corsHeaders({ "X-BSB-Data-Source": "mirror-status" }),
				},
			},
		);
	}
	return mirrorJsonResponse(value, method, {
		cacheControl: "no-store",
		dataSource: "mirror-status",
	});
}

export async function handleBsbRequest(context) {
	const { request, env } = context;
	const url = new URL(request.url);
	const method = request.method.toUpperCase();
	const localApi = context.localApi || null;

	if (method === "OPTIONS") {
		return new Response(null, {
			status: 204,
			headers: corsHeaders(),
		});
	}

	if (
		(method === "GET" || method === "HEAD") &&
		url.pathname === "/api/servers.json"
	) {
		return new Response(null, {
			status: 302,
			headers: { Location: "/api/servers", ...corsHeaders() },
		});
	}

	if (
		(method === "GET" || method === "HEAD") &&
		url.pathname === "/api/servers"
	) {
		try {
			const data = await getServerList();
			return serverListResponse(data, method);
		} catch (err) {
			return new Response(
				JSON.stringify({
					ok: false,
					error: "server_list_unavailable",
					detail: err instanceof Error ? err.message : "unknown_error",
				}),
				{
					status: 502,
					headers: {
						"Content-Type": "application/json; charset=utf-8",
						"Cache-Control": "no-store",
						...corsHeaders(),
					},
				},
			);
		}
	}

	const primary = getEnv(env, "BSB_PRIMARY_ORIGIN", "");
	const rootRedirect = getEnv(env, "BSB_ROOT_REDIRECT", "");
	const vpsOrigin = getEnv(env, "BSB_VPS_ORIGIN", "");
	const mode = getRawEnv(env, "BSB_MIRROR_MODE", "primary-first").toLowerCase();

	if (url.pathname === "/" || url.pathname === "") {
		// 节点模式不把首页甩给上游（那是代理行为），只有显式设置时才跳转
		const redirectTarget =
			rootRedirect || (!localApi && primary ? `${primary}/` : "");
		if (redirectTarget) {
			return Response.redirect(redirectTarget, 302);
		}
		const statusObj = await buildStatusPayload({ env, localApi, url });
		return mirrorJsonResponse(statusObj, method, {
			cacheControl: "no-store",
			dataSource: "mirror-status",
		});
	}

	if (url.pathname === "/mirror" || url.pathname === "/mirror/") {
		const statusObj = await buildStatusPayload({ env, localApi, url });
		return mirrorJsonResponse(
			{
				service: "BSB Mirror Node",
				...statusObj,
				hasIndependentVps: Boolean(vpsOrigin),
				endpoints: {
					capabilities: "/api/capabilities",
					ready: "/api/ready",
					status: "/api/status",
					statusField: "/api/status/:field",
					skipSegments: "/api/skipSegments/:hashPrefix",
					segmentInfo: "/api/segmentInfo",
					vote: "/api/voteOnSponsorTime",
				},
			},
			method,
			{ cacheControl: "public, max-age=60", dataSource: "mirror-status" },
		);
	}

	if (method === "GET" || method === "HEAD") {
		if (url.pathname === "/api/capabilities") {
			let capsStats = null;
			if (localApi?.statusExtra) {
				try {
					capsStats = await localApi.statusExtra();
				} catch {
					capsStats = null;
				}
			}
			return mirrorJsonResponse(buildCapabilities({ env, localApi, stats: capsStats }), method, {
				cacheControl: "public, max-age=60, s-maxage=60",
				dataSource: "mirror-capabilities",
			});
		}
		if (
			url.pathname === "/api/status" ||
			url.pathname.startsWith("/api/status/")
		) {
			const statusObj = await buildStatusPayload({ env, localApi, url });
			const field = url.pathname.slice("/api/status/".length);
			if (field) {
				const single = statusFieldResponse(statusObj, field, method);
				if (single) return single;
			}
			return mirrorJsonResponse(statusObj, method, {
				cacheControl: "no-store",
				dataSource: "mirror-status",
			});
		}
		if (url.pathname === "/api/ready" && localApi) {
			let ok = false;
			try {
				ok = localApi ? await localApi.db.ping() : false;
			} catch {
				ok = false;
			}
			return new Response(method === "HEAD" ? null : ok ? "OK" : "DB unavailable", {
				status: ok ? 200 : 503,
				headers: {
					"Content-Type": "text/plain; charset=utf-8",
					"Cache-Control": "no-store",
					...corsHeaders({ "X-BSB-Data-Source": "mirror-status" }),
				},
			});
		}
	}

	const cacheable = isCacheableRead(method, url.pathname);
	const skipCache = hasSkipCacheHeader(request);

	// 节点模式：/api/* 完全由本地层回应，上游只当数据源，绝不透传
	if (localApi?.ownsApi && url.pathname.startsWith("/api/")) {
		const body =
			method === "GET" || method === "HEAD" ? null : await request.arrayBuffer();
		const owned = await tryLocal(localApi, {
			request,
			url,
			method,
			body,
			env,
			cacheable,
			skipCache,
			phase: "own",
		});
		if (owned) return owned;
		return new Response(
			JSON.stringify({
				ok: false,
				error: "local_api_unavailable",
				endpoint: url.pathname,
			}),
			{
				status: 502,
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store",
					...corsHeaders(),
				},
			},
		);
	}

	// 声明为节点部署（如 Vercel）时，没有持久层就明确报错，而不是悄悄退化成透传代理
	if (!localApi && context.requireLocalApi) {
		return new Response(
			JSON.stringify({
				ok: false,
				error: "storage_not_configured",
				detail:
					"Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN; this deployment runs as a mirror node, not a proxy.",
			}),
			{
				status: 503,
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store",
					...corsHeaders(),
				},
			},
		);
	}

	const upstreams = resolveUpstreams(env, method, cacheable);

	if (upstreams.length === 0) {
		return new Response(
			JSON.stringify({
				ok: false,
				error: "upstream_not_configured",
				detail:
					"Set BSB_PRIMARY_ORIGIN, BSB_VPS_ORIGIN, or BSB_UPSTREAMS in environment variables.",
			}),
			{
				status: 503,
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store",
					...corsHeaders(),
				},
			},
		);
	}

	const edgeCacheTtlSec = getEdgeCacheTtlSec(env);
	const useEdgeCache =
		cacheable &&
		!skipCache &&
		method === "GET" &&
		edgeCacheTtlSec > 0 &&
		!request.headers.get("authorization") &&
		!request.headers.get("cookie") &&
		!/no-cache|no-store/.test(request.headers.get("cache-control") || "") &&
		!request.headers.get("if-none-match") &&
		!request.headers.get("if-modified-since");
	const edgeCache = useEdgeCache ? await openEdgeCache() : null;
	const cacheKey = edgeCache ? buildCacheKey(url) : null;
	if (edgeCache && cacheKey) {
		try {
			const hit = await edgeCache.match(cacheKey);
			if (hit) {
				const headers = new Headers(hit.headers);
				headers.set("X-BSB-Cache", "hit");
				return new Response(hit.body, {
					status: hit.status,
					statusText: hit.statusText,
					headers,
				});
			}
		} catch {
			// 快取讀取失敗不影響回源
		}
	}

	const body =
		method === "GET" || method === "HEAD" ? null : await request.arrayBuffer();
	const timeoutMs = getUpstreamTimeoutMs(env, cacheable, upstreams.length);
	const upstreamHeaders = buildUpstreamHeaders(request);
	const maxWaitMs = getUpstreamMaxWaitMs(env);
	const perAttemptMs = Math.min(timeoutMs, maxWaitMs);
	const controllers = new Map();
	const failures = [];
	let pending = upstreams.length;
	let done = false;

	// 多上游并发：谁先返回 <500 就用谁，立刻中止其余请求。
	const winner = await new Promise((resolve) => {
		const finish = (result) => {
			if (done) return;
			done = true;
			for (const [entry, controller] of controllers) {
				if (!result || entry !== result.entry) controller.abort();
			}
			if (result) {
				for (const item of failures) cancelBody(item.res);
			}
			resolve(result);
		};
		for (const [index, entry] of upstreams.entries()) {
			const controller =
				typeof AbortController === "function" ? new AbortController() : null;
			if (controller) controllers.set(entry, controller);
			fetchUpstream(
				entry.origin,
				url.pathname,
				url.search,
				method,
				upstreamHeaders,
				body,
				perAttemptMs,
				controller,
			)
				.then((res) => {
					if (res.status < 500) {
						finish({ entry, res });
					} else if (done) {
						cancelBody(res);
					} else {
						failures.push({ index, res });
					}
				})
				.catch(() => null)
				.finally(() => {
					pending -= 1;
					if (pending === 0) finish(null);
				});
		}
	});

	// 全部是 5xx 时保留原有行为：原样返回末位上游的响应
	let final = winner;
	if (!final) {
		let fallback = null;
		for (const item of failures) {
			if (!fallback || item.index > fallback.index) fallback = item;
		}
		if (fallback) {
			for (const item of failures) {
				if (item !== fallback) cancelBody(item.res);
			}
			final = { entry: upstreams[fallback.index], res: fallback.res };
		}
	}

	if (final) {
		const { entry, res } = final;
		const response = buildClientResponse(res, {
			method,
			cacheable,
			skipCache,
			upstreamLabel: entry.label,
			edgeCacheTtlSec,
		});
		const storable =
			edgeCache &&
			cacheKey &&
			(res.status === 200 || res.status === 404) &&
			!res.headers.get("set-cookie") &&
			res.headers.get("vary") !== "*";
		if (storable) {
			const stored = response.clone();
			const put = edgeCache.put(cacheKey, stored).catch((err) => {
				console.error("[bsb-mirror] edge cache put failed", String(err));
			});
			if (typeof context.waitUntil === "function") {
				context.waitUntil(put);
			}
			response.headers.set("X-BSB-Cache", "miss");
		}
		return response;
	}

	return new Response(
		JSON.stringify({
			ok: false,
			error: "upstream_unavailable",
			detail: "all upstreams failed",
		}),
		{
			status: 502,
			headers: {
				"Content-Type": "application/json; charset=utf-8",
				"Cache-Control": "no-store",
				...corsHeaders(),
			},
		},
	);
}
