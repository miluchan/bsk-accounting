/**
 * 整合測試：票據管理（本機 PostgreSQL 5499 埠；npm run test:db）
 * 支票簿 → 收票（立暫收、自動沖銷）→ 託收 → 兌現；退票（未開傳票 → 暫收作廢；已開傳票 → 退票傳票）
 * 其他開票 → 寄出 → 對帳單勾選兌現 → 傳票；票號重複、作廢空白支票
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

const headers = { host: 'localhost:3000', cookie: A.sessionCookie({ t: 'E', c: 'E00002', n: '' }, { host: 'localhost' }).split(';')[0] };
const acct = (method, x) => run('acct', method === 'GET' ? { method, query: x, headers } : { method, body: x, headers });
const ok = (r) => { assert.strictEqual(r.status, 200, JSON.stringify(r.data)); return r.data; };
const today = db.taipeiToday();
const rocT = `${Number(today.slice(0, 4)) - 1911}${today.slice(5, 7)}${today.slice(8, 10)}`;
const rng = { from: rocT, to: rocT };
const sql = async (s, p) => (await db.getPool().query(s, p)).rows;

test.after(() => { db.getPool().end(); setTimeout(() => process.exit(process.exitCode || 0), 50); });

test('票據管理整合流程', async () => {
  await db.getPool().query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await fire.run('init', { method: 'GET' });
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200);
  const issue = async (extRef, premium) => {
    const r = await fire.run('external', { method: 'POST', headers: { 'x-api-key': 'k' }, body: { source: 'car-online', extRef, insuredName: `客戶${extRef}`, paid: false,
      items: [{ kind: 'AC', premium, start: '1151206', end: '1161206' }] } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    return r.data.policies[0].policyNo;
  };
  const pN = await issue('QN', 6000);

  // 支票簿
  ok(await acct('POST', { op: 'checkbook', bank_code: 'B001', first: 'AB0000001', last: 'AB0000050' }));
  assert.match((await acct('POST', { op: 'checkbook', bank_code: 'B001', first: 'AB0000040', last: 'AB0000060' })).data.error, /重疊/);
  assert.match((await acct('POST', { op: 'checkbook', bank_code: 'B001', first: 'AB001', last: 'AB0000060' })).data.error, /位數/);
  assert.strictEqual(ok(await acct('GET', { op: 'nextcheck', bank_code: 'B001' })).check_no, 'AB0000001');

  // 暫收管理不能直接立支票暫收
  assert.match((await acct('POST', { op: 'suspreg', src_type: '6', amount: 100, payer: 'x' })).data.error, /票據管理/);

  // 收票：比對鍵相符 → 自動沖銷；不記銀存
  const n1 = ok(await acct('POST', { op: 'noterecv', check_no: 'kk1234567', payer_bank: '台銀 城中', drawer: '客戶QN', amount: 6000, match_key: 'QN', due_date: rocT }));
  assert.strictEqual(n1.matched, true);
  assert.strictEqual((await sql(`SELECT rtrim(frcvpay) AS f FROM ao_plyedr_prem WHERE rtrim(ipolicy1) = $1`, [pN]))[0].f, 'P');
  assert.match((await acct('POST', { op: 'noterecv', check_no: 'KK1234567', payer_bank: '台銀 城中', drawer: 'x', amount: 1 })).data.error, /已登錄/);
  const n2 = ok(await acct('POST', { op: 'noterecv', check_no: 'MM7654321', payer_bank: '一銀', drawer: '某公司', amount: 3000 }));
  assert.strictEqual(n2.matched, false);
  assert.strictEqual((await sql(`SELECT count(*)::int AS n FROM ao_bank_txn`))[0].n, 0, '收票不記銀存');
  let rl = ok(await acct('GET', { op: 'noterecvlist', ...rng }));
  const r1 = rl.find((x) => x.check_no === 'KK1234567'); const r2 = rl.find((x) => x.check_no === 'MM7654321');

  // 退票（立暫收傳票未開）→ 暫收作廢；取消退票 → 恢復
  ok(await acct('POST', { op: 'notebounce', id: r2.id, reason: '存款不足' }));
  assert.strictEqual((await sql('SELECT status FROM ao_prem_suspense WHERE id = $1', [n2.id]))[0].status.trim(), '作廢');
  ok(await acct('POST', { op: 'noteunbounce', id: r2.id }));
  assert.strictEqual((await sql('SELECT status FROM ao_prem_suspense WHERE id = $1', [n2.id]))[0].status.trim(), '未沖銷');

  // 已沖銷的支票不能直接退票
  assert.match((await acct('POST', { op: 'notebounce', id: r1.id, reason: 'x' })).data.error, /先到「暫收管理」取消沖銷/);

  // 託收 → 兌現（記銀存存入）
  ok(await acct('POST', { op: 'notedeposit', id: r1.id, bank_code: 'B001' }));
  ok(await acct('POST', { op: 'noteclear', kind: 'R', id: r1.id }));
  const [bt] = await sql(`SELECT dc, amount, src_type FROM ao_bank_txn WHERE ref_no = $1`, [r1.note_no]);
  assert.deepStrictEqual([bt.dc, Number(bt.amount), bt.src_type.trim()], ['D', 6000, 'NRCLR']);

  // 其他開票：票號檢查
  const base = { op: 'noteissue', bank_code: 'B001', payee: '大明文具行', amount: 2500, contra_code: '2111', memo: '文具' };
  assert.match((await acct('POST', { ...base, check_no: 'ZZ0000001' })).data.error, /不在帳戶 B001 的支票簿內/);
  assert.match((await acct('POST', { ...base, contra_code: '1151', check_no: 'AB0000001' })).data.error, /明細子帳/);
  const i1 = ok(await acct('POST', { ...base, check_no: 'AB0000001' }));
  assert.match((await acct('POST', { ...base, check_no: 'AB0000001' })).data.error, /已開立/);
  ok(await acct('POST', { op: 'checkvoid', bank_code: 'B001', check_no: 'AB0000002', reason: '填錯撕毀' }));
  assert.strictEqual(ok(await acct('GET', { op: 'nextcheck', bank_code: 'B001' })).check_no, 'AB0000003');
  assert.deepStrictEqual(ok(await acct('GET', { op: 'checkbooks' })).map((b) => [b.used, b.left]), [[2, 48]]);
  let pl = ok(await acct('GET', { op: 'notepay', ...rng }));
  ok(await acct('POST', { op: 'notemail', id: pl[0].id, note: '掛號' }));

  // 傳票：立暫收（借 應收票據，子帳＝收票單號）、兌現、開票
  const pv = ok(await acct('GET', { op: 'preview', ...rng }));
  const sin = pv.vouchers.find((v) => v.vtype === 'SUSPIN');
  assert.deepStrictEqual(sin.lines.filter((l) => l.dr).map((l) => [l.account_code, l.dr, l.ipolicy1]), [['1131', 6000, r1.note_no], ['1131', 3000, r2.note_no]]);
  const clr = pv.vouchers.find((v) => v.vtype === 'NRCLR');
  assert.deepStrictEqual(clr.lines.map((l) => [l.account_code, l.dr, l.cr]), [['1113', 6000, 0], ['1131', 0, 6000]]);
  const npi = pv.vouchers.find((v) => v.vtype === 'NPISSUE');
  assert.deepStrictEqual(npi.lines.map((l) => [l.account_code, l.dr, l.cr, l.ipolicy1]), [['2111', 2500, 0, ''], ['2101', 0, 2500, i1.note_no]]);
  ok(await acct('POST', { op: 'create', ...rng }));
  assert.match((await acct('POST', { op: 'notecancel', id: pl[0].id, reason: 'x' })).data.error, /開票傳票.*已開立/);

  // 立暫收傳票已開 → 退票開退票傳票（借 暫收保費／貸 應收票據）
  ok(await acct('POST', { op: 'notebounce', id: r2.id, reason: '存款不足' }));
  assert.strictEqual((await sql('SELECT status FROM ao_prem_suspense WHERE id = $1', [n2.id]))[0].status.trim(), '退票');

  // 對帳單提出 2500 → 勾選票據兌現
  ok(await acct('POST', { op: 'bankacct', bank_code: 'B001', bank_name: '第一銀行', account_no: '1', account_code: '1113', is_default: true, purpose: '收款' }));
  ok(await acct('POST', { op: 'stmtimport', bank_code: 'B001', text: `日期,摘要,存入,提出,餘額,備註\n${rocT},票據交換,,2500,,AB0000001` }));
  const st = ok(await acct('GET', { op: 'stmtlist', bank_code: 'B001', ...rng }));
  const cand = ok(await acct('GET', { op: 'notecand', stmt_id: st[0].id }));
  assert.deepStrictEqual([cand.kind, cand.rows.map((r) => r.check_no)], ['P', ['AB0000001']]);
  ok(await acct('POST', { op: 'noteclear', kind: 'P', id: cand.rows[0].id, stmt_id: st[0].id }));
  assert.strictEqual(ok(await acct('GET', { op: 'stmtlist', bank_code: 'B001', ...rng }))[0].status, '已勾稽');

  const pv2 = ok(await acct('GET', { op: 'preview', ...rng }));
  assert.deepStrictEqual(pv2.vouchers.map((v) => v.vtype).sort(), ['NPCLR', 'NRBNC']);
  const bnc = pv2.vouchers.find((v) => v.vtype === 'NRBNC');
  assert.deepStrictEqual(bnc.lines.map((l) => [l.account_code, l.dr, l.cr]), [['2183', 3000, 0], ['1131', 0, 3000]]);
  ok(await acct('POST', { op: 'create', ...rng }));
  ok(await acct('POST', { op: 'post', ...rng }));

  // 應收票據、應付票據、暫收（支票部分）都已結清
  const tb = ok(await acct('GET', { op: 'trial', period: rocT.slice(0, 5) }));
  const bal = (code) => { const r = tb.accounts.find((x) => x.code.trim() === code); return r ? Number(r.closing) : 0; };
  assert.deepStrictEqual([bal('1131'), bal('2101'), bal('2183')], [0, 0, 0]);
  assert.strictEqual(bal('1113'), 6000 - 2500);

  // 已開兌現傳票不能取消兌現
  assert.match((await acct('POST', { op: 'noteunclear', kind: 'R', id: r1.id })).data.error, /請先作廢或沖正/);
});
