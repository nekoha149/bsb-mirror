#!/usr/bin/env node
// 把 SponsorBlock 的 CSV 数据灌入 Turso（Vercel 侧的持久层）。
// 用法：
//   TURSO_DATABASE_URL=libsql://xxx.turso.io TURSO_AUTH_TOKEN=... \
//     node vercel/scripts/import.mjs --source ./database.zip
//   node vercel/scripts/import.mjs --source ./csv-dir --batch 256 --dry-run
//
// 不依赖任何 npm 包，解压用系统 unzip；不使用 node:sqlite，
// 因此可以在本地、CI 或 VPS 上运行，但不要在 Vercel Function 里跑（会超时）。

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	createMirrorDb,
	encodeSnapshotPayload,
	sha256Hex,
} from "../lib/db.mjs";
import { createTursoDriver } from "../lib/turso.mjs";

const SNAPSHOT_ENDPOINT = "skipSegments";

function parseArgs(argv) {
	const args = { source: "", batch: 128, dryRun: false, endpoint: SNAPSHOT_ENDPOINT };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--source" || arg === "-s") args.source = argv[++i] || "";
		else if (arg === "--batch" || arg === "-b") args.batch = Number(argv[++i]) || 128;
		else if (arg === "--endpoint") args.endpoint = argv[++i] || SNAPSHOT_ENDPOINT;
		else if (arg === "--dry-run") args.dryRun = true;
		else if (arg === "--help" || arg === "-h") {
			console.log(
				"用法: node vercel/scripts/import.mjs --source <database.zip|csv 目录> [--batch 128] [--dry-run]",
			);
			process.exit(0);
		}
	}
	return args;
}

function findCsvFile(dir, name) {
	const stack = [dir];
	while (stack.length > 0) {
		const current = stack.pop();
		for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) stack.push(full);
			else if (entry.isFile() && entry.name.toLowerCase() === name.toLowerCase()) {
				return full;
			}
		}
	}
	return null;
}

async function* parseCsvStream(filePath) {
	const stream = fs.createReadStream(filePath, { encoding: "utf8", highWaterMark: 64 * 1024 });
	let row = [];
	let field = "";
	let inQuotes = false;
	let sawCR = false;
	let headers = null;

	for await (const chunk of stream) {
		for (let i = 0; i < chunk.length; i++) {
			const ch = chunk[i];

			if (sawCR) {
				sawCR = false;
				if (ch === "\n") continue;
			}

			if (inQuotes) {
				if (ch === '"') {
					if (i + 1 < chunk.length && chunk[i + 1] === '"') {
						field += '"';
						i += 1;
					} else {
						inQuotes = false;
					}
				} else {
					field += ch;
				}
				continue;
			}

			if (ch === '"') {
				inQuotes = true;
			} else if (ch === ",") {
				row.push(field);
				field = "";
			} else if (ch === "\r" || ch === "\n") {
				if (ch === "\r") sawCR = true;
				row.push(field);
				field = "";
				if (row.length > 1 || row[0] !== "") {
					if (!headers) {
						headers = row.map((h) => h.replace(/^\uFEFF/, "").trim());
					} else {
						const obj = {};
						for (let c = 0; c < headers.length; c++) obj[headers[c]] = row[c] ?? "";
						yield obj;
					}
				}
				row = [];
			} else {
				field += ch;
			}
		}
	}

	if (field.length > 0 || row.length > 0) {
		row.push(field);
		if (headers && (row.length > 1 || row[0] !== "")) {
			const obj = {};
			for (let c = 0; c < headers.length; c++) obj[headers[c]] = row[c] ?? "";
			yield obj;
		}
	}
}

function toSegment(row) {
	const videoID = (row.videoID || "").trim();
	const uuid = (row.UUID || "").trim();
	if (!videoID || !uuid) return null;

	const hidden = Number(row.hidden || 0);
	const shadowHidden = Number(row.shadowHidden || 0);
	const votes = Number(row.votes || 0);
	if (hidden !== 0 || shadowHidden !== 0 || votes <= -2) return null;

	const startTime = Number(row.startTime);
	const endTime = Number(row.endTime);
	if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) return null;

	const hashed = (row.hashedVideoID || "").trim().toLowerCase();
	const hash = hashed || sha256Hex(videoID);

	return {
		prefix4: hash.slice(0, 4),
		videoID,
		segment: {
			cid: String(row.cid || ""),
			category: String(row.category || "sponsor"),
			actionType: String(row.actionType || "skip"),
			segment: [startTime, endTime],
			UUID: uuid,
			videoDuration: Number(row.videoDuration || 0) || 0,
			locked: Number(row.locked || 0) || 0,
			votes,
			description: String(row.description || ""),
		},
	};
}

async function flush(db, pending, summary, argv) {
	if (pending.size === 0) return;
	for (const [prefix4, videos] of pending.entries()) {
		const items = [];
		for (const [videoID, segments] of videos.entries()) {
			items.push({ videoID, segments });
		}
		if (!argv.dryRun) {
			await db.putPrefixSnapshot(argv.endpoint, prefix4, items, null, Date.now());
		}
		summary.prefixesWritten += 1;
		summary.videosWritten += items.length;
		const { itemCount } = encodeSnapshotPayload(items);
		summary.payloadItems += itemCount;
	}
	pending.clear();
}

async function main() {
	const argv = parseArgs(process.argv.slice(2));
	if (!argv.source) {
		console.error("缺少 --source <database.zip|csv 目录>");
		process.exit(1);
	}

	const resolved = path.resolve(argv.source);
	if (!fs.existsSync(resolved)) {
		console.error(`路径不存在: ${resolved}`);
		process.exit(1);
	}

	let db = null;
	if (!argv.dryRun) {
		const url = process.env.TURSO_DATABASE_URL || process.env.BSB_TURSO_DATABASE_URL || "";
		if (!url) {
			console.error("缺少 TURSO_DATABASE_URL（或用 --dry-run 只做统计）");
			process.exit(1);
		}
		const driver = createTursoDriver({
			url,
			authToken: process.env.TURSO_AUTH_TOKEN || process.env.BSB_TURSO_AUTH_TOKEN || "",
		});
		db = createMirrorDb(driver);
		await db.ensureSchema();
	}

	const tempDirs = [];
	let csvPath = null;
	try {
		if (fs.statSync(resolved).isFile()) {
			if (!resolved.toLowerCase().endsWith(".zip")) {
				console.error("输入文件必须是 .zip 或包含 CSV 的目录");
				process.exit(1);
			}
			const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "bsb-vercel-extract-"));
			tempDirs.push(extractDir);
			execFileSync("unzip", ["-qq", "-o", resolved, "-d", extractDir], {
				stdio: "inherit",
			});
			csvPath = findCsvFile(extractDir, "sponsorTimes.csv");
		} else {
			csvPath = findCsvFile(resolved, "sponsorTimes.csv");
		}

		if (!csvPath) {
			console.error("未找到 sponsorTimes.csv");
			process.exit(1);
		}

		const summary = {
			rowsRead: 0,
			segmentsKept: 0,
			prefixesWritten: 0,
			videosWritten: 0,
			payloadItems: 0,
		};
		const pending = new Map();

		for await (const row of parseCsvStream(csvPath)) {
			summary.rowsRead += 1;
			const parsed = toSegment(row);
			if (!parsed) continue;
			summary.segmentsKept += 1;

			let videos = pending.get(parsed.prefix4);
			if (!videos) {
				videos = new Map();
				pending.set(parsed.prefix4, videos);
			}
			let segments = videos.get(parsed.videoID);
			if (!segments) {
				segments = [];
				videos.set(parsed.videoID, segments);
			}
			segments.push(parsed.segment);

			if (pending.size >= argv.batch) {
				await flush(db, pending, summary, argv);
			}
		}
		await flush(db, pending, summary, argv);

		console.log(
			JSON.stringify(
				{
					source: resolved,
					csv: csvPath,
					dryRun: argv.dryRun,
					endpoint: argv.endpoint,
					...summary,
				},
				null,
				2,
			),
		);
	} finally {
		for (const dir of tempDirs) {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
			} catch {
				// ignore
			}
		}
	}
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exit(1);
});
