import { handleBsbRequest } from "../../functions/_proxy.js";
import { createLocalApiFromEnv } from "../lib/local-api.mjs";

let cachedLocalApi = null;
let cachedKey = null;

function resolveLocalApi(env) {
	const key = [
		env.TURSO_DATABASE_URL || env.BSB_TURSO_DATABASE_URL || "",
		env.BSB_DB_MODE || "fallback",
		env.BSB_DB_MAX_AGE_SEC || "",
		env.BSB_RELAY_PATHS || "",
		env.BSB_SURVIVAL_WRITES || "",
		env.BSB_DB_TIMEOUT_MS || "",
		env.BSB_UPSTREAM_MAX_WAIT_MS || "",
		env.BSB_WRITE_MODE || "",
		env.BSB_WRITE_RELAY_TIMEOUT_MS || "",
		env.BSB_WRITE_SYNC_INTERVAL_SEC || "",
		env.BSB_WRITE_SYNC_BATCH || "",
		env.BSB_WRITE_SYNC_MAX_ATTEMPTS || "",
	].join("|");
	if (cachedKey === key) return cachedLocalApi;
	cachedKey = key;
	try {
		cachedLocalApi = createLocalApiFromEnv(env);
	} catch {
		// 数据库配置错误时退化为纯代理，避免整站 500
		cachedLocalApi = null;
	}
	return cachedLocalApi;
}

export default {
	fetch: async (request, context) => {
		const env = process.env;
		const response = await handleBsbRequest({
			request,
			env,
			localApi: resolveLocalApi(env),
			requireLocalApi: true,
		});
		const headers = new Headers(response.headers);
		headers.set("X-BSB-Mirror", "bsb-vercel-mirror");
		headers.set(
			"Vercel-CDN-Cache-Control",
			response.headers.get("Cache-Control") || "no-store",
		);
		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	},
};
