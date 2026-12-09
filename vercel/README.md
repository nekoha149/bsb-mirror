# Vercel 镜像节点（Turso 持久层）

这不是代理。`/api/*` 的每一个响应都由本节点自己产生，数据来自 **Turso（libSQL）**；上游只作为**数据来源**（按需回一个 prefix 写进库），不会把上游响应原样回给客户端。未实现的端点直接 `501 endpoint_not_implemented`，绝不透传。

不配置 `TURSO_DATABASE_URL` 时，数据端点返回 `503 storage_not_configured`——宁可明确报错，也不悄悄退化成透传代理。

## 部署

1. 在 Vercel 导入本仓库，将 **Root Directory** 设为 `vercel`，**Framework Preset** 设为 `Other`（没有静态产物，全部请求都进函数）。
2. 开启 **Include source files outside of the Root Directory in the Build Step**，让入口可以导入 `functions/_proxy.js`。
3. 使用 `vercel.json` 的配置，**不需要安装依赖或执行构建**（Turso 走 `fetch` 直连 SQL-over-HTTP，没有 npm 依赖）。
4. 在 **Settings → Environment Variables** 设置 `TURSO_DATABASE_URL`、`TURSO_AUTH_TOKEN`（必需），以及至少一个上游作为数据来源（`BSB_PRIMARY_ORIGIN` 或 `BSB_UPSTREAMS`）。
5. `vercel.json` 已把 region 固定为 `hnd1`；如果库不在东京，两边都要改。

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
| `TURSO_DATABASE_URL` | `""` | `libsql://xxx.turso.io`（也接受 `https://`）；留空则拒绝数据端点 |
| `TURSO_AUTH_TOKEN` | `""` | `turso db tokens create <db>` 生成的 DB token |
| `BSB_DB_MODE` | `fallback` | `off` 关闭持久层（数据端点将返回 503）；其余取值行为一致 |
| `BSB_DB_MAX_AGE_SEC` | `300` | 快照超过这个时间才回源刷新 |
| `BSB_DB_TIMEOUT_MS` | `8000` | 数据库请求超时 |
| `BSB_SURVIVAL_WRITES` | `true` | 上游不可用时是否允许本地提交与投票落库 |
| `BSB_RELAY_PATHS` | `""` | 逗号分隔的端点前缀；只有列在这里的端点才允许中继上游（默认全部拒绝） |

变量名是包容的：`TURSO_DB_URL` / `LIBSQL_URL` / `TURSO_DB_AUTH_TOKEN` 等别名同样可用，并且会退一步匹配任何以 `_TURSO_DATABASE_URL` / `_TURSO_AUTH_TOKEN` 结尾的键——这样 Vercel Marketplace 按连接名加前缀注入时（例如 `BSB_TURSO_DATABASE_URL`）无需改名。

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

## 端点

| 端点 | 行为 |
| --- | --- |
| `/`、`/mirror` | 节点自述，`role: "mirror"`，含上游链与存储摘要 |
| `/api/capabilities`、`/api/status`、`/api/ready` | 自己产生，不透露上游身份 |
| `/api/servers`、`/api/servers.json` | 从公开 server_list 聚合，不碰上游 |
| `/api/skipSegments`、`/api/skipSegments/:hashPrefix` | 读本地库；快照过期才回源一个 prefix 写库 |
| `/api/segmentInfo` | 读本地 `local_segments` |
| `/api/update` | 回源一次版本信息存进 `kv_cache`（TTL 6h），之后由本地回应；`X-SKIP-CACHE: 1` 强制刷新 |
| `POST /api/skipSegments` | 先中继给权威上游；上游挂了才落本地库（`BSB_SURVIVAL_WRITES`） |
| `/api/voteOnSponsorTime`、`/api/viewedVideoSponsorTime` | 同上，中继优先、本地兜底 |
| 其他 `/api/*` | `501 endpoint_not_implemented`，除非在 `BSB_RELAY_PATHS` 里显式声明 |

## 行为

- **读**：只从 Turso 出数据，`ETag` 为 `"mirror-skipSegments;{prefix4};{updatedAt};{localRevision}"`，支持 `If-None-Match` → `304`；`X-SKIP-CACHE: 1` 强制回源刷新并 `no-store`。
- **回源**：仅在快照缺失或超过 `BSB_DB_MAX_AGE_SEC` 时，向 `BSB_UPSTREAMS` 请求 `/api/skipSegments/<prefix4>`，把结果写进 `prefix_snapshots` 后**由本地重新组装响应**。上游的 body、状态码、`Content-Type` 都不会被原样转发。
- **写**：提交与投票必须到达权威服务器，所以先中继（保留 `Authorization`）；上游不可用且允许 `BSB_SURVIVAL_WRITES` 时落 `local_segments` / `local_votes`，读请求会把票数增量叠加、过滤 `votes <= -2`。
- **中继白名单**：`BSB_RELAY_PATHS=/api/update,/api/overview` 这类显式声明才会中继，响应仍由本节点重新包装（`Cache-Control: no-store`、`X-BSB-Data-Source: upstream-relay`）。
- **`/api/status` 字段与 bsb-server 完全一致**（`uptime`、`commit`、`db`、`startTime`、`processTime`、`redisProcessTime`、`loadavg`、`connections`、`statusRequests`、`hostname`、`postgresStats`、`postgresPrivateStats`、`redisStats`、`role`），镜像没有 Postgres/Redis 时这些子对象保留但全为 0；另加 `upstreamConfigured`、`upstreamHealthy`、`sync` 等 vps 侧同名字段。支持 `/api/status/:field`。`/api/ready` 与上游一样返回纯文本 `OK`。
- 上游的 `role: "primary"`、`postgresStats`、`commit` 等身份信息一律不外露。
- 响应仍带 `X-BSB-Mirror: bsb-vercel-mirror` 与 `X-BSB-Data-Source`（`upstream-*` 或 `local-db`），并把 `Cache-Control` 同步到 `Vercel-CDN-Cache-Control`。

路由用一条兜底规则 `/((?!api/|\.well-known/).*)` 加一条 `/api/:path*`，都指向 `api/index`；`/.well-known/` 不拦截。`/` 在节点模式下直接返回状态对象，不会把首页 302 甩给上游（只有设置 `BSB_ROOT_REDIRECT` 才跳转）。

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
