/**
 * 整合測試：未滿期保費準備（全額沖回法）、強制險特別準備、月結檢查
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
const period = today.slice(0, 7);
const roc = (iso) => `${Number(iso.slice(0, 4)) - 1911}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
const plus = (iso, n) => new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);
const asof = U.monthEnd(period);
const begin = `${period}-01`;
const end = plus(begin, 365);
const h = { 'x-api-key': 'k' };
let seq = 0;
const issue = (items, paid = true) => fire.run('external', { method: 'POST', headers: h, body: {
  source: 'car-b2b', extRef: `R${++seq}`, insuredName: '測試', paid, payMethod: paid ? 'card' : undefined, agentToken: FA.ssoToken({ t: 'E', c: 'E00001' }), items } });
const rngAll = { from: roc(plus(today, -40)), to: roc(today) };

test.after(() => { db.getPool().end(); setTimeout(() => process.exit(process.exitCode || 0), 50); });

test('準備金提存', async () => {
  await db.getPool().query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await fire.run('init', { method: 'GET' });
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200);
  await issue([{ kind: 'AC', premium: 36500, start: roc(begin), end: roc(end) }]);
  await issue([{ kind: 'CC', premium: 1448, start: roc(begin), end: roc(end) }]);
  await issue([{ kind: 'TA', premium: 1000, start: roc(plus(asof, 5)), end: roc(plus(asof, 10)) }]);

  const unexp = U.days(asof, end);
  const total = 365;
  let pv = (await acct('GET', { op: 'reserve', period: roc(asof).slice(0, 5) })).data;
  const L = Object.fromEntries(pv.lines.map((l) => [l.prefix, l]));
  assert.strictEqual(L.AC.upr, Math.round((36500 * unexp) / total));
  assert.strictEqual(L.CC.upr, Math.round((1448 * unexp) / total));
  assert.strictEqual(L.TA.upr, 1000, '尚未生效全額');
  assert.strictEqual(pv.prev_total, 0, '第一次提存，沒有可收回的');
  const pure = Math.round(1060.2 * unexp / total * 100) / 100;
  assert.strictEqual(pv.spr.upr_pure, pure);
  assert.strictEqual(pv.spr.change, Math.round(1060.2 - pure - L.CC.ibnr), '滿期純保費 − IBNR 增加');
  assert.strictEqual(pv.policies.length, 3);

  // 月結前檢查：沒開準備金傳票
  await acct('POST', { op: 'create', ...rngAll });
  await acct('POST', { op: 'post', ...rngAll });
  let close = await acct('POST', { op: 'close', ack_all: '測試確認', period });
  assert.match(close.data.error, /還沒開立準備金傳票/);

  const c1 = await acct('POST', { op: 'reservecreate', period });
  assert.strictEqual(c1.status, 200, JSON.stringify(c1.data));
  assert.strictEqual((await acct('POST', { op: 'reservecreate', period })).status, 409, '每月一張');
  const v = (await acct('GET', { op: 'voucher', no: c1.data.voucher_no })).data;
  assert.deepStrictEqual([v.vdate, v.vtype, v.vkind], [asof, 'RESERVE', '轉帳傳票']);
  const lines = v.lines.map((l) => [l.account_code, Number(l.dr), Number(l.cr)]);
  assert.deepStrictEqual(lines.filter((l) => l[0] === '5203' || l[0] === '2203'), [['5203', L.AC.upr, 0], ['2203', 0, L.AC.upr]]);
  assert.deepStrictEqual(lines.filter((l) => ['5221', '2221'].includes(l[0])), [['5221', pv.spr.change, 0], ['2221', 0, pv.spr.change]]);

  // 開立後又出單 → 月結擋住，作廢重開
  await issue([{ kind: 'AC', premium: 7300, start: roc(begin), end: roc(end) }]);
  await acct('POST', { op: 'create', ...rngAll });
  await acct('POST', { op: 'post', ...rngAll });
  await acct('POST', { op: 'post', nos: [c1.data.voucher_no] });
  close = await acct('POST', { op: 'close', ack_all: '測試確認', period });
  assert.match(close.data.error, /重算結果不同/);
  pv = (await acct('GET', { op: 'reserve', period })).data;
  assert.ok(pv.changed);
  assert.strictEqual((await acct('POST', { op: 'reverse', no: c1.data.voucher_no, reason: '帳款異動' })).status, 200);
  const c2 = await acct('POST', { op: 'reservecreate', period });
  assert.strictEqual(c2.status, 200, JSON.stringify(c2.data));
  const rv = (await acct('GET', { op: 'vouchers', from: roc(today), to: roc(asof) })).data.find((x) => x.vtype === 'REVERSAL');
  await acct('POST', { op: 'post', nos: [c2.data.voucher_no, rv.voucher_no] });
  { let pm = String(period); if (/^\d{5}$/.test(pm)) pm = `${Number(pm.slice(0, 3)) + 1911}-${pm.slice(3)}`; { const rr = await acct('POST', { op: 'ricreate', period: pm }); if (rr.status === 200) await acct('POST', { op: 'post', nos: [rr.data.voucher_no] }); } if (Number(pm.slice(5)) % 2 === 0) { const vr = await acct('POST', { op: 'vatcreate', period: `${pm.slice(0, 5)}${String(Number(pm.slice(5)) - 1).padStart(2, '0')}` }); assert.strictEqual(vr.status, 200, JSON.stringify(vr.data)); if (vr.data.voucher_no) await acct('POST', { op: 'post', nos: [vr.data.voucher_no] }); } }
  close = await acct('POST', { op: 'close', ack_all: '測試確認', period });
  assert.strictEqual(close.status, 200, JSON.stringify(close.data));

  // 科目餘額：未滿期保費準備＝本月底重算數
  const tb = (await acct('GET', { op: 'trial', period })).data;
  const bal = Object.fromEntries(tb.accounts.map((a) => [a.code, a.closing]));
  const L2 = Object.fromEntries(pv.lines.map((l) => [l.prefix, l]));
  assert.strictEqual(bal['2203'], -L2.AC.upr);
  assert.strictEqual(bal['2204'], -1000);
  assert.ok(tb.totals.balanced);

  // 下月：全額收回本月、提存下月底
  const next = U.prevPeriod(period) && (() => { const [y, m] = period.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; })();
  const pn = (await acct('GET', { op: 'reserve', period: next })).data;
  const N = Object.fromEntries(pn.lines.map((l) => [l.prefix, l]));
  assert.deepStrictEqual([N.AC.prev_upr, N.TA.prev_upr, N.TA.upr], [L2.AC.upr, 1000, 0]);
  assert.strictEqual(pn.prev_period, period);
  assert.strictEqual(pn.spr.prev_balance, pv.spr.balance);
});
