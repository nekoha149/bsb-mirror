import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import handler from "./api/index.mjs";

test("Vercel 入口与共享代理", async (t) => {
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

	await t.test("未设置上游、状态与预检", async () => {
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
		assert.equal(calls[1].url, "https://fallback.example/api/skipSegments/abcd?categories=sponsor");
		assert.equal(res.headers.get("etag"), '"test"');
		assert.equal(res.headers.get("x-bsb-upstream"), "upstream-2");
		assert.match(res.headers.get("vercel-cdn-cache-control"), /s-maxage=60/);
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
		assert.equal(res.headers.get("vercel-cdn-cache-control"), "no-store");
	});

	await t.test("跳过缓存与更新检查", async () => {
		for (const [path, init] of [
			["/api/skipSegments/abcd", { headers: { "X-SKIP-CACHE": "1" } }],
			["/api/update", {}],
		]) {
			const res = await request(path, init);
			assert.equal(res.headers.get("cache-control"), "no-store");
			assert.equal(res.headers.get("vercel-cdn-cache-control"), "no-store");
		}
	});
});

test("部署路由仅涵盖代理端点", async () => {
	const config = JSON.parse(await readFile(new URL("./vercel.json", import.meta.url)));
	assert.deepEqual(config.rewrites.map(({ source }) => source), [
		"/", "/mirror", "/mirror/", "/api/:path*",
	]);
	assert.ok(config.rewrites.every(({ destination }) => destination === "/api/index"));
});
