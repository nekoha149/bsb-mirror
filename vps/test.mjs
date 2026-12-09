import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import zlib from "node:zlib";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handleBsbRequest, resolveUpstreams } from "../functions/_proxy.js";
import { openMirrorDb, sha256Hex } from "./db.mjs";
import { importFromPath } from "./import-csv.mjs";
import { createMirrorServer } from "./server.mjs";
import { createSyncer } from "./sync.mjs";

function makeTempDir(prefix = "bsb-test-") {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDir(dir) {
	try {
		fs.rmSync(dir, { recursive: true, force: true });
	} catch {
		// ignore cleanup failure
	}
}

async function startHttpMock(handler) {
	const server = http.createServer(handler);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	return {
		server,
		url: `http://127.0.0.1:${addr.port}`,
		close: () => new Promise((resolve) => server.close(() => resolve())),
	};
}

test("EdgeOne _proxy.js: resolveUpstreams supports primary-first, vps-first, and BSB_UPSTREAMS", () => {
	const primaryFirst = resolveUpstreams(
		{
			BSB_PRIMARY_ORIGIN: "https://primary.test/",
			BSB_VPS_ORIGIN: "https://vps.test/",
			BSB_FALLBACK_ORIGIN: "https://fallback.test/",
		},
		"GET",
		true,
	);
	assert.deepEqual(primaryFirst, [
		{ label: "primary", origin: "https://primary.test" },
		{ label: "vps", origin: "https://vps.test" },
		{ label: "fallback", origin: "https://fallback.test" },
	]);

	const vpsFirstRead = resolveUpstreams(
		{
			BSB_PRIMARY_ORIGIN: "https://primary.test",
			BSB_VPS_ORIGIN: "https://vps.test",
			BSB_FALLBACK_ORIGIN: "https://fallback.test",
			BSB_MIRROR_MODE: "vps-first",
		},
		"GET",
		true,
	);
	assert.equal(vpsFirstRead[0].label, "vps");
	assert.equal(vpsFirstRead[1].label, "primary");

	const vpsFirstWrite = resolveUpstreams(
		{
			BSB_PRIMARY_ORIGIN: "https://primary.test",
			BSB_VPS_ORIGIN: "https://vps.test",
			BSB_FALLBACK_ORIGIN: "https://fallback.test",
			BSB_MIRROR_MODE: "vps-first",
		},
		"POST",
		false,
	);
	assert.equal(vpsFirstWrite[0].label, "primary");
	assert.equal(vpsFirstWrite[1].label, "vps");

	const customList = resolveUpstreams(
		{ BSB_UPSTREAMS: "https://a.test/, https://b.test, https://a.test" },
		"GET",
		true,
	);
	assert.deepEqual(customList, [
		{ label: "upstream-1", origin: "https://a.test" },
		{ label: "upstream-2", origin: "https://b.test" },
	]);
});

test("EdgeOne _proxy.js: caching, no-store on /api/update and X-SKIP-CACHE, 304, /mirror, and failover", async () => {
	const origFetch = globalThis.fetch;
	const calls = [];
	const env = {
		BSB_PRIMARY_ORIGIN: "https://primary.example",
		BSB_VPS_ORIGIN: "https://vps.example",
		BSB_FALLBACK_ORIGIN: "https://fallback.example",
		BSB_UPSTREAM_TIMEOUT_MS: "100",
	};

	try {
		let mode = "normal";
		globalThis.fetch = async (url, init) => {
			calls.push({ url, method: init.method });
			if (url.startsWith("https://primary.example")) {
				if (mode === "primary-502") {
					return new Response("bad gateway", { status: 502 });
				}
				if (mode === "primary-timeout") {
					return new Promise((_, reject) => {
						init.signal.addEventListener("abort", () => {
							const err = new Error("Aborted");
							err.name = "AbortError";
							reject(err);
						});
					});
				}
				if (url.includes("/api/update")) {
					return new Response(JSON.stringify({ version: "1.0" }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}
				if (init.headers.get("if-none-match") === '"etag-1"') {
					return new Response(null, {
						status: 304,
						headers: { etag: '"etag-1"' },
					});
				}
				return new Response(JSON.stringify([{ videoID: "BV1xx", segments: [] }]), {
					status: 200,
					headers: { "content-type": "application/json", etag: '"etag-1"' },
				});
			}
			if (url.startsWith("https://vps.example")) {
				return new Response(JSON.stringify([{ videoID: "BV1vps", segments: [] }]), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response("unexpected", { status: 500 });
		};

		// 1. Cacheable skipSegments gets stale-if-error=86400
		const res1 = await handleBsbRequest({
			request: new Request("https://bsb.nkbe.top/api/skipSegments/0000"),
			env,
		});
		assert.equal(res1.status, 200);
		assert.equal(res1.headers.get("X-BSB-Upstream"), "primary");
		assert.match(res1.headers.get("Cache-Control"), /stale-if-error=86400/);

		// 2. /api/update stays no-store
		const resUpdate = await handleBsbRequest({
			request: new Request("https://bsb.nkbe.top/api/update"),
			env,
		});
		assert.equal(resUpdate.headers.get("Cache-Control"), "no-store");

		// 3. X-SKIP-CACHE forces no-store
		const resSkipCache = await handleBsbRequest({
			request: new Request("https://bsb.nkbe.top/api/skipSegments/0000", {
				headers: { "X-SKIP-CACHE": "1" },
			}),
			env,
		});
		assert.equal(resSkipCache.headers.get("Cache-Control"), "no-store");

		// 4. 304 preserves ETag
		const res304 = await handleBsbRequest({
			request: new Request("https://bsb.nkbe.top/api/skipSegments/0000", {
				headers: { "If-None-Match": '"etag-1"' },
			}),
			env,
		});
		assert.equal(res304.status, 304);
		assert.equal(res304.headers.get("etag"), '"etag-1"');

		// 5. Primary 502 fails over to VPS
		mode = "primary-502";
		const resFailover502 = await handleBsbRequest({
			request: new Request("https://bsb.nkbe.top/api/skipSegments/0000"),
			env,
		});
		assert.equal(resFailover502.status, 200);
		assert.equal(resFailover502.headers.get("X-BSB-Upstream"), "vps");

		// 6. Primary timeout fails over to VPS
		mode = "primary-timeout";
		const resFailoverTimeout = await handleBsbRequest({
			request: new Request("https://bsb.nkbe.top/api/skipSegments/0000"),
			env,
		});
		assert.equal(resFailoverTimeout.status, 200);
		assert.equal(resFailoverTimeout.headers.get("X-BSB-Upstream"), "vps");

		// 7. /mirror info
		const resMirror = await handleBsbRequest({
			request: new Request("https://bsb.nkbe.top/mirror"),
			env,
		});
		assert.equal(resMirror.status, 200);
		const mirrorJson = await resMirror.json();
		assert.equal(mirrorJson.hasIndependentVps, true);
		assert.equal(mirrorJson.configured, true);
		assert.equal(mirrorJson.upstreams.length, 3);
	} finally {
		globalThis.fetch = origFetch;
	}
});

test("EdgeOne _proxy.js: empty env makes zero outbound fetch calls and returns 503 upstream_not_configured", async () => {
	const origFetch = globalThis.fetch;
	let fetchCalls = 0;
	globalThis.fetch = async () => {
		fetchCalls += 1;
		throw new Error("Should not fetch when upstream is unconfigured");
	};

	try {
		assert.deepEqual(resolveUpstreams({}, "GET", true), []);

		const resRoot = await handleBsbRequest({
			request: new Request("https://mirror.example/"),
			env: {},
		});
		assert.equal(resRoot.status, 200);
		const rootJson = await resRoot.json();
		assert.equal(rootJson.configured, false);

		const resMirror = await handleBsbRequest({
			request: new Request("https://mirror.example/mirror"),
			env: {},
		});
		assert.equal(resMirror.status, 200);
		assert.equal((await resMirror.json()).configured, false);

		const resApi = await handleBsbRequest({
			request: new Request("https://mirror.example/api/skipSegments/0000"),
			env: {},
		});
		assert.equal(resApi.status, 503);
		assert.equal((await resApi.json()).error, "upstream_not_configured");
		assert.equal(fetchCalls, 0);
	} finally {
		globalThis.fetch = origFetch;
	}
});

test("VPS server & syncer: empty UPSTREAM_PRIMARY runs 100% standalone with zero outbound fetch calls", async () => {
	const tmpDir = makeTempDir("bsb-standalone-");
	let fetchCalls = 0;
	const countingFetch = async () => {
		fetchCalls += 1;
		throw new Error("Should not perform outbound fetch in standalone mode");
	};

	const mirror = createMirrorServer({
		host: "127.0.0.1",
		port: 0,
		dataDir: tmpDir,
		upstreamPrimary: "",
		syncEnabled: true,
		fetchImpl: countingFetch,
	});

	try {
		const addr = await mirror.start();
		const baseUrl = `http://127.0.0.1:${addr.port}`;

		const rReady = await fetch(`${baseUrl}/api/ready`);
		assert.equal(rReady.status, 200);

		const rUptime = await fetch(`${baseUrl}/api/status/uptime`);
		assert.equal(rUptime.status, 200);
		assert.match(rUptime.headers.get("content-type") || "", /^text\/plain/i);
		assert.equal(rUptime.headers.get("access-control-allow-origin"), "*");
		const uptimeText = await rUptime.text();
		assert.match(uptimeText, /^\d+\.\d+$/);
		assert.ok(Number(uptimeText) >= 0);

		const rDbField = await fetch(`${baseUrl}/api/status/db`);
		assert.equal(rDbField.status, 200);
		assert.match(rDbField.headers.get("content-type") || "", /^text\/plain/i);
		assert.equal(await rDbField.text(), "47");

		const rStatus = await fetch(`${baseUrl}/api/status`);
		assert.equal(rStatus.status, 200);
		assert.match(rStatus.headers.get("content-type") || "", /^application\/json/i);
		const statusJson = await rStatus.json();
		assert.equal(typeof statusJson.uptime, "number");
		assert.equal(statusJson.db, 47);
		assert.ok(Array.isArray(statusJson.loadavg));

		const cap = await (await fetch(`${baseUrl}/api/capabilities`)).json();
		assert.equal(cap.upstreamConfigured, false);
		assert.equal(cap.dataSource, "local");
		assert.equal(cap.writePolicy, "local-survival");

		const bv = "BV1StandaloneOnly";
		const prefix4 = sha256Hex(bv).slice(0, 4);
		const postRes = await fetch(`${baseUrl}/api/skipSegments`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				videoID: bv,
				cid: "12345",
				segments: [{ segment: [5, 20], category: "sponsor", actionType: "skip" }],
			}),
		});
		assert.equal(postRes.status, 200);

		const list = await (await fetch(`${baseUrl}/api/skipSegments/${prefix4}`)).json();
		assert.equal(list.length, 1);
		assert.equal(list[0].videoID, bv);

		// Syncer with empty upstreamOrigin does not fetch on start() and rejects runPass()
		const syncer = createSyncer({
			db: mirror.db,
			upstreamOrigin: "",
			fetchImpl: countingFetch,
		});
		await syncer.start();
		await assert.rejects(() => syncer.runPass(), /UPSTREAM_PRIMARY is not configured/);
		assert.equal(fetchCalls, 0);
	} finally {
		await mirror.close();
		removeDir(tmpDir);
	}
});

test("VPS server: online read-through caching, filtering, survival outage mode, writes & votes", async () => {
	const tmpDir = makeTempDir("bsb-vps-");
	const bv1 = "BV1TestVideoAlpha";
	const bv2 = "BV1TestVideoBeta";
	const hash1 = sha256Hex(bv1);
	const prefix4 = hash1.slice(0, 4);

	// Find a second video sharing the same prefix4? Not needed if we craft mock response for prefix4,
	// and use hash1's first 6 chars for exact >4 char prefix filter test.
	const mockData = {
		skipSegments: [
			{
				videoID: bv1,
				segments: [
					{
						cid: "1001",
						category: "sponsor",
						actionType: "skip",
						segment: [10, 25],
						UUID: "a".repeat(65),
						videoDuration: 120,
						locked: 0,
						votes: 2,
						description: "ad",
					},
					{
						cid: "1002",
						category: "intro",
						actionType: "skip",
						segment: [0, 8],
						UUID: "b".repeat(65),
						videoDuration: 120,
						locked: 0,
						votes: 0,
						description: "op",
					},
				],
			},
			{
				videoID: bv2,
				segments: [
					{
						cid: "2001",
						category: "sponsor",
						actionType: "skip",
						segment: [5, 15],
						UUID: "c".repeat(65),
						videoDuration: 90,
						locked: 0,
						votes: 0,
						description: "other",
					},
				],
			},
		],
		videoLabels: [{ videoID: bv1, segments: [{ category: "exclusive_access" }] }],
		lockCategories: [
			{
				videoID: bv1,
				hash: hash1,
				reason: "locked",
				categories: ["sponsor"],
				actionTypes: ["skip"],
			},
		],
		portVideo: [
			{
				bvID: bv1,
				cid: "1001",
				ytbID: "dQw4w9WgXcQ",
				UUID: "d".repeat(65),
				votes: 3,
				locked: 0,
			},
		],
	};

	const upstream = await startHttpMock((req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		res.setHeader("content-type", "application/json; charset=utf-8");
		if (url.pathname === `/api/skipSegments/${prefix4}`) {
			res.end(JSON.stringify(mockData.skipSegments));
		} else if (url.pathname === `/api/videoLabels/${prefix4}`) {
			res.end(JSON.stringify(mockData.videoLabels));
		} else if (url.pathname === `/api/lockCategories/${prefix4}`) {
			res.end(JSON.stringify(mockData.lockCategories));
		} else if (url.pathname === `/api/portVideo/${prefix4}`) {
			res.end(JSON.stringify(mockData.portVideo));
		} else if (url.pathname === "/api/overview") {
			res.end(JSON.stringify({ apiVersion: 1, totals: { segments: 3 } }));
		} else if (url.pathname === "/api/contentLabels") {
			res.end(JSON.stringify({ videoID: url.searchParams.get("videoID") }));
		} else if (url.pathname === "/api/leaderboard") {
			res.end(JSON.stringify({ sort: url.searchParams.get("sort") || "submissions" }));
		} else if (url.pathname === "/api/ready") {
			res.end("OK");
		} else {
			res.statusCode = 404;
			res.end("Not Found");
		}
	});

	const mirror = createMirrorServer({
		host: "127.0.0.1",
		port: 0,
		dataDir: tmpDir,
		upstreamPrimary: upstream.url,
		kvMaxEntries: 100,
		syncEnabled: false,
		probeIntervalMs: 60_000,
	});

	try {
		const addr = await mirror.start();
		const baseUrl = `http://127.0.0.1:${addr.port}`;

		// Online read-through populates SQLite cache
		const rSkip = await fetch(`${baseUrl}/api/skipSegments/${prefix4}`);
		assert.equal(rSkip.status, 200);
		assert.equal(rSkip.headers.get("X-BSB-Data-Source"), "upstream-live");
		const skipList = await rSkip.json();
		assert.equal(skipList.length, 2);

		assert.equal((await fetch(`${baseUrl}/api/videoLabels/${prefix4}`)).status, 200);
		assert.equal((await fetch(`${baseUrl}/api/lockCategories/${prefix4}`)).status, 200);
		assert.equal((await fetch(`${baseUrl}/api/portVideo/${prefix4}`)).status, 200);
		assert.equal((await fetch(`${baseUrl}/api/overview`)).status, 200);

		// Query params are forwarded verbatim and cached under distinct keys
		const rSkips = await fetch(`${baseUrl}/api/leaderboard?sort=skips`);
		assert.deepEqual(await rSkips.json(), { sort: "skips" });
		const rDefault = await fetch(`${baseUrl}/api/leaderboard`);
		assert.deepEqual(await rDefault.json(), { sort: "submissions" });

		// Cache-busting query strings cannot grow kv_cache without bound.
		// The cap is per path: flooding /api/overview?junk=N must not evict
		// real entries of other paths, nor query-less fixed paths.
		const labelKey = `/api/contentLabels?videoID=${bv1}`;
		assert.equal((await fetch(`${baseUrl}${labelKey}`)).status, 200);
		for (let i = 0; i < 250; i++) {
			assert.equal((await fetch(`${baseUrl}/api/overview?junk=${i}`)).status, 200);
		}
		assert.ok(mirror.db.getStats().kvEntries < 220);
		assert.notEqual(mirror.db.getKvCache("/api/overview"), null);
		assert.notEqual(mirror.db.getKvCache(labelKey), null);

		// Test >4 hex char filtering & category/cid filtering
		const rLongPrefix = await fetch(
			`${baseUrl}/api/skipSegments/${hash1.slice(0, 8)}?categories=${encodeURIComponent('["sponsor"]')}`,
		);
		assert.equal(rLongPrefix.status, 200);
		assert.equal(rLongPrefix.headers.get("X-BSB-Data-Source"), "local-sqlite");
		const longJson = await rLongPrefix.json();
		assert.equal(longJson.length, 1);
		assert.equal(longJson[0].videoID, bv1);
		assert.equal(longJson[0].segments.length, 1);
		assert.equal(longJson[0].segments[0].category, "sponsor");

		// Test ?videoID=&cid=
		const rByVideo = await fetch(`${baseUrl}/api/skipSegments?videoID=${bv1}&cid=1002`);
		assert.equal(rByVideo.status, 200);
		const byVideoJson = await rByVideo.json();
		assert.equal(byVideoJson.length, 1);
		assert.equal(byVideoJson[0].category, "intro");

		// NOW KILL UPSTREAM COMPLETELY!
		await upstream.close();

		// /api/ready stays 200
		const rReady = await fetch(`${baseUrl}/api/ready`);
		assert.equal(rReady.status, 200);

		// Cached endpoints stay 200
		assert.equal((await fetch(`${baseUrl}/api/skipSegments/${prefix4}`)).status, 200);
		assert.equal((await fetch(`${baseUrl}/api/videoLabels?videoID=${bv1}`)).status, 200);
		const rLock = await fetch(`${baseUrl}/api/lockCategories?videoID=${bv1}`);
		assert.equal(rLock.status, 200);
		assert.deepEqual((await rLock.json()).categories, ["sponsor"]);
		assert.equal((await fetch(`${baseUrl}/api/portVideo?videoID=${bv1}&cid=1001`)).status, 200);
		const rOverview = await fetch(`${baseUrl}/api/overview`);
		assert.equal(rOverview.status, 200);
		assert.deepEqual(await rOverview.json(), { apiVersion: 1, totals: { segments: 3 } });

		// Survival write: POST /api/skipSegments when primary is dead
		const postRes = await fetch(`${baseUrl}/api/skipSegments`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				videoID: bv1,
				cid: "1001",
				userID: "local-test-user-id-1234567890123456",
				videoDuration: 120,
				segments: [
					{
						segment: [40, 55],
						category: "selfpromo",
						actionType: "skip",
						description: "survival write",
					},
				],
			}),
		});
		assert.equal(postRes.status, 200);
		const created = await postRes.json();
		assert.equal(created.length, 1);
		assert.match(created[0].UUID, /^[a-f0-9]{65}$/);

		// Immediately visible in GET /api/skipSegments?videoID= and /:prefix
		const rAfterWrite = await fetch(`${baseUrl}/api/skipSegments?videoID=${bv1}`);
		const segsAfterWrite = await rAfterWrite.json();
		assert.ok(segsAfterWrite.some((s) => s.UUID === created[0].UUID && s.category === "selfpromo"));

		// Survival vote: downvote segment b* twice -> votes = -2 -> hidden
		const voteTarget = "b".repeat(65);
		assert.equal(
			(
				await fetch(`${baseUrl}/api/voteOnSponsorTime?UUID=${voteTarget}&type=0`, {
					method: "POST",
				})
			).status,
			200,
		);
		assert.equal(
			(
				await fetch(`${baseUrl}/api/voteOnSponsorTime?UUID=${voteTarget}&type=0`, {
					method: "POST",
				})
			).status,
			200,
		);
		const segsAfterDownvote = await (
			await fetch(`${baseUrl}/api/skipSegments?videoID=${bv1}`)
		).json();
		assert.equal(
			segsAfterDownvote.some((s) => s.UUID === voteTarget),
			false,
		);

		// Survival viewed telemetry
		assert.equal(
			(
				await fetch(`${baseUrl}/api/viewedVideoSponsorTime?UUID=${created[0].UUID}`, {
					method: "POST",
				})
			).status,
			200,
		);

		// Capabilities reports survival mode after upstream errors
		const cap = await (await fetch(`${baseUrl}/api/capabilities`)).json();
		assert.equal(cap.role, "mirror");
		assert.equal(cap.readOnly, false);
	} finally {
		await mirror.close();
		await upstream.close().catch(() => {});
		removeDir(tmpDir);
	}
});

test("VPS server: KV prune failure does not drop a fresh upstream response; bad KV_MAX_ENTRIES warns", async () => {
	const upstream = await startHttpMock((req, res) => {
		res.setHeader("Content-Type", "application/json");
		res.end(JSON.stringify({ q: new URL(req.url, "http://x").search }));
	});
	const warnings = [];
	const tmpDir = makeTempDir();
	const mirror = createMirrorServer({
		host: "127.0.0.1",
		port: 0,
		dataDir: tmpDir,
		upstreamPrimary: upstream.url,
		syncEnabled: false,
		kvMaxEntries: 0,
		logger: { info() {}, warn: (m) => warnings.push(m), error() {} },
	});
	try {
		assert.ok(warnings.some((m) => m.includes("KV_MAX_ENTRIES=0")));
		for (const huge of ["1e20", "99999999999999999", "0.5", "150.9", "0x1388", "5e3", "-200"]) {
			const before = warnings.length;
			const probeDir = makeTempDir();
			const probe = createMirrorServer({
				dataDir: probeDir,
				syncEnabled: false,
				kvMaxEntries: huge,
				logger: { info() {}, warn: (m) => warnings.push(m), error() {} },
			});
			await probe.close();
			removeDir(probeDir);
			assert.ok(
				warnings.slice(before).some((m) => m.includes(`KV_MAX_ENTRIES=${huge} is invalid`)),
				huge,
			);
		}
		{
			const probeDir = makeTempDir();
			const probe = createMirrorServer({
				dataDir: probeDir,
				syncEnabled: false,
				kvMaxEntriesContentLabels: "abc",
				logger: { info() {}, warn: (m) => warnings.push(m), error() {} },
			});
			await probe.close();
			removeDir(probeDir);
			assert.ok(
				warnings.some((m) => m.includes("KV_MAX_ENTRIES_CONTENT_LABELS=abc is invalid; using default 50000")),
			);
		}
		mirror.db.pruneKvPath = () => {
			throw new Error("SQLITE_BUSY: database is locked");
		};
		const addr = await mirror.start();
		await mirror.waitForStartupPrune();
		warnings.length = 0;
		const baseUrl = `http://127.0.0.1:${addr.port}`;
		for (let i = 0; i < 101; i++) {
			const r = await fetch(`${baseUrl}/api/overview?n=${i}`);
			assert.equal(r.status, 200, `request ${i}`);
			assert.equal(r.headers.get("X-BSB-Data-Source"), "upstream-live");
			assert.deepEqual(await r.json(), { q: `?n=${i}` });
		}
		assert.ok(warnings.some((m) => m.includes("pruneKvPath failed")));
	} finally {
		await mirror.close();
		await upstream.close();
		removeDir(tmpDir);
	}
});

test("VPS server: 片段接口对异常输入返回 4xx，且不会留下半截写入", async () => {
	const tmpDir = makeTempDir("bsb-seg-err-");
	const videoID = "BV1SegmentErrorTest";
	const mirror = createMirrorServer({
		host: "127.0.0.1",
		port: 0,
		dataDir: tmpDir,
		upstreamPrimary: "",
		syncEnabled: false,
		fetchImpl: async () => {
			throw new Error("no upstream in this test");
		},
	});

	try {
		const addr = await mirror.start();
		const baseUrl = `http://127.0.0.1:${addr.port}`;
		const post = (body) =>
			fetch(`${baseUrl}/api/skipSegments`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: typeof body === "string" ? body : JSON.stringify(body),
			});

		// 读接口参数异常
		let res = await fetch(`${baseUrl}/api/skipSegments`);
		assert.equal(res.status, 400);
		assert.equal(await res.text(), "videoID not specified");

		res = await fetch(`${baseUrl}/api/skipSegments/zzzz`);
		assert.equal(res.status, 400);
		assert.match(await res.text(), /Hash prefix/);

		res = await fetch(`${baseUrl}/api/skipSegments/`);
		assert.equal(res.status, 400);

		res = await fetch(`${baseUrl}/api/skipSegments/0000?categories=not-json`);
		assert.equal(res.status, 400);
		assert.equal(await res.text(), "Invalid query parameter format.");

		res = await fetch(`${baseUrl}/api/skipSegments/0000?actionTypes=7`);
		assert.equal(res.status, 400);

		// 非法输入一律 400，不能因为部分字段合法就写库
		res = await post("{oops");
		assert.equal(res.status, 400);
		assert.equal(await res.text(), "Invalid JSON body.");

		for (const payload of [
			{},
			{ videoID },
			{ videoID, segments: [] },
			{ videoID, segments: [{ segment: [1] }] },
			{ videoID, segments: [{ segment: [5, 4], category: "sponsor" }] },
			{ videoID, segments: [{ segment: [5, 5], category: "sponsor" }] },
			{ videoID, segments: [{ segment: [-1, 5], category: "sponsor" }] },
			{ videoID, segments: [{ segment: [1, 2] }] },
		]) {
			res = await post(payload);
			assert.equal(res.status, 400, `应拒绝 ${JSON.stringify(payload)}`);
		}

		// 合法项 + 非法项混排：整批拒绝
		res = await post({
			videoID,
			segments: [
				{ segment: [1, 2], category: "sponsor" },
				{ segment: [5, 4], category: "sponsor" },
			],
		});
		assert.equal(res.status, 400);
		const afterReject = await (
			await fetch(`${baseUrl}/api/skipSegments?videoID=${videoID}`)
		).json();
		assert.deepEqual(afterReject, []);

		// 合法多段提交：全部落库
		res = await post({
			videoID,
			segments: [
				{ segment: [1, 2], category: "sponsor" },
				{ segment: [10, 20], category: "intro" },
			],
		});
		assert.equal(res.status, 200);
		const created = await res.json();
		assert.equal(created.length, 2);
		assert.ok(created.every((item) => /^[a-f0-9]{65}$/.test(item.UUID)));
		const listed = await (
			await fetch(`${baseUrl}/api/skipSegments?videoID=${videoID}`)
		).json();
		assert.equal(listed.length, 2);
		assert.deepEqual(listed.map((seg) => seg.category).sort(), ["intro", "sponsor"]);

		// HEAD 只回头部
		res = await fetch(`${baseUrl}/api/skipSegments?videoID=${videoID}`, {
			method: "HEAD",
		});
		assert.equal(res.status, 200);
		assert.equal(await res.text(), "");

		// 超大请求体
		res = await post("x".repeat(600 * 1024));
		assert.equal(res.status, 413);
	} finally {
		await mirror.close();
		removeDir(tmpDir);
	}
});

test("DB: KV prune validates limits, honours per-path limits, and breaks updated_at ties deterministically", () => {
	const tmpDir = makeTempDir();
	const db = openMirrorDb(path.join(tmpDir, "kv.sqlite"));
	const put = (key, at) => db.putKvCache(key, 200, "application/json", "{}", null, at);
	try {
		for (const bad of [undefined, null, 0, -1, 1.5, "5", Number.NaN, 1e20]) {
			assert.throws(() => db.pruneKvPath("/api/x", bad), RangeError, String(bad));
			assert.throws(() => db.planKvPrune(bad), RangeError, String(bad));
		}
		for (const bad of [undefined, "", "api/x", "/api/x?a=1"]) {
			assert.throws(() => db.pruneKvPath(bad, 2), TypeError, String(bad));
		}
		for (const bad of [null, [], "x"]) {
			assert.throws(() => db.planKvPrune(2, bad), TypeError, JSON.stringify(bad));
		}
		for (const bad of [0, 1.5, "5"]) {
			assert.throws(() => db.planKvPrune(2, { "/api/y": bad }), RangeError, String(bad));
		}
		for (const bad of [undefined, 0, 1.5]) {
			assert.throws(() => db.runKvPrunePlan(bad), RangeError, String(bad));
		}
		// Same updated_at for every row: survivors must not depend on scan order
		for (let i = 0; i < 5; i++) put(`/api/x?n=${i}`, 1000);
		put("/api/x", 1);
		// Neighbouring paths that share the "/api/x" prefix must not be touched
		for (let i = 0; i < 5; i++) put(`/api/x/list?n=${i}`, i);
		assert.equal(db.pruneKvPath("/api/x", 2), 3);
		assert.ok(db.getKvCache("/api/x?n=4"));
		assert.ok(db.getKvCache("/api/x?n=3"));
		assert.equal(db.getKvCache("/api/x?n=2"), null);
		assert.ok(db.getKvCache("/api/x"), "query-less key is never evicted");
		assert.equal(db.getStats().kvEntries, 8);
		assert.equal(db.pruneKvPath("/api/x", 2), 0);

		// planKvPrune applies per-path limits and the same tie-breaker
		for (let i = 0; i < 5; i++) put(`/api/y?n=${i}`, 1000);
		assert.equal(db.planKvPrune(1, { "/api/y": 3 }), 1 + 4 + 2);
		while (!db.runKvPrunePlan(100).done) {}
		assert.ok(db.getKvCache("/api/x?n=4"));
		assert.equal(db.getKvCache("/api/x?n=3"), null);
		assert.ok(db.getKvCache("/api/x/list?n=4"));
		assert.equal(db.getKvCache("/api/x/list?n=3"), null);
		assert.ok(db.getKvCache("/api/y?n=2"));
		assert.equal(db.getKvCache("/api/y?n=1"), null);
		assert.ok(db.getKvCache("/api/x"));
	} finally {
		db.close();
		removeDir(tmpDir);
	}
});

test("DB: planKvPrune sorts once, then runKvPrunePlan deletes in batches and skips rows updated after planning", () => {
	const tmpDir = makeTempDir();
	const db = openMirrorDb(path.join(tmpDir, "kv.sqlite"));
	const put = (key, at) => db.putKvCache(key, 200, "application/json", "{}", null, at);
	try {
		for (let i = 0; i < 12; i++) put(`/api/x?n=${i}`, i);
		assert.equal(db.planKvPrune(2), 10);
		// A row refreshed after planning must survive even though it was planned for deletion
		put("/api/x?n=0", 100);
		const batches = [];
		for (;;) {
			const { removed, done } = db.runKvPrunePlan(4);
			batches.push(removed);
			if (done) break;
		}
		// 10 planned rows in batches of 4; the refreshed one is skipped (and VACUUM-safe, see below)
		assert.equal(batches.length, 3);
		assert.ok(batches.every((n) => n <= 4));
		assert.equal(batches.reduce((a, b) => a + b, 0), 9);
		assert.ok(db.getKvCache("/api/x?n=0"));
		assert.ok(db.getKvCache("/api/x?n=11"));
		assert.ok(db.getKvCache("/api/x?n=10"));
		assert.equal(db.getKvCache("/api/x?n=9"), null);
		assert.equal(db.getStats().kvEntries, 3);
		assert.equal(db.planKvPrune(1000), 0);
	} finally {
		db.close();
		removeDir(tmpDir);
	}
});

test("DB: KV prune plan targets cache keys, so VACUUM renumbering rowids cannot delete other rows", async () => {
	const { DatabaseSync } = await import("node:sqlite");
	const tmpDir = makeTempDir();
	const file = path.join(tmpDir, "kv.sqlite");
	const db = openMirrorDb(file);
	const put = (key, at) => db.putKvCache(key, 200, "application/json", "{}", null, at);
	try {
		for (let i = 0; i < 5; i++) put(`/api/x?n=${i}`, 1);
		assert.equal(db.planKvPrune(2), 3);
		// Another connection removes a row, adds unrelated rows with the same updated_at, and vacuums
		const other = new DatabaseSync(file);
		other.exec("DELETE FROM kv_cache WHERE cache_key = '/api/x?n=0'");
		const ins = other.prepare(
			"INSERT INTO kv_cache (cache_key, status, content_type, payload_gz, etag, updated_at) VALUES (?, 200, 'a', ?, NULL, 1)",
		);
		for (let i = 0; i < 5; i++) ins.run(`/api/a${i}`, zlib.gzipSync("{}"));
		other.exec("VACUUM");
		// VACUUM may renumber rowids of tables without an INTEGER PRIMARY KEY; force the worst case:
		// the freed rowid of a planned row now belongs to an unrelated row with the same updated_at
		other.exec("UPDATE kv_cache SET rowid = 1 WHERE cache_key = '/api/a0' AND NOT EXISTS (SELECT 1 FROM kv_cache WHERE rowid = 1)");
		assert.equal(other.prepare("SELECT cache_key FROM kv_cache WHERE rowid = 1").get().cache_key, "/api/a0");
		other.close();
		while (!db.runKvPrunePlan(100).done) {}
		for (let i = 0; i < 5; i++) assert.ok(db.getKvCache(`/api/a${i}`) !== null, `/api/a${i}`);
		assert.equal(db.getKvCache("/api/x?n=1"), null);
		assert.equal(db.getKvCache("/api/x?n=2"), null);
		assert.ok(db.getKvCache("/api/x?n=3"));
		assert.ok(db.getKvCache("/api/x?n=4"));
	} finally {
		db.close();
		removeDir(tmpDir);
	}
});

test("VPS server: start() prunes accumulated KV entries in the background after listening", async () => {
	const tmpDir = makeTempDir();
	const db = openMirrorDb(path.join(tmpDir, "bsb-mirror.sqlite"));
	for (let i = 0; i < 150; i++) {
		db.putKvCache(`/api/overview?n=${i}`, 200, "application/json", "{}", null, i);
	}
	db.putKvCache("/api/overview", 200, "application/json", "{}", null, 0);
	// Per-video path has its own (larger) limit, so 150 rows stay
	for (let i = 0; i < 150; i++) {
		db.putKvCache(`/api/contentLabels?videoID=BV${i}`, 200, "application/json", "{}", null, i);
	}
	db.close();

	const infos = [];
	const mirror = createMirrorServer({
		host: "127.0.0.1",
		port: 0,
		dataDir: tmpDir,
		syncEnabled: false,
		kvMaxEntries: 100,
		logger: { info: (m) => infos.push(m), warn() {}, error() {} },
	});
	try {
		assert.equal(mirror.db.getStats().kvEntries, 301);
		const addr = await mirror.start();
		// Listening and readiness do not wait for the prune
		assert.equal(mirror.db.getStats().kvEntries, 301);
		assert.equal((await fetch(`http://127.0.0.1:${addr.port}/api/ready`)).status, 200);
		assert.equal(await mirror.waitForStartupPrune(), 50);
		assert.equal(mirror.db.getStats().kvEntries, 251);
		assert.ok(mirror.db.getKvCache("/api/contentLabels?videoID=BV0"));
		assert.ok(mirror.db.getKvCache("/api/overview"));
		assert.ok(mirror.db.getKvCache("/api/overview?n=149"));
		assert.equal(mirror.db.getKvCache("/api/overview?n=49"), null);
		assert.ok(infos.some((m) => m.includes("pruned 50 cached entries on startup")));
	} finally {
		await mirror.close();
		removeDir(tmpDir);
	}
});

test("VPS SQLite: insertLocalSegmentsBatch 任一行失败时整体回滚", () => {
	const tmpDir = makeTempDir("bsb-batch-");
	const db = openMirrorDb(path.join(tmpDir, "batch.sqlite"));
	const videoID = "BV1BatchRollback";
	const row = (uuid, overrides = {}) => ({
		uuid,
		videoID,
		category: "sponsor",
		actionType: "skip",
		startTime: 1,
		endTime: 2,
		videoDuration: 10,
		locked: 0,
		votes: 0,
		description: "",
		userID: "",
		timeSubmitted: 1_000_000,
		...overrides,
	});

	try {
		assert.throws(() =>
			db.insertLocalSegmentsBatch([
				row("a".repeat(65)),
				row("b".repeat(65), { category: null }),
			]),
		);
		assert.deepEqual(db.getLocalSegmentsByVideo(videoID), []);
		// 回滚连同 local_revision 一起撤销
		assert.equal(db.getMeta("local_revision", "0"), "0");

		const inserted = db.insertLocalSegmentsBatch([
			row("c".repeat(65)),
			row("d".repeat(65), { category: "intro" }),
		]);
		assert.equal(inserted.length, 2);
		assert.equal(db.getLocalSegmentsByVideo(videoID).length, 2);
	} finally {
		db.close();
		removeDir(tmpDir);
	}
});

test("Syncer: strips weak W/ prefix on ETag so upstream returns 304 Not Modified", async () => {
	const tmpDir = makeTempDir("bsb-sync-");
	const db = openMirrorDb(path.join(tmpDir, "sync.sqlite"));
	const receivedIfNoneMatch = [];

	const upstream = await startHttpMock((req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		const inm = req.headers["if-none-match"] || null;
		if (url.pathname === "/api/skipSegments/0000") {
			receivedIfNoneMatch.push(inm);
			if (inm === '"skipSegmentsHash;0000;YouTube;999;sig"') {
				res.statusCode = 304;
				res.setHeader("etag", '"skipSegmentsHash;0000;YouTube;999;sig"');
				res.end();
				return;
			}
			res.setHeader("content-type", "application/json");
			res.setHeader("etag", 'W/"skipSegmentsHash;0000;YouTube;999;sig"');
			res.end(JSON.stringify([{ videoID: "BV1000", segments: [] }]));
			return;
		}
		res.setHeader("content-type", "application/json");
		res.end("{}");
	});

	try {
		const syncer = createSyncer({
			db,
			upstreamOrigin: upstream.url,
			ratePerSec: 100,
			concurrency: 1,
			syncSupplementary: false,
		});

		await syncer.runPass({ endpoints: ["skipSegments"], startIndex: 0, endIndex: 1 });
		await syncer.runPass({ endpoints: ["skipSegments"], startIndex: 0, endIndex: 1 });

		assert.equal(receivedIfNoneMatch[0], null);
		assert.equal(
			receivedIfNoneMatch[1],
			'"skipSegmentsHash;0000;YouTube;999;sig"',
		);
		const stats = db.getStats();
		assert.equal(Number(stats.meta.sync_304_count), 1);
	} finally {
		db.close();
		await upstream.close();
		removeDir(tmpDir);
	}
});

test("Offline CSV importer: seeds SQLite from sponsorTimes.csv and lockCategories.csv with zero upstream", async () => {
	const tmpDir = makeTempDir("bsb-import-");
	const csvDir = path.join(tmpDir, "csv");
	const dataDir = path.join(tmpDir, "data");
	fs.mkdirSync(csvDir, { recursive: true });

	const bvVis = "BV1CsvVisible";
	const bvHidden = "BV1CsvHidden";
	const prefixVis = sha256Hex(bvVis).slice(0, 4);

	fs.writeFileSync(
		path.join(csvDir, "sponsorTimes.csv"),
		[
			"videoID,cid,startTime,endTime,votes,locked,UUID,userID,timeSubmitted,views,category,actionType,service,videoDuration,hidden,shadowHidden,hashedVideoID,description",
			`${bvVis},777,12.5,33.0,5,0,${"e".repeat(65)},user1,1700000000000,10,sponsor,skip,YouTube,300,0,0,${sha256Hex(bvVis)},"quoted, desc"`,
			`${bvHidden},888,1.0,5.0,-3,0,${"f".repeat(65)},user2,1700000000000,1,sponsor,skip,YouTube,100,0,0,${sha256Hex(bvHidden)},downvoted`,
			`${bvVis},777,40.0,50.0,1,0,${"1".repeat(65)},user3,1700000000000,2,intro,skip,YouTube,300,1,0,${sha256Hex(bvVis)},hidden`,
		].join("\n"),
		"utf8",
	);

	fs.writeFileSync(
		path.join(csvDir, "lockCategories.csv"),
		[
			"videoID,category,actionType,reason,hashedVideoID",
			`${bvVis},sponsor,skip,all marked,${sha256Hex(bvVis)}`,
		].join("\n"),
		"utf8",
	);

	const db = openMirrorDb(path.join(dataDir, "bsb-mirror.sqlite"));
	const summary = await importFromPath(csvDir, db);
	assert.equal(summary.segmentsImported, 1);
	assert.equal(summary.locksImported, 1);
	db.close();

	// Start server pointing to an unreachable upstream port and verify imported data serves 200
	const mirror = createMirrorServer({
		host: "127.0.0.1",
		port: 0,
		dataDir,
		upstreamPrimary: "http://127.0.0.1:1",
		upstreamTimeoutMs: 200,
		syncEnabled: false,
	});

	try {
		const addr = await mirror.start();
		const baseUrl = `http://127.0.0.1:${addr.port}`;

		const rSeg = await fetch(`${baseUrl}/api/skipSegments/${prefixVis}`);
		assert.equal(rSeg.status, 200);
		const segJson = await rSeg.json();
		assert.equal(segJson.length, 1);
		assert.equal(segJson[0].videoID, bvVis);
		assert.equal(segJson[0].segments[0].description, "quoted, desc");

		const rByVid = await fetch(`${baseUrl}/api/skipSegments?videoID=${bvVis}`);
		assert.equal(rByVid.status, 200);
		assert.equal((await rByVid.json()).length, 1);

		const rLock = await fetch(`${baseUrl}/api/lockCategories?videoID=${bvVis}`);
		assert.equal(rLock.status, 200);
		assert.deepEqual((await rLock.json()).categories, ["sponsor"]);
	} finally {
		await mirror.close();
		removeDir(tmpDir);
	}
});

function buildStoredZipBuffer(entries) {
	const zlib = globalThis.__bsbTestZlib || null;
	if (!zlib) {
		throw new Error("zlib not preloaded");
	}
	const localChunks = [];
	const centralChunks = [];
	let offset = 0;

	for (const entry of entries) {
		const nameBuf = Buffer.from(entry.name, "utf8");
		const dataBuf = Buffer.isBuffer(entry.content)
			? entry.content
			: Buffer.from(String(entry.content), "utf8");
		const crc = zlib.crc32(dataBuf) >>> 0;

		const localHeader = Buffer.alloc(30);
		localHeader.writeUInt32LE(0x04034b50, 0);
		localHeader.writeUInt16LE(20, 4);
		localHeader.writeUInt16LE(0, 6);
		localHeader.writeUInt16LE(0, 8);
		localHeader.writeUInt16LE(0, 10);
		localHeader.writeUInt16LE(0, 12);
		localHeader.writeUInt32LE(crc, 14);
		localHeader.writeUInt32LE(dataBuf.length, 18);
		localHeader.writeUInt32LE(dataBuf.length, 22);
		localHeader.writeUInt16LE(nameBuf.length, 26);
		localHeader.writeUInt16LE(0, 28);

		localChunks.push(localHeader, nameBuf, dataBuf);

		const centralHeader = Buffer.alloc(46);
		centralHeader.writeUInt32LE(0x02014b50, 0);
		centralHeader.writeUInt16LE(20, 4);
		centralHeader.writeUInt16LE(20, 6);
		centralHeader.writeUInt16LE(0, 8);
		centralHeader.writeUInt16LE(0, 10);
		centralHeader.writeUInt16LE(0, 12);
		centralHeader.writeUInt16LE(0, 14);
		centralHeader.writeUInt32LE(crc, 16);
		centralHeader.writeUInt32LE(dataBuf.length, 20);
		centralHeader.writeUInt32LE(dataBuf.length, 24);
		centralHeader.writeUInt16LE(nameBuf.length, 28);
		centralHeader.writeUInt16LE(0, 30);
		centralHeader.writeUInt16LE(0, 32);
		centralHeader.writeUInt16LE(0, 34);
		centralHeader.writeUInt16LE(0, 36);
		centralHeader.writeUInt32LE(0, 38);
		centralHeader.writeUInt32LE(offset, 42);

		centralChunks.push(centralHeader, nameBuf);
		offset += localHeader.length + nameBuf.length + dataBuf.length;
	}

	const centralDir = Buffer.concat(centralChunks);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(0, 4);
	eocd.writeUInt16LE(0, 6);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(centralDir.length, 12);
	eocd.writeUInt32LE(offset, 16);
	eocd.writeUInt16LE(0, 20);

	return Buffer.concat([...localChunks, centralDir, eocd]);
}

test("VPS server: default on-demand mode (even with legacy SYNC_ENABLED=true) performs zero 65,536-prefix scans and uses ETag 304 SWR", async () => {
	const tmpDir = makeTempDir("bsb-ondemand-");
	const bv = "BV1OnDemandOnly";
	const prefix4 = sha256Hex(bv).slice(0, 4);
	const upstreamCalls = [];

	const upstream = await startHttpMock((req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		upstreamCalls.push({
			path: url.pathname,
			ifNoneMatch: req.headers["if-none-match"] || null,
		});
		if (url.pathname === `/api/skipSegments/${prefix4}`) {
			if (req.headers["if-none-match"] === '"etag-ondemand-1"') {
				res.statusCode = 304;
				res.setHeader("etag", '"etag-ondemand-1"');
				res.end();
				return;
			}
			res.setHeader("content-type", "application/json; charset=utf-8");
			res.setHeader("etag", 'W/"etag-ondemand-1"');
			res.end(
				JSON.stringify([
					{
						videoID: bv,
						segments: [
							{
								cid: "3001",
								category: "sponsor",
								actionType: "skip",
								segment: [10, 20],
								UUID: "9".repeat(65),
								videoDuration: 100,
								locked: 0,
								votes: 1,
								description: "on-demand",
							},
						],
					},
				]),
			);
			return;
		}
		res.statusCode = 404;
		res.end("Not Found");
	});

	const prevSyncEnabled = process.env.SYNC_ENABLED;
	const prevSyncMode = process.env.SYNC_MODE;
	process.env.SYNC_ENABLED = "true";
	delete process.env.SYNC_MODE;

	const mirror = createMirrorServer({
		host: "127.0.0.1",
		port: 0,
		dataDir: tmpDir,
		upstreamPrimary: upstream.url,
		cacheTtlSec: 0.05,
		logger: { info() {}, warn() {}, error() {} },
	});

	try {
		const addr = await mirror.start();
		const baseUrl = `http://127.0.0.1:${addr.port}`;

		// Wait to ensure no background 65,536-prefix scan begins
		await new Promise((resolve) => setTimeout(resolve, 120));
		assert.equal(upstreamCalls.length, 0);

		const statusJson = await (await fetch(`${baseUrl}/api/status`)).json();
		assert.equal(statusJson.sync.mode, "on-demand");

		// First query fetches only this prefix
		const r1 = await fetch(`${baseUrl}/api/skipSegments/${prefix4}`);
		assert.equal(r1.status, 200);
		assert.equal(r1.headers.get("X-BSB-Data-Source"), "upstream-live");
		assert.equal(upstreamCalls.length, 1);

		// Immediate second query hits local SQLite with 0 upstream requests
		const r2 = await fetch(`${baseUrl}/api/skipSegments/${prefix4}`);
		assert.equal(r2.status, 200);
		assert.equal(r2.headers.get("X-BSB-Data-Source"), "local-sqlite");
		assert.equal(upstreamCalls.length, 1);

		// Wait for cache TTL (50ms) and trigger SWR conditional 304 refresh
		await new Promise((resolve) => setTimeout(resolve, 70));
		const r3 = await fetch(`${baseUrl}/api/skipSegments/${prefix4}`);
		assert.equal(r3.status, 200);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(upstreamCalls.length, 2);
		assert.equal(upstreamCalls[1].ifNoneMatch, '"etag-ondemand-1"');
	} finally {
		if (prevSyncEnabled === undefined) delete process.env.SYNC_ENABLED;
		else process.env.SYNC_ENABLED = prevSyncEnabled;
		if (prevSyncMode === undefined) delete process.env.SYNC_MODE;
		else process.env.SYNC_MODE = prevSyncMode;
		await mirror.close();
		await upstream.close();
		removeDir(tmpDir);
	}
});

test("Syncer: mode=once runs at most once when last_full_sync_at is unset and skips on restart", async () => {
	const tmpDir = makeTempDir("bsb-once-");
	const db = openMirrorDb(path.join(tmpDir, "once.sqlite"));
	let calls = 0;

	try {
		db.setMeta("last_full_sync_at", String(Date.now()));
		const syncer = createSyncer({
			db,
			upstreamOrigin: "http://127.0.0.1:1",
			mode: "once",
			fetchImpl: async () => {
				calls += 1;
				throw new Error("Should not fetch when already synced once");
			},
			logger: { info() {}, warn() {}, error() {} },
		});
		await syncer.start();
		await syncer.stop();
		assert.equal(calls, 0);
	} finally {
		db.close();
		removeDir(tmpDir);
	}
});

test("Syncer & Server: SYNC_MODE=dump imports zip in 1 request and uses ETag 304 on subsequent sync", async () => {
	globalThis.__bsbTestZlib = await import("node:zlib");
	const tmpDir = makeTempDir("bsb-dump-");
	const bvDump = "BV1DumpZipSync";
	const prefixDump = sha256Hex(bvDump).slice(0, 4);
	const zipBuf = buildStoredZipBuffer([
		{
			name: "sponsorTimes.csv",
			content: [
				"videoID,cid,startTime,endTime,votes,locked,UUID,userID,timeSubmitted,views,category,actionType,service,videoDuration,hidden,shadowHidden,hashedVideoID,description",
				`${bvDump},888,15.0,30.0,3,0,${"7".repeat(65)},u1,1700000000000,5,sponsor,skip,YouTube,200,0,0,${sha256Hex(bvDump)},dump-sync`,
			].join("\n"),
		},
	]);

	const dumpRequests = [];
	const dumpServer = await startHttpMock((req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		dumpRequests.push({
			path: url.pathname,
			ifNoneMatch: req.headers["if-none-match"] || null,
		});
		if (url.pathname === "/database.zip") {
			if (req.headers["if-none-match"] === '"dump-v1"') {
				res.statusCode = 304;
				res.setHeader("etag", '"dump-v1"');
				res.end();
				return;
			}
			res.setHeader("content-type", "application/zip");
			res.setHeader("etag", 'W/"dump-v1"');
			res.end(zipBuf);
			return;
		}
		res.statusCode = 404;
		res.end("Not Found");
	});

	const mirror = createMirrorServer({
		host: "127.0.0.1",
		port: 0,
		dataDir: tmpDir,
		upstreamPrimary: "",
		syncMode: "dump",
		syncDumpUrl: `${dumpServer.url}/database.zip`,
		syncEnabled: false,
		logger: { info() {}, warn() {}, error() {} },
	});

	try {
		const addr = await mirror.start();
		const baseUrl = `http://127.0.0.1:${addr.port}`;

		const first = await mirror.syncer.syncDump();
		assert.equal(first.status, 200);
		assert.equal(first.notModified, false);
		assert.equal(first.summary.segmentsImported, 1);

		const rSeg = await fetch(`${baseUrl}/api/skipSegments/${prefixDump}`);
		assert.equal(rSeg.status, 200);
		const segJson = await rSeg.json();
		assert.equal(segJson.length, 1);
		assert.equal(segJson[0].videoID, bvDump);

		const second = await mirror.syncer.syncDump();
		assert.equal(second.status, 304);
		assert.equal(second.notModified, true);
		assert.equal(dumpRequests.length, 2);
		assert.equal(dumpRequests[1].ifNoneMatch, '"dump-v1"');
	} finally {
		await mirror.close();
		await dumpServer.close();
		removeDir(tmpDir);
	}
});

test("CLI entry points run through an app directory symlink", async (t) => {
	const tmpDir = makeTempDir("bsb-cli-symlink-");
	t.after(() => removeDir(tmpDir));
	const appDir = path.join(tmpDir, "app");
	fs.symlinkSync(path.resolve("vps"), appDir, "dir");
	const env = {
		...process.env,
		DATA_DIR: path.join(tmpDir, "data"),
		DB_PATH: path.join(tmpDir, "data", "bsb-mirror.sqlite"),
		HOST: "127.0.0.1",
		PORT: "0",
		UPSTREAM_PRIMARY: "",
		SYNC_ENABLED: "false",
	};
	const missing = spawnSync(process.execPath, [path.join(appDir, "import-csv.mjs"), path.join(tmpDir, "missing.zip")], { env, encoding: "utf8" });
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /Input path does not exist/);

	fs.writeFileSync(path.join(tmpDir, "lockCategories.csv"), "videoID,category\nBVtest,sponsor\n");
	const imported = spawnSync(process.execPath, [path.join(appDir, "import-csv.mjs"), tmpDir], { env, encoding: "utf8" });
	assert.equal(imported.status, 0, imported.stderr);
	assert.equal(JSON.parse(imported.stdout).locksImported, 1);

	const synced = spawnSync(process.execPath, [path.join(appDir, "sync.mjs"), "--once", "--upstream", "http://127.0.0.1:1"], { env, encoding: "utf8" });
	assert.equal(synced.status, 1);
	assert.match(synced.stderr, /Refusing to scan all 65,536 prefixes/);

	const server = spawn(process.execPath, [path.join(appDir, "server.mjs")], { env });
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("Server did not start through app symlink")), 5000);
		t.after(() => clearTimeout(timer));
		server.once("error", reject);
		server.once("exit", (code) => reject(new Error(`Server exited before listening: ${code}`)));
		server.stdout.on("data", (data) => {
			if (data.toString().includes("[bsb-mirror] Listening on")) resolve();
		});
		t.after(() => new Promise((done) => {
			if (server.exitCode !== null) return done();
			server.once("exit", done);
			server.kill("SIGTERM");
		}));
	});
});

test("Syncer CLI: refuses implicit 65,536-prefix crawl without --full-crawl or explicit range", async () => {
	const res = spawnSync(
		process.execPath,
		["vps/sync.mjs", "--once", "--upstream", "http://127.0.0.1:1"],
		{ encoding: "utf8" },
	);
	assert.notEqual(res.status, 0);
	assert.match(res.stderr, /Refusing to scan all 65,536 prefixes/);
});
