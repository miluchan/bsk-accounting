/**
 * 銀存管理（第五階段 v1.12）
 *
 * 銀行帳戶 ao_bank_accounts（期初餘額、用途、對帳單格式）、銀存明細 ao_bank_txn
 * 其他異動：利息收入、銀行手續費、帳戶間轉帳、其他收支 → 傳票 BANKADJ
 * 對帳單 ao_bank_stmt：匯入 → 自動／人工勾稽（一列對帳單可對多筆銀存明細）→ 未入帳的可直接立暫收或登錄其他異動
 * 餘額調節表 ao_bank_recon：帳上餘額 ＋ 銀行已收公司未記 － 銀行已付公司未記 ＝ 對帳單餘額 ＋ 在途存款 － 未兌現支出
 */

const ADJ = {
  INT: { label: '利息收入', dc: 'D', contra: '4401' },
  FEE: { label: '銀行手續費', dc: 'C', contra: '6122' },
  XFER: { label: '帳戶間轉帳' },
  OIN: { label: '其他收入', dc: 'D', contra: '4501' },
  OOUT: { label: '其他支出', dc: 'C', contra: '5501' },
};
const SRC_LABEL = {
  SUSP: '立暫收', SREFUND: '溢收退款', CSETTLE: '信用卡撥款', INT: '利息收入', FEE: '銀行手續費', XFER: '帳戶間轉帳', OIN: '其他收入', OOUT: '其他支出',
};
const DEFAULT_FMT = { skip: 1, date: 1, summary: 2, dep: 3, wd: 4, amt: 0, bal: 5, ref: 6 };

/** 日期：民國 7 碼、115/12/21、2026/12/21、2026-12-21、20261221 */
function parseDate(v) {
  const s = String(v || '').trim().replace(/\s.*$/, '');
  let y; let m; let d;
  let r;
  if ((r = s.match(/^(\d{2,3})[/.-](\d{1,2})[/.-](\d{1,2})$/))) [y, m, d] = [Number(r[1]) + 1911, r[2], r[3]];
  else if ((r = s.match(/^(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})$/))) [y, m, d] = [Number(r[1]), r[2], r[3]];
  else if ((r = s.match(/^(\d{4})(\d{2})(\d{2})$/))) [y, m, d] = [Number(r[1]), r[2], r[3]];
  else if ((r = s.match(/^(\d{3})(\d{2})(\d{2})$/))) [y, m, d] = [Number(r[1]) + 1911, r[2], r[3]];
  else return null;
  const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const t = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== iso ? null : iso;
}
/** 金額：千分位、括號負數、正負號；空白 → null */
function parseAmt(v) {
  let s = String(v ?? '').trim().replace(/[,\s$NT元]/g, '');
  if (!s || s === '-') return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (!/^[+-]?\d+(\.\d+)?$/.test(s)) return NaN;
  const n = Math.round(Number(s));
  return neg ? -n : n;
}
function splitLine(l) {
  if (l.includes('\t')) return l.split('\t').map((x) => x.trim());
  const out = []; let cur = ''; let q = false;
  for (const ch of l) {
    if (ch === '"') q = !q;
    else if (ch === ',' && !q) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/** 解析對帳單（純函式）；fmt 欄位為 1 起算的欄號，0＝無 */
function parseStmt(text, fmtIn) {
  const fmt = { ...DEFAULT_FMT, ...(fmtIn || {}) };
  const lines = String(text || '').split(/\r?\n/).map((l, i) => ({ l, i: i + 1 })).filter((x) => x.l.trim());
  const body = lines.slice(Math.max(0, Number(fmt.skip) || 0));
  const col = (c, k) => (fmt[k] ? c[fmt[k] - 1] : '');
  const rows = [];
  const errors = [];
  for (const { l, i } of body) {
    const c = splitLine(l);
    const date = parseDate(col(c, 'date'));
    if (!date) { errors.push(`第 ${i} 行：日期無法辨識（${col(c, 'date') || '空白'}）`); continue; }
    let dc; let amount;
    if (fmt.amt) {
      const a = parseAmt(col(c, 'amt'));
      if (a === null || Number.isNaN(a) || a === 0) { errors.push(`第 ${i} 行：金額無法辨識`); continue; }
      dc = a > 0 ? 'D' : 'C'; amount = Math.abs(a);
    } else {
      const d = parseAmt(col(c, 'dep')); const w = parseAmt(col(c, 'wd'));
      if (Number.isNaN(d) || Number.isNaN(w)) { errors.push(`第 ${i} 行：存入／提出金額無法辨識`); continue; }
      if (d && w) { errors.push(`第 ${i} 行：存入與提出同時有金額`); continue; }
      if (!d && !w) { errors.push(`第 ${i} 行：沒有存入或提出金額`); continue; }
      dc = d ? 'D' : 'C'; amount = Math.abs(d || w);
    }
    const bal = fmt.bal ? parseAmt(col(c, 'bal')) : null;
    rows.push({ line: i, txn_date: date, dc, amount, balance: Number.isNaN(bal) ? null : bal,
      summary: String(col(c, 'summary') || '').slice(0, 100), ref: String(col(c, 'ref') || '').slice(0, 60) });
  }
  return { rows, errors };
}

const lastDayOf = (period) => {
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};

const { VTYPES } = require('./voucher');
const vlabel = (t) => (VTYPES[String(t || '').trim()] || {}).label || String(t || '').trim() || '（未開傳票）';

module.exports = function make({ tx, q, DbError, assertOpen, closedSet, taipeiToday, roc, periodOf, trimRow, S, POSTED, subledger }) {
  const n = (v) => Math.round(Number(v) || 0);

  async function nextNo(client, prefix, day) {
    const { rows: [r] } = await client.query(
      `INSERT INTO policy_no_seq (prefix, day, last) VALUES ($1, $2, 1)
       ON CONFLICT (prefix, day) DO UPDATE SET last = policy_no_seq.last + 1 RETURNING last`, [prefix, day]);
    return `${prefix}${roc(day)}${String(r.last).padStart(4, '0')}`;
  }
  async function account(client, code, lock) {
    const { rows: [a] } = await client.query(`SELECT * FROM ao_bank_accounts WHERE bank_code = $1${lock ? ' FOR UPDATE' : ''}`, [code]);
    if (!a) throw new DbError(404, `查無銀行帳戶 ${code}`);
    return a;
  }

  // ═════════ 帳戶 ═════════
  async function listAccounts() {
    return (await q(`SELECT a.*, g.name AS account_name,
        (SELECT count(*)::int FROM ao_bank_txn t WHERE t.bank_code = a.bank_code) AS txn_cnt
        FROM ao_bank_accounts a LEFT JOIN gl_accounts g ON g.code = a.account_code ORDER BY a.active DESC, a.bank_code`))
      .map((r) => ({ ...trimRow(r), opening_balance: n(r.opening_balance), stmt_format: { ...DEFAULT_FMT, ...(r.stmt_format || {}) } }));
  }

  async function saveAccount(p, isNew) {
    return tx(async (client) => {
      const { rows: [g] } = await client.query('SELECT code, category FROM gl_accounts WHERE code = $1', [p.account_code]);
      if (!g || g.category.trim() !== '資產' || !/^11/.test(p.account_code)) throw new DbError(400, '對應科目需為現金及約當現金類科目（11 開頭）');
      if (isNew) {
        const { rows: [x] } = await client.query('SELECT 1 FROM ao_bank_accounts WHERE bank_code = $1', [p.bank_code]);
        if (x) throw new DbError(409, `帳戶代號 ${p.bank_code} 已存在`);
      } else {
        const a = await account(client, p.bank_code, true);
        const changed = n(a.opening_balance) !== p.opening_balance || String(a.opening_date || '') !== String(p.opening_date || '');
        if (changed) {
          const { rows: [r] } = await client.query(`SELECT count(*)::int AS n FROM ao_bank_recon WHERE bank_code = $1`, [p.bank_code]);
          if (r.n) throw new DbError(409, '已有確認的餘額調節表，不能再改期初餘額；請先取消調節表確認');
        }
      }
      if (p.is_default) await client.query('UPDATE ao_bank_accounts SET is_default = false WHERE is_default AND bank_code <> $1', [p.bank_code]);
      if (!p.active && p.is_default) throw new DbError(400, '預設收費帳戶不可停用');
      await client.query(
        `INSERT INTO ao_bank_accounts (bank_code, bank_name, account_no, account_code, is_default, active, purpose, currency, opening_date, opening_balance, note)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'TWD', $8, $9, $10)
         ON CONFLICT (bank_code) DO UPDATE SET bank_name = EXCLUDED.bank_name, account_no = EXCLUDED.account_no, account_code = EXCLUDED.account_code,
           is_default = EXCLUDED.is_default, active = EXCLUDED.active, purpose = EXCLUDED.purpose, opening_date = EXCLUDED.opening_date,
           opening_balance = EXCLUDED.opening_balance, note = EXCLUDED.note`,
        [p.bank_code, p.bank_name, p.account_no, p.account_code, p.is_default, p.active, p.purpose, p.opening_date, p.opening_balance, p.note]);
      const { rows: [d] } = await client.query('SELECT count(*)::int AS n FROM ao_bank_accounts WHERE is_default AND active');
      if (!d.n) throw new DbError(400, '至少要有一個預設收費帳戶');
      return { bank_code: p.bank_code };
    });
  }

  async function saveFormat(code, fmt) {
    const clean = {};
    for (const k of Object.keys(DEFAULT_FMT)) {
      const v = Number(fmt[k] ?? DEFAULT_FMT[k]);
      if (!Number.isInteger(v) || v < 0 || v > 30) throw new DbError(400, '欄號需為 0～30 的整數');
      clean[k] = v;
    }
    if (!clean.date) throw new DbError(400, '請指定日期欄');
    if (!clean.amt && !(clean.dep && clean.wd)) throw new DbError(400, '請指定「存入＋提出」兩欄，或單一「金額（正存負提）」欄');
    const r = await q('UPDATE ao_bank_accounts SET stmt_format = $2 WHERE bank_code = $1 RETURNING bank_code', [code, JSON.stringify(clean)]);
    if (!r.length) throw new DbError(404, '查無銀行帳戶');
    return clean;
  }

  // ═════════ 銀存明細 ═════════
  /** 帳上餘額（期初＋日期 ≤ day 的存入－提出） */
  async function bookBalance(client, code, day) {
    const a = await account(client, code);
    const { rows: [r] } = await client.query(
      `SELECT COALESCE(SUM(CASE WHEN dc = 'D' THEN amount ELSE -amount END), 0)::bigint AS s FROM ao_bank_txn
        WHERE bank_code = $1 AND txn_date <= $2 AND ($3::date IS NULL OR txn_date >= $3)`, [code, day, a.opening_date]);
    return n(a.opening_balance) + n(r.s);
  }

  async function ledger(code, from, to) {
    return tx(async (client) => {
      const a = await account(client, code);
      const prev = new Date(Date.parse(from) - 86400000).toISOString().slice(0, 10);
      const opening = await bookBalance(client, code, prev);
      const { rows } = await client.query(
        `SELECT t.*, s.txn_date AS stmt_date FROM ao_bank_txn t LEFT JOIN ao_bank_stmt s ON s.id = t.stmt_id
          WHERE t.bank_code = $1 AND t.txn_date BETWEEN $2 AND $3 AND ($4::date IS NULL OR t.txn_date >= $4)
          ORDER BY t.txn_date, t.id`, [code, from, to, a.opening_date]);
      let bal = opening;
      const out = rows.map((r) => {
        bal += r.dc.trim() === 'D' ? n(r.amount) : -n(r.amount);
        const x = trimRow(r);
        return { ...x, id: Number(x.id), amount: n(x.amount), balance: bal, src_label: SRC_LABEL[x.src_type] || (x.suspense_id ? '收費' : x.dc === 'C' ? '付款' : '收費') };
      });
      return { account: trimRow(a), opening, closing: bal, rows: out };
    });
  }

  /** 其他異動：利息、手續費、轉帳、其他收支 */
  async function addAdjust(p, user) {
    const d = p.day || taipeiToday();
    if (d > taipeiToday()) throw new DbError(400, '日期不可晚於今天');
    const t = ADJ[p.kind];
    if (!t) throw new DbError(400, '異動類別錯誤');
    return tx(async (client) => {
      await assertOpen(client, d, '登錄銀存異動');
      const a = await account(client, p.bank_code);
      if (!a.active) throw new DbError(409, '帳戶已停用');
      const no = await nextNo(client, 'BX', d);
      const ins = (code, dc, contra, summary) => client.query(
        `INSERT INTO ao_bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, src_type, contra_code, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`, [d, code, dc, p.amount, summary.slice(0, 100), no, p.kind, contra, user || '']);
      const ids = [];
      if (p.kind === 'XFER') {
        const b = await account(client, p.to_bank);
        if (b.bank_code.trim() === a.bank_code.trim()) throw new DbError(400, '轉入、轉出帳戶不可相同');
        if (!b.active) throw new DbError(409, '轉入帳戶已停用');
        ids.push((await ins(a.bank_code.trim(), 'C', '', `轉帳至 ${b.bank_code.trim()} ${p.summary}`.trim())).rows[0].id);
        ids.push((await ins(b.bank_code.trim(), 'D', '', `轉帳自 ${a.bank_code.trim()} ${p.summary}`.trim())).rows[0].id);
      } else {
        const contra = p.contra_code || t.contra;
        const { rows: [g] } = await client.query('SELECT code, ctrl FROM gl_accounts WHERE code = $1 AND active', [contra]);
        if (!g) throw new DbError(400, `對方科目 ${contra} 不存在或已停用`);
        if (g.ctrl) throw new DbError(400, `${contra} 有明細子帳，請由各作業產生，不能用銀存異動`);
        if (/^11/.test(contra)) throw new DbError(400, '對方科目不可為現金類，帳戶間請用「帳戶間轉帳」');
        ids.push((await ins(a.bank_code.trim(), t.dc, contra, `${t.label} ${p.summary}`.trim())).rows[0].id);
      }
      if (p.stmt_id) await linkIn(client, p.stmt_id, [ids[0]], user);
      return { ref_no: no, ids: ids.map(Number) };
    });
  }

  async function cancelAdjust(refNo) {
    return tx(async (client) => {
      const { rows } = await client.query(`SELECT * FROM ao_bank_txn WHERE ref_no = $1 AND src_type IN ('INT', 'FEE', 'XFER', 'OIN', 'OOUT') FOR UPDATE`, [refNo]);
      if (!rows.length) throw new DbError(404, '查無銀存異動');
      if (rows.some((r) => r.voucher_no)) throw new DbError(409, `已開立傳票 ${rows.find((r) => r.voucher_no).voucher_no.trim()}，請先作廢或沖正`);
      if (rows.some((r) => r.stmt_id)) throw new DbError(409, '已與對帳單勾稽，請先取消勾稽');
      await assertOpen(client, rows[0].txn_date, '刪除銀存異動');
      await client.query('DELETE FROM ao_bank_txn WHERE ref_no = $1', [refNo]);
      return { ref_no: refNo };
    });
  }

  // ═════════ 對帳單 ═════════
  async function importStmt(code, text, user) {
    return tx(async (client) => {
      const a = await account(client, code);
      const { rows, errors } = parseStmt(text, a.stmt_format);
      if (errors.length) throw new DbError(400, errors.slice(0, 8).join('\n') + (errors.length > 8 ? `\n…共 ${errors.length} 行有誤` : ''));
      if (!rows.length) throw new DbError(400, '沒有資料');
      if (rows.length > 2000) throw new DbError(400, '一次最多 2000 行');
      if (a.opening_date && rows.some((r) => r.txn_date < String(a.opening_date).slice(0, 10))) throw new DbError(400, '對帳單日期早於帳戶期初日');
      // 重複判斷不看餘額欄（重新匯出時餘額可能修正過）；同一天完全相同的列依出現次數比對
      const key = (r) => [r.txn_date, r.dc, r.amount, r.summary, r.ref].join('|');
      const { rows: old } = await client.query(
        `SELECT id, txn_date, dc, amount, balance, summary, ref FROM ao_bank_stmt WHERE bank_code = $1 AND txn_date BETWEEN $2 AND $3 ORDER BY id`,
        [code, rows.reduce((m, r) => (r.txn_date < m ? r.txn_date : m), rows[0].txn_date), rows.reduce((m, r) => (r.txn_date > m ? r.txn_date : m), rows[0].txn_date)]);
      const have = new Map();
      for (const o of old) {
        const k = key({ txn_date: String(o.txn_date).slice(0, 10), dc: o.dc.trim(), amount: n(o.amount), balance: o.balance === null ? null : n(o.balance), summary: o.summary.trimEnd(), ref: o.ref.trimEnd() });
        if (!have.has(k)) have.set(k, []);
        have.get(k).push(o);
      }
      const batch = await nextNo(client, 'BS', taipeiToday());
      let added = 0; let skipped = 0; let rebal = 0;
      for (const r of rows) {
        const k = key(r);
        const same = have.get(k);
        if (same && same.length) {
          const o = same.shift();
          skipped += 1;
          if (r.balance !== null && (o.balance === null || n(o.balance) !== r.balance)) {
            await client.query('UPDATE ao_bank_stmt SET balance = $2 WHERE id = $1', [o.id, r.balance]);
            rebal += 1;
          }
          continue;
        }
        await client.query(
          `INSERT INTO ao_bank_stmt (bank_code, batch_no, line_no, txn_date, dc, amount, balance, summary, ref, imported_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [code, batch, r.line, r.txn_date, r.dc, r.amount, r.balance, r.summary, r.ref, user || '']);
        added += 1;
      }
      return { batch_no: batch, added, skipped, rebalanced: rebal };
    });
  }

  /** 對帳單列；附「餘額不連續」「可能重複匯入」提示 */
  async function listStmt(code, from, to, status) {
    const rows = await q(
      `SELECT s.*, COALESCE((SELECT json_agg(json_build_object('id', t.id, 'txn_date', t.txn_date, 'amount', t.amount, 'summary', t.summary, 'ref_no', t.ref_no) ORDER BY t.id)
                    FROM ao_bank_txn t WHERE t.stmt_id = s.id), '[]') AS txns,
              EXISTS (SELECT 1 FROM ao_bank_stmt x WHERE x.bank_code = s.bank_code AND x.id <> s.id AND x.txn_date = s.txn_date AND x.dc = s.dc
                        AND x.amount = s.amount AND x.summary = s.summary AND x.ref = s.ref AND (x.status <> '未勾稽' OR x.id < s.id)) AS dup
         FROM ao_bank_stmt s WHERE s.bank_code = $1 AND s.txn_date BETWEEN $2 AND $3
        ORDER BY s.txn_date, s.batch_no, s.line_no, s.id`, [code, from, to]);
    let prev = null;
    const out = rows.map((r) => {
      const x = { ...trimRow(r), id: Number(r.id), amount: n(r.amount), balance: r.balance === null ? null : n(r.balance),
        txns: (r.txns || []).map((t) => ({ ...t, amount: n(t.amount), summary: String(t.summary || '').trimEnd(), ref_no: String(t.ref_no || '').trimEnd() })) };
      x.dup = Boolean(r.dup) && x.status === '未勾稽';
      // 逐列：前一列餘額 ± 本列金額 應等於本列餘額（略過可能重複的列）
      if (!x.dup && x.balance !== null) {
        x.bal_break = prev !== null && prev + (x.dc === 'D' ? x.amount : -x.amount) !== x.balance;
        prev = x.balance;
      }
      return x;
    });
    return status ? out.filter((x) => x.status === status) : out;
  }

  /** 刪除對帳單列（限未勾稽、忽略）；dupOnly：只刪「可能重複匯入」的列 */
  async function deleteStmt(code, ids, dupOnly, from, to) {
    return tx(async (client) => {
      let list = ids;
      if (dupOnly) list = (await listStmt(code, from, to, '未勾稽')).filter((x) => x.dup).map((x) => x.id);
      if (!list.length) throw new DbError(400, dupOnly ? '沒有可能重複匯入的列' : '請選擇要刪除的列');
      const { rows } = await client.query('SELECT * FROM ao_bank_stmt WHERE id = ANY($1::bigint[]) AND bank_code = $2 FOR UPDATE', [list, code]);
      if (rows.length !== list.length) throw new DbError(404, '有對帳單資料不存在');
      for (const s of rows) {
        if (s.status.trim() === '已勾稽') throw new DbError(409, `${String(s.txn_date).slice(0, 10)} ${n(s.amount)} 已勾稽，請先取消勾稽`);
        await assertReconOpen(client, code, s.txn_date, '刪除');
      }
      await client.query('DELETE FROM ao_bank_stmt WHERE id = ANY($1::bigint[])', [list]);
      return { deleted: list.length };
    });
  }

  /** 調節表已確認的月份內，對帳單勾稽不可再變動 */
  async function assertReconOpen(client, code, day, what) {
    const { rows: [r] } = await client.query('SELECT period FROM ao_bank_recon WHERE bank_code = $1 AND period >= $2 ORDER BY period LIMIT 1', [code, periodOf(day)]);
    if (r) throw new DbError(409, `${r.period.trim()} 的餘額調節表已確認，不能${what}；請先取消該月調節表確認`);
  }

  async function linkIn(client, stmtId, txnIds, user) {
    const { rows: [s] } = await client.query('SELECT * FROM ao_bank_stmt WHERE id = $1 FOR UPDATE', [stmtId]);
    if (!s) throw new DbError(404, '查無對帳單資料');
    if (s.status.trim() !== '未勾稽') throw new DbError(409, `這列對帳單已${s.status.trim()}`);
    await assertReconOpen(client, s.bank_code.trim(), s.txn_date, '勾稽');
    const { rows: ts } = await client.query('SELECT * FROM ao_bank_txn WHERE id = ANY($1::bigint[]) FOR UPDATE', [txnIds]);
    if (ts.length !== txnIds.length) throw new DbError(404, '有銀存明細不存在');
    for (const t of ts) {
      if (t.bank_code.trim() !== s.bank_code.trim()) throw new DbError(409, '銀存明細與對帳單不同帳戶');
      if (t.dc.trim() !== s.dc.trim()) throw new DbError(409, '存提方向不同');
      if (t.stmt_id) throw new DbError(409, `銀存明細 ${t.ref_no.trim() || t.id} 已勾稽`);
    }
    const sum = ts.reduce((a, t) => a + n(t.amount), 0);
    if (sum !== n(s.amount)) throw new DbError(409, `銀存明細合計 ${sum} 元與對帳單 ${n(s.amount)} 元不符`);
    await client.query('UPDATE ao_bank_txn SET stmt_id = $1 WHERE id = ANY($2::bigint[])', [stmtId, txnIds]);
    await client.query(`UPDATE ao_bank_stmt SET status = '已勾稽', match_by = $2, matched_at = now() WHERE id = $1`, [stmtId, user || '']);
  }

  async function link(stmtId, txnIds, user) {
    return tx(async (client) => { await linkIn(client, stmtId, txnIds, user); return { id: stmtId }; });
  }

  async function unlink(stmtId) {
    return tx(async (client) => {
      const { rows: [s] } = await client.query('SELECT * FROM ao_bank_stmt WHERE id = $1 FOR UPDATE', [stmtId]);
      if (!s) throw new DbError(404, '查無對帳單資料');
      if (s.status.trim() === '未勾稽') throw new DbError(409, '這列尚未勾稽');
      await assertReconOpen(client, s.bank_code.trim(), s.txn_date, '取消');
      await client.query('UPDATE ao_bank_txn SET stmt_id = NULL WHERE stmt_id = $1', [stmtId]);
      await client.query(`UPDATE ao_bank_stmt SET status = '未勾稽', match_by = '', matched_at = NULL, ignore_reason = '' WHERE id = $1`, [stmtId]);
      return { id: stmtId };
    });
  }

  async function ignore(stmtId, reason, user) {
    return tx(async (client) => {
      const { rows: [s] } = await client.query('SELECT * FROM ao_bank_stmt WHERE id = $1 FOR UPDATE', [stmtId]);
      if (!s) throw new DbError(404, '查無對帳單資料');
      if (s.status.trim() !== '未勾稽') throw new DbError(409, `這列對帳單已${s.status.trim()}`);
      await assertReconOpen(client, s.bank_code.trim(), s.txn_date, '忽略');
      await client.query(`UPDATE ao_bank_stmt SET status = '忽略', ignore_reason = $2, match_by = $3, matched_at = now() WHERE id = $1`,
        [stmtId, String(reason).slice(0, 100), user || '']);
      return { id: stmtId };
    });
  }

  /** 自動勾稽：同帳戶、同存提、同金額、日期相差 days 天內；參考號相符者優先，其次日期最近 */
  async function autoLink(code, from, to, days, user) {
    return tx(async (client) => {
      const { rows: [rc] } = await client.query('SELECT max(period) AS p FROM ao_bank_recon WHERE bank_code = $1', [code]);
      const lockedTo = rc && rc.p ? lastDayOf(rc.p.trim()) : '';
      const { rows: ss } = await client.query(
        `SELECT * FROM ao_bank_stmt WHERE bank_code = $1 AND status = '未勾稽' AND txn_date BETWEEN $2 AND $3 AND txn_date > COALESCE($4::date, '1900-01-01')
          ORDER BY txn_date, id FOR UPDATE`, [code, from, to, lockedTo || null]);
      const { rows: ts } = await client.query(
        `SELECT * FROM ao_bank_txn WHERE bank_code = $1 AND stmt_id IS NULL AND txn_date BETWEEN ($2::date - $4::int) AND ($3::date + $4::int) FOR UPDATE`,
        [code, from, to, days]);
      const used = new Set();
      let linked = 0;
      const dayDiff = (a, b) => Math.abs(Date.parse(String(a).slice(0, 10)) - Date.parse(String(b).slice(0, 10))) / 86400000;
      for (const s of ss) {
        const text = `${s.summary} ${s.ref}`;
        const cands = ts.filter((t) => !used.has(t.id) && t.dc.trim() === s.dc.trim() && n(t.amount) === n(s.amount) && dayDiff(t.txn_date, s.txn_date) <= days)
          .map((t) => ({ t, refHit: t.ref_no.trim() && text.includes(t.ref_no.trim()) ? 0 : 1, gap: dayDiff(t.txn_date, s.txn_date) }))
          .sort((a, b) => a.refHit - b.refHit || a.gap - b.gap || Number(a.t.id) - Number(b.t.id));
        if (!cands.length) continue;
        const t = cands[0].t;
        used.add(t.id);
        await client.query('UPDATE ao_bank_txn SET stmt_id = $1 WHERE id = $2', [s.id, t.id]);
        await client.query(`UPDATE ao_bank_stmt SET status = '已勾稽', match_by = $2, matched_at = now() WHERE id = $1`, [s.id, `自動${user ? `（${user}）` : ''}`.slice(0, 10)]);
        linked += 1;
      }
      return { checked: ss.length, linked };
    });
  }

  /** 人工勾稽用：未勾稽的銀存明細 */
  async function openTxns(code, from, to, dc) {
    return (await q(
      `SELECT * FROM ao_bank_txn WHERE bank_code = $1 AND stmt_id IS NULL AND txn_date BETWEEN $2 AND $3 AND ($4 = '' OR dc = $4) ORDER BY txn_date, id`,
      [code, from, to, dc || ''])).map((r) => ({ ...trimRow(r), id: Number(r.id), amount: n(r.amount), src_label: SRC_LABEL[r.src_type.trim()] || (r.dc.trim() === 'C' ? '付款' : '收費') }));
  }

  /** 對帳單存入列 → 立暫收（匯款）並勾稽 */
  async function stmtToSusp(stmtId, p, user) {
    return tx(async (client) => {
      const { rows: [s] } = await client.query('SELECT * FROM ao_bank_stmt WHERE id = $1 FOR UPDATE', [stmtId]);
      if (!s) throw new DbError(404, '查無對帳單資料');
      if (s.status.trim() !== '未勾稽') throw new DbError(409, `這列對帳單已${s.status.trim()}`);
      if (s.dc.trim() !== 'D') throw new DbError(400, '只有存入可以立暫收');
      const { rows: [def] } = await client.query('SELECT bank_code FROM ao_bank_accounts WHERE is_default AND active LIMIT 1');
      if (!def || def.bank_code.trim() !== s.bank_code.trim()) throw new DbError(409, '暫收目前只入預設收費帳戶；其他帳戶的存入請用「其他異動」');
      const r = await S.registerIn(client, { rcv_date: String(s.txn_date).slice(0, 10), src_type: '2', amount: n(s.amount), payer: p.payer || s.summary.trim() || '銀行存入',
        match_key: p.match_key ?? s.ref.trim(), note: `對帳單 ${s.batch_no.trim()}-${s.line_no}`.slice(0, 100) }, user, 'acct-stmt');
      const { rows: [x] } = await client.query('SELECT bank_txn_id FROM ao_prem_suspense WHERE id = $1', [r.id]);
      await linkIn(client, stmtId, [x.bank_txn_id], user);
      return r;
    });
  }

  // ═════════ 餘額調節表 ═════════
  async function reconCalc(client, code, period, stmtBalIn) {
    const a = await account(client, code);
    const end = lastDayOf(period);
    const book = await bookBalance(client, code, end);
    const { rows: [last] } = await client.query(
      `SELECT balance, txn_date FROM ao_bank_stmt WHERE bank_code = $1 AND txn_date <= $2 AND balance IS NOT NULL ORDER BY txn_date DESC, id DESC LIMIT 1`, [code, end]);
    const stmtBal = stmtBalIn !== null && stmtBalIn !== undefined ? stmtBalIn : last ? n(last.balance) : null;
    const opening = a.opening_date ? String(a.opening_date).slice(0, 10) : '1900-01-01';
    // 截至月底：對帳單有、帳上沒有（未勾稽，或勾稽的明細晚於月底）
    const { rows: bankOnly } = await client.query(
      `SELECT s.id, s.txn_date, s.dc, s.amount, s.summary, s.ref,
              EXISTS (SELECT 1 FROM ao_bank_stmt x WHERE x.bank_code = s.bank_code AND x.id <> s.id AND x.txn_date = s.txn_date AND x.dc = s.dc
                        AND x.amount = s.amount AND x.summary = s.summary AND x.ref = s.ref AND x.status = '已勾稽') AS dup
         FROM ao_bank_stmt s
        WHERE s.bank_code = $1 AND s.txn_date BETWEEN $3 AND $2 AND s.status <> '忽略'
          AND (s.status = '未勾稽' OR EXISTS (SELECT 1 FROM ao_bank_txn t WHERE t.stmt_id = s.id AND t.txn_date > $2))
        ORDER BY s.txn_date, s.id`, [code, end, opening]);
    // 截至月底：帳上有、對帳單沒有（未勾稽，或勾稽的對帳單晚於月底）
    const { rows: bookOnly } = await client.query(
      `SELECT t.id, t.txn_date, t.dc, t.amount, t.summary, t.ref_no FROM ao_bank_txn t LEFT JOIN ao_bank_stmt s ON s.id = t.stmt_id
        WHERE t.bank_code = $1 AND t.txn_date BETWEEN $3 AND $2 AND (t.stmt_id IS NULL OR s.txn_date > $2)
        ORDER BY t.txn_date, t.id`, [code, end, opening]);
    const pick = (rows, dc) => rows.filter((r) => r.dc.trim() === dc).map((r) => ({ ...trimRow(r), id: Number(r.id), amount: n(r.amount) }));
    const bankD = pick(bankOnly, 'D'); const bankC = pick(bankOnly, 'C');
    const inTransit = pick(bookOnly, 'D'); const outstanding = pick(bookOnly, 'C');
    const sum = (rs) => rs.reduce((t, r) => t + r.amount, 0);
    const adjBook = book + sum(bankD) - sum(bankC);
    const adjBank = stmtBal === null ? null : stmtBal + sum(inTransit) - sum(outstanding);
    return {
      bank_code: code, bank_name: a.bank_name.trim(), period, end_date: end, book_balance: book, stmt_balance: stmtBal,
      stmt_last_date: last ? String(last.txn_date).slice(0, 10) : null,
      bank_d: sum(bankD), bank_c: sum(bankC), in_transit: sum(inTransit), outstanding: sum(outstanding),
      adj_book: adjBook, adj_bank: adjBank, diff: adjBank === null ? null : adjBook - adjBank,
      items: { bankD, bankC, inTransit, outstanding },
    };
  }

  async function recon(code, period, stmtBal) {
    return tx((client) => reconCalc(client, code, period, stmtBal));
  }

  async function confirmRecon(code, period, stmtBal, user) {
    return tx(async (client) => {
      if (lastDayOf(period) > taipeiToday()) throw new DbError(400, '月份尚未結束，不能確認調節表');
      const { rows: [prev] } = await client.query('SELECT 1 FROM ao_bank_recon WHERE bank_code = $1 AND period > $2', [code, period]);
      if (prev) throw new DbError(409, '之後月份的調節表已確認，請由最後一個月往前取消');
      const r = await reconCalc(client, code, period, stmtBal);
      if (r.stmt_balance === null) throw new DbError(400, '請輸入對帳單月底餘額（對帳單沒有餘額欄）');
      if (r.diff !== 0) throw new DbError(409, `調整後餘額差 ${r.diff} 元，需為 0 才能確認`);
      await client.query(
        `INSERT INTO ao_bank_recon (bank_code, period, end_date, book_balance, stmt_balance, bank_d, bank_c, in_transit, outstanding, adj_balance, detail, confirmed_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (bank_code, period) DO UPDATE SET end_date = EXCLUDED.end_date, book_balance = EXCLUDED.book_balance, stmt_balance = EXCLUDED.stmt_balance,
           bank_d = EXCLUDED.bank_d, bank_c = EXCLUDED.bank_c, in_transit = EXCLUDED.in_transit, outstanding = EXCLUDED.outstanding,
           adj_balance = EXCLUDED.adj_balance, detail = EXCLUDED.detail, confirmed_by = EXCLUDED.confirmed_by, confirmed_at = now()`,
        [code, period, r.end_date, r.book_balance, r.stmt_balance, r.bank_d, r.bank_c, r.in_transit, r.outstanding, r.adj_book, JSON.stringify(r.items), user || '']);
      return r;
    });
  }

  async function cancelRecon(code, period) {
    return tx(async (client) => {
      const { rows: [later] } = await client.query('SELECT period FROM ao_bank_recon WHERE bank_code = $1 AND period > $2 LIMIT 1', [code, period]);
      if (later) throw new DbError(409, `請先取消 ${later.period.trim()} 的調節表`);
      const { rows: del } = await client.query('DELETE FROM ao_bank_recon WHERE bank_code = $1 AND period = $2 RETURNING id', [code, period]);
      if (!del.length) throw new DbError(404, '這個月份沒有確認的調節表');
      return { bank_code: code, period };
    });
  }

  async function listRecon(code) {
    return (await q('SELECT * FROM ao_bank_recon WHERE bank_code = $1 ORDER BY period DESC LIMIT 36', [code]))
      .map((r) => { const x = trimRow(r); delete x.detail; return { ...x, id: Number(x.id), book_balance: n(x.book_balance), stmt_balance: n(x.stmt_balance), adj_balance: n(x.adj_balance) }; });
  }

  // ═════════ 傳票 BANKADJ ═════════
  async function ready(client) {
    return (await client.query("SELECT to_regclass('public.ao_bank_stmt') IS NOT NULL AS ok")).rows[0].ok;
  }

  async function pending(client, from, to) {
    if (!(await ready(client))) return [];
    const { rows } = await client.query(
      `SELECT t.id, t.txn_date, t.bank_code, t.dc, t.amount, t.summary, t.ref_no, t.src_type, t.contra_code, a.account_code
         FROM ao_bank_txn t JOIN ao_bank_accounts a ON a.bank_code = t.bank_code
        WHERE t.src_type IN ('INT', 'FEE', 'XFER', 'OIN', 'OOUT') AND t.voucher_no IS NULL AND t.txn_date BETWEEN $1 AND $2
          AND NOT EXISTS (SELECT 1 FROM gl_voucher_src g WHERE g.ledger_id = t.id AND g.vtype = 'BANKADJ')
        ORDER BY t.txn_date, t.ref_no, t.id`, [from, to]);
    return rows;
  }

  /** 每筆異動（轉帳為一組兩筆）一張傳票 */
  function build(rows) {
    const groups = new Map();
    for (const r of rows) {
      const k = r.ref_no.trim();
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
    const vouchers = [];
    for (const [no, rs] of groups) {
      const xfer = rs[0].src_type.trim() === 'XFER';
      if (xfer && rs.length !== 2) continue; // 轉帳要兩邊一起開
      const lines = [];
      for (const r of rs) {
        const amt = n(r.amount);
        const d = r.dc.trim() === 'D';
        lines.push({ account_code: r.account_code.trim(), dr: d ? amt : 0, cr: d ? 0 : amt, ipolicy1: '', memo: `${r.bank_code.trim()} ${r.summary.trim()}`.slice(0, 100) });
        if (r.contra_code.trim()) lines.push({ account_code: r.contra_code.trim(), dr: d ? 0 : amt, cr: d ? amt : 0, ipolicy1: '', memo: r.summary.trim().slice(0, 100) });
      }
      const day = String(rs[0].txn_date).slice(0, 10);
      vouchers.push({ vtype: 'BANKADJ', vkind: xfer ? '轉帳傳票' : rs[0].dc.trim() === 'D' ? '收入傳票' : '支出傳票', vdate: day,
        summary: `${roc(day)} ${SRC_LABEL[rs[0].src_type.trim()]} ${no}`, lines, ledgerIds: rs.map((r) => r.id) });
    }
    return vouchers;
  }

  async function writeback(client, v) {
    await client.query('UPDATE ao_bank_txn SET voucher_no = $1 WHERE id = ANY($2::bigint[])', [v.voucher_no, v.ledgerIds]);
  }

  /** 月結：各帳戶月底調節表是否確認；銀存帳上餘額（含期初）與總帳銀行科目（已過帳）是否相符 */
  async function closeStatus(client, period, posted) {
    if (!(await ready(client))) return { miss: [], diffs: [] };
    const end = lastDayOf(period);
    const { rows: accts } = await client.query('SELECT * FROM ao_bank_accounts WHERE active ORDER BY bank_code');
    const { rows: done } = await client.query('SELECT bank_code FROM ao_bank_recon WHERE period = $1', [period]);
    const doneSet = new Set(done.map((r) => r.bank_code.trim()));
    const miss = accts.filter((a) => !doneSet.has(a.bank_code.trim())).map((a) => a.bank_code.trim());
    const { rows: all } = await client.query('SELECT bank_code, account_code FROM ao_bank_accounts');
    const byCode = new Map();
    for (const a of all) byCode.set(a.account_code.trim(), (byCode.get(a.account_code.trim()) || 0) + await bookBalance(client, a.bank_code.trim(), end));
    const diffs = [];
    for (const [code, book] of byCode) {
      const { rows: [g] } = await client.query(
        `SELECT COALESCE(SUM(l.dr - l.cr), 0)::bigint AS b FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
          WHERE l.account_code = $1 AND v.vdate <= $2 AND v.status = ANY($3)`, [code, end, posted]);
      if (n(g.b) !== book) diffs.push(`${code} 總帳 ${n(g.b)} 元、銀存帳 ${book} 元（差 ${n(g.b) - book}）`);
    }
    return { miss, diffs };
  }

  // ═════════ 月結核對報表 ═════════
  /**
   * 一、收款核對：應收保費、暫收保費、銀行存款本月增減（依傳票類別）
   * 二、銀存帳與總帳核對：差額拆解（期初設定、未登錄銀存的總帳分錄、未入總帳的銀存明細、金額不符）
   * 三、銀存收支彙總：各帳戶本月依來源
   * 四、餘額調節表：各帳戶月底（已確認者取確認值）
   */
  async function checkReport(period) {
    return tx(async (client) => {
      const start = `${period}-01`;
      const end = lastDayOf(period);
      const { rows: map } = await client.query(`SELECT map_key, account_code FROM gl_account_map WHERE map_key IN ('AR', 'SUSP', 'BANK')`);
      const mk = Object.fromEntries(map.map((r) => [r.map_key.trim(), r.account_code.trim()]));
      const { rows: accts } = await client.query('SELECT * FROM ao_bank_accounts ORDER BY bank_code');
      const bankCodes = [...new Set(accts.map((a) => a.account_code.trim()))];
      const codes = [...new Set([mk.AR || '1151', mk.SUSP || '2183', ...bankCodes])];
      const { rows: names } = await client.query('SELECT code, name FROM gl_accounts WHERE code = ANY($1)', [codes]);
      const nameOf = Object.fromEntries(names.map((r) => [r.code.trim(), r.name.trim()]));

      // ── 一、科目本月增減（依傳票類別）
      const { rows: op } = await client.query(
        `SELECT l.account_code, COALESCE(SUM(l.dr - l.cr), 0)::bigint AS b FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
          WHERE l.account_code = ANY($1) AND v.status = ANY($2) AND v.vdate < $3 GROUP BY l.account_code`, [codes, POSTED, start]);
      const { rows: mv } = await client.query(
        `SELECT l.account_code, v.vtype, SUM(l.dr)::bigint AS dr, SUM(l.cr)::bigint AS cr FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
          WHERE l.account_code = ANY($1) AND v.status = ANY($2) AND v.vdate BETWEEN $3 AND $4 GROUP BY l.account_code, v.vtype ORDER BY v.vtype`, [codes, POSTED, start, end]);
      const { rows: [unp] } = await client.query(
        `SELECT count(DISTINCT v.voucher_no)::int AS n FROM gl_voucher v JOIN gl_voucher_line l ON l.voucher_no = v.voucher_no
          WHERE l.account_code = ANY($1) AND v.vdate <= $2 AND v.status NOT IN ('已過帳', '已沖正', '作廢')`, [codes, end]);
      const acctMove = (code) => {
        const o = n((op.find((r) => r.account_code.trim() === code) || {}).b);
        const rows = mv.filter((r) => r.account_code.trim() === code).map((r) => ({ vtype: r.vtype.trim(), label: vlabel(r.vtype), dr: n(r.dr), cr: n(r.cr) }));
        const dr = rows.reduce((t, r) => t + r.dr, 0); const cr = rows.reduce((t, r) => t + r.cr, 0);
        return { code, name: nameOf[code] || code, opening: o, rows, dr, cr, closing: o + dr - cr };
      };
      const ar = acctMove(mk.AR || '1151');
      const sl = await subledger('AR', end, client);
      ar.subledger = sl.total;
      const susp = acctMove(mk.SUSP || '2183');
      const banks = bankCodes.map(acctMove);
      // 勾稽式：銀行存款「收費沖銷」＝應收保費「收費沖銷」；銀行「立暫收」＝暫收「立暫收」中的現金類（信用卡經其他應收款）
      const pick = (m, t, side) => n((m.rows.find((r) => r.vtype === t) || {})[side]);
      const checks = [
        { label: '銀行存款 借「收費沖銷」＝ 應收保費 貸「收費沖銷」', a: banks.reduce((t, b) => t + pick(b, 'RECEIPT', 'dr'), 0), b: pick(ar, 'RECEIPT', 'cr') },
        { label: '暫收保費 借「暫收沖銷」＝ 應收保費 貸「暫收沖銷」', a: pick(susp, 'SMATCH', 'dr'), b: pick(ar, 'SMATCH', 'cr') },
        { label: '應收保費 期末 ＝ 子帳合計（依保單）', a: ar.closing, b: ar.subledger },
      ].map((c) => ({ ...c, ok: c.a === c.b }));

      // ── 二、銀存帳與總帳核對（依總帳科目）
      const recon = [];
      for (const code of bankCodes) {
        const list = accts.filter((a) => a.account_code.trim() === code);
        const gl = banks.find((b) => b.code === code).closing;
        let book = 0; let opening = 0;
        for (const a of list) { book += await bookBalance(client, a.bank_code.trim(), end); opening += n(a.opening_balance); }
        const bankList = list.map((a) => a.bank_code.trim());
        const { rows: unlinked } = await client.query(
          `SELECT v.voucher_no, v.vdate, v.vtype, v.summary, SUM(l.dr - l.cr)::bigint AS amt FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
            WHERE l.account_code = $1 AND v.status = ANY($2) AND v.vdate <= $3
              AND NOT EXISTS (SELECT 1 FROM ao_bank_txn t WHERE t.voucher_no = v.voucher_no AND t.bank_code = ANY($4))
            GROUP BY v.voucher_no, v.vdate, v.vtype, v.summary HAVING SUM(l.dr - l.cr) <> 0 ORDER BY v.vdate, v.voucher_no`, [code, POSTED, end, bankList]);
        const { rows: notGl } = await client.query(
          `SELECT t.id, t.txn_date, t.bank_code, t.dc, t.amount, t.summary, t.ref_no, t.voucher_no, v.status AS vstatus, v.vdate
             FROM ao_bank_txn t JOIN ao_bank_accounts a ON a.bank_code = t.bank_code LEFT JOIN gl_voucher v ON v.voucher_no = t.voucher_no
            WHERE t.bank_code = ANY($1) AND t.txn_date <= $2 AND (a.opening_date IS NULL OR t.txn_date >= a.opening_date)
              AND (v.voucher_no IS NULL OR NOT (v.status = ANY($3)) OR v.vdate > $2)
            ORDER BY t.txn_date, t.id`, [bankList, end, POSTED]);
        const { rows: mism } = await client.query(
          `SELECT v.voucher_no, v.vdate, v.vtype,
                  (SELECT COALESCE(SUM(l.dr - l.cr), 0) FROM gl_voucher_line l WHERE l.voucher_no = v.voucher_no AND l.account_code = $1)::bigint AS gl,
                  (SELECT COALESCE(SUM(CASE t.dc WHEN 'D' THEN t.amount ELSE -t.amount END), 0) FROM ao_bank_txn t WHERE t.voucher_no = v.voucher_no AND t.bank_code = ANY($2))::bigint AS book
             FROM gl_voucher v
            WHERE v.status = ANY($3) AND v.vdate <= $4 AND EXISTS (SELECT 1 FROM ao_bank_txn t WHERE t.voucher_no = v.voucher_no AND t.bank_code = ANY($2))`,
          [code, bankList, POSTED, end]);
        // 期初日前、已入總帳的銀存明細（已含在帳戶期初餘額裡）
        const { rows: [pre] } = await client.query(
          `SELECT COALESCE(SUM(CASE t.dc WHEN 'D' THEN t.amount ELSE -t.amount END), 0)::bigint AS s
             FROM ao_bank_txn t JOIN ao_bank_accounts a ON a.bank_code = t.bank_code JOIN gl_voucher v ON v.voucher_no = t.voucher_no
            WHERE t.bank_code = ANY($1) AND a.opening_date IS NOT NULL AND t.txn_date < a.opening_date AND v.status = ANY($2) AND v.vdate <= $3`,
          [bankList, POSTED, end]);
        const sumP = n(pre.s);
        const mismatch = mism.filter((r) => n(r.gl) !== n(r.book)).map((r) => ({ voucher_no: r.voucher_no.trim(), vdate: r.vdate, label: vlabel(r.vtype), gl: n(r.gl), book: n(r.book), diff: n(r.gl) - n(r.book) }));
        const sumU = unlinked.reduce((t, r) => t + n(r.amt), 0);
        const sumN = notGl.reduce((t, r) => t + (r.dc.trim() === 'D' ? n(r.amount) : -n(r.amount)), 0);
        const sumM = mismatch.reduce((t, r) => t + r.diff, 0);
        const explained = sumU + sumM + sumP - opening - sumN;
        recon.push({
          code, name: nameOf[code] || code, accounts: bankList, gl, book, diff: gl - book, opening, unlinked_total: sumU, not_gl_total: sumN, mismatch_total: sumM, pre_opening_total: sumP,
          residual: gl - book - explained,
          unlinked: unlinked.map((r) => ({ voucher_no: r.voucher_no.trim(), vdate: r.vdate, label: vlabel(r.vtype), summary: String(r.summary || '').trim(), amount: n(r.amt) })),
          not_gl: notGl.map((r) => ({ ...trimRow(r), id: Number(r.id), amount: n(r.amount), reason: !r.voucher_no ? '未開傳票' : r.vdate > end ? '傳票日在月底後' : `傳票${String(r.vstatus).trim()}` })),
          mismatch,
        });
      }

      // ── 三、銀存收支彙總（各帳戶、本月、依來源）
      const { rows: txns } = await client.query(
        `SELECT t.bank_code, t.dc, t.amount, t.src_type, t.suspense_id, v.vtype FROM ao_bank_txn t LEFT JOIN gl_voucher v ON v.voucher_no = t.voucher_no
          WHERE t.txn_date BETWEEN $1 AND $2`, [start, end]);
      const flow = [];
      for (const a of accts) {
        const code = a.bank_code.trim();
        const my = txns.filter((t) => t.bank_code.trim() === code);
        const groups = new Map();
        for (const t of my) {
          const lab = SRC_LABEL[t.src_type.trim()] || (t.vtype ? vlabel(t.vtype) : t.suspense_id ? '收費（線上繳費）' : t.dc.trim() === 'C' ? '付款' : '收費');
          const k = `${t.dc.trim()}|${lab}`;
          const g = groups.get(k) || { dc: t.dc.trim(), label: lab, count: 0, amount: 0 };
          g.count += 1; g.amount += n(t.amount);
          groups.set(k, g);
        }
        const prev = new Date(Date.parse(start) - 86400000).toISOString().slice(0, 10);
        flow.push({ bank_code: code, bank_name: a.bank_name.trim(), opening: await bookBalance(client, code, prev), closing: await bookBalance(client, code, end),
          rows: [...groups.values()].sort((x, y) => x.dc.localeCompare(y.dc) || y.amount - x.amount) });
      }

      // ── 四、餘額調節表
      const rc = [];
      for (const a of accts.filter((x) => x.active)) {
        const code = a.bank_code.trim();
        const { rows: [c] } = await client.query('SELECT * FROM ao_bank_recon WHERE bank_code = $1 AND period = $2', [code, period]);
        const { rows: [st] } = await client.query('SELECT count(*)::int AS n FROM ao_bank_stmt WHERE bank_code = $1 AND txn_date BETWEEN $2 AND $3', [code, start, end]);
        const r = await reconCalc(client, code, period, null);
        rc.push({ ...r, items: undefined, confirmed: c ? { by: c.confirmed_by.trim(), at: c.confirmed_at } : null, stmt_lines: st.n, ...{ detail: r.items } });
      }
      return { period, start, end, unposted: unp.n, ar, susp, banks, checks, recon, flow, rc };
    });
  }

  return {
    ADJ, SRC_LABEL, DEFAULT_FMT,
    listAccounts, saveAccount, saveFormat, ledger, addAdjust, cancelAdjust,
    importStmt, listStmt, deleteStmt, link, unlink, ignore, autoLink, openTxns, stmtToSusp,
    recon, confirmRecon, cancelRecon, listRecon,
    pending, build, writeback, closeStatus, checkReport,
  };
};

module.exports.parseStmt = parseStmt;
module.exports.parseDate = parseDate;
module.exports.lastDayOf = lastDayOf;
