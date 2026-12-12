/**
 * 整合測試（本機 PostgreSQL；需先啟動 5499 埠的測試資料庫）
 * 用住火系統建表、出單、理賠結案 → 財會系統開立、作廢、過帳、沖正、月結、科目餘額表、子帳
 * 執行：npm run test:db（FIRE_DIR 預設 ../fire-eq-quote-vercel）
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

const headers = { host: 'localhost:3000', cookie: A.sessionCookie({ t: 'E', c: 'E00001', n: '' }, { host: 'localhost' }).split(';')[0] };
const acct = (method, x) => run('acct', method === 'GET' ? { method, query: x, headers } : { method, body: x, headers });
const today = db.taipeiToday();
const rocToday = `${Number(today.slice(0, 4)) - 1911}${today.slice(5, 7)}${today.slice(8, 10)}`;
const period = today.slice(0, 7);
const rng = { from: rocToday, to: rocToday };

test.after(() => { db.getPool().end(); setTimeout(() => process.exit(process.exitCode || 0), 50); });
test('財會整合流程', async () => {
  await db.getPool().query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  assert.strictEqual((await fire.run('init', { method: 'GET' })).status, 200);
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200);
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200, '可重複執行');

  // 未登入
  assert.strictEqual((await run('acct', { method: 'GET', query: { op: 'periods' }, headers: {} })).status, 401);

  const h = { 'x-api-key': 'k' };
  const e1 = await fire.run('external', { method: 'POST', headers: h, body: { source: 'car-online', extRef: 'Q1', insuredName: '王小明', paid: true, payMethod: 'card',
    items: [{ kind: 'CC', premium: 1448, start: '1151206', end: '1161206' }, { kind: 'AC', premium: 27345, start: '1151206', end: '1161206' }] } });
  assert.strictEqual(e1.status, 200, JSON.stringify(e1.data));
  const e2 = await fire.run('external', { method: 'POST', headers: h, body: { source: 'travel', extRef: 'T1', insuredName: '李小華',
    items: [{ kind: 'TA', premium: 1050, start: '1151210', end: '1151215' }] } });
  assert.strictEqual(e2.status, 200, JSON.stringify(e2.data));
  const ta = e2.data.policies[0].policyNo;
  const cl = await fire.run('external', { method: 'POST', headers: h, body: { type: 'claim-close', claimNo: 'C001', policyNo: e1.data.policies[1].policyNo,
    items: [{ kind: 'CC', amount: 3000 }, { kind: 'AC', amount: 12000 }] } });
  assert.strictEqual(cl.status, 200, JSON.stringify(cl.data));

  // 預覽、開立
  const pv = await acct('GET', { op: 'preview', ...rng });
  assert.deepStrictEqual(pv.data.vouchers.map((v) => v.vtype).sort(), ['CLAIM', 'ISSUE', 'RECEIPT']);
  const c1 = await acct('POST', { op: 'create', ...rng });
  assert.strictEqual(c1.status, 200, JSON.stringify(c1.data));
  const byType = Object.fromEntries(c1.data.created.map((v) => [v.vtype, v.voucher_no]));
  assert.strictEqual((await acct('POST', { op: 'create', ...rng })).data.created.length, 0, '不重開');

  // 未過帳：正式餘額表是空的；含未過帳試算平衡
  let tb = await acct('GET', { op: 'trial', period });
  assert.strictEqual(tb.data.accounts.length, 0);
  assert.strictEqual(tb.data.unposted, 3);
  tb = await acct('GET', { op: 'trial', period, unposted: '1' });
  assert.ok(tb.data.totals.balanced);

  // 作廢收入傳票 → 帳款檔清除收費傳票號碼 → 再開立得到新號碼
  assert.strictEqual((await acct('POST', { op: 'void', no: byType.RECEIPT })).status, 400, '需原因');
  const vd = await acct('POST', { op: 'void', no: byType.RECEIPT, reason: '測試作廢' });
  assert.strictEqual(vd.status, 200, JSON.stringify(vd.data));
  const led = await acct('GET', { op: 'ledger' });
  assert.ok(led.data.filter((r) => r.frcvpay === 'P').every((r) => r.ircv_acc === ''));
  const bank = await acct('GET', { op: 'bank', ...rng });
  assert.ok(bank.data.rows.every((r) => r.voucher_no === null), '銀存保留、清除傳票號碼');
  const c2 = await acct('POST', { op: 'create', ...rng });
  assert.deepStrictEqual(c2.data.created.map((v) => v.vtype), ['RECEIPT']);
  const receipt2 = c2.data.created[0].voucher_no;
  assert.notStrictEqual(receipt2, byType.RECEIPT);

  // 月結前檢查：未過帳
  let close = await acct('POST', { op: 'close', ack_all: '測試確認', period: rocToday.slice(0, 5) });
  assert.strictEqual(close.status, 409);
  assert.match(close.data.error, /未過帳/);

  // 沖正只限已過帳
  assert.strictEqual((await acct('POST', { op: 'reverse', no: byType.ISSUE, reason: 'x' })).status, 409);

  // 過帳（區間）
  const ps = await acct('POST', { op: 'post', ...rng });
  assert.strictEqual(ps.data.posted.length, 3);
  assert.strictEqual((await acct('POST', { op: 'void', no: byType.ISSUE, reason: 'x' })).status, 409, '已過帳不能作廢');

  tb = await acct('GET', { op: 'trial', period });
  assert.ok(tb.data.totals.balanced);
  const bal = Object.fromEntries(tb.data.accounts.map((a) => [a.code, a.closing]));
  assert.strictEqual(bal['1151'], 1050, '應收保費只剩未繳的旅平險');
  assert.strictEqual(bal['1113'], 28793);
  assert.strictEqual(bal['2141'], -15000);
  assert.strictEqual(bal['5111'], 3000);
  assert.strictEqual(bal['5112'], 12000);

  // 子帳與總帳核對
  const ar = await acct('GET', { op: 'sub', kind: 'AR' });
  assert.ok(ar.data.reconciled);
  assert.deepStrictEqual(ar.data.items.map((r) => [r.ref, r.balance]), [[ta, 1050]]);
  const ap = await acct('GET', { op: 'sub', kind: 'AP' });
  assert.ok(ap.data.reconciled);
  assert.strictEqual(ap.data.total, 15000);
  assert.strictEqual(ap.data.items[0].iclaim, 'C001');

  // 沖正理賠傳票 → 原傳票已沖正、沖正傳票待過帳、理賠帳款可再開立
  const rv = await acct('POST', { op: 'reverse', no: byType.CLAIM, reason: '金額更正' });
  assert.strictEqual(rv.status, 200, JSON.stringify(rv.data));
  const rvv = await acct('GET', { op: 'voucher', no: rv.data.reversal_no });
  assert.strictEqual(rvv.data.vtype, 'REVERSAL');
  assert.strictEqual(rvv.data.reversal_of, byType.CLAIM);
  assert.strictEqual(rvv.data.lines.find((l) => l.account_code === '2141').dr, 15000);
  assert.strictEqual((await acct('POST', { op: 'void', no: rv.data.reversal_no, reason: 'x' })).status, 409, '沖正傳票不能作廢');
  assert.strictEqual((await acct('POST', { op: 'reverse', no: byType.CLAIM, reason: 'x' })).status, 409, '不能重複沖正');

  // 有待開立來源 → 不能月結
  await acct('POST', { op: 'post', nos: [rv.data.reversal_no] });
  close = await acct('POST', { op: 'close', ack_all: '測試確認', period });
  assert.strictEqual(close.status, 409);
  assert.match(close.data.error, /未開立傳票/);
  tb = await acct('GET', { op: 'trial', period });
  assert.strictEqual(Object.fromEntries(tb.data.accounts.map((a) => [a.code, a.closing]))['2141'], 0, '沖正後賠款歸零');

  const c3 = await acct('POST', { op: 'create', ...rng });
  assert.deepStrictEqual(c3.data.created.map((v) => v.vtype), ['CLAIM']);
  await acct('POST', { op: 'post', ...rng });

  // 月結
  { const rs = await acct('POST', { op: 'reservecreate', period: period }); assert.strictEqual(rs.status, 200, JSON.stringify(rs.data)); await acct('POST', { op: 'post', nos: [rs.data.voucher_no] }); }
  { let pm = String(period); if (/^\d{5}$/.test(pm)) pm = `${Number(pm.slice(0, 3)) + 1911}-${pm.slice(3)}`; { const rr = await acct('POST', { op: 'ricreate', period: pm }); if (rr.status === 200) await acct('POST', { op: 'post', nos: [rr.data.voucher_no] }); } if (Number(pm.slice(5)) % 2 === 0) { const vr = await acct('POST', { op: 'vatcreate', period: `${pm.slice(0, 5)}${String(Number(pm.slice(5)) - 1).padStart(2, '0')}` }); assert.strictEqual(vr.status, 200, JSON.stringify(vr.data)); if (vr.data.voucher_no) await acct('POST', { op: 'post', nos: [vr.data.voucher_no] }); } }
  close = await acct('POST', { op: 'close', ack_all: '測試確認', period: rocToday.slice(0, 5) });
  assert.strictEqual(close.status, 200, JSON.stringify(close.data));
  assert.strictEqual(close.data.dr_total, close.data.cr_total);
  assert.strictEqual((await acct('POST', { op: 'close', ack_all: '測試確認', period })).status, 409, '不能重複結帳');
  const periods = await acct('GET', { op: 'periods' });
  assert.ok(periods.data.find((p) => p.period === period).closed);

  // 結帳後：不能沖正（今天也在已結帳月份）、不能開立
  assert.strictEqual((await acct('POST', { op: 'reverse', no: byType.ISSUE, reason: 'x' })).status, 409);
  const e3 = await fire.run('external', { method: 'POST', headers: h, body: { source: 'travel', extRef: 'T2', insuredName: '張三',
    items: [{ kind: 'TA', premium: 500, start: '1151220', end: '1151222' }] } });
  assert.strictEqual(e3.status, 200);
  const c4 = await acct('POST', { op: 'create', ...rng });
  assert.strictEqual(c4.status, 409);

  // 下月的餘額表：期初＝本月期末
  const [y, m] = period.split('-').map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  const tbn = await acct('GET', { op: 'trial', period: next });
  assert.strictEqual(Object.fromEntries(tbn.data.accounts.map((a) => [a.code, a.opening]))['1151'], 1050);
  assert.ok(tbn.data.totals.balanced);

  // 其他查詢
  assert.strictEqual((await acct('GET', { op: 'suspense', ...rng })).status, 200);
  assert.strictEqual((await acct('GET', { op: 'claims', ...rng })).data.length, 1);
  assert.strictEqual((await acct('GET', { op: 'vouchers', ...rng })).data.length, 6, '立帳、收入（作廢）、理賠、收入、沖正、理賠');
});
