# MGA 部署說明（Windows，離線部署包）

這份說明適用於 `npm run release` 產生的部署包 `mga-<版本>-<commit>.zip`。部署包已經包含所有程式和套件（含 PM2），**目標機器不需要連外網，也不需要執行 `npm install` 或 `npm run build`**。

## 需要的環境

- Windows Server 2019 以上或 Windows 10 / 11
- Node.js 24 以上：離線安裝檔 `node-v24.x.x-x64.msi` 可先在別台電腦從 nodejs.org 下載後帶過去
- 對外開放的連接埠：7080（Collector，網站使用者的瀏覽器會連這裡）；要從別台電腦看報表，再開 7808（Dashboard）

## 建議的資料夾配置

| 路徑 | 內容 | 更新版本時 |
|---|---|---|
| `C:\mga\app` | 部署包解開後的內容 | 整個換掉，只留下 `.env` |
| `C:\mga\data` | 資料庫 `mga.db` | 保留 |

資料庫放在程式資料夾之外，更新版本時就不必搬動資料。

## 第一次安裝

以系統管理員身分開啟 PowerShell，以下指令都在 `C:\mga\app` 執行。

1. **解壓縮**到 `C:\mga\app`（zip 解開就是程式檔案，不會多一層資料夾）：
   ```powershell
   Expand-Archive .\mga-<版本>-<commit>.zip C:\mga\app
   cd C:\mga\app
   Get-ChildItem
   ```
   應該看到 `.env.example`、`ecosystem.config.cjs`、`pm2.cmd`、`package.json` 等檔案。如果只看到一個 `mga-…` 資料夾，表示用的是舊版部署包，請進入那個資料夾操作，或把裡面的內容移到 `C:\mga\app`。
2. **建立設定檔**：
   ```powershell
   Copy-Item .env.example .env
   notepad .env
   ```
   至少修改下列項目：

   | 變數 | 值 |
   |---|---|
   | `MGA_DB_PATH` | `C:/mga/data/mga.db` |
   | `MGA_MSSQL_API_TOKEN` | 至少 16 字元的隨機字串。這是 MGA 服務之間的通行碼，不是 MSSQL 的密碼；使用 SQLite 也必填 |
   | `MGA_ADMIN_TOKEN` | 至少 24 字元的隨機字串 |
   | `MGA_DASHBOARD_HOST` | `0.0.0.0`（只在本機看報表就維持 `127.0.0.1`） |

   產生隨機字串：
   ```powershell
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   ```

   如果網站是用網域名稱開啟（不是內網 IP），在 `.env` 加上允許的網域，多個用逗號分隔：
   ```
   MGA_DEMO_ALLOWED_HOSTS=test.pmatch.local
   ```
   demo 站台 `s_demo` 預設已允許 `192.168.*`、`10.*`、`172.*` 和本機的 IP。

3. **建立資料庫**：
   ```powershell
   npm run db:init
   ```

4. **建立報表金鑰**：金鑰只會顯示一次，把它填進 `.env` 的 `MGA_DASHBOARD_API_KEY`。
   ```powershell
   npm run apikey:create -- t_demo dashboard
   ```

5. **啟動服務**：使用部署包附的 `pm2.cmd`，不需要另外安裝 PM2。
   ```powershell
   .\pm2.cmd start ecosystem.config.cjs
   .\pm2.cmd save
   .\pm2.cmd list
   ```
   `list` 應該看到 `mga-collector`、`mga-writer`、`mga-mssql`、`mga-query`、`mga-dashboard` 都是 `online`。

6. **開防火牆**：
   ```powershell
   New-NetFirewallRule -DisplayName "MGA Collector" -Direction Inbound -Protocol TCP -LocalPort 7080 -Action Allow
   New-NetFirewallRule -DisplayName "MGA Dashboard" -Direction Inbound -Protocol TCP -LocalPort 7808 -Action Allow
   ```

7. **開機自動啟動**：PM2 在 Windows 沒有 `pm2 startup`，改用工作排程器在開機時執行 `pm2 resurrect`。帳號要和步驟 5 執行 `pm2 save` 的是同一個，因為 PM2 把服務清單存在該帳號的 `%USERPROFILE%\.pm2`。
   ```powershell
   $action  = New-ScheduledTaskAction -Execute "C:\mga\app\pm2.cmd" -Argument "resurrect" -WorkingDirectory "C:\mga\app"
   $trigger = New-ScheduledTaskTrigger -AtStartup
   Register-ScheduledTask -TaskName "MGA PM2" -Action $action -Trigger $trigger -User $env:USERNAME -Password (Read-Host "Windows 密碼") -RunLevel Highest
   ```

## 檢查

- 在別台電腦的瀏覽器打開 `http://<這台主機>:7080/sdk/tracker.js`，看得到 JavaScript 就表示 Collector 正常、防火牆已開。
- 在網站瀏覽幾頁，幾秒後打開 `http://<這台主機>:7808`，報表應該會出現資料。
- 服務有問題時看紀錄：`.\pm2.cmd logs`，或只看一個服務：`.\pm2.cmd logs mga-collector`。

## 更新版本

```powershell
cd C:\mga\app
.\pm2.cmd stop ecosystem.config.cjs
```

把 `C:\mga\app` 裡除了 `.env` 以外的檔案刪掉，換成新部署包的內容，然後：

```powershell
npm run db:init
.\pm2.cmd restart ecosystem.config.cjs
.\pm2.cmd save
```

`db:init` 會套用新版本需要的資料庫變更，已有的資料不會被清除。

## 常用指令

| 指令 | 用途 |
|---|---|
| `.\pm2.cmd list` | 看服務狀態 |
| `.\pm2.cmd restart ecosystem.config.cjs` | 改完 `.env` 後套用 |
| `.\pm2.cmd logs` | 看即時紀錄 |
| `npm run apikey:create -- <tenant_id> <名稱>` | 新增報表金鑰 |
| `npm run maintenance:purge` | 手動清除過期資料（服務預設每 24 小時自動清一次） |
| `npm run db:reset` | **清空所有分析資料**並重建資料庫，要先停止服務 |

## 注意

- PM2 的紀錄檔在 `%USERPROFILE%\.pm2\logs`，不會自動輪替。離線環境無法安裝 `pm2-logrotate`，請定期清理，或執行 `.\pm2.cmd flush` 清空。
- 部署包裡的 `s_demo` 站台和 `wk_demo_change_in_production` 金鑰是公開的示範值，只適合測試環境。
