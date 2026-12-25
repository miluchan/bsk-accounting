/**
 * 財會系統資料存取（Neon PostgreSQL，與住火系統共用同一個資料庫）
 * 傳票開立／過帳／作廢／沖正、月結、科目餘額表、子帳，以及帳款檔／暫收／銀存／理賠帳款查詢
 */
const V = require('./voucher');

let pool = null;
const dbUrl = () => process.env.DATABASE_URL || process.env.POSTGRES_URL || '';

function getPool() {
  if (!pool) {
    if (!dbUrl()) throw new DbError(503, '伺服器未設定 DATABASE_URL（請在 Vercel 把住火系統的 Neon 資料庫連到本專案）');
    const { Pool, types } = require('pg');
    types.setTypeParser(1082, (v) => v); // DATE 以 'YYYY-MM-DD' 字串回傳
    const url = dbUrl();
    pool = new Pool({
      connectionString: url,
      ssl: /sslmode=/.test(url) ? undefined : { rejectUnauthorized: true },
      max: 3,
      idleTimeoutMillis: 10000,
    });
  }
  return pool;
}

class DbError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const q = async (sql, params) => (await getPool().query(sql, params)).rows;

/** 交易：fn(client) 成功 COMMIT，失敗 ROLLBACK */
async function tx(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const r = await fn(client);
    await client.query('COMMIT');
    return r;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

const taipeiToday = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
const periodOf = (day) => String(day).slice(0, 7);
const rocP = (p) => `${Number(p.slice(0, 4)) - 1911}${p.slice(5, 7)}`;
const roc = (iso) => { const [y, m, d] = String(iso).slice(0, 10).split('-'); return `${Number(y) - 1911}${m}${d}`; };
const nextMonth = (period) => { const [y, m] = period.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };
const trimRow = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'string' ? v.trimEnd() : v]));

/** 已過帳（含已沖正：原傳票仍在帳上，由沖正傳票抵銷） */
const POSTED = ['已過帳', '已沖正'];

/** 暫收管理（第五階段） */
const S = require('./suspense')({ tx, q, DbError, assertOpen, closedSet, taipeiToday, roc, periodOf, trimRow });
const B = require('./bank')({ tx, q, DbError, assertOpen, closedSet, taipeiToday, roc, periodOf, trimRow, S, POSTED, subledger });
const N = require('./notes')({ tx, q, DbError, assertOpen, taipeiToday, roc, periodOf, trimRow, S });
const FA = require('./assets')({ tx, q, DbError, assertOpen, taipeiToday, roc, periodOf, trimRow, POSTED });
const PU = require('./purchase')({ tx, q, DbError, assertOpen, taipeiToday, roc, trimRow, POSTED, FA });
const VORDER = { ISSUE: 0, SUSPIN: 1, RECEIPT: 2, SMATCH: 3, CSETTLE: 4, SREFUND: 5, CLAIM: 6, PAYMENT: 7, COMMIT: 8, CPAY: 9, REFUND: 10, BANKADJ: 11, NPISSUE: 12, NRCLR: 13, NRBNC: 14, NPCLR: 15, FAACQ: 16, FADISP: 17, FADEPR: 18, APBILL: 19, APPAY: 20 };
/** 組全部傳票：業務帳款＋暫收 */
function buildAll(p, gl) {
  const r = V.buildVouchers(p.issueRows, p.receiptRows, gl, p.claimRows, p.paymentRows, p);
  const name = (code) => (gl.accounts.find((x) => x.code.trim() === code) || {}).name || code;
  for (const v of [...S.build(p.susp, gl), ...B.build(p.bankAdj), ...N.build(p.notes, gl), ...FA.build(p.fa), ...PU.build(p.pu)]) {
    v.lines = v.lines.map((l, i) => ({ line_no: i + 1, ...l, account_name: String(name(l.account_code)).trim() }));
    v.totalDr = v.lines.reduce((t, l) => t + l.dr, 0);
    v.totalCr = v.lines.reduce((t, l) => t + l.cr, 0);
    r.vouchers.push(v);
  }
  r.vouchers.sort((a, b) => a.vdate.localeCompare(b.vdate) || (VORDER[a.vtype] ?? 99) - (VORDER[b.vtype] ?? 99));
  return r;
}

/** 傳票號碼：V + 民國年月日 + 4 碼（與保單共用 policy_no_seq，字首 V） */
async function nextVoucherNo(client, day) {
  const { rows: [r] } = await client.query(
    `INSERT INTO policy_no_seq (prefix, day, last) VALUES ('V', $1, 1)
     ON CONFLICT (prefix, day) DO UPDATE SET last = policy_no_seq.last + 1 RETURNING last`, [day]);
  return `V${roc(day)}${String(r.last).padStart(4, '0')}`;
}

async function closedSet(client) {
  const run = client ? (s) => client.query(s).then((r) => r.rows) : (s) => q(s);
  return new Set((await run('SELECT period FROM gl_period')).map((r) => r.period.trim()));
}

async function assertOpen(client, day, what) {
  const closed = await closedSet(client);
  if (closed.has(periodOf(day))) throw new DbError(409, `${periodOf(day)} 已結帳，不能${what}（更正請開下月沖正傳票）`);
}

// ═════════ 傳票開立 ═════════

async function loadGl(client) {
  const run = (sql) => client.query(sql).then((r) => r.rows);
  const [accounts, maps, prem] = await Promise.all([
    run('SELECT code, name, category, dc, active FROM gl_accounts ORDER BY code'),
    run('SELECT map_key, account_code FROM gl_account_map'),
    run('SELECT prefix, label, revenue_code, tax_rate FROM gl_premium_map'),
  ]);
  const map = Object.fromEntries(maps.map((m) => [m.map_key, m.account_code]));
  for (const k of ['AR', 'BANK', 'TAX']) if (!map[k]) throw new DbError(500, `gl_account_map 缺少 ${k} 科目設定`);
  const premium = Object.fromEntries(prem.map((p) => [p.prefix, { label: p.label, revenue_code: p.revenue_code, tax_rate: Number(p.tax_rate) }]));
  return { accounts, map, premium };
}

/** 區間內尚未開立傳票的來源：出單立帳、收費沖銷、理賠結案 */
async function pendingSources(client, from, to) {
  const cols = 'a.id, a.ipolicy1, a.iendorse, a.ftype, a.nassured, a.insure_type, a.mprem, a.mprem_nt, a.dplyend, a.dpay, a.frcvpay, a.ipay, a.fpay_cond';
  const { rows: issueRows } = await client.query(
    `SELECT ${cols} FROM ao_plyedr_prem a
      WHERE a.ftype IN ('P', 'E', '1', '5') AND a.dplyend BETWEEN $1 AND $2 AND a.mprem_nt <> 0
        AND NOT EXISTS (SELECT 1 FROM gl_voucher_src s WHERE s.ledger_id = a.id AND s.vtype = 'ISSUE')
      ORDER BY a.dplyend, a.ipolicy1, a.id`, [from, to]);
  // 暫收管理沖銷的帳款改走暫收沖銷傳票（不開收費沖銷傳票）
  const suspOk = (await client.query("SELECT to_regclass('public.ao_susp_match') IS NOT NULL AS ok")).rows[0].ok;
  const { rows: receiptRows } = await client.query(
    `SELECT ${cols}, t.id AS bank_txn_id FROM ao_plyedr_prem a
       LEFT JOIN ao_bank_txn t ON a.ipay <> '' AND t.ref_no = a.ipay AND t.dc = 'D' AND t.voucher_no IS NULL
      WHERE a.ftype IN ('P', 'E') AND a.frcvpay = 'P' AND a.mprem_nt > 0 AND a.dpay BETWEEN $1 AND $2
        AND NOT EXISTS (SELECT 1 FROM gl_voucher_src s WHERE s.ledger_id = a.id AND s.vtype = 'RECEIPT')
        ${suspOk ? "AND NOT EXISTS (SELECT 1 FROM ao_susp_match m WHERE m.ledger_id = a.id AND m.kind = 'M' AND m.status = '有效')" : ''}
      ORDER BY a.dpay, a.ipolicy1`, [from, to]);
  const { rows: claimRows } = await client.query(
    `SELECT c.id, c.iclose, c.iclaim, c.ipolicy1, c.dclose,
            COALESCE((SELECT json_agg(json_build_object('insure_kind', d.insure_kind, 'mstl_nt', d.mstl_nt))
                        FROM ao_stl_close_dtl d
                       WHERE d.iclose = c.iclose AND d.iclose_type = c.iclose_type AND d.fstl = c.fstl), '[]') AS details
       FROM ao_stl_close c
      WHERE c.fstl = '1' AND c.dclose BETWEEN $1 AND $2
        AND NOT EXISTS (SELECT 1 FROM gl_voucher_src s WHERE s.ledger_id = c.id AND s.vtype = 'CLAIM')
      ORDER BY c.dclose, c.iclose`, [from, to]);
  const noteOk = (await client.query("SELECT to_regclass('public.ao_note_pay') IS NOT NULL AS ok")).rows[0].ok;
  const { rows: paymentRows } = await client.query(
    `SELECT p.id, p.pay_no, p.iclose, p.payee_name, p.amount, p.pay_date, p.bank_txn_id, p.check_no,
            ${noteOk ? "(SELECT n.note_no FROM ao_note_pay n WHERE n.src_type = 'PAYMENT' AND n.src_id = p.id AND n.status <> '作廢' LIMIT 1)" : 'NULL'} AS note_no
       FROM claim_pay p
      WHERE p.status = '已付款' AND p.pay_date BETWEEN $1 AND $2
        AND NOT EXISTS (SELECT 1 FROM gl_voucher_src s WHERE s.ledger_id = p.id AND s.vtype = 'PAYMENT')
      ORDER BY p.pay_date, p.pay_no`, [from, to]);
  let commitRows = [];
  let cpayRows = [];
  let refundRows = [];
  const { rows: [t] } = await client.query(
    `SELECT to_regclass('public.ao_commit') IS NOT NULL AS commit, to_regclass('public.comm_stmt') IS NOT NULL AS stmt,
            to_regclass('public.refund_pay') IS NOT NULL AS refund`);
  if (t.refund) {
    ({ rows: refundRows } = await client.query(
      `SELECT id, refund_no, ipolicy1, payee_name, amount, pay_date, bank_txn_id, check_no,
              ${noteOk ? "(SELECT n.note_no FROM ao_note_pay n WHERE n.src_type = 'REFUND' AND n.src_id = refund_pay.id AND n.status <> '作廢' LIMIT 1)" : 'NULL'} AS note_no
         FROM refund_pay
        WHERE status = '已退費' AND voucher_no IS NULL AND pay_date BETWEEN $1 AND $2
          AND NOT EXISTS (SELECT 1 FROM gl_voucher_src s WHERE s.ledger_id = refund_pay.id AND s.vtype = 'REFUND')
        ORDER BY pay_date, refund_no`, [from, to]));
  }
  if (t.commit) {
    ({ rows: commitRows } = await client.query(
      `SELECT c.id, rtrim(c.ipolicy1) AS ipolicy1, c.agent_type, rtrim(c.iofficer) AS iofficer, rtrim(c.ibroker) AS ibroker, c.dplyend, c.mcommit_nt,
              COALESCE((SELECT json_agg(json_build_object('insure_kind', rtrim(d.insure_kind), 'mcommit_nt', d.mcommit_nt))
                          FROM ao_commit_dtl d WHERE d.commit_id = c.id), '[]') AS details
         FROM ao_commit c
        WHERE c.iacc = '' AND c.mcommit_nt <> 0 AND c.dplyend BETWEEN $1 AND $2
          AND NOT EXISTS (SELECT 1 FROM gl_voucher_src s WHERE s.ledger_id = c.id AND s.vtype = 'COMMIT')
        ORDER BY c.dplyend, c.id`, [from, to]));
  }
  if (t.stmt) {
    ({ rows: cpayRows } = await client.query(
      `SELECT id, stmt_no, payee_code, payee_name, commit_amt, withhold_amt, pay_date, bank_txn_id FROM comm_stmt
        WHERE status = '已付款' AND voucher_no IS NULL AND pay_date BETWEEN $1 AND $2
          AND NOT EXISTS (SELECT 1 FROM gl_voucher_src s WHERE s.ledger_id = comm_stmt.id AND s.vtype = 'CPAY')
        ORDER BY pay_date, stmt_no`, [from, to]));
  }
  const susp = await S.pending(client, from, to);
  const bankAdj = await B.pending(client, from, to);
  const notes = await N.pending(client, from, to);
  const fa = await FA.pending(client, from, to);
  const pu = await PU.pending(client, from, to);
  return { issueRows, receiptRows, claimRows, paymentRows, commitRows, cpayRows, refundRows, susp, bankAdj, notes, fa, pu };
}

/**
 * 依期間調整傳票日期：來源日期所在月份已結帳 → 改用今天（開放中的月份），摘要註明原日期
 */
function shiftClosed(vouchers, closed, today) {
  for (const v of vouchers) {
    if (closed.has(periodOf(v.vdate))) {
      if (closed.has(periodOf(today))) throw new DbError(409, `${periodOf(today)} 已結帳，無法開立傳票`);
      v.summary = `${v.summary}（原日期 ${roc(v.vdate)} 已結帳）`.slice(0, 100);
      v.vdate = today;
    }
  }
  return vouchers;
}

async function previewVouchers(from, to) {
  const client = await getPool().connect();
  try {
    const gl = await loadGl(client);
    const p = await pendingSources(client, from, to);
    const r = buildAll(p, gl);
    shiftClosed(r.vouchers, await closedSet(client), taipeiToday());
    return r;
  } finally {
    client.release();
  }
}

/** 傳票開立（單一交易；同時只允許一個批次；已開立的來源不會重開） */
async function createVouchers(from, to, user) {
  return tx(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('gl_voucher_batch'))");
    const gl = await loadGl(client);
    const p = await pendingSources(client, from, to);
    const r = buildAll(p, gl);
    shiftClosed(r.vouchers, await closedSet(client), taipeiToday());
    let bankCode = null;
    for (const v of r.vouchers) {
      v.voucher_no = await nextVoucherNo(client, v.vdate);
      await client.query(
        `INSERT INTO gl_voucher (voucher_no, vdate, vtype, vkind, summary, total_dr, total_cr, doc_count, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [v.voucher_no, v.vdate, v.vtype, v.vkind, v.summary, v.totalDr, v.totalCr, v.ledgerIds.length, user || '']);
      for (const l of v.lines) {
        await client.query(
          `INSERT INTO gl_voucher_line (voucher_no, line_no, account_code, dr, cr, ipolicy1, memo, dept_code)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [v.voucher_no, l.line_no, l.account_code, l.dr, l.cr, l.ipolicy1, String(l.memo).slice(0, 100), l.dept_code || '']);
      }
      await client.query(
        'INSERT INTO gl_voucher_src (ledger_id, vtype, voucher_no) SELECT unnest($1::bigint[]), $2, $3',
        [v.ledgerIds, v.vtype, v.voucher_no]);
      // 回寫：立帳 → 帳款檔 iacc／dacc；收費 → ircv_acc／drcv_acc；理賠結案 → 理賠帳款檔 iacc／dacc；理賠付款 → 付款單
      if (S.VTYPES[v.vtype]) {
        await S.writeback(client, v);
      } else if (v.vtype === 'BANKADJ') {
        await B.writeback(client, v);
      } else if (N.VTYPES[v.vtype]) {
        await N.writeback(client, v);
      } else if (FA.VTYPES[v.vtype]) {
        await FA.writeback(client, v);
      } else if (PU.VTYPES[v.vtype]) {
        await PU.writeback(client, v);
      } else if (v.vtype === 'PAYMENT') {
        await client.query('UPDATE claim_pay SET voucher_no = $1 WHERE id = ANY($2::bigint[])', [v.voucher_no, v.ledgerIds]);
        await N.writeback(client, v);
      } else if (v.vtype === 'COMMIT') {
        await client.query('UPDATE ao_commit SET iacc = $1, dacc = $2 WHERE id = ANY($3::bigint[])', [v.voucher_no, taipeiToday(), v.ledgerIds]);
      } else if (v.vtype === 'CPAY') {
        await client.query('UPDATE comm_stmt SET voucher_no = $1 WHERE id = ANY($2::bigint[])', [v.voucher_no, v.ledgerIds]);
      } else if (v.vtype === 'REFUND') {
        // 退費單、帳款檔批單列（收費製票號碼＝退費傳票）
        const { rows: rf } = await client.query('UPDATE refund_pay SET voucher_no = $1 WHERE id = ANY($2::bigint[]) RETURNING ledger_id', [v.voucher_no, v.ledgerIds]);
        await client.query('UPDATE ao_plyedr_prem SET ircv_acc = $1, drcv_acc = $2 WHERE id = ANY($3::bigint[])', [v.voucher_no, taipeiToday(), rf.map((x) => x.ledger_id)]);
        await N.writeback(client, v);
      } else {
      const [tbl, noCol, dayCol] = v.vtype === 'CLAIM' ? ['ao_stl_close', 'iacc', 'dacc']
        : v.vtype === 'ISSUE' ? ['ao_plyedr_prem', 'iacc', 'dacc'] : ['ao_plyedr_prem', 'ircv_acc', 'drcv_acc'];
      await client.query(`UPDATE ${tbl} SET ${noCol} = $1, ${dayCol} = $2 WHERE id = ANY($3::bigint[])`,
        [v.voucher_no, taipeiToday(), v.ledgerIds]);
      }
      // 銀行存款檔：沖銷時已建立 → 壓傳票號碼；舊資料（沒有銀行存款檔）→ 補建一筆
      for (const t of v.bankTxns || []) {
        if (t.bank_txn_id) {
          await client.query('UPDATE ao_bank_txn SET voucher_no = $1 WHERE id = $2', [v.voucher_no, t.bank_txn_id]);
          continue;
        }
        if (!bankCode) {
          const { rows: [b] } = await client.query('SELECT bank_code FROM ao_bank_accounts WHERE is_default AND active LIMIT 1');
          if (!b) throw new DbError(500, '請先在 ao_bank_accounts 設定預設收費帳戶（is_default = true）');
          bankCode = b.bank_code;
        }
        await client.query(
          `INSERT INTO ao_bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond, voucher_no)
           VALUES ($1, $2, 'D', $3, $4, $5, $6, $7)`,
          [v.vdate, bankCode, t.amount, t.summary, t.ref_no, t.pay_cond, v.voucher_no]);
      }
    }
    return r;
  });
}

// ═════════ 傳票查詢、過帳、作廢、沖正 ═════════

async function listVouchers(from, to, status) {
  const rows = await q(
    `SELECT voucher_no, vdate, vtype, vkind, summary, total_dr, total_cr, doc_count, status,
            created_by, created_at, posted_at, posted_by, voided_at, void_reason, reversal_of, reversed_by
       FROM gl_voucher WHERE vdate BETWEEN $1 AND $2 AND ($3 = '' OR status = $3) ORDER BY voucher_no`,
    [from, to, status || '']);
  return rows.map(trimRow);
}

async function getVoucher(no) {
  const [h] = await q('SELECT * FROM gl_voucher WHERE voucher_no = $1', [no]);
  if (!h) return null;
  h.lines = await q(
    `SELECT l.line_no, l.account_code, a.name AS account_name, l.dr, l.cr, l.ipolicy1, l.memo
       FROM gl_voucher_line l JOIN gl_accounts a ON a.code = l.account_code
      WHERE l.voucher_no = $1 ORDER BY l.line_no`, [no]);
  return trimRow(h);
}

/** 過帳：已開立 → 已過帳（期間需開放）。nos 指定傳票，或 from/to 區間內全部已開立 */
async function postVouchers({ nos, from, to }, user) {
  return tx(async (client) => {
    const { rows } = nos && nos.length
      ? await client.query(`SELECT voucher_no, vdate, status FROM gl_voucher WHERE voucher_no = ANY($1) FOR UPDATE`, [nos])
      : await client.query(`SELECT voucher_no, vdate, status FROM gl_voucher WHERE status = '已開立' AND vdate BETWEEN $1 AND $2 FOR UPDATE`, [from, to]);
    const closed = await closedSet(client);
    const done = [];
    const skipped = [];
    for (const v of rows) {
      if (v.status !== '已開立') { skipped.push({ voucher_no: v.voucher_no, reason: `狀態為「${v.status}」` }); continue; }
      if (closed.has(periodOf(v.vdate))) { skipped.push({ voucher_no: v.voucher_no, reason: `${periodOf(v.vdate)} 已結帳` }); continue; }
      await client.query(`UPDATE gl_voucher SET status = '已過帳', posted_at = now(), posted_by = $2 WHERE voucher_no = $1`, [v.voucher_no, user || '']);
      done.push(v.voucher_no);
    }
    return { posted: done, skipped };
  });
}

/** 放回來源：刪除對照、清除回寫的傳票號碼，來源可再開立 */
async function releaseSources(client, no) {
  await client.query('DELETE FROM gl_voucher_src WHERE voucher_no = $1', [no]);
  await client.query(`UPDATE ao_plyedr_prem SET iacc = '', dacc = NULL WHERE iacc = $1`, [no]);
  await client.query(`UPDATE ao_plyedr_prem SET ircv_acc = '', drcv_acc = NULL WHERE ircv_acc = $1`, [no]);
  await client.query(`UPDATE ao_stl_close SET iacc = '', dacc = NULL WHERE iacc = $1`, [no]);
  await client.query('UPDATE claim_pay SET voucher_no = NULL WHERE voucher_no = $1', [no]);
  const { rows: [t] } = await client.query(
    `SELECT to_regclass('public.ao_commit') IS NOT NULL AS commit, to_regclass('public.comm_stmt') IS NOT NULL AS stmt,
            to_regclass('public.refund_pay') IS NOT NULL AS refund, to_regclass('public.reserve_run') IS NOT NULL AS reserve,
            to_regclass('public.vat_run') IS NOT NULL AS vat, to_regclass('public.ri_cession') IS NOT NULL AS ri`);
  if (t.commit) await client.query(`UPDATE ao_commit SET iacc = '', dacc = NULL WHERE iacc = $1`, [no]);
  if (t.stmt) await client.query('UPDATE comm_stmt SET voucher_no = NULL WHERE voucher_no = $1', [no]);
  if (t.refund) await client.query('UPDATE refund_pay SET voucher_no = NULL WHERE voucher_no = $1', [no]);
  if (t.reserve) await client.query(`UPDATE reserve_run SET status = '作廢' WHERE voucher_no = $1`, [no]);
  if (t.ri) {
    const { rows: [st] } = await client.query('SELECT count(*)::int AS n FROM ri_cession WHERE voucher_no = $1 AND stmt_id IS NOT NULL', [no]);
    if (st.n) throw new DbError(409, `這張再保傳票有 ${st.n} 筆分保明細已出再保帳單，請先作廢再保帳單`);
    await client.query('DELETE FROM ri_cession WHERE voucher_no = $1', [no]);
    const { rows: sv } = await client.query(`SELECT id, bank_txn_id FROM ri_stmt WHERE settle_voucher_no = $1`, [no]);
    for (const r of sv) {
      await client.query(`UPDATE ri_stmt SET status = '未結', settle_date = NULL, settle_voucher_no = NULL, bank_txn_id = NULL WHERE id = $1`, [r.id]);
      if (r.bank_txn_id) await client.query('DELETE FROM ao_bank_txn WHERE id = $1', [r.bank_txn_id]);
    }
  }
  if (t.vat) {
    const { rows: paid } = await client.query(`SELECT pay_voucher_no FROM vat_run WHERE voucher_no = $1 AND status = '有效' AND pay_voucher_no IS NOT NULL`, [no]);
    if (paid.length) throw new DbError(409, `這一期營業稅已繳納（傳票 ${paid[0].pay_voucher_no.trim()}），請先作廢或沖正繳稅傳票`);
    await client.query(`UPDATE vat_run SET status = '作廢' WHERE voucher_no = $1`, [no]);
    const { rows: pv } = await client.query('SELECT id, bank_txn_id FROM vat_run WHERE pay_voucher_no = $1', [no]);
    for (const r of pv) {
      await client.query('UPDATE vat_run SET pay_date = NULL, pay_voucher_no = NULL, bank_txn_id = NULL WHERE id = $1', [r.id]);
      if (r.bank_txn_id) await client.query('DELETE FROM ao_bank_txn WHERE id = $1', [r.bank_txn_id]);
    }
  }
  // 銀行存款檔：沖銷時建立的存入、付款時建立的支出 → 清除傳票號碼；開傳票時補建的存入（舊資料）→ 刪除，下次開立會再補建
  await S.release(client, no);
  await N.release(client, no);
  await FA.release(client, no);
  await PU.release(client, no);
  const srcCol = (await client.query(
    "SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'ao_bank_txn' AND column_name = 'src_type') AS ok")).rows[0].ok;
  const own = srcCol ? " OR src_type <> ''" : '';
  await client.query(`UPDATE ao_bank_txn SET voucher_no = NULL WHERE voucher_no = $1 AND (suspense_id IS NOT NULL OR dc = 'C'${own})`, [no]);
  await client.query(`DELETE FROM ao_bank_txn WHERE voucher_no = $1 AND suspense_id IS NULL AND dc = 'D'${srcCol ? " AND src_type = ''" : ''}`, [no]);
}

/** 作廢：只限已開立（未過帳），期間需開放；來源放回待開立 */
async function voidVoucher(no, reason, user) {
  return tx(async (client) => {
    const { rows: [v] } = await client.query('SELECT voucher_no, vdate, vtype, status FROM gl_voucher WHERE voucher_no = $1 FOR UPDATE', [no]);
    if (!v) throw new DbError(404, '查無此傳票');
    if (v.status !== '已開立') throw new DbError(409, `「${v.status}」的傳票不能作廢${v.status === '已過帳' ? '，請改用沖正' : ''}`);
    if (v.vtype === 'REVERSAL') throw new DbError(409, '沖正傳票不能作廢，請過帳');
    await assertOpen(client, v.vdate, '作廢');
    await releaseSources(client, no);
    await client.query(
      `UPDATE gl_voucher SET status = '已作廢', voided_at = now(), void_reason = $2 WHERE voucher_no = $1`,
      [no, `${String(reason || '').slice(0, 80)}（${user || ''}）`]);
    return { voucher_no: no, status: '已作廢' };
  });
}

/** 沖正：只限已過帳；開一張借貸對調的沖正傳票（今天，待過帳），原傳票改已沖正；來源放回待開立 */
async function reverseVoucher(no, reason, user) {
  return tx(async (client) => {
    const { rows: [v] } = await client.query('SELECT * FROM gl_voucher WHERE voucher_no = $1 FOR UPDATE', [no]);
    if (!v) throw new DbError(404, '查無此傳票');
    if (v.status !== '已過帳') throw new DbError(409, `「${v.status}」的傳票不能沖正${v.status === '已開立' ? '，未過帳請直接作廢' : ''}`);
    if (v.vtype === 'REVERSAL') throw new DbError(409, '沖正傳票不能再沖正');
    if (v.vtype === 'RESERVE' && (await closedSet(client)).has(periodOf(v.vdate))) {
      throw new DbError(409, '已結帳月份的準備金傳票不能沖正（差異會在下個月全額沖回、重新提存時自動更正）');
    }
    if (v.vtype === 'VAT' && (await closedSet(client)).has(periodOf(v.vdate))) {
      throw new DbError(409, '已結帳的營業稅傳票不能沖正（申報後的更正請依稅捐機關規定另行處理）');
    }
    const day = taipeiToday();
    await assertOpen(client, day, '開立沖正傳票');
    const { rows: lines } = await client.query('SELECT * FROM gl_voucher_line WHERE voucher_no = $1 ORDER BY line_no', [no]);
    const rno = await nextVoucherNo(client, day);
    const summary = `沖正 ${no}：${String(reason || '').slice(0, 60)}`.slice(0, 100);
    await client.query(
      `INSERT INTO gl_voucher (voucher_no, vdate, vtype, vkind, summary, total_dr, total_cr, doc_count, created_by, reversal_of)
       VALUES ($1, $2, 'REVERSAL', '轉帳傳票', $3, $4, $4, 0, $5, $6)`,
      [rno, day, summary, v.total_dr, user || '', no]);
    for (const l of lines) {
      await client.query(
        `INSERT INTO gl_voucher_line (voucher_no, line_no, account_code, dr, cr, ipolicy1, memo)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [rno, l.line_no, l.account_code, l.cr, l.dr, l.ipolicy1, `沖正 ${String(l.memo || '')}`.slice(0, 100)]);
    }
    await releaseSources(client, no);
    await client.query(`UPDATE gl_voucher SET status = '已沖正', reversed_by = $2 WHERE voucher_no = $1`, [no, rno]);
    return { voucher_no: no, reversal_no: rno, vdate: day };
  });
}

// ═════════ 月結 ═════════

/** 各月份狀態：傳票張數（依狀態）、是否已結帳 */
async function listPeriods() {
  const rows = await q(
    `SELECT to_char(vdate, 'YYYY-MM') AS period,
            count(*) FILTER (WHERE status = '已開立')::int AS open_count,
            count(*) FILTER (WHERE status IN ('已過帳', '已沖正'))::int AS posted_count,
            count(*) FILTER (WHERE status = '已作廢')::int AS void_count
       FROM gl_voucher GROUP BY 1`);
  const closed = await q('SELECT period, dr_total, cr_total, closed_at, closed_by FROM gl_period');
  const map = new Map(rows.map((r) => [r.period, { ...r, closed: false }]));
  for (const c of closed) {
    const k = c.period.trim();
    map.set(k, { ...(map.get(k) || { period: k, open_count: 0, posted_count: 0, void_count: 0 }), closed: true, ...trimRow(c), period: k });
  }
  const cur = periodOf(taipeiToday());
  if (!map.has(cur)) map.set(cur, { period: cur, open_count: 0, posted_count: 0, void_count: 0, closed: false });
  return [...map.values()].sort((a, b) => b.period.localeCompare(a.period));
}

/**
 * 月結：該月傳票都已過帳、沒有待開立的來源、前面月份都已結帳、借貸平衡 → 鎖定
 */
/**
 * 月結檢核清單：
 *   hard   硬性條件，未通過不能結帳
 *   warn   提醒項目，有異常時要填說明確認後才能結帳
 *   manual 人工確認項目（系統無法自動判斷），每月都要勾選確認
 */
async function closeChecks(client, period) {
  const closed = await closedSet(client);
  const start = `${period}-01`;
  const end = `${nextMonth(period)}-01`;
  const lastDay = new Date(Date.parse(end) - 86400000).toISOString().slice(0, 10);
  const items = [];
  const add = (level, key, title, ok, detail, tab = '') => items.push({ level, key, title, status: ok === null ? 'na' : ok ? 'ok' : level === 'hard' ? 'fail' : 'warn', detail, tab });
  const daysBefore = (d, n) => new Date(Date.parse(d) - n * 86400000).toISOString().slice(0, 10);

  // ── 硬性條件 ──
  const { rows: earlier } = await client.query(
    `SELECT DISTINCT to_char(vdate, 'YYYY-MM') AS p FROM gl_voucher WHERE status <> '已作廢' AND vdate < $1 ORDER BY 1`, [start]);
  const open = earlier.map((r) => r.p).filter((x) => !closed.has(x));
  add('hard', 'prior', '前面月份已結帳', !open.length, open.length ? `請先結帳 ${open.join('、')}` : '', 'close');
  const { rows: [u] } = await client.query(`SELECT count(*)::int AS n FROM gl_voucher WHERE status = '已開立' AND vdate >= $1 AND vdate < $2`, [start, end]);
  add('hard', 'unposted', '傳票全部過帳', !u.n, u.n ? `${period} 還有 ${u.n} 張傳票未過帳` : '', 'vouchers');
  const p = await pendingSources(client, start, lastDay);
  const sp = S.pendingCount(p.susp) + p.bankAdj.length + N.pendingCount(p.notes) + FA.pendingCount(p.fa) + PU.pendingCount(p.pu);
  const pending = p.issueRows.length + p.receiptRows.length + p.claimRows.length + p.paymentRows.length + p.commitRows.length + p.cpayRows.length + p.refundRows.length + sp;
  add('hard', 'sources', '業務帳款全部開立傳票', !pending, pending ? `${period} 還有 ${pending} 筆帳款未開立傳票（出單 ${p.issueRows.length}、收費 ${p.receiptRows.length}、理賠 ${p.claimRows.length}、`
    + `理賠付款 ${p.paymentRows.length}、佣金 ${p.commitRows.length}、佣金付款 ${p.cpayRows.length}、退保費 ${p.refundRows.length}${sp ? `、暫收／銀存／票據／資產／採購 ${sp}` : ''}）` : '', 'create');
  if ((await reserveReady(client)).run) {
    const run = await reserveRunOf(client, period);
    const same = run ? reserveSame(run, await reserveCompute(client, period)) : false;
    add('hard', 'reserve', '準備金已開立且與重算一致', !!run && same,
      !run ? `${period} 還沒開立準備金傳票（未滿期保費準備、強制險特別準備），請到「準備金」作業開立`
        : !same ? `${period} 準備金傳票開立後帳款有異動，重算結果不同；請作廢（或沖正）準備金傳票 ${run.voucher_no} 後重開` : '', 'reserve');
  }
  if (await riReady(client)) {
    const { items: ri } = await riPending(client, lastDay);
    const n = new Set(ri.map((x) => x.src_type + x.src_id)).size;
    add('hard', 'ri', '保費、賠款全部分保', !n, n ? `${period} 還有 ${n} 筆保費／賠款未分保，請到「再保」作業開立再保傳票` : '', 'ri');
  }
  if (Number(period.slice(5)) % 2 === 0 && (await vatReady(client))) {
    const vp = `${period.slice(0, 5)}${String(Number(period.slice(5)) - 1).padStart(2, '0')}`;
    const run = await vatRunOf(client, vp);
    const same = run ? vatSame(run, await vatCompute(client, vp)) : false;
    add('hard', 'vat', '營業稅傳票已開立且與重算一致（申報期末）', !!run && same,
      !run ? `${period} 是營業稅申報期末，請先到「營業稅」作業開立 ${vp} 期營業稅傳票`
        : !same ? `營業稅傳票開立後帳款有異動，重算結果不同；請作廢（或沖正）營業稅傳票 ${run.voucher_no || ''} 後重開` : '', 'vat');
  }
  const { rows: [t] } = await client.query(
    `SELECT COALESCE(SUM(l.dr), 0)::bigint AS dr, COALESCE(SUM(l.cr), 0)::bigint AS cr
       FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
      WHERE v.status IN ('已過帳', '已沖正') AND v.vdate >= $1 AND v.vdate < $2`, [start, end]);
  add('hard', 'balance', '當月借貸平衡', Number(t.dr) === Number(t.cr), Number(t.dr) !== Number(t.cr) ? `${period} 借貸不平衡（借 ${t.dr}／貸 ${t.cr}）` : `借貸各 ${Number(t.dr)}`);

  // ── 提醒項目 ──
  for (const w of await S.closeWarnings(client, lastDay, daysBefore)) add('warn', w.key, w.title, w.ok, w.detail, w.tab);
  for (const w of await N.closeWarnings(client, lastDay)) add('warn', w.key, w.title, w.ok, w.detail, w.tab);
  for (const w of await FA.closeWarnings(client, lastDay.slice(0, 7))) add('warn', w.key, w.title, w.ok, w.detail, w.tab);
  for (const w of await PU.closeWarnings(client, lastDay)) add('warn', w.key, w.title, w.ok, w.detail, w.tab);
  const aged = async (kind, days, label) => {
    const sl = await subledger(kind, lastDay, client);
    const over = sl.items.filter((x) => x.balance > 0 && x.age_days > days);
    return { n: over.length, amt: over.reduce((a, x) => a + x.balance, 0), neg: sl.items.filter((x) => x.balance < 0).length, label };
  };
  const ar = await aged('AR', 90);
  add('warn', 'ar', '應收保費沒有逾期 90 天以上、沒有溢收（負餘額）', !ar.n && !ar.neg,
    [ar.n ? `逾 90 天 ${ar.n} 筆、${ar.amt} 元` : '', ar.neg ? `負餘額（溢收或沖帳錯誤）${ar.neg} 筆` : ''].filter(Boolean).join('；'), 'sub');
  const ap = await aged('AP', 30);
  add('warn', 'ap', '應付賠款沒有結案超過 30 天未付', !ap.n, ap.n ? `${ap.n} 案、${ap.amt} 元結案超過 30 天未付款` : '', 'pay');
  if ((await client.query("SELECT to_regclass('public.comm_stmt') IS NOT NULL AS ok")).rows[0].ok) {
    const { rows: [cs] } = await client.query(
      `SELECT count(*)::int AS n, COALESCE(SUM(net_amt), 0)::bigint AS amt FROM comm_stmt WHERE status = '已確認' AND confirmed_at::date <= $1`, [daysBefore(lastDay, 30)]);
    add('warn', 'commstmt', '佣金對帳單沒有確認超過 30 天未付', !cs.n, cs.n ? `${cs.n} 張、${Number(cs.amt)} 元確認超過 30 天未付款` : '', 'stmt');
  }
  if (await riReady(client)) {
    const qEnd = (() => { const m = Number(period.slice(5)); const qm = m - ((m - 1) % 3) - 1; return qm > 0 ? U.monthEnd(`${period.slice(0, 5)}${String(qm).padStart(2, '0')}`) : U.monthEnd(`${Number(period.slice(0, 4)) - 1}-12`); })();
    const { rows: [rc] } = await client.query(`SELECT count(*)::int AS n FROM ri_cession WHERE stmt_id IS NULL AND adate <= $1`, [qEnd]);
    const { rows: [rs] } = await client.query(`SELECT count(*)::int AS n FROM ri_stmt WHERE status = '未結' AND created_at::date <= $1`, [daysBefore(lastDay, 60)]);
    add('warn', 'ristmt', '已結束季別的再保帳單都已產生、沒有超過 60 天未結算', !rc.n && !rs.n,
      [rc.n ? `${roc(qEnd).slice(0, 5)} 以前季別還有 ${rc.n} 筆分保明細未出再保帳單` : '', rs.n ? `${rs.n} 張再保帳單產生超過 60 天未結算` : ''].filter(Boolean).join('；'), 'ristmt');
  }
  if (await vatReady(client)) {
    const { rows: due } = await client.query(
      `SELECT period, tax FROM vat_run WHERE status = '有效' AND tax > 0 AND pay_voucher_no IS NULL AND (pto + interval '15 days')::date <= $1 ORDER BY period`, [lastDay]);
    add('warn', 'vatpay', '營業稅都已在期限內繳納', !due.length, due.length ? `${due.map((r) => `${rocP(r.period.trim())} 期 ${Number(r.tax)} 元`).join('、')} 已過繳納期限（次期 15 日）未繳` : '', 'vat');
  }
  // 經常性費用：上月有、本月沒有
  const prevStart = (() => { const [y, m] = period.split('-').map(Number); return m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, '0')}-01`; })();
  const { rows: missing } = await client.query(
    `SELECT a.code, a.name FROM gl_accounts a
      WHERE a.code BETWEEN '6101' AND '6199' AND a.code NOT IN ('6112', '6114', '6115', '6122')
        AND EXISTS (SELECT 1 FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
                     WHERE l.account_code = a.code AND v.status = ANY($3) AND v.vdate >= $1 AND v.vdate < $2)
        AND NOT EXISTS (SELECT 1 FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
                     WHERE l.account_code = a.code AND v.status <> '已作廢' AND v.vdate >= $2 AND v.vdate < $4)
      ORDER BY a.code`, [prevStart, start, POSTED, end]);
  add('warn', 'accrual', '經常性費用已入帳或估列（上月有、本月沒有的費用）', !missing.length,
    missing.length ? missing.map((r) => `${r.code.trim()} ${r.name.trim()}`).join('、') : '', 'manual');
  const { rows: [fa] } = await client.query(
    `SELECT COALESCE(SUM(l.dr - l.cr) FILTER (WHERE l.account_code IN ('1302', '1303', '1304', '1305', '1306', '1351', '1401')), 0)::bigint AS cost,
            count(*) FILTER (WHERE l.account_code IN ('6114', '6115') AND v.vdate >= $2)::int AS dep
       FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no WHERE v.status <> '已作廢' AND v.vdate <= $1`, [lastDay, start]);
  add('warn', 'depr', '應折舊、攤銷的資產本月已提列', Number(fa.cost) > 0 ? fa.dep > 0 : null,
    Number(fa.cost) > 0 && !fa.dep ? `不動產及設備、使用權資產、無形資產成本 ${Number(fa.cost)} 元，本月沒有折舊或攤銷分錄（土地不提折舊）` : '', 'manual');
  // 異常變動：損益表項目與上月相比
  const { rows: mv } = await client.query(
    `SELECT a.fs_line, a.category,
            COALESCE(SUM(l.dr - l.cr) FILTER (WHERE v.vdate >= $2 AND v.vdate < $3), 0)::bigint AS cur,
            COALESCE(SUM(l.dr - l.cr) FILTER (WHERE v.vdate >= $1 AND v.vdate < $2), 0)::bigint AS prev
       FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no JOIN gl_accounts a ON a.code = l.account_code
      WHERE v.status = ANY($4) AND v.vdate >= $1 AND v.vdate < $3 AND a.category IN ('收入', '費用')
      GROUP BY a.fs_line, a.category`, [prevStart, start, end, POSTED]);
  const jumps = mv.map((r) => ({ line: r.fs_line.trim(), cur: Math.abs(Number(r.cur)), prev: Math.abs(Number(r.prev)) }))
    .filter((r) => r.prev && Math.abs(r.cur - r.prev) >= 100000 && Math.abs(r.cur - r.prev) / r.prev > 0.5);
  add('warn', 'variance', '損益項目與上月相比沒有大幅變動（±50% 且 10 萬元以上）', !jumps.length,
    jumps.map((r) => `${r.line} ${r.prev} → ${r.cur}（${r.cur > r.prev ? '+' : ''}${Math.round((r.cur - r.prev) / r.prev * 100)}%）`).join('；'), 'fs');

  // ── 人工確認 ──
  // 銀存：各帳戶調節表都已確認、銀存帳與總帳相符 → 自動通過；否則人工確認
  const bs = await B.closeStatus(client, lastDay.slice(0, 7), POSTED);
  const bankOk = !bs.miss.length && !bs.diffs.length;
  add('manual', 'bank', '銀行存款已與銀行對帳單核對', bankOk ? true : null, bankOk ? '各帳戶月底餘額調節表都已確認，銀存帳與總帳相符' : [
    bs.miss.length ? `餘額調節表未確認：${bs.miss.join('、')}` : '',
    bs.diffs.length ? `銀存帳與總帳不符：${bs.diffs.join('；')}。請確認帳戶期初餘額；人工傳票的收付不會登錄銀存，請改用「銀存管理」的其他異動` : '',
  ].filter(Boolean).join('。'), 'bank');
  add('manual', 'estimates', '薪資、獎金、利息、所得稅等應計項目已檢視並估列', null, '系統無法判斷是否需要估列，請確認', 'manual');
  return items;
}

async function closeCheckList(period) {
  if (!/^\d{4}-\d{2}$/.test(period)) throw new DbError(400, '月份格式為 YYYY-MM');
  const client = await getPool().connect();
  try {
    const items = await closeChecks(client, period);
    const closed = (await closedSet(client)).has(period);
    let saved = [];
    if ((await client.query("SELECT to_regclass('public.gl_close_check') IS NOT NULL AS ok")).rows[0].ok) {
      saved = (await client.query('SELECT item_key, status, note, user_code, at FROM gl_close_check WHERE period = $1 ORDER BY id', [period])).rows.map(trimRow);
    }
    return { period, closed, items, saved, can_close: !closed && items.every((x) => x.level !== 'hard' || x.status !== 'fail') };
  } finally {
    client.release();
  }
}

/** 月結：硬性條件全過；提醒項目有異常、人工確認項目都要附確認說明（acks：{ key: 說明 }，或 ack_all 同一說明） */
async function closePeriod(period, user, acks = {}, ackAll = '') {
  if (!/^\d{4}-\d{2}$/.test(period)) throw new DbError(400, '月份格式為 YYYY-MM');
  return tx(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('gl_period_close'))");
    const closed = await closedSet(client);
    if (closed.has(period)) throw new DbError(409, `${period} 已結帳`);
    if (period > periodOf(taipeiToday())) throw new DbError(409, '不能結還沒到的月份');
    const items = await closeChecks(client, period);
    const fail = items.find((x) => x.level === 'hard' && x.status === 'fail');
    if (fail) throw new DbError(409, fail.detail);
    const need = items.filter((x) => x.status === 'warn' || x.level === 'manual');
    const noteOf = (k) => String((acks && acks[k]) || ackAll || '').trim();
    const miss = need.filter((x) => !noteOf(x.key));
    if (miss.length) throw new DbError(409, `請先確認月結檢核清單：${miss.map((x) => x.title).join('、')}`);
    const { rows: [t] } = await client.query(
      `SELECT COALESCE(SUM(l.dr), 0)::bigint AS dr, COALESCE(SUM(l.cr), 0)::bigint AS cr
         FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
        WHERE v.status IN ('已過帳', '已沖正') AND v.vdate >= $1 AND v.vdate < $2`, [`${period}-01`, `${nextMonth(period)}-01`]);
    await client.query('INSERT INTO gl_period (period, dr_total, cr_total, closed_by) VALUES ($1, $2, $3, $4)',
      [period, t.dr, t.cr, user || '']);
    if ((await client.query("SELECT to_regclass('public.gl_close_check') IS NOT NULL AS ok")).rows[0].ok) {
      for (const x of items) {
        await client.query('INSERT INTO gl_close_check (period, item_key, level, title, status, detail, note, user_code) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          [period, x.key, x.level, x.title.slice(0, 60), x.status, String(x.detail || '').slice(0, 300), noteOf(x.key).slice(0, 200), user || '']);
      }
    }
    if ((await client.query("SELECT to_regclass('public.gl_period_log') IS NOT NULL AS ok")).rows[0].ok) {
      await client.query(`INSERT INTO gl_period_log (period, action, user_code) VALUES ($1, '結帳', $2)`, [period, user || '']);
    }
    return { period, dr_total: Number(t.dr), cr_total: Number(t.cr) };
  });
}

// ═════════ 科目餘額表、子帳 ═════════

/**
 * 科目餘額表（月）：期初、本期借方、本期貸方、期末（借方為正）
 * includeUnposted：連同未過帳傳票一起試算
 */
async function trialBalance(period, includeUnposted) {
  if (!/^\d{4}-\d{2}$/.test(period)) throw new DbError(400, '月份格式為 YYYY-MM');
  const start = `${period}-01`;
  const end = `${nextMonth(period)}-01`;
  const statuses = includeUnposted ? [...POSTED, '已開立'] : POSTED;
  const rows = await q(
    `WITH ln AS (
       SELECT l.account_code, v.vdate, l.dr, l.cr FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
        WHERE v.status = ANY($3) AND v.vdate < $2)
     SELECT a.code, a.name, a.category, a.dc,
            COALESCE(SUM(ln.dr - ln.cr) FILTER (WHERE ln.vdate < $1), 0)::bigint AS opening,
            COALESCE(SUM(ln.dr) FILTER (WHERE ln.vdate >= $1), 0)::bigint AS dr,
            COALESCE(SUM(ln.cr) FILTER (WHERE ln.vdate >= $1), 0)::bigint AS cr
       FROM gl_accounts a LEFT JOIN ln ON ln.account_code = a.code
      GROUP BY a.code, a.name, a.category, a.dc ORDER BY a.code`, [start, end, statuses]);
  const accounts = rows.map((r) => {
    const opening = Number(r.opening), dr = Number(r.dr), cr = Number(r.cr);
    return { code: r.code, name: r.name, category: r.category, dc: r.dc, opening, dr, cr, closing: opening + dr - cr };
  }).filter((r) => r.opening || r.dr || r.cr);
  const sum = (f) => accounts.reduce((t, r) => t + f(r), 0);
  const totals = {
    opening_dr: sum((r) => Math.max(r.opening, 0)), opening_cr: sum((r) => Math.max(-r.opening, 0)),
    dr: sum((r) => r.dr), cr: sum((r) => r.cr),
    closing_dr: sum((r) => Math.max(r.closing, 0)), closing_cr: sum((r) => Math.max(-r.closing, 0)),
  };
  totals.balanced = totals.dr === totals.cr && totals.closing_dr === totals.closing_cr && totals.opening_dr === totals.opening_cr;
  const [{ n }] = await q(`SELECT count(*)::int AS n FROM gl_voucher WHERE status = '已開立' AND vdate >= $1 AND vdate < $2`, [start, end]);
  const closed = (await closedSet()).has(period);
  return { period, includeUnposted: Boolean(includeUnposted), closed, unposted: n, accounts, totals };
}

/**
 * 子帳（截至 asof，已過帳）
 * AR 應收保費：依保單號碼，含帳齡；AP 應付保險賠款：依賠款號碼
 */
async function subledger(kind, asof, cx = null) {
  const qq = cx ? async (sql, params) => (await cx.query(sql, params)).rows : q;
  let gl;
  if (cx) gl = await loadGl(cx);
  else { const client = await getPool().connect(); try { gl = await loadGl(client); } finally { client.release(); } }
  const codes = kind === 'AP' ? [gl.map.CLAIM_AP || '2141'] : kind === 'CM' ? [gl.map.COMM_AP || '2151']
    : kind === 'RI' ? [gl.map.RI_AP || '2161', gl.map.RI_AR || '1161'] : [gl.map.AR];
  const sign = kind === 'AR' ? 'l.dr - l.cr' : 'l.cr - l.dr';
  const rows = await qq(
    `SELECT l.ipolicy1 AS ref, SUM(${sign})::bigint AS balance, max(v.vdate) AS last_date
       FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
      WHERE l.account_code = ANY($1) AND v.status = ANY($2) AND v.vdate <= $3
      GROUP BY l.ipolicy1 HAVING SUM(${sign}) <> 0 ORDER BY l.ipolicy1`, [codes, POSTED, asof]);
  const refs = rows.map((r) => r.ref).filter(Boolean);
  let info = [];
  if (refs.length && kind === 'AP') {
    info = await qq(`SELECT rtrim(iclose) AS ref, rtrim(iclaim) AS iclaim, rtrim(ipolicy1) AS ipolicy1, dclose AS base_date, rtrim(fstl_sta) AS fstl_sta
                      FROM ao_stl_close WHERE rtrim(iclose) = ANY($1)`, [refs]);
  } else if (refs.length && kind === 'CM') {
    // 應付佣金：依受款人（保經代號／公司業代代號），附可付（已收費）金額
    info = await qq(
      `SELECT x.ref, max(b.name) AS payee_name, max(u.user_name) AS officer_name, max(x.agent_type) AS agent_type,
              SUM(x.mcommit_nt) FILTER (WHERE x.fstatus = 'R')::bigint AS payable, SUM(x.mcommit_nt) FILTER (WHERE x.fstatus = 'N')::bigint AS unreceived,
              SUM(x.mcommit_nt) FILTER (WHERE x.fstatus = 'S')::bigint AS grouped, min(x.dplyend) AS base_date
         FROM (SELECT CASE WHEN agent_type = 'B' THEN rtrim(ibroker) ELSE rtrim(iofficer) END AS ref, agent_type, fstatus, mcommit_nt, dplyend
                 FROM ao_commit WHERE iacc <> '' AND fstatus IN ('N', 'R', 'S')) x
         LEFT JOIN comm_broker b ON x.agent_type = 'B' AND b.ibroker = x.ref
         LEFT JOIN sys_users u ON x.agent_type = 'E' AND u.user_type = 'E' AND u.user_code = x.ref
        WHERE x.ref = ANY($1) GROUP BY x.ref`, [refs]);
    info = info.map((r) => ({ ...r, payee_name: r.payee_name || r.officer_name || '', payable: Number(r.payable || 0), unreceived: Number(r.unreceived || 0), grouped: Number(r.grouped || 0) }));
  } else if (refs.length && kind === 'RI') {
    info = await qq(`SELECT rtrim(code) AS ref, rtrim(name) AS payee_name FROM ri_reinsurer WHERE code = ANY($1)`, [refs]);
  } else if (refs.length) {
    info = await qq(`SELECT rtrim(ipolicy1) AS ref, rtrim(nassured) AS nassured, rtrim(insure_type) AS insure_type, dplyend AS base_date, mprem_nt, rtrim(frcvpay) AS frcvpay
                      FROM ao_plyedr_prem WHERE ftype = 'P' AND rtrim(ipolicy1) = ANY($1)`, [refs]);
  }
  const byRef = new Map(info.map((r) => [r.ref, r]));
  const days = (d) => (d ? Math.floor((Date.parse(asof) - Date.parse(d)) / 86400000) : null);
  const bucket = (n) => (n == null ? '' : n <= 30 ? '0-30 天' : n <= 60 ? '31-60 天' : n <= 90 ? '61-90 天' : '90 天以上');
  const items = rows.map((r) => {
    const x = byRef.get(String(r.ref).trim()) || {};
    const age = days(x.base_date || r.last_date);
    return { ref: String(r.ref || '').trim() || '（無子帳號）', balance: Number(r.balance), ...x, age_days: age, aging: bucket(age) };
  });
  const [{ gl_balance }] = await qq(
    `SELECT COALESCE(SUM(${sign}), 0)::bigint AS gl_balance FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
      WHERE l.account_code = ANY($1) AND v.status = ANY($2) AND v.vdate <= $3`, [codes, POSTED, asof]);
  const total = items.reduce((t, r) => t + r.balance, 0);
  const aging = {};
  for (const r of items) aging[r.aging] = (aging[r.aging] || 0) + r.balance;
  const account = kind === 'RI' ? { code: codes.join('－'), name: '再保往來淨額（應付再保往來 − 應收再保往來；正數＝應付再保人）' }
    : gl.accounts.find((a) => a.code === codes[0]) || { code: codes[0] };
  return { kind, asof, account, items, total, gl_balance: Number(gl_balance), reconciled: total === Number(gl_balance), aging };
}

// ═════════ 帳務查詢（帳款檔、暫收、銀存、理賠帳款） ═════════

/** 科目明細：依科目＋子帳號（保單號碼等）查傳票分錄，含未過帳，期初為起日前已過帳餘額 */
async function glLines({ code, kw, from, to }) {
  const like = kw ? `%${kw}%` : '';
  const [o] = await q(
    `SELECT COALESCE(SUM(l.dr - l.cr), 0)::bigint AS b FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
      WHERE l.account_code = $1 AND v.vdate < $2 AND v.status = ANY($3) AND ($4 = '' OR l.ipolicy1 ILIKE $4)`, [code, from, POSTED, like]);
  const rows = await q(
    `SELECT v.voucher_no, v.vdate, v.vtype, v.vkind, v.status, l.line_no, l.ipolicy1, l.memo, l.dr, l.cr
       FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
      WHERE l.account_code = $1 AND v.vdate BETWEEN $2 AND $3 AND v.status <> '作廢' AND ($4 = '' OR l.ipolicy1 ILIKE $4)
      ORDER BY v.vdate, v.voucher_no, l.line_no LIMIT 1000`, [code, from, to, like]);
  const [acc] = await q('SELECT code, name, dc FROM gl_accounts WHERE code = $1', [code]);
  if (!acc) throw new DbError(404, `查無科目 ${code}`);
  let bal = Number(o.b);
  return { account: trimRow(acc), opening: bal, rows: rows.map((r) => {
    const posted = POSTED.includes(r.status.trim());
    if (posted) bal += Number(r.dr) - Number(r.cr);
    return { ...trimRow(r), dr: Number(r.dr), cr: Number(r.cr), vlabel: (V.VTYPES[r.vtype.trim()] || {}).label || r.vtype.trim(), posted, balance: posted ? bal : null };
  }), closing: bal };
}

async function listLedger({ kw = '', frcvpay = '', ftype = '', limit = 200 } = {}) {
  const like = `%${kw}%`;
  const rows = await q(
    `SELECT id, ipolicy1, ipolicy2, iendorse, dplyend, ftype, nassured, insure_type, mprem, icur, dbegin, dend, fcommit, frcvpay,
            ipay, fpay_cond, iacc, ircv_acc, iofficer, ibroker
       FROM ao_plyedr_prem
      WHERE ($1 = '' OR ipolicy1 ILIKE $2 OR ipolicy2 ILIKE $2 OR nassured ILIKE $2)
        AND ($3 = '' OR frcvpay = $3) AND ($4 = '' OR ftype = $4)
      ORDER BY id DESC LIMIT $5`, [kw, like, frcvpay, ftype, Math.min(Number(limit) || 200, 500)]);
  return rows.map(trimRow);
}

async function getLedger(id) {
  const [r] = await q('SELECT * FROM ao_plyedr_prem WHERE id = $1', [Number(id) || 0]);
  return r ? trimRow(r) : null;
}

async function listSuspense(from, to) {
  return (await q(
    `SELECT s.*, t.voucher_no FROM ao_prem_suspense s LEFT JOIN ao_bank_txn t ON t.id = s.bank_txn_id
      WHERE s.rcv_date BETWEEN $1 AND $2 ORDER BY s.rcv_no`, [from, to])).map(trimRow);
}

async function listBankTxn(from, to) {
  const [{ opening }] = await q(
    `SELECT COALESCE(SUM(CASE dc WHEN 'D' THEN amount ELSE -amount END), 0)::bigint AS opening FROM ao_bank_txn WHERE txn_date < $1`, [from]);
  const rows = await q(
    `SELECT t.id, t.txn_date, t.bank_code, b.bank_name, t.dc, t.amount, t.summary, t.ref_no, t.pay_cond, t.voucher_no,
            $3::bigint + SUM(CASE t.dc WHEN 'D' THEN t.amount ELSE -t.amount END) OVER (ORDER BY t.txn_date, t.id) AS balance
       FROM ao_bank_txn t JOIN ao_bank_accounts b ON b.bank_code = t.bank_code
      WHERE t.txn_date BETWEEN $1 AND $2 ORDER BY t.txn_date, t.id`, [from, to, opening]);
  return { opening: Number(opening), rows: rows.map(trimRow), closing: rows.length ? Number(rows[rows.length - 1].balance) : Number(opening) };
}

async function listClaims(from, to) {
  const rows = await q(
    `SELECT c.*, COALESCE((SELECT json_agg(d ORDER BY d.insure_kind) FROM ao_stl_close_dtl d
                            WHERE d.iclose = c.iclose AND d.iclose_type = c.iclose_type AND d.fstl = c.fstl), '[]') AS details
       FROM ao_stl_close c WHERE c.dclose BETWEEN $1 AND $2 ORDER BY c.iclose`, [from, to]);
  return rows.map((r) => ({ ...trimRow(r), details: (r.details || []).map(trimRow) }));
}

// ═════════ 第二階段：理賠付款 ═════════

const PAY_COND = { 1: '現金', 2: '開票', 3: '匯款' };

/** 付款單號：CP + 民國年月日 + 4 碼 */
async function nextPayNo(client, day) {
  const { rows: [r] } = await client.query(
    `INSERT INTO policy_no_seq (prefix, day, last) VALUES ('CP', $1, 1)
     ON CONFLICT (prefix, day) DO UPDATE SET last = policy_no_seq.last + 1 RETURNING last`, [day]);
  return `CP${roc(day)}${String(r.last).padStart(4, '0')}`;
}

/**
 * 待付賠款：結案立帳傳票已過帳、尚有未付金額的賠案
 * 賠款金額＝明細台幣保險賠款合計；處理中＝待付款＋已付款（不含已作廢）
 */
const PAYABLE_SQL = `
  SELECT c.id, rtrim(c.iclose) AS iclose, rtrim(c.iclaim) AS iclaim, rtrim(c.ipolicy1) AS ipolicy1, c.dclose,
         rtrim(c.fstl_sta) AS fstl_sta, rtrim(c.iacc) AS iacc,
         COALESCE((SELECT SUM(round(d.mstl_nt)) FROM ao_stl_close_dtl d
                    WHERE d.iclose = c.iclose AND d.iclose_type = c.iclose_type AND d.fstl = c.fstl), 0)::bigint AS claim_amt,
         COALESCE((SELECT SUM(p.amount) FROM claim_pay p WHERE p.iclose = rtrim(c.iclose) AND p.status = '已付款'), 0)::bigint AS paid_amt,
         COALESCE((SELECT SUM(p.amount) FROM claim_pay p WHERE p.iclose = rtrim(c.iclose) AND p.status = '待付款'), 0)::bigint AS pending_amt
    FROM ao_stl_close c JOIN gl_voucher v ON v.voucher_no = rtrim(c.iacc)
   WHERE c.fstl = '1' AND c.iacc <> '' AND v.status = '已過帳'`;

async function listPayable(kw = '') {
  const rows = await q(
    `SELECT * FROM (${PAYABLE_SQL}) x
      WHERE claim_amt - paid_amt - pending_amt > 0 AND ($1 = '' OR iclose ILIKE $2 OR iclaim ILIKE $2 OR ipolicy1 ILIKE $2)
      ORDER BY dclose, iclose LIMIT 300`, [kw, `%${kw}%`]);
  return rows.map((r) => {
    const claim = Number(r.claim_amt), paid = Number(r.paid_amt), pend = Number(r.pending_amt);
    return { ...r, claim_amt: claim, paid_amt: paid, pending_amt: pend, unpaid: claim - paid - pend };
  });
}

async function defaultBank(client) {
  const { rows: [b] } = await client.query('SELECT bank_code FROM ao_bank_accounts WHERE is_default AND active LIMIT 1');
  if (!b) throw new DbError(500, '請先在 ao_bank_accounts 設定預設帳戶（is_default = true）');
  return b.bank_code;
}

/** 登錄付款（待付款）：金額不可超過未付金額 */
async function createPayment(p, user) {
  return tx(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('claim_pay'))");
    const { rows: [c] } = await client.query(`SELECT * FROM (${PAYABLE_SQL}) x WHERE iclose = $1`, [p.iclose]);
    if (!c) throw new DbError(409, `賠款號碼 ${p.iclose} 不能付款（查無此賠案，或結案立帳傳票尚未開立／過帳）`);
    const unpaid = Number(c.claim_amt) - Number(c.paid_amt) - Number(c.pending_amt);
    if (p.amount > unpaid) throw new DbError(409, `付款金額 ${p.amount} 超過未付金額 ${unpaid}`);
    const day = taipeiToday();
    const payNo = await nextPayNo(client, day);
    const { rows: [r] } = await client.query(
      `INSERT INTO claim_pay (pay_no, iclose, iclaim, ipolicy1, payee_name, payee_id, pay_cond, payee_bank, payee_account,
                              check_no, bank_code, amount, pay_date, memo, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *`,
      [payNo, c.iclose, c.iclaim, c.ipolicy1, p.payee_name, p.payee_id, p.pay_cond, p.payee_bank, p.payee_account,
        p.check_no, await defaultBank(client), p.amount, p.pay_date || day, p.memo, user || '']);
    return trimRow(r);
  });
}

/** 理賠帳款檔賠案狀態：付清 → P 支付；未付清 → F 審過 */
async function syncClaimStatus(client, iclose) {
  const { rows: [c] } = await client.query(`SELECT claim_amt, paid_amt FROM (${PAYABLE_SQL}) x WHERE iclose = $1`, [iclose]);
  const paidOff = c && Number(c.paid_amt) >= Number(c.claim_amt);
  await client.query(`UPDATE ao_stl_close SET fstl_sta = $2 WHERE rtrim(iclose) = $1 AND fstl = '1' AND fstl_sta IN ('F', 'P')`,
    [iclose, paidOff ? 'P' : 'F']);
}

/**
 * 確認付款：待付款 → 已付款，付款日（不可晚於今天、期間需開放），立銀行存款檔支出
 * checkNos：{ id: 支票號碼 }（開票需有支票號碼）
 */
async function confirmPayments(ids, payDate, checkNos, user) {
  const day = payDate || taipeiToday();
  if (day > taipeiToday()) throw new DbError(400, '付款日不可晚於今天');
  return tx(async (client) => {
    await assertOpen(client, day, '付款');
    const { rows } = await client.query('SELECT * FROM claim_pay WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE', [ids]);
    const done = [];
    const skipped = [];
    for (const p of rows) {
      const no = p.pay_no.trim();
      if (p.status !== '待付款') { skipped.push({ pay_no: no, reason: `狀態為「${p.status.trim()}」` }); continue; }
      const checkNo = String((checkNos || {})[p.id] || p.check_no || '').trim().toUpperCase();
      if (p.pay_cond === '2' && !checkNo) { skipped.push({ pay_no: no, reason: '開票請輸入支票號碼' }); continue; }
      if (p.pay_cond === '2') {
        // 開票：立應付票據，兌現時才記銀存
        const nt = await N.issueForSource(client, { src_type: 'PAYMENT', src_id: p.id, src_no: no, bank_code: p.bank_code.trim(), check_no: checkNo,
          payee: p.payee_name.trim(), amount: p.amount, day, memo: `理賠付款 ${p.iclose.trim()}` }, user);
        await client.query(
          `UPDATE claim_pay SET status = '已付款', pay_date = $2, check_no = $3, bank_txn_id = NULL, paid_by = $4, paid_at = now() WHERE id = $1`,
          [p.id, day, nt.check_no, user || '']);
        await syncClaimStatus(client, p.iclose.trim());
        done.push(no);
        continue;
      }
      const { rows: [t] } = await client.query(
        `INSERT INTO ao_bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond)
         VALUES ($1, $2, 'C', $3, $4, $5, $6) RETURNING id`,
        [day, p.bank_code.trim() || await defaultBank(client), p.amount,
          `理賠付款 ${p.iclose.trim()} ${p.payee_name.trim()}`.slice(0, 100), no, p.pay_cond]);
      await client.query(
        `UPDATE claim_pay SET status = '已付款', pay_date = $2, check_no = $3, bank_txn_id = $4, paid_by = $5, paid_at = now() WHERE id = $1`,
        [p.id, day, checkNo, t.id, user || '']);
      await syncClaimStatus(client, p.iclose.trim());
      done.push(no);
    }
    if (!rows.length) throw new DbError(404, '查無付款單');
    return { paid: done, skipped, pay_date: day };
  });
}

/**
 * 取消付款：待付款 → 已作廢；已付款且尚未開支出傳票 → 刪除銀行存款檔支出、已作廢（付款日期間需開放）
 * 已開支出傳票者，請先作廢（未過帳）或沖正（已過帳）該傳票
 */
async function cancelPayment(id, reason, user) {
  return tx(async (client) => {
    const { rows: [p] } = await client.query('SELECT * FROM claim_pay WHERE id = $1 FOR UPDATE', [id]);
    if (!p) throw new DbError(404, '查無付款單');
    if (p.status === '已作廢') throw new DbError(409, '付款單已作廢');
    if (p.voucher_no) throw new DbError(409, `已開立支出傳票 ${p.voucher_no.trim()}，請先作廢或沖正該傳票`);
    if (p.status === '已付款') {
      await assertOpen(client, p.pay_date, '取消付款');
      await N.voidForSource(client, 'PAYMENT', p.id, `取消付款 ${reason || ''}`);
      await client.query('UPDATE claim_pay SET bank_txn_id = NULL WHERE id = $1', [id]);
      if (p.bank_txn_id) await client.query('DELETE FROM ao_bank_txn WHERE id = $1 AND voucher_no IS NULL', [p.bank_txn_id]);
    }
    await client.query(`UPDATE claim_pay SET status = '已作廢', voided_at = now(), void_reason = $2 WHERE id = $1`,
      [id, `${String(reason || '').slice(0, 80)}（${user || ''}）`]);
    await syncClaimStatus(client, p.iclose.trim());
    return { pay_no: p.pay_no.trim(), status: '已作廢' };
  });
}

async function listPayments(from, to, status) {
  const rows = await q(
    `SELECT p.*, b.bank_name FROM claim_pay p LEFT JOIN ao_bank_accounts b ON b.bank_code = p.bank_code
      WHERE p.pay_date BETWEEN $1 AND $2 AND ($3 = '' OR p.status = $3) ORDER BY p.pay_date, p.pay_no`, [from, to, status || '']);
  return rows.map(trimRow);
}

// ═════════ 佣金：佣金率版本控管、佣金帳款查詢（佣金帳款檔由住火系統出單時寫入） ═════════

const COMM_STATUS = { N: '未收費', R: '已收費', S: '已彙計', P: '已支付' };

async function commReady() {
  const [r] = await q(`SELECT to_regclass('public.comm_rate_ver') IS NOT NULL AND to_regclass('public.ao_commit') IS NOT NULL
                         AND to_regclass('public.comm_broker') IS NOT NULL AS ok`);
  if (!r.ok) throw new DbError(409, '佣金資料表尚未建立：請先部署住火系統新版並執行住火系統 /api/init');
}

/** 佣金率版本＋內容；險種清單；保經代號清單（帳款檔出現過的） */
async function listRateVers() {
  await commReady();
  const vers = (await q('SELECT * FROM comm_rate_ver ORDER BY eff_date DESC, ver_id DESC')).map(trimRow);
  const rates = (await q('SELECT * FROM comm_rate ORDER BY agent_type DESC, ibroker, prefix')).map(trimRow);
  for (const v of vers) v.rates = rates.filter((r) => r.ver_id === v.ver_id).map((r) => ({ ...r, rate: Number(r.rate), fixed_amt: Number(r.fixed_amt) }));
  const prefixes = (await q('SELECT prefix, label, commit_code FROM gl_premium_map ORDER BY prefix')).map(trimRow);
  const brokers = (await q(`SELECT ibroker AS code, name FROM comm_broker WHERE active ORDER BY ibroker`)).map(trimRow);
  // 目前適用：已生效、生效日 ≦ 今天的最新版本
  const today = taipeiToday();
  const current = vers.find((v) => v.status === '生效' && v.eff_date <= today);
  return { versions: vers, prefixes, brokers, current: current ? current.ver_no : null, today };
}

/** 複製成新版本（草稿） */
async function createRateVer(copyFrom, effDate, note, user) {
  await commReady();
  return tx(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('comm_rate_ver'))");
    const { rows: [n] } = await client.query("SELECT COALESCE(max(substr(ver_no, 2)::int), 0) + 1 AS n FROM comm_rate_ver WHERE ver_no ~ '^V[0-9]+$'");
    const verNo = `V${String(n.n).padStart(3, '0')}`;
    const { rows: [v] } = await client.query(
      `INSERT INTO comm_rate_ver (ver_no, eff_date, status, note, created_by) VALUES ($1, $2, '草稿', $3, $4) RETURNING *`,
      [verNo, effDate, note || '', user || '']);
    if (copyFrom) {
      await client.query(
        `INSERT INTO comm_rate (ver_id, agent_type, ibroker, prefix, calc, rate, fixed_amt)
         SELECT $1, agent_type, ibroker, prefix, calc, rate, fixed_amt FROM comm_rate WHERE ver_id = $2`, [v.ver_id, copyFrom]);
    }
    return trimRow(v);
  });
}

async function lockVer(client, verId) {
  const { rows: [v] } = await client.query('SELECT * FROM comm_rate_ver WHERE ver_id = $1 FOR UPDATE', [verId]);
  if (!v) throw new DbError(404, '查無此版本');
  return v;
}

/** 儲存草稿（生效日、說明、整份佣金率） */
async function saveRateVer(verId, { effDate, note, rows }) {
  await commReady();
  return tx(async (client) => {
    const v = await lockVer(client, verId);
    if (v.status !== '草稿') throw new DbError(409, `版本 ${v.ver_no.trim()} 狀態為「${v.status.trim()}」，不能修改；要調整請複製成新版本`);
    const { rows: pf } = await client.query('SELECT prefix FROM gl_premium_map');
    const okPrefix = new Set(pf.map((r) => r.prefix.trim()));
    const seen = new Set();
    for (const r of rows) {
      if (!okPrefix.has(r.prefix)) throw new DbError(400, `險種 ${r.prefix} 不存在`);
      const k = `${r.agent_type}|${r.ibroker}|${r.prefix}`;
      if (seen.has(k)) throw new DbError(400, `重複設定：${r.agent_type === 'B' ? `保經 ${r.ibroker || '全部'}` : '公司業代'}／${r.prefix}`);
      seen.add(k);
    }
    await client.query('UPDATE comm_rate_ver SET eff_date = $2, note = $3 WHERE ver_id = $1', [verId, effDate || v.eff_date, note ?? v.note]);
    await client.query('DELETE FROM comm_rate WHERE ver_id = $1', [verId]);
    for (const r of rows) {
      await client.query(
        `INSERT INTO comm_rate (ver_id, agent_type, ibroker, prefix, calc, rate, fixed_amt) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [verId, r.agent_type, r.ibroker, r.prefix, r.calc, r.calc === 'R' ? r.rate : 0, r.calc === 'F' ? r.fixed_amt : 0]);
    }
    return { ok: true, ver_no: v.ver_no.trim(), count: rows.length };
  });
}

/**
 * 生效：只限草稿；生效日不可早於今天（不回溯，已出單的佣金不會變）；
 * 公司業代、保經（全部）兩種身分 × 每個險種都要有設定
 */
async function activateRateVer(verId, user) {
  await commReady();
  return tx(async (client) => {
    const v = await lockVer(client, verId);
    if (v.status !== '草稿') throw new DbError(409, `版本狀態為「${v.status.trim()}」`);
    const { rows: miss } = await client.query(
      `SELECT a.agent_type, m.prefix FROM (VALUES ('E'), ('B')) a(agent_type) CROSS JOIN gl_premium_map m
        WHERE NOT EXISTS (SELECT 1 FROM comm_rate r WHERE r.ver_id = $1 AND r.agent_type = a.agent_type AND r.ibroker = '' AND r.prefix = m.prefix)
        ORDER BY 1 DESC, 2`, [verId]);
    if (miss.length) {
      throw new DbError(409, `還缺佣金率設定：${miss.map((x) => `${x.agent_type === 'B' ? '保經（全部）' : '公司業代'}／${x.prefix.trim()}`).join('、')}`);
    }
    if (v.eff_date < taipeiToday()) throw new DbError(409, '生效日不可早於今天（不回溯）；請先修改生效日');
    await client.query(`UPDATE comm_rate_ver SET status = '生效', activated_by = $2, activated_at = now() WHERE ver_id = $1`, [verId, user || '']);
    return { ok: true, ver_no: v.ver_no.trim(), eff_date: v.eff_date };
  });
}

/** 停用：只限已生效、生效日在今天之後（還沒套用到任何保單） */
async function deactivateRateVer(verId) {
  await commReady();
  return tx(async (client) => {
    const v = await lockVer(client, verId);
    if (v.status !== '生效') throw new DbError(409, `版本狀態為「${v.status.trim()}」`);
    if (v.eff_date <= taipeiToday()) throw new DbError(409, '已開始適用的版本不能停用（已出單的佣金依此版本計算）；要調整請複製成新版本、設定新的生效日');
    await client.query(`UPDATE comm_rate_ver SET status = '停用' WHERE ver_id = $1`, [verId]);
    return { ok: true, ver_no: v.ver_no.trim() };
  });
}

/** 刪除：只限草稿 */
async function deleteRateVer(verId) {
  await commReady();
  return tx(async (client) => {
    const v = await lockVer(client, verId);
    if (v.status !== '草稿') throw new DbError(409, '只有草稿可以刪除');
    await client.query('DELETE FROM comm_rate_ver WHERE ver_id = $1', [verId]);
    return { ok: true, ver_no: v.ver_no.trim() };
  });
}

/** 佣金帳款查詢（依出單日；可篩身分別、收支註記、關鍵字：保單號碼／經辦人／經紀人） */
async function listCommits({ from, to, agent = '', fstatus = '', kw = '' }) {
  await commReady();
  const rows = await q(
    `SELECT c.*, p.nassured, p.mprem_nt,
            (SELECT json_agg(json_build_object('insure_kind', rtrim(d.insure_kind), 'name', a.name, 'calc', d.calc, 'pcommit', d.pcommit,
                     'mpremium', d.mpremium, 'mcommit_nt', d.mcommit_nt) ORDER BY d.insure_kind)
               FROM ao_commit_dtl d LEFT JOIN gl_accounts a ON a.code = rtrim(d.insure_kind) WHERE d.commit_id = c.id) AS details
       FROM ao_commit c LEFT JOIN ao_plyedr_prem p ON p.id = c.ledger_id
      WHERE c.dplyend BETWEEN $1 AND $2 AND ($3 = '' OR c.agent_type = $3) AND ($4 = '' OR c.fstatus = $4)
        AND ($5 = '' OR c.ipolicy1 ILIKE $6 OR c.iofficer ILIKE $6 OR c.ibroker ILIKE $6)
      ORDER BY c.dplyend DESC, c.id DESC LIMIT 500`, [from, to, agent, fstatus, kw, `%${kw}%`]);
  const list = rows.map((r) => ({ ...trimRow(r), mpremium: Number(r.mpremium), mcommit_nt: Number(r.mcommit_nt), mprem_nt: Number(r.mprem_nt), details: r.details || [] }));
  const sum = (f) => list.filter(f).reduce((t, r) => t + r.mcommit_nt, 0);
  return {
    rows: list,
    totals: {
      count: list.length, commit: sum(() => true),
      E: sum((r) => r.agent_type === 'E'), B: sum((r) => r.agent_type === 'B'),
      N: sum((r) => r.fstatus === 'N'), R: sum((r) => r.fstatus === 'R'),
    },
  };
}

/** 佣金帳款明細（主檔全部欄位＋明細） */
async function getCommit(id) {
  await commReady();
  const [c] = await q('SELECT * FROM ao_commit WHERE id = $1', [Number(id) || 0]);
  if (!c) return null;
  const details = (await q(
    `SELECT d.*, a.name AS account_name FROM ao_commit_dtl d LEFT JOIN gl_accounts a ON a.code = rtrim(d.insure_kind)
      WHERE d.commit_id = $1 ORDER BY d.insure_kind`, [c.id])).map(trimRow);
  return { ...trimRow(c), details };
}

// ═════════ 保經代號檔、保經業代檔 ═════════

async function listBrokers() {
  await commReady();
  const brokers = (await q(
    `SELECT b.*, (SELECT count(*) FROM comm_broker_agent a WHERE a.ibroker = b.ibroker AND a.active)::int AS agent_count
       FROM comm_broker b ORDER BY b.ibroker`)).map(trimRow);
  const agents = (await q('SELECT * FROM comm_broker_agent ORDER BY ibroker, agent_code')).map(trimRow);
  // 保經業代登入代號（sys_users B）還沒建保經業代檔的
  const unmapped = (await q(
    `SELECT u.user_code AS code, u.user_name AS name FROM sys_users u
      WHERE u.user_type = 'B' AND NOT EXISTS (SELECT 1 FROM comm_broker_agent a WHERE a.agent_code = u.user_code) ORDER BY 1`)).map(trimRow);
  return { brokers, agents, unmapped };
}

async function saveBroker(b, user) {
  await commReady();
  await q(
    `INSERT INTO comm_broker (ibroker, name, tax_id, owner, phone, bank_code, account_no, account_name, active, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
     ON CONFLICT (ibroker) DO UPDATE SET name = $2, tax_id = $3, owner = $4, phone = $5, bank_code = $6, account_no = $7,
       account_name = $8, active = $9, updated_by = $10, updated_at = now()`,
    [b.ibroker, b.name, b.tax_id, b.owner, b.phone, b.bank_code, b.account_no, b.account_name, b.active, user || '']);
  return { ok: true, ibroker: b.ibroker };
}

/** 存保經業代；尚未立帳、未彙計的佣金帳款，經紀人改成新的保經代號 */
async function saveAgent(a, user) {
  await commReady();
  return tx(async (client) => {
    const { rows: [b] } = await client.query('SELECT ibroker FROM comm_broker WHERE ibroker = $1', [a.ibroker]);
    if (!b) throw new DbError(400, `保經代號 ${a.ibroker} 不存在，請先建保經代號檔`);
    await client.query(
      `INSERT INTO comm_broker_agent (agent_code, ibroker, name, mobile, email, active, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now())
       ON CONFLICT (agent_code) DO UPDATE SET ibroker = $2, name = $3, mobile = $4, email = $5, active = $6, updated_by = $7, updated_at = now()`,
      [a.agent_code, a.ibroker, a.name, a.mobile, a.email, a.active, user || '']);
    let synced = 0;
    if (a.active) {
      const r = await client.query(
        `UPDATE ao_commit SET ibroker = $2 WHERE agent_type = 'B' AND rtrim(iofficer) = $1 AND iacc = '' AND igroup = '' AND rtrim(ibroker) <> $2 RETURNING id`,
        [a.agent_code, a.ibroker]);
      synced = r.rows.length;
      await client.query(
        `UPDATE ao_commit_dtl d SET ibroker = $2 FROM ao_commit c
          WHERE c.id = d.commit_id AND c.agent_type = 'B' AND rtrim(c.iofficer) = $1 AND c.iacc = '' AND c.igroup = '' AND rtrim(d.ibroker) <> $2`,
        [a.agent_code, a.ibroker]);
    }
    return { ok: true, agent_code: a.agent_code, synced };
  });
}

// ═════════ 佣金對帳單（彙計） ═════════

/** 受款人名稱：保經 → 保經代號檔；公司業代 → 使用者檔姓名 */
async function payeeInfo(client, agentType, codes) {
  if (!codes.length) return new Map();
  const { rows } = agentType === 'B'
    ? await client.query('SELECT rtrim(ibroker) AS code, name, bank_code, account_no, account_name, tax_id, active FROM comm_broker WHERE rtrim(ibroker) = ANY($1)', [codes])
    : await client.query("SELECT rtrim(user_code) AS code, user_name AS name FROM sys_users WHERE user_type = 'E' AND rtrim(user_code) = ANY($1)", [codes]);
  return new Map(rows.map((r) => [r.code, trimRow(r)]));
}

/** 可彙計：已收費（實收實付）、已開佣金立帳傳票、尚未彙計；依收費日期間 */
async function stmtCandidates(client, agentType, from, to) {
  const payee = agentType === 'B' ? 'rtrim(ibroker)' : 'rtrim(iofficer)';
  const { rows } = await client.query(
    `SELECT ${payee} AS payee_code, count(*)::int AS cnt, SUM(mcommit_nt)::bigint AS amt, min(drcv) AS dmin, max(drcv) AS dmax
       FROM ao_commit
      WHERE agent_type = $1 AND fstatus = 'R' AND igroup = '' AND iacc <> '' AND drcv BETWEEN $2 AND $3
      GROUP BY 1 ORDER BY 1`, [agentType, from, to]);
  const { rows: [w] } = await client.query(
    `SELECT count(*) FILTER (WHERE iacc = '')::int AS no_voucher, COALESCE(SUM(mcommit_nt) FILTER (WHERE iacc = ''), 0)::bigint AS no_voucher_amt
       FROM ao_commit WHERE agent_type = $1 AND fstatus = 'R' AND igroup = '' AND drcv BETWEEN $2 AND $3`, [agentType, from, to]);
  const info = await payeeInfo(client, agentType, rows.map((r) => r.payee_code));
  const list = rows.map((r) => {
    const x = info.get(r.payee_code) || {};
    const amt = Number(r.amt);
    let note = '';
    if (amt <= 0) note = '金額不大於 0，延至下期';
    else if (agentType === 'B' && !x.code) note = '保經代號檔沒有這個代號';
    return { payee_code: r.payee_code, payee_name: x.name || '', cnt: r.cnt, amount: amt, dmin: r.dmin, dmax: r.dmax,
      bank: agentType === 'B' ? `${x.bank_code || ''} ${x.account_no || ''}`.trim() : '', ok: !note, note };
  });
  return { list, no_voucher: w.no_voucher, no_voucher_amt: Number(w.no_voucher_amt) };
}

async function previewStatements(agentType, from, to) {
  await commReady();
  const client = await getPool().connect();
  try { return { agent_type: agentType, from, to, ...(await stmtCandidates(client, agentType, from, to)) }; } finally { client.release(); }
}

async function nextStmtNo(client, day) {
  const { rows: [r] } = await client.query(
    `INSERT INTO policy_no_seq (prefix, day, last) VALUES ('G', $1, 1)
     ON CONFLICT (prefix, day) DO UPDATE SET last = policy_no_seq.last + 1 RETURNING last`, [day]);
  return `G${roc(day)}${String(r.last).padStart(4, '0')}`;
}

/** 產製對帳單：每個受款人一張（payees 可指定；金額 ≦ 0 或資料不全的略過） */
async function createStatements(agentType, from, to, payees, user) {
  await commReady();
  return tx(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('comm_stmt'))");
    const c = await stmtCandidates(client, agentType, from, to);
    const pick = payees && payees.length ? new Set(payees) : null;
    const info = await payeeInfo(client, agentType, c.list.map((x) => x.payee_code));
    const day = taipeiToday();
    const { rows: [bk] } = await client.query('SELECT bank_code FROM ao_bank_accounts WHERE is_default AND active LIMIT 1');
    const created = [];
    const skipped = [];
    for (const x of c.list) {
      if (pick && !pick.has(x.payee_code)) continue;
      if (!x.ok) { skipped.push({ payee_code: x.payee_code, reason: x.note }); continue; }
      const p = info.get(x.payee_code) || {};
      const no = await nextStmtNo(client, day);
      const payeeExpr = agentType === 'B' ? 'rtrim(ibroker)' : 'rtrim(iofficer)';
      const { rows: [st] } = await client.query(
        `INSERT INTO comm_stmt (stmt_no, agent_type, payee_code, payee_name, period_from, period_to, cnt, commit_amt, net_amt,
                                payee_bank, payee_account, bank_code, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, $10, $11, $12) RETURNING id`,
        [no, agentType, x.payee_code, x.payee_name, from, to, x.cnt, x.amount, p.bank_code || '', p.account_no || '', bk ? bk.bank_code : '', user || '']);
      const r = await client.query(
        `UPDATE ao_commit SET fstatus = 'S', igroup = $1, dgroup = $2
          WHERE agent_type = $3 AND ${payeeExpr} = $4 AND fstatus = 'R' AND igroup = '' AND iacc <> '' AND drcv BETWEEN $5 AND $6 RETURNING id`,
        [no, day, agentType, x.payee_code, from, to]);
      if (r.rows.length !== x.cnt) throw new DbError(409, '佣金帳款在產製時有異動，請重新預覽');
      created.push({ id: st.id, stmt_no: no, payee_code: x.payee_code, payee_name: x.payee_name, cnt: x.cnt, amount: x.amount });
    }
    return { created, skipped };
  });
}

async function lockStmt(client, id) {
  const { rows: [s] } = await client.query('SELECT * FROM comm_stmt WHERE id = $1 FOR UPDATE', [id]);
  if (!s) throw new DbError(404, '查無對帳單');
  return s;
}

/** 確認：保經需發票號碼／日期；公司業代可填代扣稅款；匯款需受款帳戶 */
async function confirmStatement(id, f, user) {
  await commReady();
  return tx(async (client) => {
    const s = await lockStmt(client, id);
    if (!['已彙計', '已確認'].includes(s.status)) throw new DbError(409, `對帳單狀態為「${s.status.trim()}」`);
    const amt = Number(s.commit_amt);
    const w = s.agent_type === 'B' ? 0 : f.withhold_amt;
    if (s.agent_type === 'B') {
      if (!f.invoice_no) throw new DbError(400, '保經對帳單請輸入發票號碼');
      if (!f.invoice_date) throw new DbError(400, '請輸入發票日期');
    }
    if (w > amt) throw new DbError(400, '代扣稅款不可大於佣金');
    if (f.pay_cond === '3' && (!f.payee_bank || !f.payee_account)) throw new DbError(400, '匯款請輸入受款銀行代碼與帳號');
    await client.query(
      `UPDATE comm_stmt SET status = '已確認', invoice_no = $2, invoice_date = $3, withhold_amt = $4, net_amt = $5, pay_cond = $6,
              payee_bank = $7, payee_account = $8, memo = $9, confirmed_by = $10, confirmed_at = now() WHERE id = $1`,
      [id, s.agent_type === 'B' ? f.invoice_no : '', s.agent_type === 'B' ? f.invoice_date : null, w, amt - w, f.pay_cond,
        f.pay_cond === '3' ? f.payee_bank : '', f.pay_cond === '3' ? f.payee_account : '', f.memo || '', user || '']);
    return { ok: true, stmt_no: s.stmt_no.trim(), net_amt: amt - w };
  });
}

/** 付款：已確認 → 已付款，立銀存支出（實付），佣金帳款改已支付 */
async function payStatements(ids, payDate, user) {
  await commReady();
  const day = payDate || taipeiToday();
  if (day > taipeiToday()) throw new DbError(400, '付款日不可晚於今天');
  return tx(async (client) => {
    await assertOpen(client, day, '付款');
    const { rows } = await client.query('SELECT * FROM comm_stmt WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE', [ids]);
    if (!rows.length) throw new DbError(404, '查無對帳單');
    const paid = [];
    const skipped = [];
    for (const s of rows) {
      const no = s.stmt_no.trim();
      if (s.status !== '已確認') { skipped.push({ stmt_no: no, reason: `狀態為「${s.status.trim()}」，請先確認` }); continue; }
      let txnId = null;
      if (Number(s.net_amt) > 0) {
        const { rows: [t] } = await client.query(
          `INSERT INTO ao_bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond) VALUES ($1, $2, 'C', $3, $4, $5, $6) RETURNING id`,
          [day, s.bank_code.trim() || 'B001', s.net_amt, `佣金付款 ${s.payee_code.trim()} ${s.payee_name.trim()}`.slice(0, 100), no, s.pay_cond]);
        txnId = t.id;
      }
      await client.query(`UPDATE comm_stmt SET status = '已付款', pay_date = $2, bank_txn_id = $3, paid_by = $4, paid_at = now() WHERE id = $1`,
        [s.id, day, txnId, user || '']);
      await client.query(`UPDATE ao_commit SET fstatus = 'P', ipay = $1, dpay = $2 WHERE igroup = $1`, [no, day]);
      paid.push(no);
    }
    return { paid, skipped, pay_date: day };
  });
}

/** 取消付款：已付款、還沒開佣金付款傳票 → 已確認，刪除銀存支出 */
async function unpayStatement(id) {
  await commReady();
  return tx(async (client) => {
    const s = await lockStmt(client, id);
    if (s.status !== '已付款') throw new DbError(409, `對帳單狀態為「${s.status.trim()}」`);
    if (s.voucher_no) throw new DbError(409, `已開立佣金付款傳票 ${s.voucher_no.trim()}，請先作廢或沖正該傳票`);
    await assertOpen(client, s.pay_date, '取消付款');
    await client.query(`UPDATE comm_stmt SET status = '已確認', pay_date = NULL, bank_txn_id = NULL, paid_by = '', paid_at = NULL WHERE id = $1`, [id]);
    if (s.bank_txn_id) await client.query('DELETE FROM ao_bank_txn WHERE id = $1 AND voucher_no IS NULL', [s.bank_txn_id]);
    await client.query(`UPDATE ao_commit SET fstatus = 'S', ipay = '', dpay = NULL WHERE igroup = $1`, [s.stmt_no.trim()]);
    return { ok: true, stmt_no: s.stmt_no.trim() };
  });
}

/** 作廢：未付款的對帳單；佣金帳款放回已收費、清除彙計單號 */
async function voidStatement(id, reason, user) {
  await commReady();
  return tx(async (client) => {
    const s = await lockStmt(client, id);
    if (!['已彙計', '已確認'].includes(s.status)) throw new DbError(409, s.status === '已付款' ? '已付款的對帳單請先取消付款' : `對帳單狀態為「${s.status.trim()}」`);
    await client.query(`UPDATE comm_stmt SET status = '已作廢', voided_at = now(), void_reason = $2 WHERE id = $1`,
      [id, `${String(reason || '').slice(0, 80)}（${user || ''}）`]);
    await client.query(`UPDATE ao_commit SET fstatus = 'R', igroup = '', dgroup = NULL WHERE igroup = $1`, [s.stmt_no.trim()]);
    return { ok: true, stmt_no: s.stmt_no.trim() };
  });
}

async function listStatements(from, to, agentType, status) {
  await commReady();
  return (await q(
    `SELECT * FROM comm_stmt WHERE (created_at AT TIME ZONE 'Asia/Taipei')::date BETWEEN $1 AND $2
        AND ($3 = '' OR agent_type = $3) AND ($4 = '' OR status = $4) ORDER BY id DESC LIMIT 500`,
    [from, to, agentType || '', status || ''])).map((r) => ({ ...trimRow(r), id: Number(r.id) })); // BIGINT 在 pg 回傳字串
}

/** 對帳單內容（列印用）：表頭＋佣金帳款明細＋受款人資料 */
async function getStatement(id) {
  await commReady();
  const [s] = await q('SELECT * FROM comm_stmt WHERE id = $1', [Number(id) || 0]);
  if (!s) return null;
  const items = (await q(
    `SELECT c.id, rtrim(c.ipolicy1) AS ipolicy1, c.dplyend, c.drcv, rtrim(c.ircv) AS ircv, rtrim(c.iofficer) AS iofficer, c.mpremium, c.mcommit_nt,
            p.nassured, (SELECT string_agg(rtrim(d.insure_kind) || CASE WHEN d.calc = 'F' THEN ' 定額' ELSE ' ' || round(d.pcommit * 100, 2) || '%' END, '、')
                           FROM ao_commit_dtl d WHERE d.commit_id = c.id) AS kinds
       FROM ao_commit c LEFT JOIN ao_plyedr_prem p ON p.id = c.ledger_id
      WHERE c.igroup = $1 ORDER BY c.drcv, c.ipolicy1`, [s.stmt_no.trim()])).map(trimRow);
  let payee = null;
  if (s.agent_type === 'B') [payee] = (await q('SELECT * FROM comm_broker WHERE ibroker = $1', [s.payee_code.trim()])).map(trimRow);
  return { ...trimRow(s), items: items.map((x) => ({ ...x, mpremium: Number(x.mpremium), mcommit_nt: Number(x.mcommit_nt) })), payee };
}

// ═════════ 退保費（批減／退保／註銷） ═════════

/** 待退費：帳款檔批單列（負數、F 退保審過、批單立帳傳票已開） */
async function listRefundable(kw = '') {
  const [t] = await q("SELECT to_regclass('public.ao_endorse') IS NOT NULL AS ok");
  const rows = await q(
    `SELECT a.id, rtrim(a.ipolicy1) AS ipolicy1, rtrim(a.iendorse) AS iendorse, a.ftype, a.nassured, a.dplyend, (-a.mprem_nt)::bigint AS amount,
            rtrim(a.iacc) AS iacc, rtrim(a.eprocess) AS eprocess, rtrim(a.aassured) AS aassured
            ${t.ok ? ", (SELECT e.reason FROM ao_endorse e WHERE e.ledger_id = a.id LIMIT 1) AS reason" : ", '' AS reason"}
       FROM ao_plyedr_prem a
      WHERE a.mprem_nt < 0 AND a.frcvpay = 'F' AND a.iacc <> ''
        AND ($1 = '' OR a.ipolicy1 ILIKE $2 OR a.nassured ILIKE $2 OR a.iendorse ILIKE $2)
      ORDER BY a.dplyend, a.id LIMIT 300`, [kw, `%${kw}%`]);
  const [w] = await q(`SELECT count(*)::int AS n FROM ao_plyedr_prem WHERE mprem_nt < 0 AND frcvpay = 'F' AND iacc = ''`);
  return { rows: rows.map((r) => ({ ...trimRow(r), id: Number(r.id), amount: Number(r.amount) })), no_voucher: w.n };
}

async function nextRefundNo(client, day) {
  const { rows: [r] } = await client.query(
    `INSERT INTO policy_no_seq (prefix, day, last) VALUES ('F', $1, 1)
     ON CONFLICT (prefix, day) DO UPDATE SET last = policy_no_seq.last + 1 RETURNING last`, [day]);
  return `F${roc(day)}${String(r.last).padStart(4, '0')}`;
}

/** 退費：立退費單、銀存支出；帳款檔批單列改已收付（P、退撥單號）；追回的佣金改已收費（下期對帳單扣回） */
async function createRefund(p, user) {
  const day = p.pay_date || taipeiToday();
  if (day > taipeiToday()) throw new DbError(400, '退費日不可晚於今天');
  return tx(async (client) => {
    await assertOpen(client, day, '退費');
    const { rows: [l] } = await client.query(
      `SELECT * FROM ao_plyedr_prem WHERE id = $1 FOR UPDATE`, [p.ledger_id]);
    if (!l || Number(l.mprem_nt) >= 0 || l.frcvpay.trim() !== 'F') throw new DbError(409, '這筆帳款不是待退費的批單');
    if (!l.iacc.trim()) throw new DbError(409, '批單立帳傳票尚未開立，請先到「傳票開立」開立');
    const amount = -Number(l.mprem_nt);
    const no = await nextRefundNo(client, day);
    const { rows: [bk] } = await client.query('SELECT bank_code FROM ao_bank_accounts WHERE is_default AND active LIMIT 1');
    const bankCode = bk ? bk.bank_code : 'B001';
    // 開票：立應付票據（兌現時才記銀存）；其他方式立銀存支出
    const t = p.pay_cond === '2' ? { id: null } : (await client.query(
      `INSERT INTO ao_bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond) VALUES ($1, $2, 'C', $3, $4, $5, $6) RETURNING id`,
      [day, bankCode, amount, `退保費 ${l.ipolicy1.trim()} ${p.payee_name}`.slice(0, 100), no, p.pay_cond])).rows[0];
    if (p.pay_cond === '2') p.check_no = await N.checkNumber(client, String(bankCode).trim(), p.check_no);
    const { rows: [r] } = await client.query(
      `INSERT INTO refund_pay (refund_no, ledger_id, ipolicy1, iendorse, payee_name, payee_id, pay_cond, payee_bank, payee_account, check_no,
                               bank_code, amount, pay_date, bank_txn_id, memo, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING *`,
      [no, l.id, l.ipolicy1.trim(), l.iendorse.trim(), p.payee_name, p.payee_id, p.pay_cond, p.payee_bank, p.payee_account, p.check_no,
        bankCode, amount, day, t.id, p.memo, user || '']);
    if (p.pay_cond === '2') {
      await N.issueForSource(client, { src_type: 'REFUND', src_id: r.id, src_no: no, bank_code: String(bankCode).trim(), check_no: p.check_no,
        payee: p.payee_name, amount, day, memo: `退保費 ${l.ipolicy1.trim()}` }, user);
    }
    await client.query(`UPDATE ao_plyedr_prem SET frcvpay = 'P', ipay = $2, dpay = $3, fpay_cond = $4 WHERE id = $1`,
      [l.id, no, day, p.pay_cond === '4' ? '4' : p.pay_cond]);
    const { rows: [c] } = await client.query("SELECT to_regclass('public.ao_commit') IS NOT NULL AS ok");
    if (c.ok) await client.query(`UPDATE ao_commit SET fstatus = 'R', ircv = $2, drcv = $3 WHERE ledger_id = $1 AND fstatus = 'N'`, [l.id, no, day]);
    return { ...trimRow(r), id: Number(r.id), amount };
  });
}

/** 取消退費：還沒開退保費傳票者；銀存支出刪除、帳款檔批單列回 F；追回佣金回未收費（已列入對帳單者不可取消） */
async function cancelRefund(id, reason, user) {
  return tx(async (client) => {
    const { rows: [r] } = await client.query('SELECT * FROM refund_pay WHERE id = $1 FOR UPDATE', [id]);
    if (!r) throw new DbError(404, '查無退費單');
    if (r.status !== '已退費') throw new DbError(409, `退費單狀態為「${r.status.trim()}」`);
    if (r.voucher_no) throw new DbError(409, `已開立退保費傳票 ${r.voucher_no.trim()}，請先作廢或沖正該傳票`);
    await assertOpen(client, r.pay_date, '取消退費');
    const { rows: [c] } = await client.query("SELECT to_regclass('public.ao_commit') IS NOT NULL AS ok");
    if (c.ok) {
      const { rows: [g] } = await client.query(`SELECT count(*)::int AS n FROM ao_commit WHERE ledger_id = $1 AND fstatus IN ('S', 'P')`, [r.ledger_id]);
      if (g.n) throw new DbError(409, '追回的佣金已列入佣金對帳單，請先作廢該對帳單');
      await client.query(`UPDATE ao_commit SET fstatus = 'N', ircv = '', drcv = NULL WHERE ledger_id = $1 AND fstatus = 'R'`, [r.ledger_id]);
    }
    await N.voidForSource(client, 'REFUND', r.id, `取消退費 ${reason || ''}`);
    await client.query(`UPDATE refund_pay SET status = '已作廢', bank_txn_id = NULL, voided_at = now(), void_reason = $2 WHERE id = $1`,
      [id, `${String(reason || '').slice(0, 80)}（${user || ''}）`]);
    if (r.bank_txn_id) await client.query('DELETE FROM ao_bank_txn WHERE id = $1 AND voucher_no IS NULL', [r.bank_txn_id]);
    await client.query(`UPDATE ao_plyedr_prem SET frcvpay = 'F', ipay = '', dpay = NULL, fpay_cond = '' WHERE id = $1`, [r.ledger_id]);
    return { ok: true, refund_no: r.refund_no.trim() };
  });
}

async function listRefunds(from, to, status) {
  const [t] = await q("SELECT to_regclass('public.refund_pay') IS NOT NULL AS ok");
  if (!t.ok) throw new DbError(409, '退費資料表尚未建立，請先執行財會 /api/init');
  return (await q(
    `SELECT * FROM refund_pay WHERE pay_date BETWEEN $1 AND $2 AND ($3 = '' OR status = $3) ORDER BY pay_date DESC, id DESC LIMIT 500`,
    [from, to, status || ''])).map((r) => ({ ...trimRow(r), id: Number(r.id), amount: Number(r.amount) }));
}

// ═════════ 未滿期保費準備、強制險特別準備 ═════════
const U = require('./upr');

async function reserveReady(client) {
  const { rows: [r] } = await client.query(
    `SELECT to_regclass('public.reserve_run') IS NOT NULL AS run, to_regclass('public.ao_endorse') IS NOT NULL AS endorse,
            to_regclass('public.refund_param') IS NOT NULL AS param, to_regclass('public.ao_claim_reserve_log') IS NOT NULL AS os`);
  return r;
}

/** 計算某月底的未滿期保費準備與強制險特別準備（不寫入） */
async function reserveCompute(client, period) {
  const ok = await reserveReady(client);
  if (!ok.run) throw new DbError(409, '準備金資料表尚未建立，請先執行財會 /api/init');
  const asof = U.monthEnd(period);
  const from = `${period}-01`;
  const prevEnd = U.monthEnd(U.prevPeriod(period));
  const { rows } = await client.query(
    `SELECT a.id, rtrim(a.ipolicy1) AS ipolicy1, rtrim(a.ftype) AS ftype, a.mprem_nt, a.dplyend, a.dbegin, a.dend
            ${ok.endorse ? ', (SELECT e.eff_date FROM ao_endorse e WHERE e.ledger_id = a.id LIMIT 1) AS eff_date' : ', NULL AS eff_date'}
       FROM ao_plyedr_prem a WHERE a.ftype IN ('P', 'E', '1', '5') AND a.mprem_nt <> 0 AND a.dplyend <= $1`, [asof]);
  const terms = {};
  if (ok.endorse) {
    const { rows: t } = await client.query(
      `SELECT ipolicy1, min((created_at AT TIME ZONE 'Asia/Taipei')::date) AS d FROM ao_endorse WHERE etype IN ('1', '5') GROUP BY ipolicy1`);
    for (const x of t) terms[x.ipolicy1.trim()] = x.d;
  }
  const deduct = {};
  if (ok.param) {
    const { rows: pr } = await client.query(`SELECT prefix, deduct_amt FROM refund_param WHERE deduct_amt > 0`);
    for (const x of pr) deduct[x.prefix.trim()] = Number(x.deduct_amt);
  }
  const { rows: maps } = await client.query(
    'SELECT prefix, label, upr_code, upr_exp_code, upr_rev_code, os_code, os_exp_code, os_rev_code, ibnr_rate FROM gl_premium_map ORDER BY prefix');
  const cur = U.computeUpr(rows, terms, asof, deduct);
  const prevUpr = U.computeUpr(rows, terms, prevEnd, deduct);
  // 已報未付：各案各險類在月底當時的預估（未決賠款檔異動紀錄重建）
  const osAt = async (d) => {
    if (!ok.os) return [];
    const { rows: o } = await client.query(
      `SELECT DISTINCT ON (l.iclaim, l.insure_kind) l.iclaim, l.insure_kind, l.mest, l.status, l.dchange, r.ipolicy1, r.description, r.dreport
         FROM ao_claim_reserve_log l LEFT JOIN ao_claim_reserve r ON r.iclaim = l.iclaim AND r.insure_kind = l.insure_kind
        WHERE l.dchange <= $1 ORDER BY l.iclaim, l.insure_kind, l.dchange DESC, l.id DESC`, [d]);
    return o.filter((x) => x.status.trim() === '未決' && Number(x.mest) > 0)
      .map((x) => ({ iclaim: x.iclaim.trim(), kind: x.insure_kind.trim(), amount: Number(x.mest), dchange: x.dchange, ipolicy1: (x.ipolicy1 || '').trim(), description: (x.description || '').trim(), dreport: x.dreport }));
  };
  const osCur = await osAt(asof);
  const osSum = (list, prefix) => list.filter((x) => x.kind === prefix).reduce((t, x) => t + x.amount, 0);
  const writtenOf = (prefix) => rows.filter((r) => r.ipolicy1.startsWith(prefix) && r.dplyend >= from && r.dplyend <= asof).reduce((t, r) => t + Number(r.mprem_nt), 0);
  const { rows: [prev] } = await client.query(
    `SELECT * FROM reserve_run WHERE status = '有效' AND period < $1 ORDER BY period DESC LIMIT 1`, [period]);
  const prevLines = Object.fromEntries((prev ? prev.lines : []).map((l) => [l.prefix, l]));
  const lines = maps.map((m) => {
    const px = m.prefix.trim();
    const b = cur.byPrefix[px] || { policies: 0, premium: 0, upr: 0, upr_pure: 0 };
    const pb = prevUpr.byPrefix[px] || { upr: 0 };
    const pl = prevLines[px] || {};
    const earned = Math.round(writtenOf(px) + pb.upr - b.upr);
    const rate = Number(m.ibnr_rate) || 0;
    return { prefix: px, label: m.label.trim(), upr_code: m.upr_code, upr_exp_code: m.upr_exp_code, upr_rev_code: m.upr_rev_code,
      os_code: m.os_code, os_exp_code: m.os_exp_code, os_rev_code: m.os_rev_code, ibnr_rate: rate,
      policies: b.policies, premium: b.premium, upr: b.upr, prev_upr: Number(pl.upr || 0),
      earned, os: osSum(osCur, px), ibnr: Math.max(0, Math.round(earned * rate)), prev_os: Number(pl.os || 0), prev_ibnr: Number(pl.ibnr || 0) };
  });
  // 強制險特別準備
  const cc = cur.byPrefix.CC || { upr_pure: 0 };
  const prevRunIsLastMonth = prev && prev.period === U.prevPeriod(period);
  const prevPure = prevRunIsLastMonth ? Number(prev.cc_upr_pure) : ((U.computeUpr(rows, terms, prevEnd, deduct).byPrefix.CC || {}).upr_pure || 0);
  const written = U.writtenPure(rows, from, asof, 'CC', deduct.CC || 0);
  const earned = Math.round((written + prevPure - cc.upr_pure) * 100) / 100;
  const { rows: [cl] } = await client.query(
    `SELECT COALESCE(SUM(round(d.mstl_nt)), 0)::bigint AS amt FROM ao_stl_close c
       JOIN ao_stl_close_dtl d ON d.iclose = c.iclose AND d.iclose_type = c.iclose_type AND d.fstl = c.fstl
      WHERE c.fstl = '1' AND rtrim(d.insure_kind) = '5111' AND c.dclose BETWEEN $1 AND $2`, [from, asof]);
  // 強制險已發生賠款＝本月結案（已決）＋未決賠款準備（已報＋未報）增減
  const ccLine = lines.find((l) => l.prefix === 'CC') || { os: 0, ibnr: 0 };
  let prevCcOs = 0;
  let prevCcIbnr = 0;
  if (prevRunIsLastMonth) {
    const pl = prevLines.CC || {};
    prevCcOs = Number(pl.os || 0);
    prevCcIbnr = Number(pl.ibnr || 0);
  } else {
    prevCcOs = osSum(await osAt(prevEnd), 'CC');
  }
  const paidClaims = Number(cl.amt);
  const claims = paidClaims + (ccLine.os - prevCcOs) + (ccLine.ibnr - prevCcIbnr);
  const change = Math.round(earned - claims);
  const prevBal = prev ? Number(prev.spr_balance) : 0;
  return {
    period, asof, lines, policies: cur.policies,
    upr_total: lines.reduce((t, l) => t + l.upr, 0), prev_total: lines.reduce((t, l) => t + l.prev_upr, 0), prev_period: prev ? prev.period : null,
    os_total: lines.reduce((t, l) => t + l.os + l.ibnr, 0), prev_os_total: lines.reduce((t, l) => t + l.prev_os + l.prev_ibnr, 0),
    claims_os: osCur,
    spr: { written, prev_upr_pure: prevPure, upr_pure: cc.upr_pure, earned, claims, paid_claims: paidClaims, os_change: ccLine.os - prevCcOs,
      ibnr_change: ccLine.ibnr - prevCcIbnr, change, prev_balance: prevBal, balance: prevBal + change, deduct: deduct.CC || 0 },
  };
}

async function reserveRunOf(client, period) {
  const { rows: [r] } = await client.query(`SELECT * FROM reserve_run WHERE period = $1 AND status = '有效'`, [period]);
  return r ? { ...trimRow(r), id: Number(r.id), upr_total: Number(r.upr_total), spr_change: Number(r.spr_change), spr_balance: Number(r.spr_balance) } : null;
}

/** 已開立的準備金傳票與重算結果是否一致 */
function reserveSame(run, c) {
  if (!run) return false;
  const k = (l) => ['upr', 'prev_upr', 'os', 'ibnr', 'prev_os', 'prev_ibnr'].map((f) => Number(l[f] || 0)).join('|');
  const a = Object.fromEntries(run.lines.map((l) => [l.prefix, k(l)]));
  return c.lines.every((l) => (a[l.prefix] || '0|0|0|0|0|0') === k(l)) && Number(run.spr_change) === c.spr.change;
}

async function reservePreview(period) {
  const client = await getPool().connect();
  try {
    const c = await reserveCompute(client, period);
    const run = await reserveRunOf(client, period);
    return { ...c, run, changed: run ? !reserveSame(run, c) : false, closed: (await closedSet(client)).has(period) };
  } finally {
    client.release();
  }
}

/** 開立準備金傳票（月底日期）：收回上次提存、提存本月底；強制險特別準備淨變動 */
async function reserveCreate(period, user) {
  return tx(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('reserve_run'))");
    if ((await closedSet(client)).has(period)) throw new DbError(409, `${period} 已結帳，不能再開立（已結帳月份的差異會併入下一次提存）`);
    const old = await reserveRunOf(client, period);
    if (old && old.voucher_no) throw new DbError(409, `${period} 已開立準備金傳票；要重算請先作廢（未過帳）或沖正（已過帳）該傳票`);
    if (old) await client.query(`UPDATE reserve_run SET status = '作廢' WHERE id = $1`, [old.id]);   // 不需傳票的紀錄（金額 0）直接重算
    const { rows: [later] } = await client.query(`SELECT period FROM reserve_run WHERE status = '有效' AND period > $1 LIMIT 1`, [period]);
    if (later) throw new DbError(409, `已開立 ${later.period} 的準備金傳票，不能再開之前月份`);
    const c = await reserveCompute(client, period);
    const gl = await loadGl(client);
    const lines = [];
    for (const l of c.lines) {
      if (!l.upr_code) { if (l.upr || l.prev_upr) throw new DbError(500, `險種 ${l.prefix} 未設定未滿期保費準備科目（gl_premium_map.upr_code）`); continue; }
      if (l.prev_upr) {
        lines.push({ account_code: l.upr_code, dr: l.prev_upr, cr: 0, ipolicy1: l.prefix, memo: `收回 ${c.prev_period} 未滿期保費準備－${l.label}` });
        lines.push({ account_code: l.upr_rev_code, dr: 0, cr: l.prev_upr, ipolicy1: l.prefix, memo: `收回未滿期保費準備－${l.label}` });
      }
      if (l.upr) {
        lines.push({ account_code: l.upr_exp_code, dr: l.upr, cr: 0, ipolicy1: l.prefix, memo: `提存未滿期保費準備－${l.label}` });
        lines.push({ account_code: l.upr_code, dr: 0, cr: l.upr, ipolicy1: l.prefix, memo: `提存 ${period} 未滿期保費準備－${l.label}` });
      }
    }
    // 賠款準備（已報未付、未報 IBNR）：收回上次、提存本月底
    for (const l of c.lines) {
      const parts = [['已報未付', l.prev_os, l.os], ['未報（IBNR）', l.prev_ibnr, l.ibnr]];
      if (!l.os_code) { if (l.os || l.ibnr || l.prev_os || l.prev_ibnr) throw new DbError(500, `險種 ${l.prefix} 未設定賠款準備科目（gl_premium_map.os_code）`); continue; }
      for (const [nm, prevAmt] of parts) {
        if (!prevAmt) continue;
        lines.push({ account_code: l.os_code, dr: prevAmt, cr: 0, ipolicy1: l.prefix, memo: `收回 ${c.prev_period} 賠款準備（${nm}）－${l.label}` });
        lines.push({ account_code: l.os_rev_code, dr: 0, cr: prevAmt, ipolicy1: l.prefix, memo: `收回賠款準備（${nm}）－${l.label}` });
      }
      for (const [nm, , amt] of parts) {
        if (!amt) continue;
        lines.push({ account_code: l.os_exp_code, dr: amt, cr: 0, ipolicy1: l.prefix, memo: `提存賠款準備（${nm}）－${l.label}` });
        lines.push({ account_code: l.os_code, dr: 0, cr: amt, ipolicy1: l.prefix, memo: `提存 ${period} 賠款準備（${nm}）－${l.label}` });
      }
    }
    const spr = c.spr.change;
    if (spr) {
      const exp = gl.map.SPR_EXP || '5221';
      const liab = gl.map.SPR || '2221';
      lines.push({ account_code: spr > 0 ? exp : liab, dr: Math.abs(spr), cr: 0, ipolicy1: 'CC', memo: spr > 0 ? '提存強制險特別準備' : '收回強制險特別準備' });
      lines.push({ account_code: spr > 0 ? liab : exp, dr: 0, cr: Math.abs(spr), ipolicy1: 'CC', memo: '特別準備淨變動－強制汽車責任保險' });
    }
    lines.forEach((l, i) => { l.line_no = i + 1; });
    const total = lines.reduce((t, l) => t + l.dr, 0);
    const { rows: [run] } = await client.query(
      `INSERT INTO reserve_run (period, asof, lines, upr_total, prev_total, cc_upr_pure, spr_written, spr_earned, spr_claims, spr_change, spr_balance, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      [period, c.asof, JSON.stringify(c.lines.map(({ prefix, label, policies, premium, upr, prev_upr, earned, os, ibnr, prev_os, prev_ibnr }) =>
        ({ prefix, label, policies, premium, upr, prev_upr, earned, os, ibnr, prev_os, prev_ibnr }))),
        c.upr_total, c.prev_total, c.spr.upr_pure, c.spr.written, c.spr.earned, c.spr.claims, spr, c.spr.balance, user || '']);
    if (!lines.length) return { voucher_no: null, period, upr_total: 0, prev_total: 0, spr_change: 0, lines: 0 };   // 沒有準備金：只留紀錄，月結可通過
    const no = await nextVoucherNo(client, c.asof);
    await client.query(
      `INSERT INTO gl_voucher (voucher_no, vdate, vtype, vkind, summary, total_dr, total_cr, doc_count, created_by)
       VALUES ($1, $2, 'RESERVE', '轉帳傳票', $3, $4, $4, $5, $6)`,
      [no, c.asof, `${roc(c.asof)} 準備金提存（未滿期保費準備、賠款準備${c.prev_total || c.prev_os_total ? '收回／' : ''}提存、強制險特別準備）`, total, c.policies.length, user || '']);
    for (const l of lines) {
      await client.query(`INSERT INTO gl_voucher_line (voucher_no, line_no, account_code, dr, cr, ipolicy1, memo) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [no, l.line_no, l.account_code, l.dr, l.cr, l.ipolicy1, l.memo.slice(0, 100)]);
    }
    await client.query(`INSERT INTO gl_voucher_src (ledger_id, vtype, voucher_no) VALUES ($1, 'RESERVE', $2)`, [run.id, no]);
    await client.query('UPDATE reserve_run SET voucher_no = $2 WHERE id = $1', [run.id, no]);
    return { voucher_no: no, period, upr_total: c.upr_total, prev_total: c.prev_total, spr_change: spr, lines: lines.length };
  });
}

// ═════════ 營業稅（整期計算，每二個月一期）═════════
const VAT_RATE = 0.05;
const CC_CLAIM_CODE = '5111';   // 強制汽車責任保險賠款：不從銷售額扣除（待會計師確認）

/** 申報期：起月須為單月（1、3、5、7、9、11），回傳 { period, from, to } */
function vatPeriod(period) {
  const m = Number(period.slice(5, 7));
  if (m % 2 === 0) throw new DbError(400, '營業稅申報期為每二個月一期，請輸入單月（1、3、5、7、9、11 月）');
  const end = `${period.slice(0, 5)}${String(m + 1).padStart(2, '0')}`;
  return { period, from: `${period}-01`, to: U.monthEnd(end), end };
}

async function vatReady(client) {
  const { rows: [r] } = await client.query("SELECT to_regclass('public.vat_run') IS NOT NULL AS ok");
  return r.ok;
}

/** 計算某申報期的銷售額與稅額（不寫入） */
async function vatCompute(client, period) {
  if (!(await vatReady(client))) throw new DbError(409, '營業稅資料表尚未建立，請先執行財會 /api/init');
  const p = vatPeriod(period);
  const { rows: maps } = await client.query('SELECT prefix, label, tax_rate FROM gl_premium_map ORDER BY prefix');
  const { rows: prem } = await client.query(
    `SELECT substring(rtrim(ipolicy1) from '^[A-Z]+') AS prefix, count(*)::int AS n, COALESCE(SUM(mprem_nt), 0)::bigint AS amt
       FROM ao_plyedr_prem WHERE ftype IN ('P', 'E', '1', '5') AND mprem_nt <> 0 AND dplyend BETWEEN $1 AND $2 GROUP BY 1`, [p.from, p.to]);
  const byPx = Object.fromEntries(prem.map((r) => [r.prefix, r]));
  const lines = maps.map((m) => {
    const px = m.prefix.trim();
    const r = byPx[px] || { n: 0, amt: 0 };
    const rate = Number(m.tax_rate);
    return { prefix: px, label: m.label.trim(), rate, rows: r.n, premium: Number(r.amt), taxable: rate > 0 };
  });
  const unknown = prem.filter((r) => !maps.some((m) => m.prefix.trim() === r.prefix));
  if (unknown.length) throw new DbError(500, `險種 ${unknown.map((r) => r.prefix).join('、')} 未設定保費對照（gl_premium_map）`);
  const premium = lines.filter((l) => l.taxable).reduce((t, l) => t + l.premium, 0);
  const exempt = lines.filter((l) => !l.taxable).reduce((t, l) => t + l.premium, 0);
  const { rows: cl } = await client.query(
    `SELECT rtrim(d.insure_kind) AS kind, count(DISTINCT c.iclose)::int AS n, COALESCE(SUM(round(d.mstl_nt)), 0)::bigint AS amt
       FROM ao_stl_close c JOIN ao_stl_close_dtl d ON d.iclose = c.iclose AND d.iclose_type = c.iclose_type AND d.fstl = c.fstl
      WHERE c.fstl = '1' AND d.mstl_nt > 0 AND c.dclose BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1`, [p.from, p.to]);
  const claimLines = cl.map((r) => ({ kind: r.kind, cases: r.n, amount: Number(r.amt), deduct: r.kind !== CC_CLAIM_CODE }));
  const grossClaims = claimLines.filter((x) => x.deduct).reduce((t, x) => t + x.amount, 0);
  const reinsIn = 0;        // 再保費收入（分進業務，稅率 1%）：尚無
  const ri = await riAmounts(client, p.from, p.to);
  const commissionIn = ri.commission;   // 各項佣金及手續費收入：再保佣金收入
  const ceded = ri.ceded;   // 分出保費
  const recovery = ri.recovery;
  const claims = grossClaims - recovery;   // 自留賠款＝賠款 − 攤回再保賠款
  const raw = premium + reinsIn + commissionIn - ceded - claims;
  const sales = Math.max(0, raw);
  const tax = Math.round(sales * VAT_RATE);
  // 本期已計提：營業稅科目在期間內的淨借方（不含營業稅傳票本身；沖正傳票算在原傳票的日期與類別）
  const gl = await loadGl(client);
  const taxExp = gl.map.TAX_EXP || '5191';
  const { rows: [b] } = await client.query(
    `SELECT COALESCE(SUM(l.dr - l.cr), 0)::bigint AS amt
       FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
       LEFT JOIN gl_voucher o ON o.voucher_no = v.reversal_of
      WHERE l.account_code = $3 AND v.status <> '已作廢'
        AND COALESCE(o.vtype, v.vtype) <> 'VAT' AND COALESCE(o.vdate, v.vdate) BETWEEN $1 AND $2`, [p.from, p.to, taxExp]);
  const booked = Number(b.amt);
  return { ...p, rate: VAT_RATE, lines, premium, exempt, reins_in: reinsIn, commission_in: commissionIn, ceded, claims, gross_claims: grossClaims, recovery, claim_lines: claimLines,
    raw_sales: raw, sales, tax, booked, adjust: tax - booked, tax_code: taxExp, tax_ap: gl.map.TAX || '2131' };
}

async function vatRunOf(client, period) {
  const { rows: [r] } = await client.query(`SELECT * FROM vat_run WHERE period = $1 AND status = '有效'`, [period]);
  if (!r) return null;
  const n = (k) => Number(r[k]);
  return { ...trimRow(r), id: Number(r.id), premium: n('premium'), exempt: n('exempt'), claims: n('claims'), sales: n('sales'), tax: n('tax'),
    booked: n('booked'), adjust: n('adjust'), bank_txn_id: r.bank_txn_id == null ? null : Number(r.bank_txn_id) };
}

const vatSame = (run, c) => !!run && run.tax === c.tax && run.booked === c.booked && run.sales === c.sales;   // 銷售額含分出保費、攤回賠款

async function vatPreview(period) {
  const client = await getPool().connect();
  try {
    const c = await vatCompute(client, period);
    const run = await vatRunOf(client, period);
    const closed = await closedSet(client);
    return { ...c, run, changed: run ? !vatSame(run, c) : false, closed: closed.has(c.end) };
  } finally {
    client.release();
  }
}

async function listVatRuns() {
  const client = await getPool().connect();
  try {
    if (!(await vatReady(client))) return [];
    const { rows } = await client.query(`SELECT period FROM vat_run WHERE status = '有效' ORDER BY period DESC LIMIT 60`);
    const out = [];
    for (const r of rows) out.push(await vatRunOf(client, r.period.trim()));
    return out;
  } finally {
    client.release();
  }
}

async function insertVoucher(client, { vdate, vtype, vkind, summary, lines, user, docs = 1 }) {
  lines.forEach((l, i) => { l.line_no = i + 1; });
  const total = lines.reduce((t, l) => t + l.dr, 0);
  const no = await nextVoucherNo(client, vdate);
  await client.query(
    `INSERT INTO gl_voucher (voucher_no, vdate, vtype, vkind, summary, total_dr, total_cr, doc_count, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8)`, [no, vdate, vtype, vkind, summary.slice(0, 100), total, docs, user || '']);
  for (const l of lines) {
    await client.query(`INSERT INTO gl_voucher_line (voucher_no, line_no, account_code, dr, cr, ipolicy1, memo) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [no, l.line_no, l.account_code, l.dr, l.cr, l.ipolicy1 || '', String(l.memo || '').slice(0, 100)]);
  }
  return no;
}

/** 開立營業稅傳票（期末日）：借 營業稅／貸 應付營業稅＝本期稅額 − 已計提（負數借貸相反）；稅額為 0 也留紀錄 */
async function vatCreate(period, user) {
  return tx(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('vat_run'))");
    const c = await vatCompute(client, period);
    if ((await closedSet(client)).has(c.end)) throw new DbError(409, `${c.end} 已結帳，不能再開立 ${period} 期營業稅傳票`);
    const old = await vatRunOf(client, period);
    if (old && (old.voucher_no || old.pay_voucher_no)) throw new DbError(409, `${period} 期已開立營業稅傳票；要重算請先作廢（未過帳）或沖正（已過帳）該傳票`);
    if (old) await client.query(`UPDATE vat_run SET status = '作廢' WHERE id = $1`, [old.id]);   // 不需傳票的紀錄（調整 0）直接重算
    const { rows: [later] } = await client.query(`SELECT period FROM vat_run WHERE status = '有效' AND period > $1 LIMIT 1`, [period]);
    if (later) throw new DbError(409, `已開立 ${later.period} 期營業稅，不能再開之前的期別`);
    const { rows: [run] } = await client.query(
      `INSERT INTO vat_run (period, pfrom, pto, lines, premium, exempt, reins_in, commission_in, ceded, claims, sales, tax, booked, adjust, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
      [period, c.from, c.to, JSON.stringify({ premium: c.lines, claims: c.claim_lines }), c.premium, c.exempt, c.reins_in, c.commission_in, c.ceded,
        c.claims, c.sales, c.tax, c.booked, c.adjust, user || '']);
    let no = null;
    if (c.adjust) {
      const a = Math.abs(c.adjust);
      const label = `${roc(c.from).slice(0, 5)}～${roc(c.to).slice(0, 5)} 營業稅`;
      const lines = c.adjust > 0
        ? [{ account_code: c.tax_code, dr: a, cr: 0, memo: `${label}（銷售額 ${c.sales} × 5%${c.booked ? ` − 已計提 ${c.booked}` : ''}）` },
          { account_code: c.tax_ap, dr: 0, cr: a, memo: `應付${label}` }]
        : [{ account_code: c.tax_ap, dr: a, cr: 0, memo: `${label} 已計提超過應納稅額，沖回` },
          { account_code: c.tax_code, dr: 0, cr: a, memo: `沖回${label}` }];
      no = await insertVoucher(client, { vdate: c.to, vtype: 'VAT', vkind: '轉帳傳票', summary: `${label}（${roc(c.from)}～${roc(c.to)}）`, lines, user });
      await client.query(`INSERT INTO gl_voucher_src (ledger_id, vtype, voucher_no) VALUES ($1, 'VAT', $2)`, [run.id, no]);
      await client.query('UPDATE vat_run SET voucher_no = $2 WHERE id = $1', [run.id, no]);
    }
    return { id: Number(run.id), period, voucher_no: no, sales: c.sales, tax: c.tax, booked: c.booked, adjust: c.adjust };
  });
}

/** 繳納營業稅：立銀存支出＋支出傳票（借 應付營業稅／貸 銀行存款），金額＝本期稅額 */
async function vatPay(period, payDate, user) {
  const day = payDate || taipeiToday();
  if (day > taipeiToday()) throw new DbError(400, '繳款日不可晚於今天');
  return tx(async (client) => {
    await assertOpen(client, day, '繳納營業稅');
    const run = await vatRunOf(client, period);
    if (!run) throw new DbError(409, `${period} 期尚未開立營業稅傳票`);
    if (run.pay_voucher_no) throw new DbError(409, `${period} 期已繳納（傳票 ${run.pay_voucher_no}）`);
    if (!run.tax) throw new DbError(409, '本期應納稅額為 0，不需繳納');
    if (day <= String(run.pto).slice(0, 10)) throw new DbError(400, '繳款日要在申報期結束之後');
    const gl = await loadGl(client);
    const { rows: [bk] } = await client.query('SELECT bank_code, account_code FROM ao_bank_accounts WHERE is_default AND active LIMIT 1');
    const bankCode = bk ? bk.bank_code : 'B001';
    const label = `${roc(run.pfrom).slice(0, 5)}～${roc(run.pto).slice(0, 5)} 營業稅`;
    const no = await insertVoucher(client, { vdate: day, vtype: 'VATPAY', vkind: '支出傳票', summary: `繳納 ${label}`, user,
      lines: [{ account_code: gl.map.TAX || '2131', dr: run.tax, cr: 0, memo: `繳納 ${label}` },
        { account_code: (bk && bk.account_code) || gl.map.BANK || '1113', dr: 0, cr: run.tax, memo: `繳納 ${label}` }] });
    const { rows: [t] } = await client.query(
      `INSERT INTO ao_bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond, voucher_no) VALUES ($1, $2, 'C', $3, $4, $5, '3', $6) RETURNING id`,
      [day, bankCode, run.tax, `繳納 ${label}`, `VAT${run.period.replace('-', '')}`, no]);
    await client.query(`INSERT INTO gl_voucher_src (ledger_id, vtype, voucher_no) VALUES ($1, 'VATPAY', $2)`, [run.id, no]);
    await client.query('UPDATE vat_run SET pay_date = $2, pay_voucher_no = $3, bank_txn_id = $4 WHERE id = $1', [run.id, day, no, t.id]);
    return { period, voucher_no: no, amount: run.tax, pay_date: day };
  });
}

// ═════════ 再保（比例性再保分出）═════════
const r4 = (n) => Math.round(Number(n) * 10000) / 10000;

async function riReady(client) {
  const { rows: [r] } = await client.query("SELECT to_regclass('public.ri_cession') IS NOT NULL AS ok");
  return r.ok;
}
async function riNeed(client) {
  if (!(await riReady(client))) throw new DbError(409, '再保資料表尚未建立，請先執行財會 /api/init');
}

/** 合約（含成分），依險種、生效日排序 */
async function riTreaties(client) {
  const { rows } = await client.query(
    `SELECT t.id, rtrim(t.prefix) AS prefix, t.eff_from, t.comm_rate, t.note,
            (SELECT count(*)::int FROM ri_cession c WHERE c.treaty_id = t.id) AS used,
            COALESCE(json_agg(json_build_object('reinsurer', s.reinsurer, 'share', s.share, 'name', r.name) ORDER BY s.reinsurer)
              FILTER (WHERE s.reinsurer IS NOT NULL), '[]') AS shares
       FROM ri_treaty t LEFT JOIN ri_treaty_share s ON s.treaty_id = t.id LEFT JOIN ri_reinsurer r ON r.code = s.reinsurer
      GROUP BY t.id ORDER BY t.prefix, t.eff_from`);
  return rows.map((t) => {
    const shares = (typeof t.shares === 'string' ? JSON.parse(t.shares) : t.shares).map((x) => ({ reinsurer: x.reinsurer.trim(), name: (x.name || '').trim(), share: r4(x.share) }));
    return { id: Number(t.id), prefix: t.prefix, eff_from: String(t.eff_from).slice(0, 10), comm_rate: r4(t.comm_rate), note: t.note.trim(), used: t.used,
      shares, ceded: r4(shares.reduce((a, x) => a + x.share, 0)) };
  });
}
const treatyFor = (treaties, prefix, day) => {
  let hit = null;
  for (const t of treaties) if (t.prefix === prefix && t.eff_from <= day) hit = t;   // 已依生效日排序：取最後一版
  return hit;
};

/**
 * 待分保的來源（尚未產生分保明細），到 upTo 日為止：
 *   保費：帳款檔 ftype P／E／1／5（出單、批單），適用合約依「保單出單日」（批單看原保單）
 *   賠款：理賠結案明細（強制險 CC 不分出），適用合約依保單出單日
 */
async function riPending(client, upTo, from = '1900-01-01') {
  const treaties = await riTreaties(client);
  if (!treaties.length) return { treaties, items: [] };
  const { rows: maps } = await client.query('SELECT rtrim(prefix) AS prefix, rtrim(claim_code) AS claim_code FROM gl_premium_map');
  const prefixOfClaim = Object.fromEntries(maps.filter((m) => m.claim_code).map((m) => [m.claim_code, m.prefix]));
  const minEff = treaties.reduce((m, t) => (t.eff_from < m ? t.eff_from : m), '9999-12-31');
  const { rows: prem } = await client.query(
    `SELECT a.id, a.dplyend AS adate, rtrim(a.ipolicy1) AS ipolicy1, rtrim(a.iendorse) AS ref, a.ftype, a.mprem_nt AS base,
            substring(rtrim(a.ipolicy1) from '^[A-Z]+') AS prefix,
            COALESCE((SELECT min(p.dplyend) FROM ao_plyedr_prem p WHERE p.ipolicy1 = a.ipolicy1 AND p.ftype = 'P'), a.dplyend) AS issued
       FROM ao_plyedr_prem a
      WHERE a.ftype IN ('P', 'E', '1', '5') AND a.mprem_nt <> 0 AND a.dplyend BETWEEN $1 AND $2 AND a.dplyend >= $3
        AND NOT EXISTS (SELECT 1 FROM ri_cession c WHERE c.src_type = 'P' AND c.src_id = a.id)
      ORDER BY a.dplyend, a.id`, [from, upTo, minEff]);
  const { rows: cl } = await client.query(
    `SELECT d.id, c.dclose AS adate, rtrim(c.ipolicy1) AS ipolicy1, rtrim(c.iclaim) AS ref, rtrim(d.insure_kind) AS kind, round(d.mstl_nt) AS base,
            (SELECT min(p.dplyend) FROM ao_plyedr_prem p WHERE p.ipolicy1 = rtrim(c.ipolicy1) AND p.ftype = 'P') AS issued
       FROM ao_stl_close c JOIN ao_stl_close_dtl d ON d.iclose = c.iclose AND d.iclose_type = c.iclose_type AND d.fstl = c.fstl
      WHERE c.fstl = '1' AND d.mstl_nt > 0 AND c.dclose BETWEEN $1 AND $2 AND c.dclose >= $3
        AND NOT EXISTS (SELECT 1 FROM ri_cession x WHERE x.src_type = 'C' AND x.src_id = d.id)
      ORDER BY c.dclose, d.id`, [from, upTo, minEff]);
  const items = [];
  const push = (type, r, prefix) => {
    const day = String(r.issued || r.adate).slice(0, 10);
    const t = treatyFor(treaties, prefix, day);
    if (!t || !t.shares.length) return;
    const base = Number(r.base);
    for (const sh of t.shares) {
      const premium = type === 'P' ? Math.round(base * sh.share) : 0;
      items.push({ src_type: type, src_id: Number(r.id), adate: String(r.adate).slice(0, 10), ipolicy1: r.ipolicy1, ref: r.ref || '', prefix,
        treaty_id: t.id, reinsurer: sh.reinsurer, share: sh.share, base, premium,
        commission: type === 'P' ? Math.round(premium * t.comm_rate) : 0, recovery: type === 'C' ? Math.round(base * sh.share) : 0 });
    }
  };
  for (const r of prem) push('P', r, r.prefix);
  for (const r of cl) { const px = prefixOfClaim[r.kind]; if (px && px !== 'CC') push('C', r, px); }
  return { treaties, items };
}

const riSum = (items) => {
  const g = {};
  for (const x of items) {
    const k = `${x.prefix}|${x.reinsurer}`;
    const o = g[k] || (g[k] = { prefix: x.prefix, reinsurer: x.reinsurer, premium: 0, commission: 0, recovery: 0, policies: 0, claims: 0 });
    o.premium += x.premium; o.commission += x.commission; o.recovery += x.recovery;
    if (x.src_type === 'P') o.policies += 1; else o.claims += 1;
  }
  return Object.values(g).sort((a, b) => (a.prefix + a.reinsurer).localeCompare(b.prefix + b.reinsurer));
};

/** 期間內分出保費、攤回賠款（已分保＋待分保；給營業稅用） */
async function riAmounts(client, from, to) {
  if (!(await riReady(client))) return { ceded: 0, recovery: 0, commission: 0 };
  const { rows: [a] } = await client.query(
    `SELECT COALESCE(SUM(premium), 0)::bigint AS p, COALESCE(SUM(recovery), 0)::bigint AS r, COALESCE(SUM(commission), 0)::bigint AS c
       FROM ri_cession WHERE adate BETWEEN $1 AND $2 AND prefix <> 'CC'`, [from, to]);
  const { items } = await riPending(client, to, from);
  const add = (k) => items.reduce((t, x) => t + x[k], 0);
  return { ceded: Number(a.p) + add('premium'), recovery: Number(a.r) + add('recovery'), commission: Number(a.c) + add('commission') };
}

async function riPreview(period) {
  const client = await getPool().connect();
  try {
    await riNeed(client);
    const end = U.monthEnd(period);
    const { treaties, items } = await riPending(client, end);
    const { rows: names } = await client.query('SELECT code, name FROM ri_reinsurer');
    const nm = Object.fromEntries(names.map((r) => [r.code.trim(), r.name.trim()]));
    const months = [...new Set(items.map((x) => x.adate.slice(0, 7)))].sort();
    const closed = await closedSet(client);
    return { period, vdate: end, closed: closed.has(period), months, treaties: treaties.length,
      groups: riSum(items).map((g) => ({ ...g, name: nm[g.reinsurer] || '' })), count: new Set(items.map((x) => `${x.src_type}${x.src_id}`)).size,
      totals: { premium: items.reduce((t, x) => t + x.premium, 0), commission: items.reduce((t, x) => t + x.commission, 0), recovery: items.reduce((t, x) => t + x.recovery, 0) } };
  } finally {
    client.release();
  }
}

/** 開立再保傳票（該月月底）：到月底為止所有待分保的來源（含之前月份補提） */
async function riCreate(period, user) {
  return tx(async (client) => {
    await riNeed(client);
    await client.query("SELECT pg_advisory_xact_lock(hashtext('ri_cession'))");
    const end = U.monthEnd(period);
    await assertOpen(client, end, '開立再保傳票');
    const { items } = await riPending(client, end);
    if (!items.length) throw new DbError(409, `到 ${roc(end)} 為止沒有待分保的保費或賠款`);
    const gl = await loadGl(client);
    const { rows: maps } = await client.query('SELECT rtrim(prefix) AS prefix, label, ri_exp_code, ri_rec_code FROM gl_premium_map');
    const mp = Object.fromEntries(maps.map((m) => [m.prefix, m]));
    const { rows: names } = await client.query('SELECT code, name FROM ri_reinsurer');
    const nm = Object.fromEntries(names.map((r) => [r.code.trim(), r.name.trim()]));
    const AR = gl.map.RI_AR || '1161', AP = gl.map.RI_AP || '2161', COMM = gl.map.RI_COMM || '4301';
    const lines = [];
    // 正數：借方科目 debit、貸方科目 credit；負數（批減、退保）借貸對調
    const pair = (drCode, crCode, amt, drRef, crRef, memo) => {
      if (!amt) return;
      const a = Math.abs(amt);
      const [d, c, dRef, cRef] = amt > 0 ? [drCode, crCode, drRef, crRef] : [crCode, drCode, crRef, drRef];
      lines.push({ account_code: d, dr: a, cr: 0, ipolicy1: dRef, memo }, { account_code: c, dr: 0, cr: a, ipolicy1: cRef, memo });
    };
    const groups = riSum(items);
    for (const g of groups) {
      const m = mp[g.prefix];
      if (!m || !m.ri_exp_code || !m.ri_rec_code) throw new DbError(500, `險種 ${g.prefix} 未設定再保科目（gl_premium_map.ri_exp_code／ri_rec_code）`);
      const who = `${g.reinsurer} ${nm[g.reinsurer] || ''}`.trim();
      pair(m.ri_exp_code.trim(), AP, g.premium, '', g.reinsurer, `${m.label.trim()} 分出保費－${who}`);
      pair(AR, COMM, g.commission, g.reinsurer, '', `${m.label.trim()} 再保佣金－${who}`);
      pair(AR, m.ri_rec_code.trim(), g.recovery, g.reinsurer, '', `${m.label.trim()} 攤回賠款－${who}`);
    }
    // 合併同科目同子帳的分錄
    const merged = [];
    for (const l of lines) {
      const hit = merged.find((x) => x.account_code === l.account_code && x.ipolicy1 === l.ipolicy1 && x.memo === l.memo);
      if (hit) { hit.dr += l.dr; hit.cr += l.cr; } else merged.push({ ...l });
    }
    const months = [...new Set(items.map((x) => x.adate.slice(0, 7)))].sort();
    const span = months.length > 1 ? `（含 ${rocP(months[0])}～${rocP(months[months.length - 2])} 補提）` : '';
    if (!merged.length) throw new DbError(409, '分保金額為 0');
    const no = await insertVoucher(client, { vdate: end, vtype: 'RI', vkind: '轉帳傳票', user,
      summary: `${rocP(period)} 再保分出${span}`, lines: merged, docs: new Set(items.map((x) => `${x.src_type}${x.src_id}`)).size });
    for (const x of items) {
      await client.query(
        `INSERT INTO ri_cession (src_type, src_id, adate, ipolicy1, ref, prefix, treaty_id, reinsurer, share, base, premium, commission, recovery, voucher_no)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [x.src_type, x.src_id, x.adate, x.ipolicy1, x.ref.slice(0, 20), x.prefix, x.treaty_id, x.reinsurer, x.share, x.base, x.premium, x.commission, x.recovery, no]);
    }
    return { voucher_no: no, vdate: end, sources: new Set(items.map((x) => `${x.src_type}${x.src_id}`)).size,
      premium: items.reduce((t, x) => t + x.premium, 0), commission: items.reduce((t, x) => t + x.commission, 0), recovery: items.reduce((t, x) => t + x.recovery, 0) };
  });
}

// ── 再保人、合約維護 ──
async function listReinsurers() {
  const client = await getPool().connect();
  try {
    await riNeed(client);
    const { rows } = await client.query('SELECT * FROM ri_reinsurer ORDER BY code');
    return rows.map((r) => { const x = trimRow(r); delete x.updated_at; return x; });
  } finally {
    client.release();
  }
}
async function saveReinsurer(r) {
  return tx(async (client) => {
    await riNeed(client);
    let code = String(r.code || '').trim().toUpperCase();
    if (!code) {
      const { rows: [m] } = await client.query(`SELECT COALESCE(max(substring(code from 2)::int), 0) + 1 AS n FROM ri_reinsurer WHERE code ~ '^R[0-9]{3}$'`);
      code = `R${String(m.n).padStart(3, '0')}`;
    }
    if (!/^R\d{3}$/.test(code)) throw new DbError(400, '再保人代號格式為 R＋3 碼數字');
    const name = String(r.name || '').trim();
    if (!name) throw new DbError(400, '請輸入再保人名稱');
    if (r.tax_id && !/^\d{8}$/.test(String(r.tax_id).trim())) throw new DbError(400, '統一編號為 8 碼數字（國外再保人可空白）');
    await client.query(
      `INSERT INTO ri_reinsurer (code, name, tax_id, contact, phone, bank_account, active) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (code) DO UPDATE SET name = $2, tax_id = $3, contact = $4, phone = $5, bank_account = $6, active = $7, updated_at = now()`,
      [code, name.slice(0, 60), String(r.tax_id || '').trim(), String(r.contact || '').trim().slice(0, 30), String(r.phone || '').trim().slice(0, 20),
        String(r.bank_account || '').trim().slice(0, 40), r.active !== false]);
    return { code };
  });
}
async function listTreaties() {
  const client = await getPool().connect();
  try { await riNeed(client); return await riTreaties(client); } finally { client.release(); }
}
/** 新增／修改合約；已有分保明細的合約不能改（請新增一版，生效日之後的保單套新版） */
async function saveTreaty(t, user) {
  return tx(async (client) => {
    await riNeed(client);
    const prefix = String(t.prefix || '').trim().toUpperCase();
    const { rows: [m] } = await client.query('SELECT prefix FROM gl_premium_map WHERE prefix = $1', [prefix]);
    if (!m) throw new DbError(400, '險種字軌不存在');
    if (prefix === 'CC') throw new DbError(400, '強制汽車責任保險不分出');
    const eff = String(t.eff_from || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(eff)) throw new DbError(400, '請輸入生效日');
    const rate = Number(t.comm_rate);
    if (!(rate >= 0 && rate < 1)) throw new DbError(400, '再保佣金率要在 0～100% 之間');
    const shares = (t.shares || []).map((x) => ({ reinsurer: String(x.reinsurer || '').trim(), share: r4(x.share) })).filter((x) => x.reinsurer && x.share);
    if (!shares.length) throw new DbError(400, '請輸入至少一家再保人的成分');
    if (new Set(shares.map((x) => x.reinsurer)).size !== shares.length) throw new DbError(400, '再保人重複');
    if (shares.some((x) => !(x.share > 0))) throw new DbError(400, '成分要大於 0');
    if (shares.reduce((a, x) => a + x.share, 0) > 1) throw new DbError(400, '分出成分合計不可超過 100%');
    let id = t.id ? Number(t.id) : null;
    if (id) {
      const { rows: [u] } = await client.query('SELECT count(*)::int AS n FROM ri_cession WHERE treaty_id = $1', [id]);
      if (u.n) throw new DbError(409, `這一版合約已有 ${u.n} 筆分保明細，不能修改；請新增一版（設定新的生效日）`);
      const { rows } = await client.query('UPDATE ri_treaty SET prefix = $2, eff_from = $3, comm_rate = $4, note = $5, created_by = $6, updated_at = now() WHERE id = $1 RETURNING id',
        [id, prefix, eff, rate, String(t.note || '').slice(0, 100), user || '']);
      if (!rows.length) throw new DbError(404, '找不到合約');
      await client.query('DELETE FROM ri_treaty_share WHERE treaty_id = $1', [id]);
    } else {
      const { rows: [x] } = await client.query('SELECT id FROM ri_treaty WHERE prefix = $1 AND eff_from = $2', [prefix, eff]);
      if (x) throw new DbError(409, '同險種同生效日已有合約');
      const { rows: [n] } = await client.query('INSERT INTO ri_treaty (prefix, eff_from, comm_rate, note, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id',
        [prefix, eff, rate, String(t.note || '').slice(0, 100), user || '']);
      id = Number(n.id);
    }
    for (const x of shares) {
      const { rows: [r] } = await client.query('SELECT active FROM ri_reinsurer WHERE code = $1', [x.reinsurer]);
      if (!r) throw new DbError(400, `再保人 ${x.reinsurer} 不存在`);
      await client.query('INSERT INTO ri_treaty_share (treaty_id, reinsurer, share) VALUES ($1, $2, $3)', [id, x.reinsurer, x.share]);
    }
    return { id };
  });
}
async function deleteTreaty(id) {
  return tx(async (client) => {
    await riNeed(client);
    const { rows: [u] } = await client.query('SELECT count(*)::int AS n FROM ri_cession WHERE treaty_id = $1', [id]);
    if (u.n) throw new DbError(409, '這一版合約已有分保明細，不能刪除');
    await client.query('DELETE FROM ri_treaty WHERE id = $1', [id]);
    return { id };
  });
}

// ── 再保帳單（季帳）──
function quarterRange(q) {
  if (!/^\d{4}Q[1-4]$/.test(q)) throw new DbError(400, '季別格式為 YYYYQn，例 2026Q1');
  const y = q.slice(0, 4), n = Number(q[5]);
  const m1 = String(n * 3 - 2).padStart(2, '0'), m3 = String(n * 3).padStart(2, '0');
  return { from: `${y}-${m1}-01`, to: U.monthEnd(`${y}-${m3}`) };
}
async function riStmtPreview(quarter) {
  const client = await getPool().connect();
  try {
    await riNeed(client);
    const r = quarterRange(quarter);
    const { rows } = await client.query(
      `SELECT c.reinsurer, max(i.name) AS name, SUM(c.premium)::bigint AS premium, SUM(c.commission)::bigint AS commission, SUM(c.recovery)::bigint AS recovery, count(*)::int AS n
         FROM ri_cession c JOIN ri_reinsurer i ON i.code = c.reinsurer
        WHERE c.stmt_id IS NULL AND c.adate BETWEEN $1 AND $2 GROUP BY c.reinsurer ORDER BY c.reinsurer`, [r.from, r.to]);
    const { items } = await riPending(client, r.to, r.from);
    return { quarter, ...r, ended: r.to < taipeiToday(), pending: items.length,
      rows: rows.map((x) => { const o = { reinsurer: x.reinsurer.trim(), name: x.name.trim(), n: x.n, premium: Number(x.premium), commission: Number(x.commission), recovery: Number(x.recovery) };
        return { ...o, balance: o.premium - o.commission - o.recovery }; }) };
  } finally {
    client.release();
  }
}
async function riStmtCreate(quarter, user) {
  return tx(async (client) => {
    await riNeed(client);
    await client.query("SELECT pg_advisory_xact_lock(hashtext('ri_cession'))");
    const r = quarterRange(quarter);
    if (r.to >= taipeiToday()) throw new DbError(409, `${quarter} 還沒結束，季末後才能產生再保帳單`);
    const { items } = await riPending(client, r.to, r.from);
    if (items.length) throw new DbError(409, `${quarter} 還有 ${items.length} 筆待分保，請先開立再保傳票`);
    const { rows: grp } = await client.query(
      `SELECT reinsurer, SUM(premium)::bigint AS p, SUM(commission)::bigint AS c, SUM(recovery)::bigint AS r
         FROM ri_cession WHERE stmt_id IS NULL AND adate BETWEEN $1 AND $2 GROUP BY reinsurer ORDER BY reinsurer`, [r.from, r.to]);
    if (!grp.length) throw new DbError(409, `${quarter} 沒有未出帳單的分保明細`);
    const out = [];
    for (const g of grp) {
      const code = g.reinsurer.trim();
      const base = `RS${quarter}${code}`;
      const { rows: [k] } = await client.query('SELECT count(*)::int AS n FROM ri_stmt WHERE stmt_no LIKE $1', [`${base}%`]);
      const no = k.n ? `${base}-${k.n + 1}` : base;
      const p = Number(g.p), c = Number(g.c), rc = Number(g.r);
      const { rows: [s] } = await client.query(
        `INSERT INTO ri_stmt (stmt_no, reinsurer, quarter, premium, commission, recovery, balance, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [no, code, quarter, p, c, rc, p - c - rc, user || '']);
      await client.query('UPDATE ri_cession SET stmt_id = $1 WHERE stmt_id IS NULL AND reinsurer = $2 AND adate BETWEEN $3 AND $4', [s.id, code, r.from, r.to]);
      out.push({ id: Number(s.id), stmt_no: no, reinsurer: code, balance: p - c - rc });
    }
    return { quarter, stmts: out };
  });
}
const riStmtRow = (r) => ({ ...trimRow(r), id: Number(r.id), premium: Number(r.premium), commission: Number(r.commission), recovery: Number(r.recovery),
  balance: Number(r.balance), bank_txn_id: r.bank_txn_id == null ? null : Number(r.bank_txn_id) });
async function listRiStmts() {
  const client = await getPool().connect();
  try {
    if (!(await riReady(client))) return [];
    const { rows } = await client.query(`SELECT s.*, i.name FROM ri_stmt s JOIN ri_reinsurer i ON i.code = s.reinsurer ORDER BY s.quarter DESC, s.stmt_no LIMIT 200`);
    return rows.map(riStmtRow);
  } finally {
    client.release();
  }
}
async function getRiStmt(id) {
  const client = await getPool().connect();
  try {
    await riNeed(client);
    const { rows: [s] } = await client.query('SELECT s.*, i.name, i.tax_id, i.bank_account FROM ri_stmt s JOIN ri_reinsurer i ON i.code = s.reinsurer WHERE s.id = $1', [id]);
    if (!s) throw new DbError(404, '找不到再保帳單');
    const { rows } = await client.query(
      `SELECT c.src_type, c.adate, c.ipolicy1, c.ref, c.prefix, c.share, c.base, c.premium, c.commission, c.recovery, c.voucher_no
         FROM ri_cession c WHERE c.stmt_id = $1 ORDER BY c.prefix, c.src_type DESC, c.adate, c.id`, [id]);
    const st = riStmtRow(s);
    st.bank_account = st.bank_account ? `****${st.bank_account.slice(-4)}` : '';
    return { ...st, lines: rows.map((r) => ({ ...trimRow(r), share: r4(r.share), base: Number(r.base), premium: Number(r.premium), commission: Number(r.commission), recovery: Number(r.recovery) })) };
  } finally {
    client.release();
  }
}
async function riStmtVoid(id) {
  return tx(async (client) => {
    const { rows: [s] } = await client.query('SELECT * FROM ri_stmt WHERE id = $1 FOR UPDATE', [id]);
    if (!s) throw new DbError(404, '找不到再保帳單');
    if (s.status.trim() !== '未結') throw new DbError(409, s.status.trim() === '已結清' ? '已結清的帳單請先作廢或沖正結算傳票' : '帳單已作廢');
    await client.query('UPDATE ri_cession SET stmt_id = NULL WHERE stmt_id = $1', [id]);
    await client.query(`UPDATE ri_stmt SET status = '作廢' WHERE id = $1`, [id]);
    return { id };
  });
}
/** 結算：淨額正 → 付給再保人（支出傳票）；負 → 向再保人收款（收入傳票）；0 → 互抵（轉帳傳票） */
async function riStmtSettle(id, date, user) {
  const day = date || taipeiToday();
  if (day > taipeiToday()) throw new DbError(400, '結算日不可晚於今天');
  return tx(async (client) => {
    await assertOpen(client, day, '再保帳單結算');
    const { rows: [s0] } = await client.query('SELECT s.*, i.name FROM ri_stmt s JOIN ri_reinsurer i ON i.code = s.reinsurer WHERE s.id = $1 FOR UPDATE OF s', [id]);
    if (!s0) throw new DbError(404, '找不到再保帳單');
    const s = riStmtRow(s0);
    if (s.status !== '未結') throw new DbError(409, `帳單${s.status}`);
    const { rows: unposted } = await client.query(
      `SELECT DISTINCT c.voucher_no FROM ri_cession c JOIN gl_voucher v ON v.voucher_no = c.voucher_no WHERE c.stmt_id = $1 AND v.status <> '已過帳'`, [id]);
    if (unposted.length) throw new DbError(409, `再保傳票 ${unposted.map((r) => r.voucher_no.trim()).join('、')} 尚未過帳，請先過帳再結算`);
    const gl = await loadGl(client);
    const AR = gl.map.RI_AR || '1161', AP = gl.map.RI_AP || '2161';
    const { rows: [bk] } = await client.query('SELECT bank_code, account_code FROM ao_bank_accounts WHERE is_default AND active LIMIT 1');
    const bankAcc = (bk && bk.account_code) || gl.map.BANK || '1113';
    const label = `${s.stmt_no} ${s.reinsurer} ${s.name}`;
    const lines = [];
    // 帳單科目：分出保費 → 應付；佣金＋攤回 → 應收（淨額可能為負，借貸對調）
    const side = (code, amt, debit, ref, memo) => { if (amt) lines.push({ account_code: code, dr: (amt > 0) === debit ? Math.abs(amt) : 0, cr: (amt > 0) === debit ? 0 : Math.abs(amt), ipolicy1: ref, memo }); };
    side(AP, s.premium, true, s.reinsurer, `${label} 分出保費`);
    side(AR, s.commission + s.recovery, false, s.reinsurer, `${label} 再保佣金＋攤回賠款`);
    if (s.balance) side(bankAcc, s.balance, false, '', s.balance > 0 ? `付 ${label}` : `收 ${label}`);
    if (!lines.length) throw new DbError(409, '帳單金額為 0');
    const vkind = s.balance > 0 ? '支出傳票' : s.balance < 0 ? '收入傳票' : '轉帳傳票';
    const no = await insertVoucher(client, { vdate: day, vtype: 'RISET', vkind, summary: `再保帳單結算 ${label}`, lines, user });
    let txnId = null;
    if (s.balance) {
      const { rows: [t] } = await client.query(
        `INSERT INTO ao_bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond, voucher_no) VALUES ($1, $2, $3, $4, $5, $6, '3', $7) RETURNING id`,
        [day, bk ? bk.bank_code : 'B001', s.balance > 0 ? 'C' : 'D', Math.abs(s.balance), `再保帳單 ${label}`.slice(0, 100), s.stmt_no, no]);
      txnId = t.id;
    }
    await client.query(`INSERT INTO gl_voucher_src (ledger_id, vtype, voucher_no) VALUES ($1, 'RISET', $2)`, [id, no]);
    await client.query(`UPDATE ri_stmt SET status = '已結清', settle_date = $2, settle_voucher_no = $3, bank_txn_id = $4 WHERE id = $1`, [id, day, no, txnId]);
    return { id, voucher_no: no, vkind, balance: s.balance };
  });
}

// ═════════ 會計科目、人工傳票、取消結帳、財務報表（v1.9）═════════
const CATS = ['資產', '負債', '權益', '收入', '費用'];
async function listAccounts() {
  const rows = await q(
    `SELECT a.code, a.name, a.category, a.dc, a.active, a.fs_line, a.ctrl, a.note,
            (SELECT count(*)::int FROM gl_voucher_line l WHERE l.account_code = a.code) AS used
       FROM gl_accounts a ORDER BY a.code`);
  return rows.map(trimRow);
}
async function saveAccount(a) {
  return tx(async (client) => {
    const code = String(a.code || '').trim();
    if (!/^\d{4}$/.test(code)) throw new DbError(400, '科目代號為 4 碼數字');
    const name = String(a.name || '').trim();
    if (!name) throw new DbError(400, '請輸入科目名稱');
    if (!CATS.includes(a.category)) throw new DbError(400, '類別錯誤');
    if (!['D', 'C'].includes(a.dc)) throw new DbError(400, '借貸方向錯誤');
    const { rows: [old] } = await client.query('SELECT category, dc FROM gl_accounts WHERE code = $1', [code]);
    if (old) {
      const { rows: [u] } = await client.query('SELECT count(*)::int AS n FROM gl_voucher_line WHERE account_code = $1', [code]);
      if (u.n && (old.category.trim() !== a.category || old.dc !== a.dc)) throw new DbError(409, `科目 ${code} 已有 ${u.n} 筆分錄，不能改類別或借貸方向`);
      await client.query('UPDATE gl_accounts SET name = $2, category = $3, dc = $4, fs_line = $5, active = $6, note = $7 WHERE code = $1',
        [code, name.slice(0, 60), a.category, a.dc, String(a.fs_line || '').trim().slice(0, 30), a.active !== false, String(a.note || '').slice(0, 100)]);
    } else {
      await client.query('INSERT INTO gl_accounts (code, name, category, dc, fs_line, active, note) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [code, name.slice(0, 60), a.category, a.dc, String(a.fs_line || '').trim().slice(0, 30), a.active !== false, String(a.note || '').slice(0, 100)]);
    }
    return { code, created: !old };
  });
}

/** 人工傳票（MANUAL）／開帳傳票（OPEN）：新增或修改（限已開立） */
async function saveManual(v, user) {
  const opening = !!v.opening;
  const vdate = v.vdate;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(vdate || ''))) throw new DbError(400, '請輸入傳票日期');
  const vkind = opening ? '轉帳傳票' : String(v.vkind || '轉帳傳票');
  if (!['收入傳票', '支出傳票', '轉帳傳票'].includes(vkind)) throw new DbError(400, '傳票種類錯誤');
  const summary = String(v.summary || '').trim();
  if (!summary) throw new DbError(400, '請輸入摘要');
  const lines = (v.lines || []).map((l) => ({ account_code: String(l.account_code || '').trim(), dr: Number(l.dr) || 0, cr: Number(l.cr) || 0,
    ipolicy1: String(l.ipolicy1 || '').trim().slice(0, 20), memo: String(l.memo || '').trim().slice(0, 100) })).filter((l) => l.account_code || l.dr || l.cr);
  if (lines.length < 2) throw new DbError(400, '至少要兩行分錄');
  lines.forEach((l, i) => {
    if (!l.account_code) throw new DbError(400, `第 ${i + 1} 行沒有科目`);
    if (!Number.isInteger(l.dr) || !Number.isInteger(l.cr) || l.dr < 0 || l.cr < 0) throw new DbError(400, `第 ${i + 1} 行金額要是 0 以上的整數`);
    if ((l.dr > 0) === (l.cr > 0)) throw new DbError(400, `第 ${i + 1} 行借方、貸方要填一邊`);
  });
  const dr = lines.reduce((t, l) => t + l.dr, 0), cr = lines.reduce((t, l) => t + l.cr, 0);
  if (dr !== cr) throw new DbError(400, `借貸不平衡（借 ${dr}／貸 ${cr}）`);
  return tx(async (client) => {
    await assertOpen(client, vdate, opening ? '開帳傳票' : '人工傳票');
    const codes = [...new Set(lines.map((l) => l.account_code))];
    const { rows: accs } = await client.query('SELECT code, name, active, ctrl FROM gl_accounts WHERE code = ANY($1)', [codes]);
    for (const c of codes) {
      const a = accs.find((x) => x.code.trim() === c);
      if (!a) throw new DbError(400, `科目 ${c} 不存在`);
      if (!a.active) throw new DbError(400, `科目 ${c} ${a.name.trim()} 已停用`);
      if (a.ctrl && !opening) throw new DbError(400, `科目 ${c} ${a.name.trim()} 為系統控制科目（由業務作業自動入帳），人工傳票不能使用`);
    }
    const vtype = opening ? 'OPEN' : 'MANUAL';
    let no = v.voucher_no ? String(v.voucher_no).trim() : '';
    if (no) {
      const { rows: [h] } = await client.query('SELECT vdate, vtype, status FROM gl_voucher WHERE voucher_no = $1 FOR UPDATE', [no]);
      if (!h) throw new DbError(404, '找不到傳票');
      if (!['MANUAL', 'OPEN'].includes(h.vtype.trim())) throw new DbError(409, '只能修改人工傳票');
      if (h.status.trim() !== '已開立') throw new DbError(409, `傳票${h.status.trim()}，不能修改`);
      await assertOpen(client, String(h.vdate).slice(0, 10), '修改人工傳票');
      if (String(h.vdate).slice(0, 7) !== vdate.slice(0, 7)) throw new DbError(400, '傳票號碼依日期編號，不能改到其他月份；請作廢後重開');
      await client.query('DELETE FROM gl_voucher_line WHERE voucher_no = $1', [no]);
      await client.query('UPDATE gl_voucher SET vdate = $2, vtype = $3, vkind = $4, summary = $5, total_dr = $6, total_cr = $6, doc_count = $7 WHERE voucher_no = $1',
        [no, vdate, vtype, vkind, summary.slice(0, 100), dr, Number(v.doc_count) || 0]);
      for (const [i, l] of lines.entries()) {
        await client.query('INSERT INTO gl_voucher_line (voucher_no, line_no, account_code, dr, cr, ipolicy1, memo) VALUES ($1, $2, $3, $4, $5, $6, $7)',
          [no, i + 1, l.account_code, l.dr, l.cr, l.ipolicy1, l.memo]);
      }
    } else {
      no = await insertVoucher(client, { vdate, vtype, vkind, summary, lines, user, docs: Number(v.doc_count) || 0 });
    }
    return { voucher_no: no, total: dr };
  });
}
async function listManual(from, to) {
  const rows = await q(
    `SELECT voucher_no, vdate, vtype, vkind, summary, total_dr, status, created_by FROM gl_voucher
      WHERE vtype IN ('MANUAL', 'OPEN') AND vdate BETWEEN $1 AND $2 ORDER BY voucher_no DESC LIMIT 300`, [from, to]);
  return rows.map((r) => ({ ...trimRow(r), total_dr: Number(r.total_dr) }));
}

/** 取消結帳：只能取消最後一個已結帳月份 */
async function reopenPeriod(period, reason, user) {
  if (!String(reason || '').trim()) throw new DbError(400, '請輸入取消結帳原因');
  return tx(async (client) => {
    const { rows: [last] } = await client.query('SELECT max(period) AS p FROM gl_period');
    if (!last.p) throw new DbError(409, '沒有已結帳的月份');
    if (last.p.trim() !== period) throw new DbError(409, `只能取消最後一個結帳月份（${last.p.trim()}）`);
    await client.query('DELETE FROM gl_period WHERE period = $1', [period]);
    await client.query(`INSERT INTO gl_period_log (period, action, reason, user_code) VALUES ($1, '取消結帳', $2, $3)`, [period, String(reason).slice(0, 100), user || '']);
    return { period };
  });
}
async function periodLog() {
  if (!(await q("SELECT to_regclass('public.gl_period_log') IS NOT NULL AS ok"))[0].ok) return [];
  return (await q('SELECT period, action, reason, user_code, at FROM gl_period_log ORDER BY id DESC LIMIT 50')).map(trimRow);
}

// 財報項目順序（傳統制）
const FS = {
  asset: ['現金及約當現金', '應收款項', '預付款項', '本期所得稅資產', '投資', '再保險合約資產', '不動產及設備', '使用權資產', '無形資產', '遞延所得稅資產', '其他資產'],
  liability: ['應付款項', '本期所得稅負債', '保險負債', '租賃負債', '遞延所得稅負債', '其他負債'],
  equity: ['股本', '資本公積', '保留盈餘', '其他權益'],
  revenue: ['保費收入', '再保費收入', '攤回再保賠款', '收回各項責任準備', '佣金及手續費收入', '利息收入', '金融資產評價利益', '處分投資利益', '兌換利益', '其他營業收入'],
  expense: ['再保費支出', '佣金及手續費支出', '保險賠款', '再保賠款', '提存各項責任準備', '業務、總務及管理費用', '金融資產評價損失', '處分投資損失', '兌換損失', '其他營業支出'],
};

/** 資產負債表（月底）、綜合損益表（當月、本年累計）；只含已過帳 */
async function financialStatements(period) {
  if (!/^\d{4}-\d{2}$/.test(period)) throw new DbError(400, '月份格式為 YYYY-MM');
  const asof = U.monthEnd(period);
  const ys = `${period.slice(0, 4)}-01-01`;
  const ms = `${period}-01`;
  const rows = await q(
    `SELECT a.code, a.name, a.category, a.fs_line,
            COALESCE(SUM(l.dr - l.cr) FILTER (WHERE v.vdate <= $1), 0)::bigint AS bal,
            COALESCE(SUM(l.dr - l.cr) FILTER (WHERE v.vdate < $2), 0)::bigint AS prior,
            COALESCE(SUM(l.dr - l.cr) FILTER (WHERE v.vdate BETWEEN $2 AND $1), 0)::bigint AS ytd,
            COALESCE(SUM(l.dr - l.cr) FILTER (WHERE v.vdate BETWEEN $3 AND $1), 0)::bigint AS mon
       FROM gl_accounts a
       LEFT JOIN gl_voucher_line l ON l.account_code = a.code
       LEFT JOIN gl_voucher v ON v.voucher_no = l.voucher_no AND v.status = ANY($4)
      GROUP BY a.code, a.name, a.category, a.fs_line ORDER BY a.code`, [asof, ys, ms, POSTED]);
  const acc = rows.map((r) => ({ code: r.code.trim(), name: r.name.trim(), category: r.category.trim(), fs_line: (r.fs_line || '').trim(),
    bal: Number(r.bal), prior: Number(r.prior), ytd: Number(r.ytd), mon: Number(r.mon) }));
  const credit = (c) => ['負債', '權益', '收入'].includes(c);
  const group = (cat, order, key, fallback) => {
    const list = acc.filter((a) => a.category === cat);
    const lines = [];
    const names = [...order, ...new Set(list.map((a) => a.fs_line || fallback).filter((n) => !order.includes(n)))];
    for (const n of names) {
      const items = list.filter((a) => (a.fs_line || fallback) === n)
        .map((a) => ({ code: a.code, name: a.name, amount: (credit(cat) ? -1 : 1) * a[key] })).filter((x) => x.amount);
      lines.push({ line: n, amount: items.reduce((t, x) => t + x.amount, 0), accounts: items });
    }
    return lines;
  };
  const pl = (key) => {
    const rev = group('收入', [...FS.revenue, '營業外收入'], key, '其他營業收入');
    const exp = group('費用', [...FS.expense, '營業外支出', '所得稅費用'], key, '其他營業支出');
    const pick = (arr, names) => arr.filter((x) => names.includes(x.line));
    const sum = (arr) => arr.reduce((t, x) => t + x.amount, 0);
    const opRev = rev.filter((x) => x.line !== '營業外收入');
    const opExp = exp.filter((x) => !['營業外支出', '所得稅費用'].includes(x.line));
    const operating = sum(opRev) - sum(opExp);
    const nonOp = sum(pick(rev, ['營業外收入'])) - sum(pick(exp, ['營業外支出']));
    const tax = sum(pick(exp, ['所得稅費用']));
    return { revenue: opRev, expense: opExp, revenue_total: sum(opRev), expense_total: sum(opExp), operating,
      non_operating: { income: sum(pick(rev, ['營業外收入'])), expense: sum(pick(exp, ['營業外支出'])), net: nonOp },
      pretax: operating + nonOp, tax, net: operating + nonOp - tax };
  };
  const assets = group('資產', FS.asset, 'bal', '其他資產');
  const liabilities = group('負債', FS.liability, 'bal', '其他負債');
  const equity = group('權益', FS.equity, 'bal', '其他權益');
  const profitAcc = acc.filter((a) => ['收入', '費用'].includes(a.category));
  const priorPL = -profitAcc.reduce((t, a) => t + a.prior, 0);   // 以前年度損益（尚未年度結帳結轉）
  const ytdPL = -profitAcc.reduce((t, a) => t + a.ytd, 0);
  const re = equity.find((x) => x.line === '保留盈餘');
  if (priorPL) re.accounts.push({ code: '', name: '以前年度損益（尚未結轉）', amount: priorPL });
  if (ytdPL) re.accounts.push({ code: '', name: '本期損益', amount: ytdPL });
  re.amount += priorPL + ytdPL;
  const tot = (arr) => arr.reduce((t, x) => t + x.amount, 0);
  const A = tot(assets), L = tot(liabilities), E = tot(equity);
  const [{ n }] = await q(`SELECT count(*)::int AS n FROM gl_voucher WHERE status = '已開立' AND vdate <= $1`, [asof]);
  return { period, asof, ys, unposted: n, closed: (await closedSet()).has(period),
    balance_sheet: { assets, liabilities, equity, total_assets: A, total_liabilities: L, total_equity: E, balanced: A === L + E },
    income: { month: pl('mon'), ytd: pl('ytd') } };
}

module.exports = {
  DbError, getPool, taipeiToday, periodOf, glLines, susp: S, bank: B, notes: N, fa: FA, pu: PU,
  previewVouchers, createVouchers, listVouchers, getVoucher, postVouchers, voidVoucher, reverseVoucher,
  listPeriods, closePeriod, trialBalance, subledger,
  listLedger, getLedger, listSuspense, listBankTxn, listClaims,
  PAY_COND, listPayable, createPayment, confirmPayments, cancelPayment, listPayments,
  reservePreview, reserveCreate,
  vatPreview, vatCreate, vatPay, listVatRuns,
  closeCheckList,
  listAccounts, saveAccount, saveManual, listManual, reopenPeriod, periodLog, financialStatements,
  riPreview, riCreate, listReinsurers, saveReinsurer, listTreaties, saveTreaty, deleteTreaty,
  riStmtPreview, riStmtCreate, listRiStmts, getRiStmt, riStmtVoid, riStmtSettle,
  listRefundable, createRefund, cancelRefund, listRefunds,
  getCommit, listBrokers, saveBroker, saveAgent,
  previewStatements, createStatements, confirmStatement, payStatements, unpayStatement, voidStatement, listStatements, getStatement,
  COMM_STATUS, listRateVers, createRateVer, saveRateVer, activateRateVer, deactivateRateVer, deleteRateVer, listCommits,
};
