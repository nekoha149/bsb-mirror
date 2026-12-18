import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { handleBsbRequest } from "../functions/_proxy.js";
import handler from "./api/index.mjs";
import { createMirrorDb, sha256Hex, videoPrefix4 } from "./lib/db.mjs";
import {
	createLocalApi,
	createLocalApiFromEnv,
	resolveTursoConfig,
} from "./lib/local-api.mjs";
import {
	createTursoDriver,
	encodeArg,
	normalizeTursoUrl,
} from "./lib/turso.mjs";
import { createSqliteDriver } from "./test/sqlite-driver.mjs";

test("Vercel 入口：节点模式，未配置持久层时兜底转发上游", async (t) => {
	const keys = Object.keys(process.env).filter((key) => key.startsWith("BSB_"));
	const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
	for (const key of keys) delete process.env[key];
	t.after(() => {
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("BSB_")) delete process.env[key];
		}
		Object.assign(process.env, saved);
	});

	const request = (path, init) =>
		handler.fetch(new Request(`https://mirror.example${path}`, init));

	await t.test("没有 TURSO 变量且没有上游时明确报错", async () => {
		const res = await request("/api/skipSegments?videoID=test");
		assert.equal(res.status, 503);
		assert.equal((await res.json()).error, "upstream_not_configured");
		assert.equal(res.headers.get("x-bsb-mirror"), "bsb-vercel-mirror");
		assert.equal(res.headers.get("vercel-cdn-cache-control"), "no-store");
		const info = await request("/mirror");
		assert.equal((await info.json()).configured, false);
		const head = await request("/", { method: "HEAD" });
		assert.equal(await head.text(), "");
		const options = await request("/api/skipSegments", { method: "OPTIONS" });
		assert.equal(options.status, 204);
		assert.equal(options.headers.get("access-control-allow-origin"), "*");
	});

	await t.test("capabilities 与 status 由节点自己回应，不外泄上游的 primary 身份", async () => {
		const caps = await request("/api/capabilities");
		assert.equal(caps.status, 200);
		const body = await caps.json();
		assert.equal(body.role, "mirror");
		assert.equal(body.apiVersion, 1);
		assert.equal(body.upstreamConfigured, false);
		assert.equal(caps.headers.get("x-bsb-data-source"), "mirror-capabilities");

		const status = await request("/api/status");
		const statusBody = await status.json();
		// bsb-server 规范字段一个都不能少
		for (const field of [
			"uptime",
			"commit",
			"db",
			"startTime",
			"processTime",
			"redisProcessTime",
			"loadavg",
			"connections",
			"statusRequests",
			"hostname",
			"postgresStats",
			"postgresPrivateStats",
			"redisStats",
			"role",
		]) {
			assert.ok(field in statusBody, `缺少字段 ${field}`);
		}
		assert.equal(statusBody.role, "mirror");
		assert.equal(statusBody.db, 47);
		assert.deepEqual(statusBody.postgresStats.pool, { total: 0, idle: 0, waiting: 0 });
		assert.deepEqual(Object.keys(statusBody.redisStats).sort(), [
			"activeRequests",
			"avgReadTime",
			"avgWriteTime",
			"lastInvalidation",
			"lastInvalidationMessage",
			"memoryCacheHits",
			"memoryCacheLength",
			"memoryCacheSize",
			"memoryCacheTotalHits",
			"writeRequests",
		]);
		assert.equal(typeof statusBody.uptime, "number");
		assert.ok(statusBody.statusRequests >= 1);

		const uptimeField = await request("/api/status/uptime");
		assert.equal(uptimeField.status, 200);
		assert.match(await uptimeField.text(), /^\d+\.\d{3}$/);
		const roleField = await request("/api/status/role");
		assert.equal(await roleField.text(), '"mirror"');

		const mirror = await (await request("/mirror")).json();
		assert.equal(mirror.role, "mirror");
		assert.equal(mirror.db, 47);
	});

	await t.test("没有持久层时 / 重定向不会因响应头不可变而 500", async () => {
		process.env.BSB_PRIMARY_ORIGIN = "https://primary.example";
		const res = await request("/");
		assert.equal(res.status, 302);
		assert.equal(res.headers.get("location"), "https://primary.example/");
		assert.equal(res.headers.get("x-bsb-mirror"), "bsb-vercel-mirror");
		assert.equal(res.headers.get("vercel-cdn-cache-control"), "no-store");
	});
});

test("数据库不可用时兜底转发上游", async (t) => {
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		calls.push({
			url: String(url),
			method: init?.method,
			body: init?.body ? new TextDecoder().decode(init.body) : "",
		});
		return new Response(JSON.stringify([{ from: "upstream" }]), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	});

	await t.test("未配置 Turso 时转发上游", async () => {
		calls.length = 0;
		const res = await handleBsbRequest({
			request: new Request(
				"https://mirror.example/api/skipSegments?videoID=BV1xx411c7mu",
			),
			env: { BSB_UPSTREAMS: "https://upstream.example" },
			localApi: null,
			requireLocalApi: true,
		});
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("x-bsb-data-source"), "upstream-fallback");
		assert.deepEqual(await res.json(), [{ from: "upstream" }]);
		assert.equal(calls.length, 1);
		assert.equal(
			calls[0].url,
			"https://upstream.example/api/skipSegments?videoID=BV1xx411c7mu",
		);
	});

	await t.test("数据库报错时读请求转发上游", async () => {
		const failingDb = new Proxy(
			{},
			{
				get() {
					return async () => {
						throw new Error("turso down");
					};
				},
			},
		);
		const localApi = createLocalApi({ db: failingDb, env: { BSB_DB_MODE: "fallback" } });
		calls.length = 0;
		const res = await handleBsbRequest({
			request: new Request(
				"https://mirror.example/api/skipSegments?videoID=BV1xx411c7mu",
			),
			env: { BSB_UPSTREAMS: "https://upstream.example" },
			localApi,
			requireLocalApi: true,
		});
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("x-bsb-data-source"), "upstream-fallback");
		assert.deepEqual(await res.json(), [{ from: "upstream" }]);
		assert.equal(calls.length, 1);
	});

	await t.test("数据库报错时写请求转发上游", async () => {
		const failingDb = new Proxy(
			{},
			{
				get() {
					return async () => {
						throw new Error("turso down");
					};
				},
			},
		);
		const localApi = createLocalApi({ db: failingDb, env: { BSB_DB_MODE: "fallback" } });
		const payload = JSON.stringify({
			videoID: "BV1xx411c7mu",
			segments: [{ segment: [1, 2], category: "sponsor" }],
		});
		calls.length = 0;
		const res = await handleBsbRequest({
			request: new Request("https://mirror.example/api/skipSegments", {
				method: "POST",
				body: payload,
				headers: { "content-type": "application/json" },
			}),
			env: { BSB_UPSTREAMS: "https://upstream.example" },
			localApi,
			requireLocalApi: true,
		});
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("x-bsb-data-source"), "upstream-fallback");
		assert.equal(calls.length, 1);
		assert.equal(calls[0].method, "POST");
		assert.equal(calls[0].body, payload);
	});
});

test("共享代理（EdgeOne 路径）仍然转发上游", async (t) => {
	const keys = Object.keys(process.env).filter((key) => key.startsWith("BSB_"));
	const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
	t.after(() => {
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("BSB_")) delete process.env[key];
		}
		Object.assign(process.env, saved);
	});

	const request = (path, init, env = process.env) =>
		handleBsbRequest({ request: new Request(`https://mirror.example${path}`, init), env });

	process.env.BSB_UPSTREAMS = "https://primary.example,https://fallback.example";
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		calls.push({ url, ...init });
		if (url.startsWith("https://primary.example")) {
			return new Response("unavailable", { status: 503 });
		}
		return new Response(init.method === "HEAD" ? null : "[]", {
			headers: { ETag: '"test"' },
		});
	});

	await t.test("读取保留路径、参数、ETag，支持故障切换与 CDN 缓存", async () => {
		const res = await request("/api/skipSegments/abcd?categories=sponsor");
		assert.equal(res.status, 200);
		assert.equal(await res.text(), "[]");
		assert.equal(calls.length, 2);
		assert.equal(
			calls[1].url,
			"https://fallback.example/api/skipSegments/abcd?categories=sponsor",
		);
		assert.equal(res.headers.get("etag"), '"test"');
		assert.equal(res.headers.get("x-bsb-upstream"), "upstream-2");
	});

	await t.test("写入保留原始请求体与授权，不缓存", async () => {
		const body = '{"videoID":"test","segment":[1,2]}';
		const res = await request("/api/skipSegments", {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer test" },
			body,
		});
		assert.equal(res.status, 200);
		assert.equal(calls.at(-1).method, "POST");
		assert.equal(new TextDecoder().decode(calls.at(-1).body), body);
		assert.equal(calls.at(-1).headers.get("authorization"), "Bearer test");
		assert.equal(res.headers.get("cache-control"), "no-store");
	});
});

test("部署路由只把非 .well-known 的请求交给函数", async () => {
	const config = JSON.parse(await readFile(new URL("./vercel.json", import.meta.url)));
	const sources = config.rewrites.map(({ source }) => source);
	assert.equal(sources.length, 2);
	assert.equal(sources[1], "/api/(.*)");
	assert.ok(config.rewrites.every(({ destination }) => destination === "/api/index"));
	// 命名参数（:path*）会被 Vercel 追加到查询串，导致上游报 Unknown query parameter
	for (const source of sources) {
		assert.ok(!/:[a-zA-Z_]/.test(source), `${source} 不应包含命名路径参数`);
	}
	// 兜底规则必须同时覆盖 / 与 /mirror，并排除 api/ 与 .well-known/
	const rootPattern = new RegExp(`^${sources[0]}$`);
	for (const path of ["/", "/mirror", "/mirror/", "/anything"]) {
		assert.ok(rootPattern.test(path), `${path} 未被兜底规则覆盖`);
	}
	for (const path of ["/api/status", "/.well-known/acme-challenge/x"]) {
		assert.ok(!rootPattern.test(path), `${path} 不应命中兜底规则`);
	}
});

test("节点模式下 / 返回状态对象，而不是跳去上游", async () => {
	const { db, localApi } = createLocalStack();
	const call = (path, env = { BSB_PRIMARY_ORIGIN: "https://bsb.prts.cc" }) =>
		handleBsbRequest({
			request: new Request(`https://mirror.example${path}`),
			env,
			localApi,
		});

	const res = await call("/");
	assert.equal(res.status, 200);
	assert.notEqual(res.headers.get("location"), "https://bsb.prts.cc/");
	const body = await res.json();
	assert.equal(body.role, "mirror");
	assert.equal(body.db, 47);
	assert.equal(body.upstreamPrimary, "https://bsb.prts.cc");

	const redirected = await call("/", { BSB_ROOT_REDIRECT: "https://example.org/" });
	assert.equal(redirected.status, 302);
	assert.equal(redirected.headers.get("location"), "https://example.org/");

	await db.putPrefixSnapshot("skipSegments", "abcd", []);
});

function pipelineResponse(rows, cols) {
	return new Response(
		JSON.stringify({
			results: [
				{
					type: "ok",
					response: {
						type: "execute",
						result: {
							cols: cols.map((name) => ({ name, decltype: "TEXT" })),
							rows,
							affected_row_count: 0,
							last_insert_rowid: null,
						},
					},
				},
				{ type: "ok", response: { type: "close" } },
			],
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
}

test("Turso SQL-over-HTTP 驱动", async (t) => {
	assert.equal(normalizeTursoUrl("libsql://demo.turso.io"), "https://demo.turso.io");
	assert.equal(normalizeTursoUrl("turso://demo.turso.io/"), "https://demo.turso.io");
	assert.deepEqual(encodeArg(new Uint8Array([104, 105])), {
		type: "blob",
		base64: "aGk=",
	});
	assert.deepEqual(encodeArg(2.5), { type: "float", value: 2.5 });

	const calls = [];
	const fetchImpl = async (url, init) => {
		calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
		return pipelineResponse(
			[
				[
					{ type: "text", value: "x" },
					{ type: "blob", base64: Buffer.from("hi").toString("base64") },
					{ type: "null" },
				],
			],
			["a", "b", "c"],
		);
	};

	const driver = createTursoDriver({
		url: "libsql://demo.turso.io",
		authToken: "token",
		fetchImpl,
	});

	await t.test("请求格式、鉴权与取值解码", async () => {
		const rows = await driver.all("SELECT * FROM demo WHERE a = ?", [1]);
		assert.equal(calls[0].url, "https://demo.turso.io/v2/pipeline");
		assert.equal(calls[0].headers.authorization, "Bearer token");
		assert.deepEqual(calls[0].body.requests[0].stmt.args, [
			{ type: "integer", value: "1" },
		]);
		assert.equal(calls[0].body.requests.at(-1).type, "close");
		assert.equal(rows[0].a, "x");
		assert.equal(new TextDecoder().decode(rows[0].b), "hi");
		assert.equal(rows[0].c, null);
	});

	await t.test("SQL 错误会被抛出", async () => {
		const failing = createTursoDriver({
			url: "libsql://demo.turso.io",
			authToken: "token",
			fetchImpl: async () =>
				new Response(
					JSON.stringify({
						results: [{ type: "error", error: { message: "no such table" } }],
					}),
					{ status: 200 },
				),
		});
		await assert.rejects(() => failing.all("SELECT 1"), /no such table/);
	});
});

function createLocalStack(env = {}, now = () => 1_000_000) {
	const driver = createSqliteDriver();
	const db = createMirrorDb(driver, { now });
	const localApi = createLocalApi({
		db,
		env: { BSB_DB_MODE: "local-first", ...env },
		now,
	});
	return { driver, db, localApi };
}

const SEED_VIDEO = "BV1xx411c7mu";
const SEED_PREFIX = videoPrefix4(SEED_VIDEO);

function seedSnapshot(db, videoID = SEED_VIDEO) {
	return db.putPrefixSnapshot("skipSegments", videoPrefix4(videoID), [
		{
			videoID,
			segments: [
				{
					cid: "100",
					category: "sponsor",
					actionType: "skip",
					segment: [1, 2],
					UUID: "seed-0001",
					votes: 0,
				},
			],
		},
	]);
}

test("Turso 持久层：本地读、写入兜底与投票", async (t) => {
	const { db, localApi } = createLocalStack();
	await seedSnapshot(db);

	const local = (path, init) =>
		handleBsbRequest({
			request: new Request(`https://mirror.example${path}`, init),
			env: {},
			localApi,
		});

	await t.test("无上游时按 prefix 提供本地快照与 ETag", async () => {
		const res = await local(`/api/skipSegments/${SEED_PREFIX}`);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("x-bsb-data-source"), "local-db");
		assert.match(res.headers.get("cache-control"), /s-maxage=60/);
		const etag = res.headers.get("etag");
		assert.match(etag, /"mirror-skipSegments;/);
		const body = await res.json();
		assert.equal(body.length, 1);
		assert.equal(body[0].videoID, SEED_VIDEO);
		assert.equal(body[0].segments.length, 1);

		const revalidated = await local(`/api/skipSegments/${SEED_PREFIX}`, {
			headers: { "If-None-Match": etag },
		});
		assert.equal(revalidated.status, 304);

		const skipped = await local(`/api/skipSegments/${SEED_PREFIX}`, {
			headers: { "X-SKIP-CACHE": "1" },
		});
		assert.equal(skipped.status, 200);
		assert.equal(skipped.headers.get("cache-control"), "no-store");
	});

	await t.test("按 videoID 与 category 过滤", async () => {
		const hit = await local(
			`/api/skipSegments?videoID=${SEED_VIDEO}&categories=${encodeURIComponent('["sponsor"]')}`,
		);
		assert.equal(hit.status, 200);
		const segments = await hit.json();
		assert.equal(segments.length, 1);
		assert.equal(segments[0].UUID, "seed-0001");

		const miss = await local(
			`/api/skipSegments?videoID=${SEED_VIDEO}&categories=${encodeURIComponent('["intro"]')}`,
		);
		assert.deepEqual(await miss.json(), []);
		assert.equal(miss.headers.get("cache-control"), "no-store");
	});

	await t.test("非法 prefix 返回 400", async () => {
		const res = await local("/api/skipSegments/zzzz");
		assert.equal(res.status, 400);
	});

	await t.test("异常输入：参数或请求体非法时返回 400，且不写库", async () => {
		const noVideo = await local("/api/skipSegments");
		assert.equal(noVideo.status, 400);
		assert.equal(await noVideo.text(), "videoID not specified");

		const badCategories = await local(
			`/api/skipSegments/${SEED_PREFIX}?categories=not-json`,
		);
		assert.equal(badCategories.status, 400);
		assert.equal(await badCategories.text(), "Invalid query parameter format.");

		const badActionTypes = await local(
			`/api/skipSegments/${SEED_PREFIX}?actionTypes=7`,
		);
		assert.equal(badActionTypes.status, 400);

		const badJson = await local("/api/skipSegments", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{oops",
		});
		assert.equal(badJson.status, 400);
		assert.equal(await badJson.text(), "Invalid JSON body.");

		const submit = (payload) =>
			local("/api/skipSegments", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			});

		for (const payload of [
			{},
			{ videoID: SEED_VIDEO },
			{ videoID: SEED_VIDEO, segments: [] },
			{ videoID: SEED_VIDEO, segments: [{ segment: [1] }] },
			{
				videoID: SEED_VIDEO,
				segments: [{ segment: [9, 8], category: "intro" }],
			},
			{
				videoID: SEED_VIDEO,
				segments: [{ segment: [9, 9], category: "intro" }],
			},
			{
				videoID: SEED_VIDEO,
				segments: [{ segment: [-1, 8], category: "intro" }],
			},
			{ videoID: SEED_VIDEO, segments: [{ segment: [1, 2] }] },
		]) {
			const res = await submit(payload);
			assert.equal(res.status, 400, `应拒绝 ${JSON.stringify(payload)}`);
		}

		// 合法项 + 非法项混排：整批拒绝，合法的那个也不能落库
		const before = await db.getLocalSegmentsByVideo(SEED_VIDEO);
		const mixed = await submit({
			videoID: SEED_VIDEO,
			segments: [
				{ segment: [5, 6], category: "intro" },
				{ segment: [9, 8], category: "intro" },
			],
		});
		assert.equal(mixed.status, 400);
		const after = await db.getLocalSegmentsByVideo(SEED_VIDEO);
		assert.equal(after.length, before.length);

		const head = await local(`/api/skipSegments?videoID=${SEED_VIDEO}`, {
			method: "HEAD",
		});
		assert.equal(head.status, 200);
		assert.equal(await head.text(), "");
	});

	await t.test("本地-first 模式：快照过期时交给上游", async () => {
		let clock = 1_000_000;
		const stack = createLocalStack({}, () => clock);
		await seedSnapshot(stack.db);
		clock += 3_600_000;
		const res = await handleBsbRequest({
			request: new Request(`https://mirror.example/api/skipSegments/${SEED_PREFIX}`),
			env: {},
			localApi: stack.localApi,
		});
		// 没有可用的上游，过期快照仍然作为兜底返回，但标记为本地数据源
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("x-bsb-data-source"), "local-db");
	});

	await t.test("提交在本地落库，随后可被读出", async () => {
		const res = await local("/api/skipSegments", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				videoID: SEED_VIDEO,
				segments: [
					{ segment: [5, 6], category: "intro", actionType: "skip" },
				],
			}),
		});
		assert.equal(res.status, 200);
		const created = await res.json();
		assert.equal(created.length, 1);
		assert.match(created[0].UUID, /^[a-f0-9]{65}$/);

		const readBack = await local(`/api/skipSegments?videoID=${SEED_VIDEO}`);
		const segments = await readBack.json();
		assert.equal(segments.length, 2);
		assert.ok(segments.some((seg) => seg.category === "intro"));

		const badPayload = await local("/api/skipSegments", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ videoID: SEED_VIDEO }),
		});
		assert.equal(badPayload.status, 400);
	});

	await t.test("批量写入中途失败会整体回滚", async () => {
		const stack = createLocalStack();
		const videoID = "BV1BatchRollback";
		const row = (uuid, overrides = {}) => ({
			uuid,
			prefix: videoPrefix4(videoID),
			videoID,
			cid: "",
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
			syncState: "local",
			syncPayload: "",
			...overrides,
		});

		await assert.rejects(() =>
			stack.db.insertLocalSegmentsBatch([
				row("a".repeat(65)),
				row("b".repeat(65), { category: null }),
			]),
		);
		assert.deepEqual(await stack.db.getLocalSegmentsByVideo(videoID), []);

		const inserted = await stack.db.insertLocalSegmentsBatch([
			row("c".repeat(65)),
			row("d".repeat(65), { category: "intro" }),
		]);
		assert.equal(inserted.length, 2);
		assert.equal((await stack.db.getLocalSegmentsByVideo(videoID)).length, 2);
	});

	await t.test("投票会写库并影响返回值", async () => {
		const vote = await local("/api/voteOnSponsorTime", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ UUID: "seed-0001", type: 1 }),
		});
		assert.equal(vote.status, 200);
		assert.equal(await vote.text(), "OK");

		const readBack = await local(`/api/skipSegments?videoID=${SEED_VIDEO}`);
		const segments = await readBack.json();
		const seeded = segments.find((seg) => seg.UUID === "seed-0001");
		assert.equal(seeded.votes, 1);

		const invalid = await local("/api/voteOnSponsorTime", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ UUID: "seed-0001", type: 7 }),
		});
		assert.equal(invalid.status, 400);

		// 本地提交的分段投票：votes 列已经加过，不能再用 delta 叠一次
		const localSegments = await db.getLocalSegmentsByVideo(SEED_VIDEO);
		const introRow = localSegments.find((row) => row.category === "intro");
		const localVote = await local("/api/voteOnSponsorTime?UUID=" + introRow.uuid + "&type=1");
		assert.equal(localVote.status, 200);
		const afterVote = await local(`/api/skipSegments?videoID=${SEED_VIDEO}`);
		const introSeg = (await afterVote.json()).find((seg) => seg.UUID === introRow.uuid);
		assert.equal(introSeg.votes, 1);
	});

	await t.test("关闭 SURVIVAL_WRITES 后写请求只读", async () => {
		const stack = createLocalStack({ BSB_SURVIVAL_WRITES: "false" });
		const res = await handleBsbRequest({
			request: new Request("https://mirror.example/api/voteOnSponsorTime", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ UUID: "seed-0001", type: 1 }),
			}),
			env: {},
			localApi: stack.localApi,
		});
		assert.equal(res.status, 503);
		assert.equal((await res.json()).error, "mirror_read_only_offline");
	});
});

test("补充端点：lockCategories / videoLabels / portVideo 只从本地快照出数据", async (t) => {
	const { db, localApi } = createLocalStack();
	const videoA = "BV1lab0000001";
	const videoB = "BV1lab0000002";
	const videoC = "BV1lab0000003";
	const prefixA = videoPrefix4(videoA);
	const prefixB = videoPrefix4(videoB);
	assert.notEqual(prefixA, prefixB);

	const hashOf = (videoID) => sha256Hex(videoID);
	// 同一 prefix 桶里只能有 hash 以它开头的视频：videoB 用合成 hash 占位
	const videoBHash = `${prefixA}${"0".repeat(60)}`;

	await db.putPrefixSnapshot("skipSegments", prefixA, [
		{
			videoID: videoA,
			segments: [
				{
					cid: "200",
					category: "sponsor",
					actionType: "skip",
					segment: [1, 2],
					UUID: "seed-label-1",
					votes: 3,
					locked: 0,
					videoDuration: 600,
				},
			],
		},
	]);
	await db.putPrefixSnapshot("videoLabels", prefixA, [
		{ videoID: videoA, segments: [{ cid: "200", category: "sponsor" }] },
	]);
	// 同一个 prefix 桶里放两条锁定记录，用来验证 slot 过滤
	await db.putPrefixSnapshot("lockCategories", prefixA, [
		{
			videoID: videoA,
			hash: hashOf(videoA),
			reason: "",
			categories: ["sponsor", "intro"],
			actionTypes: ["skip", "mute"],
		},
		{
			videoID: videoB,
			hash: videoBHash,
			reason: "blacklist",
			categories: ["filler"],
			actionTypes: ["skip"],
		},
	]);

	const local = (path, init) =>
		handleBsbRequest({
			request: new Request(`https://mirror.example${path}`, init),
			env: {},
			localApi,
		});

	await t.test("lockCategories：prefix / 长前缀 / videoID / ETag", async () => {
		const byPrefix = await local(`/api/lockCategories/${prefixA}`);
		assert.equal(byPrefix.status, 200);
		assert.equal(byPrefix.headers.get("x-bsb-data-source"), "local-db");
		assert.match(byPrefix.headers.get("cache-control"), /s-maxage=60/);
		const etag = byPrefix.headers.get("etag");
		assert.match(etag, /"mirror-lockCategories;/);
		assert.equal((await byPrefix.json()).length, 2);

		const longPrefix = hashOf(videoA).slice(0, 8);
		const byLongPrefix = await local(`/api/lockCategories/${longPrefix}`);
		const filtered = await byLongPrefix.json();
		assert.equal(filtered.length, 1);
		assert.equal(filtered[0].videoID, videoA);

		const revalidated = await local(`/api/lockCategories/${prefixA}`, {
			headers: { "If-None-Match": etag },
		});
		assert.equal(revalidated.status, 304);

		const skipped = await local(`/api/lockCategories/${prefixA}`, {
			headers: { "X-SKIP-CACHE": "1" },
		});
		assert.equal(skipped.headers.get("cache-control"), "no-store");

		const byVideo = await local(`/api/lockCategories?videoID=${videoA}`);
		assert.equal(byVideo.status, 200);
		assert.deepEqual(await byVideo.json(), {
			reason: "",
			categories: ["sponsor", "intro"],
			actionTypes: ["skip", "mute"],
		});

		const missing = await local(`/api/lockCategories?videoID=${videoC}`);
		assert.equal(missing.status, 404);
		assert.equal(await missing.text(), "Not Found");

		const empty = await local(`/api/lockCategories/${prefixB}`);
		assert.equal(empty.status, 200);
		assert.deepEqual(await empty.json(), []);
		assert.equal(empty.headers.get("cache-control"), "no-store");
	});

	await t.test("videoLabels：prefix 列表与 videoID 明细（按 cid+category 关联分段）", async () => {
		const byPrefix = await local(`/api/videoLabels/${prefixA}`);
		assert.equal(byPrefix.status, 200);
		assert.match(byPrefix.headers.get("etag"), /"mirror-videoLabels;/);
		assert.deepEqual(await byPrefix.json(), [
			{ videoID: videoA, segments: [{ cid: "200", category: "sponsor" }] },
		]);

		const byVideo = await local(`/api/videoLabels?videoID=${videoA}`);
		assert.equal(byVideo.status, 200);
		assert.deepEqual(await byVideo.json(), [
			{
				cid: "200",
				category: "sponsor",
				UUID: "seed-label-1",
				locked: 0,
				votes: 3,
				videoDuration: 600,
			},
		]);

		const none = await local(`/api/videoLabels?videoID=${videoC}`);
		assert.equal(none.status, 200);
		assert.deepEqual(await none.json(), []);
	});

	await t.test("portVideo 与参数校验", async () => {
		const portVideo = await local(`/api/portVideo/${prefixA}`);
		assert.equal(portVideo.status, 200);
		assert.deepEqual(await portVideo.json(), []);

		const portVideoByVideo = await local(`/api/portVideo?videoID=${videoA}`);
		assert.equal(portVideoByVideo.status, 404);

		for (const path of [
			"/api/lockCategories",
			"/api/videoLabels",
		]) {
			const res = await local(path);
			assert.equal(res.status, 400);
			assert.equal(await res.text(), "videoID not specified");
		}
		for (const path of [
			"/api/lockCategories/zzzz",
			"/api/videoLabels/zzzz",
			"/api/portVideo/zzzz",
		]) {
			const res = await local(path);
			assert.equal(res.status, 400);
			assert.equal(
				await res.text(),
				"Hash prefix does not match format requirements.",
			);
		}

		const write = await local(`/api/lockCategories/${prefixA}`, { method: "POST" });
		assert.equal(write.status, 501);

		// 501 的 supported 列表要把新端点算进去
		const denied = await local("/api/lockCategories/../nope");
		assert.ok(denied.status === 501 || denied.status === 400);
		const other = await local("/api/isUserVIP?userID=x");
		assert.equal(other.status, 501);
		assert.ok((await other.json()).supported.includes("/api/lockCategories/:hashPrefix"));
	});
});

test("旧库升级：缺少 sync_* 列时先迁移再建索引，不会让 ensureSchema 失败", async () => {
	const driver = createSqliteDriver();
	// 86ae0ea 时代的表结构：local_segments / local_votes 没有 sync_* 列
	await driver.run(`CREATE TABLE prefix_snapshots (
		endpoint TEXT NOT NULL, prefix TEXT NOT NULL, payload_gz BLOB, etag TEXT,
		updated_at INTEGER NOT NULL, item_count INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (endpoint, prefix))`);
	await driver.run(`CREATE TABLE local_segments (
		uuid TEXT PRIMARY KEY, prefix TEXT NOT NULL, video_id TEXT NOT NULL,
		cid TEXT NOT NULL, category TEXT NOT NULL, action_type TEXT NOT NULL,
		start_time REAL NOT NULL, end_time REAL NOT NULL,
		video_duration REAL NOT NULL DEFAULT 0, locked INTEGER NOT NULL DEFAULT 0,
		votes INTEGER NOT NULL DEFAULT 0, description TEXT NOT NULL DEFAULT '',
		user_id TEXT NOT NULL DEFAULT '', time_submitted INTEGER NOT NULL,
		hidden INTEGER NOT NULL DEFAULT 0)`);
	await driver.run(`CREATE TABLE local_votes (
		uuid TEXT PRIMARY KEY, delta INTEGER NOT NULL DEFAULT 0,
		updated_at INTEGER NOT NULL)`);
	await driver.run(`CREATE TABLE kv_cache (
		cache_key TEXT PRIMARY KEY, status INTEGER NOT NULL,
		content_type TEXT NOT NULL, payload_gz BLOB NOT NULL, etag TEXT,
		updated_at INTEGER NOT NULL)`);
	await driver.run(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);

	const db = createMirrorDb(driver, { now: () => 1_000_000 });
	try {
		// 迁移前这里会报 “no such column: sync_state”
		const ctx = await db.fetchPrefixContext("skipSegments", "0000");
		assert.equal(ctx.snapshot, null);
		assert.deepEqual(ctx.localRows, []);
		assert.equal(ctx.revision, "0");

		const videoID = "BV1LegacyDb";
		const inserted = await db.insertLocalSegmentsBatch([
			{
				uuid: "e".repeat(65),
				prefix: videoPrefix4(videoID),
				videoID,
				cid: "",
				category: "sponsor",
				actionType: "skip",
				startTime: 1,
				endTime: 2,
				syncState: "pending",
				syncPayload: "{}",
			},
		]);
		assert.equal(inserted.length, 1);
		assert.equal((await db.getPendingLocalSegments(5, 10)).length, 1);
		assert.equal((await db.getStats()).localSegments, 1);

		// 升级后的旧库能直接回应请求，不再退化成 502 local_api_unavailable
		const localApi = createLocalApi({
			db,
			env: { BSB_DB_MODE: "local-first" },
		});
		const res = await handleBsbRequest({
			request: new Request("https://mirror.example/api/skipSegments/0000"),
			env: {},
			localApi,
		});
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("x-bsb-data-source"), "local-db");
		assert.ok(Array.isArray(await res.json()));
	} finally {
		driver.close();
	}
});

test("旧库升级：PRAGMA 不可用时退化为盲加列，重复列不报错", async () => {
	const inner = createSqliteDriver();
	const driver = {
		...inner,
		async batchAll(statements) {
			if (statements.some((item) => /^\s*PRAGMA/i.test(item.sql))) {
				throw new Error("SQL_INPUT_ERROR: PRAGMA not allowed");
			}
			return inner.batchAll(statements);
		},
	};
	const db = createMirrorDb(driver, { now: () => 1_000_000 });
	try {
		// 表已由 TABLE_STATEMENTS 建好，盲加列会全部撞上 duplicate column name
		const ctx = await db.fetchPrefixContext("skipSegments", "0000");
		assert.equal(ctx.snapshot, null);
		assert.equal((await db.getStats()).localSegments, 0);
	} finally {
		inner.close();
	}
});

test("节点模式：自己回应所有 /api，回源只写库不透传", async (t) => {
	const { db, localApi } = createLocalStack({ BSB_DB_MODE: "fallback" });
	const calls = [];

	t.mock.method(globalThis, "fetch", async (url, init) => {
		calls.push({ url, method: init?.method });
		return new Response("unavailable", { status: 503 });
	});

	const local = (path, init, env = { BSB_UPSTREAMS: "https://dead.example" }) =>
		handleBsbRequest({
			request: new Request(`https://mirror.example${path}`, init),
			env,
			localApi,
		});

	await t.test("上游挂掉时仍用库里已有的快照回应", async () => {
		await seedSnapshot(db);
		const res = await local(`/api/skipSegments/${SEED_PREFIX}`);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("x-bsb-data-source"), "local-db");
		const body = await res.json();
		assert.equal(body[0].segments[0].UUID, "seed-0001");
	});

	await t.test("回源成功时写入数据库，且响应体来自本地", async () => {
		const videoID = "BV1yy411c7mv";
		const prefix4 = videoPrefix4(videoID);
		calls.length = 0;
		t.mock.method(globalThis, "fetch", async (url) => {
			calls.push({ url });
			return new Response(
				JSON.stringify([
					{
						videoID,
						segments: [
							{ UUID: "up-0001", category: "sponsor", segment: [3, 4], votes: 2 },
						],
					},
				]),
				{
					status: 200,
					headers: { "content-type": "application/json", ETag: 'W/"abc"' },
				},
			);
		});

		const res = await local(`/api/skipSegments/${prefix4}`);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("x-bsb-data-source"), "local-db");
		assert.match(res.headers.get("etag"), /mirror-skipSegments/);
		const body = await res.json();
		assert.equal(body[0].segments[0].UUID, "up-0001");

		const stored = await db.getPrefixSnapshot("skipSegments", prefix4);
		assert.ok(stored);
		assert.equal(stored.etag, '"abc"');
		assert.equal(stored.items.length, 1);
		// 只向上游要了这一个 prefix
		assert.deepEqual(calls.map((call) => call.url), [
			`https://dead.example/api/skipSegments/${prefix4}`,
		]);
	});

	await t.test("未实现的端点直接拒绝，而不是透传", async () => {
		calls.length = 0;
		const res = await local("/api/overview?api=1");
		assert.equal(res.status, 501);
		const body = await res.json();
		assert.equal(body.error, "endpoint_not_implemented");
		assert.equal(body.role, "mirror");
		assert.ok(body.supported.includes("/api/skipSegments/:hashPrefix"));
		assert.equal(calls.length, 0);
	});

	await t.test("BSB_RELAY_PATHS 显式声明的端点才允许中继", async () => {
		const stack = createLocalStack({ BSB_RELAY_PATHS: "/api/overview" });
		t.mock.method(globalThis, "fetch", async () =>
			new Response(JSON.stringify({ ok: true, from: "upstream" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		const res = await handleBsbRequest({
			request: new Request("https://mirror.example/api/overview?api=1"),
			env: { BSB_UPSTREAMS: "https://alive.example" },
			localApi: stack.localApi,
		});
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("x-bsb-data-source"), "upstream-relay");
		assert.equal((await res.json()).from, "upstream");
		// 未声明的端点仍然拒绝
		const denied = await handleBsbRequest({
			request: new Request("https://mirror.example/api/leaderboard"),
			env: { BSB_UPSTREAMS: "https://alive.example" },
			localApi: stack.localApi,
		});
		assert.equal(denied.status, 501);
	});

	await t.test("segmentInfo 走本地库", async () => {
		const res = await local("/api/segmentInfo?UUIDs=%5B%22seed-0001%22%5D");
		assert.equal(res.status, 200);
		assert.deepEqual(await res.json(), []);
		const stack = createLocalStack();
		await stack.db.insertLocalSegment({
			uuid: "local-0001",
			prefix: SEED_PREFIX,
			videoID: SEED_VIDEO,
			cid: "1",
			category: "sponsor",
			actionType: "skip",
			startTime: 9,
			endTime: 10,
		});
		const res2 = await handleBsbRequest({
			request: new Request(
				"https://mirror.example/api/segmentInfo?UUIDs=%5B%22local-0001%22%5D",
			),
			env: {},
			localApi: stack.localApi,
		});
		const payload = await res2.json();
		assert.equal(payload.length, 1);
		assert.equal(payload[0].UUID, "local-0001");
		assert.equal(payload[0].videoID, SEED_VIDEO);
	});

	await t.test("写入先落库：上游正常也先写本地，再标记 synced", async () => {
		const stack = createLocalStack();
		const calls = [];
		t.mock.method(globalThis, "fetch", async (url, init) => {
			calls.push({ url, method: init?.method });
			return new Response(JSON.stringify([{ UUID: "remote-0001" }]), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		});
		const res = await handleBsbRequest({
			request: new Request("https://mirror.example/api/skipSegments", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					videoID: SEED_VIDEO,
					segments: [{ segment: [7, 8], category: "sponsor" }],
				}),
			}),
			env: { BSB_UPSTREAMS: "https://alive.example" },
			localApi: stack.localApi,
		});
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("x-bsb-data-source"), "local-db");
		assert.equal(res.headers.get("x-bsb-write-sync"), "synced");
		// 响应体是本地生成的分段，不是上游原样返回
		const created = await res.json();
		assert.match(created[0].UUID, /^[a-f0-9]{65}$/);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, "https://alive.example/api/skipSegments");
		const rows = await stack.db.getLocalSegmentsByVideo(SEED_VIDEO);
		assert.equal(rows.length, 1);
		assert.equal(rows[0].sync_state, "synced");
	});

	await t.test("上游挂掉时写入留在本地库，下次请求补同步", async () => {
		const stack = createLocalStack({ BSB_WRITE_SYNC_INTERVAL_SEC: "0" });
		let upstreamAlive = false;
		const relayed = [];
		t.mock.method(globalThis, "fetch", async (url, init) => {
			if (!upstreamAlive) throw new Error("ECONNREFUSED");
			relayed.push({ url, method: init?.method, body: init?.body });
			return new Response("OK", { status: 200 });
		});

		const submit = await handleBsbRequest({
			request: new Request("https://mirror.example/api/skipSegments", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					videoID: SEED_VIDEO,
					segments: [{ segment: [11, 12], category: "intro" }],
				}),
			}),
			env: { BSB_UPSTREAMS: "https://alive.example" },
			localApi: stack.localApi,
		});
		assert.equal(submit.status, 200);
		assert.equal(submit.headers.get("x-bsb-write-sync"), "pending");
		const pending = await stack.db.getPendingLocalSegments(10);
		assert.equal(pending.length, 1);
		assert.equal(pending[0].sync_attempts, 1);

		// 上游恢复：补同步把 pending 重放出去
		upstreamAlive = true;
		const result = await stack.localApi.flushPendingWrites({
			BSB_UPSTREAMS: "https://alive.example",
		});
		assert.equal(result.segments, 1);
		assert.equal(relayed.length, 1);
		assert.equal(relayed[0].url, "https://alive.example/api/skipSegments");
		assert.match(relayed[0].body, /"intro"/);
		assert.equal((await stack.db.getPendingLocalSegments(10)).length, 0);

		// 同步后读取不会出现重复：上游快照里同样的分段按内容去重
		await stack.db.putPrefixSnapshot("skipSegments", SEED_PREFIX, [
			{
				videoID: SEED_VIDEO,
				segments: [
					{
						cid: "",
						category: "intro",
						actionType: "skip",
						segment: [11, 12],
						UUID: "upstream-copy",
						votes: 1,
					},
				],
			},
		]);
		const readBack = await handleBsbRequest({
			request: new Request(
				`https://mirror.example/api/skipSegments?videoID=${SEED_VIDEO}`,
			),
			env: {},
			localApi: stack.localApi,
		});
		const segments = await readBack.json();
		assert.equal(segments.length, 1);
		assert.match(segments[0].UUID, /^[a-f0-9]{65}$/);
	});

	await t.test("BSB_WRITE_MODE=relay-first 仍可退回旧行为", async () => {
		const stack = createLocalStack({ BSB_WRITE_MODE: "relay-first" });
		const relayBody = JSON.stringify([{ UUID: "remote-0001" }]);
		t.mock.method(globalThis, "fetch", async () =>
			new Response(relayBody, {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		const res = await handleBsbRequest({
			request: new Request("https://mirror.example/api/skipSegments", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					videoID: SEED_VIDEO,
					segments: [{ segment: [1, 2], category: "sponsor" }],
				}),
			}),
			env: { BSB_UPSTREAMS: "https://alive.example" },
			localApi: stack.localApi,
		});
		assert.equal(res.headers.get("x-bsb-data-source"), "upstream-relay");
		assert.equal(await res.text(), relayBody);
		assert.equal((await stack.db.getLocalSegmentsByVideo(SEED_VIDEO)).length, 0);
	});

	await t.test("/api/update 走数据源 + 本地缓存，第二次不再回源", async () => {
		const stack = createLocalStack();
		let fetchCount = 0;
		t.mock.method(globalThis, "fetch", async () => {
			fetchCount += 1;
			return new Response(
				JSON.stringify({
					channel: "stable",
					version: "9.9.9",
					releaseUrl: "https://example/releases/9.9.9",
					publishedAt: "2026-01-01T00:00:00.000Z",
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});
		const env = { BSB_UPSTREAMS: "https://alive.example" };
		const call = () =>
			handleBsbRequest({
				request: new Request("https://mirror.example/api/update"),
				env,
				localApi: stack.localApi,
			});

		const first = await call();
		assert.equal(first.status, 200);
		assert.equal(first.headers.get("x-bsb-data-source"), "local-db");
		assert.equal((await first.json()).version, "9.9.9");
		assert.equal(fetchCount, 1);

		const second = await call();
		assert.equal(second.status, 200);
		assert.equal((await second.json()).version, "9.9.9");
		assert.equal(fetchCount, 1, "TTL 内不应再回源");

		const forced = await handleBsbRequest({
			request: new Request("https://mirror.example/api/update", {
				headers: { "X-SKIP-CACHE": "1" },
			}),
			env,
			localApi: stack.localApi,
		});
		assert.equal(forced.status, 200);
		assert.equal(fetchCount, 2, "X-SKIP-CACHE 应强制回源");
	});

	await t.test("ready 与 bsb-server 一致返回纯文本", async () => {
		const res = await local("/api/ready");
		assert.equal(res.status, 200);
		assert.equal(await res.text(), "OK");
		assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
	});
});

test("BSB_UPSTREAM_MAX_WAIT_MS 限制整条上游链的总等待", async (t) => {
	// 多上游并发：总等待是最慢的那一次，不是 N 次相加
	const slow = createLocalStack({ BSB_UPSTREAM_MAX_WAIT_MS: "150" });
	const slowCalls = [];
	t.mock.method(globalThis, "fetch", (url, init) => {
		slowCalls.push(String(url));
		return new Promise((resolve, reject) => {
			init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
		});
	});
	const startedAt = Date.now();
	const slowRes = await handleBsbRequest({
		request: new Request("https://mirror.example/api/skipSegments?videoID=BV1xx411c7mu"),
		env: { BSB_UPSTREAMS: "https://slow-a.example,https://slow-b.example" },
		localApi: slow.localApi,
	});
	const elapsed = Date.now() - startedAt;
	assert.equal(slowRes.status, 200);
	assert.equal(slowCalls.length, 2, "两个上游应该同时收到请求");
	assert.ok(elapsed < 1000, `等待 ${elapsed}ms，超过 150ms 预算太多`);

	// 并发取最快：慢的上游不拖住快的那台
	const mixed = createLocalStack({ BSB_UPSTREAM_MAX_WAIT_MS: "2000" });
	const mixedCalls = [];
	t.mock.method(globalThis, "fetch", (url, init) => {
		mixedCalls.push(String(url));
		if (String(url).startsWith("https://slow.example")) {
			return new Promise((resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
			});
		}
		return new Response("[]", { status: 200 });
	});
	const mixedStartedAt = Date.now();
	const mixedRes = await handleBsbRequest({
		request: new Request("https://mirror.example/api/skipSegments?videoID=BV1xx411c7mu"),
		env: { BSB_UPSTREAMS: "https://slow.example,https://fast.example" },
		localApi: mixed.localApi,
	});
	const mixedElapsed = Date.now() - mixedStartedAt;
	assert.equal(mixedRes.status, 200);
	assert.deepEqual(await mixedRes.json(), []);
	assert.equal(mixedCalls.length, 2);
	assert.ok(mixedElapsed < 1000, `被慢上游拖到 ${mixedElapsed}ms`);

	// 快速失败仍要在预算内切换
	const failFast = createLocalStack({ BSB_UPSTREAM_MAX_WAIT_MS: "1000" });
	const fastCalls = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		fastCalls.push(String(url));
		if (String(url).startsWith("https://dead.example")) {
			throw new Error("ECONNREFUSED");
		}
		return new Response("[]", { status: 200 });
	});
	const fastRes = await handleBsbRequest({
		request: new Request("https://mirror.example/api/skipSegments?videoID=BV1xx411c7mu"),
		env: { BSB_UPSTREAMS: "https://dead.example,https://alive.example" },
		localApi: failFast.localApi,
	});
	assert.equal(fastRes.status, 200);
	assert.deepEqual(await fastRes.json(), []);
	assert.equal(fastCalls.length, 2);
});

test("数据库读取优化：索引已建且统计结果走缓存", async (t) => {
	const inner = createSqliteDriver();
	let queries = 0;
	const driver = {
		...inner,
		async all(sql, args) {
			queries += 1;
			return inner.all(sql, args);
		},
		async run(sql, args) {
			queries += 1;
			return inner.run(sql, args);
		},
		async batchAll(statements) {
			queries += 1;
			return inner.batchAll(statements);
		},
		async batchRun(statements) {
			queries += 1;
			return inner.batchRun(statements);
		},
		async transactionRun(statements) {
			queries += 1;
			return inner.transactionRun(statements);
		},
	};
	let clock = 1_000_000;
	const db = createMirrorDb(driver, { now: () => clock });
	try {
		await db.ensureSchema();
		const indexes = await inner.all(
			"SELECT name FROM sqlite_master WHERE type = 'index'",
		);
		const names = new Set(indexes.map((row) => String(row.name)));
		for (const name of [
			"idx_local_segments_prefix_hidden",
			"idx_local_segments_video_hidden",
			"idx_local_votes_sync",
		]) {
			assert.ok(names.has(name), `缺少索引 ${name}`);
		}

		await db.getStats();
		queries = 0;
		await db.getStats();
		assert.equal(queries, 0, "TTL 内的第二次统计不应再查库");

		await db.insertLocalSegmentsBatch([
			{
				uuid: "c".repeat(65),
				prefix: videoPrefix4("BV1StatsCache"),
				videoID: "BV1StatsCache",
				cid: "",
				category: "sponsor",
				actionType: "skip",
				startTime: 1,
				endTime: 2,
				syncState: "pending",
				syncPayload: "{}",
			},
		]);
		assert.equal((await db.getStats()).localSegments, 1);

		clock += 61_000;
		queries = 0;
		await db.getStats();
		assert.ok(queries > 0, "TTL 过期后应重新统计");
	} finally {
		inner.close();
	}
});

test("capabilities 不再触发数据库统计", async () => {
	const stack = createLocalStack();
	const localApi = createLocalApi({
		db: {
			...stack.db,
			async getStats() {
				throw new Error("getStats should not be called");
			},
		},
		env: { BSB_DB_MODE: "fallback" },
	});
	const res = await handleBsbRequest({
		request: new Request("https://mirror.example/api/capabilities"),
		env: {},
		localApi,
	});
	assert.equal(res.status, 200);
	const body = await res.json();
	assert.equal(body.role, "mirror");
	assert.equal(body.upstreamHealthy, null);
});

test("数据库未配置时保持纯代理行为", async () => {
	assert.equal(createLocalApiFromEnv({}), null);
	assert.equal(
		createLocalApiFromEnv({ TURSO_DATABASE_URL: "libsql://x", BSB_DB_MODE: "off" }),
		null,
	);
	const configured = createLocalApiFromEnv(
		{ TURSO_DATABASE_URL: "libsql://demo.turso.io", BSB_DB_MODE: "fallback" },
		{ driver: createSqliteDriver() },
	);
	assert.ok(configured);
	assert.equal(configured.mode, "fallback");
});

test("Turso 变量名兼容 Vercel Marketplace 的前缀注入", async () => {
	assert.deepEqual(resolveTursoConfig({}), { url: "", authToken: "" });
	assert.deepEqual(
		resolveTursoConfig({
			TURSO_DATABASE_URL: " libsql://a ",
			TURSO_AUTH_TOKEN: "tok",
		}),
		{ url: "libsql://a", authToken: "tok" },
	);
	assert.deepEqual(
		resolveTursoConfig({
			BSB_TURSO_DATABASE_URL: "libsql://b",
			BSB_TURSO_AUTH_TOKEN: "tok2",
		}),
		{ url: "libsql://b", authToken: "tok2" },
	);
	assert.deepEqual(
		resolveTursoConfig({ ANY_PREFIX_TURSO_DATABASE_URL: "libsql://c" }),
		{ url: "libsql://c", authToken: "" },
	);
});

test("冒烟脚本本身可跑通（内存库）", async () => {
	const { runSmoke } = await import("./scripts/smoke.mjs");
	const db = createMirrorDb(createSqliteDriver());
	const result = await runSmoke(db);
	assert.deepEqual(result.checks, [
		"schema",
		"snapshot",
		"batch-read",
		"transaction",
		"stats",
		"cleanup",
	]);
	assert.equal(await db.getPrefixSnapshot("skipSegments", result.prefix), null);
});
