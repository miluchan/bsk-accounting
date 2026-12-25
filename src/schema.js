/**
 * 財會系統新增的資料表／欄位（可重複執行）
 * 帳款檔、傳票、銀行存款、暫收、理賠帳款等既有資料表仍由住火系統 /api/init 建立（共用同一個 Neon 資料庫）
 */
module.exports = `
-- v2.20／財會 v1.12：銀行帳戶、銀存明細改名 ao_bank_accounts、ao_bank_txn（舊名保留為檢視表，舊版程式仍可讀寫）
DO $$
BEGIN
  IF to_regclass('public.ao_bank_accounts') IS NULL AND EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'bank_accounts' AND c.relkind = 'r') THEN
    ALTER TABLE bank_accounts RENAME TO ao_bank_accounts;
    CREATE VIEW bank_accounts AS SELECT * FROM ao_bank_accounts;
  END IF;
  IF to_regclass('public.ao_bank_txn') IS NULL AND EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'bank_txn' AND c.relkind = 'r') THEN
    ALTER TABLE bank_txn RENAME TO ao_bank_txn;
    CREATE VIEW bank_txn AS SELECT * FROM ao_bank_txn;
  END IF;
END $$;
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
  bank_code     VARCHAR(8)  NOT NULL DEFAULT '',      -- 付款帳戶（ao_bank_accounts）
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
DO $$
BEGIN
  IF (SELECT character_maximum_length FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ao_bank_txn' AND column_name = 'ref_no') < 20 THEN
    ALTER TABLE ao_bank_txn ALTER COLUMN ref_no TYPE VARCHAR(20);
  END IF;
END $$;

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
-- ═════════ 會計科目表（保險業財報格式，傳統制；v1.9）═════════
ALTER TABLE gl_accounts ALTER COLUMN category TYPE VARCHAR(4);
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS fs_line VARCHAR(30) NOT NULL DEFAULT '';   -- 財報項目
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS ctrl    BOOLEAN     NOT NULL DEFAULT FALSE; -- 系統控制科目（有子帳或由作業自動計算），人工傳票不可用（開帳除外）
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS note    VARCHAR(100) NOT NULL DEFAULT '';
INSERT INTO gl_accounts (code, name, category, dc) VALUES
  ('1101', '庫存現金', '資產', 'D'), ('1102', '零用金', '資產', 'D'), ('1114', '約當現金－三個月內定期存款', '資產', 'D'),
  ('1131', '應收票據', '資產', 'D'), ('1141', '應收利息', '資產', 'D'), ('1142', '其他應收款', '資產', 'D'),
  ('1171', '預付費用', '資產', 'D'), ('1172', '預付款項', '資產', 'D'), ('1181', '本期所得稅資產', '資產', 'D'),
  ('1211', '透過損益按公允價值衡量之金融資產', '資產', 'D'), ('1212', '透過其他綜合損益按公允價值衡量之金融資產', '資產', 'D'),
  ('1213', '按攤銷後成本衡量之金融資產', '資產', 'D'), ('1221', '定期存款（三個月以上）', '資產', 'D'),
  ('1231', '再保險合約資產－分出未滿期保費準備', '資產', 'D'), ('1232', '再保險合約資產－分出賠款準備', '資產', 'D'),
  ('1301', '土地', '資產', 'D'), ('1302', '房屋及建築', '資產', 'D'), ('1303', '電腦設備', '資產', 'D'),
  ('1304', '運輸設備', '資產', 'D'), ('1305', '辦公設備', '資產', 'D'), ('1306', '租賃改良', '資產', 'D'),
  ('1312', '累計折舊－房屋及建築', '資產', 'C'), ('1313', '累計折舊－電腦設備', '資產', 'C'), ('1314', '累計折舊－運輸設備', '資產', 'C'),
  ('1315', '累計折舊－辦公設備', '資產', 'C'), ('1316', '累計折舊－租賃改良', '資產', 'C'),
  ('1351', '使用權資產', '資產', 'D'), ('1352', '累計折舊－使用權資產', '資產', 'C'),
  ('1401', '電腦軟體', '資產', 'D'), ('1402', '累計攤銷－電腦軟體', '資產', 'C'),
  ('1451', '遞延所得稅資產', '資產', 'D'),
  ('1501', '存出保證金', '資產', 'D'), ('1511', '存出保證金－營業保證金（繳存國庫）', '資產', 'D'), ('1591', '其他資產', '資產', 'D'),
  ('2101', '應付票據', '負債', 'C'), ('2111', '應付費用', '負債', 'C'), ('2112', '其他應付款', '負債', 'C'),
  ('2181', '預收款項', '負債', 'C'), ('2182', '代收款項', '負債', 'C'), ('2191', '本期所得稅負債', '負債', 'C'),
  ('2301', '租賃負債', '負債', 'C'), ('2401', '遞延所得稅負債', '負債', 'C'), ('2501', '存入保證金', '負債', 'C'), ('2591', '其他負債', '負債', 'C'),
  ('3101', '普通股股本', '權益', 'C'), ('3201', '資本公積－股本溢價', '權益', 'C'),
  ('3301', '法定盈餘公積', '權益', 'C'), ('3302', '特別盈餘公積', '權益', 'C'), ('3311', '未分配盈餘（累積虧損）', '權益', 'C'),
  ('3401', '其他權益－透過其他綜合損益按公允價值衡量之金融資產未實現評價損益', '權益', 'C'),
  ('4132', '保費收入－其他財產保險', '收入', 'C'),
  ('4401', '利息收入', '收入', 'C'), ('4402', '金融資產評價利益', '收入', 'C'), ('4403', '處分投資利益', '收入', 'C'),
  ('4404', '兌換利益', '收入', 'C'), ('4405', '股利收入', '收入', 'C'), ('4501', '其他營業收入', '收入', 'C'),
  ('5113', '保險賠款－火災保險', '費用', 'D'), ('5114', '保險賠款－旅行平安保險', '費用', 'D'),
  ('5131', '承保費用', '費用', 'D'),
  ('5401', '金融資產評價損失', '費用', 'D'), ('5402', '處分投資損失', '費用', 'D'), ('5403', '兌換損失', '費用', 'D'), ('5501', '其他營業支出', '費用', 'D'),
  ('6101', '薪資支出', '費用', 'D'), ('6102', '租金支出', '費用', 'D'), ('6103', '文具用品', '費用', 'D'), ('6104', '旅費', '費用', 'D'),
  ('6105', '運費', '費用', 'D'), ('6106', '郵電費', '費用', 'D'), ('6107', '修繕費', '費用', 'D'), ('6108', '廣告費', '費用', 'D'),
  ('6109', '水電瓦斯費', '費用', 'D'), ('6110', '保險費', '費用', 'D'), ('6111', '交際費', '費用', 'D'), ('6112', '捐贈', '費用', 'D'),
  ('6113', '稅捐', '費用', 'D'), ('6114', '折舊', '費用', 'D'), ('6115', '攤銷', '費用', 'D'), ('6116', '職工福利', '費用', 'D'),
  ('6117', '勞務費', '費用', 'D'), ('6118', '退休金', '費用', 'D'), ('6119', '資訊費用', '費用', 'D'), ('6120', '訓練費', '費用', 'D'),
  ('6121', '會費及規費', '費用', 'D'), ('6199', '其他費用', '費用', 'D'),
  ('7101', '營業外收入－其他', '收入', 'C'), ('7102', '處分不動產及設備利益', '收入', 'C'),
  ('7201', '營業外支出－其他', '費用', 'D'), ('7202', '處分不動產及設備損失', '費用', 'D'),
  ('8101', '所得稅費用（利益）', '費用', 'D')
ON CONFLICT (code) DO NOTHING;
-- 財報項目（傳統制：資產負債表、綜合損益表）
UPDATE gl_accounts SET fs_line = CASE
  WHEN code IN ('1101', '1102', '1113', '1114') THEN '現金及約當現金'
  WHEN code IN ('1131', '1141', '1142', '1151', '1161') THEN '應收款項'
  WHEN code IN ('1171', '1172') THEN '預付款項'
  WHEN code = '1181' THEN '本期所得稅資產'
  WHEN code BETWEEN '1211' AND '1229' THEN '投資'
  WHEN code BETWEEN '1231' AND '1239' THEN '再保險合約資產'
  WHEN code BETWEEN '1301' AND '1339' THEN '不動產及設備'
  WHEN code BETWEEN '1351' AND '1359' THEN '使用權資產'
  WHEN code BETWEEN '1401' AND '1449' THEN '無形資產'
  WHEN code = '1451' THEN '遞延所得稅資產'
  WHEN code BETWEEN '1501' AND '1599' THEN '其他資產'
  WHEN code BETWEEN '2101' AND '2189' THEN '應付款項'
  WHEN code = '2191' THEN '本期所得稅負債'
  WHEN code BETWEEN '2201' AND '2299' THEN '保險負債'
  WHEN code BETWEEN '2301' AND '2399' THEN '租賃負債'
  WHEN code BETWEEN '2401' AND '2499' THEN '遞延所得稅負債'
  WHEN code BETWEEN '2501' AND '2599' THEN '其他負債'
  WHEN code BETWEEN '3101' AND '3199' THEN '股本'
  WHEN code BETWEEN '3201' AND '3299' THEN '資本公積'
  WHEN code BETWEEN '3301' AND '3399' THEN '保留盈餘'
  WHEN code BETWEEN '3401' AND '3499' THEN '其他權益'
  WHEN code BETWEEN '4101' AND '4199' THEN '保費收入'
  WHEN code BETWEEN '4201' AND '4299' THEN '收回各項責任準備'
  WHEN code = '4301' THEN '佣金及手續費收入'
  WHEN code BETWEEN '4311' AND '4319' THEN '攤回再保賠款'
  WHEN code = '4401' THEN '利息收入'
  WHEN code = '4402' THEN '金融資產評價利益'
  WHEN code = '4403' THEN '處分投資利益'
  WHEN code = '4404' THEN '兌換利益'
  WHEN code IN ('4405', '4501') THEN '其他營業收入'
  WHEN code BETWEEN '5101' AND '5119' THEN '保險賠款'
  WHEN code BETWEEN '5121' AND '5129' THEN '佣金及手續費支出'
  WHEN code = '5131' THEN '其他營業支出'
  WHEN code = '5191' THEN '業務、總務及管理費用'
  WHEN code BETWEEN '5201' AND '5299' THEN '提存各項責任準備'
  WHEN code BETWEEN '5301' AND '5399' THEN '再保費支出'
  WHEN code = '5401' THEN '金融資產評價損失'
  WHEN code = '5402' THEN '處分投資損失'
  WHEN code = '5403' THEN '兌換損失'
  WHEN code = '5501' THEN '其他營業支出'
  WHEN code BETWEEN '6101' AND '6999' THEN '業務、總務及管理費用'
  WHEN code BETWEEN '7101' AND '7199' THEN '營業外收入'
  WHEN code BETWEEN '7201' AND '7299' THEN '營業外支出'
  WHEN code BETWEEN '8101' AND '8199' THEN '所得稅費用'
  ELSE fs_line END
WHERE fs_line = '';
-- 系統控制科目：有子帳、或由準備金／營業稅／再保作業自動計算
UPDATE gl_accounts SET ctrl = TRUE
 WHERE code IN ('1151', '1161', '2131', '2141', '2151', '2161') OR code BETWEEN '2201' AND '2299'
    OR code BETWEEN '4201' AND '4299' OR code BETWEEN '5201' AND '5299';
UPDATE gl_accounts SET note = '依保險法繳存國庫之營業保證金（比例請依法規確認）' WHERE code = '1511' AND note = '';
UPDATE gl_accounts SET note = '年度結帳時結轉本期損益' WHERE code = '3311' AND note = '';
CREATE TABLE IF NOT EXISTS gl_period_log (
  id         BIGSERIAL   PRIMARY KEY,
  period     CHAR(7)     NOT NULL,
  action     VARCHAR(6)  NOT NULL,                     -- 結帳 / 取消結帳
  reason     VARCHAR(100) NOT NULL DEFAULT '',
  user_code  VARCHAR(10) NOT NULL DEFAULT '',
  at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE gl_voucher ADD COLUMN IF NOT EXISTS reviewed_by VARCHAR(10) NOT NULL DEFAULT '';   -- 將來分權：覆核人
ALTER TABLE gl_voucher ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS gl_close_check (            -- 月結檢核清單（結帳時的快照與確認說明）
  id         BIGSERIAL    PRIMARY KEY,
  period     CHAR(7)      NOT NULL,
  item_key   VARCHAR(20)  NOT NULL,
  level      VARCHAR(6)   NOT NULL,                     -- hard / warn / manual
  title      VARCHAR(60)  NOT NULL,
  status     VARCHAR(4)   NOT NULL,                     -- ok / warn / na
  detail     VARCHAR(300) NOT NULL DEFAULT '',
  note       VARCHAR(200) NOT NULL DEFAULT '',          -- 確認說明
  user_code  VARCHAR(10)  NOT NULL DEFAULT '',
  at         TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gl_close_check_x1 ON gl_close_check (period);

-- ═════════ 第五階段：暫收管理（v1.11）═════════
-- 暫收主檔改名 ao_prem_suspense；舊名 prem_suspense 保留為檢視表（舊版住火程式仍可寫入）
DO $$
BEGIN
  IF to_regclass('public.ao_prem_suspense') IS NULL THEN
    IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'public' AND c.relname = 'prem_suspense' AND c.relkind = 'r') THEN
      ALTER TABLE prem_suspense RENAME TO ao_prem_suspense;
    ELSE
      CREATE TABLE ao_prem_suspense (
        id          BIGSERIAL   PRIMARY KEY,
        rcv_no      VARCHAR(12) NOT NULL UNIQUE,
        rcv_date    DATE        NOT NULL,
        source      VARCHAR(20) NOT NULL,
        ref_no      VARCHAR(40) NOT NULL DEFAULT '',
        payer       VARCHAR(120) NOT NULL DEFAULT '',
        amount      NUMERIC(14,0) NOT NULL CHECK (amount > 0),
        pay_cond    VARCHAR(1)  NOT NULL DEFAULT '',
        status      VARCHAR(4)  NOT NULL DEFAULT '未沖銷',
        matched_at  TIMESTAMPTZ,
        bank_txn_id BIGINT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX prem_suspense_x1 ON ao_prem_suspense (rcv_date, status);
    END IF;
  END IF;
  IF to_regclass('public.prem_suspense') IS NULL THEN
    CREATE VIEW prem_suspense AS
      SELECT id, rcv_no, rcv_date, source, ref_no, payer, amount, pay_cond, status, matched_at, bank_txn_id, created_at FROM ao_prem_suspense;
  END IF;
END $$;
-- 狀態：未沖銷 / 待人工（自動比對不成功）/ 部分沖銷 / 已沖銷 / 溢收待退 / 已退款 / 作廢
ALTER TABLE ao_prem_suspense ADD COLUMN IF NOT EXISTS src_type    CHAR(1)       NOT NULL DEFAULT '';  -- 來源別 1 現金 2 匯款／虛擬帳號 3 信用卡 4 電子支付 5 通路代收 6 支票 7 保經整批
ALTER TABLE ao_prem_suspense ADD COLUMN IF NOT EXISTS match_key   VARCHAR(40)   NOT NULL DEFAULT '';  -- 比對鍵（繳費單號／保單號碼）
ALTER TABLE ao_prem_suspense ADD COLUMN IF NOT EXISTS bank_code   VARCHAR(8)    NOT NULL DEFAULT '';
ALTER TABLE ao_prem_suspense ADD COLUMN IF NOT EXISTS matched_amt NUMERIC(14,0) NOT NULL DEFAULT 0;   -- 已沖銷金額
ALTER TABLE ao_prem_suspense ADD COLUMN IF NOT EXISTS refund_amt  NUMERIC(14,0) NOT NULL DEFAULT 0;   -- 已退款金額
ALTER TABLE ao_prem_suspense ADD COLUMN IF NOT EXISTS in_voucher  VARCHAR(16);                        -- 立暫收傳票
ALTER TABLE ao_prem_suspense ADD COLUMN IF NOT EXISTS note        VARCHAR(100)  NOT NULL DEFAULT '';
ALTER TABLE ao_prem_suspense ADD COLUMN IF NOT EXISTS match_note  VARCHAR(100)  NOT NULL DEFAULT '';  -- 自動比對未成功原因
ALTER TABLE ao_prem_suspense ADD COLUMN IF NOT EXISTS created_by  VARCHAR(10)   NOT NULL DEFAULT '';
ALTER TABLE ao_prem_suspense ADD COLUMN IF NOT EXISTS voided_at   TIMESTAMPTZ;
ALTER TABLE ao_prem_suspense ADD COLUMN IF NOT EXISTS void_reason VARCHAR(100)  NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS ao_prem_suspense_x2 ON ao_prem_suspense (match_key);
CREATE INDEX IF NOT EXISTS ao_prem_suspense_x3 ON ao_prem_suspense (in_voucher);

-- 信用卡暫收明細（電子支付、通路代收明細表待簽約後再建）
CREATE TABLE IF NOT EXISTS ao_susp_card (
  susp_id    BIGINT      PRIMARY KEY,
  acquirer   VARCHAR(20) NOT NULL DEFAULT '',            -- 收單銀行
  auth_code  VARCHAR(12) NOT NULL DEFAULT '',            -- 授權碼
  card_last4 VARCHAR(4)  NOT NULL DEFAULT '',            -- 卡號末四碼（不存完整卡號）
  settle_id  BIGINT                                      -- 撥款批次 ao_card_settle
);
CREATE INDEX IF NOT EXISTS ao_susp_card_x1 ON ao_susp_card (settle_id);

-- 沖銷明細：M 沖銷保費帳款（一筆暫收可沖多張、一張可由多筆暫收沖）；R 溢收退款
CREATE TABLE IF NOT EXISTS ao_susp_match (
  id            BIGSERIAL     PRIMARY KEY,
  susp_id       BIGINT        NOT NULL,
  kind          CHAR(1)       NOT NULL CHECK (kind IN ('M', 'R')),
  ledger_id     BIGINT,                                  -- 帳款檔 ao_plyedr_prem（M）
  ipolicy1      VARCHAR(20)   NOT NULL DEFAULT '',
  iendorse      VARCHAR(20)   NOT NULL DEFAULT '',
  amount        NUMERIC(14,0) NOT NULL CHECK (amount > 0),
  match_date    DATE          NOT NULL,                  -- 沖銷日／退款日
  diff_type     VARCHAR(4)    NOT NULL DEFAULT '',       -- 短收（沖銷後帳款仍有未收）
  refund_no     VARCHAR(14)   NOT NULL DEFAULT '',       -- 退款單號 SR + 民國年月日 + 4 碼（R）
  payee_name    VARCHAR(60)   NOT NULL DEFAULT '',
  pay_cond      CHAR(1)       NOT NULL DEFAULT '',       -- 退款方式 1 現金 3 匯款 4 刷退
  payee_bank    VARCHAR(7)    NOT NULL DEFAULT '',
  payee_account VARCHAR(20)   NOT NULL DEFAULT '',
  bank_txn_id   BIGINT,
  voucher_no    VARCHAR(16),
  status        VARCHAR(4)    NOT NULL DEFAULT '有效',   -- 有效 / 作廢
  memo          VARCHAR(100)  NOT NULL DEFAULT '',
  created_by    VARCHAR(10)   NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT now(),
  voided_at     TIMESTAMPTZ,
  void_reason   VARCHAR(100)  NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS ao_susp_match_x1 ON ao_susp_match (susp_id);
CREATE INDEX IF NOT EXISTS ao_susp_match_x2 ON ao_susp_match (ledger_id);
CREATE INDEX IF NOT EXISTS ao_susp_match_x3 ON ao_susp_match (match_date, status);

-- 信用卡撥款（收單銀行撥入，扣手續費）
CREATE TABLE IF NOT EXISTS ao_card_settle (
  id          BIGSERIAL     PRIMARY KEY,
  settle_no   VARCHAR(14)   NOT NULL UNIQUE,             -- CS + 民國年月日 + 4 碼
  settle_date DATE          NOT NULL,
  acquirer    VARCHAR(20)   NOT NULL DEFAULT '',
  gross       NUMERIC(14,0) NOT NULL,
  fee         NUMERIC(14,0) NOT NULL DEFAULT 0,
  net         NUMERIC(14,0) NOT NULL,
  bank_code   VARCHAR(8)    NOT NULL DEFAULT '',
  bank_txn_id BIGINT,
  voucher_no  VARCHAR(16),
  status      VARCHAR(4)    NOT NULL DEFAULT '有效',
  created_by  VARCHAR(10)   NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  voided_at   TIMESTAMPTZ,
  void_reason VARCHAR(100)  NOT NULL DEFAULT ''
);

-- 銀存明細來源（SUSP 立暫收、SREFUND 溢收退款、CSETTLE 信用卡撥款）
ALTER TABLE ao_bank_txn ADD COLUMN IF NOT EXISTS src_type VARCHAR(8) NOT NULL DEFAULT '';

-- 科目：暫收保費、其他應收款－收款機構、手續費支出
INSERT INTO gl_accounts (code, name, category, dc) VALUES
  ('2183', '暫收保費', '負債', 'C'),
  ('1143', '其他應收款－收款機構', '資產', 'D'),
  ('6122', '手續費支出', '費用', 'D')
ON CONFLICT (code) DO NOTHING;
UPDATE gl_accounts SET fs_line = '應付款項' WHERE code = '2183' AND fs_line = '';
UPDATE gl_accounts SET fs_line = '應收款項' WHERE code = '1143' AND fs_line = '';
UPDATE gl_accounts SET fs_line = '業務、總務及管理費用' WHERE code = '6122' AND fs_line = '';
UPDATE gl_accounts SET ctrl = TRUE WHERE code IN ('2183', '1143');
INSERT INTO gl_account_map (map_key, account_code, note) VALUES
  ('SUSP', '2183', '暫收保費'),
  ('CARD_AR', '1143', '信用卡收款待撥款'),
  ('BANK_FEE', '6122', '信用卡手續費')
ON CONFLICT (map_key) DO NOTHING;

-- ═════════ 第五階段：銀存管理（v1.12）═════════
ALTER TABLE ao_bank_accounts ADD COLUMN IF NOT EXISTS purpose         VARCHAR(4)    NOT NULL DEFAULT '收款';  -- 收款 / 付款 / 專戶 / 一般
ALTER TABLE ao_bank_accounts ADD COLUMN IF NOT EXISTS currency        CHAR(3)       NOT NULL DEFAULT 'TWD';
ALTER TABLE ao_bank_accounts ADD COLUMN IF NOT EXISTS opening_date    DATE;                                  -- 期初日（餘額為這一天開始前）
ALTER TABLE ao_bank_accounts ADD COLUMN IF NOT EXISTS opening_balance NUMERIC(16,0) NOT NULL DEFAULT 0;
ALTER TABLE ao_bank_accounts ADD COLUMN IF NOT EXISTS stmt_format     JSONB         NOT NULL DEFAULT '{}';   -- 對帳單欄位對照
ALTER TABLE ao_bank_accounts ADD COLUMN IF NOT EXISTS note            VARCHAR(100)  NOT NULL DEFAULT '';
ALTER TABLE ao_bank_txn ADD COLUMN IF NOT EXISTS stmt_id     BIGINT;                                  -- 勾稽的對帳單列
ALTER TABLE ao_bank_txn ADD COLUMN IF NOT EXISTS contra_code VARCHAR(10) NOT NULL DEFAULT '';         -- 其他異動的對方科目
ALTER TABLE ao_bank_txn ADD COLUMN IF NOT EXISTS created_by  VARCHAR(10) NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS ao_bank_txn_x3 ON ao_bank_txn (stmt_id);
CREATE INDEX IF NOT EXISTS ao_bank_txn_x4 ON ao_bank_txn (ref_no);

-- 銀行對帳單
CREATE TABLE IF NOT EXISTS ao_bank_stmt (
  id            BIGSERIAL     PRIMARY KEY,
  bank_code     VARCHAR(8)    NOT NULL,
  batch_no      VARCHAR(14)   NOT NULL,                  -- 匯入批號 BS + 民國年月日 + 4 碼
  line_no       INTEGER       NOT NULL,
  txn_date      DATE          NOT NULL,
  dc            CHAR(1)       NOT NULL CHECK (dc IN ('D', 'C')),
  amount        NUMERIC(14,0) NOT NULL CHECK (amount > 0),
  balance       NUMERIC(16,0),
  summary       VARCHAR(100)  NOT NULL DEFAULT '',
  ref           VARCHAR(60)   NOT NULL DEFAULT '',       -- 備註（虛擬帳號、匯款人帳號、票號）
  status        VARCHAR(4)    NOT NULL DEFAULT '未勾稽', -- 未勾稽 / 已勾稽 / 忽略
  ignore_reason VARCHAR(100)  NOT NULL DEFAULT '',
  match_by      VARCHAR(10)   NOT NULL DEFAULT '',
  matched_at    TIMESTAMPTZ,
  imported_by   VARCHAR(10)   NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ao_bank_stmt_x1 ON ao_bank_stmt (bank_code, txn_date);

-- 每月餘額調節表（確認後留存）
CREATE TABLE IF NOT EXISTS ao_bank_recon (
  id           BIGSERIAL     PRIMARY KEY,
  bank_code    VARCHAR(8)    NOT NULL,
  period       CHAR(7)       NOT NULL,                   -- YYYY-MM
  end_date     DATE          NOT NULL,
  book_balance NUMERIC(16,0) NOT NULL,                   -- 帳上餘額
  stmt_balance NUMERIC(16,0) NOT NULL,                   -- 對帳單餘額
  bank_d       NUMERIC(16,0) NOT NULL DEFAULT 0,         -- 銀行已收、公司未記
  bank_c       NUMERIC(16,0) NOT NULL DEFAULT 0,         -- 銀行已付、公司未記
  in_transit   NUMERIC(16,0) NOT NULL DEFAULT 0,         -- 在途存款
  outstanding  NUMERIC(16,0) NOT NULL DEFAULT 0,         -- 未兌現支出
  adj_balance  NUMERIC(16,0) NOT NULL,                   -- 調整後餘額
  detail       JSONB         NOT NULL DEFAULT '{}',
  confirmed_by VARCHAR(10)   NOT NULL DEFAULT '',
  confirmed_at TIMESTAMPTZ   NOT NULL DEFAULT now(),
  UNIQUE (bank_code, period)
);

-- ═════════ 第五階段：票據管理（v1.13）═════════
-- 支票簿（票號＝英文字頭＋固定位數數字）
CREATE TABLE IF NOT EXISTS ao_check_book (
  id            BIGSERIAL    PRIMARY KEY,
  bank_code     VARCHAR(8)   NOT NULL,
  prefix        VARCHAR(4)   NOT NULL DEFAULT '',
  digits        INTEGER      NOT NULL,
  start_no      BIGINT       NOT NULL,
  end_no        BIGINT       NOT NULL,
  received_date DATE,
  active        BOOLEAN      NOT NULL DEFAULT true,
  note          VARCHAR(100) NOT NULL DEFAULT '',
  created_by    VARCHAR(10)  NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now()
);
-- 作廢的空白支票
CREATE TABLE IF NOT EXISTS ao_check_void (
  bank_code  VARCHAR(8)   NOT NULL,
  check_no   VARCHAR(16)  NOT NULL,
  reason     VARCHAR(100) NOT NULL DEFAULT '',
  voided_by  VARCHAR(10)  NOT NULL DEFAULT '',
  voided_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  PRIMARY KEY (bank_code, check_no)
);
-- 應付票據：理賠付款、退保費選開票（src_type PAYMENT／REFUND），或其他開票（MANUAL）
CREATE TABLE IF NOT EXISTS ao_note_pay (
  id            BIGSERIAL     PRIMARY KEY,
  note_no       VARCHAR(14)   NOT NULL UNIQUE,           -- NP + 民國年月日 + 4 碼
  check_no      VARCHAR(16)   NOT NULL,
  bank_code     VARCHAR(8)    NOT NULL,                  -- 付款帳戶
  payee         VARCHAR(60)   NOT NULL DEFAULT '',
  amount        NUMERIC(14,0) NOT NULL CHECK (amount > 0),
  issue_date    DATE          NOT NULL,
  due_date      DATE          NOT NULL,
  src_type      VARCHAR(8)    NOT NULL,                  -- PAYMENT / REFUND / MANUAL
  src_id        BIGINT,
  src_no        VARCHAR(16)   NOT NULL DEFAULT '',
  contra_code   VARCHAR(10)   NOT NULL DEFAULT '',       -- 其他開票的借方科目
  memo          VARCHAR(100)  NOT NULL DEFAULT '',
  status        VARCHAR(4)    NOT NULL DEFAULT '已開票', -- 已開票 / 已寄出 / 已兌現 / 作廢
  mail_date     DATE,
  mail_note     VARCHAR(100)  NOT NULL DEFAULT '',
  clear_date    DATE,
  bank_txn_id   BIGINT,
  issue_voucher VARCHAR(16),
  clear_voucher VARCHAR(16),
  created_by    VARCHAR(10)   NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT now(),
  voided_at     TIMESTAMPTZ,
  void_reason   VARCHAR(100)  NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS ao_note_pay_ux1 ON ao_note_pay (bank_code, check_no);
CREATE INDEX IF NOT EXISTS ao_note_pay_x1 ON ao_note_pay (src_type, src_id);
-- 應收票據：收票同時立暫收（來源別 6）
CREATE TABLE IF NOT EXISTS ao_note_recv (
  id                  BIGSERIAL     PRIMARY KEY,
  note_no             VARCHAR(14)   NOT NULL UNIQUE,     -- NR + 民國年月日 + 4 碼
  susp_id             BIGINT        NOT NULL,
  check_no            VARCHAR(20)   NOT NULL,
  payer_bank          VARCHAR(30)   NOT NULL DEFAULT '', -- 付款行
  drawer              VARCHAR(60)   NOT NULL DEFAULT '', -- 發票人
  amount              NUMERIC(14,0) NOT NULL CHECK (amount > 0),
  recv_date           DATE          NOT NULL,
  due_date            DATE          NOT NULL,
  status              VARCHAR(4)    NOT NULL DEFAULT '收票', -- 收票 / 託收中 / 已兌現 / 退票 / 作廢
  deposit_bank        VARCHAR(8)    NOT NULL DEFAULT '',
  deposit_date        DATE,
  clear_date          DATE,
  bank_txn_id         BIGINT,
  clear_voucher       VARCHAR(16),
  bounce_date         DATE,
  bounce_reason       VARCHAR(100)  NOT NULL DEFAULT '',
  bounce_need_voucher BOOLEAN       NOT NULL DEFAULT false,
  bounce_voucher      VARCHAR(16),
  memo                VARCHAR(100)  NOT NULL DEFAULT '',
  created_by          VARCHAR(10)   NOT NULL DEFAULT '',
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ao_note_recv_x1 ON ao_note_recv (susp_id);
CREATE INDEX IF NOT EXISTS ao_note_recv_x2 ON ao_note_recv (status, due_date);
UPDATE gl_accounts SET ctrl = TRUE WHERE code IN ('1131', '2101');
INSERT INTO gl_account_map (map_key, account_code, note) VALUES
  ('NOTE_R', '1131', '應收票據'),
  ('NOTE_P', '2101', '應付票據')
ON CONFLICT (map_key) DO NOTHING;

-- v1.13.3：帳款檔補回立帳／收費製票號碼（依傳票來源對照 gl_voucher_src；早期資料曾未寫回）
UPDATE ao_plyedr_prem a SET iacc = s.voucher_no, dacc = COALESCE(a.dacc, v.vdate)
  FROM gl_voucher_src s JOIN gl_voucher v ON v.voucher_no = s.voucher_no
 WHERE s.ledger_id = a.id AND s.vtype = 'ISSUE' AND rtrim(a.iacc) = '' AND v.status <> '作廢';
UPDATE ao_plyedr_prem a SET ircv_acc = s.voucher_no, drcv_acc = COALESCE(a.drcv_acc, v.vdate)
  FROM gl_voucher_src s JOIN gl_voucher v ON v.voucher_no = s.voucher_no
 WHERE s.ledger_id = a.id AND s.vtype = 'RECEIPT' AND rtrim(a.ircv_acc) = '' AND v.status <> '作廢';

-- ═════════ 第五階段：固定資產（v1.14）═════════
CREATE TABLE IF NOT EXISTS ao_fa_category (
  code         VARCHAR(6)   PRIMARY KEY,
  name         VARCHAR(30)  NOT NULL,
  asset_code   VARCHAR(10)  NOT NULL,                 -- 資產科目
  acc_code     VARCHAR(10)  NOT NULL DEFAULT '',      -- 累計折舊（攤銷）科目；土地空白
  exp_code     VARCHAR(10)  NOT NULL DEFAULT '',      -- 折舊（攤銷）費用科目
  life_months  INTEGER      NOT NULL DEFAULT 0,       -- 預設耐用月數（0＝不提折舊）
  salvage_rate NUMERIC(6,4) NOT NULL DEFAULT 0,       -- 預設殘值率
  active       BOOLEAN      NOT NULL DEFAULT true
);
-- 預設類別（耐用年限請依會計師意見調整）
INSERT INTO ao_fa_category (code, name, asset_code, acc_code, exp_code, life_months, salvage_rate) VALUES
  ('LAND', '土地', '1301', '', '', 0, 0),
  ('BLDG', '房屋及建築', '1302', '1312', '6114', 600, 0),
  ('COMP', '電腦設備', '1303', '1313', '6114', 72, 0),
  ('VEH', '運輸設備', '1304', '1314', '6114', 60, 0),
  ('OFFC', '辦公設備', '1305', '1315', '6114', 60, 0),
  ('LHI', '租賃改良', '1306', '1316', '6114', 60, 0),
  ('SOFT', '電腦軟體', '1401', '1402', '6115', 72, 0)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS ao_fa_asset (
  id            BIGSERIAL     PRIMARY KEY,
  asset_no      VARCHAR(14)   NOT NULL UNIQUE,         -- FA + 民國年月日 + 4 碼
  tag_no        VARCHAR(30)   NOT NULL DEFAULT '',     -- 財產標籤號
  name          VARCHAR(60)   NOT NULL,
  spec          VARCHAR(100)  NOT NULL DEFAULT '',
  category      VARCHAR(6)    NOT NULL REFERENCES ao_fa_category(code),
  acquire_date  DATE          NOT NULL,
  cost          NUMERIC(14,0) NOT NULL CHECK (cost > 0),
  salvage       NUMERIC(14,0) NOT NULL DEFAULT 0,
  life_months   INTEGER       NOT NULL,
  start_period  CHAR(7)       NOT NULL,                -- 系統起提月份 YYYY-MM
  opening_acc   NUMERIC(14,0) NOT NULL DEFAULT 0,      -- 期初累計折舊（期初建檔）
  location      VARCHAR(40)   NOT NULL DEFAULT '',
  custodian     VARCHAR(30)   NOT NULL DEFAULT '',
  vendor        VARCHAR(60)   NOT NULL DEFAULT '',
  invoice_no    VARCHAR(20)   NOT NULL DEFAULT '',
  source        VARCHAR(4)    NOT NULL DEFAULT '取得', -- 取得 / 期初
  status        VARCHAR(4)    NOT NULL DEFAULT '使用中', -- 使用中 / 閒置 / 已出售 / 已報廢 / 作廢
  disposed_date DATE,
  memo          VARCHAR(100)  NOT NULL DEFAULT '',
  created_by    VARCHAR(10)   NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT now()
);
-- v1.14.1：軟硬體耐用年限改 6 年（72 個月；取得當月起提，前後兩個不滿年合計 1 年＋中間 5 個整年）
UPDATE ao_fa_category c SET life_months = 72
 WHERE c.code IN ('COMP', 'SOFT') AND c.life_months IN (36, 60)
   AND NOT EXISTS (SELECT 1 FROM ao_fa_asset a WHERE a.category = c.code);
CREATE INDEX IF NOT EXISTS ao_fa_asset_x1 ON ao_fa_asset (category, status);

CREATE TABLE IF NOT EXISTS ao_fa_change (
  id          BIGSERIAL     PRIMARY KEY,
  asset_id    BIGINT        NOT NULL,
  kind        VARCHAR(4)    NOT NULL,                  -- 期初 / 取得 / 移轉 / 閒置 / 復用 / 出售 / 報廢
  change_date DATE          NOT NULL,
  amount      NUMERIC(14,0) NOT NULL DEFAULT 0,        -- 取得、處分：成本
  acc_depr    NUMERIC(14,0) NOT NULL DEFAULT 0,        -- 處分時累計折舊
  proceeds    NUMERIC(14,0) NOT NULL DEFAULT 0,        -- 出售價款
  gain        NUMERIC(14,0) NOT NULL DEFAULT 0,        -- 處分損益（正＝利益）
  contra_code VARCHAR(10)   NOT NULL DEFAULT '',
  bank_code   VARCHAR(8)    NOT NULL DEFAULT '',
  bank_txn_id BIGINT,
  voucher_no  VARCHAR(16),
  memo        VARCHAR(100)  NOT NULL DEFAULT '',
  created_by  VARCHAR(10)   NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ao_fa_change_x1 ON ao_fa_change (asset_id);

CREATE TABLE IF NOT EXISTS ao_fa_depr_run (
  id         BIGSERIAL     PRIMARY KEY,
  period     CHAR(7)       NOT NULL UNIQUE,
  run_date   DATE          NOT NULL,                   -- 傳票日＝月底
  total      NUMERIC(14,0) NOT NULL,
  cnt        INTEGER       NOT NULL,
  voucher_no VARCHAR(16),
  run_by     VARCHAR(10)   NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ   NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ao_fa_depr (
  run_id   BIGINT        NOT NULL,
  asset_id BIGINT        NOT NULL,
  period   CHAR(7)       NOT NULL,
  amount   NUMERIC(14,0) NOT NULL,
  PRIMARY KEY (asset_id, period)
);

CREATE TABLE IF NOT EXISTS ao_fa_count_batch (
  id          BIGSERIAL    PRIMARY KEY,
  count_no    VARCHAR(14)  NOT NULL UNIQUE,            -- FC + 民國年月日 + 4 碼
  count_date  DATE         NOT NULL,
  status      VARCHAR(4)   NOT NULL DEFAULT '盤點中',  -- 盤點中 / 已完成
  note        VARCHAR(100) NOT NULL DEFAULT '',
  created_by  VARCHAR(10)  NOT NULL DEFAULT '',
  finished_by VARCHAR(10)  NOT NULL DEFAULT '',
  finished_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS ao_fa_count (
  id              BIGSERIAL    PRIMARY KEY,
  batch_id        BIGINT       NOT NULL,
  asset_id        BIGINT       NOT NULL,
  book_location   VARCHAR(40)  NOT NULL DEFAULT '',
  book_custodian  VARCHAR(30)  NOT NULL DEFAULT '',
  result          VARCHAR(6)   NOT NULL DEFAULT '',    -- 相符 / 短少 / 位置不符 / 待報廢
  actual_location VARCHAR(40)  NOT NULL DEFAULT '',
  note            VARCHAR(100) NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS ao_fa_count_x1 ON ao_fa_count (batch_id);
-- 固定資產、累計折舊科目設為有子帳（由本作業產生傳票）
UPDATE gl_accounts SET ctrl = TRUE WHERE code IN ('1302', '1303', '1304', '1305', '1306', '1312', '1313', '1314', '1315', '1316', '1401', '1402');

-- ═════════ 第六階段：庶務採購（v1.15）═════════
-- 傳票明細加部門（費用依部門入帳；其他來源空白）
ALTER TABLE gl_voucher_line ADD COLUMN IF NOT EXISTS dept_code VARCHAR(8) NOT NULL DEFAULT '';
INSERT INTO gl_accounts (code, name, category, dc) VALUES
  ('2113', '應付帳款－廠商', '負債', 'C'),
  ('2173', '代扣補充保費', '負債', 'C')
ON CONFLICT (code) DO NOTHING;
UPDATE gl_accounts SET fs_line = '應付款項' WHERE code IN ('2113', '2173') AND fs_line = '';
UPDATE gl_accounts SET ctrl = TRUE WHERE code = '2113';

-- 部門（依組織圖；parent_code＝上層處）
CREATE TABLE IF NOT EXISTS ao_dept (
  code        VARCHAR(8)  PRIMARY KEY,
  name        VARCHAR(30) NOT NULL,
  parent_code VARCHAR(8)  NOT NULL DEFAULT '',
  kind        VARCHAR(4)  NOT NULL DEFAULT '部',     -- 處 / 部 / 中心 / 室
  sort        INTEGER     NOT NULL DEFAULT 0,
  active      BOOLEAN     NOT NULL DEFAULT true
);
INSERT INTO ao_dept (code, name, parent_code, kind, sort) VALUES
  ('BOD', '董事會', '', '室', 1), ('AUD', '稽核部', 'BOD', '部', 2), ('GM', '總經理室', '', '室', 3),
  ('RSK', '風險管理部', 'GM', '部', 4), ('CMP', '法令遵循部', 'GM', '部', 5),
  ('S00', '營業處', 'GM', '處', 10), ('S01', '整合行銷部', 'S00', '部', 11), ('S02', '高雄服務中心', 'S00', '中心', 12),
  ('S03', '台南服務中心', 'S00', '中心', 13), ('S04', '台中服務中心', 'S00', '中心', 14), ('S05', '新竹服務中心', 'S00', '中心', 15),
  ('S06', '桃園服務中心', 'S00', '中心', 16), ('S07', '花東服務中心', 'S00', '中心', 17),
  ('P00', '商品處', 'GM', '處', 20), ('P01', '理賠客服部', 'P00', '部', 21), ('P02', '核保再保部', 'P00', '部', 22),
  ('A00', '行政處', 'GM', '處', 30), ('A01', '數位行銷部', 'A00', '部', 31), ('A02', '永續行政部', 'A00', '部', 32), ('A03', '數位創新部', 'A00', '部', 33),
  ('F00', '財務處', 'GM', '處', 40), ('F01', '財務股務部', 'F00', '部', 41), ('F02', '精算企劃部', 'F00', '部', 42)
ON CONFLICT (code) DO NOTHING;

-- 授權人員（簽核權限）：level 1 部門主管、2 處長、3 總經理、4 董事長
CREATE TABLE IF NOT EXISTS ao_pu_approver (
  emp_code  VARCHAR(10) PRIMARY KEY,
  name      VARCHAR(30) NOT NULL,
  dept_code VARCHAR(8)  NOT NULL,
  title     VARCHAR(20) NOT NULL DEFAULT '',
  level     SMALLINT    NOT NULL,
  active    BOOLEAN     NOT NULL DEFAULT true
);
-- 授權分權表：單據別 × 金額上限 → 核准層級（max_amount NULL＝無上限）
CREATE TABLE IF NOT EXISTS ao_pu_auth (
  id         BIGSERIAL   PRIMARY KEY,
  doc_type   VARCHAR(2)  NOT NULL,     -- PR 請購 / PO 採購 / AP 請款付款
  max_amount NUMERIC(14,0),
  level      SMALLINT    NOT NULL
);
INSERT INTO ao_pu_auth (doc_type, max_amount, level)
SELECT d, m, l FROM (VALUES ('PR', 30000, 1), ('PR', 300000, 2), ('PR', 1000000, 3), ('PR', NULL, 4),
  ('PO', 30000, 1), ('PO', 300000, 2), ('PO', 1000000, 3), ('PO', NULL, 4),
  ('AP', 30000, 1), ('AP', 300000, 2), ('AP', 1000000, 3), ('AP', NULL, 4)) v(d, m, l)
WHERE NOT EXISTS (SELECT 1 FROM ao_pu_auth);
-- 參數（可調整）
CREATE TABLE IF NOT EXISTS ao_pu_param (
  key   VARCHAR(20)   PRIMARY KEY,
  value NUMERIC(14,4) NOT NULL,
  label VARCHAR(60)   NOT NULL DEFAULT ''
);
INSERT INTO ao_pu_param (key, value, label) VALUES
  ('quote_min', 50000, '採購金額達此金額需附報價（元）'),
  ('quote_count', 3, '需附報價家數'),
  ('fa_threshold', 80000, '固定資產資本化門檻（單價，元）'),
  ('wht_rate', 0.10, '代扣所得稅率'),
  ('wht_free', 2000, '單次扣繳稅額不超過此金額免扣繳（元）'),
  ('nhi_rate', 0.0211, '二代健保補充保費費率'),
  ('nhi_min', 20000, '補充保費單次給付門檻（元，達此金額才扣）'),
  ('pay_days', 30, '預設付款天數（發票日起）'),
  ('self_approve', 1, '可核准自己建立的單據（1 可、0 不可）')
ON CONFLICT (key) DO NOTHING;

-- 品項類別：費用科目；資產類別單價達門檻自動轉固定資產
CREATE TABLE IF NOT EXISTS ao_pu_item_cat (
  code        VARCHAR(6)  PRIMARY KEY,
  name        VARCHAR(30) NOT NULL,
  exp_code    VARCHAR(10) NOT NULL,             -- 費用科目（資產類未達門檻時也用這個）
  fa_category VARCHAR(6)  NOT NULL DEFAULT '',  -- 固定資產類別（空白＝費用類）
  active      BOOLEAN     NOT NULL DEFAULT true
);
INSERT INTO ao_pu_item_cat (code, name, exp_code, fa_category) VALUES
  ('STAT', '文具用品', '6103', ''), ('PRNT', '印刷及耗材', '6103', ''), ('REPR', '修繕', '6107', ''),
  ('MAIN', '維護及服務', '6117', ''), ('IT', '資訊服務', '6119', ''), ('RENT', '房租', '6102', ''),
  ('POST', '郵電', '6106', ''), ('UTIL', '水電瓦斯', '6109', ''), ('FREI', '運費', '6105', ''),
  ('TRN', '訓練', '6120', ''), ('ADV', '廣告', '6108', ''), ('MISC', '其他', '6199', ''),
  ('COMP', '電腦設備', '6199', 'COMP'), ('OFFC', '辦公設備', '6199', 'OFFC'), ('SOFT', '電腦軟體', '6119', 'SOFT'), ('LHI', '裝修工程', '6107', 'LHI')
ON CONFLICT (code) DO NOTHING;

-- 廠商（kind 公司／個人；個人需身分證字號供扣繳申報）
CREATE TABLE IF NOT EXISTS ao_vendor (
  code         VARCHAR(8)   PRIMARY KEY,           -- V0001
  name         VARCHAR(60)  NOT NULL,
  kind         VARCHAR(2)   NOT NULL DEFAULT '公司',
  tax_id       VARCHAR(10)  NOT NULL DEFAULT '',   -- 統編或身分證字號
  contact      VARCHAR(30)  NOT NULL DEFAULT '',
  phone        VARCHAR(20)  NOT NULL DEFAULT '',
  email        VARCHAR(60)  NOT NULL DEFAULT '',
  address      VARCHAR(100) NOT NULL DEFAULT '',
  bank_code    VARCHAR(7)   NOT NULL DEFAULT '',   -- 受款銀行代碼
  bank_account VARCHAR(16)  NOT NULL DEFAULT '',
  account_name VARCHAR(60)  NOT NULL DEFAULT '',
  pay_days     INTEGER,                            -- 空白＝參數 pay_days
  income_type  VARCHAR(2)   NOT NULL DEFAULT '',   -- 個人預設所得類別 9A/9B/51/92
  active       BOOLEAN      NOT NULL DEFAULT true,
  memo         VARCHAR(100) NOT NULL DEFAULT ''
);

-- 單據共用簽核紀錄
CREATE TABLE IF NOT EXISTS ao_pu_sign (
  id         BIGSERIAL    PRIMARY KEY,
  doc_type   VARCHAR(2)   NOT NULL,
  doc_id     BIGINT       NOT NULL,
  action     VARCHAR(4)   NOT NULL,   -- 送簽 / 核准 / 退回 / 撤回 / 作廢
  emp_code   VARCHAR(10)  NOT NULL DEFAULT '',
  emp_name   VARCHAR(30)  NOT NULL DEFAULT '',
  level      SMALLINT     NOT NULL DEFAULT 0,
  memo       VARCHAR(100) NOT NULL DEFAULT '',
  at         TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ao_pu_sign_x1 ON ao_pu_sign (doc_type, doc_id);

-- 請購
CREATE TABLE IF NOT EXISTS ao_pr (
  id          BIGSERIAL    PRIMARY KEY,
  pr_no       VARCHAR(16)  NOT NULL UNIQUE,
  dept_code   VARCHAR(8)   NOT NULL,
  requester   VARCHAR(30)  NOT NULL DEFAULT '',
  req_date    DATE         NOT NULL,
  need_date   DATE,
  purpose     VARCHAR(100) NOT NULL DEFAULT '',
  amount      NUMERIC(14,0) NOT NULL DEFAULT 0,
  status      VARCHAR(4)   NOT NULL DEFAULT '草稿',   -- 草稿 / 簽核中 / 已核准 / 退回 / 已轉採購 / 作廢
  need_level  SMALLINT     NOT NULL DEFAULT 0,
  created_by  VARCHAR(10)  NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ao_pr_line (
  id        BIGSERIAL     PRIMARY KEY,
  pr_id     BIGINT        NOT NULL,
  line_no   INTEGER       NOT NULL,
  item_cat  VARCHAR(6)    NOT NULL,
  item_name VARCHAR(60)   NOT NULL,
  spec      VARCHAR(100)  NOT NULL DEFAULT '',
  qty       NUMERIC(10,2) NOT NULL,
  unit      VARCHAR(6)    NOT NULL DEFAULT '',
  price     NUMERIC(14,0) NOT NULL DEFAULT 0,     -- 預估單價（含稅）
  amount    NUMERIC(14,0) NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ao_pr_line_x1 ON ao_pr_line (pr_id);

-- 採購
CREATE TABLE IF NOT EXISTS ao_po (
  id          BIGSERIAL    PRIMARY KEY,
  po_no       VARCHAR(16)  NOT NULL UNIQUE,
  pr_id       BIGINT,
  dept_code   VARCHAR(8)   NOT NULL,
  vendor_code VARCHAR(8)   NOT NULL,
  po_date     DATE         NOT NULL,
  deliver_date DATE,
  amount      NUMERIC(14,0) NOT NULL DEFAULT 0,  -- 含稅
  quote_reason VARCHAR(100) NOT NULL DEFAULT '',  -- 報價不足家數的說明（獨家、續約…）
  memo        VARCHAR(100) NOT NULL DEFAULT '',
  status      VARCHAR(4)   NOT NULL DEFAULT '草稿',   -- 草稿 / 簽核中 / 已核准 / 退回 / 部分驗收 / 已驗收 / 結案 / 作廢
  need_level  SMALLINT     NOT NULL DEFAULT 0,
  created_by  VARCHAR(10)  NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ao_po_line (
  id         BIGSERIAL     PRIMARY KEY,
  po_id      BIGINT        NOT NULL,
  pr_line_id BIGINT,
  line_no    INTEGER       NOT NULL,
  item_cat   VARCHAR(6)    NOT NULL,
  item_name  VARCHAR(60)   NOT NULL,
  spec       VARCHAR(100)  NOT NULL DEFAULT '',
  qty        NUMERIC(10,2) NOT NULL,
  unit       VARCHAR(6)    NOT NULL DEFAULT '',
  price      NUMERIC(14,0) NOT NULL,
  amount     NUMERIC(14,0) NOT NULL,
  recv_qty   NUMERIC(10,2) NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ao_po_line_x1 ON ao_po_line (po_id);
CREATE TABLE IF NOT EXISTS ao_po_quote (
  id          BIGSERIAL    PRIMARY KEY,
  po_id       BIGINT       NOT NULL,
  vendor_name VARCHAR(60)  NOT NULL,
  amount      NUMERIC(14,0) NOT NULL,
  quote_date  DATE,
  selected    BOOLEAN      NOT NULL DEFAULT false,
  memo        VARCHAR(100) NOT NULL DEFAULT ''
);

-- 驗收
CREATE TABLE IF NOT EXISTS ao_po_recv (
  id         BIGSERIAL    PRIMARY KEY,
  recv_no    VARCHAR(16)  NOT NULL UNIQUE,
  po_id      BIGINT       NOT NULL,
  recv_date  DATE         NOT NULL,
  receiver   VARCHAR(30)  NOT NULL DEFAULT '',
  memo       VARCHAR(100) NOT NULL DEFAULT '',
  status     VARCHAR(4)   NOT NULL DEFAULT '有效',   -- 有效 / 作廢
  created_by VARCHAR(10)  NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ao_po_recv_line (
  id         BIGSERIAL     PRIMARY KEY,
  recv_id    BIGINT        NOT NULL,
  po_line_id BIGINT        NOT NULL,
  qty        NUMERIC(10,2) NOT NULL,
  amount     NUMERIC(14,0) NOT NULL,
  location   VARCHAR(40)   NOT NULL DEFAULT '',
  custodian  VARCHAR(30)   NOT NULL DEFAULT '',
  fa_ids     BIGINT[]      NOT NULL DEFAULT '{}',   -- 自動建立的固定資產
  ap_line_id BIGINT                                -- 已請款
);
CREATE INDEX IF NOT EXISTS ao_po_recv_line_x1 ON ao_po_recv_line (recv_id);

-- 請款（應付帳款）
CREATE TABLE IF NOT EXISTS ao_ap (
  id          BIGSERIAL    PRIMARY KEY,
  ap_no       VARCHAR(16)  NOT NULL UNIQUE,
  vendor_code VARCHAR(8)   NOT NULL,
  dept_code   VARCHAR(8)   NOT NULL,
  ap_date     DATE         NOT NULL,            -- 立帳日（傳票日）
  inv_no      VARCHAR(20)  NOT NULL DEFAULT '', -- 發票／收據號碼
  inv_date    DATE,
  due_date    DATE         NOT NULL,
  amount      NUMERIC(14,0) NOT NULL DEFAULT 0, -- 含稅總額
  income_type VARCHAR(2)   NOT NULL DEFAULT '', -- 個人：9A 執行業務 / 9B 稿費 / 51 租金 / 92 其他
  wht         NUMERIC(14,0) NOT NULL DEFAULT 0,
  nhi         NUMERIC(14,0) NOT NULL DEFAULT 0,
  net         NUMERIC(14,0) NOT NULL DEFAULT 0,
  memo        VARCHAR(100) NOT NULL DEFAULT '',
  status      VARCHAR(4)   NOT NULL DEFAULT '草稿',  -- 草稿 / 簽核中 / 已核准 / 退回 / 已付款 / 作廢
  need_level  SMALLINT     NOT NULL DEFAULT 0,
  voucher_no  VARCHAR(16),
  pay_id      BIGINT,
  created_by  VARCHAR(10)  NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ao_ap_line (
  id           BIGSERIAL     PRIMARY KEY,
  ap_id        BIGINT        NOT NULL,
  line_no      INTEGER       NOT NULL,
  recv_line_id BIGINT,
  item_cat     VARCHAR(6)    NOT NULL,
  description  VARCHAR(100)  NOT NULL DEFAULT '',
  dept_code    VARCHAR(8)    NOT NULL,
  account_code VARCHAR(10)   NOT NULL,       -- 費用科目或固定資產科目
  amount       NUMERIC(14,0) NOT NULL,
  fa_ids       BIGINT[]      NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS ao_ap_line_x1 ON ao_ap_line (ap_id);

-- 付款（批次；每家廠商一筆銀存支出）
CREATE TABLE IF NOT EXISTS ao_ap_pay (
  id         BIGSERIAL    PRIMARY KEY,
  pay_no     VARCHAR(16)  NOT NULL UNIQUE,
  pay_date   DATE         NOT NULL,
  bank_code  VARCHAR(8)   NOT NULL,
  amount     NUMERIC(14,0) NOT NULL,       -- 實付合計
  status     VARCHAR(4)   NOT NULL DEFAULT '有效',
  voucher_no VARCHAR(16),
  created_by VARCHAR(10)  NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ  NOT NULL DEFAULT now()
);
ALTER TABLE ao_fa_asset ADD COLUMN IF NOT EXISTS recv_line_id BIGINT;
`;
