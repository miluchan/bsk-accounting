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
const roc = (iso) => { const [y, m, d] = String(iso).slice(0, 10).split('-'); return `${Number(y) - 1911}${m}${d}`; };
const nextMonth = (period) => { const [y, m] = period.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };
const trimRow = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'string' ? v.trimEnd() : v]));

/** 已過帳（含已沖正：原傳票仍在帳上，由沖正傳票抵銷） */
const POSTED = ['已過帳', '已沖正'];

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
  const cols = 'a.id, a.ipolicy1, a.nassured, a.insure_type, a.mprem, a.mprem_nt, a.dplyend, a.dpay, a.frcvpay, a.ipay, a.fpay_cond';
  const { rows: issueRows } = await client.query(
    `SELECT ${cols} FROM ao_plyedr_prem a
      WHERE a.ftype = 'P' AND a.dplyend BETWEEN $1 AND $2
        AND NOT EXISTS (SELECT 1 FROM gl_voucher_src s WHERE s.ledger_id = a.id AND s.vtype = 'ISSUE')
      ORDER BY a.dplyend, a.ipolicy1`, [from, to]);
  const { rows: receiptRows } = await client.query(
    `SELECT ${cols}, t.id AS bank_txn_id FROM ao_plyedr_prem a
       LEFT JOIN bank_txn t ON a.ipay <> '' AND t.ref_no = a.ipay AND t.dc = 'D' AND t.voucher_no IS NULL
      WHERE a.ftype = 'P' AND a.frcvpay = 'P' AND a.dpay BETWEEN $1 AND $2
        AND NOT EXISTS (SELECT 1 FROM gl_voucher_src s WHERE s.ledger_id = a.id AND s.vtype = 'RECEIPT')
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
  const { rows: paymentRows } = await client.query(
    `SELECT p.id, p.pay_no, p.iclose, p.payee_name, p.amount, p.pay_date, p.bank_txn_id FROM claim_pay p
      WHERE p.status = '已付款' AND p.pay_date BETWEEN $1 AND $2
        AND NOT EXISTS (SELECT 1 FROM gl_voucher_src s WHERE s.ledger_id = p.id AND s.vtype = 'PAYMENT')
      ORDER BY p.pay_date, p.pay_no`, [from, to]);
  return { issueRows, receiptRows, claimRows, paymentRows };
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
    const r = V.buildVouchers(p.issueRows, p.receiptRows, gl, p.claimRows, p.paymentRows);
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
    const r = V.buildVouchers(p.issueRows, p.receiptRows, gl, p.claimRows, p.paymentRows);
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
          `INSERT INTO gl_voucher_line (voucher_no, line_no, account_code, dr, cr, ipolicy1, memo)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [v.voucher_no, l.line_no, l.account_code, l.dr, l.cr, l.ipolicy1, String(l.memo).slice(0, 100)]);
      }
      await client.query(
        'INSERT INTO gl_voucher_src (ledger_id, vtype, voucher_no) SELECT unnest($1::bigint[]), $2, $3',
        [v.ledgerIds, v.vtype, v.voucher_no]);
      // 回寫：立帳 → 帳款檔 iacc／dacc；收費 → ircv_acc／drcv_acc；理賠結案 → 理賠帳款檔 iacc／dacc；理賠付款 → 付款單
      if (v.vtype === 'PAYMENT') {
        await client.query('UPDATE claim_pay SET voucher_no = $1 WHERE id = ANY($2::bigint[])', [v.voucher_no, v.ledgerIds]);
      } else {
      const [tbl, noCol, dayCol] = v.vtype === 'CLAIM' ? ['ao_stl_close', 'iacc', 'dacc']
        : v.vtype === 'ISSUE' ? ['ao_plyedr_prem', 'iacc', 'dacc'] : ['ao_plyedr_prem', 'ircv_acc', 'drcv_acc'];
      await client.query(`UPDATE ${tbl} SET ${noCol} = $1, ${dayCol} = $2 WHERE id = ANY($3::bigint[])`,
        [v.voucher_no, taipeiToday(), v.ledgerIds]);
      }
      // 銀行存款檔：沖銷時已建立 → 壓傳票號碼；舊資料（沒有銀行存款檔）→ 補建一筆
      for (const t of v.bankTxns || []) {
        if (t.bank_txn_id) {
          await client.query('UPDATE bank_txn SET voucher_no = $1 WHERE id = $2', [v.voucher_no, t.bank_txn_id]);
          continue;
        }
        if (!bankCode) {
          const { rows: [b] } = await client.query('SELECT bank_code FROM bank_accounts WHERE is_default AND active LIMIT 1');
          if (!b) throw new DbError(500, '請先在 bank_accounts 設定預設收費帳戶（is_default = true）');
          bankCode = b.bank_code;
        }
        await client.query(
          `INSERT INTO bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond, voucher_no)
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
  // 銀行存款檔：沖銷時建立的存入、付款時建立的支出 → 清除傳票號碼；開傳票時補建的存入（舊資料）→ 刪除，下次開立會再補建
  await client.query(`UPDATE bank_txn SET voucher_no = NULL WHERE voucher_no = $1 AND (suspense_id IS NOT NULL OR dc = 'C')`, [no]);
  await client.query(`DELETE FROM bank_txn WHERE voucher_no = $1 AND suspense_id IS NULL AND dc = 'D'`, [no]);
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
async function closePeriod(period, user) {
  if (!/^\d{4}-\d{2}$/.test(period)) throw new DbError(400, '月份格式為 YYYY-MM');
  return tx(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('gl_period_close'))");
    const closed = await closedSet(client);
    if (closed.has(period)) throw new DbError(409, `${period} 已結帳`);
    if (period > periodOf(taipeiToday())) throw new DbError(409, '不能結還沒到的月份');
    const start = `${period}-01`;
    const end = `${nextMonth(period)}-01`;
    const { rows: [u] } = await client.query(
      `SELECT count(*)::int AS n FROM gl_voucher WHERE status = '已開立' AND vdate >= $1 AND vdate < $2`, [start, end]);
    if (u.n) throw new DbError(409, `${period} 還有 ${u.n} 張傳票未過帳`);
    const { rows: earlier } = await client.query(
      `SELECT DISTINCT to_char(vdate, 'YYYY-MM') AS p FROM gl_voucher WHERE status <> '已作廢' AND vdate < $1 ORDER BY 1`, [start]);
    const open = earlier.map((r) => r.p).filter((p) => !closed.has(p));
    if (open.length) throw new DbError(409, `請先結帳 ${open.join('、')}`);
    const lastDay = new Date(Date.parse(end) - 86400000).toISOString().slice(0, 10);
    const p = await pendingSources(client, start, lastDay);
    const pending = p.issueRows.length + p.receiptRows.length + p.claimRows.length + p.paymentRows.length;
    if (pending) throw new DbError(409, `${period} 還有 ${pending} 筆帳款未開立傳票（出單 ${p.issueRows.length}、收費 ${p.receiptRows.length}、理賠 ${p.claimRows.length}、付款 ${p.paymentRows.length}）`);
    const { rows: [t] } = await client.query(
      `SELECT COALESCE(SUM(l.dr), 0)::bigint AS dr, COALESCE(SUM(l.cr), 0)::bigint AS cr
         FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
        WHERE v.status IN ('已過帳', '已沖正') AND v.vdate >= $1 AND v.vdate < $2`, [start, end]);
    if (Number(t.dr) !== Number(t.cr)) throw new DbError(409, `${period} 借貸不平衡（借 ${t.dr}／貸 ${t.cr}）`);
    await client.query('INSERT INTO gl_period (period, dr_total, cr_total, closed_by) VALUES ($1, $2, $3, $4)',
      [period, t.dr, t.cr, user || '']);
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
async function subledger(kind, asof) {
  const client = await getPool().connect();
  let gl;
  try { gl = await loadGl(client); } finally { client.release(); }
  const code = kind === 'AP' ? (gl.map.CLAIM_AP || '2141') : gl.map.AR;
  const sign = kind === 'AP' ? 'l.cr - l.dr' : 'l.dr - l.cr';
  const rows = await q(
    `SELECT l.ipolicy1 AS ref, SUM(${sign})::bigint AS balance, max(v.vdate) AS last_date
       FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
      WHERE l.account_code = $1 AND v.status = ANY($2) AND v.vdate <= $3
      GROUP BY l.ipolicy1 HAVING SUM(${sign}) <> 0 ORDER BY l.ipolicy1`, [code, POSTED, asof]);
  const refs = rows.map((r) => r.ref).filter(Boolean);
  let info = [];
  if (refs.length && kind === 'AP') {
    info = await q(`SELECT rtrim(iclose) AS ref, rtrim(iclaim) AS iclaim, rtrim(ipolicy1) AS ipolicy1, dclose AS base_date, rtrim(fstl_sta) AS fstl_sta
                      FROM ao_stl_close WHERE rtrim(iclose) = ANY($1)`, [refs]);
  } else if (refs.length) {
    info = await q(`SELECT rtrim(ipolicy1) AS ref, rtrim(nassured) AS nassured, rtrim(insure_type) AS insure_type, dplyend AS base_date, mprem_nt, rtrim(frcvpay) AS frcvpay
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
  const [{ gl_balance }] = await q(
    `SELECT COALESCE(SUM(${sign}), 0)::bigint AS gl_balance FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
      WHERE l.account_code = $1 AND v.status = ANY($2) AND v.vdate <= $3`, [code, POSTED, asof]);
  const total = items.reduce((t, r) => t + r.balance, 0);
  const aging = {};
  for (const r of items) aging[r.aging] = (aging[r.aging] || 0) + r.balance;
  const account = gl.accounts.find((a) => a.code === code) || { code };
  return { kind, asof, account, items, total, gl_balance: Number(gl_balance), reconciled: total === Number(gl_balance), aging };
}

// ═════════ 帳務查詢（帳款檔、暫收、銀存、理賠帳款） ═════════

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
    `SELECT s.*, t.voucher_no FROM prem_suspense s LEFT JOIN bank_txn t ON t.id = s.bank_txn_id
      WHERE s.rcv_date BETWEEN $1 AND $2 ORDER BY s.rcv_no`, [from, to])).map(trimRow);
}

async function listBankTxn(from, to) {
  const [{ opening }] = await q(
    `SELECT COALESCE(SUM(CASE dc WHEN 'D' THEN amount ELSE -amount END), 0)::bigint AS opening FROM bank_txn WHERE txn_date < $1`, [from]);
  const rows = await q(
    `SELECT t.id, t.txn_date, t.bank_code, b.bank_name, t.dc, t.amount, t.summary, t.ref_no, t.pay_cond, t.voucher_no,
            $3::bigint + SUM(CASE t.dc WHEN 'D' THEN t.amount ELSE -t.amount END) OVER (ORDER BY t.txn_date, t.id) AS balance
       FROM bank_txn t JOIN bank_accounts b ON b.bank_code = t.bank_code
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
  const { rows: [b] } = await client.query('SELECT bank_code FROM bank_accounts WHERE is_default AND active LIMIT 1');
  if (!b) throw new DbError(500, '請先在 bank_accounts 設定預設帳戶（is_default = true）');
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
      const checkNo = String((checkNos || {})[p.id] || p.check_no || '').trim();
      if (p.pay_cond === '2' && !checkNo) { skipped.push({ pay_no: no, reason: '開票請輸入支票號碼' }); continue; }
      const { rows: [t] } = await client.query(
        `INSERT INTO bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond)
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
      await client.query('UPDATE claim_pay SET bank_txn_id = NULL WHERE id = $1', [id]);
      if (p.bank_txn_id) await client.query('DELETE FROM bank_txn WHERE id = $1 AND voucher_no IS NULL', [p.bank_txn_id]);
    }
    await client.query(`UPDATE claim_pay SET status = '已作廢', voided_at = now(), void_reason = $2 WHERE id = $1`,
      [id, `${String(reason || '').slice(0, 80)}（${user || ''}）`]);
    await syncClaimStatus(client, p.iclose.trim());
    return { pay_no: p.pay_no.trim(), status: '已作廢' };
  });
}

async function listPayments(from, to, status) {
  const rows = await q(
    `SELECT p.*, b.bank_name FROM claim_pay p LEFT JOIN bank_accounts b ON b.bank_code = p.bank_code
      WHERE p.pay_date BETWEEN $1 AND $2 AND ($3 = '' OR p.status = $3) ORDER BY p.pay_date, p.pay_no`, [from, to, status || '']);
  return rows.map(trimRow);
}

// ═════════ 佣金：佣金率版本控管、佣金帳款查詢（佣金帳款檔由住火系統出單時寫入） ═════════

const COMM_STATUS = { N: '未收費', R: '已收費', S: '已彙計', P: '已支付' };

async function commReady() {
  const [r] = await q("SELECT to_regclass('public.comm_rate_ver') IS NOT NULL AND to_regclass('public.ao_commit') IS NOT NULL AS ok");
  if (!r.ok) throw new DbError(409, '佣金資料表尚未建立：請先部署住火系統新版並執行住火系統 /api/init');
}

/** 佣金率版本＋內容；險種清單；保經代號清單（帳款檔出現過的） */
async function listRateVers() {
  await commReady();
  const vers = (await q('SELECT * FROM comm_rate_ver ORDER BY eff_date DESC, ver_id DESC')).map(trimRow);
  const rates = (await q('SELECT * FROM comm_rate ORDER BY agent_type DESC, ibroker, prefix')).map(trimRow);
  for (const v of vers) v.rates = rates.filter((r) => r.ver_id === v.ver_id).map((r) => ({ ...r, rate: Number(r.rate), fixed_amt: Number(r.fixed_amt) }));
  const prefixes = (await q('SELECT prefix, label, commit_code FROM gl_premium_map ORDER BY prefix')).map(trimRow);
  const brokers = (await q(`SELECT DISTINCT rtrim(ibroker) AS code FROM ao_plyedr_prem WHERE rtrim(ibroker) <> '' ORDER BY 1 LIMIT 200`)).map((r) => r.code);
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

module.exports = {
  DbError, getPool, taipeiToday, periodOf,
  previewVouchers, createVouchers, listVouchers, getVoucher, postVouchers, voidVoucher, reverseVoucher,
  listPeriods, closePeriod, trialBalance, subledger,
  listLedger, getLedger, listSuspense, listBankTxn, listClaims,
  PAY_COND, listPayable, createPayment, confirmPayments, cancelPayment, listPayments,
  COMM_STATUS, listRateVers, createRateVer, saveRateVer, activateRateVer, deactivateRateVer, deleteRateVer, listCommits,
};
