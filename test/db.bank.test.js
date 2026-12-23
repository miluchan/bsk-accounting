/**
 * 整合測試：銀存管理（本機 PostgreSQL 5499 埠；npm run test:db）
 * 帳戶期初 → 其他異動（利息、手續費、轉帳）→ 對帳單匯入（重複匯入略過）→ 自動勾稽 → 對帳單立暫收 → 餘額調節表確認 → 傳票
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

process.env.DATABASE_URL = 'postgres://local/test?sslmode=disable';
process.env.LEDGER_API_KEY = 'k';
const FIRE = process.env.FIRE_DIR || path.join(__dirname, '..', '..', 'fire-eq-quote-vercel');
const fire = require(path.join(FIRE, 'src', 'handlers'));
const { run } = require('../src/handlers');
const A = require('../src/auth');
const db = require('../src/db');
const { parseStmt } = require('../src/bank');

const headers = { host: 'localhost:3000', cookie: A.sessionCookie({ t: 'E', c: 'E00002', n: '' }, { host: 'localhost' }).split(';')[0] };
const acct = (method, x) => run('acct', method === 'GET' ? { method, query: x, headers } : { method, body: x, headers });
const ok = (r) => { assert.strictEqual(r.status, 200, JSON.stringify(r.data)); return r.data; };
const rocOf = (iso) => `${Number(iso.slice(0, 4)) - 1911}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
const today = db.taipeiToday();
const first = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).toISOString().slice(0, 10);   // 上個月 1 日
const pm = first.slice(0, 7);
const lastDay = new Date(Date.UTC(Number(pm.slice(0, 4)), Number(pm.slice(5, 7)), 0)).toISOString().slice(0, 10);
const d = (dd) => `${pm}-${String(dd).padStart(2, '0')}`;
const rocPm = `${Number(pm.slice(0, 4)) - 1911}${pm.slice(5, 7)}`;

test.after(() => { db.getPool().end(); setTimeout(() => process.exit(process.exitCode || 0), 50); });

test('對帳單解析', () => {
  const a = parseStmt('日期,摘要,存入,提出,餘額,備註\n115/12/01,跨行匯入,"1,500",,"101,500",9876543210\n2026/12/02,手續費,,15,101485,', {});
  assert.deepStrictEqual(a.errors, []);
  assert.deepStrictEqual(a.rows.map((r) => [r.txn_date, r.dc, r.amount, r.balance, r.ref]),
    [['2026-12-01', 'D', 1500, 101500, '9876543210'], ['2026-12-02', 'C', 15, 101485, '']]);
  const b = parseStmt('20261203\t利息\t120\n1151204\t扣款\t(300)', { skip: 0, date: 1, summary: 2, amt: 3, dep: 0, wd: 0, bal: 0, ref: 0 });
  assert.deepStrictEqual(b.rows.map((r) => [r.txn_date, r.dc, r.amount]), [['2026-12-03', 'D', 120], ['2026-12-04', 'C', 300]]);
  const c = parseStmt('x\n115/13/01,a,1,,1,', {});
  assert.match(c.errors[0], /第 2 行：日期無法辨識/);
});

test('銀存管理整合流程', async () => {
  await db.getPool().query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await fire.run('init', { method: 'GET' });
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200);

  // 帳戶：預設收費帳戶設期初；新增付款帳戶
  ok(await acct('POST', { op: 'bankacct', bank_code: 'B001', bank_name: '第一銀行 營業部', account_no: '12345678901', account_code: '1113', is_default: true, purpose: '收款',
    opening_date: rocOf(first), opening_balance: '1,000,000' }));
  assert.match((await acct('POST', { op: 'bankacct', isNew: true, bank_code: 'B001', bank_name: 'x' })).data.error, /已存在/);
  assert.match((await acct('POST', { op: 'bankacct', isNew: true, bank_code: 'B002', bank_name: '付款戶', account_code: '4401' })).data.error, /11 開頭/);
  ok(await acct('POST', { op: 'bankacct', isNew: true, bank_code: 'B002', bank_name: '台灣銀行 付款戶', account_code: '1113', purpose: '付款', opening_date: rocOf(first) }));
  assert.match((await acct('POST', { op: 'bankacct', bank_code: 'B001', bank_name: 'x', is_default: false })).data.error, /預設收費帳戶/);
  assert.strictEqual(ok(await acct('GET', { op: 'bankaccts' })).length, 2);

  // 收款（暫收）、其他異動
  const r1 = ok(await acct('POST', { op: 'suspreg', rcv_date: rocOf(d(5)), src_type: '2', amount: 5000, payer: '王小明', match_key: '' }));
  const it = ok(await acct('POST', { op: 'bankadj', bank_code: 'B001', kind: 'INT', amount: 120, txn_date: rocOf(d(10)), summary: '活存息' }));
  ok(await acct('POST', { op: 'bankadj', bank_code: 'B001', kind: 'FEE', amount: 30, txn_date: rocOf(d(10)), summary: '跨行匯費' }));
  ok(await acct('POST', { op: 'bankadj', bank_code: 'B001', kind: 'XFER', to_bank: 'B002', amount: 200000, txn_date: rocOf(d(28)), summary: '撥付款戶' }));
  assert.match((await acct('POST', { op: 'bankadj', bank_code: 'B001', kind: 'OIN', contra_code: '1151', amount: 1, txn_date: rocOf(d(28)) })).data.error, /明細子帳/);
  ok(await acct('POST', { op: 'suspreg', rcv_date: rocOf(lastDay), src_type: '2', amount: 700, payer: '在途', match_key: '' }));
  const led = ok(await acct('GET', { op: 'bankledger', bank_code: 'B001', from: rocOf(first), to: rocOf(lastDay) }));
  assert.deepStrictEqual([led.opening, led.closing], [1000000, 1000000 + 5000 + 120 - 30 - 200000 + 700]);
  const led2 = ok(await acct('GET', { op: 'bankledger', bank_code: 'B002', from: rocOf(first), to: rocOf(lastDay) }));
  assert.strictEqual(led2.closing, 200000);

  // 對帳單匯入（重送略過）
  const text = ['交易日,摘要,存入,提出,餘額,備註',
    `${rocOf(d(5))},跨行匯入,"5,000",,"1,005,000",${r1.rcv_no}`,
    `${rocOf(d(10))},利息,120,,"1,005,120",`,
    `${rocOf(d(10))},匯費,,30,"1,005,090",`,
    `${rocOf(d(28))},轉帳支出,,"200,000","805,090",B002`,
    `${rocOf(d(29))},跨行匯入 陳大華,"8,888",,"813,978",8222`].join('\n');
  const im = ok(await acct('POST', { op: 'stmtimport', bank_code: 'B001', text }));
  assert.deepStrictEqual([im.added, im.skipped], [5, 0]);
  assert.deepStrictEqual(ok(await acct('POST', { op: 'stmtimport', bank_code: 'B001', text })).added, 0);
  // 重新匯出、餘額欄不同 → 仍視為重複，只更新餘額
  const re = ok(await acct('POST', { op: 'stmtimport', bank_code: 'B001', text: text.replace('"1,005,120"', '"1,005,121"') }));
  assert.deepStrictEqual([re.added, re.rebalanced], [0, 1]);
  let bl = ok(await acct('GET', { op: 'stmtlist', bank_code: 'B001', from: rocOf(first), to: rocOf(lastDay) }));
  assert.deepStrictEqual(bl.filter((x) => x.bal_break).map((x) => x.amount), [120, 30]);
  ok(await acct('POST', { op: 'stmtimport', bank_code: 'B001', text }));
  // 舊版造成的重複列：標示、可一次刪除
  await db.getPool().query(`INSERT INTO ao_bank_stmt (bank_code, batch_no, line_no, txn_date, dc, amount, balance, summary, ref)
    SELECT bank_code, 'BSX', line_no, txn_date, dc, amount, balance + 1, summary, ref FROM ao_bank_stmt WHERE bank_code = 'B001' AND amount = 120`);
  bl = ok(await acct('GET', { op: 'stmtlist', bank_code: 'B001', from: rocOf(first), to: rocOf(lastDay) }));
  assert.deepStrictEqual(bl.filter((x) => x.dup).map((x) => x.amount), [120]);
  assert.strictEqual(ok(await acct('POST', { op: 'stmtdelete', bank_code: 'B001', dup: true, from: rocOf(first), to: rocOf(lastDay) })).deleted, 1);

  const au = ok(await acct('POST', { op: 'stmtauto', bank_code: 'B001', from: rocOf(first), to: rocOf(lastDay), days: 3 }));
  assert.deepStrictEqual([au.checked, au.linked], [5, 4]);
  let st = ok(await acct('GET', { op: 'stmtlist', bank_code: 'B001', from: rocOf(first), to: rocOf(lastDay) }));
  assert.strictEqual(st.find((s) => s.amount === 5000).txns[0].ref_no, r1.rcv_no);
  const unk = st.find((s) => s.amount === 8888);
  assert.strictEqual(unk.status, '未勾稽');

  // 調節表：銀行已收公司未記 8888、在途存款 700
  let rc = ok(await acct('GET', { op: 'recon', bank_code: 'B001', period: rocPm }));
  assert.deepStrictEqual([rc.book_balance, rc.stmt_balance, rc.bank_d, rc.in_transit, rc.diff], [805790, 813978, 8888, 700, 0]);

  // 對帳單立暫收 → 自動勾稽該列
  const s9 = ok(await acct('POST', { op: 'stmtsusp', id: unk.id, payer: '陳大華' }));
  assert.match(s9.rcv_no, /^R/);
  rc = ok(await acct('GET', { op: 'recon', bank_code: 'B001', period: rocPm }));
  assert.deepStrictEqual([rc.book_balance, rc.bank_d, rc.in_transit, rc.diff], [805790 + 8888, 0, 700, 0]);
  assert.match((await acct('POST', { op: 'reconconfirm', bank_code: 'B001', period: rocPm, stmt_balance: 1 })).data.error, /差/);
  ok(await acct('POST', { op: 'reconconfirm', bank_code: 'B001', period: rocPm }));
  assert.strictEqual(ok(await acct('GET', { op: 'reconlist', bank_code: 'B001' }))[0].adj_balance, 814678 + 0);

  // 調節表確認後，該月勾稽不可變動；取消確認後可
  st = ok(await acct('GET', { op: 'stmtlist', bank_code: 'B001', from: rocOf(first), to: rocOf(lastDay) }));
  const s120 = st.find((s) => s.amount === 120);
  assert.match((await acct('POST', { op: 'stmtunlink', id: s120.id })).data.error, /調節表已確認/);
  assert.match((await acct('POST', { op: 'bankadjcancel', ref_no: it.ref_no })).data.error, /已與對帳單勾稽/);
  ok(await acct('POST', { op: 'reconcancel', bank_code: 'B001', period: rocPm }));
  ok(await acct('POST', { op: 'stmtunlink', id: s120.id }));
  ok(await acct('POST', { op: 'stmtlink', id: s120.id, txn_ids: [it.ids[0]] }));

  // 傳票：利息、手續費、轉帳各一張
  const pv = ok(await acct('GET', { op: 'preview', from: rocOf(first), to: rocOf(lastDay) }));
  const adj = pv.vouchers.filter((v) => v.vtype === 'BANKADJ');
  assert.deepStrictEqual(adj.map((v) => v.vkind).sort(), ['收入傳票', '支出傳票', '轉帳傳票'].sort());
  const xf = adj.find((v) => v.vkind === '轉帳傳票');
  assert.deepStrictEqual(xf.lines.map((l) => [l.account_code, l.dr, l.cr]), [['1113', 0, 200000], ['1113', 200000, 0]]);
  const fee = adj.find((v) => v.vkind === '支出傳票');
  assert.deepStrictEqual(fee.lines.map((l) => [l.account_code, l.dr, l.cr]), [['1113', 0, 30], ['6122', 30, 0]]);
  ok(await acct('POST', { op: 'create', from: rocOf(first), to: rocOf(lastDay) }));
  assert.match((await acct('POST', { op: 'bankadjcancel', ref_no: it.ref_no })).data.error, /已開立傳票|已與對帳單勾稽/);
  ok(await acct('POST', { op: 'post', from: rocOf(first), to: rocOf(lastDay) }));

  // 月結檢核：調節表未確認、銀存帳（含期初 100 萬）與總帳不符 → 人工確認
  const cc = ok(await acct('GET', { op: 'closecheck', period: rocPm }));
  const bk = cc.items.find((x) => x.key === 'bank');
  assert.strictEqual(bk.status, 'na');
  assert.match(bk.detail, /未確認：B001、B002/);
  assert.match(bk.detail, /差 -1000000/);

  // 月結核對報表
  const rp = ok(await acct('GET', { op: 'bankcheck', period: rocPm }));
  const r13 = rp.recon.find((x) => x.code === '1113');
  assert.deepStrictEqual([r13.opening, r13.diff, r13.residual], [1000000, -1000000, 0]);
  assert.deepStrictEqual(r13.not_gl, []);
  assert.ok(rp.checks.every((c) => c.ok), JSON.stringify(rp.checks));
  const f1 = rp.flow.find((x) => x.bank_code === 'B001');
  assert.deepStrictEqual(f1.rows.map((r) => [r.dc, r.label, r.amount]),
    [['C', '帳戶間轉帳', 200000], ['C', '銀行手續費', 30], ['D', '立暫收', 5000 + 8888 + 700], ['D', '利息收入', 120]]);
  assert.strictEqual(rp.susp.closing, -(5000 + 8888 + 700));
  assert.strictEqual(rp.rc.find((x) => x.bank_code === 'B001').diff, 0);

  // 從月中開始對帳：期初日改為 15 日、期初餘額＝14 日帳上餘額 → 前半月的明細算在期初裡，核對仍為 0
  ok(await acct('POST', { op: 'bankacct', bank_code: 'B001', bank_name: '第一銀行 營業部', account_no: '12345678901', account_code: '1113', is_default: true, purpose: '收款',
    opening_date: rocOf(d(15)), opening_balance: 1000000 + 5000 + 120 - 30 }));
  const rp2 = ok(await acct('GET', { op: 'bankcheck', period: rocPm }));
  const r2 = rp2.recon.find((x) => x.code === '1113');
  assert.deepStrictEqual([r2.pre_opening_total, r2.residual], [5000 + 120 - 30, 0]);
  assert.strictEqual(rp2.rc.find((x) => x.bank_code === 'B001').book_balance, 805790 + 8888);
});
