/**
 * 整合測試：理賠付款（本機 PostgreSQL 5499 埠；npm run test:db）
 * 結案立帳 → 登錄付款 → 確認付款（銀存支出）→ 支出傳票 → 作廢／取消 → 子帳、月結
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
const today = db.taipeiToday();
const rocToday = `${Number(today.slice(0, 4)) - 1911}${today.slice(5, 7)}${today.slice(8, 10)}`;
const rng = { from: rocToday, to: rocToday };
const claimSta = async (iclose) => (await db.getPool().query(`SELECT rtrim(fstl_sta) AS s FROM ao_stl_close WHERE rtrim(iclose) = '${iclose}'`)).rows[0].s;

test.after(() => { db.getPool().end(); setTimeout(() => process.exit(process.exitCode || 0), 50); });

test('理賠付款整合流程', async () => {
  await db.getPool().query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await fire.run('init', { method: 'GET' });
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200);
  const h = { 'x-api-key': 'k' };
  const e1 = await fire.run('external', { method: 'POST', headers: h, body: { source: 'car-online', extRef: 'Q1', insuredName: '王小明', paid: true, payMethod: 'card',
    items: [{ kind: 'AC', premium: 27345, start: '1151206', end: '1161206' }] } });
  const cl = await fire.run('external', { method: 'POST', headers: h, body: { type: 'claim-close', claimNo: 'C001', policyNo: e1.data.policies[0].policyNo,
    items: [{ kind: 'CC', amount: 3000 }, { kind: 'AC', amount: 12000 }] } });
  assert.strictEqual(cl.status, 200, JSON.stringify(cl.data));
  const iclose = cl.data.closeNo || cl.data.iclose;
  assert.ok(iclose, JSON.stringify(cl.data));

  // 結案傳票未過帳 → 不能付款
  await acct('POST', { op: 'create', ...rng });
  assert.strictEqual((await acct('GET', { op: 'payable' })).data.length, 0);
  assert.strictEqual((await acct('POST', { op: 'payreg', iclose, payee_name: '王小明', pay_cond: '1', amount: 100 })).status, 409);
  await acct('POST', { op: 'post', ...rng });

  let pay = (await acct('GET', { op: 'payable' })).data;
  assert.deepStrictEqual(pay.map((r) => [r.iclose, r.claim_amt, r.unpaid]), [[iclose, 15000, 15000]]);

  // 登錄付款：欄位檢查、金額上限
  assert.match((await acct('POST', { op: 'payreg', iclose, payee_name: '王小明', pay_cond: '3', amount: 10000 })).data.error, /銀行代碼/);
  assert.strictEqual((await acct('POST', { op: 'payreg', iclose, payee_name: '', pay_cond: '1', amount: 1 })).status, 400);
  assert.strictEqual((await acct('POST', { op: 'payreg', iclose, payee_name: 'x', pay_cond: '1', amount: 1.5 })).status, 400);
  const p1 = await acct('POST', { op: 'payreg', iclose, payee_name: '王小明', payee_id: 'a123456789', pay_cond: '3', payee_bank: '812', payee_account: '1234-5678-9012', amount: 10000 });
  assert.strictEqual(p1.status, 200, JSON.stringify(p1.data));
  assert.match(p1.data.pay_no, /^CP\d{11}$/);
  assert.strictEqual(p1.data.payee_account, '123456789012');
  assert.strictEqual(p1.data.payee_id, 'A123456789');
  assert.match((await acct('POST', { op: 'payreg', iclose, payee_name: '修車廠', pay_cond: '2', amount: 6000 })).data.error, /超過未付金額 5000/);
  const p2 = await acct('POST', { op: 'payreg', iclose, payee_name: '大明汽車修理廠', pay_cond: '2', amount: 5000 });
  assert.strictEqual(p2.status, 200);
  assert.strictEqual((await acct('GET', { op: 'payable' })).data.length, 0, '已全部登錄');

  // 確認付款：開票沒有支票號碼略過
  let cf = await acct('POST', { op: 'paycfm', ids: [p1.data.id, p2.data.id] });
  assert.deepStrictEqual(cf.data.paid, [p1.data.pay_no]);
  assert.match(cf.data.skipped[0].reason, /支票號碼/);
  assert.strictEqual(await claimSta(iclose), 'F', '未付清');
  assert.strictEqual((await acct('POST', { op: 'paycfm', ids: [p2.data.id], pay_date: '1991231' })).status, 400, '付款日不可晚於今天');
  cf = await acct('POST', { op: 'paycfm', ids: [p2.data.id], check_nos: { [p2.data.id]: 'AB0012345' } });
  assert.deepStrictEqual(cf.data.paid, [p2.data.pay_no]);
  assert.strictEqual(await claimSta(iclose), 'P', '付清 → 支付');
  assert.strictEqual((await acct('POST', { op: 'paycfm', ids: [p2.data.id] })).data.skipped.length, 1, '不能重複付款');

  let bank = (await acct('GET', { op: 'bank', ...rng })).data;
  // 開票（v1.13 票據管理）：立應付票據，兌現時才記銀存
  assert.deepStrictEqual(bank.rows.filter((r) => r.dc === 'C').map((r) => [r.ref_no, Number(r.amount)]), [[p1.data.pay_no, 10000]]);
  const np = (await acct('GET', { op: 'notepay', ...rng })).data;
  assert.deepStrictEqual(np.map((r) => [r.check_no, r.amount, r.src_no, r.status]), [['AB0012345', 5000, p2.data.pay_no, '已開票']]);

  // 支出傳票
  const pv = await acct('GET', { op: 'preview', ...rng });
  const pvPay = pv.data.vouchers.find((v) => v.vtype === 'PAYMENT');
  assert.strictEqual(pvPay.vkind, '支出傳票');
  assert.deepStrictEqual(pvPay.lines.map((l) => [l.account_code, l.dr, l.cr, l.ipolicy1]),
    [['2141', 10000, 0, iclose], ['2141', 5000, 0, iclose], ['1113', 0, 10000, ''], ['2101', 0, 5000, np[0].note_no]]);
  const c1 = await acct('POST', { op: 'create', ...rng });
  const vno = c1.data.created.find((v) => v.vtype === 'PAYMENT').voucher_no;
  let list = (await acct('GET', { op: 'payments', ...rng })).data;
  assert.ok(list.every((r) => r.voucher_no === vno));
  bank = (await acct('GET', { op: 'bank', ...rng })).data;
  assert.ok(bank.rows.filter((r) => r.dc === 'C').every((r) => r.voucher_no === vno), '銀存支出壓傳票號碼');
  assert.match((await acct('POST', { op: 'paycancel', id: p2.data.id, reason: 'x' })).data.error, /請先作廢或沖正/);

  // 作廢支出傳票 → 付款單、銀存支出清除傳票號碼（保留）→ 取消開票付款
  await acct('POST', { op: 'void', no: vno, reason: '支票填錯' });
  list = (await acct('GET', { op: 'payments', ...rng })).data;
  assert.ok(list.every((r) => r.voucher_no === null));
  bank = (await acct('GET', { op: 'bank', ...rng })).data;
  assert.strictEqual(bank.rows.filter((r) => r.dc === 'C').length, 1);
  assert.strictEqual((await acct('POST', { op: 'paycancel', id: p2.data.id })).status, 400, '需原因');
  const cc = await acct('POST', { op: 'paycancel', id: p2.data.id, reason: '支票填錯' });
  assert.strictEqual(cc.status, 200, JSON.stringify(cc.data));
  bank = (await acct('GET', { op: 'bank', ...rng })).data;
  assert.strictEqual(bank.rows.filter((r) => r.dc === 'C').length, 1);
  assert.strictEqual((await acct('GET', { op: 'notepay', ...rng })).data[0].status, '作廢', '取消付款 → 支票作廢');
  assert.strictEqual(await claimSta(iclose), 'F');
  pay = (await acct('GET', { op: 'payable' })).data;
  assert.strictEqual(pay[0].unpaid, 5000);

  // 重開支出傳票、過帳 → 子帳、科目餘額
  const c2 = await acct('POST', { op: 'create', ...rng });
  assert.deepStrictEqual(c2.data.created.map((v) => [v.vtype, v.total_dr ?? v.totalDr]), [['PAYMENT', 10000]]);
  await acct('POST', { op: 'post', ...rng });
  const ap = (await acct('GET', { op: 'sub', kind: 'AP' })).data;
  assert.ok(ap.reconciled);
  assert.strictEqual(ap.total, 5000);
  const tb = (await acct('GET', { op: 'trial', period: today.slice(0, 7) })).data;
  const bal = Object.fromEntries(tb.accounts.map((a) => [a.code, a.closing]));
  assert.ok(tb.totals.balanced);
  assert.strictEqual(bal['1113'], 27345 - 10000);
  assert.strictEqual(bal['2141'], -5000);
  bank = (await acct('GET', { op: 'bank', ...rng })).data;
  assert.strictEqual(bank.closing, bal['1113'], '銀存明細＝總帳');

  // 已付款未開傳票 → 不能月結
  const p3 = await acct('POST', { op: 'payreg', iclose, payee_name: '王小明', pay_cond: '1', amount: 5000 });
  await acct('POST', { op: 'paycfm', ids: [p3.data.id] });
  let close = await acct('POST', { op: 'close', ack_all: '測試確認', period: today.slice(0, 7) });
  assert.match(close.data.error, /付款 1/);
  await acct('POST', { op: 'create', ...rng });
  await acct('POST', { op: 'post', ...rng });
  { const rs = await acct('POST', { op: 'reservecreate', period: today.slice(0, 7) }); assert.strictEqual(rs.status, 200, JSON.stringify(rs.data)); await acct('POST', { op: 'post', nos: [rs.data.voucher_no] }); }
  { let pm = String(today.slice(0, 7)); if (/^\d{5}$/.test(pm)) pm = `${Number(pm.slice(0, 3)) + 1911}-${pm.slice(3)}`; { const rr = await acct('POST', { op: 'ricreate', period: pm }); if (rr.status === 200) await acct('POST', { op: 'post', nos: [rr.data.voucher_no] }); } if (Number(pm.slice(5)) % 2 === 0) { const vr = await acct('POST', { op: 'vatcreate', period: `${pm.slice(0, 5)}${String(Number(pm.slice(5)) - 1).padStart(2, '0')}` }); assert.strictEqual(vr.status, 200, JSON.stringify(vr.data)); if (vr.data.voucher_no) await acct('POST', { op: 'post', nos: [vr.data.voucher_no] }); } }
  close = await acct('POST', { op: 'close', ack_all: '測試確認', period: today.slice(0, 7) });
  assert.strictEqual(close.status, 200, JSON.stringify(close.data));
  assert.strictEqual((await acct('GET', { op: 'sub', kind: 'AP' })).data.items.length, 0, '應付賠款付清');
  assert.strictEqual(await claimSta(iclose), 'P');
  // 結帳後不能確認付款、不能取消已付款
  const p4 = await acct('POST', { op: 'payreg', iclose, payee_name: 'x', pay_cond: '1', amount: 1 });
  assert.strictEqual(p4.status, 409, '已付清');
  assert.strictEqual((await acct('POST', { op: 'paycancel', id: p3.data.id, reason: 'x' })).status, 409);
});
