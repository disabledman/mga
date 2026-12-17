# MGA — 公司 MSSQL 寫入 API 契約

Writer 服務呼叫此 API；Analytics **不直連 MSSQL**。

## 認證

```
Authorization: Bearer <MGA_MSSQL_API_TOKEN>
```

## POST /internal/analytics/events/batch

批次寫入原始事件（建議 100～500 筆）。

**Request**

```json
{
  "batch_id": "uuid",
  "source": "mga-writer",
  "events": [
    {
      "event_id": "uuid",
      "tenant_id": "t_xxx",
      "site_id": "s_xxx",
      "event_name": "click",
      "event_time_utc": "2026-05-19T08:00:00.000Z",
      "session_id": "64-char-hex",
      "visitor_id": "64-char-hex",
      "page_path": "/checkout",
      "track_id": "checkout_btn",
      "country_code": "TW",
      "client_ip": "203.74.1.1",
      "properties_json": "{\"track_id\":\"checkout_btn\"}",
      "consent_granted": true
    }
  ]
}
```

**Response 200**

```json
{ "accepted": 10, "duplicates": 2, "batch_id": "uuid" }
```

| HTTP | Writer 行為 |
|------|-------------|
| 200/204 | ack 佇列 |
| 400 / 422 | 批次含壞資料：**對半拆批重送**，直到找出被拒的單筆事件，只有該筆進 DLQ（附 API 回應），其餘照常寫入 |
| 409 | 視為成功（冪等） |
| 408 / 429 / 5xx / 網路錯誤 | 退避後重試，`attempts + 1`；達 `MGA_WRITER_MAX_ATTEMPTS`（預設 5）才進 DLQ |
| 其他 4xx（401/403/404…） | 視為**設定錯誤**（token / URL）：資料留在佇列、不計 attempts、不進 DLQ，約 30 秒後再試並記錄錯誤 |

佇列中無法解析的資料（非 JSON、不符事件 schema）不會被丟棄，直接進 DLQ 並記錄原因（例如 `schema validation failed: event_id: Required`），可用 `GET /v1/admin/dlq` 查看、修正後 `POST /v1/admin/dlq/replay`。

### 選用欄位（Collector 伺服器端 enrich）

| 欄位 | 說明 |
|------|------|
| `country_code` | ISO 3166-1 alpha-2，由 Collector 從**受信任反向代理**（`MGA_TRUST_PROXY`）的 Geo Header 解析；客戶端 payload 的 `country` 一律忽略 |
| `user_agent` | Collector 實際收到的 `User-Agent` Header（截至 512 字元），覆蓋 payload 內的值 |
| `device_type` / `browser` / `os` | Collector 由上述 `User-Agent` 解析（`packages/shared/src/useragent.ts`），覆蓋 SDK 送來的值；僅 iPadOS（Mac UA + SDK 回報 tablet）採用 SDK 的提示 |
| `client_ip` | 來訪者 IP，依 Collector 的 `MGA_IP_MODE`：預設為**匿名化** IP（IPv4 `/24`，如 `203.74.1.0`；IPv6 `/48`，如 `2001:db8:abcd::`）；`none` 時不送；`full` 時為完整 IP。客戶端 payload 自帶的 `client_ip` 一律被覆蓋 |

Collector 支援的 Geo Header（優先順序）：`CF-IPCountry` → `X-Country-Code` → `X-Geo-Country`。無效值（如 `XX`、`T1`）會略過。

## POST /internal/analytics/events/dedupe-check（可選）

**Request:** `{ "event_ids": ["uuid", ...] }`  
**Response:** `{ "existing": ["uuid", ...] }`

## DELETE /internal/analytics/visitors/{visitorId}?tenant_id={tenantId}

GDPR：匿名化該 tenant 內此 visitor 的所有 `EventRaw`。**`tenant_id` 必填**（缺少回 400），只能影響該 tenant 的資料。

Mock 實作：`visitor_id` 換成隨機的 `deleted-<32 hex>`（不保留原 id 任何片段），並清空 `properties_json`、`client_ip`、`page_url`、`referrer`、`user_agent`；彙總表計數不變。

**Response:** `{ "anonymized": 42 }`

## GET /internal/analytics/visitors/{visitorId}/export?tenant_id={tenantId}

匯出該 tenant 內此 visitor 的事件。**`tenant_id` 必填**。

## POST /internal/analytics/aggregate/run（可選）

觸發日彙總；本專案 Mock API 於寫入時即時更新彙總表。

彙總時間規則（真實 API 需比照實作）：

- `DailyPageViews` / `DailyClicks` 的 `StatDate` 為**站點時區**（`analytics.Sites.TimeZone`）的當地日期，不是 UTC 日期。
- `HourlySiteStats.StatHour` 為 **UTC** 整點。
- `page_view` 且 `properties_json.link_click = true` 為舊版 SDK 的外連點擊，只寫入 `EventRaw`，**不計入** PV 彙總。

## 資料表

見 [sql/schema.sql](../sql/schema.sql)。

- `event_time_utc` 已由 Collector 修正裝置時鐘誤差（見 README「事件時間」），不會晚於 Collector 收到的時間，也不早於收到前 72 小時。
- `DailyPageViews` 的主鍵是 `(StatDate, TenantId, SiteId, PagePathHash)`；`PagePathHash` 是 SQL Server 自動計算的 `HASHBYTES('SHA2_256', PagePath)`（persisted），寫入端只需寫 `PagePath`，upsert 時以 hash 比對（範例見 schema.sql 註解）。舊版以 `PagePath` 為主鍵的資料庫請執行 [sql/migrations/001-daily-page-views-hash-key.sql](../sql/migrations/001-daily-page-views-hash-key.sql)。
- `DailyClicks.TrackId` 上限 128 字元；由 `link_url` 組成的 `link:<url>` 需截斷至 128。
- 工作階段與流量來源報表讀 `Sessions`，寫入每筆事件時需同步維護（含 `anonymous`）：合併規則、參與判定與來源分類見 schema.sql 註解及 `packages/shared/src/sessions.ts`、`attribution.ts`（真實 API 需比照）。`user_engagement` 事件的 `properties_json.engagement_time_msec` 累加到 `EngagementMs`（單筆上限 30 分鐘），不計入 PV／點擊。`ExitPath` = 該工作階段時間最晚的 `page_view` 的路徑（`LastPageViewUtc` 較晚時才取代）。`DeviceType` / `Browser` / `Os` / `CountryCode` 與 `Source` 相同，取工作階段最早事件的值。
- `DailyPageViews` 另需累加：`user_engagement` 的 `engagement_time_msec` 到該事件 `page_path` 的 `EngagementMs`；`scroll` 事件依 `properties_json.percent_scrolled`（25 / 50 / 75 / 90）累加到 `Scroll25` … `Scroll90`。兩者都不計入 `ViewCount`。
- 訪客報表讀 `Visitors` / `DailyVisitors`，寫入每筆事件時需同步維護（`VisitorId = 'anonymous'` 除外）：`Visitors` 以 `MIN` / `MAX` 更新 `FirstSeenUtc` / `LastSeenUtc`（事件可能晚到、順序不定）；`DailyVisitors` 以站點時區的 `StatDate` 不存在才插入。GDPR 匿名化 visitor 時，這兩張表的 `VisitorId` 要一併改成新的匿名 id；保留期清理時刪除 `StatDate` / `LastSeenUtc` 早於期限的列。
- 統計頁讀 `DailyPageDevices` / `DailyLogins`，寫入每筆事件時需同步維護：`DailyPageDevices` 與 `DailyPageViews` 相同的貢獻（`page_view` 加 `ViewCount`、`user_engagement` 加 `EngagementMs`），但以事件的 `DeviceType` + `Os` 為鍵分開累加；`DailyLogins` 在事件的 `properties_json.identified_user_hash`（SDK `identify` 後、且使用者已同意追蹤的事件才帶上，裁切至 64 字元）有值時，以站點時區的 `StatDate` 不存在才插入。GDPR 匿名化 visitor 時，該 visitor 事件中出現過的 `identified_user_hash` 在 `DailyLogins` 的 `UserHash` 要換成新的匿名 id；保留期清理時刪除 `StatDate` 早於期限的 `DailyLogins` 列（`DailyPageDevices` 不含個人資料，與 `DailyPageViews` 一樣保留）。

JSON Schema：[schemas/event.schema.json](../schemas/event.schema.json)、[schemas/mssql-batch.schema.json](../schemas/mssql-batch.schema.json)。
