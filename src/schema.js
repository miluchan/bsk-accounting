/**
 * 財會系統新增的資料表／欄位（可重複執行）
 * 帳款檔、傳票、銀行存款、暫收、理賠帳款等既有資料表仍由住火系統 /api/init 建立（共用同一個 Neon 資料庫）
 */
module.exports = `
-- 傳票狀態：已開立 → 已過帳；已開立可作廢（已作廢）；已過帳可沖正（原傳票改已沖正，另開沖正傳票）
ALTER TABLE gl_voucher ADD COLUMN IF NOT EXISTS created_by  VARCHAR(10) NOT NULL DEFAULT '';
ALTER TABLE gl_voucher ADD COLUMN IF NOT EXISTS posted_at   TIMESTAMPTZ;
ALTER TABLE gl_voucher ADD COLUMN IF NOT EXISTS posted_by   VARCHAR(10) NOT NULL DEFAULT '';
ALTER TABLE gl_voucher ADD COLUMN IF NOT EXISTS voided_at   TIMESTAMPTZ;
ALTER TABLE gl_voucher ADD COLUMN IF NOT EXISTS void_reason VARCHAR(100) NOT NULL DEFAULT '';
ALTER TABLE gl_voucher ADD COLUMN IF NOT EXISTS reversal_of VARCHAR(16);   -- 沖正傳票：被沖正的原傳票號碼
ALTER TABLE gl_voucher ADD COLUMN IF NOT EXISTS reversed_by VARCHAR(16);   -- 原傳票：沖正傳票號碼
CREATE INDEX IF NOT EXISTS gl_voucher_x2 ON gl_voucher (status, vdate);

-- 會計期間（月）：有資料列＝已結帳；結帳後該月不能再開立、過帳、作廢傳票，更正一律開下月沖正傳票
CREATE TABLE IF NOT EXISTS gl_period (
  period     CHAR(7)     PRIMARY KEY,              -- YYYY-MM
  status     VARCHAR(4)  NOT NULL DEFAULT '已結帳',
  dr_total   NUMERIC(14,0) NOT NULL DEFAULT 0,      -- 結帳時本期借方合計
  cr_total   NUMERIC(14,0) NOT NULL DEFAULT 0,
  closed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_by  VARCHAR(10) NOT NULL DEFAULT ''
);
`;
