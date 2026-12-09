// BilibiliSponsorBlock EdgeOne Edge Mirror Proxy
// 查詢介面於 EdgeOne 邊緣節點短時快取以降低延遲，支援多上游故障切換。
// 不內建任何預設上游網域，所有上游均須由部署者透過環境變數自行指定。

const DEFAULT_MULTI_CACHEABLE_TIMEOUT_MS = 3000;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 5000;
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

async function fetchUpstream(origin, pathname, search, method, headers, body, timeoutMs) {
	const targetUrl = `${origin}${pathname}${search}`;
	const controller =
		typeof AbortController === "function" ? new AbortController() : null;
	const timer = controller
		? setTimeout(() => controller.abort(), timeoutMs)
		: null;
	const init = {
		method,
		headers,
		redirect: "manual",
		...(controller ? { signal: controller.signal } : {}),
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

function scheduleBackground(task, waitUntil) {
	if (!task) return;
	const promise = Promise.resolve(task).catch(() => {});
	if (typeof waitUntil === "function") {
		try {
			waitUntil(promise);
			return;
		} catch {
			// ignore, fall back to fire-and-forget
		}
	}
	void promise;
}

async function tryLocal(localApi, payload) {
	try {
		return (await localApi.handle(payload)) || null;
	} catch {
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

// 本代理始终是镜像节点：/api/capabilities 不能被上游的 role=primary 冒充
export function buildCapabilities({ env, localApi } = {}) {
	const upstreams = resolveUpstreams(env, "GET", true);
	const storage = localApi?.describe ? localApi.describe() : null;
	return {
		apiVersion: 1,
		role: "mirror",
		readOnly: false,
		writePolicy: "upstream-proxy",
		dataSource: storage ? "mirror+turso" : "mirror",
		upstreamConfigured: upstreams.length > 0,
		localSurvivalWrites: storage ? Boolean(storage.survivalWrites) : false,
		upstreams: upstreams.map(({ label, origin }) => ({ label, origin })),
		storage,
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

export function buildStatus({ env, localApi, url } = {}) {
	const upstreams = resolveUpstreams(env, "GET", true);
	const storage = localApi?.describe ? localApi.describe() : null;
	return {
		service: "BSB Edge Mirror Proxy",
		role: "mirror",
		host: url ? url.hostname : null,
		uptime: Math.round((Date.now() - PROCESS_STARTED_AT) / 1000),
		configured: upstreams.length > 0 || Boolean(storage),
		upstreamConfigured: upstreams.length > 0,
		upstreams: upstreams.map(({ label, origin }) => ({ label, origin })),
		storage,
	};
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
		const redirectTarget = rootRedirect || (primary ? `${primary}/` : "");
		if (redirectTarget) {
			return Response.redirect(redirectTarget, 302);
		}
		const upstreams = resolveUpstreams(env, "GET", true);
		return new Response(
			method === "HEAD"
				? null
				: JSON.stringify(
						{
							service: "BSB Edge Mirror Proxy",
							host: url.hostname,
							configured: upstreams.length > 0 || Boolean(localApi),
							storage: localApi && localApi.describe ? localApi.describe() : null,
							upstreams,
							...(upstreams.length === 0
								? {
										hint: "Set BSB_PRIMARY_ORIGIN, BSB_VPS_ORIGIN, or BSB_UPSTREAMS in environment variables.",
									}
								: {}),
						},
						null,
						2,
					),
			{
				status: 200,
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store",
					...corsHeaders(),
				},
			},
		);
	}

	if (url.pathname === "/mirror" || url.pathname === "/mirror/") {
		const mirrorUpstreams = resolveUpstreams(env, "GET", true);
		const info = {
			service: "BSB Edge Mirror Proxy",
			host: url.hostname,
			mode,
			role: "mirror",
			configured: mirrorUpstreams.length > 0 || Boolean(localApi),
			storage: localApi && localApi.describe ? localApi.describe() : null,
			upstreams: mirrorUpstreams,
			hasIndependentVps: Boolean(vpsOrigin),
			endpoints: {
				capabilities: "/api/capabilities",
				ready: "/api/ready",
				status: "/api/status",
				skipSegments: "/api/skipSegments/:hashPrefix",
			},
		};
		return new Response(
			method === "HEAD" ? null : JSON.stringify(info, null, 2),
			{
				status: 200,
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "public, max-age=60",
					...corsHeaders(),
				},
			},
		);
	}

	if (method === "GET" || method === "HEAD") {
		if (url.pathname === "/api/capabilities") {
			return mirrorJsonResponse(
				buildCapabilities({ env, localApi }),
				method,
				{
					cacheControl: "public, max-age=60, s-maxage=60",
					dataSource: "mirror-capabilities",
				},
			);
		}
		if (url.pathname === "/api/status") {
			return mirrorJsonResponse(buildStatus({ env, localApi, url }), method, {
				cacheControl: "no-store",
				dataSource: "mirror-status",
			});
		}
	}

	const cacheable = isCacheableRead(method, url.pathname);
	const skipCache = hasSkipCacheHeader(request);
	const upstreams = resolveUpstreams(env, method, cacheable);
	const body =
		method === "GET" || method === "HEAD" ? null : await request.arrayBuffer();

	if (localApi) {
		const early = await tryLocal(localApi, {
			request,
			url,
			method,
			body,
			cacheable,
			skipCache,
			phase: "pre",
		});
		if (early) return early;
	}

	if (upstreams.length === 0) {
		if (localApi) {
			const local = await tryLocal(localApi, {
				request,
				url,
				method,
				body,
				cacheable,
				skipCache,
				phase: "no-upstream",
			});
			if (local) return local;
		}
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

	const timeoutMs = getUpstreamTimeoutMs(env, cacheable, upstreams.length);
	const upstreamHeaders = buildUpstreamHeaders(request);

	let lastError = null;
	for (let i = 0; i < upstreams.length; i++) {
		const { label, origin } = upstreams[i];
		const isLast = i === upstreams.length - 1;
		try {
			const res = await fetchUpstream(
				origin,
				url.pathname,
				url.search,
				method,
				upstreamHeaders,
				body,
				timeoutMs,
			);
			if (res.status < 500 || isLast) {
				if (isLast && res.status >= 500 && localApi) {
					// 上游 5xx 时优先用本地持久层兜底，而不是把错误透传给客户端
					lastError = new Error(`Upstream ${label} returned HTTP ${res.status}`);
					break;
				}
				if (localApi?.cacheUpstreamResponse && cacheable && res.status === 200) {
					try {
						scheduleBackground(
							localApi.cacheUpstreamResponse({
								url,
								method,
								response: res.clone(),
								cacheable,
							}),
							context.waitUntil,
						);
					} catch {
						// 缓存写入失败不影响回源响应
					}
				}
				const response = buildClientResponse(res, {
					method,
					cacheable,
					skipCache,
					upstreamLabel: label,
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
			lastError = new Error(`Upstream ${label} returned HTTP ${res.status}`);
		} catch (err) {
			lastError = err;
		}
	}

	if (localApi) {
		const local = await tryLocal(localApi, {
			request,
			url,
			method,
			body,
			cacheable,
			skipCache,
			phase: "upstream-failed",
		});
		if (local) return local;
	}

	return new Response(
		JSON.stringify({
			ok: false,
			error: "upstream_unavailable",
			detail: lastError instanceof Error ? lastError.message : "unknown_error",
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
