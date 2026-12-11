#!/usr/bin/env node
// 用本地 sqlite dump 重建 Turso 库：先 DROP 掉全部业务表，按当前 schema 重建，
// 再把 dump 里的数据原样灌回去。dump 可以是旧版本 schema（列按交集裁剪，
// 新增列交给 ensureSchema 迁移补默认值）。
//
// 用法：
//   TURSO_DATABASE_URL=libsql://xxx.turso.io TURSO_AUTH_TOKEN=... \
//     node vercel/scripts/restore.mjs --source ~/bsb-mirror.sqlite --yes
//   node vercel/scripts/restore.mjs --source ~/bsb-mirror.sqlite --dry-run
//
// 注意：--yes 之前不会动线上库。重建是有损操作（表会被 DROP）。

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createMirrorDb } from "../lib/db.mjs";
import { createTursoDriver } from "../lib/turso.mjs";

const TABLES = ["prefix_snapshots", "local_segments", "local_votes", "kv_cache", "meta"];

// 每批最多这么多行 / 这么多字节（Turso HTTP pipeline 单请求别太大）
const MAX_BATCH_ROWS = 256;
const MAX_BATCH_BYTES = 2 * 1024 * 1024;
const DRIVER_TIMEOUT_MS = 60_000;

function parseArgs(argv) {
	const args = { source: "", batch: MAX_BATCH_ROWS, dryRun: false, yes: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--source" || arg === "-s") args.source = argv[++i] || "";
		else if (arg === "--batch" || arg === "-b") args.batch = Number(argv[++i]) || MAX_BATCH_ROWS;
		else if (arg === "--yes" || arg === "-y") args.yes = true;
		else if (arg === "--dry-run") args.dryRun = true;
		else if (arg === "--help" || arg === "-h") {
			console.log(
				"用法: node vercel/scripts/restore.mjs --source <dump.sqlite> [--batch 256] [--dry-run] [--yes]",
			);
			process.exit(0);
		}
	}
	return args;
}

function expandHome(value) {
	if (value === "~") return process.env.HOME || value;
	if (value.startsWith("~/")) return path.join(process.env.HOME || "", value.slice(2));
	return value;
}

function quoteIdent(name) {
	return `"${String(name).replace(/"/g, '""')}"`;
}

function sourceColumnsOf(syncDb, table) {
	return syncDb.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().map((row) => row.name);
}

function tableExists(syncDb, table) {
	const row = syncDb
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
		.get(table);
	return Boolean(row);
}

function rowBytes(row) {
	let total = 0;
	for (const value of Object.values(row)) {
		if (value === null || value === undefined) continue;
		total += typeof value === "string" ? value.length : value.byteLength || 8;
	}
	return total;
}

async function main() {
	const argv = parseArgs(process.argv.slice(2));
	if (!argv.source) {
		console.error("缺少 --source <dump.sqlite>");
		process.exit(1);
	}
	const source = path.resolve(expandHome(argv.source));
	if (!fs.existsSync(source)) {
		console.error(`路径不存在: ${source}`);
		process.exit(1);
	}

	const syncDb = new DatabaseSync(source, { readOnly: true });
	const summary = {};
	for (const table of TABLES) {
		if (!tableExists(syncDb, table)) {
			console.error(`dump 缺少表: ${table}`);
			process.exit(1);
		}
		summary[table] = syncDb.prepare(`SELECT count(*) AS n FROM ${quoteIdent(table)}`).get().n;
	}
	console.log(`dump: ${source}`);
	for (const table of TABLES) console.log(`  ${table}: ${summary[table]} 行`);

	if (argv.dryRun) {
		const items = syncDb
			.prepare("SELECT sum(item_count) AS n FROM prefix_snapshots")
			.get().n;
		const blobRows = syncDb
			.prepare("SELECT count(*) AS n FROM prefix_snapshots WHERE typeof(payload_gz) = 'text'")
			.get().n;
		console.log(`  skipSegments 分段总数: ${items}`);
		console.log(`  payload_gz 是 TEXT 的行（应为 0）: ${blobRows}`);
		console.log("--dry-run：未连接线上库");
		return;
	}

	const url = process.env.TURSO_DATABASE_URL || process.env.BSB_TURSO_DATABASE_URL || "";
	const authToken =
		process.env.TURSO_AUTH_TOKEN || process.env.BSB_TURSO_AUTH_TOKEN || "";
	if (!url) {
		console.error("缺少 TURSO_DATABASE_URL");
		process.exit(1);
	}
	if (!argv.yes) {
		console.error(`将 DROP 并重建 ${TABLES.join(", ")}，确认请加 --yes`);
		process.exit(1);
	}

	const driver = createTursoDriver({ url, authToken, timeoutMs: DRIVER_TIMEOUT_MS });
	await driver.ping();
	console.log(`线上库: ${driver.endpoint}`);

	console.log("DROP 旧表 …");
	await driver.batchRun(TABLES.map((table) => ({ sql: `DROP TABLE IF EXISTS ${quoteIdent(table)}` })));

	const db = createMirrorDb(driver);
	await db.ensureSchema();
	console.log("schema 已重建（含 sync_* 迁移列）");

	for (const table of TABLES) {
		const dumpColumns = sourceColumnsOf(syncDb, table).filter(Boolean);
		// 用线上实际列做交集：dump 里缺失的列交给默认值
		const onlineColumns = new Set(await fetchOnlineColumns(driver, table));
		const columns = dumpColumns.filter((column) => onlineColumns.has(column));
		const skipped = dumpColumns.filter((column) => !onlineColumns.has(column));
		if (skipped.length > 0) {
			console.log(`  ${table}: 跳过 dump 中线上不存在的列 ${skipped.join(", ")}`);
		}
		const sql = `INSERT OR REPLACE INTO ${quoteIdent(table)} (${columns
			.map(quoteIdent)
			.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;

		const rows = syncDb.prepare(`SELECT ${columns.map(quoteIdent).join(", ")} FROM ${quoteIdent(table)}`).all();
		let batch = [];
		let bytes = 0;
		let written = 0;
		const flush = async () => {
			if (batch.length === 0) return;
			await driver.batchRun(batch);
			written += batch.length;
			batch = [];
			bytes = 0;
		};
		for (const row of rows) {
			const args = columns.map((column) => row[column] ?? null);
			batch.push({ sql, args });
			bytes += rowBytes(row);
			if (batch.length >= argv.batch || bytes >= MAX_BATCH_BYTES) await flush();
		}
		await flush();
		if (written !== rows.length) {
			throw new Error(`${table}: 写入 ${written} 行，dump 有 ${rows.length} 行`);
		}
		console.log(`  ${table}: 写入 ${written} 行`);
	}

	// 校验：行数、快照可解码、分段总数
	for (const table of TABLES) {
		const online = await driver.all(`SELECT count(*) AS n FROM ${quoteIdent(table)}`);
		const count = Number(online[0]?.n || 0);
		if (count !== summary[table]) {
			throw new Error(`${table}: 线上 ${count} 行 ≠ dump ${summary[table]} 行`);
		}
	}
	const items = await driver.all("SELECT sum(item_count) AS n FROM prefix_snapshots");
	const expectedItems = syncDb.prepare("SELECT sum(item_count) AS n FROM prefix_snapshots").get().n;
	if (Number(items[0]?.n || 0) !== Number(expectedItems || 0)) {
		throw new Error(`item_count 总数不一致: ${items[0]?.n} ≠ ${expectedItems}`);
	}
	const sample = await db.getPrefixSnapshot("skipSegments", "0000");
	if (!sample || !Array.isArray(sample.items)) {
		throw new Error("skipSegments/0000 快照解码失败");
	}
	console.log(`校验通过：快照 0000 解出 ${sample.items.length} 个视频`);
	console.log("重建完成");
}

async function fetchOnlineColumns(driver, table) {
	const rows = await driver.all(`PRAGMA table_info(${quoteIdent(table)})`);
	return rows.map((row) => String(row.name));
}

main().catch((err) => {
	console.error(`重建失败: ${err?.stack || err}`);
	process.exit(1);
});
