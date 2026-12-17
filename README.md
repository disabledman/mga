# MGA — Multi-tenant Web Analytics

<img width="1920" height="1032" alt="image" src="https://github.com/user-attachments/assets/1a195b69-ab41-4673-b9a6-5df43824c8e8" />


依 PLAN 實作的 GA 類網頁行為監控：**SDK → Collect API → Queue → Writer → 公司 MSSQL 寫入 API**。

本 repo 內含 **Mock MSSQL API**（SQLite 模擬 `analytics.EventRaw` 與彙總表），便於本機開發；上線時將 `MGA_MSSQL_API_URL` 指向公司真實 API 即可。

## 架構

```
Browser (tracker.js)
    → Collector :7080  (/v1/collect)
    → SQLite queue
    → Writer
    → Mock MSSQL API :7090  (/internal/analytics/events/batch)
    → SQLite event_raw + 彙總表
Query API :7100  →  Dashboard :7808
```

## 快速開始

需要 **Node.js ≥ 24**（內建 `node:sqlite`，無需 Visual Studio / `better-sqlite3` 編譯）。若用 nvm：

```bash
nvm use
```

```bash
cd mga
npm install
npm run build
npm run db:init
npm run dev
```

| 服務 | 埠 | 預設綁定 | 說明 |
|------|-----|----------|------|
| Collector | 7080 | `0.0.0.0`（`MGA_COLLECTOR_HOST`） | 採集 + 提供 `/sdk/tracker.js`；區網其他電腦可連 |
| Mock MSSQL API | 7090 | `127.0.0.1`（`MGA_MSSQL_API_HOST`） | 模擬公司寫入 API |
| Writer | — | — | 背景輪詢佇列 |
| Query API | 7100 | `127.0.0.1`（`MGA_QUERY_HOST`） | 報表 REST |
| Dashboard | 7808 | `127.0.0.1`（`MGA_DASHBOARD_HOST`） | 簡易儀表板 |

只有 Collector 對外；Query API、Mock API、Dashboard 預設只接受本機連線。Dashboard **沒有登入**，且代理會自動帶報表 API key，若設 `MGA_DASHBOARD_HOST=0.0.0.0` 對外開放，同網段任何人都能看報表（啟動時會印警告）；要從別台電腦看請用 SSH tunnel（`ssh -L 7808:127.0.0.1:7808 <主機>`）或加上有驗證的反向代理。

### 示範站點

- `site_id`: `s_demo`
- `write_key`: `wk_demo_change_in_production`
- `tenant_id`: `t_demo`

### Demo 頁面（快速驗證）

內建示範頁 [`examples/demo.html`](examples/demo.html)，由 Collector 以 `GET /demo.html` 提供。

```bash
npm run dev
```

| 開啟方式 | URL | 說明 |
|----------|-----|------|
| **推薦** | `http://localhost:7080/demo.html` | 由 Collector 提供，SDK 與事件都走同一個 origin |
| LAN 測試 | `http://192.168.x.x:7080/demo.html` | 同網段其他電腦可測；需 `npm run db:init` 更新 `allowed_hosts`。Dashboard 只綁定本機，請在執行 `npm run dev` 的電腦上看 |
| 靜態伺服器 | `npm run demo` → `:7500/demo.html` | SDK 與事件改送到同一台主機的 `:7080` |
| 直接開檔案 | `file:///…/examples/demo.html` | SDK 從 `http://localhost:7080` 載入，可以送事件；但瀏覽器不存 Cookie（重新整理算新訪客），頁面路徑會是本機檔案路徑，只適合快速確認 |

頁面頂端的狀態列會顯示 SDK 從哪裡載入；Collector 沒啟動時會直接提示「請先執行 `npm run dev`」。

Demo 預設 `consentRequired: false` 並自動 `consent('grant')`，可直接點「主要 CTA」測試。約 2～4 秒後到 Dashboard（`:7808`）看報表。

診斷工具（在專案根目錄執行）：

```bash
npm run diag:pipeline    # 端到端：health → collect → writer flush
npm run diag:queue       # 佇列狀態；加 --reset 重設卡住的 processing
npm run db:init          # 初始化 DB、合併 LAN allowed_hosts、reclaim 佇列
npm run db:reset         # 清空全部分析資料後重建 DB（需先停 dev/PM2）
```

終端機應依序出現 `[collector] collect accepted` 與 `[writer] flushed`；若只有前者，見下方「常見錯誤」。

### 嵌入 SDK

#### 1. 基本模式（與 Demo 相同）

**順序很重要：** 先 stub + `init` 排進佇列，再載入 `tracker.js`。

```html
<!-- 1. stub + init（inline，在 tracker.js 之前） -->
<script>
  (function () {
    // 頁面由 Collector :7080 提供時，用相對路徑即可（LAN 也能用）
    var apiHost = window.location.protocol.startsWith('http')
      ? (window.location.port === '7080' ? window.location.origin : 'https://ga.example.com')
      : 'https://ga.example.com';

    window.analytics = window.analytics || function () {
      (window.analytics.q = window.analytics.q || []).push([].slice.call(arguments));
    };
    window.analytics.q = window.analytics.q || [];
    window.analytics.push = function (cmd) { window.analytics.q.push(cmd); };

    window.analytics.push(['init', {
      siteId: 's_demo',
      writeKey: 'wk_demo_change_in_production',
      tenantId: 't_demo',
      apiHost: apiHost,
      consentRequired: false,          // 正式站建議 true，並在同意後 analytics('consent','grant')
      allowIdentify: true,
      blockPaths: ['/account/*'],      // 不追蹤的路徑（glob）
      autoTrack: {
        pageView: true,
        clicks: true,
        outboundLinks: true,
      },
      clickSelector: '[data-track], a[href]',
    }]);
  })();
</script>
<!-- 2. 載入 SDK（Collector 同網域時用相對路徑） -->
<script src="/sdk/tracker.js"></script>
<!-- 3. 可選：Demo 會自動 grant consent 並 flush -->
<script>
  if (window.MgaAnalytics) {
    analytics('consent', 'grant');
    analytics('flush');
  }
</script>
```

#### 2. 點擊與自訂事件

| 用途 | 作法 |
|------|------|
| 追蹤按鈕 / 連結 | 元素加 `data-track="track_id"`（例：`data-track="demo_cta"`） |
| 外連 | `<a href="https://..." data-track="demo_outbound">`（需 `outboundLinks: true`） |
| 排除不追蹤 | 元素加 `class="no-track"` |
| 自訂事件 | `analytics('track', 'event_name', { track_id: '...' }); analytics('flush');` |
| 會員登入（統計頁「每日不重覆登入數」） | `init` 設 `allowIdentify: true`；登入後呼叫 `analytics('identify', 會員代碼)`，登出呼叫 `analytics('identify', null)`。見下方「會員登入」 |

#### 會員登入（`identify`）

- **何時呼叫**：登入成功時、已登入狀態下每次載入頁面時（代碼只存在頁面記憶體，重新整理就消失）、登出時傳 `null`。
- **同意前也可以呼叫**：代碼先記在頁面記憶體（不寫 Cookie、不送出）；使用者同意後，同意前暫存的事件與之後的事件會自動帶上代碼，不必再呼叫一次。`init` 之前呼叫（SDK 尚未載入、指令在佇列中）也有效。
- **拒絕追蹤或 `opt_out`** 會清除代碼；之後再同意需重新呼叫 `identify`。
- `allowIdentify` 未開時代碼不會送出。最長 64 字元；`null`、`undefined`、空字串為登出，數字會轉成字串，其他型別忽略。
- 建議傳雜湊過的會員代碼，不要傳 Email 或手機號碼；會員 ID 是流水號時，最好由後端以伺服器端密鑰（HMAC）產生代碼。

Vue 3 + Pinia 範例（登入、登出、已登入狀態下開站都會同步）：

```ts
// src/analytics.ts
export async function identifyMember(memberId: string | number | null) {
  const w = window as Window & { analytics?: (...args: unknown[]) => void };
  if (memberId == null || memberId === '') return w.analytics?.('identify', null);
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('mga:' + memberId));
  w.analytics?.('identify', [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join(''));
}

// App.vue 或 main.ts
watch(() => auth.user?.id ?? null, (id) => void identifyMember(id), { immediate: true });
```

#### 3. `init` 選項摘要

| 選項 | Demo 值 | 說明 |
|------|---------|------|
| `siteId` / `writeKey` | `s_demo` / `wk_demo_change_in_production` | 站點識別，須與 DB `analytics_sites` 一致 |
| `tenantId` | `t_demo` | 租戶 ID（報表查詢用） |
| `apiHost` | 動態或正式網域 | Collect API 根 URL，**不含** `/v1/collect` |
| `consentRequired` | `false` | `true` 時須先 `analytics('consent','grant')` 才送事件。同意前 SDK **不讀寫任何 Cookie 或 localStorage**：事件先暫存在記憶體（session id 只存在記憶體），同意後才寫入 `_mga_vid` / `_mga_sid` 並送出，暫存事件併入同一個 session。`consent('deny')` 或 `opt_out` 會刪除既有的 MGA Cookie |
| `autoTrack` | pageView / clicks / outboundLinks / engagement / scroll | 自動追蹤；`engagement`（預設 `true`）在頁面切到背景、關閉或 SPA 換頁時送出 `user_engagement`，記錄該頁的前景停留毫秒數；`scroll`（預設 `true`）在每次頁面瀏覽捲到 25 / 50 / 75 / 90% 時各送一次 `scroll` 事件（無法捲動的短頁不送，同 GA4） |
| `clickSelector` | `[data-track], a[href]` | 點擊委派選擇器 |
| `blockPaths` | `['/account/*']` | 不送事件的路徑 |
| `sampleRate` | `1`（全送） | 抽樣比例 0～1。**以訪客為單位**決定（同一訪客跨頁、跨次造訪結果一致；未同意 Cookie 前以 session 決定），被抽中訪客的所有事件都會送出並帶 `properties.sample_rate`，報表可用「計數 ÷ sample_rate」還原 |

#### 4. URL 怎麼填（本機 / LAN / 正式）

| 情境 | `apiHost` | `<script src>` |
|------|-----------|----------------|
| 頁面由 Collector :7080 提供（含 LAN） | `window.location.origin` 或省略改相對 collect | `/sdk/tracker.js` |
| 頁面在其他網域 / 埠 | Collector 對外 URL（例 `https://ga.example.com`） | 同左 + `/sdk/tracker.js` |
| 本機靜態頁（`:7500` 等） | `http://localhost:7080` 或 LAN IP | `http://<collector-host>:7080/sdk/tracker.js` |

服務彼此通訊（Writer → Mock API）請用 `127.0.0.1`（見 `.env` 的 `MGA_MSSQL_API_URL`），與瀏覽器端的 `apiHost` 無關。

#### 5. `allowed_hosts`（Collect 403 時必查）

Collect 會檢查請求 `Origin` 的 hostname。LAN IP 或新網域需加入 DB：

```bash
npm run db:init   # 自動合併 192.168.*、10.*、172.* 及本機 IPv4
```

或手動更新 `analytics_sites.allowed_hosts`（`site_id = 's_demo'`）。  
確認 Collector 啟動 log 為 `Collector DB: .../data/mga.db`（**不是** `node_modules/data/mga.db`）。

### SDK 異動與 build 流程

SDK 原始碼在 `packages/sdk/src/tracker.ts`，瀏覽器載入編譯產物 `packages/sdk/dist/tracker.js`。Collector 以 `GET /sdk/tracker.js` 提供（見 [services/collector/src/index.ts](services/collector/src/index.ts)）。

```
packages/sdk/src/tracker.ts
    npm run build -w @mga/sdk
packages/sdk/dist/tracker.js
    Collector GET /sdk/tracker.js
    頁面 <script src="/sdk/tracker.js">
```

#### 何時需要 build

| 情境 | 指令 |
|------|------|
| 修改 `packages/sdk/` | `npm run build -w @mga/sdk` |
| 修改 `packages/shared/` | `npm run build -w @mga/shared`，**並重啟** `npm run dev` |
| 第一次 clone / 清過 `dist/` | `npm run build` |
| `npm run dev` 前 | `predev` 會自動 build shared + SDK |
| 正式區部署 | `npm run build` 後 `npm run start` |

改 SDK 後不必重啟 Collector（每次請求重讀 `dist/tracker.js`），但瀏覽器可能快取，請 **Ctrl+F5** 或 DevTools 勾 Disable cache。

#### 本機開發 SDK（可選）

```bash
npm run dev -w @mga/sdk
```

存檔後自動輸出 `dist/tracker.js`，重新整理測試頁即可。

#### 常見錯誤

| 現象 | 原因 | 處理 |
|------|------|------|
| Demo：**SDK 未初始化** | `dist/tracker.js` 不存在；或 init 在 tracker.js 之後 | `npm run build -w @mga/sdk`；確認嵌入順序 |
| Demo：**SDK 未載入** | Collector 未啟動或 script URL 錯誤 | `npm run dev`；Network 確認 `/sdk/tracker.js` 200 |
| Collect **403** `origin_not_allowed` | `allowed_hosts` 不含頁面 host | `npm run db:init`；重啟 dev；看 Collector 啟動的 `allowed_hosts` |
| 有 `[collector]` 無 `[writer] flushed` | Writer / Mock :7090 未跑；或 Collect 其實 403 未入佇列 | `npm run diag:pipeline`；確認五個服務皆啟動 |
| Collector DB 指向 `node_modules/data/` | 舊版 shared 路徑 bug | 更新程式、`npm run build -w @mga/shared`、重啟 dev |
| 改了 SDK 行為沒變 | 瀏覽器快取 | 硬重新整理 |
| `[writer] DLQ: ... failed parsing` / `rejected by storage API` | 事件資料本身有問題（壞 JSON、不符 schema、儲存 API 回 400） | `GET /v1/admin/dlq` 看 `error` 欄位的原因；修正後 `POST /v1/admin/dlq/replay` |
| `[writer] storage API refused the request` | 儲存 API 回 401/403/404：token 或 URL 設錯 | 檢查 `MGA_MSSQL_API_URL` / `MGA_MSSQL_API_TOKEN`；資料仍在佇列，修正後自動續送 |

若終端機沒有 `[collector] collect accepted` 或 `[writer] flushed`，代表事件未完整送出（常見：`file://` 開頁、Collect 403、Writer 未啟動）。

## 正式區部署

本機開發用 `npm run dev`；**正式區請用 `npm run build` 後以 `npm run start` 常駐**，不要用 `dev`（`tsx watch` 僅供開發）。

### 1. 部署到伺服器

```bash
cd mga
npm install
npm run build
npm run db:init          # 僅第一次；已有 data/mga.db 可略過
cp .env.example .env     # 依正式環境修改（見下方）
```

各服務啟動時會讀專案根目錄的 `.env`（`npm run start` 與 PM2 設定檔都以 `node --env-file` 載入；`.env.example` 本身不會被讀）。已存在於環境中的變數優先於 `.env`。改完 `.env` 後重啟服務即生效。

> **必填密鑰，未設定就無法啟動。** 只有 `npm run dev` 會帶入開發用預設值（設定 `MGA_DEV_MODE=1`）。其他啟動方式（`npm run start`、PM2、systemd）若下列變數**未設定、仍是開發預設值或 `<...>` 佔位字串、或長度不足**，服務會印出原因並以 exit code 1 結束：
>
> | 變數 | 使用的服務 | 最短長度 |
> |------|------------|----------|
> | `MGA_MSSQL_API_TOKEN` | writer、query-api、mock-mssql-api | 16 |
> | `MGA_ADMIN_TOKEN` | query-api | 24 |
> | `MGA_DASHBOARD_API_KEY` | dashboard（不可為 Demo key） | — |
>
> 產生隨機值：`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`
>
> 另外，非開發模式下若 DB 內 Demo 報表 key（`rk_demo_change_in_production`）仍為啟用，query-api 也會拒絕啟動；Demo key 只會在 `npm run dev` 時自動建立。

### 2. 環境變數（`.env` 範例）

```env
MGA_DB_PATH=./data/mga.db
MGA_COLLECTOR_PORT=7080
MGA_MSSQL_API_PORT=7090
MGA_MSSQL_API_URL=http://127.0.0.1:7090/internal/analytics/events/batch
MGA_MSSQL_API_TOKEN=<正式 token，至少 16 字元>
MGA_QUERY_PORT=7100
MGA_QUERY_URL=http://127.0.0.1:7100
MGA_DASHBOARD_PORT=7808
MGA_DASHBOARD_API_KEY=<報表 API key，見下方「報表 API 金鑰」>
MGA_DASHBOARD_SITE_ID=s_prod
MGA_ADMIN_TOKEN=<admin token，至少 24 字元>
MGA_IP_MODE=anonymized
```

`MGA_IP_MODE` 決定 `client_ip` 怎麼儲存：`anonymized`（預設，IPv4 保留前 3 段、IPv6 保留前 48 bits，同 GA 作法）、`none`（不儲存）、`full`（完整 IP，需自行確認個資合規）。限流只在記憶體中以來源 IP 計算（IPv4 單一位址、IPv6 以 `/64` 為單位），不受此設定影響。

`MGA_TRUST_PROXY` 決定信任哪些反向代理（預設 `loopback`，即同機的 Nginx）：只有直接連線來自這些位址時，Collector 才採用 `X-Forwarded-For`（取最右邊第一個非受信任位址）與 `CF-IPCountry` 等 Geo Header；直接連到 Collector 的客戶端送這些 Header 一律忽略，無法偽造 IP 繞過限流或偽造國家。可填逗號分隔的 `loopback`、`uniquelocal`、`linklocal`、IP 或 CIDR（例：`loopback,10.0.0.0/8`）；`none` 為全不信任；`all` 僅在 Collector 只能經由代理連到時使用。格式錯誤會拒絕啟動。若前面還有 Cloudflare 等 CDN，需把 CDN 的 IP 範圍一併加入，否則記錄到的會是 CDN 節點 IP。

機器人過濾以 Collector **實際收到的 `User-Agent` Header** 判斷（payload 內的 `user_agent` 會被覆蓋）；空白 UA、爬蟲與 `curl`、`node`、`axios`、Postman 等 HTTP 工具都會被丟棄（仍回 204）。用 curl 手動測試寫入時請加 `-A "Mozilla/5.0"`。

**SDK 送出可靠性**：SDK 以 `text/plain` 送出 JSON（CORS simple request，免 preflight），每次最多 20 筆。Collector 無回應或回 408/429/5xx 時，事件留在記憶體中以 5 秒起、最長 60 秒的指數退避重試（最多保留 100 筆，超過丟最舊的）；400/401/403 不重試。頁面關閉或切到背景時改用 `navigator.sendBeacon`（送到 `/v1/collect/beacon`）；若瀏覽器拒收，事件存入 `localStorage`（`_mga_unsent`），下次載入同站頁面時補送（24 小時內）。重送造成的重複由伺服器以 `event_id` 去重。使用者拒絕同意或 `opt_out` 時會清除暫存。

**事件時間**：入庫的 `event_time_utc` 是「客戶端時間 + 裝置時鐘誤差修正」。SDK 每次送出時帶 `sent_at`（當下的裝置時間），Collector 以「收到時間 − `sent_at`」算出誤差並套用到該請求的所有事件；修正後晚於收到時間者改為收到時間，早於 72 小時者丟棄（同 GA4）。舊版 SDK 沒有 `sent_at` 時不修正誤差，只做上述兩項檢查。SDK 也會把超過長度上限的欄位（`page_path` 2048、`track_id` 128、`event_name` 64 字元）截斷，避免單一事件讓整批被拒。

**SQLite 鎖等待**：服務端的寫入交易在其他程序持有寫入鎖時，以非同步退避重試（最長 `MGA_DB_TX_WAIT_MS`，預設 10000 ms），不會阻塞 event loop；一般單句 SQL 的 `busy_timeout` 為 `MGA_DB_BUSY_MS`（預設 2000 ms）。

限流計數器每分鐘清除過期項目，且各自最多保留 `MGA_RATE_LIMIT_MAX_KEYS`（預設 100000）筆，超過時淘汰最舊的時間窗；`GET /health` 的 `rate_limit_keys` 可觀察目前筆數。

對接公司真實 MSSQL API 時，將 `MGA_MSSQL_API_URL` 改為正式 URL，可不跑 mock-mssql-api。

Dashboard 頂端有**站台選單**，列出 `MGA_DASHBOARD_API_KEY` 所屬 tenant 的所有站台（不會出現其他 tenant 的站）。預設顯示順序：網址的 `?site=`、這個瀏覽器上次選的站、`MGA_DASHBOARD_SITE_ID`、第一個啟用中的站。選擇會寫進網址，可直接把連結分享給同事。

頂端的「**統計**」按鈕開啟統計頁（`/stats.html`，切換時保留目前站台）：

- **每日瀏覽裝置比例**：近 7 / 30 / 90 天，每天各裝置頁面瀏覽的 100% 堆疊長條圖（滑鼠移入看次數與比例，可展開表格）。裝置由 `device_type` + `os` 組合：PC（Windows 桌機）、Mac、iPhone、iPad、Android 手機、Android 平板、其他。
- **每日每頁停留時間前 20 名**：選日期（‹ › 切換前後一天），依當天總停留時間排名，可用裝置按鈕篩選。
- **每日不重覆登入數**：近 7 / 30 / 90 天，每天登入的不重複會員數（網站需呼叫 `identify`，見「點擊與自訂事件」）。

這三項由新的彙總表 `daily_page_devices`、`daily_logins` 提供，**只統計升級後收到的事件**；要補算舊資料請執行 `npm run db:rebuild-aggregates`。

### 3. 啟動服務（正式區）

各服務需**同時常駐**（缺 writer 則佇列不會寫入報表）。建議用 [PM2](https://pm2.keymetrics.io/) 與專案根目錄的 [`ecosystem.config.cjs`](ecosystem.config.cjs)（先 `npm run build`、填好 `.env`）：

```bash
npm install -g pm2
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup              # Linux：印出開機自動啟動的指令，照著執行一次
```

| 程序 | 服務 |
|------|------|
| `mga-collector` | Collector（:7080，對外） |
| `mga-writer` | 佇列 → 儲存 API |
| `mga-mssql` | mock-mssql-api（SQLite 儲存）。`MGA_MSSQL_API_URL` 指向非本機（公司 MSSQL API）時不啟動 |
| `mga-query` | Query API（:7100，本機） |
| `mga-dashboard` | Dashboard（:7808，本機） |

- 設定檔在啟動前會檢查：找不到 `.env` 或尚未 `npm run build` 時直接報錯，不會啟動一半。
- 每個服務各一個程序（共用同一個 SQLite），異常結束時以 100 ms 起、最長 15 秒的退避自動重啟；記憶體超過 512 MB 時重啟。Writer 重啟時會把處理到一半的批次放回佇列，重複事件以 `event_id` 去重。
- 改完 `.env`：`pm2 restart ecosystem.config.cjs`。更新程式：`git pull && npm install && npm run build && pm2 restart ecosystem.config.cjs`。
- 切換到公司 MSSQL API（或切回 mock）會改變要跑的程序：`pm2 delete ecosystem.config.cjs && pm2 start ecosystem.config.cjs && pm2 save`。
- Windows 上 PM2 沒有 `pm2 startup`，開機自動啟動需另用工作排程器執行 `pm2 resurrect`。

不用 PM2 時，可各開一個終端機（同樣會讀 `.env`）：

```bash
npm run start -w @mga/collector
npm run start -w @mga/writer
npm run start -w @mga/mock-mssql-api    # 改接真實 API 時省略
npm run start -w @mga/query-api
npm run start -w @mga/dashboard
```

**避免磁碟被寫滿（正式區必做）：**

1. **Log 輪替**：PM2 預設把 stdout 無限期寫進 `~/.pm2/logs`。請安裝 `pm2-logrotate`：

   ```bash
   pm2 install pm2-logrotate
   pm2 set pm2-logrotate:max_size 50M
   pm2 set pm2-logrotate:retain 14
   pm2 set pm2-logrotate:compress true
   ```

   服務預設**不記錄每個請求**（`MGA_LOG_REQUESTS=1` 才開，除錯用），`collect accepted` 等逐筆訊息只在 `MGA_LOG_LEVEL=debug` 輸出；被拒的 origin 每站每 host 每分鐘最多記一次。
2. **佇列上限**：Writer 停擺或儲存 API 拒絕時，佇列（`event_queue`）達 `MGA_QUEUE_MAX_DEPTH`（預設 500000 筆，約 0.5～1 GB）後 Collector 回 `503 queue_full`（帶 `Retry-After: 60`），每分鐘記一次 error log；SDK 會在瀏覽器端退避重試。`GET /health` 的 `queue_depth_estimate` / `queue_max_depth` 可監控。
3. **自動清理**：Writer 啟動 1 分鐘後與之後每 `MGA_MAINTENANCE_INTERVAL_HOURS`（預設 24）小時執行一次清理：刪除超過 `MGA_RETENTION_DAYS`（預設 395 天）的 `event_raw`、訪客彙總，超過 `MGA_DLQ_RETENTION_DAYS`（預設 30 天，`0` 為永久保留）的 DLQ，並截斷 WAL。分批刪除，不會長時間鎖住資料庫。刪除後 SQLite 會重複利用空出的頁面，檔案在穩定狀態下不再成長（不會自動縮小；要縮小需停服務後 `VACUUM`）。
4. **WAL 上限**：每次 checkpoint 後 WAL 檔最多保留 `MGA_DB_WAL_LIMIT_MB`（預設 64）MB。

**逾時與請求堆積：**

- Dashboard 頁面在上一次刷新**完成後**才排下一次（間隔 10 秒），分頁在背景時暫停；每個 API 請求 15 秒逾時。
- Dashboard 代理呼叫 Query API 逾時 `MGA_DASHBOARD_UPSTREAM_TIMEOUT_MS`（預設 15000）回 504、連不上回 502，同時處理中的請求上限 `MGA_DASHBOARD_MAX_INFLIGHT`（預設 20），超過回 503；瀏覽器斷線時一併取消對 Query API 的請求。
- Query API 呼叫儲存 API（隱私匯出／刪除）逾時 `MGA_STORAGE_TIMEOUT_MS`（預設 15000）回 504、連不上回 502。
- 所有 HTTP 服務的連線閒置逾時 `MGA_HTTP_REQUEST_TIMEOUT_MS`（預設 30000）：送到一半就停住的客戶端會被切斷。每隔一段時間送一個位元組的慢速攻擊要靠前面的 Nginx 擋（`client_header_timeout`、`client_body_timeout`，預設 60s 即可）。

### 4. 對外與 Nginx（僅 Collector）

正式頁嵌入 SDK 指向 GA 網域，**不必**暴露 Dashboard / Query 埠：

| 對象 | URL |
|------|-----|
| 正式頁 `<script src>`、`apiHost` | `https://ga.pmatch.com.tw` |
| Nginx 反代 | `https://ga.pmatch.com.tw` → `http://127.0.0.1:7080` |
| 內部看報表 | `http://127.0.0.1:7808`（或 SSH tunnel） |

Nginx 需轉發：`/sdk/tracker.js`、`/v1/collect`、`/v1/collect/beacon`，並帶上來源 IP（Collector 預設只信任 loopback 來的 `X-Forwarded-For`）：

```nginx
location / {
    proxy_pass http://127.0.0.1:7080;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Host $host;
}
```

Nginx 若不在同一台主機，請把它的 IP 設進 `MGA_TRUST_PROXY`。

### 5. 正式頁 SDK 嵌入

與 Demo 相同的三段式嵌入，但 `apiHost` / `<script src>` 改為正式 GA 網域，且建議開啟 consent：

```html
<script>
  window.analytics = window.analytics || function () {
    (window.analytics.q = window.analytics.q || []).push([].slice.call(arguments));
  };
  window.analytics.q = window.analytics.q || [];
  window.analytics.push = function (cmd) { window.analytics.q.push(cmd); };
  window.analytics.push(['init', {
    siteId: 's_prod',
    writeKey: '<正式 write_key>',
    tenantId: '<tenant_id>',
    apiHost: 'https://ga.pmatch.com.tw',
    consentRequired: true,
    autoTrack: { pageView: true, clicks: true, outboundLinks: true },
    clickSelector: '[data-track], a[href]',
  }]);
</script>
<script src="https://ga.pmatch.com.tw/sdk/tracker.js"></script>
```

使用者同意 Cookie 後再呼叫 `analytics('consent', 'grant')`。完整選項說明見上方「嵌入 SDK」。

並在 DB 設定正式站（見下方「SQLite 站點設定」）；`allowed_hosts` 須含正式頁 hostname（例：`pmatch.com.tw`、`www.pmatch.com.tw`），否則 Collect 回 `403 origin_not_allowed`。

### 6. SQLite 站點設定（`analytics_sites`）

Collect 驗證用的站點在 **SQLite**（`.env` 的 `MGA_DB_PATH`，預設 `data/mga.db`），表名 `analytics_sites`。

**新 DB** 在 `analytics_sites` 為空時，`npm run db:init` 或首次啟動服務只會自動插入 **Demo 站**（`s_demo` / `wk_demo_change_in_production`），不會建立正式站；正式上線需手動 **INSERT** 或 **UPDATE**。

| 欄位 | 說明 |
|------|------|
| `site_id` | 對應前端 `siteId` |
| `tenant_id` | 入庫事件的 tenant（Collector 以 DB 為準） |
| `write_key` | 對應前端 `writeKey`，**全表唯一**，8–64 字元 |
| `allowed_hosts` | JSON 字串陣列，例：`["pmatch.com.tw","www.pmatch.com.tw"]` |
| `is_active` | `1` 才接受 Collect；`0` 為停用 |
| `timezone` | 報表時區（IANA 名稱，例：`Asia/Taipei`、`UTC`）。日彙總（今日 PV、頁面/點擊 Top、訪客與留存）依此時區的日曆日切分；未設定時用 `MGA_DEFAULT_TIMEZONE`（預設 `Asia/Taipei`）。小時圖仍以 UTC 小時儲存、由 Dashboard 換算顯示 |

操作前確認所有 MGA 服務使用的 `MGA_DB_PATH` 一致（Collector 啟動 log 會印 DB 路徑）。修改後無需重啟 Collector 即可生效；建議改完以正式頁或 curl 測 `POST /v1/collect`（204 / 401 / 403；curl 需加 `-A "Mozilla/5.0"`，否則會被當成機器人略過）。

#### 新增正式站（INSERT）

```sql
INSERT INTO analytics_sites (site_id, tenant_id, name, write_key, allowed_hosts, is_active, timezone)
VALUES (
  's_prod',
  't_prod',
  'Pmatch 正式',
  'wk_你的正式金鑰',
  '["pmatch.com.tw","www.pmatch.com.tw"]',
  1,
  'Asia/Taipei'
);
```

前端 `init` 的 `siteId` / `writeKey` / `tenantId` 須與上列一致（入庫 `tenant_id` 仍以 DB 為準）。  
查報表時 Query API 需帶該 tenant 的報表 API key（`Authorization: Bearer rk_...`）與 `?site_id=s_prod`，見下方「報表 API 金鑰」。

#### 報表 API 金鑰（`analytics_api_keys`）

`/v1/reports/*` 與 `/v1/privacy/*` 一律需要報表 API key：tenant 由 key 決定（`x-tenant-id` 不再採用），`site_id` 必須屬於該 tenant，否則回 `404 site_not_found`。DB 只存 key 的 SHA-256 雜湊，明碼只在建立時顯示一次。

```bash
# 建立 key（印出一次，請存入密碼管理或 .env）
npm run apikey:create -- t_prod "Pmatch dashboard"
```

```sql
-- 停用 key（以 key 前 8 碼辨識）
UPDATE analytics_api_keys SET is_active = 0 WHERE key_prefix = 'rk_AbCdE';
```

`npm run dev` 時會自動建立 Demo key `rk_demo_change_in_production`（tenant `t_demo`），Dashboard 開發時預設使用它。正式環境必須建立新 key 並設定 `MGA_DASHBOARD_API_KEY`；若 DB 是從開發環境沿用、Demo key 仍啟用，query-api 會拒絕啟動，需先執行上方的停用 SQL（`key_prefix = 'rk_demo_'`）。Dashboard 在伺服器端帶 key 代理請求，key 不會送到瀏覽器。

#### 更新既有站（UPDATE）

沿用 `s_demo` 或更換 write key、網域、tenant 名稱：

```sql
UPDATE analytics_sites
SET
  write_key = 'wk_新的金鑰',
  tenant_id = 't_prod',
  name = '正式站',
  allowed_hosts = '["pmatch.com.tw","www.pmatch.com.tw"]'
WHERE site_id = 's_demo';
```

`write_key` 不可與其他列重複。僅補允許的 Origin hostname 時，可只更新 `allowed_hosts`；LAN 開發亦可 `MGA_DEMO_ALLOWED_HOSTS=網域1,網域2` 後執行 `npm run db:init`（**僅合併 `s_demo` 的 `allowed_hosts`**，不改 write key）。

#### 停用站點（不再接受 Collect）

```sql
UPDATE analytics_sites SET is_active = 0 WHERE site_id = 's_demo';
```

停用後該 `site_id` 的 Collect 回 **401**（`loadSite` 只載入 `is_active = 1`）。若要恢復：

```sql
UPDATE analytics_sites SET is_active = 1 WHERE site_id = 's_demo';
```

#### 驗證

```bash
# 需 sqlite3 CLI；Windows 可改用 DB Browser for SQLite
sqlite3 data/mga.db "SELECT site_id, tenant_id, write_key, allowed_hosts, is_active FROM analytics_sites;"
```

| Collect 結果 | 常見原因 |
|--------------|----------|
| **401** | `site_id` 不存在、`is_active = 0`、或 `write_key` 不符 |
| **403** | 頁面 hostname 不在 `allowed_hosts` |
| **204** | 成功 |

### 7. 檢查清單

1. `npm run build` 成功，`packages/sdk/dist/tracker.js` 存在
2. 五個程序皆在跑（至少 collector + writer + 寫入 API + query + dashboard）
3. Nginx TLS 與反代至 `7080` 正常
4. 正式頁 Network：`POST https://ga.pmatch.com.tw/v1/collect` → **204**
5. 內部 Dashboard 可開、數秒內有新事件

## 對接公司 MSSQL API

1. 執行 [sql/schema.sql](sql/schema.sql) 於 MSSQL。
2. 實作契約（見 PLAN）：
   - `POST /internal/analytics/events/batch`
   - `DELETE /internal/analytics/visitors/:visitorId`
3. 設定環境變數：

```env
MGA_MSSQL_API_URL=https://your-api/internal/analytics/events/batch
MGA_MSSQL_API_TOKEN=<service-token>
```

Mock API 行為可參考 [services/mock-mssql-api/src/index.ts](services/mock-mssql-api/src/index.ts)。

## 目錄

| 路徑 | 說明 |
|------|------|
| `packages/sdk` | 瀏覽器追蹤 SDK |
| `packages/shared` | Schema、佇列、DB 工具 |
| `services/collector` | 採集 API |
| `services/writer` | 佇列 → MSSQL API |
| `services/mock-mssql-api` | 本機模擬寫入 API |
| `services/query-api` | 報表查詢 |
| `apps/dashboard` | 儀表板 |
| `sql/schema.sql` | MSSQL DDL |

## 維運

### 清空資料庫、重新開始記錄

本機 Mock 環境的佇列、事件、彙總表都在 SQLite（預設 `data/mga.db`）。若要**刪除全部分析資料**並從零開始（保留/重建 Demo 站點設定）：

1. **先停止**所有 MGA 程序（`Ctrl+C` 結束 `npm run dev`，或停止 PM2 的 collector / writer / mock-mssql-api / query-api / dashboard）。程序仍佔用 DB 時刪除會失敗。
2. 在專案根目錄執行：

```bash
npm run db:reset
```

會刪除 `data/mga.db` 以及 WAL/SHM 附檔，接著等同執行 `npm run db:init`（建立 schema、種子 `s_demo`、合併 LAN `allowed_hosts`、reclaim 卡住佇列）。
3. **重新啟動**服務後再送事件：

```bash
npm run dev
```

手動做法（與 `db:reset` 相同，需先停服務）：

```bash
# Linux / macOS
rm -f data/mga.db data/mga.db-wal data/mga.db-shm
npm run db:init
```

```powershell
# Windows PowerShell
Remove-Item -Force -ErrorAction SilentlyContinue data/mga.db, data/mga.db-wal, data/mga.db-shm
npm run db:init
```

| 指令 | 用途 |
|------|------|
| `npm run db:reset` | **全部清空**後重建 DB（開發/測試用） |
| `npm run db:init` | 僅初始化或修補 schema / `allowed_hosts`（**不刪**既有事件） |
| `npm run maintenance:purge` | 手動執行一次 Writer 每日自動做的清理（過期 `event_raw`、訪客彙總、DLQ，截斷 WAL；非全清） |
| `npm run db:rebuild-aggregates` | 由 `event_raw` 重算日彙總（依站點時區）、小時彙總與訪客彙總（`visitors` / `daily_visitors`）；**修改站點 `timezone` 後**、從舊版升級後（含加入訪客彙總的版本）執行一次。需先停服務。Query API 啟動時若發現訪客彙總是空的但已有事件，會提示執行 |

若已對接**公司真實 MSSQL API**，本機 `db:reset` 只清 SQLite；遠端 `analytics.EventRaw` 與彙總表需依公司維運流程另行處理。

```bash
# 資料保留清理（EventRaw TTL，非全清）
npm run maintenance:purge

# 佇列 / 端到端診斷
npm run diag:queue
npm run diag:pipeline

# DB 初始化、LAN allowed_hosts、reclaim 卡住佇列（不刪既有資料）
npm run db:init

# DLQ 重放（需 x-admin-token；admin-dev-token 僅限 npm run dev，正式區用 MGA_ADMIN_TOKEN）
curl -X POST http://localhost:7100/v1/admin/dlq/replay -H "x-admin-token: admin-dev-token"

# GDPR 匯出 / 刪除 visitor（僅限該 key 所屬 tenant 的資料）
curl http://localhost:7100/v1/privacy/visitors/<visitor_id>/export -H "Authorization: Bearer rk_demo_change_in_production"
curl -X DELETE http://localhost:7100/v1/privacy/visitors/<visitor_id> -H "Authorization: Bearer rk_demo_change_in_production"

# 將舊版已存的完整 IP 匿名化（event_raw、佇列、DLQ；需先停服務）
npm run db:anonymize-ips
```

契約文件：[docs/api-contract.md](docs/api-contract.md)

## API 摘要

**Collect** `POST /v1/collect`

```json
{
  "site_id": "s_demo",
  "write_key": "wk_demo_change_in_production",
  "events": [{ "event_id": "...", "event_name": "page_view", ... }]
}
```

**Query**（Header `Authorization: Bearer <報表 API key>`；`/v1/reports/*` 的 `site_id` 必填且須屬於該 key 的 tenant）

- `GET /v1/sites` — 報表 API key 所屬 tenant 的站台清單（`site_id`、`name`、`timezone`、`is_active`），Dashboard 的站台選單用
- `GET /v1/reports/overview?site_id=s_demo`
- `GET /v1/reports/visitors?site_id=s_demo` — 不重複訪客、新/回訪客、滾動 7 天留存率（可選 `date=YYYY-MM-DD`）
- `GET /v1/reports/pages?site_id=s_demo`
- `GET /v1/reports/clicks?site_id=s_demo`
- `GET /v1/reports/sessions?site_id=s_demo&days=7` — 工作階段數、參與數／參與率、跳出率、每次工作階段瀏覽頁數、平均工作階段時長、平均互動時間（總計與每日）
- `GET /v1/reports/devices/daily?site_id=s_demo&days=30` — 每日各裝置（PC、Mac、iPhone、iPad、Android 手機、Android 平板、其他）的頁面瀏覽數（`days` 1–90，沒有資料的日期補 0）
- `GET /v1/reports/pages/devices?site_id=s_demo&date=YYYY-MM-DD&device=all` — 指定日期（預設今天）依**總停留時間**排名的前 20 頁，含瀏覽與平均停留；`device` 可為 `all`、`pc`、`mac`、`iphone`、`ipad`、`android_phone`、`android_tablet`、`other`；另回傳當天各裝置的瀏覽與停留合計
- `GET /v1/reports/logins/daily?site_id=s_demo&days=30` — 每日不重覆登入數（`identify` 過的不重複會員代碼）
- `GET /v1/reports/audience?site_id=s_demo&days=7` — 依**裝置類型、瀏覽器、作業系統、國家**分組的工作階段指標（一次回傳四組，各前 20 名）
- `GET /v1/reports/acquisition?site_id=s_demo&days=7&dimension=channel` — 依流量來源分組的工作階段指標；`dimension` 可為 `channel`、`source_medium`、`source`、`medium`、`campaign`、`landing_page`

**工作階段與流量來源的定義**

- **工作階段**：同一個 `session_id`（閒置 30 分鐘換新）。日期以工作階段開始時間的站點時區日期計。
- **參與工作階段**（同 GA4）：前景停留 ≥ 10 秒、瀏覽 ≥ 2 頁，或有點擊／自訂事件；**跳出率 = 100% − 參與率**。前景停留時間來自 SDK 的 `user_engagement` 事件（頁面切到背景或關閉時送出），舊版 SDK 無此事件時改以工作階段首末事件間隔 ≥ 10 秒判斷。
- **流量來源**：由工作階段**第一個事件**的網址與參照網址決定：`utm_source` / `utm_medium` / `utm_campaign` → 廣告點擊 ID（`gclid` → google / cpc，`msclkid` → bing / cpc）→ 參照網址（搜尋引擎 → organic、社群網站 → social、其他網站 → referral）→ `(direct) / (none)`。同站參照視為直接流量。管道（`channel`）比照 GA 預設管道分組：Direct、Organic Search、Paid Search、Organic Social、Paid Social、Email、Referral、Display、Affiliates、Paid Other、Unassigned。
- 從舊版升級後執行一次 `npm run db:rebuild-aggregates` 以建立既有事件的工作階段資料。
- **裝置／瀏覽器／作業系統**：Collector 依收到的 `User-Agent` Header 解析（`desktop` / `mobile` / `tablet`；可辨識 LINE、Facebook、Instagram 等 App 內建瀏覽器、Samsung Internet、iOS 上的 Chrome），覆蓋 SDK 送來的值；iPadOS 13+ 偽裝成 Mac，由 SDK 依觸控螢幕判斷為平板。**國家**取自受信任代理的 Geo Header（`CF-IPCountry` 等），沒有 CDN 時顯示 `(not set)`。皆以工作階段第一個事件為準。
- 各工作階段報表的 `users` = 不重複訪客數（不含未同意追蹤的 `anonymous`）。

**頁面層級指標**（`GET /v1/reports/pages` 每列）

| 欄位 | 定義 |
|------|------|
| `views` | 瀏覽數 |
| `entrances` | 以此頁為到達頁的工作階段數 |
| `exits` / `exit_rate_pct` | 最後一個頁面瀏覽在此頁的工作階段數；離開率 = 離開 ÷ 瀏覽 |
| `avg_engagement_time_sec` | 此頁前景停留總時間 ÷ 瀏覽（GA4「每次瀏覽平均互動時間」）；SPA 換頁時停留時間計入前一頁 |
| `scroll_25_pct` … `scroll_90_pct` | 捲到該深度的瀏覽比例 |

進入／離開依工作階段開始日落在查詢區間內計算；停留時間與捲動依事件發生日計算。舊版 SDK 沒有 `scroll` / 頁面歸屬的 `user_engagement`，這兩項會是 0。
