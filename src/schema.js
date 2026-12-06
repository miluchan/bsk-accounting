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

-- ═════════ 第二階段：理賠付款 ═════════
-- 付款單：待付款 → 已付款（立銀行存款檔支出）→ 開立支出傳票（壓傳票號碼）；待付款或未開傳票的已付款可取消（已作廢）
CREATE TABLE IF NOT EXISTS claim_pay (
  id            BIGSERIAL   PRIMARY KEY,
  pay_no        VARCHAR(14) NOT NULL UNIQUE,          -- 付款單號 CP + 民國年月日 + 4 碼
  iclose        VARCHAR(20) NOT NULL,                 -- 賠款號碼（理賠帳款檔）
  iclaim        VARCHAR(20) NOT NULL DEFAULT '',
  ipolicy1      VARCHAR(20) NOT NULL DEFAULT '',
  payee_name    VARCHAR(60) NOT NULL,                 -- 受款人
  payee_id      VARCHAR(12) NOT NULL DEFAULT '',      -- 受款人身分證／統編
  pay_cond      CHAR(1)     NOT NULL CHECK (pay_cond IN ('1', '2', '3')),  -- 1 現金 2 開票 3 匯款
  payee_bank    VARCHAR(7)  NOT NULL DEFAULT '',      -- 匯款：受款銀行代碼
  payee_account VARCHAR(20) NOT NULL DEFAULT '',      -- 匯款：受款帳號
  check_no      VARCHAR(20) NOT NULL DEFAULT '',      -- 開票：支票號碼
  bank_code     VARCHAR(8)  NOT NULL DEFAULT '',      -- 付款帳戶（bank_accounts）
  amount        NUMERIC(14,0) NOT NULL CHECK (amount > 0),
  pay_date      DATE        NOT NULL,                 -- 預定付款日；確認付款後為實際付款日
  status        VARCHAR(4)  NOT NULL DEFAULT '待付款', -- 待付款 / 已付款 / 已作廢
  memo          VARCHAR(100) NOT NULL DEFAULT '',
  bank_txn_id   BIGINT,                               -- 銀行存款檔（支出）
  voucher_no    VARCHAR(16),                          -- 支出傳票號碼
  created_by    VARCHAR(10) NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_by       VARCHAR(10) NOT NULL DEFAULT '',
  paid_at       TIMESTAMPTZ,
  voided_at     TIMESTAMPTZ,
  void_reason   VARCHAR(100) NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS claim_pay_x1 ON claim_pay (iclose);
CREATE INDEX IF NOT EXISTS claim_pay_x2 ON claim_pay (status, pay_date);
-- 銀行存款檔單號放得下付款單號（13 碼）
ALTER TABLE bank_txn ALTER COLUMN ref_no TYPE VARCHAR(20);
`;
