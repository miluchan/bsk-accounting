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

-- ═════════ 佣金：科目、對帳單（佣金帳款檔、保經代號檔由住火系統 /api/init 建立） ═════════
INSERT INTO gl_accounts (code, name, category, dc) VALUES
  ('5191', '營業稅',   '費用', 'D'),
  ('2171', '代扣稅款', '負債', 'C')
ON CONFLICT (code) DO NOTHING;
INSERT INTO gl_account_map (map_key, account_code, note) VALUES
  ('TAX_EXP', '5191', '營業稅（整期計算、公司負擔）'),
  ('WHT', '2171', '代扣稅款')
ON CONFLICT (map_key) DO NOTHING;

-- 佣金對帳單（＝佣金帳款檔彙計單號 igroup）：已彙計 → 已確認 → 已付款（立銀存支出）→ 佣金付款傳票；未付款可作廢
CREATE TABLE IF NOT EXISTS comm_stmt (
  id            BIGSERIAL   PRIMARY KEY,
  stmt_no       VARCHAR(12) NOT NULL UNIQUE,          -- G + 民國年月日 + 4 碼
  agent_type    CHAR(1)     NOT NULL CHECK (agent_type IN ('E', 'B')),
  payee_code    VARCHAR(10) NOT NULL,                 -- 保經代號／公司業代代號
  payee_name    VARCHAR(60) NOT NULL DEFAULT '',
  period_from   DATE        NOT NULL,                 -- 收費日期間
  period_to     DATE        NOT NULL,
  cnt           INTEGER     NOT NULL DEFAULT 0,
  commit_amt    NUMERIC(14,0) NOT NULL,               -- 佣金合計
  withhold_amt  NUMERIC(14,0) NOT NULL DEFAULT 0,     -- 代扣稅款
  net_amt       NUMERIC(14,0) NOT NULL,               -- 實付
  invoice_no    VARCHAR(10) NOT NULL DEFAULT '',      -- 保經：統一發票號碼
  invoice_date  DATE,
  pay_cond      CHAR(1)     NOT NULL DEFAULT '3',     -- 1 現金 2 開票 3 匯款
  payee_bank    VARCHAR(7)  NOT NULL DEFAULT '',
  payee_account VARCHAR(20) NOT NULL DEFAULT '',
  bank_code     VARCHAR(8)  NOT NULL DEFAULT '',      -- 付款帳戶
  status        VARCHAR(4)  NOT NULL DEFAULT '已彙計', -- 已彙計 / 已確認 / 已付款 / 已作廢
  pay_date      DATE,
  bank_txn_id   BIGINT,
  voucher_no    VARCHAR(16),                          -- 佣金付款傳票
  memo          VARCHAR(100) NOT NULL DEFAULT '',
  created_by    VARCHAR(10) NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_by  VARCHAR(10) NOT NULL DEFAULT '',
  confirmed_at  TIMESTAMPTZ,
  paid_by       VARCHAR(10) NOT NULL DEFAULT '',
  paid_at       TIMESTAMPTZ,
  voided_at     TIMESTAMPTZ,
  void_reason   VARCHAR(100) NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS comm_stmt_x1 ON comm_stmt (agent_type, payee_code);
CREATE INDEX IF NOT EXISTS comm_stmt_x2 ON comm_stmt (status, created_at);

-- ═════════ 退保費（批減／退保／註銷的退費）═════════
-- 帳款檔批單列（負數、收支註記 F 退保審過）→ 退費（立銀存支出、帳款改 P、退撥單號＝退費單號）→ 退保費傳票
CREATE TABLE IF NOT EXISTS refund_pay (
  id            BIGSERIAL   PRIMARY KEY,
  refund_no     VARCHAR(12) NOT NULL UNIQUE,          -- 退費單號 F + 民國年月日 + 4 碼（＝帳款檔退撥單號 ipay）
  ledger_id     BIGINT      NOT NULL,                 -- 帳款檔批單列
  ipolicy1      VARCHAR(20) NOT NULL,
  iendorse      VARCHAR(20) NOT NULL DEFAULT '',
  payee_name    VARCHAR(60) NOT NULL,
  payee_id      VARCHAR(12) NOT NULL DEFAULT '',
  pay_cond      CHAR(1)     NOT NULL CHECK (pay_cond IN ('1', '2', '3', '4')),  -- 1 現金 2 開票 3 匯款 4 刷退
  payee_bank    VARCHAR(7)  NOT NULL DEFAULT '',
  payee_account VARCHAR(20) NOT NULL DEFAULT '',
  check_no      VARCHAR(20) NOT NULL DEFAULT '',
  bank_code     VARCHAR(8)  NOT NULL DEFAULT '',
  amount        NUMERIC(14,0) NOT NULL CHECK (amount > 0),
  pay_date      DATE        NOT NULL,
  status        VARCHAR(4)  NOT NULL DEFAULT '已退費', -- 已退費 / 已作廢
  bank_txn_id   BIGINT,
  voucher_no    VARCHAR(16),
  memo          VARCHAR(100) NOT NULL DEFAULT '',
  created_by    VARCHAR(10) NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  voided_at     TIMESTAMPTZ,
  void_reason   VARCHAR(100) NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS refund_pay_x1 ON refund_pay (ledger_id);
CREATE INDEX IF NOT EXISTS refund_pay_x2 ON refund_pay (status, pay_date);

-- ═════════ 未滿期保費準備、強制險特別準備（月底提存，全額沖回法）═════════
INSERT INTO gl_accounts (code, name, category, dc) VALUES
  ('2201', '未滿期保費準備－火災保險',           '負債', 'C'),
  ('2202', '未滿期保費準備－強制汽車責任保險',   '負債', 'C'),
  ('2203', '未滿期保費準備－任意汽車保險',       '負債', 'C'),
  ('2204', '未滿期保費準備－旅行平安保險',       '負債', 'C'),
  ('2221', '特別準備金－強制汽車責任保險',       '負債', 'C'),
  ('4201', '收回未滿期保費準備－火災保險',       '收入', 'C'),
  ('4202', '收回未滿期保費準備－強制汽車責任保險', '收入', 'C'),
  ('4203', '收回未滿期保費準備－任意汽車保險',   '收入', 'C'),
  ('4204', '收回未滿期保費準備－旅行平安保險',   '收入', 'C'),
  ('5201', '提存未滿期保費準備－火災保險',       '費用', 'D'),
  ('5202', '提存未滿期保費準備－強制汽車責任保險', '費用', 'D'),
  ('5203', '提存未滿期保費準備－任意汽車保險',   '費用', 'D'),
  ('5204', '提存未滿期保費準備－旅行平安保險',   '費用', 'D'),
  ('5221', '特別準備淨變動－強制汽車責任保險',   '費用', 'D')
ON CONFLICT (code) DO NOTHING;
ALTER TABLE gl_premium_map ADD COLUMN IF NOT EXISTS upr_code VARCHAR(10);      -- 未滿期保費準備（負債）
ALTER TABLE gl_premium_map ADD COLUMN IF NOT EXISTS upr_exp_code VARCHAR(10);  -- 提存（費用）
ALTER TABLE gl_premium_map ADD COLUMN IF NOT EXISTS upr_rev_code VARCHAR(10);  -- 收回（收入）
UPDATE gl_premium_map SET
  upr_code = CASE prefix WHEN 'PF' THEN '2201' WHEN 'CC' THEN '2202' WHEN 'AC' THEN '2203' WHEN 'TA' THEN '2204' END,
  upr_exp_code = CASE prefix WHEN 'PF' THEN '5201' WHEN 'CC' THEN '5202' WHEN 'AC' THEN '5203' WHEN 'TA' THEN '5204' END,
  upr_rev_code = CASE prefix WHEN 'PF' THEN '4201' WHEN 'CC' THEN '4202' WHEN 'AC' THEN '4203' WHEN 'TA' THEN '4204' END
 WHERE upr_code IS NULL AND prefix IN ('PF', 'CC', 'AC', 'TA');
INSERT INTO gl_account_map (map_key, account_code, note) VALUES
  ('SPR', '2221', '特別準備金－強制汽車責任保險'),
  ('SPR_EXP', '5221', '特別準備淨變動－強制汽車責任保險')
ON CONFLICT (map_key) DO NOTHING;

-- 準備金提存紀錄（每月一筆有效；作廢或沖正傳票 → 作廢，可重算重開）
CREATE TABLE IF NOT EXISTS reserve_run (
  id            BIGSERIAL   PRIMARY KEY,
  period        CHAR(7)     NOT NULL,                 -- YYYY-MM
  asof          DATE        NOT NULL,                 -- 月底
  status        VARCHAR(4)  NOT NULL DEFAULT '有效',  -- 有效 / 作廢
  voucher_no    VARCHAR(16),
  lines         JSONB       NOT NULL,                 -- 各險種 { prefix, policies, premium, upr, prev_upr }
  upr_total     NUMERIC(16,0) NOT NULL DEFAULT 0,
  prev_total    NUMERIC(16,0) NOT NULL DEFAULT 0,
  cc_upr_pure   NUMERIC(16,2) NOT NULL DEFAULT 0,     -- 強制險月底未滿期純保費
  spr_written   NUMERIC(16,2) NOT NULL DEFAULT 0,     -- 本月簽單純保費
  spr_earned    NUMERIC(16,2) NOT NULL DEFAULT 0,     -- 本月滿期純保費
  spr_claims    NUMERIC(16,0) NOT NULL DEFAULT 0,     -- 本月強制險已發生賠款
  spr_change    NUMERIC(16,0) NOT NULL DEFAULT 0,     -- 特別準備淨變動
  spr_balance   NUMERIC(16,0) NOT NULL DEFAULT 0,     -- 特別準備金餘額
  created_by    VARCHAR(10) NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS reserve_run_u1 ON reserve_run (period) WHERE status = '有效';

-- ═════════ 賠款準備（未決賠款準備：已報未付＋未報 IBNR；全額沖回法）═════════
INSERT INTO gl_accounts (code, name, category, dc) VALUES
  ('2231', '賠款準備－火災保險',             '負債', 'C'),
  ('2232', '賠款準備－強制汽車責任保險',     '負債', 'C'),
  ('2233', '賠款準備－任意汽車保險',         '負債', 'C'),
  ('2234', '賠款準備－旅行平安保險',         '負債', 'C'),
  ('4231', '收回賠款準備－火災保險',         '收入', 'C'),
  ('4232', '收回賠款準備－強制汽車責任保險', '收入', 'C'),
  ('4233', '收回賠款準備－任意汽車保險',     '收入', 'C'),
  ('4234', '收回賠款準備－旅行平安保險',     '收入', 'C'),
  ('5231', '提存賠款準備－火災保險',         '費用', 'D'),
  ('5232', '提存賠款準備－強制汽車責任保險', '費用', 'D'),
  ('5233', '提存賠款準備－任意汽車保險',     '費用', 'D'),
  ('5234', '提存賠款準備－旅行平安保險',     '費用', 'D')
ON CONFLICT (code) DO NOTHING;
ALTER TABLE gl_premium_map ADD COLUMN IF NOT EXISTS os_code VARCHAR(10);       -- 賠款準備（負債）
ALTER TABLE gl_premium_map ADD COLUMN IF NOT EXISTS os_exp_code VARCHAR(10);   -- 提存
ALTER TABLE gl_premium_map ADD COLUMN IF NOT EXISTS os_rev_code VARCHAR(10);   -- 收回
ALTER TABLE gl_premium_map ADD COLUMN IF NOT EXISTS ibnr_rate NUMERIC(6,4);    -- 未報賠款（IBNR）＝當月滿期保費 × 比率（暫定，請精算訂定）
UPDATE gl_premium_map SET
  os_code = CASE prefix WHEN 'PF' THEN '2231' WHEN 'CC' THEN '2232' WHEN 'AC' THEN '2233' WHEN 'TA' THEN '2234' END,
  os_exp_code = CASE prefix WHEN 'PF' THEN '5231' WHEN 'CC' THEN '5232' WHEN 'AC' THEN '5233' WHEN 'TA' THEN '5234' END,
  os_rev_code = CASE prefix WHEN 'PF' THEN '4231' WHEN 'CC' THEN '4232' WHEN 'AC' THEN '4233' WHEN 'TA' THEN '4234' END
 WHERE os_code IS NULL AND prefix IN ('PF', 'CC', 'AC', 'TA');
UPDATE gl_premium_map SET ibnr_rate = CASE prefix WHEN 'CC' THEN 0.05 WHEN 'AC' THEN 0.05 ELSE 0.02 END WHERE ibnr_rate IS NULL;
-- ═════════ 營業稅（產物保險業：整期計算，每二個月一期）═════════
-- 銷售額＝應稅保費收入（不含強制汽車責任保險）＋再保費收入＋佣金手續費收入 − 分出保費 − 自留賠款（不扣強制險賠款）
UPDATE gl_account_map SET note = '應付營業稅' WHERE map_key = 'TAX';
UPDATE gl_account_map SET note = '營業稅（整期計算、公司負擔）' WHERE map_key = 'TAX_EXP';
CREATE TABLE IF NOT EXISTS vat_run (
  id             BIGSERIAL   PRIMARY KEY,
  period         CHAR(7)     NOT NULL,                 -- 申報期起月 YYYY-MM（1、3、5、7、9、11 月）
  pfrom          DATE        NOT NULL,
  pto            DATE        NOT NULL,                 -- 期末（雙月月底）＝營業稅傳票日期
  status         VARCHAR(4)  NOT NULL DEFAULT '有效',  -- 有效 / 作廢
  lines          JSONB       NOT NULL,                 -- 各險種 { prefix, label, rate, premium, taxable }
  premium        NUMERIC(16,0) NOT NULL DEFAULT 0,     -- 應稅保費收入
  exempt         NUMERIC(16,0) NOT NULL DEFAULT 0,     -- 強制險保費（不列銷售額）
  reins_in       NUMERIC(16,0) NOT NULL DEFAULT 0,     -- 再保費收入（尚無再保，0）
  commission_in  NUMERIC(16,0) NOT NULL DEFAULT 0,     -- 佣金手續費收入（0）
  ceded          NUMERIC(16,0) NOT NULL DEFAULT 0,     -- 分出保費（0）
  claims         NUMERIC(16,0) NOT NULL DEFAULT 0,     -- 自留賠款（不含強制險賠款）
  sales          NUMERIC(16,0) NOT NULL DEFAULT 0,     -- 銷售額
  tax            NUMERIC(16,0) NOT NULL DEFAULT 0,     -- 應納稅額
  booked         NUMERIC(16,0) NOT NULL DEFAULT 0,     -- 本期已計提（舊版出單逐張計提）
  adjust         NUMERIC(16,0) NOT NULL DEFAULT 0,     -- 本期營業稅傳票金額＝稅額 − 已計提
  voucher_no     VARCHAR(16),
  pay_date       DATE,
  pay_voucher_no VARCHAR(16),
  bank_txn_id    BIGINT,
  created_by     VARCHAR(10) NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS vat_run_u1 ON vat_run (period) WHERE status = '有效';
-- ═════════ 再保（比例性再保分出：合約、分保明細、再保帳單）═════════
INSERT INTO gl_accounts (code, name, category, dc) VALUES
  ('1161', '應收再保往來款',             '資產', 'D'),
  ('2161', '應付再保往來款',             '負債', 'C'),
  ('4301', '再保佣金收入',               '收入', 'C'),
  ('4311', '攤回再保賠款－火災保險',     '收入', 'C'),
  ('4312', '攤回再保賠款－任意汽車保險', '收入', 'C'),
  ('4313', '攤回再保賠款－旅行平安保險', '收入', 'C'),
  ('5301', '再保費支出－火災保險',       '費用', 'D'),
  ('5302', '再保費支出－任意汽車保險',   '費用', 'D'),
  ('5303', '再保費支出－旅行平安保險',   '費用', 'D')
ON CONFLICT (code) DO NOTHING;
ALTER TABLE gl_premium_map ADD COLUMN IF NOT EXISTS claim_code  VARCHAR(10);
ALTER TABLE gl_premium_map ADD COLUMN IF NOT EXISTS ri_exp_code VARCHAR(10);
ALTER TABLE gl_premium_map ADD COLUMN IF NOT EXISTS ri_rec_code VARCHAR(10);
UPDATE gl_premium_map SET claim_code = '5111' WHERE prefix = 'CC' AND claim_code IS NULL;
UPDATE gl_premium_map SET claim_code = '5112' WHERE prefix = 'AC' AND claim_code IS NULL;
UPDATE gl_premium_map SET ri_exp_code = '5301', ri_rec_code = '4311' WHERE prefix = 'PF' AND ri_exp_code IS NULL;
UPDATE gl_premium_map SET ri_exp_code = '5302', ri_rec_code = '4312' WHERE prefix = 'AC' AND ri_exp_code IS NULL;
UPDATE gl_premium_map SET ri_exp_code = '5303', ri_rec_code = '4313' WHERE prefix = 'TA' AND ri_exp_code IS NULL;
INSERT INTO gl_account_map (map_key, account_code, note) VALUES
  ('RI_AR',   '1161', '應收再保往來款（再保佣金、攤回賠款）'),
  ('RI_AP',   '2161', '應付再保往來款（分出保費）'),
  ('RI_COMM', '4301', '再保佣金收入')
ON CONFLICT (map_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS ri_reinsurer (
  code         VARCHAR(4)   PRIMARY KEY,               -- R001
  name         VARCHAR(60)  NOT NULL,
  tax_id       VARCHAR(10)  NOT NULL DEFAULT '',
  contact      VARCHAR(30)  NOT NULL DEFAULT '',
  phone        VARCHAR(20)  NOT NULL DEFAULT '',
  bank_account VARCHAR(40)  NOT NULL DEFAULT '',
  active       BOOLEAN      NOT NULL DEFAULT TRUE,
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ri_treaty (
  id          BIGSERIAL    PRIMARY KEY,
  prefix      VARCHAR(4)   NOT NULL,                   -- 險種字軌 PF／AC／TA
  eff_from    DATE         NOT NULL,                   -- 生效日：保單出單日在此日（含）之後、下一版之前適用
  comm_rate   NUMERIC(6,4) NOT NULL DEFAULT 0,         -- 再保佣金率
  note        VARCHAR(100) NOT NULL DEFAULT '',
  created_by  VARCHAR(10)  NOT NULL DEFAULT '',
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  UNIQUE (prefix, eff_from)
);
CREATE TABLE IF NOT EXISTS ri_treaty_share (
  treaty_id   BIGINT       NOT NULL REFERENCES ri_treaty(id) ON DELETE CASCADE,
  reinsurer   VARCHAR(4)   NOT NULL REFERENCES ri_reinsurer(code),
  share       NUMERIC(7,4) NOT NULL,                   -- 占 100% 的成分（0.1000＝10%）
  PRIMARY KEY (treaty_id, reinsurer)
);
CREATE TABLE IF NOT EXISTS ri_stmt (
  id           BIGSERIAL    PRIMARY KEY,
  stmt_no      VARCHAR(16)  NOT NULL UNIQUE,           -- RS2026Q1R001（作廢後重產加 -2…）
  reinsurer    VARCHAR(4)   NOT NULL REFERENCES ri_reinsurer(code),
  quarter      CHAR(6)      NOT NULL,                  -- 2026Q1
  premium      NUMERIC(16,0) NOT NULL DEFAULT 0,       -- 分出保費
  commission   NUMERIC(16,0) NOT NULL DEFAULT 0,       -- 再保佣金
  recovery     NUMERIC(16,0) NOT NULL DEFAULT 0,       -- 攤回賠款
  balance      NUMERIC(16,0) NOT NULL DEFAULT 0,       -- 淨額＝分出保費 − 再保佣金 − 攤回賠款（正：應付再保人；負：應收）
  status       VARCHAR(4)   NOT NULL DEFAULT '未結',   -- 未結 / 已結清 / 作廢
  settle_date  DATE,
  settle_voucher_no VARCHAR(16),
  bank_txn_id  BIGINT,
  created_by   VARCHAR(10)  NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ri_cession (
  id          BIGSERIAL    PRIMARY KEY,
  src_type    CHAR(1)      NOT NULL,                   -- P 保費（帳款檔 id）／C 賠款（結案明細 id）
  src_id      BIGINT       NOT NULL,
  adate       DATE         NOT NULL,                   -- 出單日／結案日
  ipolicy1    VARCHAR(20)  NOT NULL DEFAULT '',
  ref         VARCHAR(20)  NOT NULL DEFAULT '',        -- 批單號碼／賠款號碼
  prefix      VARCHAR(4)   NOT NULL,
  treaty_id   BIGINT       NOT NULL REFERENCES ri_treaty(id),
  reinsurer   VARCHAR(4)   NOT NULL REFERENCES ri_reinsurer(code),
  share       NUMERIC(7,4) NOT NULL,
  base        NUMERIC(16,0) NOT NULL DEFAULT 0,        -- 簽單保費／賠款（100%）
  premium     NUMERIC(16,0) NOT NULL DEFAULT 0,        -- 分出保費
  commission  NUMERIC(16,0) NOT NULL DEFAULT 0,        -- 再保佣金
  recovery    NUMERIC(16,0) NOT NULL DEFAULT 0,        -- 攤回賠款
  voucher_no  VARCHAR(16)  NOT NULL,
  stmt_id     BIGINT       REFERENCES ri_stmt(id),
  UNIQUE (src_type, src_id, reinsurer)
);
CREATE INDEX IF NOT EXISTS ri_cession_x1 ON ri_cession (adate);
CREATE INDEX IF NOT EXISTS ri_cession_x2 ON ri_cession (voucher_no);
CREATE INDEX IF NOT EXISTS ri_cession_x3 ON ri_cession (stmt_id);
-- 預設合約（只在還沒有任何合約時建立；名稱、成分請在「再保」分頁修改）
INSERT INTO ri_reinsurer (code, name) VALUES ('R001', '甲再保險公司'), ('R002', '乙再保險公司') ON CONFLICT (code) DO NOTHING;
DO $$
DECLARE t BIGINT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ri_treaty) THEN
    INSERT INTO ri_treaty (prefix, eff_from, comm_rate, note) VALUES ('PF', '2026-01-01', 0.15, '住火比例再保 20%'); t := currval('ri_treaty_id_seq');
    INSERT INTO ri_treaty_share VALUES (t, 'R001', 0.10), (t, 'R002', 0.10);
    INSERT INTO ri_treaty (prefix, eff_from, comm_rate, note) VALUES ('AC', '2026-01-01', 0.15, '任意車險比例再保 25%'); t := currval('ri_treaty_id_seq');
    INSERT INTO ri_treaty_share VALUES (t, 'R001', 0.15), (t, 'R002', 0.10);
    INSERT INTO ri_treaty (prefix, eff_from, comm_rate, note) VALUES ('TA', '2026-01-01', 0.15, '旅平比例再保 20%'); t := currval('ri_treaty_id_seq');
    INSERT INTO ri_treaty_share VALUES (t, 'R001', 0.10), (t, 'R002', 0.10);
  END IF;
END $$;
`;
