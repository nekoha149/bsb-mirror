import { handleBsbRequest } from "../../functions/_proxy.js";

export default {
	fetch: async (request) => {
		const response = await handleBsbRequest({ request, env: process.env });
		response.headers.set("X-BSB-Mirror", "bsb-vercel-mirror");
		response.headers.set(
			"Vercel-CDN-Cache-Control",
			response.headers.get("Cache-Control") || "no-store",
		);
		return response;
	},
};
