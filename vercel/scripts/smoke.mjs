#!/usr/bin/env node
// 上线前用真实 Turso 库做一次冒烟：验证 schema、快照读写、事务投票。
// 用法：
//   TURSO_DATABASE_URL=libsql://xxx.turso.io TURSO_AUTH_TOKEN=... \
//     node vercel/scripts/smoke.mjs
//
// 只读写一个测试前缀（0f1e），结束时清理自己写入的行，不影响真实数据。

import { pathToFileURL } from "node:url";
import { createMirrorDb, videoPrefix4 } from "../lib/db.mjs";
import { createTursoDriver } from "../lib/turso.mjs";

const TEST_PREFIX = videoPrefix4("bsb-smoke-test-video");
const TEST_UUID = "bsb-smoke-segment-0001";

export async function runSmoke(db) {
	const checks = [];

	await db.ensureSchema();
	checks.push("schema");

	const items = [
		{
			videoID: "bsb-smoke-test-video",
			segments: [
				{
					cid: "0",
					category: "sponsor",
					actionType: "skip",
					segment: [1, 2],
					UUID: TEST_UUID,
					votes: 0,
				},
			],
		},
	];
	await db.putPrefixSnapshot("skipSegments", TEST_PREFIX, items, 'W/"smoke"');
	const snapshot = await db.getPrefixSnapshot("skipSegments", TEST_PREFIX);
	if (!snapshot || snapshot.items.length !== 1) {
		throw new Error("快照读写失败：未读回写入的内容");
	}
	if (snapshot.etag !== '"smoke"') {
		throw new Error(`ETag 归一化异常：${snapshot.etag}`);
	}
	checks.push("snapshot");

	const context = await db.fetchPrefixContext("skipSegments", TEST_PREFIX);
	if (context.snapshot?.items?.length !== 1 || !Array.isArray(context.localRows)) {
		throw new Error("fetchPrefixContext 返回结构异常");
	}
	checks.push("batch-read");

	await db.insertLocalSegment({
		uuid: TEST_UUID,
		prefix: TEST_PREFIX,
		videoID: "bsb-smoke-test-video",
		cid: "0",
		category: "sponsor",
		actionType: "skip",
		startTime: 1,
		endTime: 2,
	});
	const voted = await db.applyLocalVote(TEST_UUID, 1);
	if (!voted.changed || voted.delta !== 1) {
		throw new Error(`投票事务异常：${JSON.stringify(voted)}`);
	}
	const votes = await db.getLocalVotesMap([TEST_UUID]);
	if (votes.get(TEST_UUID) !== 1) {
		throw new Error("投票结果未落库");
	}
	checks.push("transaction");

	const stats = await db.getStats();
	if (typeof stats.localSegments !== "number") {
		throw new Error("统计接口返回异常");
	}
	checks.push("stats");

	await db.driver.run("DELETE FROM local_votes WHERE uuid = ?", [TEST_UUID]);
	await db.driver.run("DELETE FROM local_segments WHERE uuid = ?", [TEST_UUID]);
	await db.driver.run(
		"DELETE FROM prefix_snapshots WHERE endpoint = ? AND prefix = ?",
		["skipSegments", TEST_PREFIX],
	);
	checks.push("cleanup");

	return { checks, prefix: TEST_PREFIX };
}

async function main() {
	const url = process.env.TURSO_DATABASE_URL || process.env.BSB_TURSO_DATABASE_URL || "";
	if (!url) {
		console.error("缺少 TURSO_DATABASE_URL");
		process.exit(1);
	}
	const driver = createTursoDriver({
		url,
		authToken: process.env.TURSO_AUTH_TOKEN || process.env.BSB_TURSO_AUTH_TOKEN || "",
	});
	const db = createMirrorDb(driver);
	const started = Date.now();
	const result = await runSmoke(db);
	console.log(
		JSON.stringify(
			{ ok: true, endpoint: driver.endpoint, elapsedMs: Date.now() - started, ...result },
			null,
			2,
		),
	);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((err) => {
		console.error(`smoke failed: ${err instanceof Error ? err.message : err}`);
		process.exit(1);
	});
}
