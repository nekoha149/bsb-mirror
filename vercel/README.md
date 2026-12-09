# Vercel 代理 + Turso 持久层

复用 `../functions/_proxy.js` 的代理逻辑（上游切换、读写转发、CORS、ETag 与缓存策略），并可选地接入 **Turso（libSQL）** 作为持久层：缓存回源结果、上游全挂时接管读请求、写入与投票可直接落库。

不接数据库时行为与原版完全一致：纯代理，不内置默认 API 上游。

## 部署

1. 在 Vercel 导入本仓库，将 **Root Directory** 设为 `vercel`，**Framework Preset** 设为 `Other`。
2. 开启 **Include source files outside of the Root Directory in the Build Step**，让入口可以导入 `functions/_proxy.js`。
3. 使用 `vercel.json` 的配置，**不需要安装依赖或执行构建**（Turso 走 `fetch` 直连 SQL-over-HTTP，没有 npm 依赖）。
4. 在 **Settings → Environment Variables** 设置至少一个上游，例如 `BSB_PRIMARY_ORIGIN=https://your-upstream.example.com`，然后重新部署。
5. 需要持久化时，再加上 `TURSO_DATABASE_URL` 与 `TURSO_AUTH_TOKEN`，并选择 `BSB_DB_MODE`。

> Function 的 region 要和 Turso 数据库的 region 对齐，否则每次查询都要跨洋往返。

## 环境变量

上游相关（与 EdgeOne 相同）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `BSB_PRIMARY_ORIGIN` | `""` | 主要上游地址 |
| `BSB_VPS_ORIGIN` | `""` | 独立 VPS 的 HTTPS 地址 |
| `BSB_FALLBACK_ORIGIN` | `""` | 末位备用上游 |
| `BSB_UPSTREAMS` | `""` | 逗号分隔的 URL 列表；有值时直接当作完整上游链 |
| `BSB_MIRROR_MODE` | `primary-first` | `primary-first` 或 `vps-first` |
| `BSB_WRITE_PRIMARY_FIRST` | `true` | `vps-first` 下写请求是否仍先送 primary |
| `BSB_ROOT_REDIRECT` | `""` | `/` 跳转目标 |
| `BSB_UPSTREAM_TIMEOUT_MS` | `5000` / `3000` | 单次上游超时（毫秒） |

持久层相关（仅 Vercel 侧）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `TURSO_DATABASE_URL` | `""` | `libsql://xxx.turso.io`（也接受 `https://`）；留空即纯代理 |
| `TURSO_AUTH_TOKEN` | `""` | `turso db tokens create <db>` 生成的 DB token |

变量名是包容的：`TURSO_DB_URL` / `LIBSQL_URL` / `TURSO_DB_AUTH_TOKEN` 等别名同样可用，并且会退一步匹配任何以 `_TURSO_DATABASE_URL` / `_TURSO_AUTH_TOKEN` 结尾的键——这样 Vercel Marketplace 按连接名加前缀注入时（例如 `BSB_TURSO_DATABASE_URL`）无需改名。
| `BSB_DB_MODE` | `fallback` | `off` 关闭持久层 / `fallback` 上游优先、失败才用库 / `local-first` 有效快照优先 |
| `BSB_DB_MAX_AGE_SEC` | `300` | `local-first` 下快照可直接命中的有效期 |
| `BSB_DB_CACHE_UPSTREAM` | `true` | 回源成功后是否把 prefix 快照写入数据库 |
| `BSB_DB_TIMEOUT_MS` | `8000` | 数据库请求超时 |
| `BSB_SURVIVAL_WRITES` | `true` | 上游不可用时是否允许本地提交与投票 |

## 环境变量怎么进线上

`.env.local` **不会**随部署生效：Vercel 只注入 Project Environment Variables，而本项目是纯 Function（没有任何 dotenv 载入器，只读 `process.env`），且 `.env.local` 本就在 `.gitignore` 里。

本地开发（`vercel dev` 或本地跑脚本）用 `.env.local`：

```bash
cp vercel/.env.example vercel/.env.local   # 再填入真实值
```

推到线上用脚本（用 `printf` 写入，不会带上 `echo` 的尾随换行）：

```bash
vercel/scripts/env-push.sh production --dry-run   # 先看会写哪些键
vercel/scripts/env-push.sh production             # 真写入
vercel/scripts/env-push.sh preview                # 预览环境同理
vercel --prod                                     # 写入后必须重新部署
```

也可以单个手动加：

```bash
printf 'libsql://...' | vercel env add TURSO_DATABASE_URL production
printf 'eyJ...'       | vercel env add TURSO_AUTH_TOKEN production
```

一次性部署（不写入项目环境变量，只给这次部署）：`vercel -e BSB_PRIMARY_ORIGIN=https://x.example`。

## 行为

- **`fallback`（默认）**：先走上游；全部上游 5xx / 超时后，用数据库里的 prefix 快照回应。上游返回 5xx 时不再把错误透传给客户端。
- **`local-first`**：`BSB_DB_MAX_AGE_SEC` 内的快照直接回应，未命中再回源，并把结果写回数据库。
- **写入**：上游可用时写请求照常转发；全挂时 `POST /api/skipSegments`、`/api/voteOnSponsorTime` 落到 `local_segments` / `local_votes`，随后读请求会把本地分段与快照合并（票数实时叠加）。
- **ETag**：本地响应用 `"mirror-skipSegments;{prefix4};{updatedAt};{localRevision}"`，支持 `If-None-Match` → `304`；`X-SKIP-CACHE: 1` 时强制 `no-store`。
- **`/api/capabilities` 与 `/api/status` 由代理自己回应**，`role` 固定为 `mirror`。这两个端点不再透传给上游，否则上游会把自己的 `role: "primary"`、`postgresStats` 等身份信息冒充成你的节点。`/mirror` 也带 `role: "mirror"`。
- 响应仍带 `X-BSB-Mirror: bsb-vercel-mirror` 与 `X-BSB-Data-Source`（`upstream-*` 或 `local-db`），并把 `Cache-Control` 同步到 `Vercel-CDN-Cache-Control`。

路由只挂载 `/`、`/mirror`、`/mirror/` 与 `/api/*`，不拦截 `/.well-known/`。

## 数据模型

与 `vps/db.mjs` 同一套 schema，因此可以与 VPS 节点共用 dump / CSV 工具：

| 表 | 用途 |
| --- | --- |
| `prefix_snapshots` | 按 `(endpoint, prefix4)` 存的 gzip JSON 快照，回源结果缓存 |
| `local_segments` | 本地提交的分段（上游不可用时的兜底写） |
| `local_votes` | 本地票数增量，读取时叠加到分段上 |
| `kv_cache` | 预留（当前 Vercel 侧未使用，保持与 VPS 表结构一致） |
| `meta` | `local_revision` 等元信息，用于 ETag 失效 |

## 导入数据

全库导入**不要**在 Vercel Function 里跑（会超时），在本地 / CI / VPS 执行：

```bash
# 先用 dry-run 看会写入多少
node vercel/scripts/import.mjs --source ./database.zip --dry-run

# 真正写入 Turso
TURSO_DATABASE_URL="libsql://xxx.turso.io" TURSO_AUTH_TOKEN="..." \
  node vercel/scripts/import.mjs --source ./database.zip --batch 128
```

脚本只依赖 `fetch` 与系统 `unzip`，会过滤 `hidden` / `shadowHidden` / `votes <= -2` 的行，按 `prefix4` 聚合成 `skipSegments` 快照写入。

也可以不导入：让流量自然回源，命中过的 prefix 会被逐步缓存进数据库。

## 上线前冒烟

真实 Turso 上跑一遍（验证 schema 初始化、快照读写、`BEGIN`/`COMMIT` 事务投票），结束时会清掉自己写的行：

```bash
TURSO_DATABASE_URL="libsql://xxx.turso.io" TURSO_AUTH_TOKEN="..." \
  node vercel/scripts/smoke.mjs
```

输出 `ok: true` 与各阶段 `checks` 才算就绪。

## 限制

- 无持久磁盘：`node:sqlite`、embedded replica 都不可用，只能走 Turso 远程 HTTP。
- 每实例独立冷启动，`serverListCache`（5 分钟内存缓存）命中率低于常驻边缘节点。
- Vercel 的 CDN 是否缓存仍由平台决定，`X-SKIP-CACHE: 1` 不保证绕过平台已缓存的内容。
- 当前只实现 `skipSegments` 的本地读写；`lockCategories` 等仍为纯转发。
- 本地响应的快照过期判定用 `BSB_DB_MAX_AGE_SEC`，不做后台 SWR（Function 没有常驻进程）。

## 测试

在仓库根目录执行（不需要安装依赖，测试不连接外网）：

```bash
node --test vercel/test.mjs
```

测试用 `node:sqlite` 内存库模拟 Turso 驱动（`vercel/test/sqlite-driver.mjs`），覆盖驱动协议、本地读、写入兜底、投票与回源缓存。
