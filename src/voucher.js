/**
 * （財會系統）傳票開立：由保批單帳款檔 ao_plyedr_prem 批次產生會計傳票
 *
 * 事件（每天、每種事件各開一張傳票；同一筆帳款同一事件只會開一次）
 *   ISSUE   出單立帳（依出單日 dplyend）  轉帳傳票
 *           借 應收保費（逐張保單）／貸 保費收入（依保單字軌對應科目，彙總）：出單保費＝實收保費
 *           營業稅不在出單時計提，改由「營業稅」作業依申報期整期計算（銷售額＝應稅保費 − 自留賠款）
 *   RECEIPT 收費沖銷（frcvpay = P，依繳費日 dpay）  收入傳票
 *           借 銀行存款（彙總）
 *           貸 應收保費（逐張保單）
 *           同時寫入銀行存款檔 ao_bank_txn（依收費單號逐筆存入），帳款檔回寫收費製票號碼／日期
 *   CLAIM   理賠結案立帳（理賠帳款檔 ao_stl_close，依賠案日 dclose）  轉帳傳票
 *           借 保險賠款（依明細險類 insure_kind＝科目代碼，彙總）
 *           貸 應付保險賠款（逐案，子帳欄位放賠款號碼）
 *   PAYMENT 理賠付款（付款單 claim_pay，已付款，依付款日 pay_date）  支出傳票
 *           借 應付保險賠款（逐案，子帳欄位放賠款號碼）／貸 銀行存款（彙總）
 *           同時壓付款單、銀行存款檔（支出）的傳票號碼
 *
 *   COMMIT  佣金立帳（佣金帳款檔 ao_commit，依出單日 dplyend）  轉帳傳票
 *           借 佣金支出（依明細險類 insure_kind＝科目代碼，彙總）／貸 應付佣金（依受款人：保經代號／公司業代代號）
 *   REFUND  退保費（退費單 refund_pay，依退費日）  支出傳票：借 應收保費（逐張保單）／貸 銀行存款
 *   ※ 批單（批加／批減／退保／註銷）跟出單立帳一起開；減費、退費借貸相反（借 保費收入／貸 應收保費）
 *   CPAY    佣金付款（佣金對帳單 comm_stmt，已付款，依付款日 pay_date）  支出傳票
 *           借 應付佣金（依受款人）／貸 銀行存款（實付）、代扣稅款（扣繳）
 *
 * 科目代碼、保單字軌對應的收入科目與營業稅率都放在資料表，可直接在 DB 修改
 */

const VOUCHER_SCHEMA = `
-- ═════════ 傳票 ═════════
-- 會計科目（範例科目表，可直接修改名稱或新增）
CREATE TABLE IF NOT EXISTS gl_accounts (
  code     VARCHAR(10) PRIMARY KEY,
  name     VARCHAR(60) NOT NULL,
  category VARCHAR(4)  NOT NULL,             -- 資產 / 負債 / 權益 / 收入 / 費用
  dc       CHAR(1)     NOT NULL,             -- 正常餘額方向 D 借 / C 貸
  active   BOOLEAN     NOT NULL DEFAULT true
);

-- 共用科目對照（應收保費、銀行存款、應付營業稅）
CREATE TABLE IF NOT EXISTS gl_account_map (
  map_key      VARCHAR(20) PRIMARY KEY,      -- AR / BANK / TAX
  account_code VARCHAR(10) NOT NULL REFERENCES gl_accounts(code),
  note         VARCHAR(60) NOT NULL DEFAULT ''
);

-- 保單字軌 → 保費收入科目、營業稅率（新增險種時加一筆即可）
CREATE TABLE IF NOT EXISTS gl_premium_map (
  prefix       VARCHAR(4)  PRIMARY KEY,      -- 保單號碼字軌：PF / CC / AC …
  label        VARCHAR(30) NOT NULL,
  revenue_code VARCHAR(10) NOT NULL REFERENCES gl_accounts(code),
  tax_rate     NUMERIC(5,4) NOT NULL DEFAULT 0.05   -- 0.05 = 5%；強制汽車責任保險 0（免列營業稅銷售額）
);

-- 傳票主檔
CREATE TABLE IF NOT EXISTS gl_voucher (
  voucher_no VARCHAR(16) PRIMARY KEY,        -- V + 民國年月日 + 4 碼
  vdate      DATE        NOT NULL,           -- 傳票日期
  vtype      VARCHAR(10) NOT NULL,           -- ISSUE 出單立帳 / RECEIPT 收費沖銷
  vkind      VARCHAR(6)  NOT NULL,           -- 轉帳傳票 / 收入傳票
  summary    VARCHAR(100) NOT NULL DEFAULT '',
  total_dr   NUMERIC(14,0) NOT NULL,
  total_cr   NUMERIC(14,0) NOT NULL,
  doc_count  INTEGER     NOT NULL DEFAULT 0, -- 來源帳款筆數
  status     VARCHAR(4)  NOT NULL DEFAULT '已開立',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (total_dr = total_cr)
);
CREATE INDEX IF NOT EXISTS gl_voucher_x1 ON gl_voucher (vdate, vtype);

-- 傳票明細
CREATE TABLE IF NOT EXISTS gl_voucher_line (
  voucher_no   VARCHAR(16) NOT NULL REFERENCES gl_voucher(voucher_no),
  line_no      INTEGER     NOT NULL,
  account_code VARCHAR(10) NOT NULL REFERENCES gl_accounts(code),
  dr           NUMERIC(14,0) NOT NULL DEFAULT 0,
  cr           NUMERIC(14,0) NOT NULL DEFAULT 0,
  ipolicy1     VARCHAR(20) NOT NULL DEFAULT '',  -- 子帳：保單號碼（彙總列空白）
  memo         VARCHAR(100) NOT NULL DEFAULT '',
  PRIMARY KEY (voucher_no, line_no)
);
CREATE INDEX IF NOT EXISTS gl_voucher_line_x1 ON gl_voucher_line (ipolicy1) WHERE ipolicy1 <> '';
CREATE INDEX IF NOT EXISTS gl_voucher_line_x2 ON gl_voucher_line (account_code);

-- 帳款 → 傳票對照（同一筆帳款同一事件只開一次）
CREATE TABLE IF NOT EXISTS gl_voucher_src (
  ledger_id  BIGINT      NOT NULL,
  vtype      VARCHAR(10) NOT NULL,
  voucher_no VARCHAR(16) NOT NULL REFERENCES gl_voucher(voucher_no),
  PRIMARY KEY (ledger_id, vtype)
);

-- ═════════ 銀行存款檔 ═════════
-- 銀行帳戶（is_default = 收費存入帳戶）
CREATE TABLE IF NOT EXISTS ao_bank_accounts (
  bank_code    VARCHAR(8)  PRIMARY KEY,       -- 內部帳戶代號
  bank_name    VARCHAR(40) NOT NULL,          -- 銀行／分行
  account_no   VARCHAR(20) NOT NULL DEFAULT '',
  account_code VARCHAR(10) NOT NULL REFERENCES gl_accounts(code),  -- 對應會計科目
  is_default   BOOLEAN     NOT NULL DEFAULT false,
  active       BOOLEAN     NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_bank_accounts_default ON ao_bank_accounts (is_default) WHERE is_default;

-- 銀行存款異動明細（存入 D／提出 C）
CREATE TABLE IF NOT EXISTS ao_bank_txn (
  id         BIGSERIAL   PRIMARY KEY,
  txn_date   DATE        NOT NULL,
  bank_code  VARCHAR(8)  NOT NULL REFERENCES ao_bank_accounts(bank_code),
  dc         CHAR(1)     NOT NULL CHECK (dc IN ('D', 'C')),
  amount     NUMERIC(14,0) NOT NULL CHECK (amount > 0),
  summary    VARCHAR(100) NOT NULL DEFAULT '',
  ref_no     VARCHAR(12) NOT NULL DEFAULT '',  -- 收費單號（R…）
  pay_cond   VARCHAR(1)  NOT NULL DEFAULT '',  -- 付款狀況 1 現金 2 開票 3 匯款 4 信用卡 5 電子支付
  voucher_no VARCHAR(16) REFERENCES gl_voucher(voucher_no),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bank_txn_x1 ON ao_bank_txn (bank_code, txn_date);
ALTER TABLE ao_bank_txn ADD COLUMN IF NOT EXISTS suspense_id BIGINT;   -- 來源暫收保費檔

-- 暫收保費檔：金流入帳先立暫收，沖銷到帳款後才立銀行存款檔
CREATE TABLE IF NOT EXISTS prem_suspense (
  id          BIGSERIAL   PRIMARY KEY,
  rcv_no      VARCHAR(12) NOT NULL UNIQUE,     -- 收費單號 R + 民國年月日 + 4 碼（沖銷後寫入帳款檔 ipay）
  rcv_date    DATE        NOT NULL,            -- 入帳日
  source      VARCHAR(20) NOT NULL,            -- car-online 汽車險網投 / fire-pay 住火繳費 / bank 銀行匯入
  ref_no      VARCHAR(40) NOT NULL DEFAULT '', -- 報價單號／外部單號
  payer       VARCHAR(120) NOT NULL DEFAULT '',
  amount      NUMERIC(14,0) NOT NULL CHECK (amount > 0),
  pay_cond    VARCHAR(1)  NOT NULL DEFAULT '', -- 1 現金 2 開票 3 匯款 4 信用卡 5 電子支付
  status      VARCHAR(4)  NOT NULL DEFAULT '未沖銷',  -- 未沖銷 / 已沖銷
  matched_at  TIMESTAMPTZ,
  bank_txn_id BIGINT,                          -- 沖銷後建立的銀行存款檔
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS prem_suspense_x1 ON prem_suspense (rcv_date, status);
CREATE INDEX IF NOT EXISTS bank_txn_x2 ON ao_bank_txn (voucher_no);

-- 範例科目（已存在不覆蓋，保留在 DB 改過的內容）
INSERT INTO gl_accounts (code, name, category, dc) VALUES
  ('1113', '銀行存款',                     '資產', 'D'),
  ('1151', '應收保費',                     '資產', 'D'),
  ('2131', '應付營業稅',                   '負債', 'C'),
  ('4111', '保費收入－火災保險',           '收入', 'C'),
  ('4121', '保費收入－強制汽車責任保險',   '收入', 'C'),
  ('4122', '保費收入－任意汽車保險',       '收入', 'C'),
  ('4131', '保費收入－旅行平安保險',       '收入', 'C'),
  ('2141', '應付保險賠款',                 '負債', 'C'),
  ('5111', '保險賠款－強制汽車責任保險',   '費用', 'D'),
  ('5112', '保險賠款－任意汽車保險',       '費用', 'D'),
  ('5191', '營業稅',                       '費用', 'D'),
  ('2171', '代扣稅款',                     '負債', 'C')
ON CONFLICT (code) DO NOTHING;

INSERT INTO gl_account_map (map_key, account_code, note) VALUES
  ('AR',   '1151', '應收保費'),
  ('BANK', '1113', '收費入帳銀行'),
  ('TAX',  '2131', '應付營業稅'),
  ('CLAIM_AP', '2141', '理賠結案應付賠款'),
  ('TAX_EXP', '5191', '營業稅（整期計算、公司負擔）'),
  ('WHT', '2171', '代扣稅款')
ON CONFLICT (map_key) DO NOTHING;

INSERT INTO ao_bank_accounts (bank_code, bank_name, account_no, account_code, is_default) VALUES
  ('B001', '保費收費專戶（請改為實際銀行）', '', '1113', true)
ON CONFLICT (bank_code) DO NOTHING;

INSERT INTO gl_premium_map (prefix, label, revenue_code, tax_rate) VALUES
  ('PF', '住宅火災保險',         '4111', 0.05),
  ('CC', '強制汽車責任保險',     '4121', 0),
  ('AC', '任意汽車保險',         '4122', 0.05),
  ('TA', '旅行平安保險',         '4131', 0.05)
ON CONFLICT (prefix) DO NOTHING;
`;

/** 記憶體模式（本機無 DB）用的預設設定，內容同上方種子資料 */
const DEFAULT_GL = {
  accounts: [
    { code: '1113', name: '銀行存款', category: '資產', dc: 'D' },
    { code: '1151', name: '應收保費', category: '資產', dc: 'D' },
    { code: '2131', name: '應付營業稅', category: '負債', dc: 'C' },
    { code: '4111', name: '保費收入－火災保險', category: '收入', dc: 'C' },
    { code: '4121', name: '保費收入－強制汽車責任保險', category: '收入', dc: 'C' },
    { code: '4122', name: '保費收入－任意汽車保險', category: '收入', dc: 'C' },
    { code: '4131', name: '保費收入－旅行平安保險', category: '收入', dc: 'C' },
    { code: '2141', name: '應付保險賠款', category: '負債', dc: 'C' },
    { code: '5111', name: '保險賠款－強制汽車責任保險', category: '費用', dc: 'D' },
    { code: '5112', name: '保險賠款－任意汽車保險', category: '費用', dc: 'D' },
    { code: '5191', name: '營業稅', category: '費用', dc: 'D' },
    { code: '2151', name: '應付佣金', category: '負債', dc: 'C' },
    { code: '2171', name: '代扣稅款', category: '負債', dc: 'C' },
    { code: '5121', name: '佣金支出－火災保險', category: '費用', dc: 'D' },
    { code: '5122', name: '佣金支出－強制汽車責任保險', category: '費用', dc: 'D' },
    { code: '5123', name: '佣金支出－任意汽車保險', category: '費用', dc: 'D' },
    { code: '5124', name: '佣金支出－旅行平安保險', category: '費用', dc: 'D' },
  ],
  map: { AR: '1151', BANK: '1113', TAX: '2131', TAX_EXP: '5191', CLAIM_AP: '2141', COMM_AP: '2151', WHT: '2171' },
  premium: {
    PF: { label: '住宅火災保險', revenue_code: '4111', tax_rate: 0.05 },
    CC: { label: '強制汽車責任保險', revenue_code: '4121', tax_rate: 0 },
    AC: { label: '任意汽車保險', revenue_code: '4122', tax_rate: 0.05 },
    TA: { label: '旅行平安保險', revenue_code: '4131', tax_rate: 0.05 },
  },
};

const VTYPES = {
  ISSUE: { kind: '轉帳傳票', label: '出單立帳' },
  RECEIPT: { kind: '收入傳票', label: '收費沖銷' },
  CLAIM: { kind: '轉帳傳票', label: '理賠結案' },
  PAYMENT: { kind: '支出傳票', label: '理賠付款' },
  COMMIT: { kind: '轉帳傳票', label: '佣金立帳' },
  CPAY: { kind: '支出傳票', label: '佣金付款' },
  REFUND: { kind: '支出傳票', label: '退保費' },
  RESERVE: { kind: '轉帳傳票', label: '準備金提存' },
  VAT: { kind: '轉帳傳票', label: '營業稅' },
  VATPAY: { kind: '支出傳票', label: '繳納營業稅' },
  RI: { kind: '轉帳傳票', label: '再保分出' },
  MANUAL: { kind: '轉帳傳票', label: '人工傳票' },
  OPEN: { kind: '轉帳傳票', label: '開帳' },
  RISET: { kind: '轉帳傳票', label: '再保帳單結算' },
  SUSPIN: { kind: '收入傳票', label: '立暫收' },
  SMATCH: { kind: '轉帳傳票', label: '暫收沖銷' },
  SREFUND: { kind: '支出傳票', label: '溢收退款' },
  CSETTLE: { kind: '收入傳票', label: '信用卡撥款' },
  BANKADJ: { kind: '轉帳傳票', label: '銀存異動' },
  NRCLR: { kind: '收入傳票', label: '應收票據兌現' },
  NRBNC: { kind: '轉帳傳票', label: '退票' },
  NPCLR: { kind: '支出傳票', label: '應付票據兌現' },
  NPISSUE: { kind: '轉帳傳票', label: '開票（其他）' },
  FAACQ: { kind: '轉帳傳票', label: '資產取得' },
  FADEPR: { kind: '轉帳傳票', label: '提列折舊' },
  FADISP: { kind: '轉帳傳票', label: '資產處分' },
  APBILL: { kind: '轉帳傳票', label: '應付立帳' },
  APPAY: { kind: '支出傳票', label: '廠商付款' },
  REVERSAL: { kind: '轉帳傳票', label: '沖正' },
};

const prefixOf = (policyNo) => (String(policyNo).match(/^[A-Z]+/) || [''])[0];
const roc = (iso) => { const [y, m, d] = String(iso).slice(0, 10).split('-'); return `${Number(y) - 1911}${m}${d}`; };
const amountOf = (row) => Math.round(Number(row.mprem_nt) || Number(row.mprem) || 0);

/** 營業稅外加（公司負擔）：稅額 = 保費 × 稅率，四捨五入到元 */
function taxOf(premium, rate) {
  const r = Number(rate) || 0;
  return r > 0 ? Math.sign(premium) * Math.round(Math.abs(premium) * r) : 0; // 批減／退保為負數，與原保單對稱四捨五入
}

/** 依正負放借方或貸方 */
const sideLine = (code, amt, ipolicy1, memo, debitWhenPositive) => {
  const dr = debitWhenPositive ? amt > 0 : amt < 0;
  return { account_code: code, dr: dr ? Math.abs(amt) : 0, cr: dr ? 0 : Math.abs(amt), ipolicy1, memo };
};

/**
 * 由待開立的帳款組出傳票（純計算，不寫 DB）
 * issueRows：尚未開立「出單立帳」的帳款；receiptRows：尚未開立「收費沖銷」的帳款
 * 回傳 { vouchers: [{ vtype, vkind, vdate, summary, lines, ledgerIds, totalDr, totalCr }], skipped: [{ ipolicy1, vtype, reason }] }
 */
function buildVouchers(issueRows, receiptRows, gl, claimRows = [], paymentRows = [], { commitRows = [], cpayRows = [], refundRows = [] } = {}) {
  const skipped = [];
  const vouchers = [];
  const name = (code) => (gl.accounts.find((a) => a.code === code) || {}).name || code;

  const byDay = (rows, dateKey) => {
    const m = new Map();
    for (const r of rows) {
      const d = String(r[dateKey] || '').slice(0, 10);
      if (!m.has(d)) m.set(d, []);
      m.get(d).push(r);
    }
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
  };
  const finish = (v) => {
    v.lines = v.lines.map((l, i) => ({ line_no: i + 1, ...l, account_name: name(l.account_code) }));
    v.totalDr = v.lines.reduce((s, l) => s + l.dr, 0);
    v.totalCr = v.lines.reduce((s, l) => s + l.cr, 0);
    if (v.totalDr !== v.totalCr) throw new Error(`傳票借貸不平衡（${v.vdate} ${v.vtype}）`);
    vouchers.push(v);
  };

  // 出單立帳
  for (const [day, rows] of byDay(issueRows, 'dplyend')) {
    const debits = [];
    const credits = new Map(); // 科目 → 金額
    const ids = [];
    for (const r of rows) {
      const amt = amountOf(r);
      const pm = gl.premium[prefixOf(r.ipolicy1)];
      if (!pm) { skipped.push({ ipolicy1: r.ipolicy1, vtype: 'ISSUE', reason: `保單字軌 ${prefixOf(r.ipolicy1) || '(無)'} 未設定收入科目（gl_premium_map）` }); continue; }
      if (!amt) { skipped.push({ ipolicy1: r.ipolicy1, vtype: 'ISSUE', reason: '保費為 0' }); continue; }
      const end = String(r.iendorse || '').trim();
      // 批單（批加／批減／退保／註銷）：加費同原保單；減費、退費借貸相反（借 保費收入／貸 應收保費）
      debits.push(sideLine(gl.map.AR, amt, r.ipolicy1, `${pm.label}${end ? ` 批單 ${end}` : ''} ${r.nassured || ''}`.trim(), true));
      credits.set(pm.revenue_code, (credits.get(pm.revenue_code) || 0) + amt);
      ids.push(r.id);
    }
    if (!ids.length) continue;
    const creditLines = [...credits.entries()].sort(([a], [b]) => a.localeCompare(b)).filter(([, a]) => a)
      .map(([code, amt]) => sideLine(code, amt, '', amt > 0 ? '保費收入' : '保費收入（批減／退保）', false));
    finish({
      vtype: 'ISSUE', vkind: VTYPES.ISSUE.kind, vdate: day,
      summary: `${roc(day)} 出單立帳 ${ids.length} 筆`,
      lines: [...debits, ...creditLines], ledgerIds: ids,
    });
  }

  // 收費沖銷
  for (const [day, rows] of byDay(receiptRows, 'dpay')) {
    const credits = [];
    const ids = [];
    const deposits = new Map(); // 收費單號 → 銀行存款檔一筆
    let total = 0;
    for (const r of rows) {
      const amt = amountOf(r);
      if (amt <= 0) { skipped.push({ ipolicy1: r.ipolicy1, vtype: 'RECEIPT', reason: '保費為 0' }); continue; }
      credits.push({ account_code: gl.map.AR, dr: 0, cr: amt, ipolicy1: r.ipolicy1, memo: `收費 ${r.nassured || ''}`.trim() });
      total += amt;
      ids.push(r.id);
      const ref = String(r.ipay || '').trim();
      const key = ref || `#${r.id}`;
      const dep = deposits.get(key) || { ref_no: ref, pay_cond: String(r.fpay_cond || '').trim(), amount: 0, policies: [], bank_txn_id: r.bank_txn_id || null };
      dep.amount += amt;
      dep.policies.push(String(r.ipolicy1).trim());
      deposits.set(key, dep);
    }
    if (!ids.length) continue;
    finish({
      vtype: 'RECEIPT', vkind: VTYPES.RECEIPT.kind, vdate: day,
      summary: `${roc(day)} 保費收款 ${ids.length} 筆`,
      lines: [{ account_code: gl.map.BANK, dr: total, cr: 0, ipolicy1: '', memo: '保費收款' }, ...credits],
      ledgerIds: ids,
      bankTxns: [...deposits.values()].map((d) => ({
        bank_txn_id: d.bank_txn_id, amount: d.amount, ref_no: d.ref_no, pay_cond: d.pay_cond,
        summary: `保費收款 ${d.policies.join('、')}`.slice(0, 100),
      })),
    });
  }

  // 理賠結案：借 保險賠款（依險類）／貸 應付保險賠款（逐案）
  const apCode = gl.map.CLAIM_AP || '2141';
  for (const [day, rows] of byDay(claimRows, 'dclose')) {
    const debits = new Map();
    const credits = [];
    const ids = [];
    for (const r of rows) {
      const iclose = String(r.iclose).trim();
      const dtl = (r.details || []).filter((d) => Number(d.mstl_nt) > 0);
      const bad = dtl.find((d) => !gl.accounts.some((a) => a.code === String(d.insure_kind).trim()));
      if (!dtl.length) { skipped.push({ ipolicy1: iclose, vtype: 'CLAIM', reason: '賠款金額為 0' }); continue; }
      if (bad) { skipped.push({ ipolicy1: iclose, vtype: 'CLAIM', reason: `險類 ${String(bad.insure_kind).trim()} 不是會計科目（gl_accounts）` }); continue; }
      let total = 0;
      for (const d of dtl) {
        const code = String(d.insure_kind).trim();
        const amt = Math.round(Number(d.mstl_nt));
        debits.set(code, (debits.get(code) || 0) + amt);
        total += amt;
      }
      credits.push({ account_code: apCode, dr: 0, cr: total, ipolicy1: iclose,
        memo: `理賠 ${String(r.iclaim || '').trim()} 保單 ${String(r.ipolicy1 || '').trim()}`.trim() });
      ids.push(r.id);
    }
    if (!ids.length) continue;
    finish({
      vtype: 'CLAIM', vkind: VTYPES.CLAIM.kind, vdate: day,
      summary: `${roc(day)} 理賠結案 ${ids.length} 件`,
      lines: [...[...debits.entries()].sort(([a], [b]) => a.localeCompare(b))
        .map(([code, amt]) => ({ account_code: code, dr: amt, cr: 0, ipolicy1: '', memo: '保險賠款' })), ...credits],
      ledgerIds: ids,
    });
  }

  // 理賠付款：借 應付保險賠款（逐案）／貸 銀行存款（彙總）
  for (const [day, rows] of byDay(paymentRows, 'pay_date')) {
    const debits = [];
    const notes = [];
    const ids = [];
    const txns = [];
    let total = 0;
    for (const r of rows) {
      const amt = Math.round(Number(r.amount));
      if (!(amt > 0)) { skipped.push({ ipolicy1: r.pay_no, vtype: 'PAYMENT', reason: '付款金額為 0' }); continue; }
      debits.push({ account_code: apCode, dr: amt, cr: 0, ipolicy1: String(r.iclose).trim(),
        memo: `付款 ${String(r.pay_no).trim()} ${String(r.payee_name || '').trim()}`.trim() });
      // 開票（票據管理）：貸 應付票據（子帳＝開票單號）；其餘貸 銀行存款
      if (r.note_no) notes.push({ account_code: gl.map.NOTE_P || '2101', dr: 0, cr: amt, ipolicy1: String(r.note_no).trim(), memo: `開票 ${String(r.check_no || '').trim()} ${String(r.payee_name || '').trim()}`.trim() });
      else total += amt;
      ids.push(r.id);
      if (r.bank_txn_id) txns.push({ bank_txn_id: r.bank_txn_id });
    }
    if (!ids.length) continue;
    finish({
      vtype: 'PAYMENT', vkind: total ? VTYPES.PAYMENT.kind : '轉帳傳票', vdate: day,
      summary: `${roc(day)} 理賠付款 ${ids.length} 筆`,
      lines: [...debits, ...(total ? [{ account_code: gl.map.BANK, dr: 0, cr: total, ipolicy1: '', memo: '理賠付款' }] : []), ...notes],
      ledgerIds: ids, bankTxns: txns,
    });
  }

  // 佣金立帳：借 佣金支出（依險類）／貸 應付佣金（依受款人）
  const commAp = gl.map.COMM_AP || '2151';
  for (const [day, rows] of byDay(commitRows, 'dplyend')) {
    const debits = new Map();
    const credits = new Map(); // 受款人 → { amt, name }
    const ids = [];
    for (const r of rows) {
      const policy = String(r.ipolicy1).trim();
      const amt = Math.round(Number(r.mcommit_nt));
      const dtl = r.details || [];
      const bad = dtl.find((d) => !gl.accounts.some((a) => a.code === String(d.insure_kind).trim()));
      if (!amt) { skipped.push({ ipolicy1: policy, vtype: 'COMMIT', reason: '佣金為 0' }); continue; }
      if (!dtl.length) { skipped.push({ ipolicy1: policy, vtype: 'COMMIT', reason: '沒有佣金明細' }); continue; }
      if (bad) { skipped.push({ ipolicy1: policy, vtype: 'COMMIT', reason: `險類 ${String(bad.insure_kind).trim()} 不是會計科目（gl_accounts）` }); continue; }
      if (dtl.reduce((t, d) => t + Math.round(Number(d.mcommit_nt)), 0) !== amt) { skipped.push({ ipolicy1: policy, vtype: 'COMMIT', reason: '佣金明細合計與主檔不符' }); continue; }
      for (const d of dtl) {
        const code = String(d.insure_kind).trim();
        debits.set(code, (debits.get(code) || 0) + Math.round(Number(d.mcommit_nt)));
      }
      const payee = String(r.agent_type === 'B' ? r.ibroker : r.iofficer).trim();
      const c = credits.get(payee) || { amt: 0, n: 0, label: r.agent_type === 'B' ? '保經' : '公司業代' };
      c.amt += amt; c.n += 1;
      credits.set(payee, c);
      ids.push(r.id);
    }
    if (!ids.length) continue;
    const lines = [
      ...[...debits.entries()].sort(([a], [b]) => a.localeCompare(b)).filter(([, a]) => a).map(([code, a]) => sideLine(code, a, '', '佣金支出', true)),
      ...[...credits.entries()].sort(([a], [b]) => a.localeCompare(b)).filter(([, c]) => c.amt)
        .map(([payee, c]) => sideLine(commAp, c.amt, payee, `應付佣金 ${c.label} ${payee}（${c.n} 筆）`, false)),
    ];
    finish({ vtype: 'COMMIT', vkind: VTYPES.COMMIT.kind, vdate: day, summary: `${roc(day)} 佣金立帳 ${ids.length} 筆`, lines, ledgerIds: ids });
  }

  // 佣金付款：借 應付佣金（依受款人）／貸 銀行存款（實付）、代扣稅款
  for (const [day, rows] of byDay(cpayRows, 'pay_date')) {
    const debits = [];
    const ids = [];
    const txns = [];
    let net = 0;
    let wht = 0;
    for (const r of rows) {
      const gross = Math.round(Number(r.commit_amt));
      const w = Math.round(Number(r.withhold_amt) || 0);
      if (!(gross > 0) || gross - w < 0) { skipped.push({ ipolicy1: r.stmt_no, vtype: 'CPAY', reason: '對帳單金額錯誤' }); continue; }
      debits.push({ account_code: commAp, dr: gross, cr: 0, ipolicy1: String(r.payee_code).trim(),
        memo: `佣金付款 ${String(r.stmt_no).trim()} ${String(r.payee_name || '').trim()}`.trim() });
      net += gross - w;
      wht += w;
      ids.push(r.id);
      if (r.bank_txn_id) txns.push({ bank_txn_id: r.bank_txn_id });
    }
    if (!ids.length) continue;
    finish({
      vtype: 'CPAY', vkind: VTYPES.CPAY.kind, vdate: day, summary: `${roc(day)} 佣金付款 ${ids.length} 筆`,
      lines: [...debits,
        ...(net ? [{ account_code: gl.map.BANK, dr: 0, cr: net, ipolicy1: '', memo: '佣金付款' }] : []),
        ...(wht ? [{ account_code: gl.map.WHT || '2171', dr: 0, cr: wht, ipolicy1: '', memo: '代扣稅款' }] : [])],
      ledgerIds: ids, bankTxns: txns,
    });
  }

  // 退保費（退費單 refund_pay，依退費日）：借 應收保費（逐張保單，沖掉批單的貸方餘額）／貸 銀行存款
  for (const [day, rows] of byDay(refundRows, 'pay_date')) {
    const debits = [];
    const notes = [];
    const ids = [];
    const txns = [];
    let total = 0;
    for (const r of rows) {
      const amt = Math.round(Number(r.amount));
      if (!(amt > 0)) { skipped.push({ ipolicy1: r.refund_no, vtype: 'REFUND', reason: '退費金額錯誤' }); continue; }
      debits.push({ account_code: gl.map.AR, dr: amt, cr: 0, ipolicy1: String(r.ipolicy1).trim(),
        memo: `退保費 ${String(r.refund_no).trim()} ${String(r.payee_name || '').trim()}`.trim() });
      if (r.note_no) notes.push({ account_code: gl.map.NOTE_P || '2101', dr: 0, cr: amt, ipolicy1: String(r.note_no).trim(), memo: `開票 ${String(r.check_no || '').trim()} ${String(r.payee_name || '').trim()}`.trim() });
      else total += amt;
      ids.push(r.id);
      if (r.bank_txn_id) txns.push({ bank_txn_id: r.bank_txn_id });
    }
    if (!ids.length) continue;
    finish({ vtype: 'REFUND', vkind: total ? VTYPES.REFUND.kind : '轉帳傳票', vdate: day, summary: `${roc(day)} 退保費 ${ids.length} 筆`,
      lines: [...debits, ...(total ? [{ account_code: gl.map.BANK, dr: 0, cr: total, ipolicy1: '', memo: '退保費' }] : []), ...notes], ledgerIds: ids, bankTxns: txns });
  }

  // 同一天依序：出單立帳 → 收費沖銷 → 理賠結案 → 理賠付款 → 佣金立帳 → 佣金付款 → 退保費
  const ORDER = { ISSUE: 0, RECEIPT: 1, CLAIM: 2, PAYMENT: 3, COMMIT: 4, CPAY: 5, REFUND: 6 };
  vouchers.sort((a, b) => a.vdate.localeCompare(b.vdate) || ORDER[a.vtype] - ORDER[b.vtype]);
  return { vouchers, skipped };
}

module.exports = { VOUCHER_SCHEMA, DEFAULT_GL, VTYPES, prefixOf, taxOf, buildVouchers };
