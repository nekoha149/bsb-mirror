// Turso / libSQL SQL-over-HTTP 驱动（零依赖，仅用 fetch）
// 只覆盖本专案需要的 execute + close，Hrana v2 pipeline 规格：
// https://github.com/tursodatabase/libsql/blob/main/docs/HTTP_V2_SPEC.md
// 与 `@libsql/client/web` 的差别：不保留 baton（每次请求自带 BEGIN/COMMIT），
// 因为 Vercel Function 是无状态的，连接复用没有意义。

const DEFAULT_TIMEOUT_MS = 8000;

export function normalizeTursoUrl(raw) {
	const trimmed = String(raw ?? "").trim().replace(/\/+$/, "");
	if (!trimmed) return "";
	if (trimmed.startsWith("libsql://")) {
		return `https://${trimmed.slice("libsql://".length)}`;
	}
	if (trimmed.startsWith("turso://")) {
		return `https://${trimmed.slice("turso://".length)}`;
	}
	return trimmed;
}

function toBase64(bytes) {
	if (typeof Buffer !== "undefined") {
		return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
			"base64",
		);
	}
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

function fromBase64(value) {
	if (typeof Buffer !== "undefined") {
		return new Uint8Array(Buffer.from(String(value), "base64"));
	}
	const binary = atob(String(value));
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

export function encodeArg(value) {
	if (value === null || value === undefined) return { type: "null" };
	if (typeof value === "boolean") {
		return { type: "integer", value: value ? "1" : "0" };
	}
	if (typeof value === "bigint") {
		return { type: "integer", value: value.toString() };
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) return { type: "null" };
		if (Number.isInteger(value)) {
			return { type: "integer", value: String(value) };
		}
		return { type: "float", value };
	}
	if (value instanceof Uint8Array) {
		return { type: "blob", base64: toBase64(value) };
	}
	if (value instanceof ArrayBuffer) {
		return { type: "blob", base64: toBase64(new Uint8Array(value)) };
	}
	return { type: "text", value: String(value) };
}

export function decodeValue(cell) {
	if (!cell || typeof cell !== "object") return null;
	switch (cell.type) {
		case "null":
			return null;
		case "integer":
		case "float":
			return Number(cell.value);
		case "text":
			return cell.value;
		case "blob":
			return fromBase64(cell.base64 ?? cell.value ?? "");
		default:
			return cell.value ?? null;
	}
}

export function decodeResult(result) {
	const names = (result?.cols || []).map((col) => col.name);
	const rows = result?.rows || [];
	return rows.map((row) => {
		const out = {};
		for (let i = 0; i < names.length; i++) out[names[i]] = decodeValue(row[i]);
		return out;
	});
}

export function createTursoDriver({
	url,
	authToken,
	fetchImpl = globalThis.fetch,
	timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
	const base = normalizeTursoUrl(url);
	if (!base) throw new Error("turso_database_url_missing");
	if (typeof fetchImpl !== "function") throw new Error("turso_fetch_missing");
	const endpoint = `${base}/v2/pipeline`;

	async function send(requests) {
		const controller =
			typeof AbortController === "function" ? new AbortController() : null;
		const timer = controller
			? setTimeout(() => controller.abort(), timeoutMs)
			: null;
		try {
			const res = await fetchImpl(endpoint, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
				},
				body: JSON.stringify({ requests }),
				...(controller ? { signal: controller.signal } : {}),
			});
			if (!res.ok) {
				throw new Error(`turso_http_${res.status}`);
			}
			const payload = await res.json();
			const results = Array.isArray(payload?.results) ? payload.results : [];
			const out = [];
			for (const item of results) {
				if (item?.type === "error") {
					const message = item.error?.message || item.error?.code || "unknown";
					throw new Error(`turso_sql_error: ${message}`);
				}
				if (item?.response?.type === "execute") out.push(item.response.result);
			}
			return out;
		} finally {
			if (timer !== null) clearTimeout(timer);
		}
	}

	function statement({ sql, args = [], wantRows = true }) {
		return {
			type: "execute",
			stmt: { sql, args: args.map(encodeArg), want_rows: wantRows },
		};
	}

	async function one(method, sql, args) {
		const [result] = await send([
			statement({ sql, args, wantRows: method === "all" }),
			{ type: "close" },
		]);
		if (method === "all") return decodeResult(result);
		return { affectedRows: Number(result?.affected_row_count || 0) };
	}

	async function all(sql, args = []) {
		return one("all", sql, args);
	}

	async function run(sql, args = []) {
		return one("run", sql, args);
	}

	async function batchAll(statements) {
		if (statements.length === 0) return [];
		const results = await send([
			...statements.map((item) => statement({ ...item, wantRows: true })),
			{ type: "close" },
		]);
		return results.map((result) => decodeResult(result));
	}

	async function batchRun(statements) {
		if (statements.length === 0) return;
		await send([
			...statements.map((item) => statement({ ...item, wantRows: false })),
			{ type: "close" },
		]);
	}

	async function transactionRun(statements) {
		if (statements.length === 0) return;
		await send([
			{ type: "execute", stmt: { sql: "BEGIN" } },
			...statements.map((item) => statement({ ...item, wantRows: false })),
			{ type: "execute", stmt: { sql: "COMMIT" } },
			{ type: "close" },
		]);
	}

	async function ping() {
		const rows = await all("SELECT 1 AS ok");
		return rows[0]?.ok === 1;
	}

	return { endpoint, all, run, batchAll, batchRun, transactionRun, ping };
}
