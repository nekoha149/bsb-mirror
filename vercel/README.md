# Vercel 代理

复用 `../functions/_proxy.js` 的 EdgeOne 代理逻辑，支持相同的上游切换、读写转发、CORS、ETag 与缓存策略，不提供本地持久层，也不内置默认 API 上游。

## 部署

1. 在 Vercel 导入本仓库，将 **Root Directory** 设为 `vercel`，**Framework Preset** 设为 `Other`。
2. 开启 **Include source files outside of the Root Directory in the Build Step**，让入口可以导入 `functions/_proxy.js`。
3. 使用 `vercel.json` 的配置，不需要安装依赖或执行构建。Node.js 选用与现有项目一致的 22.x。
4. 在 **Settings → Environment Variables** 设置至少一个上游，例如 `BSB_PRIMARY_ORIGIN=https://your-upstream.example.com`，然后重新部署。

环境变量与 [EdgeOne](../README.md#部署-edgeone-邊緣代理) 相同，包含 `BSB_UPSTREAMS`、`BSB_VPS_ORIGIN`、`BSB_FALLBACK_ORIGIN`、`BSB_MIRROR_MODE`、`BSB_WRITE_PRIMARY_FIRST`、`BSB_ROOT_REDIRECT` 与 `BSB_UPSTREAM_TIMEOUT_MS`。未设置上游时，一般 API 返回 `503 upstream_not_configured`；`/api/servers` 则沿用共享代理的公开 server_list 查询。

仅将 `/`、`/mirror`、`/mirror/` 与 `/api/*` 交给函数，不拦截 `/.well-known/`。重写保留原始路径与查询参数。

响应使用 `X-BSB-Mirror: bsb-vercel-mirror`，并将共享代理的缓存策略同步至 `Vercel-CDN-Cache-Control`。实际 CDN 缓存资格与过期内容处理仍受 Vercel 平台限制，并不保证与 EdgeOne 完全相同。写入、`/api/update` 与带有 `X-SKIP-CACHE: 1` 的回源响应均为 `no-store`；该请求头不保证绕过平台已有的 CDN 缓存。

## 测试

在仓库根目录执行（不需要安装依赖，测试不连接外网）：

```bash
node --test vercel/test.mjs
```
