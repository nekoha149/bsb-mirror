# Vercel 镜像节点（Turso 持久层）

这不是代理。`/api/*` 的每一个响应都由本节点自己产生，数据来自 **Turso（libSQL）**；上游只作为**数据来源**（按需回一个 prefix 写进库）和**写入同步目标**（本地先落库，再中继给上游），不会把上游响应原样回给客户端。未实现的端点直接 `501 endpoint_not_implemented`，绝不透传。

不配置 `TURSO_DATABASE_URL`、配置非法或运行期数据库报错时，`/api/*` 兜底直接转发上游，响应带 `X-BSB-Data-Source: upstream-fallback`；数据库与上游都没配置时返回 `503 upstream_not_configured`。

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
| `BSB_UPSTREAM_MAX_WAIT_MS` | `5000` | 单次请求等待整条上游链的总预算（毫秒）；多上游并发请求，总等待不超过此预算，用尽即放弃 |

持久层相关（仅 Vercel 侧）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `TURSO_DATABASE_URL` | `""` | `libsql://xxx.turso.io`（也接受 `https://`）；留空则退化为上游转发兜底 |
| `TURSO_AUTH_TOKEN` | `""` | `turso db tokens create <db>` 生成的 DB token |
| `BSB_DB_MODE` | `fallback` | `off` 关闭持久层（退化为上游转发兜底）；其余取值行为一致 |
| `BSB_DB_MAX_AGE_SEC` | `300` | 快照超过这个时间才回源刷新 |
| `BSB_DB_TIMEOUT_MS` | `8000` | 数据库请求超时 |
| `BSB_SURVIVAL_WRITES` | `true` | `local-first` 下仅控制“完全没配上游时是否允许写入”（`false` → `503`）；`relay-first` 下则是上游不可用时是否允许落库 |
| `BSB_STATS_CACHE_SEC` | `60` | 状态统计结果的缓存秒数（`0` 关闭缓存） |
| `BSB_RELAY_PATHS` | `""` | 逗号分隔的端点前缀；只有列在这里的端点才允许中继上游（默认全部拒绝） |
| `BSB_WRITE_MODE` | `local-first` | `local-first`（先落库再同步上游）或 `relay-first`（旧行为：先中继，挂了才落库） |
| `BSB_WRITE_RELAY_TIMEOUT_MS` | `3000` | 写完库后同步上游的单次超时；不影响已落库的写入 |
| `BSB_WRITE_SYNC_INTERVAL_SEC` | `30` | 补同步扫描间隔（秒）；`0` 表示每个请求都尝试 |
| `BSB_WRITE_SYNC_BATCH` | `5` | 每次补同步最多处理多少条 `pending` 分段 / 投票（上限 20） |
| `BSB_WRITE_SYNC_MAX_ATTEMPTS` | `10` | 单条写入最多重试次数，超过后不再自动重放 |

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
| `/api/lockCategories`、`/api/lockCategories/:hashPrefix` | 只读本地快照；`?videoID=` 返回 `{reason, categories, actionTypes}`，无记录 `404 Not Found` |
| `/api/videoLabels`、`/api/videoLabels/:hashPrefix` | 只读本地快照；`?videoID=` 按 `(cid, category)` 关联同 prefix 的 `skipSegments` 快照补齐 `UUID` / `votes` / `videoDuration`，无记录返回 `[]` |
| `/api/portVideo`、`/api/portVideo/:hashPrefix` | 只读本地快照（当前全为空 prefix，返回 `[]`） |
| `/api/segmentInfo` | 读本地 `local_segments` |
| `/api/update` | 回源一次版本信息存进 `kv_cache`（TTL 6h），之后由本地回应；`X-SKIP-CACHE: 1` 强制刷新 |
| `POST /api/skipSegments` | **先落本地库**再同步上游；同步失败留在 `pending` 队列，之后由请求触发的补同步重放 |
| `/api/voteOnSponsorTime` | 同上：票数当场在本地生效，然后中继给权威上游 |
| `/api/viewedVideoSponsorTime` | 仍以中继为主（无本地表可写） |
| 其他 `/api/*` | `501 endpoint_not_implemented`，除非在 `BSB_RELAY_PATHS` 里显式声明 |

## 行为

- **读**：只从 Turso 出数据，`ETag` 为 `"mirror-skipSegments;{prefix4};{updatedAt};{localRevision}"`，支持 `If-None-Match` → `304`；`X-SKIP-CACHE: 1` 强制回源刷新并 `no-store`。
- **补充端点不回源**：`lockCategories`、`videoLabels`、`portVideo` 只按 prefix 从 `prefix_snapshots` 读，自身不触发上游刷新（数据由离线导入或其他节点写入）；`ETag` 为 `"mirror-{endpoint};{prefix4};{updatedAt}"`，同样支持 `304`。
- **回源**：仅在快照缺失或超过 `BSB_DB_MAX_AGE_SEC` 时，**并发**请求 `BSB_UPSTREAMS` 里的所有上游的 `/api/skipSegments/<prefix4>`，取第一个合法响应写进 `prefix_snapshots`，其余的立即中止，然后**由本地重新组装响应**。上游的 body、状态码、`Content-Type` 都不会被原样转发。
- **写（默认 `BSB_WRITE_MODE=local-first`）**：先写 `local_segments` / `local_votes` 并立即对读请求生效，写完才把原始请求**并发**重放给 `BSB_UPSTREAMS`（保留 `Authorization`，超时 `BSB_WRITE_RELAY_TIMEOUT_MS`）。配了多个上游时每个上游都会收到一份，权威服务器可能因此收到重复提交/重复票，只应把彼此隔离的入口放进同一条上游链。
  - 中继成功（`< 500`）：行标记 `sync_state='synced'`，响应头 `X-BSB-Write-Sync: synced`；读的时候按内容与上游快照去重，不会重复出现；
  - 中继失败：行留在 `pending`，响应头 `X-BSB-Write-Sync: pending`，本次提交依然算成功（`BSB_SURVIVAL_WRITES=false` 且完全没配上上游时除外，那种情况直接 `503`）；
  - **补同步**：每个实例每 `BSB_WRITE_SYNC_INTERVAL_SEC`（默认 30s）最多把 `pending` 队列里的一批（`BSB_WRITE_SYNC_BATCH`）按保存的原始 payload 重放一次，最多试 `BSB_WRITE_SYNC_MAX_ATTEMPTS` 次。补同步不阻塞响应：有 `waitUntil` 就交给平台，否则自生自灭，行还在库里，下次再试。
  - 补同步只重放 path / content-type / body，**不保存也不重放 `Authorization`**；需要鉴权的上游会把这类行留在 `pending` 直到超过重试上限（用 `dev` 日志看 `sync_error`）。
- **旧行为**：`BSB_WRITE_MODE=relay-first` 可退回“先中继、上游挂了才落库”。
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
| `local_segments` | 本地提交的分段（默认先写这里，再同步上游） |
| `local_votes` | 本地票数增量，读取时叠加到分段上 |
| `kv_cache` | 预留（当前 Vercel 侧未使用，保持与 VPS 表结构一致） |
| `meta` | `local_revision` 等元信息，用于 ETag 失效 |

同步状态列（`local_segments` / `local_votes` 同构）：`sync_state`（`local`（无同步记录）/`pending`/`synced`）、`synced_at`、`sync_attempts`、`sync_error`、`sync_payload`（原始写请求的 path / content-type / body，用于补同步重放）。旧库会在首次启动时自动 `ALTER TABLE ADD COLUMN` 升级。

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
- 本地实现 `skipSegments`（读写）、`lockCategories` / `videoLabels` / `portVideo`（只读快照），其余端点（`segmentInfo` 之外的写入类、`contentLabels`、`searchSegments` 等）直接 `501`，只有写进 `BSB_RELAY_PATHS` 才中继上游。
- 补同步不带 `Authorization`：需要鉴权的上游写入会在重试上限后停在 `pending`，仍能在本节点读到。
- 补同步按 UUID 重放“最近一次”投票请求：同一个 UUID 在 `pending` 期间反复投票会合并成最后一次（本地 `delta` 仍然累加）。
- 本地响应的快照过期判定用 `BSB_DB_MAX_AGE_SEC`，不做后台 SWR（Function 没有常驻进程）。

## 测试

在仓库根目录执行（不需要安装依赖，测试不连接外网）：

```bash
node --test vercel/test.mjs
```

测试用 `node:sqlite` 内存库模拟 Turso 驱动（`vercel/test/sqlite-driver.mjs`），覆盖驱动协议、本地读、先落库后同步、补同步重放、同步后去重、投票与回源缓存。
