import { test } from "node:test";
import assert from "node:assert/strict";
import { handleBsbRequest } from "./_proxy.js";

function makeContext(url, env = {}) {
	return {
		request: new Request(url),
		env: { BSB_PRIMARY_ORIGIN: "https://upstream.example.com", ...env },
		waitUntil(p) {
			this.pending = p;
		},
	};
}

test("cacheable GET is stored in Cache API and second request hits", async () => {
	const store = new Map();
	globalThis.caches = {
		async open() {
			return {
				async match(key) {
					const hit = store.get(key.url);
					return hit ? hit.clone() : undefined;
				},
				async put(key, res) {
					store.set(key.url, res);
				},
			};
		},
	};
	let upstreamCalls = 0;
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () => {
		upstreamCalls++;
		return new Response(JSON.stringify([{ segment: [] }]), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	};
	try {
		const url = "https://bsb.example.com/api/skipSegments/0000?b=2&a=1";
		const first = await handleBsbRequest(makeContext(url));
		assert.equal(first.status, 200);
		assert.equal(first.headers.get("x-bsb-cache"), "miss");
		assert.match(first.headers.get("cache-control"), /s-maxage=1200/);
		await first.text();

		// 參數順序不同也應命中同一快取鍵
		const second = await handleBsbRequest(
			makeContext("https://bsb.example.com/api/skipSegments/0000?a=1&b=2"),
		);
		assert.equal(second.headers.get("x-bsb-cache"), "hit");
		assert.equal(upstreamCalls, 1);
		await second.text();
	} finally {
		globalThis.fetch = originalFetch;
		delete globalThis.caches;
	}
});

test("BSB_EDGE_CACHE_TTL_SEC=0 disables edge cache", async () => {
	let cacheOpened = false;
	globalThis.caches = {
		async open() {
			cacheOpened = true;
			throw new Error("should not be called");
		},
	};
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () =>
		new Response("[]", {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	try {
		const res = await handleBsbRequest(
			makeContext("https://bsb.example.com/api/skipSegments/0000", {
				BSB_EDGE_CACHE_TTL_SEC: "0",
			}),
		);
		assert.equal(res.status, 200);
		assert.equal(cacheOpened, false);
		await res.text();
	} finally {
		globalThis.fetch = originalFetch;
		delete globalThis.caches;
	}
});

test("TTL=0 returns no-store and 404 is cached", async () => {
	const store = new Map();
	globalThis.caches = {
		async open() {
			return {
				async match(key) {
					const hit = store.get(key.url);
					return hit ? hit.clone() : undefined;
				},
				async put(key, res) {
					store.set(key.url, res);
				},
			};
		},
	};
	const originalFetch = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = async () => {
		calls++;
		return new Response("not found", { status: 404 });
	};
	try {
		const off = await handleBsbRequest(
			makeContext("https://bsb.example.com/api/skipSegments/0000", {
				BSB_EDGE_CACHE_TTL_SEC: "0",
			}),
		);
		assert.equal(off.headers.get("cache-control"), "no-store");
		await off.text();

		const first = await handleBsbRequest(
			makeContext("https://bsb.example.com/api/skipSegments/ffff"),
		);
		assert.equal(first.status, 404);
		assert.equal(first.headers.get("x-bsb-cache"), "miss");
		await first.text();
		const second = await handleBsbRequest(
			makeContext("https://bsb.example.com/api/skipSegments/ffff"),
		);
		assert.equal(second.headers.get("x-bsb-cache"), "hit");
		assert.equal(calls, 2);
		await second.text();
	} finally {
		globalThis.fetch = originalFetch;
		delete globalThis.caches;
	}
});

test("BSB_UPSTREAM_MAX_WAIT_MS 并发请求所有上游", async () => {
	const originalFetch = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = (url, init) => {
		calls++;
		return new Promise((resolve, reject) => {
			init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
		});
	};
	try {
		const startedAt = Date.now();
		const res = await handleBsbRequest(
			makeContext("https://bsb.example.com/api/skipSegments/0000", {
				BSB_UPSTREAMS: "https://slow-a.example,https://slow-b.example",
				BSB_UPSTREAM_MAX_WAIT_MS: "100",
			}),
		);
		const elapsed = Date.now() - startedAt;
		assert.equal(res.status, 502);
		assert.equal(calls, 2, "两个上游应该同时收到请求");
		assert.ok(elapsed < 1000, `等待 ${elapsed}ms，超过 100ms 预算太多`);
		await res.text();
	} finally {
		globalThis.fetch = originalFetch;
	}
});
