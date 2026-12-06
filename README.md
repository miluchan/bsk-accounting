# 藍天產險 財會系統（bsk-accounting）

獨立的財會作業系統，與住火系統共用同一個 Neon 資料庫。從產險系統功能選單「財會作業」進入（限公司業代）。

第一階段功能：傳票開立 → 過帳 → 作廢／沖正 → 月結 → 科目餘額表 → 子帳（應收保費、應付賠款）。

## 一、部署（Vercel，TTCHAN 帳號）

1. GitHub 建新 repo（例 `bsk-accounting`），上傳本資料夾全部檔案（`test/support` 可不傳）
2. Vercel → Add New → Project → 選這個 repo → Deploy（不需設定 Build 指令）
3. **連資料庫**：Vercel → Storage → 住火用的那個 Neon 資料庫 → Connect Project → 選 bsk-accounting
   （會自動加 `DATABASE_URL`；**不要**建新資料庫）
4. **環境變數**（Settings → Environment Variables）
   | 名稱 | 值 |
   |---|---|
   | `SESSION_SECRET` | 自訂一串亂碼（本系統登入 Cookie 簽章） |
   | `PORTAL_URL` | 選填，預設 `https://fire-eq-quote-sigma.vercel.app` |
5. Redeploy，然後瀏覽器開一次 `https://（本系統網址）/api/init`，看到「財會資料表已更新」即可
6. 住火系統 `public/menu.html` 的「財會作業」網址改成本系統實際網址

> 住火系統要先部署 v2.11 以上（選單多「財會作業」、移除舊的帳款檔查詢／傳票開立）。

## 二、登入

- 選單帶 `?sso=憑證` → 本系統向產險系統 `/api/auth?verify=` 驗證 → 限公司業代（E）→ 發本系統 Cookie（12 小時）
- 直接開網址或逾時 → 導回產險系統登入頁
- 「返回選單」「登出」回產險系統選單

## 三、作業流程與規則

| 作業 | 說明 |
|---|---|
| 傳票開立 | 依日期區間：出單立帳（出單日）、收費沖銷（收費日，收入傳票）、理賠結案（結案日）。已開立的不重開。來源日期所在月份已結帳 → 改用今天開立，摘要註明原日期 |
| 過帳 | 已開立 → 已過帳；可勾選或整個區間。**只有已過帳的傳票列入科目餘額表與子帳** |
| 作廢 | 只限「已開立」（未過帳）；來源帳款放回待開立（清除帳款檔 iacc／ircv_acc、理賠帳款檔 iacc、銀存傳票號碼） |
| 沖正 | 只限「已過帳」；開一張今天的沖正傳票（借貸對調，待過帳），原傳票改「已沖正」，來源帳款放回待開立，可重新開立正確傳票 |
| 月結 | 每月一次。條件：該月傳票全部過帳、沒有待開立帳款、前面月份都已結帳、借貸平衡。**結帳後不可解鎖**，該月不能再開立／過帳／作廢，更正一律開下月沖正傳票 |
| 科目餘額表 | 月份：期初、本期借貸、期末（借貸分欄），可勾「含未過帳」試算；匯出 CSV、列印 |
| 子帳 | 應收保費 1151（依保單號碼，帳齡 0-30／31-60／61-90／90 天以上）、應付保險賠款 2141（依賠款號碼）；與總帳餘額核對 |
| 帳務查詢 | 帳款檔、暫收保費、銀行存款明細、理賠帳款 |

- 期初餘額從 0 開始（新系統）
- 傳票狀態：已開立、已過帳、已作廢、已沖正
- 傳票號碼沿用 `V＋民國年月日＋4 碼`（與住火系統共用序號表）

## 四、資料表

既有資料表（帳款檔、傳票、科目、銀存、暫收、理賠帳款）由住火系統 `/api/init` 建立；本系統 `/api/init` 只新增：

- `gl_voucher` 欄位：`created_by`、`posted_at`、`posted_by`、`voided_at`、`void_reason`、`reversal_of`（沖正傳票→原傳票）、`reversed_by`（原傳票→沖正傳票）
- `gl_period`：已結帳月份（period `YYYY-MM`、結帳借貸合計、結帳人／時間）

## 五、API

| 方法 | 路徑 | 說明 |
|---|---|---|
| POST | `/api/auth` | `{action:'sso', token}` 選單憑證登入；`{action:'logout'}` |
| GET | `/api/auth?me=1` | 目前登入者 |
| GET | `/api/acct?op=preview\|vouchers\|voucher\|periods\|trial\|sub\|ledger\|suspense\|bank\|claims` | 查詢 |
| POST | `/api/acct` | `{op:'create'\|'post'\|'void'\|'reverse'\|'close', …}` |
| GET | `/api/init` | 新增財會資料表／欄位（可重複執行） |

日期參數用民國 7 碼（1151206），月份用民國 5 碼（11512）。

## 六、本機開發與測試

```bash
npm install
npm run dev          # http://localhost:3000（.env 放 DATABASE_URL、SESSION_SECRET）
npm test             # 單元測試（不需資料庫）
npm run test:db      # 整合測試：本機 PostgreSQL（5499 埠）＋旁邊的 fire-eq-quote-vercel
```

## 七、之後的階段

理賠付款、佣金、批改／退保、未滿期保費／未決賠款準備、營業稅申報、再保帳務、財務報表。
