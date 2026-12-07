import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { normalizeStrongEtag, openMirrorDb } from "./db.mjs";
import { importFromPath } from "./import-csv.mjs";

const TOTAL_PREFIXES = 0x10000;
const KV_SYNC_PATHS = [
	"/api/overview",
	"/api/communityStats",
	"/api/leaderboard",
	"/api/contentLabels/categories",
];
const VALID_MODES = new Set(["on-demand", "off", "dump", "once"]);

function formatPrefix(index) {
	return index.toString(16).padStart(4, "0");
}

function parseHexPrefix(hex, fallback) {
	if (!hex) return fallback;
	const parsed = Number.parseInt(String(hex), 16);
	if (!Number.isFinite(parsed) || parsed < 0 || parsed >= TOTAL_PREFIXES) {
		return fallback;
	}
	return parsed;
}

function getAvailableDiskMb(dirPath) {
	try {
		if (typeof fs.statfsSync === "function") {
			const stats = fs.statfsSync(dirPath);
			const bytes = Number(stats.bavail) * Number(stats.bsize);
			if (Number.isFinite(bytes)) {
				return bytes / (1024 * 1024);
			}
		}
	} catch {
		// ignore statfs error on unsupported platforms
	}
	return Infinity;
}

export function createSyncer({
	db,
	upstreamOrigin = "",
	mode = "",
	dumpUrl = "",
	ratePerSec = 2,
	concurrency = 1,
	intervalHours = 24,
	syncSupplementary = false,
	minFreeDiskMb = 512,
	requestTimeoutMs = 8000,
	dumpTimeoutMs = 120_000,
	fetchImpl = globalThis.fetch,
	isUpstreamBlocked = () => false,
	onUpstreamSuccess = () => {},
	onUpstreamFailure = () => {},
	logger = console,
}) {
	const origin = String(upstreamOrigin).trim().replace(/\/+$/, "");
	const normalizedDumpUrl = String(dumpUrl || "").trim();
	const rawMode = String(mode || "").trim().toLowerCase();
	const effectiveMode = VALID_MODES.has(rawMode)
		? rawMode
		: normalizedDumpUrl
			? "dump"
			: "on-demand";
	const safeRate = Math.max(0.5, Number(ratePerSec) || 2);
	const safeConcurrency = Math.max(1, Math.min(8, Number(concurrency) || 1));
	const safeIntervalMs = Math.max(1, Number(intervalHours) || 24) * 3600 * 1000;
	const safeMinDiskMb = Math.max(0, Number(minFreeDiskMb) || 0);
	const safeDumpTimeoutMs = Math.max(1000, Number(dumpTimeoutMs) || 120_000);

	let stopped = false;
	let loopPromise = null;
	let activeController = null;
	let sleepTimer = null;
	let sleepResolve = null;

	const state = {
		running: false,
		mode: effectiveMode,
		currentEndpoint: null,
		currentIndex: 0,
		passesCompleted: 0,
		pausedReason: null,
		consecutiveErrors: 0,
	};

	function sleep(ms) {
		if (stopped) return Promise.resolve();
		return new Promise((resolve) => {
			sleepResolve = resolve;
			sleepTimer = setTimeout(() => {
				sleepTimer = null;
				sleepResolve = null;
				resolve();
			}, ms);
			if (typeof sleepTimer.unref === "function") {
				sleepTimer.unref();
			}
		});
	}

	function wakeSleep() {
		if (sleepTimer !== null) {
			clearTimeout(sleepTimer);
			sleepTimer = null;
		}
		if (sleepResolve) {
			const r = sleepResolve;
			sleepResolve = null;
			r();
		}
	}

	async function fetchWithTimeout(url, headers = {}) {
		const controller = new AbortController();
		activeController = controller;
		const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
		if (typeof timer.unref === "function") timer.unref();
		try {
			return await fetchImpl(url, {
				method: "GET",
				headers,
				signal: controller.signal,
			});
		} finally {
			clearTimeout(timer);
			if (activeController === controller) activeController = null;
		}
	}

	async function syncPrefix(endpoint, prefix4) {
		if (!origin) {
			throw new Error("UPSTREAM_PRIMARY is not configured");
		}
		const normalizedPrefix = prefix4.toLowerCase();
		const existing = db.getPrefixSnapshot(endpoint, normalizedPrefix);
		const headers = {
			Accept: "application/json",
			"User-Agent": "bsb-mirror-vps-syncer/1.0",
		};
		const strongEtag = normalizeStrongEtag(existing?.etag);
		if (strongEtag) {
			headers["If-None-Match"] = strongEtag;
		}

		const targetUrl = `${origin}/api/${endpoint}/${normalizedPrefix}`;
		const res = await fetchWithTimeout(targetUrl, headers);
		const now = Date.now();
		const respEtag = normalizeStrongEtag(res.headers.get("etag"));

		if (res.status === 304) {
			db.touchPrefixSnapshot(endpoint, normalizedPrefix, respEtag, now);
			db.incrementMeta("sync_304_count", 1);
			onUpstreamSuccess();
			return { status: 304, notModified: true, itemCount: existing?.itemCount ?? 0 };
		}

		if (res.status === 404) {
			db.putPrefixSnapshot(endpoint, normalizedPrefix, [], respEtag, now);
			db.incrementMeta("sync_200_count", 1);
			onUpstreamSuccess();
			return { status: 404, notModified: false, itemCount: 0 };
		}

		if (!res.ok) {
			const err = new Error(`Sync HTTP ${res.status} for ${targetUrl}`);
			err.status = res.status;
			throw err;
		}

		const text = await res.text();
		const result = db.putPrefixSnapshot(
			endpoint,
			normalizedPrefix,
			text,
			respEtag,
			now,
		);
		db.incrementMeta("sync_200_count", 1);
		onUpstreamSuccess();
		return { status: 200, notModified: false, itemCount: result.itemCount };
	}

	async function syncKvEndpoints() {
		if (!origin) return;
		for (const kvPath of KV_SYNC_PATHS) {
			if (stopped) return;
			try {
				const existing = db.getKvCache(kvPath);
				const headers = { Accept: "application/json" };
				const strongEtag = normalizeStrongEtag(existing?.etag);
				if (strongEtag) headers["If-None-Match"] = strongEtag;

				const res = await fetchWithTimeout(`${origin}${kvPath}`, headers);
				if (res.status === 304 && existing) {
					db.putKvCache(
						kvPath,
						existing.status,
						existing.contentType,
						existing.body,
						normalizeStrongEtag(res.headers.get("etag")) || existing.etag,
						Date.now(),
					);
					onUpstreamSuccess();
					continue;
				}
				if (res.ok) {
					const buf = Buffer.from(await res.arrayBuffer());
					const contentType =
						res.headers.get("content-type") || "application/json; charset=utf-8";
					db.putKvCache(
						kvPath,
						res.status,
						contentType,
						buf,
						res.headers.get("etag"),
						Date.now(),
					);
					onUpstreamSuccess();
				}
			} catch (err) {
				onUpstreamFailure(err);
			}
		}
	}

	async function syncDump() {
		if (!/^https?:\/\//i.test(normalizedDumpUrl)) {
			throw new Error("SYNC_DUMP_URL must start with http:// or https://");
		}
		const freeMb = getAvailableDiskMb(db.dbDir);
		if (freeMb < safeMinDiskMb) {
			state.pausedReason = `low_disk_${Math.round(freeMb)}MB`;
			logger.warn?.(
				`[sync] Low free disk space (${Math.round(freeMb)} MiB < ${safeMinDiskMb} MiB), skipping dump sync`,
			);
			return { status: 0, skipped: "low_disk" };
		}

		state.running = true;
		state.currentEndpoint = "dump";
		state.pausedReason = null;
		let tmpDir = null;

		const controller = new AbortController();
		activeController = controller;
		const timer = setTimeout(() => controller.abort(), safeDumpTimeoutMs);
		if (typeof timer.unref === "function") timer.unref();
		const sameUpstreamOrigin = Boolean(origin && normalizedDumpUrl.startsWith(origin));

		try {
			const headers = {
				"User-Agent": "bsb-mirror-vps-syncer/1.0",
			};
			const prevEtag = normalizeStrongEtag(db.getMeta("dump_etag"));
			const prevLastModified = db.getMeta("dump_last_modified");
			if (prevEtag) headers["If-None-Match"] = prevEtag;
			if (prevLastModified) headers["If-Modified-Since"] = prevLastModified;

			const res = await fetchImpl(normalizedDumpUrl, {
				method: "GET",
				headers,
				signal: controller.signal,
			});
			const now = Date.now();
			const respEtag = normalizeStrongEtag(res.headers.get("etag"));
			const respLastModified = res.headers.get("last-modified");

			if (res.status === 304) {
				db.setMeta("last_dump_check_at", String(now));
				if (respEtag) db.setMeta("dump_etag", respEtag);
				if (respLastModified) db.setMeta("dump_last_modified", respLastModified);
				db.incrementMeta("sync_304_count", 1);
				if (sameUpstreamOrigin) onUpstreamSuccess();
				return { status: 304, notModified: true };
			}

			if (!res.ok) {
				const err = new Error(`Dump sync HTTP ${res.status} for ${normalizedDumpUrl}`);
				err.status = res.status;
				throw err;
			}

			tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bsb-dump-"));
			const zipPath = path.join(tmpDir, "database.zip");
			if (res.body && typeof Readable.fromWeb === "function") {
				await pipeline(
					Readable.fromWeb(res.body),
					fs.createWriteStream(zipPath),
				);
			} else {
				const buf = Buffer.from(await res.arrayBuffer());
				fs.writeFileSync(zipPath, buf);
			}
			clearTimeout(timer);

			const summary = await importFromPath(zipPath, db);
			db.setMeta("last_dump_check_at", String(now));
			db.setMeta("last_dump_sync_at", String(now));
			if (respEtag) db.setMeta("dump_etag", respEtag);
			if (respLastModified) db.setMeta("dump_last_modified", respLastModified);
			db.incrementMeta("sync_200_count", 1);
			state.passesCompleted += 1;
			if (sameUpstreamOrigin) onUpstreamSuccess();
			return { status: 200, notModified: false, summary };
		} catch (err) {
			if (sameUpstreamOrigin) onUpstreamFailure(err);
			throw err;
		} finally {
			clearTimeout(timer);
			if (activeController === controller) activeController = null;
			if (tmpDir) {
				try {
					fs.rmSync(tmpDir, { recursive: true, force: true });
				} catch {
					// ignore cleanup failure
				}
			}
			state.running = false;
			state.currentEndpoint = null;
		}
	}

	async function waitIfPaused() {
		while (!stopped) {
			if (isUpstreamBlocked()) {
				state.pausedReason = "upstream_circuit_open";
				await sleep(15000);
				continue;
			}
			const freeMb = getAvailableDiskMb(db.dbDir);
			if (freeMb < safeMinDiskMb) {
				state.pausedReason = `low_disk_${Math.round(freeMb)}MB`;
				logger.warn?.(
					`[sync] Low free disk space (${Math.round(freeMb)} MiB < ${safeMinDiskMb} MiB), pausing sync`,
				);
				await sleep(60000);
				continue;
			}
			state.pausedReason = null;
			return;
		}
	}

	async function syncEndpointRange(endpoint, startIdx, endIdx, resumeFromMeta) {
		const cursorKey = `sync_cursor_${endpoint}`;
		let start = startIdx;
		if (resumeFromMeta) {
			const saved = Number.parseInt(db.getMeta(cursorKey, "0"), 10);
			if (Number.isFinite(saved) && saved >= startIdx && saved <= endIdx) {
				start = saved;
			}
		}

		state.currentEndpoint = endpoint;
		state.currentIndex = start;

		const intervalMs = 1000 / safeRate;
		let nextDispatchAt = Date.now();
		let cursor = start;
		let completedCount = 0;

		async function worker() {
			while (!stopped) {
				await waitIfPaused();
				if (stopped) return;

				const idx = cursor;
				if (idx > endIdx) return;
				cursor += 1;

				const now = Date.now();
				if (now < nextDispatchAt) {
					const waitMs = nextDispatchAt - now;
					nextDispatchAt += intervalMs;
					await sleep(waitMs);
				} else {
					nextDispatchAt = now + intervalMs;
				}
				if (stopped) return;

				const prefix4 = formatPrefix(idx);
				let attempt = 0;
				while (!stopped) {
					try {
						await syncPrefix(endpoint, prefix4);
						state.consecutiveErrors = 0;
						break;
					} catch (err) {
						attempt += 1;
						state.consecutiveErrors += 1;
						onUpstreamFailure(err);

						if (isUpstreamBlocked() || attempt >= 5) {
							if (attempt >= 5) {
								logger.warn?.(
									`[sync] Giving up prefix ${endpoint}/${prefix4} after ${attempt} attempts: ${err?.message || err}`,
								);
							}
							break;
						}
						const backoffMs = Math.min(60000, 2000 * 2 ** (attempt - 1));
						await sleep(backoffMs);
					}
				}

				completedCount += 1;
				state.currentIndex = idx;

				if (completedCount % 64 === 0) {
					db.setMeta(cursorKey, String(Math.min(endIdx + 1, idx + 1)));
				}
				if (completedCount % 256 === 0) {
					const freeMb = getAvailableDiskMb(db.dbDir);
					if (freeMb < safeMinDiskMb) {
						await waitIfPaused();
					}
				}
				if (completedCount % 2048 === 0) {
					db.checkpoint();
				}
			}
		}

		const workers = Array.from({ length: safeConcurrency }, () => worker());
		await Promise.all(workers);

		if (!stopped && cursor > endIdx) {
			db.setMeta(cursorKey, "0");
			db.setMeta(`last_sync_${endpoint}`, String(Date.now()));
			db.checkpoint();
		} else {
			db.setMeta(cursorKey, String(Math.min(endIdx + 1, cursor)));
		}
	}

	async function runPass({
		endpoints = null,
		startIndex = 0,
		endIndex = TOTAL_PREFIXES - 1,
		resumeFromMeta = false,
	} = {}) {
		if (!origin) {
			throw new Error("UPSTREAM_PRIMARY is not configured");
		}
		const targetEndpoints =
			endpoints ||
			(syncSupplementary
				? ["skipSegments", "videoLabels", "lockCategories", "portVideo"]
				: ["skipSegments"]);

		state.running = true;
		try {
			await syncKvEndpoints();
			for (const endpoint of targetEndpoints) {
				if (stopped) break;
				await syncEndpointRange(endpoint, startIndex, endIndex, resumeFromMeta);
			}
			if (!stopped) {
				state.passesCompleted += 1;
				db.setMeta("last_full_sync_at", String(Date.now()));
			}
		} finally {
			state.running = false;
			state.currentEndpoint = null;
		}
	}

	function start() {
		if (effectiveMode === "off" || effectiveMode === "on-demand") {
			logger.info?.(
				`[sync] Sync mode is '${effectiveMode}'; periodic 65,536-prefix crawl disabled (using on-demand read-through + SWR caching).`,
			);
			return Promise.resolve();
		}

		if (effectiveMode === "dump") {
			if (!/^https?:\/\//i.test(normalizedDumpUrl)) {
				logger.warn?.(
					"[sync] SYNC_MODE=dump requested without a valid SYNC_DUMP_URL; dump sync disabled.",
				);
				return Promise.resolve();
			}
			if (loopPromise) return loopPromise;
			stopped = false;
			loopPromise = (async () => {
				while (!stopped) {
					try {
						const res = await syncDump();
						logger.info?.(
							`[sync] Dump check finished (status=${res.status}, notModified=${Boolean(res.notModified)})`,
						);
					} catch (err) {
						logger.error?.(`[sync] Dump sync error: ${err?.message || err}`);
					}
					if (stopped) break;
					await sleep(safeIntervalMs);
				}
			})();
			return loopPromise;
		}

		// effectiveMode === "once": at most one initial prefix seed, never repeats periodically
		if (!origin) {
			logger.info?.(
				"[sync] UPSTREAM_PRIMARY is empty; one-time prefix seed skipped (standalone local mode).",
			);
			return Promise.resolve();
		}
		if (db.getMeta("last_full_sync_at")) {
			logger.info?.(
				"[sync] Initial prefix seed already completed; skipping (periodic full crawl disabled).",
			);
			return Promise.resolve();
		}
		if (loopPromise) return loopPromise;
		stopped = false;
		loopPromise = (async () => {
			try {
				await runPass({ resumeFromMeta: true });
			} catch (err) {
				logger.error?.(`[sync] One-time sync error: ${err?.message || err}`);
			}
		})();
		return loopPromise;
	}

	async function stop() {
		stopped = true;
		wakeSleep();
		if (activeController) {
			try {
				activeController.abort();
			} catch {
				// ignore
			}
		}
		if (loopPromise) {
			await loopPromise.catch(() => {});
			loopPromise = null;
		}
	}

	function getStatus() {
		return {
			...state,
			dumpUrlConfigured: Boolean(normalizedDumpUrl),
			ratePerSec: safeRate,
			concurrency: safeConcurrency,
			intervalHours: Number(intervalHours) || 24,
			syncSupplementary: Boolean(syncSupplementary),
		};
	}

	return {
		start,
		stop,
		runPass,
		syncPrefix,
		syncKvEndpoints,
		syncDump,
		getStatus,
	};
}

function parseCliArgs(argv) {
	const args = {
		once: false,
		fullCrawl: false,
		hasExplicitRange: false,
		dbPath: process.env.DB_PATH || path.join(process.env.DATA_DIR || "./data", "bsb-mirror.sqlite"),
		upstream: process.env.UPSTREAM_PRIMARY || "",
		dumpUrl: process.env.SYNC_DUMP_URL || "",
		endpoint: null,
		start: "0000",
		end: "ffff",
		rate: Number(process.env.SYNC_RATE_PER_SEC || 2),
		concurrency: Number(process.env.SYNC_CONCURRENCY || 1),
		supplementary: process.env.SYNC_SUPPLEMENTARY === "true",
	};

	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		if (flag === "--once") args.once = true;
		else if (flag === "--full-crawl") args.fullCrawl = true;
		else if (flag === "--db") args.dbPath = argv[++i];
		else if (flag === "--upstream") args.upstream = argv[++i];
		else if (flag === "--dump-url") args.dumpUrl = argv[++i];
		else if (flag === "--endpoint") args.endpoint = argv[++i];
		else if (flag === "--start") {
			args.start = argv[++i];
			args.hasExplicitRange = true;
		} else if (flag === "--end") {
			args.end = argv[++i];
			args.hasExplicitRange = true;
		} else if (flag === "--rate") args.rate = Number(argv[++i]);
		else if (flag === "--concurrency") args.concurrency = Number(argv[++i]);
		else if (flag === "--supplementary") args.supplementary = true;
		else if (flag === "--no-supplementary") args.supplementary = false;
	}
	return args;
}

const isCliEntry =
	process.argv[1] &&
	import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isCliEntry) {
	const args = parseCliArgs(process.argv.slice(2));
	const hasDumpUrl = Boolean(args.dumpUrl && String(args.dumpUrl).trim());
	const hasUpstream = Boolean(args.upstream && String(args.upstream).trim());

	if (hasDumpUrl && !args.fullCrawl && !args.hasExplicitRange) {
		const db = openMirrorDb(args.dbPath);
		const syncer = createSyncer({
			db,
			upstreamOrigin: args.upstream,
			mode: "dump",
			dumpUrl: args.dumpUrl,
		});
		const shutdown = async () => {
			await syncer.stop();
			db.close();
			process.exit(0);
		};
		process.on("SIGINT", shutdown);
		process.on("SIGTERM", shutdown);

		console.log(`[sync] Starting dump sync (${args.once ? "once" : "periodic"}) dumpUrl=${args.dumpUrl} db=${db.dbPath}`);
		if (args.once) {
			const res = await syncer.syncDump();
			console.log("[sync] Dump sync complete:", JSON.stringify(res));
			db.close();
		} else {
			await syncer.start();
		}
	} else if (!hasUpstream) {
		console.error(
			"Error: UPSTREAM_PRIMARY or SYNC_DUMP_URL (--dump-url) is required. Configure it in config.env or pass --dump-url <url> / --upstream <url>.",
		);
		process.exit(1);
	} else if (!args.hasExplicitRange && !args.fullCrawl) {
		console.error(
			"Error: Refusing to scan all 65,536 prefixes automatically (heavy upstream load).\n" +
				"Recommended alternatives:\n" +
				"  - Offline seed from archive: bsb-mirrorctl import /path/to/database.zip\n" +
				"  - Single-file dump sync:     bsb-mirrorctl sync --dump-url https://example.com/database.zip\n" +
				"  - Targeted prefix range:     bsb-mirrorctl sync --start 0000 --end 00ff\n" +
				"  - Explicit one-time crawl:   bsb-mirrorctl sync --full-crawl",
		);
		process.exit(1);
	} else {
		const db = openMirrorDb(args.dbPath);
		const syncer = createSyncer({
			db,
			upstreamOrigin: args.upstream,
			mode: "once",
			ratePerSec: args.rate,
			concurrency: args.concurrency,
			syncSupplementary: args.supplementary,
		});

		const shutdown = async () => {
			await syncer.stop();
			db.close();
			process.exit(0);
		};
		process.on("SIGINT", shutdown);
		process.on("SIGTERM", shutdown);

		const startIndex = parseHexPrefix(args.start, 0);
		const endIndex = parseHexPrefix(args.end, TOTAL_PREFIXES - 1);
		const endpoints = args.endpoint ? [args.endpoint] : null;

		console.log(
			`[sync] Starting one-time prefix pass upstream=${args.upstream} db=${db.dbPath} range=${formatPrefix(startIndex)}-${formatPrefix(endIndex)} rate=${args.rate}/s`,
		);

		await syncer.runPass({
			endpoints,
			startIndex,
			endIndex,
			resumeFromMeta: false,
		});
		const stats = db.getStats();
		console.log("[sync] Complete:", JSON.stringify(stats.endpoints));
		db.close();
	}
}
