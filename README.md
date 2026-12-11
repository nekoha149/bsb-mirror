# SponsorBlock 相容 API 鏡像與獨立節點

开源、零预设第三方上游的 B 站视频分段跳过 API 镜像与独立节点方案，包含 **Tencent EdgeOne 边缘代理**、**Vercel 代理（可选 Turso 持久层）**与**独立 VPS 持久层**（示范站：`bsb.nkbe.top`）。

本倉庫不內建任何第三方上游位址，未設定時不會主動連線外部站點。所有上游均由部署者透過環境變數或設定檔自行指定；留空時，VPS 端會直接以純本地模式運行。

---

## 搭配瀏覽器擴充功能

架設完成後，推薦搭配開源擴充功能 **[BiliFlashDrop](https://chromewebstore.google.com/detail/biliflashdrop/bpheenkkpfbnibpaigfbpgpdgegicnlk)**（Chrome Web Store）使用：

* **自訂伺服器優先**：採用 GPL-3.0 開源、無廣告追蹤，預設不綁定任何第三方後端；安裝後在擴充功能「選項」中授權網域權限並填入你的自建節點位址即可連線。
* **完整分段與隱私機制**：支援自動跳過或靜音置入廣告、片頭片尾、求三連提醒，以及一鍵空降高能片段、進度條分段標記、UP 主白名單、本地關鍵字規則與片段提交／投票，查詢預設啟用 k-anonymity 保護觀看隱私。

---

## 元件與用法

仓库分成三部分，可以单独运行，也可以串联使用：

1. **獨立 VPS 鏡像（`vps/`）**
   只用到 Node.js 22+ 內建的 `node:sqlite` 與 `node:http`，不依賴 Docker、PostgreSQL、Redis，也不需要 `npm install`。
   * **純本地模式**：留空 `UPSTREAM_PRIMARY`，透過 `bsb-mirrorctl import` 匯入公開的 CSV / `.zip` 資料庫，或當成全新節點獨立讀寫。
   * **上游同步模式**：填入自訂的 `UPSTREAM_PRIMARY` 後預設採 **按需回源 + 本地 SQLite 持久快取 + 背景 SWR（強 ETag `304`）**（`SYNC_MODE=on-demand`），**不會**週期性掃描 65,536 個前綴造成上游負擔；主站連不上時自動改由本地 SQLite 接手查詢。如需全庫預熱或定期同步，建議使用 `bsb-mirrorctl import` 匯入 `database.zip`，或設定 `SYNC_DUMP_URL`（每次僅發 1 個條件 `304` 請求下載同步）。
2. **EdgeOne 邊緣代理（`functions/`）**
   部署在 Tencent EdgeOne Makers，負責邊緣快取（Cache API 顯式寫入，預設 20 分鐘、`stale-if-error=86400`）與多上游並發請求（先回傳者勝出）。未填任何上游環境變數時，`/api/*` 會直接回傳 `503 upstream_not_configured`。
3. **Vercel 镜像节点（`vercel/`）**
   独立的镜像节点而非代理：`/api/*` 的每个响应都由它自己产生，数据存放在 **Turso（libSQL）**，上游只作为按需回源的数据来源和写入同步目标；未实现的端点直接 `501`，不透传上游响应。提交/投票**先落库再同步上游**（同步失败留 `pending`，之后补同步重放），只有 `BSB_WRITE_MODE=relay-first` 才回到「先中继」的旧行为。零 npm 依赖（Turso 走 SQL-over-HTTP）。部署、环境变量与限制见 [`vercel/README.md`](vercel/README.md)。

```text
Client / BiliFlashDrop
        │
        ▼
[可選] EdgeOne Proxy (functions/_proxy.js)
  ├─ 邊緣快取 + 多上游故障切換
  ├──▶ [可選] BSB_PRIMARY_ORIGIN
  ├──▶ [可選] BSB_VPS_ORIGIN (vps/server.mjs + SQLite)
  │             ├─ 按需 SWR / 單檔 Dump 同步（gzip 快照）
  │             ├─ CSV / ZIP 離線灌庫與本地寫入／投票
  │             └─ 上游未設定或斷線時自動切回本地模式
  └──▶ [可選] BSB_FALLBACK_ORIGIN

[可選] Vercel 鏡像節點 (vercel/, Node.js Function)
  ├─ /api/* 全部由節點自己回應，未實作的端點回 501
  ├─ 讀取只從 Turso (libSQL) 出資料
  │             ├─ prefix_snapshots：按需回源一個 prefix 後寫入
  │             └─ local_segments / local_votes：本地寫入與投票
  └─ 寫入（提交／投票）先寫 Turso，再同步上游；失敗的行留 pending 等下次重放
```

---

## 部署 VPS 節點（Linux `x64` / `arm64`）

在 Debian 12 或常見 Linux 環境執行安裝腳本即可。腳本會檢查系統是否有 Node.js 22.5+，沒有的話會自動下載可攜版到 `/opt/bsb-mirror/runtime`；同時相容 `systemd` 與無 init 的精簡容器（改用內建看門狗腳本與 5 MiB 日誌輪替）。

### 1. 安裝

互動安裝（問到上游網址時直接按 Enter 留空，就會以純本地離線模式安裝）：

```bash
curl -fsSL https://raw.githubusercontent.com/HSSkyBoy/bsb-mirror/main/vps/install.sh | bash
```

若要直接帶參數非互動安裝：

```bash
# 純本地離線模式
curl -fsSL https://raw.githubusercontent.com/HSSkyBoy/bsb-mirror/main/vps/install.sh \
  | NON_INTERACTIVE=1 PORT=9876 bash

# 對接自行指定的上游
curl -fsSL https://raw.githubusercontent.com/HSSkyBoy/bsb-mirror/main/vps/install.sh \
  | UPSTREAM_PRIMARY="https://your-upstream.example.com" PORT=9876 bash
```

### 2. 管理指令（`bsb-mirrorctl`）

```bash
bsb-mirrorctl status                   # 運行狀態、RSS 記憶體、DB 大小與 /mirror 統計
bsb-mirrorctl logs                     # 即時查看日誌
bsb-mirrorctl start | stop | restart   # 啟停服務
bsb-mirrorctl sync                     # 手動執行單檔 dump 同步，或明確指定 --start/--end / --full-crawl
bsb-mirrorctl import /path/db.zip      # 串流匯入 database.zip 或含 sponsorTimes.csv 的目錄
bsb-mirrorctl update                   # 線上更新程式並重啟（保留 config.env 與 data）
bsb-mirrorctl uninstall                # 移除服務（保留 /opt/bsb-mirror/data）
```

### 3. 反向代理（HTTPS）

**Caddy：**

```caddyfile
your-vps-domain.example.com {
    reverse_proxy 127.0.0.1:9876
}
```

**Nginx：**

```nginx
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    # Nginx >= 1.25.1 可取消下一行註解啟用 HTTP/2（舊版可改用 listen 443 ssl http2;）
    # http2 on;
    server_name your-vps-domain.example.com;

    # 填入你的 SSL 憑證路徑（若使用寶塔 / 1Panel / Certbot，只需將下方 location / 加入既有 HTTPS 站點設定即可）
    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:9876;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 15s;
    }
}
```

<details>
<summary>VPS 環境變數一覽（<code>/opt/bsb-mirror/config.env</code>）</summary>

| 變數 | 預設值 | 說明 |
| --- | --- | --- |
| `INSTALL_DIR` | `/opt/bsb-mirror` | 安裝目錄 |
| `HOST` | `0.0.0.0` | 監聽位址 |
| `PORT` | `9876` | HTTP 監聽埠 |
| `UPSTREAM_PRIMARY` | `""` | 上游位址；留空則純本地運行 |
| `NON_INTERACTIVE` | `0` | 設為 `1` 跳過互動詢問，直接讀環境變數 |
| `UPSTREAM_TIMEOUT_MS` | `5000` | 請求上游逾時（毫秒） |
| `SERVE_STRATEGY` | `local-first` | `local-first`（優先本地 SQLite + 背景 SWR）或 `upstream-first` |
| `CACHE_TTL_SEC` | `300` | 前綴快照背景刷新間隔（秒） |
| `KV_TTL_SEC` | `300` | `/api/overview` 等統計快取刷新間隔（秒） |
| `KV_MAX_ENTRIES` | `5000` | 帶查詢參數的統計快取**每個路徑**最多保留筆數，超出時淘汰該路徑最近最少更新的；不帶參數的固定路徑不受影響。每 100 次寫入清理一次有新寫入的路徑，服務啟動後也會在背景分批清理一次。最小值 `100`（低於時調整為 `100`），`0`、小數、非十進位整數（如 `0x64`、`5e3`）或過大的值視為預設值，兩者都會記警告日誌 |
| `KV_MAX_ENTRIES_CONTENT_LABELS` | `50000` | `/api/contentLabels?videoID=...` 的上限（以影片為單位，正常流量下數量遠多於其他路徑），規則同 `KV_MAX_ENTRIES`。注意：刷同一路徑的隨機參數仍可能擠掉該路徑的正常快取，影響上游離線時的備援 |
| `SURVIVAL_WRITES` | `true` | 無上游或上游離線時是否允許本地提交與投票 |
| `SYNC_MODE` | `on-demand`（有 `SYNC_DUMP_URL` 時為 `dump`） | `on-demand`（僅按需回源 + SWR，不主動掃庫）、`dump`（定期單檔條件請求 `SYNC_DUMP_URL`）、`once`（僅首次單輪匯入，不週期重複）或 `off` |
| `SYNC_DUMP_URL` | `""` | 單檔 `database.zip` 下載位址；搭配 `SYNC_MODE=dump` 透過 `If-None-Match` / `If-Modified-Since` 條件更新 |
| `SYNC_ENABLED` | `false`（`dump` / `once` 時為 `true`） | 背景同步開關；升級保留舊 `SYNC_ENABLED=true` 但未設 `SYNC_MODE` 時仍維持 `on-demand` 不掃庫 |
| `SYNC_RATE_PER_SEC` | `2` | `once` / 手動前綴同步每秒請求數上限 |
| `SYNC_CONCURRENCY` | `1` | `once` / 手動前綴同步併發數 |
| `SYNC_INTERVAL_HOURS` | `24` | `dump` 模式每輪條件檢查間隔（小時） |
| `SYNC_SUPPLEMENTARY` | `false` | `once` / 手動同步是否包含 `videoLabels`、`lockCategories`、`portVideo` |
| `MIN_FREE_DISK_MB` | `512` | 可用磁碟低於此值（MiB）時暫停同步 |
| `NODE_VERSION` | `22.14.0` | 系統無 Node 22+ 時下載的可攜版本 |
| `NODE_MIRROR` | `https://nodejs.org/dist` | Node.js `.tar.gz` 下載源 |

</details>

---

## 部署 EdgeOne 邊緣代理

1. Fork 本倉庫，在 **Tencent EdgeOne Makers** 建立專案：
   * **Framework Preset**：`Other` / `None`
   * **Output Directory**：`public`
   * **Build / Install Command**：留空
2. 在 **Domain Management** 綁定網域（若 DNS 託管在 Cloudflare，建議切為 `DNS only` 灰雲）。
3. 到 **Settings -> Environment Variables** 至少填入一個上游位址，否則 `/api/*` 會回傳 `503 upstream_not_configured`。所有上游位址只在後台設定，不會進 Git 紀錄。

函式只掛載在 `/`、`/mirror` 與 `/api/*`，不會攔截 `/.well-known/` 憑證驗證路徑。

<details>
<summary>EdgeOne 環境變數一覽</summary>

| 環境變數 | 預設值 | 說明 |
| --- | --- | --- |
| `BSB_PRIMARY_ORIGIN` | `""` | 主要上游位址（如 `https://your-upstream.example.com`） |
| `BSB_VPS_ORIGIN` | `""` | 獨立 VPS 的 HTTPS 位址（如 `https://your-vps-domain.example.com`） |
| `BSB_FALLBACK_ORIGIN` | `""` | 末位備用上游位址（選填） |
| `BSB_UPSTREAMS` | `""` | 逗號分隔的 URL 清單；有填時會直接依序當成上游鏈 |
| `BSB_MIRROR_MODE` | `primary-first` | `primary-first` 或 `vps-first`（讀取優先走 VPS） |
| `BSB_WRITE_PRIMARY_FIRST` | `true` | `vps-first` 模式下，寫入請求是否仍優先送往 `BSB_PRIMARY_ORIGIN` |
| `BSB_ROOT_REDIRECT` | `""` | `/` 跳轉目標（留空且無 `BSB_PRIMARY_ORIGIN` 時回傳 JSON 狀態） |
| `BSB_UPSTREAM_TIMEOUT_MS` | `3000` / `5000` | 單次上游逾時（毫秒）；多上游可快取讀取預設 `3000` |
| `BSB_UPSTREAM_MAX_WAIT_MS` | `5000` | 單次請求等待整條上游鏈的總預算（毫秒）；多上游並發請求，總等待不超過此預算 |
| `BSB_EDGE_CACHE_TTL_SEC` | `1200` | 唯讀端點邊緣快取秒數（預設 20 分鐘）；設 `0` 停用 Cache API 快取 |

</details>

---

## API、寫入與快取行為

* **相容端點**：`/api/skipSegments`（`?videoID=` 與 `/:prefix` 4–32 位前綴、`cid`、`categories`、`actionTypes`）、`/api/videoLabels`、`/api/lockCategories`、`/api/portVideo`、`/api/overview`、`/api/communityStats`、`/api/leaderboard`、`/api/ready`、`/api/capabilities`、`/api/status`（含 `/api/status/uptime` 純文字數值回應，直接相容 PiliPlus 等客戶端狀態檢測，無需在 Nginx 額外偽造）、`/api/servers`（即時彙整上游 server_list，輸出 `schemaVersion: 1` 的 `primary` / `mirrors`）、`/mirror`。
* **提交與投票**：上游在線時，寫入請求（`POST /api/skipSegments`、`voteOnSponsorTime`）預設優先轉發給主伺服器；若未設上游或上游斷線（且 `SURVIVAL_WRITES=true`），會改存進本地 SQLite 並立刻在查詢結果合併生效（總票數 `<= -2` 自動隱藏）。本地寫入僅保留在當前節點，不會回推給上游。
* **EdgeOne 快取規則**：
  * 唯讀端點：函式以 Cache API（非 `default` 命名空間的邊緣函式獨立快取）顯式寫入，預設 `s-maxage=1200`（20 分鐘，404 為 `300`）、`stale-while-revalidate=300, stale-if-error=86400`；只靠 `s-maxage` 響應頭不會讓函式回應進站點快取。快取鍵會規範化參數順序，命中/未命中以 `X-BSB-Cache: hit|miss` 標示，保留 `304 Not Modified`、`ETag` 與 CORS 標頭。
  * `/api/update`、寫入端點及帶有 `X-SKIP-CACHE: 1` 的請求：強制 `Cache-Control: no-store`。

---

## 資源佔用（Debian 12 / 2 GiB RAM 基準）

| 項目 | 預估佔用 | 備註 |
| --- | --- | --- |
| 常駐記憶體（RSS） | ~35–70 MiB | 預設 `--max-old-space-size=160`，SQLite 快取限制約 8 MiB |
| Node.js 執行環境 | 0 或 ~95 MiB | 系統已有 Node >= 22.5 時直接沿用 |
| SQLite 資料庫 | ~150–400 MiB | 65,536 前綴以 gzip (level 4) 壓縮儲存，空陣列不存 BLOB |
| 服務日誌 | <= 10 MiB | 單檔超過 5 MiB 自動輪替為 `.old` |

---

## 目錄結構與測試

```text
bsb-mirror/
├── edgeone.json               # EdgeOne Makers 設定（Node 22、靜態輸出 public）
├── public/.gitkeep
├── functions/                 # EdgeOne Edge Functions
│   ├── _proxy.js              # 轉發、快取策略、CORS 與上游鏈解析
│   ├── index.js               # `/`
│   ├── mirror.js              # `/mirror`
│   └── api/[[default]].js     # `/api/*`
├── vercel/                    # Vercel Node.js Function 与部署配置
│   ├── api/index.mjs          # 共用代理入口
│   ├── vercel.json            # Vercel 路由配置
│   ├── README.md              # 部署说明
│   └── test.mjs               # 入口与路由测试
└── vps/                       # 獨立 VPS 鏡像與本地 SQLite 引擎
    ├── db.mjs                 # node:sqlite + gzip 快照、本地分段與投票
    ├── sync.mjs               # 斷點續傳全庫同步（強 ETag 304、限速、磁碟保護）
    ├── import-csv.mjs         # 串流匯入 sponsorTimes.csv / lockCategories.csv / .zip
    ├── server.mjs             # HTTP 服務、斷路器、SWR 與離線寫入
    ├── install.sh             # Linux 一鍵安裝腳本
    └── test.mjs               # 單元與整合測試
```

執行測試：

```bash
node --test vps/test.mjs
node --test vercel/test.mjs
```
