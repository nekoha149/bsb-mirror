// Vercel 侧的持久层：与 vps/db.mjs 共用同一套 schema，
// 但驱动换成 Turso（libSQL over HTTP），因此在 Function 里不依赖 node:sqlite。
// SQL 尽量与 vps/db.mjs 保持一致，方便与其他节点共用 dump / 导入工具。

import { createHash } from "node:crypto";
import zlib from "node:zlib";

// 建表与建索引必须分开：旧库可能缺少 sync_* 列，要先迁移再加索引，
// 否则 CREATE INDEX ... (sync_state) 失败会把整个 ensureSchema 带崩。
export const TABLE_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS prefix_snapshots (
		endpoint TEXT NOT NULL,
		prefix TEXT NOT NULL,
		payload_gz BLOB,
		etag TEXT,
		updated_at INTEGER NOT NULL,
		item_count INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (endpoint, prefix)
	)`,
	`CREATE TABLE IF NOT EXISTS local_segments (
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
		hidden INTEGER NOT NULL DEFAULT 0,
		sync_state TEXT NOT NULL DEFAULT 'local',
		synced_at INTEGER NOT NULL DEFAULT 0,
		sync_attempts INTEGER NOT NULL DEFAULT 0,
		sync_error TEXT NOT NULL DEFAULT '',
		sync_payload TEXT NOT NULL DEFAULT ''
	)`,
	`CREATE TABLE IF NOT EXISTS local_votes (
		uuid TEXT PRIMARY KEY,
		delta INTEGER NOT NULL DEFAULT 0,
		updated_at INTEGER NOT NULL,
		sync_state TEXT NOT NULL DEFAULT 'local',
		synced_at INTEGER NOT NULL DEFAULT 0,
		sync_attempts INTEGER NOT NULL DEFAULT 0,
		sync_error TEXT NOT NULL DEFAULT '',
		sync_payload TEXT NOT NULL DEFAULT ''
	)`,
	`CREATE TABLE IF NOT EXISTS kv_cache (
		cache_key TEXT PRIMARY KEY,
		status INTEGER NOT NULL,
		content_type TEXT NOT NULL,
		payload_gz BLOB NOT NULL,
		etag TEXT,
		updated_at INTEGER NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS meta (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	)`,
];

export const INDEX_STATEMENTS = [
	`CREATE INDEX IF NOT EXISTS idx_local_segments_prefix ON local_segments(prefix)`,
	`CREATE INDEX IF NOT EXISTS idx_local_segments_video ON local_segments(video_id)`,
	`CREATE INDEX IF NOT EXISTS idx_local_segments_sync ON local_segments(sync_state, time_submitted)`,
	`CREATE INDEX IF NOT EXISTS idx_local_segments_prefix_hidden ON local_segments(prefix, hidden, time_submitted)`,
	`CREATE INDEX IF NOT EXISTS idx_local_segments_video_hidden ON local_segments(video_id, hidden, time_submitted)`,
	`CREATE INDEX IF NOT EXISTS idx_local_votes_sync ON local_votes(sync_state, updated_at)`,
];

export const SCHEMA_STATEMENTS = [...TABLE_STATEMENTS, ...INDEX_STATEMENTS];

// 旧库升级：local_segments / local_votes 加同步状态列。
// 默认值 'local' 表示这一行没有同步记录（老数据或纯本地节点），读取时照旧叠加。
const MIGRATION_TABLES = ["local_segments", "local_votes"];
const MIGRATION_COLUMNS = [
	["local_segments", "sync_state", "TEXT NOT NULL DEFAULT 'local'"],
	["local_segments", "synced_at", "INTEGER NOT NULL DEFAULT 0"],
	["local_segments", "sync_attempts", "INTEGER NOT NULL DEFAULT 0"],
	["local_segments", "sync_error", "TEXT NOT NULL DEFAULT ''"],
	["local_segments", "sync_payload", "TEXT NOT NULL DEFAULT ''"],
	["local_votes", "sync_state", "TEXT NOT NULL DEFAULT 'local'"],
	["local_votes", "synced_at", "INTEGER NOT NULL DEFAULT 0"],
	["local_votes", "sync_attempts", "INTEGER NOT NULL DEFAULT 0"],
	["local_votes", "sync_error", "TEXT NOT NULL DEFAULT ''"],
	["local_votes", "sync_payload", "TEXT NOT NULL DEFAULT ''"],
];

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

export function encodeSnapshotPayload(itemsOrRawJson) {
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

function decodeSnapshotRow(row) {
	if (!row) return null;
	let items = [];
	const blob = row.payload_gz;
	if (blob !== null && blob !== undefined) {
		const text = zlib.gunzipSync(Buffer.from(blob)).toString("utf8");
		items = JSON.parse(text);
	}
	return {
		items,
		etag: row.etag || null,
		updatedAt: Number(row.updated_at) || 0,
		itemCount: Number(row.item_count) || 0,
	};
}

export function segmentRowToApi(row) {
	return {
		cid: row.cid,
		category: row.category,
		actionType: row.action_type,
		segment: [Number(row.start_time), Number(row.end_time)],
		UUID: row.uuid,
		videoDuration: Number(row.video_duration) || 0,
		locked: Number(row.locked) || 0,
		votes: Number(row.votes) || 0,
		description: row.description || "",
	};
}

const SNAPSHOT_COLUMNS = "payload_gz, etag, updated_at, item_count";
const LOCAL_SEGMENT_COLUMNS = "*";
const STATS_CACHE_KEY = "stats_cache";
const DEFAULT_STATS_CACHE_TTL_SEC = 60;

export function createMirrorDb(driver, options = {}) {
	const now = options.now || (() => Date.now());
	let schemaReady = null;
	const parsedStatsCacheTtl = Number(
		options.statsCacheTtlSec ?? DEFAULT_STATS_CACHE_TTL_SEC,
	);
	const statsCacheTtlMs =
		Number.isFinite(parsedStatsCacheTtl) && parsedStatsCacheTtl > 0
			? parsedStatsCacheTtl * 1000
			: 0;
	let statsCache = null;

	function invalidateStatsMemory() {
		if (statsCacheTtlMs > 0) statsCache = null;
	}

	function statsInvalidationStatements() {
		if (statsCacheTtlMs <= 0) return [];
		invalidateStatsMemory();
		return [{ sql: "DELETE FROM meta WHERE key = ?", args: [STATS_CACHE_KEY] }];
	}

	async function runInvalidatingStats(sql, args) {
		const statements = [{ sql, args }];
		if (statsCacheTtlMs > 0) {
			statements.push(...statsInvalidationStatements());
		}
		await driver.batchRun(statements);
	}

	async function addMissingColumns(statements) {
		if (statements.length === 0) return 0;
		try {
			await driver.batchRun(statements);
			return statements.length;
		} catch {
			// 多实例并发升级或驱动不支持多语句时，逐条执行并忽略“列已存在”
			let added = 0;
			for (const statement of statements) {
				try {
					await driver.run(statement.sql);
					added += 1;
				} catch (err) {
					const message = String(err?.message || "");
					if (/duplicate column name|already exists/i.test(message)) continue;
					throw err;
				}
			}
			return added;
		}
	}

	async function migrateColumns() {
		let tableInfos;
		try {
			tableInfos = await driver.batchAll(
				MIGRATION_TABLES.map((table) => ({ sql: `PRAGMA table_info(${table})` })),
			);
		} catch {
			// 某些 libSQL/Turso 版本不给跑 PRAGMA：直接盲加，重复列会被忽略
			return addMissingColumns(
				MIGRATION_COLUMNS.map(([table, column, definition]) => ({
					sql: `ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`,
				})),
			);
		}
		const existing = new Map();
		MIGRATION_TABLES.forEach((table, index) => {
			const rows = tableInfos[index] || [];
			existing.set(table, new Set(rows.map((row) => String(row.name))));
		});
		const missing = [];
		for (const [table, column, definition] of MIGRATION_COLUMNS) {
			if (existing.get(table)?.has(column)) continue;
			missing.push({ sql: `ALTER TABLE ${table} ADD COLUMN ${column} ${definition}` });
		}
		return addMissingColumns(missing);
	}

	function ensureSchema() {
		if (!schemaReady) {
			schemaReady = driver
				.batchRun(TABLE_STATEMENTS.map((sql) => ({ sql })))
				.then(() => migrateColumns())
				.then(() => driver.batchRun(INDEX_STATEMENTS.map((sql) => ({ sql }))))
				.catch((err) => {
					schemaReady = null;
					throw err;
				});
		}
		return schemaReady;
	}

	async function fetchPrefixContext(endpoint, prefix4) {
		await ensureSchema();
		const [snapshots, localRows, revisionRows] = await driver.batchAll([
			{
				sql: `SELECT ${SNAPSHOT_COLUMNS} FROM prefix_snapshots WHERE endpoint = ? AND prefix = ?`,
				args: [endpoint, String(prefix4).toLowerCase()],
			},
			{
				sql: `SELECT ${LOCAL_SEGMENT_COLUMNS} FROM local_segments WHERE prefix = ? AND hidden = 0 ORDER BY time_submitted ASC`,
				args: [String(prefix4).toLowerCase()],
			},
			{ sql: "SELECT value FROM meta WHERE key = 'local_revision'" },
		]);
		return {
			snapshot: decodeSnapshotRow(snapshots[0] || null),
			localRows: localRows || [],
			revision: revisionRows[0] ? String(revisionRows[0].value) : "0",
		};
	}

	async function getPrefixSnapshot(endpoint, prefix4) {
		await ensureSchema();
		const rows = await driver.all(
			`SELECT ${SNAPSHOT_COLUMNS} FROM prefix_snapshots WHERE endpoint = ? AND prefix = ?`,
			[endpoint, String(prefix4).toLowerCase()],
		);
		return decodeSnapshotRow(rows[0] || null);
	}

	async function putPrefixSnapshot(
		endpoint,
		prefix4,
		itemsOrRawJson,
		etag = null,
		timestamp = now(),
	) {
		await ensureSchema();
		const { gz, itemCount } = encodeSnapshotPayload(itemsOrRawJson);
		const normalizedEtag = normalizeStrongEtag(etag);
		await driver.run(
			`INSERT INTO prefix_snapshots (endpoint, prefix, payload_gz, etag, updated_at, item_count)
			 VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT(endpoint, prefix) DO UPDATE SET
				payload_gz = excluded.payload_gz,
				etag = excluded.etag,
				updated_at = excluded.updated_at,
				item_count = excluded.item_count`,
			[
				endpoint,
				String(prefix4).toLowerCase(),
				gz,
				normalizedEtag,
				timestamp,
				itemCount,
			],
		);
		return { itemCount, etag: normalizedEtag, updatedAt: timestamp };
	}

	async function touchPrefixSnapshot(
		endpoint,
		prefix4,
		etag = null,
		timestamp = now(),
	) {
		await ensureSchema();
		await driver.run(
			`UPDATE prefix_snapshots SET updated_at = ?, etag = COALESCE(?, etag)
			 WHERE endpoint = ? AND prefix = ?`,
			[timestamp, normalizeStrongEtag(etag), endpoint, String(prefix4).toLowerCase()],
		);
	}

	async function getLocalSegmentsByVideo(videoID) {
		await ensureSchema();
		return driver.all(
			`SELECT ${LOCAL_SEGMENT_COLUMNS} FROM local_segments WHERE video_id = ? AND hidden = 0 ORDER BY time_submitted ASC`,
			[videoID],
		);
	}

	async function getLocalSegmentsByUuids(uuids) {
		const unique = [...new Set((uuids || []).filter(Boolean))];
		if (unique.length === 0) return [];
		await ensureSchema();
		const rows = [];
		const chunkSize = 200;
		for (let i = 0; i < unique.length; i += chunkSize) {
			const chunk = unique.slice(i, i + chunkSize);
			const placeholders = chunk.map(() => "?").join(",");
			rows.push(
				...(await driver.all(
					`SELECT ${LOCAL_SEGMENT_COLUMNS} FROM local_segments WHERE uuid IN (${placeholders})`,
					chunk,
				)),
			);
		}
		return rows;
	}

	function localSegmentInsertStatement(segment, timestamp) {
		return {
			sql: `INSERT INTO local_segments (
				uuid, prefix, video_id, cid, category, action_type,
				start_time, end_time, video_duration, locked, votes,
				description, user_id, time_submitted, hidden,
				sync_state, synced_at, sync_attempts, sync_error, sync_payload
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(uuid) DO NOTHING`,
			args: [
				segment.uuid,
				segment.prefix,
				segment.videoID,
				segment.cid || "",
				segment.category,
				segment.actionType || "skip",
				Number(segment.startTime),
				Number(segment.endTime),
				Number(segment.videoDuration || 0),
				Number(segment.locked || 0),
				Number(segment.votes || 0),
				segment.description || "",
				segment.userID || "",
				timestamp,
				0,
				segment.syncState || "local",
				Number(segment.syncedAt || 0),
				0,
				"",
				segment.syncPayload || "",
			],
		};
	}

	function bumpLocalRevisionStatement() {
		return {
			sql: "INSERT INTO meta (key, value) VALUES ('local_revision', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1",
		};
	}

	async function insertLocalSegment(segment) {
		await ensureSchema();
		const timestamp = segment.timeSubmitted ?? now();
		const statements = [
			localSegmentInsertStatement(segment, timestamp),
			bumpLocalRevisionStatement(),
			...statsInvalidationStatements(),
		];
		await driver.batchRun(statements);
		return { ...segment, timeSubmitted: timestamp };
	}

	async function insertLocalSegmentsBatch(segments, timestamp = now()) {
		const list = Array.isArray(segments) ? segments.filter(Boolean) : [];
		if (list.length === 0) return [];
		await ensureSchema();
		const statements = list.map((segment) =>
			localSegmentInsertStatement(segment, segment.timeSubmitted ?? timestamp),
		);
		statements.push(bumpLocalRevisionStatement());
		statements.push(...statsInvalidationStatements());
		// 一条事务写完：要么全进库，要么一条都不留
		await driver.transactionRun(statements);
		return list.map((segment) => ({
			...segment,
			timeSubmitted: segment.timeSubmitted ?? timestamp,
		}));
	}

	async function markLocalSegmentsSynced(uuids, timestamp = now()) {
		const list = (uuids || []).filter(Boolean);
		if (list.length === 0) return 0;
		await ensureSchema();
		const placeholders = list.map(() => "?").join(",");
		await runInvalidatingStats(
			`UPDATE local_segments SET sync_state = 'synced', synced_at = ?, sync_error = ''
			 WHERE uuid IN (${placeholders})`,
			[timestamp, ...list],
		);
		return list.length;
	}

	async function recordLocalSegmentsSyncFailure(uuids, error, timestamp = now()) {
		const list = (uuids || []).filter(Boolean);
		if (list.length === 0) return 0;
		await ensureSchema();
		const placeholders = list.map(() => "?").join(",");
		await runInvalidatingStats(
			`UPDATE local_segments SET sync_state = 'pending',
				sync_attempts = sync_attempts + 1, sync_error = ?, synced_at = 0
			 WHERE uuid IN (${placeholders})`,
			[String(error || "upstream_unavailable").slice(0, 200), ...list],
		);
		void timestamp;
		return list.length;
	}

	async function getPendingLocalSegments(limit = 5, maxAttempts = 10) {
		await ensureSchema();
		return driver.all(
			`SELECT ${LOCAL_SEGMENT_COLUMNS} FROM local_segments
			 WHERE sync_state = 'pending' AND sync_attempts < ?
			 ORDER BY time_submitted ASC LIMIT ?`,
			[Math.max(1, Number(maxAttempts) || 1), Math.max(1, Number(limit) || 1)],
		);
	}

	async function getLocalVotesMap(uuids, options = {}) {
		const map = new Map();
		const unique = [...new Set((uuids || []).filter(Boolean))];
		if (unique.length === 0) return map;
		const snapshotUpdatedAt = Number(options.snapshotUpdatedAt) || 0;
		await ensureSchema();
		const chunkSize = 200;
		for (let i = 0; i < unique.length; i += chunkSize) {
			const chunk = unique.slice(i, i + chunkSize);
			const placeholders = chunk.map(() => "?").join(",");
			const rows = await driver.all(
				`SELECT uuid, delta, sync_state, synced_at FROM local_votes WHERE uuid IN (${placeholders})`,
				chunk,
			);
			for (const row of rows) {
				const syncedAt = Number(row.synced_at) || 0;
				// 已同步、且上游快照是在同步之后抓的：这一票已经在快照里，不再叠加
				if (row.sync_state === "synced" && syncedAt > 0 && syncedAt <= snapshotUpdatedAt) {
					continue;
				}
				map.set(row.uuid, Number(row.delta));
			}
		}
		return map;
	}

	async function getPendingLocalVotes(limit = 5, maxAttempts = 10) {
		await ensureSchema();
		return driver.all(
			`SELECT uuid, delta, sync_payload, sync_attempts FROM local_votes
			 WHERE sync_state = 'pending' AND sync_attempts < ?
			 ORDER BY updated_at ASC LIMIT ?`,
			[Math.max(1, Number(maxAttempts) || 1), Math.max(1, Number(limit) || 1)],
		);
	}

	async function markLocalVoteSynced(uuid, timestamp = now()) {
		await ensureSchema();
		await runInvalidatingStats(
			`UPDATE local_votes SET sync_state = 'synced', synced_at = ?, sync_error = '' WHERE uuid = ?`,
			[timestamp, String(uuid)],
		);
	}

	async function recordLocalVoteSyncFailure(uuid, error) {
		await ensureSchema();
		await runInvalidatingStats(
			`UPDATE local_votes SET sync_state = 'pending', sync_attempts = sync_attempts + 1,
				sync_error = ? WHERE uuid = ?`,
			[String(error || "upstream_unavailable").slice(0, 200), String(uuid)],
		);
	}

	async function getVoteDelta(uuid) {
		await ensureSchema();
		const rows = await driver.all(
			"SELECT delta FROM local_votes WHERE uuid = ?",
			[uuid],
		);
		return rows[0] ? Number(rows[0].delta) : 0;
	}

	async function applyLocalVote(uuid, voteType, timestampOrOptions = now(), maybeOptions = {}) {
		const options =
			typeof timestampOrOptions === "object" && timestampOrOptions !== null
				? timestampOrOptions
				: maybeOptions;
		const timestamp =
			typeof timestampOrOptions === "number" ? timestampOrOptions : options.timestamp ?? now();
		const current = await getVoteDelta(uuid);
		let nextDelta = current;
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
			return { uuid, delta: current, changed: false };
		}

		const statements = [
			{
				sql: `INSERT INTO local_votes (
					uuid, delta, updated_at, sync_state, synced_at, sync_attempts, sync_error, sync_payload
				) VALUES (?, ?, ?, ?, 0, 0, '', ?)
				 ON CONFLICT(uuid) DO UPDATE SET
					delta = excluded.delta, updated_at = excluded.updated_at,
					sync_state = excluded.sync_state, synced_at = 0,
					sync_error = '', sync_payload = excluded.sync_payload`,
				args: [
					uuid,
					nextDelta,
					timestamp,
					options.syncState || "local",
					options.syncPayload || "",
				],
			},
		];
		if (step !== 0) {
			statements.push({
				sql: "UPDATE local_segments SET votes = votes + ? WHERE uuid = ?",
				args: [step, uuid],
			});
		}
		statements.push({
			sql: "INSERT INTO meta (key, value) VALUES ('local_revision', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1",
		});
		statements.push(...statsInvalidationStatements());
		await ensureSchema();
		await driver.transactionRun(statements);
		return { uuid, delta: nextDelta, changed: true };
	}

	async function getKvCache(cacheKey) {
		await ensureSchema();
		const rows = await driver.all(
			"SELECT status, content_type, payload_gz, etag, updated_at FROM kv_cache WHERE cache_key = ?",
			[cacheKey],
		);
		const row = rows[0];
		if (!row) return null;
		const body = zlib.gunzipSync(Buffer.from(row.payload_gz));
		return {
			status: Number(row.status) || 200,
			contentType: row.content_type || "application/json; charset=utf-8",
			body,
			etag: row.etag || null,
			updatedAt: Number(row.updated_at) || 0,
		};
	}

	async function putKvCache(
		cacheKey,
		status,
		contentType,
		bodyBuf,
		etag = null,
		timestamp = now(),
	) {
		await ensureSchema();
		const raw = Buffer.isBuffer(bodyBuf)
			? bodyBuf
			: Buffer.from(String(bodyBuf), "utf8");
		const gz = zlib.gzipSync(raw, { level: 4 });
		await driver.run(
			`INSERT INTO kv_cache (cache_key, status, content_type, payload_gz, etag, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT(cache_key) DO UPDATE SET
				status = excluded.status,
				content_type = excluded.content_type,
				payload_gz = excluded.payload_gz,
				etag = excluded.etag,
				updated_at = excluded.updated_at`,
			[
				cacheKey,
				Number(status) || 200,
				contentType || "application/json; charset=utf-8",
				gz,
				normalizeStrongEtag(etag),
				timestamp,
			],
		);
	}

	async function getMeta(key, defaultValue = null) {
		await ensureSchema();
		const rows = await driver.all("SELECT value FROM meta WHERE key = ?", [key]);
		return rows[0] ? String(rows[0].value) : defaultValue;
	}

	async function setMeta(key, value) {
		await ensureSchema();
		await driver.run(
			"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			[key, String(value)],
		);
	}

	async function computeStats() {
		const [endpoints, segments, votes, pending] = await driver.batchAll([
			{
				sql: `SELECT endpoint, COUNT(*) AS cnt, COALESCE(SUM(item_count), 0) AS items
				 FROM prefix_snapshots GROUP BY endpoint`,
			},
			{ sql: "SELECT COUNT(*) AS cnt FROM local_segments WHERE hidden = 0" },
			{ sql: "SELECT COUNT(*) AS cnt FROM local_votes" },
			{
				sql: `SELECT
					(SELECT COUNT(*) FROM local_segments WHERE sync_state = 'pending') AS segs,
					(SELECT COUNT(*) FROM local_votes WHERE sync_state = 'pending') AS votes`,
			},
		]);
		const byEndpoint = {};
		for (const row of endpoints) {
			byEndpoint[row.endpoint] = {
				prefixes: Number(row.cnt) || 0,
				items: Number(row.items) || 0,
			};
		}
		return {
			endpoints: byEndpoint,
			localSegments: Number(segments[0]?.cnt) || 0,
			localVotes: Number(votes[0]?.cnt) || 0,
			pendingSync: {
				segments: Number(pending[0]?.segs) || 0,
				votes: Number(pending[0]?.votes) || 0,
			},
		};
	}

	async function getStats() {
		await ensureSchema();
		const ts = now();
		if (statsCacheTtlMs > 0) {
			if (statsCache && ts - statsCache.at < statsCacheTtlMs) {
				return statsCache.stats;
			}
			const rows = await driver.all("SELECT value FROM meta WHERE key = ?", [
				STATS_CACHE_KEY,
			]);
			if (rows[0]) {
				try {
					const parsed = JSON.parse(String(rows[0].value));
					const at = Number(parsed?.at) || 0;
					if (parsed?.stats && ts >= at && ts - at < statsCacheTtlMs) {
						statsCache = { at, stats: parsed.stats };
						return parsed.stats;
					}
				} catch {
					// 缓存损坏时重新统计
				}
			}
		}
		const stats = await computeStats();
		if (statsCacheTtlMs > 0) {
			statsCache = { at: ts, stats };
			try {
				await driver.run(
					"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
					[STATS_CACHE_KEY, JSON.stringify({ at: ts, stats })],
				);
			} catch {
				// 缓存写失败不影响统计结果
			}
		}
		return stats;
	}

	async function ping() {
		return driver.ping();
	}

	return {
		driver,
		ensureSchema,
		fetchPrefixContext,
		getPrefixSnapshot,
		putPrefixSnapshot,
		touchPrefixSnapshot,
		getLocalSegmentsByVideo,
		getLocalSegmentsByUuids,
		insertLocalSegment,
		insertLocalSegmentsBatch,
		markLocalSegmentsSynced,
		recordLocalSegmentsSyncFailure,
		getPendingLocalSegments,
		getVoteDelta,
		applyLocalVote,
		getLocalVotesMap,
		getPendingLocalVotes,
		markLocalVoteSynced,
		recordLocalVoteSyncFailure,
		getKvCache,
		putKvCache,
		getMeta,
		setMeta,
		getStats,
		ping,
	};
}
