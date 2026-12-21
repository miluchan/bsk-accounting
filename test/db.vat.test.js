/**
 * 整合測試：營業稅（整期計算、每二個月一期）
 * 銷售額＝應稅保費（不含強制險）− 分出保費 − 自留賠款（賠款 − 攤回；不扣強制險賠款）；稅額 5%；扣除舊版出單已計提；繳納、作廢放回；雙月月結檢查
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

process.env.DATABASE_URL = 'postgres://local/test?sslmode=disable';
process.env.LEDGER_API_KEY = 'k';
const FIRE = process.env.FIRE_DIR || path.join(__dirname, '..', '..', 'fire-eq-quote-vercel');
const fire = require(path.join(FIRE, 'src', 'handlers'));
const FA = require(path.join(FIRE, 'src', 'auth'));
const { run } = require('../src/handlers');
const A = require('../src/auth');
const db = require('../src/db');
const U = require('../src/upr');

const headers = { host: 'localhost:3000', cookie: A.sessionCookie({ t: 'E', c: 'E00009', n: '' }, { host: 'localhost' }).split(';')[0] };
const acct = (method, x) => run('acct', method === 'GET' ? { method, query: x, headers } : { method, body: x, headers });
const today = db.taipeiToday();
const roc = (iso) => `${Number(iso.slice(0, 4)) - 1911}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
const plus = (iso, n) => new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);
const addM = (p, n) => { const d = new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(5, 7)) - 1 + n, 1)); return d.toISOString().slice(0, 7); };
const cur = today.slice(0, 7);
const vp = Number(cur.slice(5)) % 2 ? cur : addM(cur, -1);   // 本期（起月為單月）
const pp = addM(vp, -2);                                      // 上一期
const ppEnd = U.monthEnd(addM(pp, 1));
const h = { 'x-api-key': 'k' };
const ext = (body) => fire.run('external', { method: 'POST', headers: h, body });
let seq = 0;
const start = plus(today, 1);
const issue = (kind, premium) => ext({ source: 'car-b2b', extRef: `O${++seq}`, insuredName: '測試', paid: true, payMethod: 'card',
  agentToken: FA.ssoToken({ t: 'E', c: 'E00001' }), items: [{ kind, premium, start: roc(start), end: roc(plus(start, 365)) }] });
const sql = async (s) => (await db.getPool().query(s)).rows;

test.after(() => { db.getPool().end(); setTimeout(() => process.exit(process.exitCode || 0), 50); });

test('營業稅', async () => {
  await db.getPool().query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await fire.run('init', { method: 'GET' });
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200);
  for (const [k, p] of [['AC', 36500], ['CC', 1448], ['TA', 2000], ['TA', 3000]]) assert.strictEqual((await issue(k, p)).status, 200);
  // 上一期的出單（移到上一期第二個月 15 日）
  const moved = `${addM(pp, 1)}-15`;
  await sql(`UPDATE ao_plyedr_prem SET dplyend = '${moved}' WHERE mprem_nt = 3000`);
  const cl = await ext({ type: 'claim-close', claimNo: 'C3', policyNo: 'Q1', items: [{ kind: 'CC', amount: 3000 }, { kind: 'AC', amount: 9000 }] });
  assert.strictEqual(cl.status, 200, JSON.stringify(cl.data));

  // 出單傳票不再計提營業稅
  const rng = { from: roc(`${addM(pp, 1)}-01`), to: roc(today) };
  const c = await acct('POST', { op: 'create', ...rng });
  assert.strictEqual(c.status, 200, JSON.stringify(c.data));
  assert.strictEqual((await sql(`SELECT count(*)::int AS n FROM gl_voucher_line WHERE account_code IN ('5191', '2131')`))[0].n, 0);
  // 舊版逐張計提的營業稅（轉換前資料）：本期已計提 500
  await sql(`INSERT INTO gl_voucher (voucher_no, vdate, vtype, vkind, summary, total_dr, total_cr, status) VALUES ('VOLD1', '${today}', 'ISSUE', '轉帳傳票', '舊版', 500, 500, '已開立')`);
  await sql(`INSERT INTO gl_voucher_line (voucher_no, line_no, account_code, dr, cr) VALUES ('VOLD1', 1, '5191', 500, 0), ('VOLD1', 2, '2131', 0, 500)`);
  assert.strictEqual((await acct('POST', { op: 'post', ...rng })).status, 200);

  assert.strictEqual((await acct('GET', { op: 'vat', period: addM(vp, 1) })).status, 400, '起月要單月');

  // 上一期：保費 3000 ＋ 再保佣金 90 − 分出 600（20%）→ 銷售額 2490、稅 125；繳納、作廢放回
  let pv = (await acct('GET', { op: 'vat', period: pp })).data;
  assert.deepStrictEqual([pv.premium, pv.commission_in, pv.ceded, pv.claims, pv.sales, pv.tax, pv.booked, pv.adjust], [3000, 90, 600, 0, 2490, 125, 0, 125]);
  const v1 = await acct('POST', { op: 'vatcreate', period: pp });
  assert.strictEqual(v1.status, 200, JSON.stringify(v1.data));
  const vv1 = (await acct('GET', { op: 'voucher', no: v1.data.voucher_no })).data;
  assert.deepStrictEqual([vv1.vdate, vv1.vtype, vv1.vkind], [ppEnd, 'VAT', '轉帳傳票']);
  assert.deepStrictEqual(vv1.lines.map((l) => [l.account_code, Number(l.dr), Number(l.cr)]), [['5191', 125, 0], ['2131', 0, 125]]);
  await acct('POST', { op: 'post', nos: [v1.data.voucher_no] });
  assert.match((await acct('POST', { op: 'vatpay', period: pp, pay_date: roc(plus(ppEnd, -1)) })).data.error, /申報期結束之後/);
  let pay = await acct('POST', { op: 'vatpay', period: pp });
  assert.strictEqual(pay.status, 200, JSON.stringify(pay.data));
  assert.strictEqual((await acct('POST', { op: 'vatpay', period: pp })).status, 409, '不能重複繳');
  const pvv = (await acct('GET', { op: 'voucher', no: pay.data.voucher_no })).data;
  assert.deepStrictEqual(pvv.lines.map((l) => [l.account_code, Number(l.dr), Number(l.cr)]), [['2131', 125, 0], ['1113', 0, 125]]);
  assert.strictEqual((await sql(`SELECT count(*)::int AS n FROM ao_bank_txn WHERE voucher_no = '${pay.data.voucher_no}' AND dc = 'C' AND amount = 125`))[0].n, 1);
  assert.match((await acct('POST', { op: 'reverse', no: v1.data.voucher_no, reason: 'x' })).data.error, /已繳納/);
  assert.strictEqual((await acct('POST', { op: 'void', no: pay.data.voucher_no, reason: '重繳' })).status, 200);
  assert.strictEqual((await sql(`SELECT count(*)::int AS n FROM ao_bank_txn WHERE amount = 125`))[0].n, 0, '作廢繳稅傳票 → 銀存支出刪除');
  pay = await acct('POST', { op: 'vatpay', period: pp });
  assert.strictEqual(pay.status, 200, JSON.stringify(pay.data));
  await acct('POST', { op: 'post', nos: [pay.data.voucher_no] });

  // 本期：應稅保費 AC 36500 + TA 2000（強制險 1448 不列）；再保佣金 821+548+30+30；分出 AC 25%＋TA 20%＝9525；自留賠款＝任意險 9000 − 攤回 25% 2250
  pv = (await acct('GET', { op: 'vat', period: vp })).data;
  assert.deepStrictEqual([pv.premium, pv.exempt, pv.commission_in, pv.ceded, pv.gross_claims, pv.recovery, pv.claims, pv.sales, pv.tax, pv.booked, pv.adjust],
    [38500, 1448, 1429, 9525, 9000, 2250, 6750, 23654, 1183, 500, 683]);
  assert.deepStrictEqual(pv.claim_lines.map((x) => [x.kind, x.amount, x.deduct]), [['5111', 3000, false], ['5112', 9000, true]]);
  assert.strictEqual((await acct('POST', { op: 'vatcreate', period: pp })).status, 409, '每期一張');

  // 雙月月結：沒開營業稅傳票 → 擋
  const closeTo = (p) => acct('POST', { op: 'close', ack_all: '測試確認', period: p });
  const reserve = async (p) => { const r = await acct('POST', { op: 'reservecreate', period: p }); assert.strictEqual(r.status, 200, JSON.stringify(r.data)); await acct('POST', { op: 'post', nos: [r.data.voucher_no] }); return r.data.voucher_no; };
  for (let p = pp; p < cur; p = addM(p, 1)) {
    if (!(await sql(`SELECT 1 FROM gl_voucher WHERE to_char(vdate, 'YYYY-MM') = '${p}' AND status <> '已作廢'`)).length) continue;
    const rr = await acct('POST', { op: 'ricreate', period: p });
    if (rr.status === 200) await acct('POST', { op: 'post', nos: [rr.data.voucher_no] });
    await reserve(p);
    const r = await closeTo(p);
    assert.strictEqual(r.status, 200, `${p} ${JSON.stringify(r.data)}`);
  }
  if (cur === vp) return;   // 本月是單月：期末還沒到
  let rsNo = await reserve(cur);
  assert.match((await closeTo(cur)).data.error, /未分保/);
  const ri1 = await acct('POST', { op: 'ricreate', period: cur });
  await acct('POST', { op: 'post', nos: [ri1.data.voucher_no] });
  assert.match((await closeTo(cur)).data.error, /請先到「營業稅」/);

  const v2 = await acct('POST', { op: 'vatcreate', period: vp });
  assert.strictEqual(v2.status, 200, JSON.stringify(v2.data));
  const vv2 = (await acct('GET', { op: 'voucher', no: v2.data.voucher_no })).data;
  assert.deepStrictEqual(vv2.lines.map((l) => [l.account_code, Number(l.dr), Number(l.cr)]), [['5191', 683, 0], ['2131', 0, 683]]);
  assert.strictEqual(vv2.vdate, U.monthEnd(cur));

  // 開立後又出單 → 異動，作廢重開
  await issue('AC', 1000);
  pv = (await acct('GET', { op: 'vat', period: vp })).data;
  assert.ok(pv.changed);
  assert.strictEqual((await acct('POST', { op: 'void', no: v2.data.voucher_no, reason: '帳款異動' })).status, 200);
  const v3 = await acct('POST', { op: 'vatcreate', period: vp });
  assert.deepStrictEqual([v3.data.tax, v3.data.adjust], [1222, 722]);
  await acct('POST', { op: 'create', ...rng });
  await acct('POST', { op: 'post', ...rng });
  assert.strictEqual((await acct('POST', { op: 'void', no: rsNo, reason: '重算' })).status, 409, '準備金已過帳 → 沖正');
  const rv = await acct('POST', { op: 'reverse', no: rsNo, reason: '重算' });
  await acct('POST', { op: 'post', nos: [rv.data.reversal_no, v3.data.voucher_no] });
  const ri2 = await acct('POST', { op: 'ricreate', period: cur });
  await acct('POST', { op: 'post', nos: [ri2.data.voucher_no] });
  rsNo = await reserve(cur);
  const r = await closeTo(cur);
  assert.strictEqual(r.status, 200, JSON.stringify(r.data));

  // 科目：應付營業稅＝本期稅額（舊計提 500 ＋ 調整 722）；上一期已繳清
  const tb = (await acct('GET', { op: 'trial', period: cur })).data;
  const bal = Object.fromEntries(tb.accounts.map((a) => [a.code, a.closing]));
  assert.strictEqual(bal['2131'], -1222);
  const runs = (await acct('GET', { op: 'vats' })).data;
  assert.deepStrictEqual(runs.map((x) => [x.period, x.tax, !!x.pay_voucher_no]), [[vp, 1222, false], [pp, 125, true]]);
});
