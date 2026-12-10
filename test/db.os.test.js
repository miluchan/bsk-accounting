/**
 * 整合測試：未決賠款檔（預估確立、調整、註銷、結案）＋賠款準備（已報未付、IBNR）＋強制險特別準備的已發生賠款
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
const ext = (body) => fire.run('external', { method: 'POST', headers: h, body });
let seq = 0;
const issue = (items) => ext({ source: 'car-b2b', extRef: `O${++seq}`, insuredName: '測試', paid: true, payMethod: 'card', agentToken: FA.ssoToken({ t: 'E', c: 'E00001' }), items });
const reserve = (claimNo, cc, ac, extra = {}) => ext({ type: 'claim-reserve', claimNo, policyNo: 'Q1', description: 'ABC-123', reportDate: today,
  items: [{ kind: 'CC', amount: cc }, { kind: 'AC', amount: ac }], ...extra });
const sql = async (s) => (await db.getPool().query(s)).rows;

test.after(() => { db.getPool().end(); setTimeout(() => process.exit(process.exitCode || 0), 50); });

test('未決賠款準備', async () => {
  await db.getPool().query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await fire.run('init', { method: 'GET' });
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200);
  await issue([{ kind: 'AC', premium: 36500, start: roc(begin), end: roc(end) }]);
  await issue([{ kind: 'CC', premium: 1448, start: roc(begin), end: roc(end) }]);

  // 預估確立、調整、沒有異動、註銷、結案
  let r = await reserve('C1', 20000, 50000);
  assert.deepStrictEqual([r.status, r.data.changed], [200, 2]);
  r = await reserve('C1', 20000, 60000);
  assert.strictEqual(r.data.changed, 1);
  assert.strictEqual((await reserve('C1', 20000, 60000)).data.changed, 0);
  await reserve('C2', 5000, 0);
  r = await ext({ type: 'claim-reserve', claimNo: 'C2', void: true });
  assert.deepStrictEqual(r.data.reserves, [{ kind: 'CC', amount: 0, status: '已註銷' }]);
  await reserve('C3', 0, 8000);
  const cl = await ext({ type: 'claim-close', claimNo: 'C3', policyNo: 'Q1', items: [{ kind: 'AC', amount: 9000 }] });
  assert.strictEqual(cl.status, 200, JSON.stringify(cl.data));
  assert.deepStrictEqual((await sql(`SELECT rtrim(status) AS s, mest FROM ao_claim_reserve WHERE iclaim = 'C3'`)).map((x) => [x.s, Number(x.mest)]), [['已結案', 0]]);
  assert.match((await reserve('C3', 0, 100)).data.error, /已結案/);
  assert.strictEqual((await ext({ type: 'claim-reserve', claimNo: 'C9', items: [{ kind: 'XX', amount: 1 }] })).status, 400);
  assert.strictEqual((await sql(`SELECT count(*)::int AS n FROM ao_claim_reserve_log`))[0].n, 7);

  // 準備金計算
  const pv = (await acct('GET', { op: 'reserve', period })).data;
  const L = Object.fromEntries(pv.lines.map((l) => [l.prefix, l]));
  const unexp = U.days(asof, end);
  const acUpr = Math.round((36500 * unexp) / 365);
  const ccUpr = Math.round((1448 * unexp) / 365);
  assert.deepStrictEqual([L.CC.os, L.AC.os, L.PF.os], [20000, 60000, 0]);
  assert.strictEqual(L.AC.earned, 36500 - acUpr);
  assert.strictEqual(L.AC.ibnr, Math.round((36500 - acUpr) * 0.05));
  assert.strictEqual(L.CC.ibnr, Math.round((1448 - ccUpr) * 0.05));
  assert.strictEqual(pv.os_total, 80000 + L.AC.ibnr + L.CC.ibnr);
  assert.deepStrictEqual(pv.claims_os.map((x) => [x.iclaim, x.kind, x.amount]), [['C1', 'AC', 60000], ['C1', 'CC', 20000]]);
  assert.strictEqual(pv.spr.claims, 20000 + L.CC.ibnr, '強制險已發生賠款＝已決 0＋未決增加＋IBNR 增加');
  assert.strictEqual(pv.spr.change, Math.round(pv.spr.earned - pv.spr.claims));

  // 傳票
  const c1 = await acct('POST', { op: 'reservecreate', period });
  assert.strictEqual(c1.status, 200, JSON.stringify(c1.data));
  const v = (await acct('GET', { op: 'voucher', no: c1.data.voucher_no })).data;
  const ln = v.lines.map((l) => [l.account_code, Number(l.dr), Number(l.cr)]);
  assert.deepStrictEqual(ln.filter((l) => ['5233', '2233'].includes(l[0])), [['5233', 60000, 0], ['2233', 0, 60000], ['5233', L.AC.ibnr, 0], ['2233', 0, L.AC.ibnr]]);
  assert.strictEqual(Number(v.total_dr), Number(v.total_cr));

  // 開立後又調整預估 → 重算不同
  await reserve('C1', 20000, 65000);
  const pv2 = (await acct('GET', { op: 'reserve', period })).data;
  assert.ok(pv2.changed);
  await acct('POST', { op: 'void', no: c1.data.voucher_no, reason: '預估調整' });
  const c2 = await acct('POST', { op: 'reservecreate', period });
  assert.strictEqual(c2.status, 200);
  const pv3 = (await acct('GET', { op: 'reserve', period })).data;
  assert.ok(!pv3.changed);
  assert.strictEqual(pv3.lines.find((l) => l.prefix === 'AC').os, 65000);

  // 下月：全額收回已報＋IBNR
  const [y, m] = period.split('-').map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  const pn = (await acct('GET', { op: 'reserve', period: next })).data;
  const N = Object.fromEntries(pn.lines.map((l) => [l.prefix, l]));
  assert.deepStrictEqual([N.AC.prev_os, N.AC.prev_ibnr, N.CC.prev_os], [65000, L.AC.ibnr, 20000]);
});
