import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";

export function sha256Hex(value) {
	return createHash("sha256").update(String(value)).digest("hex");
}

export function videoPrefix4(videoID) {
	return sha256Hex(videoID).slice(0, 4);
}

export function normalizeStrongEtag(etag) {
	if (typeof etag !== "string") return null;
	const trimmed = etag.trim();
	if (!trimmed) return null;
	return trimmed.replace(/^W\//i, "");
}

export function openMirrorDb(dbPath) {
	const resolvedPath = path.resolve(dbPath);
	const dir = path.dirname(resolvedPath);
	fs.mkdirSync(dir, { recursive: true });

	const sqlite = new DatabaseSync(resolvedPath);
	sqlite.exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA synchronous = NORMAL;
		PRAGMA cache_size = -8000;
		PRAGMA temp_store = FILE;
		PRAGMA mmap_size = 0;
		PRAGMA wal_autocheckpoint = 500;
		PRAGMA busy_timeout = 5000;

		CREATE TABLE IF NOT EXISTS prefix_snapshots (
			endpoint TEXT NOT NULL,
			prefix TEXT NOT NULL,
			payload_gz BLOB,
			etag TEXT,
			updated_at INTEGER NOT NULL,
			item_count INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (endpoint, prefix)
		);

		CREATE TABLE IF NOT EXISTS local_segments (
			uuid TEXT PRIMARY KEY,
			prefix TEXT NOT NULL,
			video_id TEXT NOT NULL,
			cid TEXT NOT NULL,
			category TEXT NOT NULL,
			action_type TEXT NOT NULL,
			start_time REAL NOT NULL,
			end_time REAL NOT NULL,
			video_duration REAL NOT NULL DEFAULT 0,
			locked INTEGER NOT NULL DEFAULT 0,
			votes INTEGER NOT NULL DEFAULT 0,
			description TEXT NOT NULL DEFAULT '',
			user_id TEXT NOT NULL DEFAULT '',
			time_submitted INTEGER NOT NULL,
			hidden INTEGER NOT NULL DEFAULT 0
		);

		CREATE INDEX IF NOT EXISTS idx_local_segments_prefix ON local_segments(prefix);
		CREATE INDEX IF NOT EXISTS idx_local_segments_video ON local_segments(video_id);

		CREATE TABLE IF NOT EXISTS local_votes (
			uuid TEXT PRIMARY KEY,
			delta INTEGER NOT NULL DEFAULT 0,
			updated_at INTEGER NOT NULL
		);

		CREATE TABLE IF NOT EXISTS kv_cache (
			cache_key TEXT PRIMARY KEY,
			status INTEGER NOT NULL,
			content_type TEXT NOT NULL,
			payload_gz BLOB NOT NULL,
			etag TEXT,
			updated_at INTEGER NOT NULL
		);

		CREATE TABLE IF NOT EXISTS meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);
	`);

	const stmtGetSnap = sqlite.prepare(
		"SELECT payload_gz, etag, updated_at, item_count FROM prefix_snapshots WHERE endpoint = ? AND prefix = ?",
	);
	const stmtPutSnap = sqlite.prepare(`
		INSERT INTO prefix_snapshots (endpoint, prefix, payload_gz, etag, updated_at, item_count)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(endpoint, prefix) DO UPDATE SET
			payload_gz = excluded.payload_gz,
			etag = excluded.etag,
			updated_at = excluded.updated_at,
			item_count = excluded.item_count
	`);
	const stmtTouchSnap = sqlite.prepare(`
		UPDATE prefix_snapshots
		SET updated_at = ?, etag = COALESCE(?, etag)
		WHERE endpoint = ? AND prefix = ?
	`);

	const stmtInsertLocalSeg = sqlite.prepare(`
		INSERT INTO local_segments (
			uuid, prefix, video_id, cid, category, action_type,
			start_time, end_time, video_duration, locked, votes,
			description, user_id, time_submitted, hidden
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(uuid) DO NOTHING
	`);
	const stmtGetLocalByPrefix = sqlite.prepare(
		"SELECT * FROM local_segments WHERE prefix = ? AND hidden = 0 ORDER BY time_submitted ASC",
	);
	const stmtGetLocalByVideo = sqlite.prepare(
		"SELECT * FROM local_segments WHERE video_id = ? AND hidden = 0 ORDER BY time_submitted ASC",
	);
	const stmtGetLocalByUuid = sqlite.prepare(
		"SELECT * FROM local_segments WHERE uuid = ?",
	);

	const stmtGetVote = sqlite.prepare(
		"SELECT delta FROM local_votes WHERE uuid = ?",
	);
	const stmtUpsertVote = sqlite.prepare(`
		INSERT INTO local_votes (uuid, delta, updated_at)
		VALUES (?, ?, ?)
		ON CONFLICT(uuid) DO UPDATE SET
			delta = excluded.delta,
			updated_at = excluded.updated_at
	`);
	const stmtUpdateLocalSegVotes = sqlite.prepare(
		"UPDATE local_segments SET votes = votes + ? WHERE uuid = ?",
	);

	const stmtGetKv = sqlite.prepare(
		"SELECT status, content_type, payload_gz, etag, updated_at FROM kv_cache WHERE cache_key = ?",
	);
	const stmtPutKv = sqlite.prepare(`
		INSERT INTO kv_cache (cache_key, status, content_type, payload_gz, etag, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(cache_key) DO UPDATE SET
			status = excluded.status,
			content_type = excluded.content_type,
			payload_gz = excluded.payload_gz,
			etag = excluded.etag,
			updated_at = excluded.updated_at
	`);

	// 帶查詢參數的 KV 快取按路徑分組，依 updated_at 由新到舊排名；
	// 每個路徑的上限可用 JSON 物件 { "/api/path": n } 個別指定，未指定的用預設上限
	const kvOverLimitSql = `
		SELECT cache_key, updated_at FROM (
			SELECT cache_key, updated_at,
				substr(cache_key, 1, instr(cache_key, '?') - 1) AS kv_path,
				ROW_NUMBER() OVER (
					PARTITION BY substr(cache_key, 1, instr(cache_key, '?') - 1)
					ORDER BY updated_at DESC, cache_key DESC
				) AS rn
			FROM kv_cache WHERE instr(cache_key, '?') > 0
		)
		WHERE rn > COALESCE((SELECT value FROM json_each(?) WHERE key = kv_path), ?)
	`;
	// 單一路徑的例行清理：鍵為 "<path>?..." 的列落在主鍵範圍 ["<path>?", "<path>@") 內
	// （'@' 是 '?' 的下一個字元），計數走主鍵索引，不需要排序整張表
	const stmtCountKvPath = sqlite.prepare(
		"SELECT COUNT(*) AS cnt FROM kv_cache WHERE cache_key >= ? AND cache_key < ?",
	);
	const stmtPruneKvPath = sqlite.prepare(`
		DELETE FROM kv_cache WHERE rowid IN (
			SELECT rowid FROM kv_cache WHERE cache_key >= ? AND cache_key < ?
			ORDER BY updated_at ASC, cache_key ASC LIMIT ?
		)
	`);
	sqlite.exec(
		// 計畫記錄 cache_key 而不是 rowid：kv_cache 以 TEXT 為主鍵，rowid 可能因 VACUUM 重新編號
		"CREATE TEMP TABLE IF NOT EXISTS kv_prune_plan (seq INTEGER PRIMARY KEY, cache_key TEXT NOT NULL, updated_at INTEGER NOT NULL)",
	);
	const stmtClearKvPlan = sqlite.prepare("DELETE FROM kv_prune_plan");
	const stmtFillKvPlan = sqlite.prepare(
		`INSERT INTO kv_prune_plan (cache_key, updated_at) ${kvOverLimitSql}`,
	);
	// 只刪除計畫建立後沒有再被更新過的列（updated_at 不變），避免刪掉剛寫入的資料
	const stmtRunKvPlan = sqlite.prepare(`
		DELETE FROM kv_cache WHERE cache_key IN (
			SELECT p.cache_key FROM (
				SELECT cache_key, updated_at FROM kv_prune_plan ORDER BY seq LIMIT ?
			) AS p
			WHERE p.updated_at = (SELECT updated_at FROM kv_cache AS k WHERE k.cache_key = p.cache_key)
		)
	`);
	const stmtShiftKvPlan = sqlite.prepare(
		"DELETE FROM kv_prune_plan WHERE seq IN (SELECT seq FROM kv_prune_plan ORDER BY seq LIMIT ?)",
	);

	const stmtGetMeta = sqlite.prepare("SELECT value FROM meta WHERE key = ?");
	const stmtSetMeta = sqlite.prepare(`
		INSERT INTO meta (key, value) VALUES (?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value
	`);
	const stmtHealth = sqlite.prepare("SELECT 1 AS ok");
	const stmtCountSnapsByEndpoint = sqlite.prepare(
		"SELECT endpoint, COUNT(*) AS cnt, COALESCE(SUM(item_count), 0) AS items FROM prefix_snapshots GROUP BY endpoint",
	);
	const stmtCountLocalSegs = sqlite.prepare(
		"SELECT COUNT(*) AS cnt FROM local_segments WHERE hidden = 0",
	);
	const stmtCountKv = sqlite.prepare("SELECT COUNT(*) AS cnt FROM kv_cache");
	const stmtAllMeta = sqlite.prepare("SELECT key, value FROM meta");

	let closed = false;

	function getMeta(key, defaultValue = null) {
		const row = stmtGetMeta.get(key);
		return row ? row.value : defaultValue;
	}

	function setMeta(key, value) {
		stmtSetMeta.run(key, String(value));
	}

	function incrementMeta(key, delta = 1) {
		const current = Number(getMeta(key, "0")) || 0;
		const next = current + delta;
		setMeta(key, String(next));
		return next;
	}

	function bumpLocalRevision() {
		return incrementMeta("local_revision", 1);
	}

	function encodeSnapshotPayload(itemsOrRawJson) {
		let parsed;
		let rawString;
		if (typeof itemsOrRawJson === "string") {
			rawString = itemsOrRawJson.trim() || "[]";
			parsed = JSON.parse(rawString);
		} else if (Array.isArray(itemsOrRawJson)) {
			parsed = itemsOrRawJson;
			rawString = JSON.stringify(parsed);
		} else {
			parsed = [];
			rawString = "[]";
		}

		const itemCount = Array.isArray(parsed) ? parsed.length : 1;
		if (Array.isArray(parsed) && parsed.length === 0) {
			return { gz: null, itemCount: 0 };
		}
		const gz = zlib.gzipSync(Buffer.from(rawString, "utf8"), { level: 4 });
		return { gz, itemCount };
	}

	function getPrefixSnapshot(endpoint, prefix4) {
		const row = stmtGetSnap.get(endpoint, prefix4.toLowerCase());
		if (!row) return null;
		let items = [];
		if (row.payload_gz !== null && row.payload_gz !== undefined) {
			const jsonText = zlib.gunzipSync(Buffer.from(row.payload_gz)).toString("utf8");
			items = JSON.parse(jsonText);
		}
		return {
			items,
			etag: row.etag || null,
			updatedAt: row.updated_at,
			itemCount: row.item_count,
		};
	}

	function putPrefixSnapshot(
		endpoint,
		prefix4,
		itemsOrRawJson,
		etag = null,
		now = Date.now(),
	) {
		const { gz, itemCount } = encodeSnapshotPayload(itemsOrRawJson);
		const normalizedEtag = normalizeStrongEtag(etag);
		stmtPutSnap.run(
			endpoint,
			prefix4.toLowerCase(),
			gz,
			normalizedEtag,
			now,
			itemCount,
		);
		return { itemCount, etag: normalizedEtag, updatedAt: now };
	}

	function putPrefixSnapshotsBatch(entries) {
		sqlite.exec("BEGIN IMMEDIATE");
		try {
			for (const entry of entries) {
				putPrefixSnapshot(
					entry.endpoint,
					entry.prefix4,
					entry.items,
					entry.etag ?? null,
					entry.now ?? Date.now(),
				);
			}
			sqlite.exec("COMMIT");
		} catch (err) {
			try {
				sqlite.exec("ROLLBACK");
			} catch {
				// ignore rollback error
			}
			throw err;
		}
	}

	function touchPrefixSnapshot(endpoint, prefix4, etag = null, now = Date.now()) {
		stmtTouchSnap.run(
			now,
			normalizeStrongEtag(etag),
			endpoint,
			prefix4.toLowerCase(),
		);
	}

	function insertLocalSegment(seg) {
		const prefix = (seg.prefix || videoPrefix4(seg.videoID)).toLowerCase();
		const timeSubmitted = seg.timeSubmitted ?? Date.now();
		stmtInsertLocalSeg.run(
			seg.uuid,
			prefix,
			seg.videoID,
			String(seg.cid ?? ""),
			seg.category,
			seg.actionType ?? "skip",
			Number(seg.startTime),
			Number(seg.endTime),
			Number(seg.videoDuration ?? 0),
			Number(seg.locked ?? 0),
			Number(seg.votes ?? 0),
			String(seg.description ?? ""),
			String(seg.userID ?? ""),
			timeSubmitted,
			Number(seg.hidden ?? 0),
		);
		bumpLocalRevision();
		return { ...seg, prefix, timeSubmitted };
	}

	function insertLocalSegmentsBatch(segments) {
		const list = Array.isArray(segments) ? segments.filter(Boolean) : [];
		if (list.length === 0) return [];
		sqlite.exec("BEGIN IMMEDIATE");
		try {
			const inserted = list.map((seg) => insertLocalSegment(seg));
			sqlite.exec("COMMIT");
			return inserted;
		} catch (err) {
			try {
				sqlite.exec("ROLLBACK");
			} catch {
				// ignore rollback error
			}
			throw err;
		}
	}

	function getLocalSegmentsByPrefix(prefix4) {
		return stmtGetLocalByPrefix.all(prefix4.toLowerCase());
	}

	function getLocalSegmentsByVideo(videoID) {
		return stmtGetLocalByVideo.all(videoID);
	}

	function getLocalSegmentByUuid(uuid) {
		return stmtGetLocalByUuid.get(uuid) || null;
	}

	function applyLocalVote(uuid, voteType, now = Date.now()) {
		const existing = stmtGetVote.get(uuid);
		let nextDelta = existing ? Number(existing.delta) : 0;
		let step = 0;

		if (voteType === 1) {
			nextDelta += 1;
			step = 1;
		} else if (voteType === 0) {
			nextDelta -= 1;
			step = -1;
		} else if (voteType === 20) {
			step = -nextDelta;
			nextDelta = 0;
		} else {
			return { uuid, delta: nextDelta, changed: false };
		}

		sqlite.exec("BEGIN IMMEDIATE");
		try {
			stmtUpsertVote.run(uuid, nextDelta, now);
			if (step !== 0) {
				stmtUpdateLocalSegVotes.run(step, uuid);
			}
			sqlite.exec("COMMIT");
		} catch (err) {
			try {
				sqlite.exec("ROLLBACK");
			} catch {
				// ignore
			}
			throw err;
		}

		bumpLocalRevision();
		return { uuid, delta: nextDelta, changed: true };
	}

	function getLocalVotesMap(uuids) {
		const map = new Map();
		if (!Array.isArray(uuids) || uuids.length === 0) return map;
		const unique = [...new Set(uuids.filter(Boolean))];
		const chunkSize = 200;
		for (let i = 0; i < unique.length; i += chunkSize) {
			const chunk = unique.slice(i, i + chunkSize);
			const placeholders = chunk.map(() => "?").join(",");
			const rows = sqlite
				.prepare(
					`SELECT uuid, delta FROM local_votes WHERE uuid IN (${placeholders})`,
				)
				.all(...chunk);
			for (const row of rows) {
				map.set(row.uuid, Number(row.delta));
			}
		}
		return map;
	}

	function getKvCache(key) {
		const row = stmtGetKv.get(key);
		if (!row) return null;
		const body = zlib.gunzipSync(Buffer.from(row.payload_gz));
		return {
			status: row.status,
			contentType: row.content_type,
			body,
			etag: row.etag || null,
			updatedAt: row.updated_at,
		};
	}

	function putKvCache(
		key,
		status,
		contentType,
		bodyBuf,
		etag = null,
		now = Date.now(),
	) {
		const rawBuf = Buffer.isBuffer(bodyBuf)
			? bodyBuf
			: Buffer.from(String(bodyBuf), "utf8");
		const gz = zlib.gzipSync(rawBuf, { level: 4 });
		stmtPutKv.run(
			key,
			status,
			contentType || "application/json; charset=utf-8",
			gz,
			normalizeStrongEtag(etag),
			now,
		);
	}

	function assertPositiveInt(name, value) {
		if (!Number.isSafeInteger(value) || value < 1) {
			throw new RangeError(`${name} must be a positive integer, got ${value}`);
		}
	}

	function kvLimitArgs(maxEntries, pathLimits) {
		assertPositiveInt("maxEntries", maxEntries);
		if (pathLimits === null || typeof pathLimits !== "object" || Array.isArray(pathLimits)) {
			throw new TypeError("pathLimits must be a plain object");
		}
		for (const [p, n] of Object.entries(pathLimits)) assertPositiveInt(`pathLimits[${p}]`, n);
		return [JSON.stringify(pathLimits), maxEntries];
	}

	// 帶查詢參數的 KV 快取按路徑分別計算，每個路徑只保留最近更新的 limit 筆
	// （updated_at 相同時以 cache_key 決定）；刷某個路徑的隨機參數只會淘汰該路徑自己的舊資料；
	// 不帶參數的固定路徑永不淘汰。非法上限直接拋錯，避免誤刪幾乎全部快取。回傳刪除的筆數。
	function pruneKvPath(pathname, limit) {
		if (typeof pathname !== "string" || !pathname.startsWith("/") || pathname.includes("?")) {
			throw new TypeError(`pathname must be a path without query, got ${pathname}`);
		}
		assertPositiveInt("limit", limit);
		const lo = `${pathname}?`;
		const hi = `${pathname}@`;
		const excess = Number(stmtCountKvPath.get(lo, hi).cnt) - limit;
		if (excess <= 0) return 0;
		return Number(stmtPruneKvPath.run(lo, hi, excess).changes);
	}

	// 所有路徑一起清理（啟動時處理舊版本累積的快取）。存量可能很大，因此分批：
	// planKvPrune 只排序一次，把超出上限的列記進暫存表；
	// 之後每次 runKvPrunePlan 依主鍵刪除最多 batchSize 筆，不再重新排序。
	function planKvPrune(maxEntries, pathLimits = {}) {
		const args = kvLimitArgs(maxEntries, pathLimits);
		stmtClearKvPlan.run();
		return Number(stmtFillKvPlan.run(...args).changes);
	}

	// 回傳 { removed, done }；done 為 true 表示計畫已執行完
	function runKvPrunePlan(batchSize) {
		assertPositiveInt("batchSize", batchSize);
		sqlite.exec("BEGIN IMMEDIATE");
		try {
			const removed = Number(stmtRunKvPlan.run(batchSize).changes);
			const shifted = Number(stmtShiftKvPlan.run(batchSize).changes);
			sqlite.exec("COMMIT");
			return { removed, done: shifted < batchSize };
		} catch (err) {
			try {
				sqlite.exec("ROLLBACK");
			} catch {
				// ignore
			}
			throw err;
		}
	}

	function healthCheck() {
		const row = stmtHealth.get();
		return Boolean(row && row.ok === 1);
	}

	function checkpoint() {
		if (closed) return;
		sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE);");
	}

	function getStats() {
		const endpoints = {
			skipSegments: { prefixes: 0, items: 0 },
			videoLabels: { prefixes: 0, items: 0 },
			lockCategories: { prefixes: 0, items: 0 },
			portVideo: { prefixes: 0, items: 0 },
		};
		for (const row of stmtCountSnapsByEndpoint.all()) {
			endpoints[row.endpoint] = {
				prefixes: Number(row.cnt),
				items: Number(row.items),
			};
		}

		let dbBytes = 0;
		let walBytes = 0;
		try {
			dbBytes = fs.statSync(resolvedPath).size;
		} catch {
			// ignore
		}
		try {
			walBytes = fs.statSync(`${resolvedPath}-wal`).size;
		} catch {
			// ignore
		}

		const metaObj = {};
		for (const row of stmtAllMeta.all()) {
			metaObj[row.key] = row.value;
		}

		return {
			dbPath: resolvedPath,
			dbDir: dir,
			dbBytes,
			walBytes,
			localSegments: Number(stmtCountLocalSegs.get().cnt),
			kvEntries: Number(stmtCountKv.get().cnt),
			endpoints,
			meta: metaObj,
		};
	}

	function close() {
		if (closed) return;
		try {
			checkpoint();
		} catch {
			// ignore checkpoint errors on close
		}
		closed = true;
		sqlite.close();
	}

	return {
		dbPath: resolvedPath,
		dbDir: dir,
		getPrefixSnapshot,
		putPrefixSnapshot,
		putPrefixSnapshotsBatch,
		touchPrefixSnapshot,
		insertLocalSegment,
		insertLocalSegmentsBatch,
		getLocalSegmentsByPrefix,
		getLocalSegmentsByVideo,
		getLocalSegmentByUuid,
		applyLocalVote,
		getLocalVotesMap,
		getKvCache,
		putKvCache,
		pruneKvPath,
		planKvPrune,
		runKvPrunePlan,
		getMeta,
		setMeta,
		incrementMeta,
		bumpLocalRevision,
		healthCheck,
		checkpoint,
		getStats,
		close,
	};
}
