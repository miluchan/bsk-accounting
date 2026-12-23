/**
 * 暫收管理（第五階段 v1.11）
 *
 * 暫收主檔 ao_prem_suspense（原 prem_suspense，舊名保留為檢視表）＋來源別明細（信用卡 ao_susp_card）
 * 沖銷明細 ao_susp_match：kind M＝沖銷保費帳款、R＝溢收退款
 * 信用卡撥款 ao_card_settle
 *
 * 會計分錄
 *   SUSPIN  立暫收（入帳日）        收入傳票：借 銀行存款（信用卡：其他應收款－收款機構）／貸 暫收保費（子帳＝收費單號）
 *   SMATCH  暫收沖銷（沖銷日）      轉帳傳票：借 暫收保費／貸 應收保費（逐張保單）
 *   SREFUND 溢收退款（退款日）      支出傳票：借 暫收保費／貸 銀行存款
 *   CSETTLE 信用卡撥款（撥款日）    收入傳票：借 銀行存款（實撥）、手續費支出／貸 其他應收款－收款機構
 *
 * 住火系統線上繳費「入帳當下即沖銷」的暫收（已沖銷、沒有沖銷明細）沿用原收費沖銷傳票（借 銀行存款／貸 應收保費），不重複入帳
 */

const SRC = { 1: '現金／臨櫃', 2: '匯款／虛擬帳號', 3: '信用卡', 4: '電子支付', 5: '通路代收', 6: '支票', 7: '保經整批匯款' };
const OPEN_SRC = ['1', '2', '3', '7'];                       // 4、5 尚未簽約；6 支票由票據管理「收票」登錄
const PAYCOND = { 1: '1', 2: '3', 3: '4', 4: '5', 5: '3', 6: '2', 7: '3' };  // 來源別 → 帳款檔繳費方式 fpay_cond
const ST = { OPEN: '未沖銷', HOLD: '待人工', PART: '部分沖銷', DONE: '已沖銷', OVER: '溢收待退', REFUNDED: '已退款', VOID: '作廢', BOUNCE: '退票' };
const VTYPES = {
  SUSPIN: { kind: '收入傳票', label: '立暫收' },
  SMATCH: { kind: '轉帳傳票', label: '暫收沖銷' },
  SREFUND: { kind: '支出傳票', label: '溢收退款' },
  CSETTLE: { kind: '收入傳票', label: '信用卡撥款' },
};

/** 來源別：新資料存 src_type；住火系統寫入的舊資料依繳費方式推定 */
const SRC_SQL = `COALESCE(NULLIF(s.src_type, ''), CASE s.pay_cond WHEN '1' THEN '1' WHEN '4' THEN '3' WHEN '5' THEN '4' WHEN '2' THEN '6' ELSE '2' END)`;
/** 住火系統線上繳費入帳當下即沖銷（走原收費沖銷傳票） */
const AUTO_SQL = `(s.status = '已沖銷' AND s.matched_amt = 0 AND s.refund_amt = 0)`;

module.exports = function make({ tx, q, DbError, assertOpen, closedSet, taipeiToday, roc, periodOf, trimRow }) {
  const n = (v) => Math.round(Number(v) || 0);
  const isAuto = (s) => s.status.trim() === ST.DONE && !n(s.matched_amt) && !n(s.refund_amt);
  const bal = (s) => n(s.amount) - n(s.matched_amt) - n(s.refund_amt);

  async function nextNo(client, prefix, day) {
    const { rows: [r] } = await client.query(
      `INSERT INTO policy_no_seq (prefix, day, last) VALUES ($1, $2, 1)
       ON CONFLICT (prefix, day) DO UPDATE SET last = policy_no_seq.last + 1 RETURNING last`, [prefix, day]);
    return `${prefix}${roc(day)}${String(r.last).padStart(4, '0')}`;
  }
  async function defaultBank(client) {
    const { rows: [b] } = await client.query('SELECT bank_code FROM ao_bank_accounts WHERE is_default AND active LIMIT 1');
    if (!b) throw new DbError(500, '請先在 ao_bank_accounts 設定預設收費帳戶（is_default = true）');
    return b.bank_code.trim();
  }
  async function lockSusp(client, id) {
    const { rows: [s] } = await client.query(`SELECT s.*, ${SRC_SQL} AS src FROM ao_prem_suspense s WHERE s.id = $1 FOR UPDATE`, [id]);
    if (!s) throw new DbError(404, '查無暫收資料');
    return s;
  }
  const assertActive = (s) => {
    if (s.status.trim() === ST.VOID) throw new DbError(409, `${s.rcv_no.trim()} 已作廢`);
    if (s.status.trim() === ST.BOUNCE) throw new DbError(409, `${s.rcv_no.trim()} 支票已退票`);
    if (isAuto(s)) throw new DbError(409, `${s.rcv_no.trim()} 是線上繳費入帳時已自動沖銷的資料，不能再處理`);
  };

  /** 依金額重算狀態；hint：沿用的人工狀態（待人工、溢收待退） */
  async function refreshStatus(client, id, hint) {
    const { rows: [s] } = await client.query('SELECT * FROM ao_prem_suspense WHERE id = $1', [id]);
    const prev = hint === undefined ? s.status.trim() : hint;
    const b = bal(s);
    let st;
    if (b === 0) st = n(s.refund_amt) && !n(s.matched_amt) ? ST.REFUNDED : ST.DONE;
    else if (prev === ST.OVER) st = ST.OVER;
    else if (n(s.matched_amt)) st = ST.PART;
    else if (prev === ST.HOLD) st = ST.HOLD;
    else st = ST.OPEN;
    await client.query('UPDATE ao_prem_suspense SET status = $2 WHERE id = $1', [id, st]);
    return st;
  }

  async function commitTableReady(client) {
    return (await client.query("SELECT to_regclass('public.ao_commit') IS NOT NULL AS ok")).rows[0].ok;
  }

  /** 沖銷一筆帳款（交易內）：寫沖銷明細；帳款收足 → 帳款檔壓已收費、佣金改已收費 */
  async function applyMatch(client, s, l, amount, day, user) {
    const rem = n(l.mprem_nt) - n(l.done);
    await client.query(
      `INSERT INTO ao_susp_match (susp_id, kind, ledger_id, ipolicy1, iendorse, amount, match_date, diff_type, created_by)
       VALUES ($1, 'M', $2, $3, $4, $5, $6, $7, $8)`,
      [s.id, l.id, String(l.ipolicy1).trim(), String(l.iendorse || '').trim(), amount, day, amount < rem ? '短收' : '', user || '']);
    if (amount === rem) {
      await client.query(`UPDATE ao_plyedr_prem SET frcvpay = 'P', dpay = $2, ipay = $3, fpay_cond = $4 WHERE id = $1`,
        [l.id, day, s.rcv_no.trim(), PAYCOND[s.src] || '']);
      if (await commitTableReady(client)) {
        await client.query(`UPDATE ao_commit SET fstatus = 'R', ircv = $2, drcv = $3 WHERE ledger_id = $1 AND fstatus = 'N'`, [l.id, s.rcv_no.trim(), day]);
      }
    }
    await client.query('UPDATE ao_prem_suspense SET matched_amt = matched_amt + $2, matched_at = now() WHERE id = $1', [s.id, amount]);
  }

  /** 未收帳款（帳款檔 frcvpay N、保費 > 0），含已沖金額 */
  const LEDGER_SQL = `SELECT a.id, rtrim(a.ipolicy1) AS ipolicy1, rtrim(a.iendorse) AS iendorse, a.ftype, rtrim(a.nassured) AS nassured, a.dplyend, a.mprem_nt,
       COALESCE((SELECT SUM(m.amount) FROM ao_susp_match m WHERE m.ledger_id = a.id AND m.kind = 'M' AND m.status = '有效'), 0) AS done
     FROM ao_plyedr_prem a WHERE a.frcvpay = 'N' AND a.mprem_nt > 0`;

  /** 比對鍵 → 保單號碼：保單號碼本身、報價單號（住火）、外部單號（汽車險網投） */
  async function policiesOf(client, key) {
    if (!key) return [];
    const { rows: p } = await client.query('SELECT DISTINCT rtrim(ipolicy1) AS p FROM ao_plyedr_prem WHERE rtrim(ipolicy1) = $1', [key]);
    if (p.length) return p.map((r) => r.p);
    const { rows: [t] } = await client.query(
      "SELECT to_regclass('public.quotes') IS NOT NULL AS quotes, to_regclass('public.ext_policy_issue') IS NOT NULL AS ext");
    if (t.quotes) {
      const { rows } = await client.query('SELECT rtrim(policy_no) AS p FROM quotes WHERE quote_no = $1 AND policy_no IS NOT NULL', [key]);
      if (rows.length) return rows.map((r) => r.p);
    }
    if (t.ext) {
      const { rows } = await client.query('SELECT DISTINCT rtrim(ipolicy1) AS p FROM ext_policy_issue WHERE ext_ref = $1', [key]);
      if (rows.length) return rows.map((r) => r.p);
    }
    return [];
  }

  async function hold(client, id, note) {
    await client.query(`UPDATE ao_prem_suspense SET match_note = $2, status = CASE WHEN status IN ('未沖銷', '待人工') THEN '待人工' ELSE status END WHERE id = $1`,
      [id, String(note).slice(0, 100)]);
    return { matched: false, note };
  }

  /** 自動比對一筆（交易內）：比對鍵找到的未收帳款合計＝暫收餘額 → 全部沖銷；否則列待人工（不自動處理差額） */
  async function autoMatchOne(client, id, user) {
    const s = await lockSusp(client, id);
    if (s.status.trim() === ST.VOID || isAuto(s) || ![ST.OPEN, ST.HOLD].includes(s.status.trim()) || bal(s) <= 0) return { matched: false, skipped: true };
    const key = String(s.match_key || '').trim() || String(s.ref_no || '').trim();
    if (!key) return hold(client, id, '沒有比對鍵（繳費單號／保單號碼）');
    const policies = await policiesOf(client, key);
    if (!policies.length) return hold(client, id, `比對鍵 ${key} 找不到保單`);
    const { rows: ls } = await client.query(`${LEDGER_SQL} AND rtrim(a.ipolicy1) = ANY($1::varchar[]) ORDER BY a.id FOR UPDATE OF a`, [policies]);
    const open = ls.filter((l) => n(l.mprem_nt) - n(l.done) > 0);
    if (!open.length) return hold(client, id, `${policies.join('、')} 沒有未收的保費`);
    const due = open.reduce((t, l) => t + n(l.mprem_nt) - n(l.done), 0);
    const b = bal(s);
    if (due !== b) return hold(client, id, `暫收 ${b} 元與應收 ${due} 元不符（${b < due ? '短收' : '溢收'} ${Math.abs(due - b)} 元）`);
    const closed = await closedSet(client);
    const day = closed.has(periodOf(s.rcv_date)) ? taipeiToday() : s.rcv_date;
    for (const l of open) await applyMatch(client, s, l, n(l.mprem_nt) - n(l.done), day, user);
    await client.query("UPDATE ao_prem_suspense SET match_note = '' WHERE id = $1", [id]);
    await refreshStatus(client, id, '');
    return { matched: true, policies: open.map((l) => l.ipolicy1) };
  }

  /** 立暫收（交易內） */
  async function registerIn(client, p, user, source) {
    const day = p.rcv_date || taipeiToday();
    if (day > taipeiToday()) throw new DbError(400, '入帳日不可晚於今天');
    if (p.src_type === '6' && source !== 'acct-note') throw new DbError(400, '支票請到「票據管理」收票登錄');
    if (!OPEN_SRC.includes(p.src_type) && !(p.src_type === '6' && source === 'acct-note')) {
      throw new DbError(400, `來源別 ${SRC[p.src_type] || p.src_type} 尚未開放（${p.src_type === '6' ? '支票待票據管理上線' : '尚未簽約'}）`);
    }
    await assertOpen(client, day, '立暫收');
    const bankCode = await defaultBank(client);
    const rcvNo = await nextNo(client, 'R', day);
    const { rows: [s] } = await client.query(
      `INSERT INTO ao_prem_suspense (rcv_no, rcv_date, source, ref_no, payer, amount, pay_cond, src_type, match_key, bank_code, note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      [rcvNo, day, source, p.match_key, p.payer, p.amount, PAYCOND[p.src_type], p.src_type, p.match_key, bankCode, p.note, user || '']);
    if (p.src_type === '3') {
      await client.query('INSERT INTO ao_susp_card (susp_id, acquirer, auth_code, card_last4) VALUES ($1, $2, $3, $4)',
        [s.id, p.acquirer || '', p.auth_code || '', p.card_last4 || '']);
    } else if (p.src_type !== '6') {
      // 錢已進銀行：收款即記銀存（支票兌現時才記銀存）
      const { rows: [t] } = await client.query(
        `INSERT INTO ao_bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond, suspense_id, src_type)
         VALUES ($1, $2, 'D', $3, $4, $5, $6, $7, 'SUSP') RETURNING id`,
        [day, bankCode, p.amount, `暫收保費 ${SRC[p.src_type]} ${p.payer}`.trim().slice(0, 100), rcvNo, PAYCOND[p.src_type], s.id]);
      await client.query('UPDATE ao_prem_suspense SET bank_txn_id = $2 WHERE id = $1', [s.id, t.id]);
    }
    const m = await autoMatchOne(client, s.id, user);
    return { id: Number(s.id), rcv_no: rcvNo, ...m };
  }

  async function register(p, user) {
    return tx((client) => registerIn(client, p, user, 'acct-manual'));
  }

  /** 批次匯入（全部成功才寫入） */
  async function importRows(rows, user) {
    return tx(async (client) => {
      const out = [];
      for (let i = 0; i < rows.length; i++) {
        try {
          out.push({ line: rows[i].line, ...(await registerIn(client, rows[i], user, 'acct-import')) });
        } catch (e) {
          if (e.status) throw new DbError(e.status, `第 ${rows[i].line} 行：${e.message}`);
          throw e;
        }
      }
      return { count: out.length, matched: out.filter((x) => x.matched).length, rows: out };
    });
  }

  /** 自動比對：指定 ids，或全部未沖銷／待人工 */
  async function autoMatch(ids, user) {
    const list = ids && ids.length ? ids
      : (await q(`SELECT s.id FROM ao_prem_suspense s WHERE s.status IN ('未沖銷', '待人工') AND s.amount - s.matched_amt - s.refund_amt > 0 ORDER BY s.id`)).map((r) => Number(r.id));
    let matched = 0;
    const held = [];
    for (const id of list) {
      const r = await tx((client) => autoMatchOne(client, id, user));
      if (r.matched) matched += 1;
      else if (!r.skipped) held.push({ id, note: r.note });
    }
    return { checked: list.length, matched, held };
  }

  /** 人工沖銷：items [{ ledger_id, amount }] */
  async function manualMatch({ susp_id, day, items }, user) {
    const d = day || taipeiToday();
    if (d > taipeiToday()) throw new DbError(400, '沖銷日不可晚於今天');
    return tx(async (client) => {
      await assertOpen(client, d, '沖銷');
      const s = await lockSusp(client, susp_id);
      assertActive(s);
      if (d < s.rcv_date) throw new DbError(400, '沖銷日不可早於入帳日');
      const total = items.reduce((t, x) => t + x.amount, 0);
      if (total > bal(s)) throw new DbError(409, `沖銷金額 ${total} 元超過暫收餘額 ${bal(s)} 元`);
      if (new Set(items.map((x) => x.ledger_id)).size !== items.length) throw new DbError(400, '同一筆帳款不可重複');
      const { rows: ls } = await client.query(`${LEDGER_SQL} AND a.id = ANY($1::bigint[]) FOR UPDATE OF a`, [items.map((x) => x.ledger_id)]);
      for (const x of items) {
        const l = ls.find((r) => Number(r.id) === x.ledger_id);
        if (!l) throw new DbError(409, '帳款已收費或不存在，請重新查詢');
        const rem = n(l.mprem_nt) - n(l.done);
        if (x.amount > rem) throw new DbError(409, `${l.ipolicy1}${l.iendorse ? ` 批單 ${l.iendorse}` : ''} 未收 ${rem} 元，沖銷金額 ${x.amount} 元超過`);
        await applyMatch(client, s, l, x.amount, d, user);
      }
      await client.query("UPDATE ao_prem_suspense SET match_note = '' WHERE id = $1", [s.id]);
      const status = await refreshStatus(client, s.id, s.status.trim() === ST.HOLD ? '' : undefined);
      return { id: Number(s.id), status, matched: total };
    });
  }

  /** 取消沖銷（未開沖銷傳票者）；帳款回未收、佣金回未收費 */
  async function cancelMatch(id, reason, user) {
    return tx(async (client) => {
      const { rows: [m] } = await client.query(`SELECT * FROM ao_susp_match WHERE id = $1 AND kind = 'M' FOR UPDATE`, [id]);
      if (!m) throw new DbError(404, '查無沖銷明細');
      if (m.status.trim() !== '有效') throw new DbError(409, '這筆沖銷已取消');
      if (m.voucher_no) throw new DbError(409, `已開立沖銷傳票 ${m.voucher_no.trim()}，請先作廢或沖正該傳票`);
      await assertOpen(client, m.match_date, '取消沖銷');
      const s = await lockSusp(client, m.susp_id);
      const { rows: [l] } = await client.query('SELECT id, frcvpay FROM ao_plyedr_prem WHERE id = $1 FOR UPDATE', [m.ledger_id]);
      if (l && l.frcvpay.trim() === 'P') {
        if (await commitTableReady(client)) {
          const { rows: [g] } = await client.query(`SELECT count(*)::int AS n FROM ao_commit WHERE ledger_id = $1 AND fstatus IN ('S', 'P')`, [l.id]);
          if (g.n) throw new DbError(409, '這張保單的佣金已列入佣金對帳單，請先作廢該對帳單');
          await client.query(`UPDATE ao_commit SET fstatus = 'N', ircv = '', drcv = NULL WHERE ledger_id = $1 AND fstatus = 'R'`, [l.id]);
        }
        await client.query(`UPDATE ao_plyedr_prem SET frcvpay = 'N', dpay = NULL, ipay = '', fpay_cond = '', ircv_acc = '', drcv_acc = NULL WHERE id = $1`, [l.id]);
      }
      await client.query(`UPDATE ao_susp_match SET status = '作廢', voided_at = now(), void_reason = $2 WHERE id = $1`,
        [id, `${String(reason || '').slice(0, 80)}（${user || ''}）`]);
      await client.query('UPDATE ao_prem_suspense SET matched_amt = matched_amt - $2 WHERE id = $1', [s.id, m.amount]);
      return { id: Number(s.id), status: await refreshStatus(client, s.id, s.status.trim() === ST.OVER ? ST.OVER : '') };
    });
  }

  /** 轉溢收待退／取消待退 */
  async function setHold(id, mode) {
    return tx(async (client) => {
      const s = await lockSusp(client, id);
      assertActive(s);
      if (bal(s) <= 0) throw new DbError(409, '暫收已無餘額');
      if (mode === 'over') {
        await client.query('UPDATE ao_prem_suspense SET status = $2 WHERE id = $1', [id, ST.OVER]);
        return { id, status: ST.OVER };
      }
      return { id, status: await refreshStatus(client, id, '') };
    });
  }

  /** 溢收退款：限「溢收待退」；立銀存支出 */
  async function refund(p, user) {
    const d = p.day || taipeiToday();
    if (d > taipeiToday()) throw new DbError(400, '退款日不可晚於今天');
    return tx(async (client) => {
      await assertOpen(client, d, '退款');
      const s = await lockSusp(client, p.susp_id);
      assertActive(s);
      if (s.status.trim() !== ST.OVER) throw new DbError(409, '請先將暫收轉為「溢收待退」再退款');
      if (d < s.rcv_date) throw new DbError(400, '退款日不可早於入帳日');
      if (p.amount > bal(s)) throw new DbError(409, `退款金額 ${p.amount} 元超過暫收餘額 ${bal(s)} 元`);
      const no = await nextNo(client, 'SR', d);
      const bankCode = await defaultBank(client);
      const { rows: [t] } = await client.query(
        `INSERT INTO ao_bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond, src_type)
         VALUES ($1, $2, 'C', $3, $4, $5, $6, 'SREFUND') RETURNING id`,
        [d, bankCode, p.amount, `溢收退款 ${s.rcv_no.trim()} ${p.payee_name}`.slice(0, 100), no, p.pay_cond]);
      await client.query(
        `INSERT INTO ao_susp_match (susp_id, kind, amount, match_date, refund_no, payee_name, pay_cond, payee_bank, payee_account, bank_txn_id, memo, created_by)
         VALUES ($1, 'R', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [s.id, p.amount, d, no, p.payee_name, p.pay_cond, p.payee_bank, p.payee_account, t.id, p.memo, user || '']);
      await client.query('UPDATE ao_prem_suspense SET refund_amt = refund_amt + $2 WHERE id = $1', [s.id, p.amount]);
      return { id: Number(s.id), refund_no: no, status: await refreshStatus(client, s.id) };
    });
  }

  async function cancelRefund(id, reason, user) {
    return tx(async (client) => {
      const { rows: [m] } = await client.query(`SELECT * FROM ao_susp_match WHERE id = $1 AND kind = 'R' FOR UPDATE`, [id]);
      if (!m) throw new DbError(404, '查無退款資料');
      if (m.status.trim() !== '有效') throw new DbError(409, '這筆退款已取消');
      if (m.voucher_no) throw new DbError(409, `已開立退款傳票 ${m.voucher_no.trim()}，請先作廢或沖正該傳票`);
      await assertOpen(client, m.match_date, '取消退款');
      await client.query(`UPDATE ao_susp_match SET status = '作廢', bank_txn_id = NULL, voided_at = now(), void_reason = $2 WHERE id = $1`,
        [id, `${String(reason || '').slice(0, 80)}（${user || ''}）`]);
      if (m.bank_txn_id) await client.query('DELETE FROM ao_bank_txn WHERE id = $1 AND voucher_no IS NULL', [m.bank_txn_id]);
      await client.query('UPDATE ao_prem_suspense SET refund_amt = refund_amt - $2 WHERE id = $1', [m.susp_id, m.amount]);
      return { id: Number(m.susp_id), status: await refreshStatus(client, m.susp_id, ST.OVER) };
    });
  }

  /** 作廢暫收：沒有沖銷、退款，立暫收傳票未開立（或已作廢／沖正） */
  async function voidSusp(id, reason, user) {
    return tx(async (client) => {
      const { rows: [x] } = await client.query(`SELECT ${SRC_SQL} AS src FROM ao_prem_suspense s WHERE s.id = $1`, [id]);
      if (x && x.src === '6') throw new DbError(409, '支票暫收請到「票據管理」作廢收票');
      return voidSuspIn(client, id, reason, user);
    });
  }

  async function voidSuspIn(client, id, reason, user) {
    {
      const s = await lockSusp(client, id);
      assertActive(s);
      if (n(s.matched_amt) || n(s.refund_amt)) throw new DbError(409, '已有沖銷或退款，請先取消');
      if (s.in_voucher) throw new DbError(409, `立暫收傳票 ${s.in_voucher.trim()} 已開立，請先作廢或沖正該傳票`);
      const { rows: [c] } = await client.query('SELECT settle_id FROM ao_susp_card WHERE susp_id = $1', [id]);
      if (c && c.settle_id) throw new DbError(409, '已登錄信用卡撥款，請先取消撥款');
      await assertOpen(client, s.rcv_date, '作廢暫收');
      if (s.bank_txn_id) {
        const { rows: [t] } = await client.query('SELECT voucher_no FROM ao_bank_txn WHERE id = $1', [s.bank_txn_id]);
        if (t && t.voucher_no) throw new DbError(409, `銀存收入已開立傳票 ${t.voucher_no.trim()}`);
        await client.query('DELETE FROM ao_bank_txn WHERE id = $1', [s.bank_txn_id]);
      }
      await client.query(`UPDATE ao_prem_suspense SET status = '作廢', bank_txn_id = NULL, voided_at = now(), void_reason = $2 WHERE id = $1`,
        [id, `${String(reason || '').slice(0, 80)}（${user || ''}）`]);
      return { id, status: ST.VOID };
    }
  }

  // ═════════ 查詢 ═════════
  const shape = (r) => {
    const x = trimRow(r);
    const auto = isAuto(r);
    // 線上繳費入帳即沖銷：沒有沖銷明細，已沖銷＝全額、餘額 0
    const matched = auto ? n(x.amount) : n(x.matched_amt);
    return { ...x, id: Number(x.id), amount: n(x.amount), matched_amt: matched, refund_amt: n(x.refund_amt),
      balance: x.status === ST.VOID || x.status === ST.BOUNCE || auto ? 0 : n(x.amount) - matched - n(x.refund_amt), src_label: SRC[x.src] || '', auto };
  };

  async function list({ from, to, status, src, kw }) {
    const like = kw ? `%${kw}%` : '';
    const rows = await q(
      `SELECT s.*, ${SRC_SQL} AS src, c.acquirer, c.auth_code, c.card_last4, c.settle_id
         FROM ao_prem_suspense s LEFT JOIN ao_susp_card c ON c.susp_id = s.id
        WHERE s.rcv_date BETWEEN $1 AND $2
          AND ($3 = '' OR ($3 = '未結清' AND s.status IN ('未沖銷', '待人工', '部分沖銷', '溢收待退')) OR s.status = $3)
          AND ($4 = '' OR ${SRC_SQL} = $4)
          AND ($5 = '' OR s.rcv_no ILIKE $5 OR s.payer ILIKE $5 OR s.match_key ILIKE $5 OR s.ref_no ILIKE $5)
        ORDER BY s.rcv_date, s.rcv_no LIMIT 1000`, [from, to, status || '', src || '', like]);
    return rows.map(shape);
  }

  async function get(id) {
    const [s] = await q(
      `SELECT s.*, ${SRC_SQL} AS src, c.acquirer, c.auth_code, c.card_last4, c.settle_id, cs.settle_no
         FROM ao_prem_suspense s LEFT JOIN ao_susp_card c ON c.susp_id = s.id LEFT JOIN ao_card_settle cs ON cs.id = c.settle_id
        WHERE s.id = $1`, [id]);
    if (!s) throw new DbError(404, '查無暫收資料');
    const matches = await q(
      `SELECT m.*, a.mprem_nt, a.frcvpay FROM ao_susp_match m LEFT JOIN ao_plyedr_prem a ON a.id = m.ledger_id
        WHERE m.susp_id = $1 ORDER BY m.id`, [id]);
    return { ...shape(s), matches: matches.map((m) => ({ ...trimRow(m), id: Number(m.id), amount: n(m.amount) })) };
  }

  /** 人工沖銷用：未收帳款（關鍵字：保單號碼、批單號碼、被保險人、報價單號／外部單號） */
  async function openLedgers(kw) {
    return tx(async (client) => {
      const k = String(kw || '').trim();
      if (!k) return [];
      const pol = await policiesOf(client, k);
      const { rows } = await client.query(
        `${LEDGER_SQL} AND (a.ipolicy1 ILIKE $1 OR a.iendorse ILIKE $1 OR a.nassured ILIKE $1 OR rtrim(a.ipolicy1) = ANY($2::varchar[]))
          ORDER BY a.ipolicy1, a.id LIMIT 100`, [`%${k}%`, pol]);
      return rows.map((r) => ({ ...trimRow(r), id: Number(r.id), mprem_nt: n(r.mprem_nt), done: n(r.done), remain: n(r.mprem_nt) - n(r.done) }))
        .filter((r) => r.remain > 0);
    });
  }

  // ═════════ 信用卡撥款 ═════════
  async function cardPending() {
    const rows = await q(
      `SELECT s.*, ${SRC_SQL} AS src, c.acquirer, c.auth_code, c.card_last4, c.settle_id
         FROM ao_prem_suspense s LEFT JOIN ao_susp_card c ON c.susp_id = s.id
        WHERE ${SRC_SQL} = '3' AND s.status <> '作廢' AND NOT ${AUTO_SQL} AND c.settle_id IS NULL
        ORDER BY s.rcv_date, s.rcv_no`);
    return rows.map(shape);
  }

  async function cardSettle({ ids, day, fee, acquirer }, user) {
    const d = day || taipeiToday();
    if (d > taipeiToday()) throw new DbError(400, '撥款日不可晚於今天');
    return tx(async (client) => {
      await assertOpen(client, d, '登錄撥款');
      const { rows } = await client.query(
        `SELECT s.*, ${SRC_SQL} AS src, c.settle_id FROM ao_prem_suspense s LEFT JOIN ao_susp_card c ON c.susp_id = s.id
          WHERE s.id = ANY($1::bigint[]) FOR UPDATE OF s`, [ids]);
      if (rows.length !== ids.length) throw new DbError(404, '有暫收資料不存在');
      for (const s of rows) {
        if (s.src !== '3' || s.status.trim() === ST.VOID || isAuto(s) || s.settle_id) throw new DbError(409, `${s.rcv_no.trim()} 不是待撥款的信用卡暫收`);
        if (!s.in_voucher) throw new DbError(409, `${s.rcv_no.trim()} 的立暫收傳票尚未開立，請先到「傳票開立」開立`);
        if (s.rcv_date > d) throw new DbError(400, `撥款日不可早於入帳日（${s.rcv_no.trim()}）`);
      }
      const gross = rows.reduce((t, s) => t + n(s.amount), 0);
      if (!(fee >= 0 && fee < gross)) throw new DbError(400, `手續費需在 0～${gross - 1} 元之間`);
      const no = await nextNo(client, 'CS', d);
      const bankCode = await defaultBank(client);
      const { rows: [t] } = await client.query(
        `INSERT INTO ao_bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond, src_type)
         VALUES ($1, $2, 'D', $3, $4, $5, '4', 'CSETTLE') RETURNING id`,
        [d, bankCode, gross - fee, `信用卡撥款 ${acquirer || ''} ${rows.length} 筆`.replace(/\s+/g, ' ').slice(0, 100), no]);
      const { rows: [c] } = await client.query(
        `INSERT INTO ao_card_settle (settle_no, settle_date, acquirer, gross, fee, net, bank_code, bank_txn_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [no, d, acquirer || '', gross, fee, gross - fee, bankCode, t.id, user || '']);
      for (const s of rows) {
        await client.query(
          `INSERT INTO ao_susp_card (susp_id, settle_id) VALUES ($1, $2) ON CONFLICT (susp_id) DO UPDATE SET settle_id = EXCLUDED.settle_id`, [s.id, c.id]);
      }
      return { id: Number(c.id), settle_no: no, gross, fee, net: gross - fee };
    });
  }

  async function cardUnsettle(id, reason, user) {
    return tx(async (client) => {
      const { rows: [c] } = await client.query('SELECT * FROM ao_card_settle WHERE id = $1 FOR UPDATE', [id]);
      if (!c) throw new DbError(404, '查無撥款資料');
      if (c.status.trim() !== '有效') throw new DbError(409, '這筆撥款已取消');
      if (c.voucher_no) throw new DbError(409, `已開立撥款傳票 ${c.voucher_no.trim()}，請先作廢或沖正該傳票`);
      await assertOpen(client, c.settle_date, '取消撥款');
      await client.query('UPDATE ao_susp_card SET settle_id = NULL WHERE settle_id = $1', [id]);
      await client.query(`UPDATE ao_card_settle SET status = '作廢', bank_txn_id = NULL, voided_at = now(), void_reason = $2 WHERE id = $1`,
        [id, `${String(reason || '').slice(0, 80)}（${user || ''}）`]);
      if (c.bank_txn_id) await client.query('DELETE FROM ao_bank_txn WHERE id = $1 AND voucher_no IS NULL', [c.bank_txn_id]);
      return { id, status: '作廢' };
    });
  }

  async function cardSettles(from, to) {
    return (await q(
      `SELECT c.*, (SELECT count(*)::int FROM ao_susp_card x WHERE x.settle_id = c.id) AS cnt
         FROM ao_card_settle c WHERE c.settle_date BETWEEN $1 AND $2 ORDER BY c.settle_date, c.settle_no`, [from, to]))
      .map((r) => ({ ...trimRow(r), id: Number(r.id), gross: n(r.gross), fee: n(r.fee), net: n(r.net) }));
  }

  // ═════════ 傳票 ═════════
  const notSrc = (alias, vtype) => `NOT EXISTS (SELECT 1 FROM gl_voucher_src g WHERE g.ledger_id = ${alias}.id AND g.vtype = '${vtype}')`;

  async function ready(client) {
    return (await client.query("SELECT to_regclass('public.ao_susp_match') IS NOT NULL AS ok")).rows[0].ok;
  }

  /** 區間內待開立：立暫收、沖銷、退款、信用卡撥款 */
  async function pending(client, from, to) {
    if (!(await ready(client))) return { suspIn: [], smatch: [], srefund: [], csettle: [] };
    const notes = (await client.query("SELECT to_regclass('public.ao_note_recv') IS NOT NULL AS ok")).rows[0].ok;
    const { rows: suspIn } = await client.query(
      `SELECT s.id, s.rcv_no, s.rcv_date, s.payer, s.amount, s.pay_cond, s.bank_code, s.bank_txn_id, ${SRC_SQL} AS src,
              ${notes ? "(SELECT n.note_no FROM ao_note_recv n WHERE n.susp_id = s.id AND n.status <> '作廢' LIMIT 1)" : "''"} AS note_no
         FROM ao_prem_suspense s
        WHERE s.status <> '作廢' AND NOT ${AUTO_SQL} AND s.in_voucher IS NULL AND s.rcv_date BETWEEN $1 AND $2 AND ${notSrc('s', 'SUSPIN')}
        ORDER BY s.rcv_date, s.rcv_no`, [from, to]);
    const { rows: smatch } = await client.query(
      `SELECT m.id, m.match_date, m.amount, m.ipolicy1, m.iendorse, m.ledger_id, s.rcv_no, s.payer
         FROM ao_susp_match m JOIN ao_prem_suspense s ON s.id = m.susp_id
        WHERE m.kind = 'M' AND m.status = '有效' AND m.voucher_no IS NULL AND m.match_date BETWEEN $1 AND $2 AND ${notSrc('m', 'SMATCH')}
          AND (s.in_voucher IS NOT NULL OR s.rcv_date BETWEEN $1 AND $2)
        ORDER BY m.match_date, m.id`, [from, to]);
    const { rows: srefund } = await client.query(
      `SELECT m.id, m.match_date, m.amount, m.refund_no, m.payee_name, m.bank_txn_id, s.rcv_no
         FROM ao_susp_match m JOIN ao_prem_suspense s ON s.id = m.susp_id
        WHERE m.kind = 'R' AND m.status = '有效' AND m.voucher_no IS NULL AND m.match_date BETWEEN $1 AND $2 AND ${notSrc('m', 'SREFUND')}
          AND (s.in_voucher IS NOT NULL OR s.rcv_date BETWEEN $1 AND $2)
        ORDER BY m.match_date, m.id`, [from, to]);
    const { rows: csettle } = await client.query(
      `SELECT c.id, c.settle_no, c.settle_date, c.acquirer, c.gross, c.fee, c.net, c.bank_txn_id FROM ao_card_settle c
        WHERE c.status = '有效' AND c.voucher_no IS NULL AND c.settle_date BETWEEN $1 AND $2 AND ${notSrc('c', 'CSETTLE')}
        ORDER BY c.settle_date, c.settle_no`, [from, to]);
    return { suspIn, smatch, srefund, csettle };
  }
  const pendingCount = (p) => p.suspIn.length + p.smatch.length + p.srefund.length + p.csettle.length;

  /** 組傳票（純計算） */
  function build(p, gl) {
    const SUSP = gl.map.SUSP || '2183';
    const CARD = gl.map.CARD_AR || '1143';
    const FEE = gl.map.BANK_FEE || '6122';
    const BANK = gl.map.BANK;
    const vouchers = [];
    const day = (v) => String(v).slice(0, 10);
    const byDay = (rows, key) => {
      const m = new Map();
      for (const r of rows) { const d = day(r[key]); if (!m.has(d)) m.set(d, []); m.get(d).push(r); }
      return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
    };
    const push = (vtype, vdate, summary, lines, ids) => {
      const ls = lines.filter((l) => l.dr || l.cr);
      const dr = ls.reduce((t, l) => t + l.dr, 0);
      const cr = ls.reduce((t, l) => t + l.cr, 0);
      if (dr !== cr) throw new Error(`傳票借貸不平衡（${vdate} ${vtype}）`);
      vouchers.push({ vtype, vkind: VTYPES[vtype].kind, vdate, summary, lines: ls, ledgerIds: ids });
    };
    for (const [d, rows] of byDay(p.suspIn, 'rcv_date')) {
      const bank = rows.filter((r) => r.src !== '3' && r.src !== '6').reduce((t, r) => t + n(r.amount), 0);
      const card = rows.filter((r) => r.src === '3').reduce((t, r) => t + n(r.amount), 0);
      push('SUSPIN', d, `${roc(d)} 立暫收 ${rows.length} 筆`, [
        { account_code: BANK, dr: bank, cr: 0, ipolicy1: '', memo: '暫收保費入帳' },
        { account_code: CARD, dr: card, cr: 0, ipolicy1: '', memo: '信用卡收款（待撥款）' },
        ...rows.filter((r) => r.src === '6').map((r) => ({ account_code: gl.map.NOTE_R || '1131', dr: n(r.amount), cr: 0, ipolicy1: String(r.note_no || '').trim(), memo: `收票 ${String(r.payer || '').trim()}`.trim() })),
        ...rows.map((r) => ({ account_code: SUSP, dr: 0, cr: n(r.amount), ipolicy1: r.rcv_no.trim(), memo: `暫收保費 ${SRC[r.src] || ''} ${String(r.payer || '').trim()}`.trim() })),
      ], rows.map((r) => r.id));
    }
    for (const [d, rows] of byDay(p.smatch, 'match_date')) {
      const debit = new Map();
      for (const r of rows) debit.set(r.rcv_no.trim(), (debit.get(r.rcv_no.trim()) || 0) + n(r.amount));
      push('SMATCH', d, `${roc(d)} 暫收沖銷 ${rows.length} 筆`, [
        ...[...debit.entries()].map(([no, a]) => ({ account_code: SUSP, dr: a, cr: 0, ipolicy1: no, memo: '暫收沖銷' })),
        ...rows.map((r) => ({ account_code: gl.map.AR, dr: 0, cr: n(r.amount), ipolicy1: r.ipolicy1.trim(),
          memo: `收費 ${r.rcv_no.trim()}${r.iendorse.trim() ? ` 批單 ${r.iendorse.trim()}` : ''}` })),
      ], rows.map((r) => r.id));
    }
    for (const [d, rows] of byDay(p.srefund, 'match_date')) {
      const total = rows.reduce((t, r) => t + n(r.amount), 0);
      push('SREFUND', d, `${roc(d)} 溢收退款 ${rows.length} 筆`, [
        ...rows.map((r) => ({ account_code: SUSP, dr: n(r.amount), cr: 0, ipolicy1: r.rcv_no.trim(), memo: `溢收退款 ${String(r.refund_no).trim()} ${String(r.payee_name || '').trim()}`.trim() })),
        { account_code: BANK, dr: 0, cr: total, ipolicy1: '', memo: '溢收退款' },
      ], rows.map((r) => r.id));
    }
    for (const [d, rows] of byDay(p.csettle, 'settle_date')) {
      push('CSETTLE', d, `${roc(d)} 信用卡撥款 ${rows.length} 筆`, [
        { account_code: BANK, dr: rows.reduce((t, r) => t + n(r.net), 0), cr: 0, ipolicy1: '', memo: '信用卡撥款' },
        { account_code: FEE, dr: rows.reduce((t, r) => t + n(r.fee), 0), cr: 0, ipolicy1: '', memo: '信用卡手續費' },
        ...rows.map((r) => ({ account_code: CARD, dr: 0, cr: n(r.gross), ipolicy1: r.settle_no.trim(), memo: `信用卡撥款 ${String(r.acquirer || '').trim()}`.trim() })),
      ], rows.map((r) => r.id));
    }
    return vouchers;
  }

  /** 開立後回寫（交易內） */
  async function writeback(client, v) {
    const ids = v.ledgerIds;
    if (v.vtype === 'SUSPIN') {
      const { rows } = await client.query(
        `UPDATE ao_prem_suspense s SET in_voucher = $1 WHERE s.id = ANY($2::bigint[])
         RETURNING s.id, s.rcv_no, s.rcv_date, s.payer, s.amount, s.pay_cond, s.bank_code, s.bank_txn_id, ${SRC_SQL} AS src`, [v.voucher_no, ids]);
      let bankCode = null;
      for (const s of rows) {
        if (s.src === '3' || s.src === '6') continue;
        if (s.bank_txn_id) {
          await client.query('UPDATE ao_bank_txn SET voucher_no = $1 WHERE id = $2', [v.voucher_no, s.bank_txn_id]);
          continue;
        }
        // 住火系統寫入、未自動沖銷的暫收：補建銀存收入
        bankCode = bankCode || String(s.bank_code || '').trim() || await defaultBank(client);
        const { rows: [t] } = await client.query(
          `INSERT INTO ao_bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond, suspense_id, src_type, voucher_no)
           VALUES ($1, $2, 'D', $3, $4, $5, $6, $7, 'SUSP', $8) RETURNING id`,
          [v.vdate, bankCode, s.amount, `暫收保費 ${String(s.payer || '').trim()}`.slice(0, 100), s.rcv_no.trim(), s.pay_cond, s.id, v.voucher_no]);
        await client.query('UPDATE ao_prem_suspense SET bank_txn_id = $2 WHERE id = $1', [s.id, t.id]);
      }
    } else if (v.vtype === 'SMATCH') {
      await client.query('UPDATE ao_susp_match SET voucher_no = $1 WHERE id = ANY($2::bigint[])', [v.voucher_no, ids]);
      // 收足的帳款：收費製票號碼＝沖銷傳票
      await client.query(
        `UPDATE ao_plyedr_prem a SET ircv_acc = $1, drcv_acc = $2
          WHERE a.frcvpay = 'P' AND a.id IN (SELECT ledger_id FROM ao_susp_match WHERE id = ANY($3::bigint[]))
            AND NOT EXISTS (SELECT 1 FROM ao_susp_match m WHERE m.ledger_id = a.id AND m.kind = 'M' AND m.status = '有效' AND m.voucher_no IS NULL)`,
        [v.voucher_no, taipeiToday(), ids]);
    } else if (v.vtype === 'SREFUND') {
      const { rows } = await client.query('UPDATE ao_susp_match SET voucher_no = $1 WHERE id = ANY($2::bigint[]) RETURNING bank_txn_id', [v.voucher_no, ids]);
      await client.query('UPDATE ao_bank_txn SET voucher_no = $1 WHERE id = ANY($2::bigint[])', [v.voucher_no, rows.map((r) => r.bank_txn_id).filter(Boolean)]);
    } else if (v.vtype === 'CSETTLE') {
      const { rows } = await client.query('UPDATE ao_card_settle SET voucher_no = $1 WHERE id = ANY($2::bigint[]) RETURNING bank_txn_id', [v.voucher_no, ids]);
      await client.query('UPDATE ao_bank_txn SET voucher_no = $1 WHERE id = ANY($2::bigint[])', [v.voucher_no, rows.map((r) => r.bank_txn_id).filter(Boolean)]);
    }
  }

  /** 作廢／沖正傳票時放回 */
  async function release(client, no) {
    if (!(await ready(client))) return;
    await client.query('UPDATE ao_prem_suspense SET in_voucher = NULL WHERE in_voucher = $1', [no]);
    await client.query('UPDATE ao_susp_match SET voucher_no = NULL WHERE voucher_no = $1', [no]);
    await client.query('UPDATE ao_card_settle SET voucher_no = NULL WHERE voucher_no = $1', [no]);
  }

  /** 月結提醒 */
  async function closeWarnings(client, lastDay, daysBefore) {
    if (!(await ready(client))) return [];
    const { rows: [a] } = await client.query(
      `SELECT count(*)::int AS n, COALESCE(SUM(s.amount - s.matched_amt - s.refund_amt), 0)::bigint AS amt FROM ao_prem_suspense s
        WHERE s.status IN ('未沖銷', '待人工', '部分沖銷') AND s.rcv_date <= $1`, [daysBefore(lastDay, 30)]);
    const { rows: [o] } = await client.query(
      `SELECT count(*)::int AS n, COALESCE(SUM(s.amount - s.matched_amt - s.refund_amt), 0)::bigint AS amt FROM ao_prem_suspense s
        WHERE s.status = '溢收待退' AND s.rcv_date <= $1`, [lastDay]);
    const { rows: [c] } = await client.query(
      `SELECT count(*)::int AS n, COALESCE(SUM(s.amount), 0)::bigint AS amt FROM ao_prem_suspense s LEFT JOIN ao_susp_card c ON c.susp_id = s.id
        WHERE ${SRC_SQL} = '3' AND s.status <> '作廢' AND NOT ${AUTO_SQL} AND c.settle_id IS NULL AND s.rcv_date <= $1`, [daysBefore(lastDay, 7)]);
    return [
      { key: 'suspense', title: '暫收保費沒有超過 30 天未處理', ok: !a.n, detail: a.n ? `${a.n} 筆、${Number(a.amt)} 元入帳超過 30 天仍未沖銷（含待人工、部分沖銷）` : '', tab: 'susp' },
      { key: 'suspover', title: '沒有溢收待退未退款', ok: !o.n, detail: o.n ? `${o.n} 筆、${Number(o.amt)} 元溢收待退` : '', tab: 'susp' },
      { key: 'cardsettle', title: '信用卡收款都已撥款（入帳超過 7 天）', ok: !c.n, detail: c.n ? `${c.n} 筆、${Number(c.amt)} 元入帳超過 7 天未登錄撥款` : '', tab: 'susp' },
    ];
  }

  return {
    SRC, OPEN_SRC, VTYPES, ST,
    registerIn, voidSuspIn, lockSusp, register, importRows, autoMatch, manualMatch, cancelMatch, setHold, refund, cancelRefund, voidSusp,
    list, get, openLedgers, cardPending, cardSettle, cardUnsettle, cardSettles,
    pending, pendingCount, build, writeback, release, closeWarnings,
  };
};

module.exports.SRC_SQL = SRC_SQL;
module.exports.AUTO_SQL = AUTO_SQL;
