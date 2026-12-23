/**
 * 票據管理（第五階段 v1.13）
 *
 * 應收票據 ao_note_recv：收票（同時立暫收，來源別 6）→ 託收 → 兌現（記銀存）／退票
 *   立暫收  借 應收票據 1131（子帳＝收票單號）／貸 暫收保費
 *   NRCLR   兌現  收入傳票：借 銀行存款／貸 應收票據
 *   NRBNC   退票  轉帳傳票：借 暫收保費／貸 應收票據（退票前須先取消沖銷，帳款回到未收）
 *
 * 應付票據 ao_note_pay：理賠付款、退保費選「開票」，或其他開票（廠商）→ 寄出 → 兌現（記銀存）
 *   理賠付款／退保費傳票：貸方由銀行存款改為 應付票據 2101（子帳＝開票單號）
 *   NPISSUE 其他開票  轉帳傳票：借 對方科目／貸 應付票據
 *   NPCLR   兌現      支出傳票：借 應付票據／貸 銀行存款
 *
 * 支票簿 ao_check_book：票號區間；作廢的空白支票 ao_check_void。開票號碼不可重複、不可用已作廢的空白支票。
 */

const VTYPES = {
  NRCLR: { kind: '收入傳票', label: '應收票據兌現' },
  NRBNC: { kind: '轉帳傳票', label: '退票' },
  NPCLR: { kind: '支出傳票', label: '應付票據兌現' },
  NPISSUE: { kind: '轉帳傳票', label: '開票（其他）' },
};
const CHECK_RE = /^([A-Z]{0,4})(\d{4,10})$/;

module.exports = function make({ tx, q, DbError, assertOpen, taipeiToday, roc, periodOf, trimRow, S }) {
  const n = (v) => Math.round(Number(v) || 0);
  const day10 = (v) => (v ? String(v).slice(0, 10) : null);

  async function nextNo(client, prefix, day) {
    const { rows: [r] } = await client.query(
      `INSERT INTO policy_no_seq (prefix, day, last) VALUES ($1, $2, 1)
       ON CONFLICT (prefix, day) DO UPDATE SET last = policy_no_seq.last + 1 RETURNING last`, [prefix, day]);
    return `${prefix}${roc(day)}${String(r.last).padStart(4, '0')}`;
  }
  async function bankOf(client, code) {
    const { rows: [b] } = await client.query('SELECT * FROM ao_bank_accounts WHERE bank_code = $1', [code]);
    if (!b) throw new DbError(404, `查無銀行帳戶 ${code}`);
    if (!b.active) throw new DbError(409, `銀行帳戶 ${code} 已停用`);
    return b;
  }
  async function defaultBank(client) {
    const { rows: [b] } = await client.query('SELECT bank_code FROM ao_bank_accounts WHERE is_default AND active LIMIT 1');
    if (!b) throw new DbError(500, '請先設定預設收費帳戶');
    return b.bank_code.trim();
  }

  // ═════════ 支票簿 ═════════
  async function listBooks() {
    const books = await q('SELECT * FROM ao_check_book ORDER BY bank_code, prefix, start_no');
    const used = await q(`SELECT bank_code, check_no FROM ao_note_pay UNION ALL SELECT bank_code, check_no FROM ao_check_void`);
    return books.map((b) => {
      const x = trimRow(b);
      const inBook = used.filter((u) => u.bank_code.trim() === x.bank_code && belongs(x, u.check_no.trim()));
      const total = Number(x.end_no) - Number(x.start_no) + 1;
      return { ...x, id: Number(x.id), start_no: Number(x.start_no), end_no: Number(x.end_no), total, used: inBook.length, left: total - inBook.length,
        first: fmt(x, Number(x.start_no)), last: fmt(x, Number(x.end_no)) };
    });
  }
  const fmt = (b, num) => `${b.prefix}${String(num).padStart(b.digits, '0')}`;
  function belongs(b, checkNo) {
    const m = String(checkNo).match(CHECK_RE);
    if (!m || m[1] !== String(b.prefix).trim() || m[2].length !== Number(b.digits)) return false;
    const v = Number(m[2]);
    return v >= Number(b.start_no) && v <= Number(b.end_no);
  }

  async function addBook(p, user) {
    const s = String(p.first).toUpperCase().match(CHECK_RE);
    const e = String(p.last).toUpperCase().match(CHECK_RE);
    if (!s || !e) throw new DbError(400, '票號格式：0～4 個英文字母＋4～10 位數字，例如 AB1234567');
    if (s[1] !== e[1] || s[2].length !== e[2].length) throw new DbError(400, '起訖票號的英文字頭、位數需相同');
    const start = Number(s[2]); const end = Number(e[2]);
    if (end < start) throw new DbError(400, '迄號不可小於起號');
    if (end - start > 4999) throw new DbError(400, '一本支票簿最多 5000 張');
    return tx(async (client) => {
      await bankOf(client, p.bank_code);
      const { rows: [o] } = await client.query(
        `SELECT 1 FROM ao_check_book WHERE bank_code = $1 AND prefix = $2 AND digits = $3 AND NOT (end_no < $4 OR start_no > $5)`,
        [p.bank_code, s[1], s[2].length, start, end]);
      if (o) throw new DbError(409, '票號區間與既有支票簿重疊');
      const { rows: [r] } = await client.query(
        `INSERT INTO ao_check_book (bank_code, prefix, digits, start_no, end_no, received_date, note, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [p.bank_code, s[1], s[2].length, start, end, p.received_date || taipeiToday(), p.note || '', user || '']);
      return { id: Number(r.id) };
    });
  }

  async function setBookActive(id, active) {
    const r = await q('UPDATE ao_check_book SET active = $2 WHERE id = $1 RETURNING id', [id, active]);
    if (!r.length) throw new DbError(404, '查無支票簿');
    return { id, active };
  }

  /** 檢查票號：格式；該帳戶有支票簿時需在使用中的支票簿內；不可重複、不可是作廢的空白支票 */
  async function checkNumber(client, bankCode, checkNo) {
    const no = String(checkNo || '').trim().toUpperCase();
    if (!CHECK_RE.test(no)) throw new DbError(400, `票號 ${no || '（空白）'} 格式錯誤：0～4 個英文字母＋4～10 位數字`);
    const { rows: books } = await client.query('SELECT * FROM ao_check_book WHERE bank_code = $1', [bankCode]);
    if (books.length) {
      const b = books.find((x) => belongs({ ...x, prefix: x.prefix.trim() }, no));
      if (!b) throw new DbError(409, `票號 ${no} 不在帳戶 ${bankCode} 的支票簿內`);
      if (!b.active) throw new DbError(409, `票號 ${no} 所屬支票簿已停用`);
    }
    const { rows: [u] } = await client.query(
      `SELECT (SELECT note_no FROM ao_note_pay WHERE bank_code = $1 AND check_no = $2 LIMIT 1) AS used,
              (SELECT check_no FROM ao_check_void WHERE bank_code = $1 AND check_no = $2) AS voided`, [bankCode, no]);
    if (u.used) throw new DbError(409, `票號 ${no} 已開立（${u.used.trim()}）`);
    if (u.voided) throw new DbError(409, `票號 ${no} 是已作廢的空白支票`);
    return no;
  }

  /** 下一張可用票號 */
  async function nextCheck(bankCode) {
    const books = (await listBooks()).filter((b) => b.bank_code === bankCode && b.active && b.left > 0);
    if (!books.length) return { check_no: '', note: '這個帳戶沒有可用的支票簿' };
    const used = new Set((await q(`SELECT check_no FROM ao_note_pay WHERE bank_code = $1 UNION SELECT check_no FROM ao_check_void WHERE bank_code = $1`, [bankCode]))
      .map((r) => r.check_no.trim()));
    for (const b of books) {
      for (let v = b.start_no; v <= b.end_no; v++) { const c = fmt(b, v); if (!used.has(c)) return { check_no: c, left: b.left }; }
    }
    return { check_no: '', note: '支票簿已用完' };
  }

  async function voidBlank(p, user) {
    return tx(async (client) => {
      await bankOf(client, p.bank_code);
      const no = await checkNumber(client, p.bank_code, p.check_no);
      await client.query('INSERT INTO ao_check_void (bank_code, check_no, reason, voided_by) VALUES ($1, $2, $3, $4)', [p.bank_code, no, p.reason, user || '']);
      return { check_no: no };
    });
  }

  // ═════════ 應付票據 ═════════
  /** 付款作業選「開票」時呼叫（交易內）：src_type PAYMENT／REFUND */
  async function issueForSource(client, p, user) {
    const bankCode = p.bank_code || await defaultBank(client);
    const no = await checkNumber(client, bankCode, p.check_no);
    const noteNo = await nextNo(client, 'NP', p.day);
    const { rows: [r] } = await client.query(
      `INSERT INTO ao_note_pay (note_no, check_no, bank_code, payee, amount, issue_date, due_date, src_type, src_id, src_no, memo, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [noteNo, no, bankCode, String(p.payee || '').slice(0, 60), p.amount, p.day, p.src_type, p.src_id, p.src_no, String(p.memo || '').slice(0, 100), user || '']);
    return { id: Number(r.id), note_no: noteNo, check_no: no };
  }

  /** 付款作業取消時呼叫（交易內） */
  async function voidForSource(client, srcType, srcId, reason) {
    const { rows } = await client.query(`SELECT * FROM ao_note_pay WHERE src_type = $1 AND src_id = $2 AND status <> '作廢' FOR UPDATE`, [srcType, srcId]);
    for (const r of rows) {
      if (r.status.trim() === '已兌現') throw new DbError(409, `支票 ${r.check_no.trim()} 已兌現，不能取消付款`);
      await client.query(`UPDATE ao_note_pay SET status = '作廢', voided_at = now(), void_reason = $2 WHERE id = $1`, [r.id, String(reason || '').slice(0, 100)]);
    }
  }

  /** 其他開票（廠商等）：借 對方科目／貸 應付票據 */
  async function issueManual(p, user) {
    const d = p.issue_date || taipeiToday();
    if (d > taipeiToday()) throw new DbError(400, '開票日不可晚於今天');
    return tx(async (client) => {
      await assertOpen(client, d, '開票');
      await bankOf(client, p.bank_code);
      const { rows: [g] } = await client.query('SELECT code, ctrl, active FROM gl_accounts WHERE code = $1', [p.contra_code]);
      if (!g || !g.active) throw new DbError(400, `對方科目 ${p.contra_code} 不存在或已停用`);
      if (g.ctrl) throw new DbError(400, `${p.contra_code} 有明細子帳，請由各作業付款（理賠、退保費請在該作業選「開票」）`);
      if (/^11/.test(p.contra_code)) throw new DbError(400, '對方科目不可為現金類');
      const no = await checkNumber(client, p.bank_code, p.check_no);
      const noteNo = await nextNo(client, 'NP', d);
      const due = p.due_date || d;
      if (due < d) throw new DbError(400, '到期日不可早於開票日');
      await client.query(
        `INSERT INTO ao_note_pay (note_no, check_no, bank_code, payee, amount, issue_date, due_date, src_type, contra_code, memo, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'MANUAL', $8, $9, $10)`,
        [noteNo, no, p.bank_code, p.payee, p.amount, d, due, p.contra_code, p.memo, user || '']);
      return { note_no: noteNo, check_no: no };
    });
  }

  async function lockPay(client, id) {
    const { rows: [r] } = await client.query('SELECT * FROM ao_note_pay WHERE id = $1 FOR UPDATE', [id]);
    if (!r) throw new DbError(404, '查無應付票據');
    return r;
  }

  async function cancelManual(id, reason, user) {
    return tx(async (client) => {
      const r = await lockPay(client, id);
      if (r.src_type.trim() !== 'MANUAL') throw new DbError(409, `這張支票由${r.src_type.trim() === 'PAYMENT' ? '理賠付款' : '退保費'} ${r.src_no.trim()} 開立，請到該作業取消付款`);
      if (r.status.trim() === '作廢') throw new DbError(409, '已作廢');
      if (r.status.trim() === '已兌現') throw new DbError(409, '已兌現，請先取消兌現');
      if (r.issue_voucher) throw new DbError(409, `開票傳票 ${r.issue_voucher.trim()} 已開立，請先作廢或沖正該傳票`);
      await assertOpen(client, r.issue_date, '作廢開票');
      await client.query(`UPDATE ao_note_pay SET status = '作廢', voided_at = now(), void_reason = $2 WHERE id = $1`,
        [id, `${String(reason || '').slice(0, 80)}（${user || ''}）`]);
      return { id };
    });
  }

  async function mail(id, day, note) {
    return tx(async (client) => {
      const r = await lockPay(client, id);
      if (r.status.trim() !== '已開票') throw new DbError(409, `狀態為「${r.status.trim()}」`);
      await client.query(`UPDATE ao_note_pay SET status = '已寄出', mail_date = $2, mail_note = $3 WHERE id = $1`, [id, day || taipeiToday(), String(note || '').slice(0, 100)]);
      return { id };
    });
  }

  /** 兌現：記銀存支出；可同時勾稽對帳單列 */
  async function clearPay(id, day, stmtId, user) {
    const d = day || taipeiToday();
    if (d > taipeiToday()) throw new DbError(400, '兌現日不可晚於今天');
    return tx(async (client) => {
      await assertOpen(client, d, '登錄兌現');
      const r = await lockPay(client, id);
      if (!['已開票', '已寄出'].includes(r.status.trim())) throw new DbError(409, `狀態為「${r.status.trim()}」`);
      if (d < day10(r.issue_date)) throw new DbError(400, '兌現日不可早於開票日');
      if (r.src_type.trim() !== 'MANUAL') {
        // 理賠付款／退保費開票：付款傳票要先開立，兌現傳票才不會先於應付票據入帳
        const { rows: [v] } = await client.query('SELECT issue_voucher FROM ao_note_pay WHERE id = $1', [id]);
        if (!v.issue_voucher) throw new DbError(409, `${r.src_type.trim() === 'PAYMENT' ? '理賠付款' : '退保費'}傳票尚未開立，請先到「傳票開立」開立`);
      }
      const { rows: [t] } = await client.query(
        `INSERT INTO ao_bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond, src_type, created_by)
         VALUES ($1, $2, 'C', $3, $4, $5, '2', 'NPCLR', $6) RETURNING id`,
        [d, r.bank_code.trim(), r.amount, `支票兌現 ${r.check_no.trim()} ${r.payee.trim()}`.slice(0, 100), r.note_no.trim(), user || '']);
      await client.query(`UPDATE ao_note_pay SET status = '已兌現', clear_date = $2, bank_txn_id = $3 WHERE id = $1`, [id, d, t.id]);
      if (stmtId) await linkStmt(client, stmtId, t.id, user);
      return { id, bank_txn_id: Number(t.id) };
    });
  }

  async function unclearPay(id) {
    return tx(async (client) => {
      const r = await lockPay(client, id);
      if (r.status.trim() !== '已兌現') throw new DbError(409, '尚未兌現');
      if (r.clear_voucher) throw new DbError(409, `兌現傳票 ${r.clear_voucher.trim()} 已開立，請先作廢或沖正該傳票`);
      await assertOpen(client, r.clear_date, '取消兌現');
      const { rows: [t] } = await client.query('SELECT stmt_id FROM ao_bank_txn WHERE id = $1', [r.bank_txn_id]);
      if (t && t.stmt_id) throw new DbError(409, '銀存已與對帳單勾稽，請先在「銀存管理」取消勾稽');
      await client.query(`UPDATE ao_note_pay SET status = CASE WHEN mail_date IS NULL THEN '已開票' ELSE '已寄出' END, clear_date = NULL, bank_txn_id = NULL WHERE id = $1`, [id]);
      if (r.bank_txn_id) await client.query('DELETE FROM ao_bank_txn WHERE id = $1', [r.bank_txn_id]);
      return { id };
    });
  }

  async function listPay({ from, to, status, kw }) {
    return (await q(
      `SELECT * FROM ao_note_pay WHERE issue_date BETWEEN $1 AND $2
          AND ($3 = '' OR ($3 = '未兌現' AND status IN ('已開票', '已寄出')) OR status = $3)
          AND ($4 = '' OR check_no ILIKE $4 OR payee ILIKE $4 OR note_no ILIKE $4 OR src_no ILIKE $4)
        ORDER BY issue_date, note_no LIMIT 1000`, [from, to, status || '', kw ? `%${kw}%` : '']))
      .map((r) => ({ ...trimRow(r), id: Number(r.id), amount: n(r.amount) }));
  }

  // ═════════ 應收票據 ═════════
  /** 收票：同時立暫收（來源別 6，不記銀存），有比對鍵即自動比對 */
  async function receive(p, user) {
    return tx(async (client) => {
      const due = p.due_date;
      const rd = p.recv_date || taipeiToday();
      if (due && due < rd) throw new DbError(400, '到期日不可早於收票日');
      const { rows: [dup] } = await client.query(`SELECT note_no FROM ao_note_recv WHERE check_no = $1 AND payer_bank = $2 AND status <> '作廢'`, [p.check_no, p.payer_bank]);
      if (dup) throw new DbError(409, `同一付款行的票號 ${p.check_no} 已登錄（${dup.note_no.trim()}）`);
      const r = await S.registerIn(client, { rcv_date: rd, src_type: '6', amount: p.amount, payer: p.payer || p.drawer, match_key: p.match_key,
        note: `支票 ${p.check_no}`.slice(0, 100) }, user, 'acct-note');
      const noteNo = await nextNo(client, 'NR', rd);
      await client.query(
        `INSERT INTO ao_note_recv (note_no, susp_id, check_no, payer_bank, drawer, amount, recv_date, due_date, memo, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [noteNo, r.id, p.check_no, p.payer_bank, p.drawer, p.amount, rd, due || rd, p.memo, user || '']);
      return { ...r, note_no: noteNo };
    });
  }

  async function lockRecv(client, id) {
    const { rows: [r] } = await client.query('SELECT * FROM ao_note_recv WHERE id = $1 FOR UPDATE', [id]);
    if (!r) throw new DbError(404, '查無應收票據');
    return r;
  }

  async function deposit(id, bankCode, day) {
    return tx(async (client) => {
      const r = await lockRecv(client, id);
      if (r.status.trim() !== '收票') throw new DbError(409, `狀態為「${r.status.trim()}」`);
      const b = await bankOf(client, bankCode || await defaultBank(client));
      const d = day || taipeiToday();
      if (d < day10(r.recv_date)) throw new DbError(400, '託收日不可早於收票日');
      await client.query(`UPDATE ao_note_recv SET status = '託收中', deposit_bank = $2, deposit_date = $3 WHERE id = $1`, [id, b.bank_code.trim(), d]);
      return { id };
    });
  }

  async function clearRecv(id, day, stmtId, user) {
    const d = day || taipeiToday();
    if (d > taipeiToday()) throw new DbError(400, '兌現日不可晚於今天');
    return tx(async (client) => {
      await assertOpen(client, d, '登錄兌現');
      const r = await lockRecv(client, id);
      if (!['收票', '託收中'].includes(r.status.trim())) throw new DbError(409, `狀態為「${r.status.trim()}」`);
      if (d < day10(r.recv_date)) throw new DbError(400, '兌現日不可早於收票日');
      const bankCode = r.deposit_bank.trim() || await defaultBank(client);
      const { rows: [t] } = await client.query(
        `INSERT INTO ao_bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond, src_type, created_by)
         VALUES ($1, $2, 'D', $3, $4, $5, '2', 'NRCLR', $6) RETURNING id`,
        [d, bankCode, r.amount, `支票兌現 ${r.check_no.trim()} ${r.drawer.trim()}`.slice(0, 100), r.note_no.trim(), user || '']);
      await client.query(`UPDATE ao_note_recv SET status = '已兌現', deposit_bank = $2, clear_date = $3, bank_txn_id = $4 WHERE id = $1`, [id, bankCode, d, t.id]);
      if (stmtId) await linkStmt(client, stmtId, t.id, user);
      return { id, bank_txn_id: Number(t.id) };
    });
  }

  async function unclearRecv(id) {
    return tx(async (client) => {
      const r = await lockRecv(client, id);
      if (r.status.trim() !== '已兌現') throw new DbError(409, '尚未兌現');
      if (r.clear_voucher) throw new DbError(409, `兌現傳票 ${r.clear_voucher.trim()} 已開立，請先作廢或沖正該傳票`);
      await assertOpen(client, r.clear_date, '取消兌現');
      const { rows: [t] } = await client.query('SELECT stmt_id FROM ao_bank_txn WHERE id = $1', [r.bank_txn_id]);
      if (t && t.stmt_id) throw new DbError(409, '銀存已與對帳單勾稽，請先在「銀存管理」取消勾稽');
      await client.query(`UPDATE ao_note_recv SET status = CASE WHEN deposit_date IS NULL THEN '收票' ELSE '託收中' END, clear_date = NULL, bank_txn_id = NULL WHERE id = $1`, [id]);
      if (r.bank_txn_id) await client.query('DELETE FROM ao_bank_txn WHERE id = $1', [r.bank_txn_id]);
      return { id };
    });
  }

  /** 退票：暫收須無沖銷（先取消沖銷，帳款回未收）；立暫收傳票已開立 → 開退票傳票；未開立 → 暫收直接作廢 */
  async function bounce(id, day, reason, user) {
    const d = day || taipeiToday();
    if (d > taipeiToday()) throw new DbError(400, '退票日不可晚於今天');
    return tx(async (client) => {
      await assertOpen(client, d, '退票');
      const r = await lockRecv(client, id);
      if (!['收票', '託收中'].includes(r.status.trim())) throw new DbError(409, `狀態為「${r.status.trim()}」`);
      const s = await S.lockSusp(client, r.susp_id);
      if (n(s.matched_amt) || n(s.refund_amt)) throw new DbError(409, `暫收 ${s.rcv_no.trim()} 已沖銷保費，請先到「暫收管理」取消沖銷（帳款回到未收）再退票`);
      const why = `${String(reason || '').slice(0, 80)}（${user || ''}）`;
      if (s.in_voucher) {
        await client.query(`UPDATE ao_prem_suspense SET status = '退票', match_note = '' WHERE id = $1`, [s.id]);
      } else {
        await S.voidSuspIn(client, s.id, `退票 ${reason || ''}`, user);
      }
      await client.query(`UPDATE ao_note_recv SET status = '退票', bounce_date = $2, bounce_reason = $3, bounce_need_voucher = $4 WHERE id = $1`,
        [id, d, why, Boolean(s.in_voucher)]);
      return { id, voucher: Boolean(s.in_voucher) };
    });
  }

  async function unbounce(id) {
    return tx(async (client) => {
      const r = await lockRecv(client, id);
      if (r.status.trim() !== '退票') throw new DbError(409, '不是退票狀態');
      if (r.bounce_voucher) throw new DbError(409, `退票傳票 ${r.bounce_voucher.trim()} 已開立，請先作廢或沖正該傳票`);
      await assertOpen(client, r.bounce_date, '取消退票');
      await client.query(`UPDATE ao_prem_suspense SET status = '未沖銷', voided_at = NULL, void_reason = '' WHERE id = $1`, [r.susp_id]);
      await client.query(`UPDATE ao_note_recv SET status = CASE WHEN deposit_date IS NULL THEN '收票' ELSE '託收中' END, bounce_date = NULL, bounce_reason = '', bounce_need_voucher = false WHERE id = $1`, [id]);
      return { id };
    });
  }

  /** 作廢收票（登錄錯誤）：暫收一併作廢；限未沖銷、立暫收傳票未開立 */
  async function voidRecv(id, reason, user) {
    return tx(async (client) => {
      const r = await lockRecv(client, id);
      if (r.status.trim() !== '收票' && r.status.trim() !== '託收中') throw new DbError(409, `狀態為「${r.status.trim()}」`);
      await S.voidSuspIn(client, r.susp_id, reason, user);
      await client.query(`UPDATE ao_note_recv SET status = '作廢', memo = left(memo || ' 作廢：' || $2, 100) WHERE id = $1`, [id, String(reason || '').slice(0, 60)]);
      return { id };
    });
  }

  async function listRecv({ from, to, status, kw }) {
    return (await q(
      `SELECT n.*, s.rcv_no, s.status AS susp_status, s.matched_amt, s.in_voucher, s.payer FROM ao_note_recv n JOIN ao_prem_suspense s ON s.id = n.susp_id
        WHERE n.recv_date BETWEEN $1 AND $2
          AND ($3 = '' OR ($3 = '未兌現' AND n.status IN ('收票', '託收中')) OR n.status = $3)
          AND ($4 = '' OR n.check_no ILIKE $4 OR n.drawer ILIKE $4 OR n.note_no ILIKE $4 OR s.rcv_no ILIKE $4 OR s.payer ILIKE $4)
        ORDER BY n.recv_date, n.note_no LIMIT 1000`, [from, to, status || '', kw ? `%${kw}%` : '']))
      .map((r) => ({ ...trimRow(r), id: Number(r.id), amount: n(r.amount), matched_amt: n(r.matched_amt) }));
  }

  // ═════════ 對帳單：票據兌現 ═════════
  async function linkStmt(client, stmtId, txnId, user) {
    const { rows: [s] } = await client.query('SELECT * FROM ao_bank_stmt WHERE id = $1 FOR UPDATE', [stmtId]);
    if (!s) throw new DbError(404, '查無對帳單資料');
    if (s.status.trim() !== '未勾稽') throw new DbError(409, `這列對帳單已${s.status.trim()}`);
    const { rows: [t] } = await client.query('SELECT * FROM ao_bank_txn WHERE id = $1', [txnId]);
    if (t.bank_code.trim() !== s.bank_code.trim() || t.dc.trim() !== s.dc.trim() || n(t.amount) !== n(s.amount)) throw new DbError(409, '票據與對帳單的帳戶、存提或金額不符');
    await client.query('UPDATE ao_bank_txn SET stmt_id = $1 WHERE id = $2', [stmtId, txnId]);
    await client.query(`UPDATE ao_bank_stmt SET status = '已勾稽', match_by = $2, matched_at = now() WHERE id = $1`, [stmtId, user || '']);
  }

  /** 對帳單列可兌現的票據（同金額；存入 → 應收票據，提出 → 該帳戶的應付票據） */
  async function candidates(stmtId) {
    const [s] = await q('SELECT * FROM ao_bank_stmt WHERE id = $1', [stmtId]);
    if (!s) throw new DbError(404, '查無對帳單資料');
    if (s.dc.trim() === 'D') {
      return { kind: 'R', rows: (await q(`SELECT n.*, p.payer FROM ao_note_recv n JOIN ao_prem_suspense p ON p.id = n.susp_id
          WHERE n.status IN ('收票', '託收中') AND n.amount = $1 ORDER BY n.due_date`, [s.amount])).map((r) => ({ ...trimRow(r), id: Number(r.id), amount: n(r.amount) })) };
    }
    return { kind: 'P', rows: (await q(`SELECT * FROM ao_note_pay WHERE status IN ('已開票', '已寄出') AND bank_code = $1 AND amount = $2 ORDER BY issue_date`, [s.bank_code, s.amount]))
      .map((r) => ({ ...trimRow(r), id: Number(r.id), amount: n(r.amount) })) };
  }

  // ═════════ 傳票 ═════════
  async function ready(client) {
    return (await client.query("SELECT to_regclass('public.ao_note_pay') IS NOT NULL AS ok")).rows[0].ok;
  }
  const notSrc = (alias, vtype) => `NOT EXISTS (SELECT 1 FROM gl_voucher_src g WHERE g.ledger_id = ${alias}.id AND g.vtype = '${vtype}')`;

  async function pending(client, from, to) {
    const empty = { nrclr: [], nrbnc: [], npclr: [], npissue: [] };
    if (!(await ready(client))) return empty;
    const { rows: nrclr } = await client.query(
      `SELECT n.id, n.note_no, n.check_no, n.drawer, n.amount, n.clear_date AS vdate, a.account_code FROM ao_note_recv n JOIN ao_bank_accounts a ON a.bank_code = n.deposit_bank
        WHERE n.status = '已兌現' AND n.clear_voucher IS NULL AND n.clear_date BETWEEN $1 AND $2 AND ${notSrc('n', 'NRCLR')}`, [from, to]);
    const { rows: nrbnc } = await client.query(
      `SELECT n.id, n.note_no, n.check_no, n.drawer, n.amount, n.bounce_date AS vdate, s.rcv_no FROM ao_note_recv n JOIN ao_prem_suspense s ON s.id = n.susp_id
        WHERE n.status = '退票' AND n.bounce_need_voucher AND n.bounce_voucher IS NULL AND n.bounce_date BETWEEN $1 AND $2 AND ${notSrc('n', 'NRBNC')}`, [from, to]);
    const { rows: npclr } = await client.query(
      `SELECT n.id, n.note_no, n.check_no, n.payee, n.amount, n.clear_date AS vdate, a.account_code FROM ao_note_pay n JOIN ao_bank_accounts a ON a.bank_code = n.bank_code
        WHERE n.status = '已兌現' AND n.clear_voucher IS NULL AND n.clear_date BETWEEN $1 AND $2 AND ${notSrc('n', 'NPCLR')}
          AND (n.issue_voucher IS NOT NULL OR (n.src_type = 'MANUAL' AND n.issue_date BETWEEN $1 AND $2))`, [from, to]);
    const { rows: npissue } = await client.query(
      `SELECT n.id, n.note_no, n.check_no, n.payee, n.amount, n.issue_date AS vdate, n.contra_code, n.memo FROM ao_note_pay n
        WHERE n.src_type = 'MANUAL' AND n.status <> '作廢' AND n.issue_voucher IS NULL AND n.issue_date BETWEEN $1 AND $2 AND ${notSrc('n', 'NPISSUE')}`, [from, to]);
    return { nrclr, nrbnc, npclr, npissue };
  }
  const pendingCount = (p) => p.nrclr.length + p.nrbnc.length + p.npclr.length + p.npissue.length;

  function build(p, gl) {
    const NR = gl.map.NOTE_R || '1131';
    const NP = gl.map.NOTE_P || '2101';
    const SUSP = gl.map.SUSP || '2183';
    const out = [];
    const byDay = (rows) => {
      const m = new Map();
      for (const r of rows) { const d = day10(r.vdate); if (!m.has(d)) m.set(d, []); m.get(d).push(r); }
      return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
    };
    const push = (vtype, d, rows, lines) => out.push({ vtype, vkind: VTYPES[vtype].kind, vdate: d, summary: `${roc(d)} ${VTYPES[vtype].label} ${rows.length} 筆`, lines, ledgerIds: rows.map((r) => r.id) });
    const t = (v) => String(v || '').trim();
    for (const [d, rows] of byDay(p.nrclr)) {
      push('NRCLR', d, rows, [
        ...rows.map((r) => ({ account_code: t(r.account_code), dr: n(r.amount), cr: 0, ipolicy1: '', memo: `支票兌現 ${t(r.check_no)}` })),
        ...rows.map((r) => ({ account_code: NR, dr: 0, cr: n(r.amount), ipolicy1: t(r.note_no), memo: `兌現 ${t(r.check_no)} ${t(r.drawer)}`.trim() }))]);
    }
    for (const [d, rows] of byDay(p.nrbnc)) {
      push('NRBNC', d, rows, [
        ...rows.map((r) => ({ account_code: SUSP, dr: n(r.amount), cr: 0, ipolicy1: t(r.rcv_no), memo: `退票 ${t(r.check_no)}` })),
        ...rows.map((r) => ({ account_code: NR, dr: 0, cr: n(r.amount), ipolicy1: t(r.note_no), memo: `退票 ${t(r.check_no)} ${t(r.drawer)}`.trim() }))]);
    }
    for (const [d, rows] of byDay(p.npissue)) {
      push('NPISSUE', d, rows, [
        ...rows.map((r) => ({ account_code: t(r.contra_code), dr: n(r.amount), cr: 0, ipolicy1: '', memo: `${t(r.payee)} ${t(r.memo)}`.trim().slice(0, 100) })),
        ...rows.map((r) => ({ account_code: NP, dr: 0, cr: n(r.amount), ipolicy1: t(r.note_no), memo: `開票 ${t(r.check_no)} ${t(r.payee)}`.trim() }))]);
    }
    for (const [d, rows] of byDay(p.npclr)) {
      push('NPCLR', d, rows, [
        ...rows.map((r) => ({ account_code: NP, dr: n(r.amount), cr: 0, ipolicy1: t(r.note_no), memo: `兌現 ${t(r.check_no)} ${t(r.payee)}`.trim() })),
        ...rows.map((r) => ({ account_code: t(r.account_code), dr: 0, cr: n(r.amount), ipolicy1: '', memo: `支票兌現 ${t(r.check_no)}` }))]);
    }
    return out;
  }

  async function writeback(client, v) {
    const ids = v.ledgerIds;
    if (v.vtype === 'NRCLR') {
      const { rows } = await client.query('UPDATE ao_note_recv SET clear_voucher = $1 WHERE id = ANY($2::bigint[]) RETURNING bank_txn_id', [v.voucher_no, ids]);
      await client.query('UPDATE ao_bank_txn SET voucher_no = $1 WHERE id = ANY($2::bigint[])', [v.voucher_no, rows.map((r) => r.bank_txn_id).filter(Boolean)]);
    } else if (v.vtype === 'NRBNC') {
      await client.query('UPDATE ao_note_recv SET bounce_voucher = $1 WHERE id = ANY($2::bigint[])', [v.voucher_no, ids]);
    } else if (v.vtype === 'NPCLR') {
      const { rows } = await client.query('UPDATE ao_note_pay SET clear_voucher = $1 WHERE id = ANY($2::bigint[]) RETURNING bank_txn_id', [v.voucher_no, ids]);
      await client.query('UPDATE ao_bank_txn SET voucher_no = $1 WHERE id = ANY($2::bigint[])', [v.voucher_no, rows.map((r) => r.bank_txn_id).filter(Boolean)]);
    } else if (v.vtype === 'NPISSUE') {
      await client.query('UPDATE ao_note_pay SET issue_voucher = $1 WHERE id = ANY($2::bigint[])', [v.voucher_no, ids]);
    } else if (v.vtype === 'PAYMENT' || v.vtype === 'REFUND') {
      if (await ready(client)) {
        await client.query(`UPDATE ao_note_pay SET issue_voucher = $1 WHERE src_type = $2 AND src_id = ANY($3::bigint[]) AND status <> '作廢'`, [v.voucher_no, v.vtype, ids]);
      }
    }
  }

  async function release(client, no) {
    if (!(await ready(client))) return;
    await client.query('UPDATE ao_note_recv SET clear_voucher = NULL WHERE clear_voucher = $1', [no]);
    await client.query('UPDATE ao_note_recv SET bounce_voucher = NULL WHERE bounce_voucher = $1', [no]);
    await client.query('UPDATE ao_note_pay SET clear_voucher = NULL WHERE clear_voucher = $1', [no]);
    await client.query('UPDATE ao_note_pay SET issue_voucher = NULL WHERE issue_voucher = $1', [no]);
  }

  async function closeWarnings(client, lastDay) {
    if (!(await ready(client))) return [];
    const { rows: [r] } = await client.query(
      `SELECT count(*)::int AS n, COALESCE(SUM(amount), 0)::bigint AS amt FROM ao_note_recv WHERE status IN ('收票', '託收中') AND due_date < $1`, [lastDay]);
    const { rows: [p] } = await client.query(
      `SELECT count(*)::int AS n, COALESCE(SUM(amount), 0)::bigint AS amt FROM ao_note_pay
        WHERE status IN ('已開票', '已寄出') AND due_date <= ($1::date - 60)`, [lastDay]);
    return [
      { key: 'noterecv', title: '應收票據沒有到期未兌現', ok: !r.n, detail: r.n ? `${r.n} 張、${Number(r.amt)} 元已到期仍未兌現（請確認託收、兌現或退票）` : '', tab: 'notes' },
      { key: 'notepay', title: '應付票據沒有到期超過 60 天未兌現', ok: !p.n, detail: p.n ? `${p.n} 張、${Number(p.amt)} 元到期超過 60 天未兌現（請確認受款人是否收到）` : '', tab: 'notes' },
    ];
  }

  return {
    VTYPES, listBooks, addBook, setBookActive, nextCheck, voidBlank, checkNumber,
    issueForSource, voidForSource, issueManual, cancelManual, mail, clearPay, unclearPay, listPay,
    receive, deposit, clearRecv, unclearRecv, bounce, unbounce, voidRecv, listRecv, candidates,
    pending, pendingCount, build, writeback, release, closeWarnings,
  };
};
