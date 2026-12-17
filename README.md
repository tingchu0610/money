# Maneki Neko

手機優先的個人記帳 PWA。前端是一個沒有框架、沒有 build step 的靜態網站（GitHub Pages），資料存在**使用者自己的 Google 雲端硬碟**裡的一份 Google 試算表。

線上版：https://money.doublebearstudio.com

## v85 美股自動查價

正式站所有已登入的使用者都能輸入美股代號取得最近可用的日收盤價。無須另外連結行情帳號，也不需要由使用者提供 API 金鑰。

- 來源為 [post-no-preference/stocks](https://www.dolthub.com/repositories/post-no-preference/stocks)。擷取 US 代號與日收盤價，轉成依日期查價的格式。選材與編排依 [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)。展示時提供出處和授權連結，帳本資料與公開報價分開。
- 每 15 分鐘的既有排程會先檢查是否需要補價。通常台灣時間 13:45 起檢查前一美國交易日，週五美股在台灣週六檢查。查價時只讀行情快取，不把使用者的搜尋、持股、個資或帳本送到 DoltHub。分開查詢整批筆數和報價，核對回傳數量、代號及價格，合格才公布日期索引。來源延遲時沿用已取得的有效價格與日期。
- 美股只提供日收盤價，僅供估值，可能延遲、改正或缺漏。公開資料集的授權不保證第三方權利或服務可用性。使用時請保留出處、改動說明和授權連結。
- 離線測試可執行 `node --test tests/dolt85.cjs tests/dolt-schedule85.cjs`、`node tests/dolt-ui85.cjs`。後者需要 Playwright 與 Chrome。

## v84 股票查價

- 在「股票與 ETF → 逐檔輸入」輸入代號，選取前即可查看單價、幣別與報價日期。搜尋不要求使用者操作授權，亦不會寫入持股。首次查無價格時顯示缺價，不用零元估算。
- 搜尋會忽略舊代號與舊盤點日的回應。短暫連線中斷時自動重試，若仍無法更新，當次視窗內相同帳本、日期及代號的有效舊價會標示「沿用」。
- 每檔台幣金額以股數 × 原幣單價 × 匯率計算，先四捨五入至分再合計。正式估值仍由伺服器核對。搜尋結果採用盤點時點已公布的價格，不是盤中即時報價。

## v83 正式版

- 「查看變更」會比對這台裝置最後一次成功同步時，由伺服器核對的帳本資料。確認採用或還原前，會在使用者的雲端硬碟建立私人還原點，核對所有分頁內容，再驗證帳本與預覽是否仍然相符。刪除的交易還原到紀錄表末尾。按「重新檢查」才恢復同步及補傳草稿。
- 僅提供可安全判定的操作。預覽有效 5 分鐘。沒有上次同步資料、憑證過期、刪除整個分頁、欄位含公式、資料量過大或無法識別列時，請先查 Google 試算表版本記錄。改帳戶結構或持股版本時，請用 App 操作。
- 開啟每月備份時先核對本月副本。每月 1 日台灣時間凌晨 3 點建立備份，若當月尚未成功，2 日到 7 日每天重試。只輪替同一帳本、由此版程式建立的最近 12 份月備份。操作前還原點與既有舊備份不受輪替影響。
- 新副本先建立空白試算表並檢查只有擁有者可讀寫，才開始逐頁複製。再次檢查副本權限和全部儲存格與公式後才命名為正式備份。未完成的檔案可能顯示為「Maneki Neko 建立中」。副本不含來源檔版本記錄、離線草稿、綁定的指令碼或原始分享權限。
- 每個工作日台北時間 14:07、14:37、15:37、16:37、20:37，GitHub Actions 會核對櫃買中心 CSV 和 API，僅在日期為當日且資料一致時更新 market-tpex 分支。時間可能因執行佇列延遲。此分支只有政府開放行情，與使用者帳本分開。

## v82 帳本升級

- 股票入口在「帳戶 → 餘額 → 股票與 ETF」。總市值由使用者更新，逐檔模式會在同步時補估值。信用卡與貸款均填欠款正數，信用卡溢繳可另行切換。既有帳本金額符號不變。
- 上市、上櫃盤後採用證交所與櫃買中心的 OpenAPI 和政府開放資料 CSV。上櫃兩條直連都無法更新時，會查本專案驗證過的官方行情副本。若仍無有效新價，保留前次價格及日期。
- 缺價時可手填美元價格。舊版私人 TGMCharts 授權不跨環境搬移。
- 只有能辨識為舊格式的帳本可補新分頁。已綁定分頁遺失時請先由 Google 試算表版本記錄核對，不應直接用空頁取代。請勿混用舊 Apps Script 和 Google 同步。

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
- **試算表就是資料庫**。一般分頁包含 `紀錄`、`預算`（帳戶）、`分類`、`固定收支`、`匯率`（GOOGLEFINANCE）、`分帳`、`旅伴`。可以在表裡查看、改交易備註、調整外觀，或新增符合欄位規則、未填 ID 的交易。請在 App 內修改帳戶、已入帳金額、持股和交割。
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
| `POST /api` `{session, action, …}` | `me`、`create`、`use`、`token`、`list`、`batch`、`backup`、`quickReset`、`logout`、`forget`；股票：`usLinkStart`、`usLinkCheck {ticket}`、`usUnlink`、`stockSearch {q}`、`stockQuotes {ids, at}`、`stockValue {holdings, at}`（試算，和儲存同一套規則）（`batch` 的 op：`stockSave`、`stockAdjDelete`、`stockAdjRename`）；共享旅行：`tripShare`、`tripPeek`、`tripJoin`、`tripLeave`（op 帶 `trip` 欄位就寫進那趟的共享分帳表） |
| `POST /quick/<代碼>` `{amount, merchant, card}` 或 `{text}` | iPhone 捷徑自動記帳，記成「待確認」 |
| Cron `0 19 * * *` | 每月 1 號替開啟備份的使用者複製一份試算表，保留 12 份 |
| Cron `*/15 * * * *` | 台股 14:00 後讀取當日開盤及收盤，至 17:00 每整點檢查更正。央行匯率自 16:30 開始更新。美股自隔天台灣時間 13:45 左右檢查，含週六。 |

### 股票與 ETF

- 試算表分頁：`股票版本`（每次儲存一列，手填／逐檔／封存）、`持股明細`（逐檔的股數，每一版各自保存）、`估值歷史`（逐檔在每個開盤、收盤、匯率時點的台幣市值，同步時由伺服器補寫）、`股票異動`（拆分、交割調整；更正時標「更正」不刪除）。使用者自己已經有同名分頁時，改用「（Maneki Neko）」結尾的名稱，不碰原本的分頁。
- 行情快取使用 KV。`px:d:<市場>:<日期>`、`px:days:<市場>` 保存全市場日檔與日期索引，`px:w` 快取追蹤代號近 260 個交易日的行情。`px:meta:<市場>:<日期>` 標記是否完整，`px:rev` 記錄更正，`fx:hist` 存匯率。DoltHub 的 `dolt85:US:index` 指向驗證通過的日檔，索引保留最近 260 個有資料的交易日。舊 `us:` 私人報價不會用於其他帳戶。
- 股票版本、明細和異動會一起新增。更正會保留原始記錄。帳本更新使用 Google Sheets 的專案層級開發人員中繼資料，在同一次 `batchUpdate` 檢查與更新版本。不同裝置同時儲存時，已失效的股票版本會回報 `stock_conflict` 並保留草稿。
- 每次同步會補估值歷史，包含版本起點、最近 3 天、缺值及更正。每次最多讀 60 份補價日檔、回寫 400 列。沒有完整行情時會保留先前的完整估值。手動價從盤點時點生效。美元優先用當時 10 天內的央行匯率，缺少時使用該版本已確認的匯率或當天的帳本匯率。
- 改帳戶「目前餘額」：有紀錄的帳戶記一筆今天的「餘額調整」收入或支出（過去不動）；沒有紀錄的新帳戶直接設起始金額。生效時間用交易所當地的開盤、收盤時間（美股含夏令時間、提早收盤）。
- 上市使用 TWSE `STOCK_DAY_ALL`，上櫃使用 TPEx `tpex_mainboard_quotes`，美元匯率使用中央銀行 `FTDOpenData_Day`。可用 `TWSE_URL`、`TPEX_URL`、`CBC_FX_URL` 指定來源。首次搜尋或查價時，缺少的資料會先嘗試載入。

### v80 試算表防護

Google 版第一次連線時，會在 7 個一般分頁的標題列和 4 個股票分頁加上編輯警告。原有保護和自訂分頁保留。這項提醒允許本人繼續編輯，沒有改變檔案分享權限。

同步會檢查分頁識別碼、欄位、日期、金額、股數、幣別和版本關聯。第一次成功核對時，Worker 將帳戶核心資料、既有交易的金額與識別欄位、4 個股票分頁的筆數和摘要存入該表的 PROJECT 版本資料。後續每次 App 儲存都在同一批次更新資料和摘要，不在 KV 複製帳目。每日匯率變化、備註與外觀不觸發暫停。第一次建立摘要前就消失的整列資料可能無從辨識。

發現異常時，App 暫停自動同步，顯示上次成功核對的時間和金額。新記錄保留在原裝置、原帳號和原帳本的待傳清單。用「查看試算表」檢查有問題的分頁，可從 Google 版本記錄複製舊版比對，確認其他新交易都保留後再還原誤改處。回到 App 按「重新檢查」。核對通過才以原本的操作編號補傳。未上傳前請勿清除網站資料。

此保護用於減少誤改。請避免在 App 同步的同一瞬間編輯相同的儲存格，Google 手動編輯不會取得 App 的寫入鎖。先在測試專案驗證，部署時前後端應搭配同一版本。

### 測試與啟用

1. 部署 `worker/worker.js` 到測試 Worker，綁定獨立 KV `LEDGER`。沿用既有 Google OAuth 設定方式，填入 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`（Secret）、`ENC_KEY`（32 bytes base64，Secret）、`APP_ORIGIN` 和 `REDIRECT_URI`。測試站的 `config.js` 要指向同一台測試 Worker。用空白測試帳本，避免新舊 Worker 同時寫入同一帳本。完整流程見 `publish.html`。
2. 保留每月備份排程，另加行情排程 `*/15 * * * *`。台股及匯率不用金鑰。只填總市值不會查價，逐檔才會自動更新。
3. `APP_ORIGIN=https://money.doublebearstudio.com` 且未另設 `DOLT_US` 時，正式站預設使用 DoltHub。其他站可明確設定 `DOLT_US=daily`，相容測試設定 `stage-v85`。以 Worker 的變數為準，不接受用戶端指定來源。啟用時不使用 TGMCharts 或 Massive 金鑰。
4. 首次排程在空快取抓取最近已公布的完整收盤日。待快取就緒，以 `2330`、`0050`、`6488`、`AAPL` 和 `VOO` 核對收盤日、股數、匯率和估值。首次使用無法重建全部歷史行情。只儲存總市值時不進行逐檔估值。
5. 緊急停用 DoltHub 可設 `DOLT_US=off`。若有設定舊私人行情服務，會回到原有的權限與來源設定。請保留新版對含 `$` 的美股代號支援，以免舊版檢核阻擋新持股。

舊的私人行情金鑰不會因升級而撤銷，可在 [TGMCharts](https://tgmcharts.com/developers/keys) 管理。勿將私人行情發給一般使用者，亦勿把金鑰放入網站或 Git。

### v80 同步與估值驗收

- 保留舊版裝置的未傳紀錄。遇到帳戶消失或幣別已改的情形，請核對「待確認」草稿中的收付帳戶。舊手機無法處理這類草稿時會保留整批待傳資料。
- 升級前後比對原有分頁與淨資產。初始化會一併建立股票分頁和標題。已綁定的股票分頁若被替換或更改標題，請先核對試算表。
- 外幣帳戶缺少匯率時，會提示沿用同帳本上次取得的匯率或暫停合計。逐檔行情只顯示實際報價日期，收盤後若來源未更新，仍會保留前次收盤價。
- 有完整 Git 歷史時可另執行 `node tests/upgrade-v72.cjs`，用實際 v72 程式產生舊裝置的待傳操作，驗證改名、離線重送、初始化重試和匯率缺失。

## 本機開發

沒有 build。在這個資料夾跑任何靜態伺服器，例如 `python3 -m http.server 8765`，打開 http://localhost:8765 。`config.js` 要填好登入伺服器和 Google 的公開設定；本機測試可以把 `api` 指向本機跑的 Worker。

### 驗證

在專案根目錄用 Node.js 22 或更新版本執行。瀏覽器測試需要 Playwright 和 Chrome，測試帳本與美股授權都是模擬資料。最後一個指令會連線到證交所、櫃買中心與央行，不會寫入 Google 試算表。

```sh
node --test tests/worker-ledger.cjs tests/us-quotes.cjs tests/fx-round84.cjs
node tests/guard-ui.cjs
node tests/quotes.cjs
node tests/stock-panel.cjs
node tests/us-search84.cjs
node tests/sync-drafts.cjs
node tests/live-tw.cjs
```

## 授權

目前未指定授權條款；要拿去用或改，先問作者。
