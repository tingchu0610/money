# Maneki Neko

手機優先的個人記帳 PWA。前端是一個沒有框架、沒有 build step 的靜態網站（GitHub Pages），資料存在**使用者自己的 Google 雲端硬碟**裡的一份 Google 試算表。

線上版：https://money.doublebearstudio.com

## 架構

```
iPhone / 瀏覽器（PWA）
  index.html ── 本機狀態（localStorage）＋離線佇列（outbox）
      │  POST JSON（text/plain，免 CORS preflight）
      ▼
  登入伺服器：Cloudflare Worker（worker/worker.js）
      │  Google OAuth（drive.file）＋ Sheets API／Drive API
      ▼
  使用者自己的 Google 試算表「Maneki Neko」
```


### 設計重點
- **資料不經手開發者**：只要求 `drive.file`（非敏感範圍），App 只碰得到自己建立、或使用者用 Google Picker 選給它的檔案。Worker 的 KV 只存 Google 帳戶 ID、email、AES-GCM 加密的 refresh token、試算表 ID、備份設定；不存帳目內容。
- **共享旅行**：發起人把一趟旅行的分帳搬到自己雲端硬碟的另一份表，邀請連結 `#join=<代碼>`。旅伴用自己的 Google 帳戶加入後，伺服器確認成員身分、用發起人的授權讀寫那份表，所以旅伴不需要那份檔案的 drive.file 權限。表裡存真名，回給每個人時把他自己換成「我」，App 端的分帳程式碼不用分兩套。
- **離線優先**：每個修改都是一個 op（`upsert`、`delete`、`account`、`split`…）先進 outbox，畫面用「伺服器快照＋未送出的 ops」即時算出（`applyOps`），連上網路後批次送出（`action:'batch'`），伺服器回傳新快照。
- **試算表就是資料庫**：分頁 `紀錄`、`預算`（帳戶）、`分類`、`固定收支`、`匯率`（GOOGLEFINANCE）、`分帳`、`旅伴`。使用者可以直接在試算表裡看、改、手動加列。
- **衍生資料在前端算**：餘額、信用卡本期／未出帳、貸款本金利息拆分、固定收支補記、統計、分帳結清建議都在 `index.html` 裡計算；固定收支和貸款用確定性的 id（例如 `r_<規則>_<YYYYMM>`），重複執行不會記兩次。
- **iPhone 主畫面 App 的登入**：OAuth 可能在 Safari 完成而不是回到 PWA，所以 App 帶一個隨機 `state`，在 `auth.html` 換完 token 後，Worker 把 session 暫存在這個 nonce 底下，PWA 輪詢 `/auth/poll` 取回。

## 檔案

| 檔案 | 內容 |
|---|---|
| `index.html` | 整個 App（HTML＋CSS＋JS 在同一個檔案） |
| `sw.js` | Service worker：頁面走網路優先、其他走快取；`VERSION` 要和 `index.html` 的 `<meta name="build">` 一致，App 回到前景時發現新 build 會自動重新載入 |
| `config.js` | 公開設定：Worker 網址、OAuth client ID、Picker API key、專案編號 |
| `auth.html` | OAuth 回來的頁面，把授權碼交給 Worker |
| `worker/worker.js` | 登入伺服器（Cloudflare Worker，ES module，無相依套件） |
| `publish.html` | 發布者設定 Google Cloud＋Cloudflare 的步驟 |
| `shortcuts.html` | 使用者教學：iPhone 捷徑自動記帳 |
| `privacy.html`、`terms.html`、`about.html` | Google OAuth 發布需要的頁面 |

## Worker API

| 路徑 | 說明 |
|---|---|
| `POST /auth/exchange` `{code, state}` | 換 Google token，回傳 session |
| `GET /auth/poll?n=<state>` | PWA 輪詢登入結果（一次性） |
| `POST /api` `{session, action, …}` | `me`、`create`、`use`、`token`、`list`、`batch`、`backup`、`quickReset`、`logout`、`forget`；股票：`stockSearch {q}`、`stockQuotes {ids, at}`、`stockValue {holdings, at}`（試算，和儲存同一套規則）（`batch` 的 op：`stockSave`、`stockAdjDelete`、`stockAdjRename`）；共享旅行：`tripShare`、`tripPeek`、`tripJoin`、`tripLeave`（op 帶 `trip` 欄位就寫進那趟的共享分帳表） |
| `POST /quick/<代碼>` `{amount, merchant, card}` 或 `{text}` | iPhone 捷徑自動記帳，記成「待確認」 |
| Cron `0 19 * * *` | 每月 1 號替開啟備份的使用者複製一份試算表，保留 12 份 |
| Cron `*/15 * * * *` | 行情：台股（上市、上櫃）台北時間平日 14:00 後、央行美元匯率 16:30 後、美股（有金鑰才抓）紐約 20:15 後（免費方案當天資料這時才有）；每天每個市場只存一次，沒到時間或已經有資料就什麼都不做 |

### 股票與 ETF

- 試算表分頁：`股票版本`（每次儲存一列，手填／逐檔／封存）、`持股明細`（逐檔的股數，每一版各自保存）、`估值歷史`（逐檔在每個開盤、收盤、匯率時點的台幣市值，同步時由伺服器補寫）、`股票異動`（拆分、交割調整；更正時標「更正」不刪除）。使用者自己已經有同名分頁時，改用「（Maneki Neko）」結尾的名稱，不碰原本的分頁。
- 行情存在 KV：`px:d:<TW|TWO|US>:<日期>`（當天全部代號的開盤、收盤，給搜尋和新加入的代號用）、`px:days:<市場>`、`px:w`（有人持有的代號各自最近 80 個交易日的開盤、收盤，估值只讀這一份）、`px:meta`（各來源的市場日期和取得時間）、`fx:hist`、`px:log`。
- 股票分頁只往下新增（`appendCells`，同一次儲存的版本、明細、異動一起寫），不整頁覆寫。版本是一條鏈：照寫入先後，上一版ID 必須是當時最後一版才算數，兩台同時存只有先寫進去的有效，另一台收到 `stock_conflict` 並保留草稿。更正是另寫一列「更正」，不刪原列。
- 估值歷史：每次同步重算最近一段（上次寫到的前 3 天、最多 60 天、加上還是待補的點和版本本身的時點），行情晚到或更正時改同一列。手動價從盤點時點起生效；美元匯率用 10 天內的央行收盤匯率，沒有時只有「今天」的估值可以用帳本匯率。
- 改帳戶「目前餘額」：有紀錄的帳戶記一筆今天的「餘額調整」收入或支出（過去不動）；沒有紀錄的新帳戶直接設起始金額。生效時間用交易所當地的開盤、收盤時間（美股含夏令時間、提早收盤）。
- 來源：TWSE OpenAPI `STOCK_DAY_ALL`、TPEx OpenAPI `tpex_mainboard_daily_close_quotes`、中央銀行 `FTDOpenData_Day`（都免費、政府資料開放授權）；美股 Massive grouped daily＋ticker 搜尋（Secret `MASSIVE_KEY`）。網址可以用環境變數 `TWSE_URL`、`TPEX_URL`、`CBC_FX_URL`、`MASSIVE_BASE` 換掉。

需要的設定：`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`（secret）、`ENC_KEY`（secret，32 bytes base64）、`APP_ORIGIN`、`REDIRECT_URI`，KV 綁定 `LEDGER`。美股行情另外要 `MASSIVE_KEY`（secret，選用）。步驟見 `publish.html`。

## 本機開發

沒有 build。在這個資料夾跑任何靜態伺服器，例如 `python3 -m http.server 8765`，打開 http://localhost:8765 。`config.js` 要填好登入伺服器和 Google 的公開設定；本機測試可以把 `api` 指向本機跑的 Worker。

## 授權

目前未指定授權條款；要拿去用或改，先問作者。
