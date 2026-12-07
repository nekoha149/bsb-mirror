import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { openMirrorDb, sha256Hex } from "./db.mjs";

async function* parseCsvStream(filePath) {
	const stream = fs.createReadStream(filePath, {
		encoding: "utf8",
		highWaterMark: 64 * 1024,
	});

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
						for (let c = 0; c < headers.length; c++) {
							obj[headers[c]] = row[c] ?? "";
						}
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
			for (let c = 0; c < headers.length; c++) {
				obj[headers[c]] = row[c] ?? "";
			}
			yield obj;
		}
	}
}

function findCsvFile(dirPath, targetBaseName) {
	const direct = path.join(dirPath, targetBaseName);
	if (fs.existsSync(direct)) return direct;

	const entries = fs.readdirSync(dirPath, { withFileTypes: true });
	for (const entry of entries) {
		if (entry.isFile() && entry.name.toLowerCase() === targetBaseName.toLowerCase()) {
			return path.join(dirPath, entry.name);
		}
		if (entry.isDirectory()) {
			const nested = findCsvFile(path.join(dirPath, entry.name), targetBaseName);
			if (nested) return nested;
		}
	}
	return null;
}

function extractZipToTemp(zipPath, tempDir) {
	try {
		execFileSync("unzip", ["-oq", zipPath, "-d", tempDir], { stdio: "pipe" });
		return;
	} catch {
		// Fallback to python3 zipfile module if unzip is not installed
	}
	try {
		execFileSync(
			"python3",
			[
				"-c",
				"import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])",
				zipPath,
				tempDir,
			],
			{ stdio: "pipe" },
		);
		return;
	} catch {
		throw new Error(
			"Failed to extract .zip archive: install 'unzip' or 'python3', or extract manually and pass the directory path.",
		);
	}
}

function computePrefix4(videoID, rawHashed) {
	if (typeof rawHashed === "string" && /^[0-9a-f]{4,}$/i.test(rawHashed.trim())) {
		return rawHashed.trim().slice(0, 4).toLowerCase();
	}
	return sha256Hex(videoID).slice(0, 4).toLowerCase();
}

async function importShardedCsv({ csvPath, stageDir, onRow }) {
	const shardFds = new Map();
	const hexChars = "0123456789abcdef";
	for (const ch of hexChars) {
		shardFds.set(ch, fs.openSync(path.join(stageDir, `${ch}.ndjson`), "w"));
	}

	let rowsRead = 0;
	let rowsKept = 0;
	try {
		for await (const row of parseCsvStream(csvPath)) {
			rowsRead += 1;
			const item = onRow(row);
			if (!item) continue;
			rowsKept += 1;
			const shardKey = item.prefix4[0];
			const fd = shardFds.get(shardKey);
			if (fd !== undefined) {
				fs.writeSync(fd, `${JSON.stringify(item)}\n`);
			}
		}
	} finally {
		for (const fd of shardFds.values()) {
			fs.closeSync(fd);
		}
	}
	return { rowsRead, rowsKept };
}

async function flushSkipSegmentShards(stageDir, db) {
	const hexChars = "0123456789abcdef";
	let prefixCount = 0;
	let videoSetCount = 0;

	for (const ch of hexChars) {
		const shardPath = path.join(stageDir, `${ch}.ndjson`);
		if (!fs.existsSync(shardPath) || fs.statSync(shardPath).size === 0) continue;

		const byPrefix = new Map();
		const text = fs.readFileSync(shardPath, "utf8");
		for (const line of text.split("\n")) {
			if (!line) continue;
			const rec = JSON.parse(line);
			let videosMap = byPrefix.get(rec.prefix4);
			if (!videosMap) {
				videosMap = new Map();
				byPrefix.set(rec.prefix4, videosMap);
			}
			let segs = videosMap.get(rec.videoID);
			if (!segs) {
				segs = [];
				videosMap.set(rec.videoID, segs);
			}
			segs.push(rec.segment);
		}

		const batch = [];
		const now = Date.now();
		for (const [prefix4, videosMap] of byPrefix.entries()) {
			const items = [];
			for (const [videoID, segments] of videosMap.entries()) {
				items.push({ videoID, segments });
				videoSetCount += 1;
			}
			batch.push({
				endpoint: "skipSegments",
				prefix4,
				items,
				now,
			});
			prefixCount += 1;
			if (batch.length >= 512) {
				db.putPrefixSnapshotsBatch(batch.splice(0, batch.length));
			}
		}
		if (batch.length > 0) {
			db.putPrefixSnapshotsBatch(batch);
		}
	}

	return { prefixCount, videoCount: videoSetCount };
}

async function flushLockCategoryShards(stageDir, db) {
	const hexChars = "0123456789abcdef";
	let prefixCount = 0;

	for (const ch of hexChars) {
		const shardPath = path.join(stageDir, `${ch}.ndjson`);
		if (!fs.existsSync(shardPath) || fs.statSync(shardPath).size === 0) continue;

		const byPrefix = new Map();
		const text = fs.readFileSync(shardPath, "utf8");
		for (const line of text.split("\n")) {
			if (!line) continue;
			const rec = JSON.parse(line);
			let videosMap = byPrefix.get(rec.prefix4);
			if (!videosMap) {
				videosMap = new Map();
				byPrefix.set(rec.prefix4, videosMap);
			}
			let existing = videosMap.get(rec.videoID);
			if (!existing) {
				existing = {
					videoID: rec.videoID,
					hash: rec.hash,
					reason: rec.reason || "",
					categories: [],
					actionTypes: [],
				};
				videosMap.set(rec.videoID, existing);
			}
			if (rec.reason && rec.reason.length > existing.reason.length) {
				existing.reason = rec.reason;
			}
			if (!existing.categories.includes(rec.category)) {
				existing.categories.push(rec.category);
			}
			if (rec.actionType && !existing.actionTypes.includes(rec.actionType)) {
				existing.actionTypes.push(rec.actionType);
			}
		}

		const batch = [];
		const now = Date.now();
		for (const [prefix4, videosMap] of byPrefix.entries()) {
			batch.push({
				endpoint: "lockCategories",
				prefix4,
				items: [...videosMap.values()],
				now,
			});
			prefixCount += 1;
			if (batch.length >= 512) {
				db.putPrefixSnapshotsBatch(batch.splice(0, batch.length));
			}
		}
		if (batch.length > 0) {
			db.putPrefixSnapshotsBatch(batch);
		}
	}

	return { prefixCount };
}

export async function importFromPath(inputPath, db) {
	const resolved = path.resolve(inputPath);
	if (!fs.existsSync(resolved)) {
		throw new Error(`Input path does not exist: ${resolved}`);
	}

	const tempDirs = [];
	let sourceDir = resolved;

	try {
		if (fs.statSync(resolved).isFile()) {
			if (!resolved.toLowerCase().endsWith(".zip")) {
				throw new Error("Input file must be a .zip archive or a directory containing CSV files.");
			}
			const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "bsb-extract-"));
			tempDirs.push(extractDir);
			extractZipToTemp(resolved, extractDir);
			sourceDir = extractDir;
		}

		const sponsorCsv = findCsvFile(sourceDir, "sponsorTimes.csv");
		const lockCsv = findCsvFile(sourceDir, "lockCategories.csv");
		if (!sponsorCsv && !lockCsv) {
			throw new Error(`No sponsorTimes.csv or lockCategories.csv found under ${sourceDir}`);
		}

		const summary = {
			segmentsRead: 0,
			segmentsImported: 0,
			segmentPrefixes: 0,
			videosImported: 0,
			locksRead: 0,
			locksImported: 0,
			lockPrefixes: 0,
		};

		if (sponsorCsv) {
			const stageSegDir = fs.mkdtempSync(path.join(os.tmpdir(), "bsb-stage-seg-"));
			tempDirs.push(stageSegDir);
			const segStage = await importShardedCsv({
				csvPath: sponsorCsv,
				stageDir: stageSegDir,
				onRow(row) {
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

					const prefix4 = computePrefix4(videoID, row.hashedVideoID);
					return {
						prefix4,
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
				},
			});
			const flushed = await flushSkipSegmentShards(stageSegDir, db);
			summary.segmentsRead = segStage.rowsRead;
			summary.segmentsImported = segStage.rowsKept;
			summary.segmentPrefixes = flushed.prefixCount;
			summary.videosImported = flushed.videoCount;
		}

		if (lockCsv) {
			const stageLockDir = fs.mkdtempSync(path.join(os.tmpdir(), "bsb-stage-lock-"));
			tempDirs.push(stageLockDir);
			const lockStage = await importShardedCsv({
				csvPath: lockCsv,
				stageDir: stageLockDir,
				onRow(row) {
					const videoID = (row.videoID || "").trim();
					const category = (row.category || "").trim();
					if (!videoID || !category) return null;
					const hash =
						row.hashedVideoID && row.hashedVideoID.trim()
							? row.hashedVideoID.trim().toLowerCase()
							: sha256Hex(videoID);
					return {
						prefix4: hash.slice(0, 4),
						videoID,
						hash,
						category,
						actionType: (row.actionType || "skip").trim(),
						reason: String(row.reason || ""),
					};
				},
			});
			const flushed = await flushLockCategoryShards(stageLockDir, db);
			summary.locksRead = lockStage.rowsRead;
			summary.locksImported = lockStage.rowsKept;
			summary.lockPrefixes = flushed.prefixCount;
		}

		db.setMeta("last_csv_import_at", String(Date.now()));
		db.checkpoint();
		return summary;
	} finally {
		for (const dir of tempDirs) {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
			} catch {
				// ignore temp cleanup failure
			}
		}
	}
}

function parseCliArgs(argv) {
	let inputPath = null;
	let dbPath =
		process.env.DB_PATH ||
		path.join(process.env.DATA_DIR || "./data", "bsb-mirror.sqlite");

	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--db") dbPath = argv[++i];
		else if (!argv[i].startsWith("-")) inputPath = argv[i];
	}
	return { inputPath, dbPath };
}

const isCliEntry =
	process.argv[1] &&
	import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isCliEntry) {
	const { inputPath, dbPath } = parseCliArgs(process.argv.slice(2));
	if (!inputPath) {
		console.error("Usage: node vps/import-csv.mjs <dir-or-database.zip> [--db ./data/bsb-mirror.sqlite]");
		process.exit(1);
	}
	const db = openMirrorDb(dbPath);
	try {
		const summary = await importFromPath(inputPath, db);
		const stats = db.getStats();
		console.log(
			JSON.stringify(
				{
					ok: true,
					...summary,
					dbBytes: stats.dbBytes,
				},
				null,
				2,
			),
		);
	} finally {
		db.close();
	}
}
