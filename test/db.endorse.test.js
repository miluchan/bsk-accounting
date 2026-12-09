/**
 * 整合測試：批改加減費、批註、退保（日割／強制險扣固定費用）、註銷（未收費沖銷）、佣金追回、退保費、傳票、應收子帳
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

const headers = { host: 'localhost:3000', cookie: A.sessionCookie({ t: 'E', c: 'E00009', n: '' }, { host: 'localhost' }).split(';')[0] };
const fireHeaders = { host: 'localhost:3000', cookie: FA.sessionCookie({ user_type: 'E', user_code: 'E00001', user_name: '' }, { host: 'localhost' }).split(';')[0] };
const acct = (method, x) => run('acct', method === 'GET' ? { method, query: x, headers } : { method, body: x, headers });
const end = (method, x) => fire.run('endorse', method === 'GET' ? { method, query: x, headers: fireHeaders } : { method, body: x, headers: fireHeaders });
const today = db.taipeiToday();
const roc = (iso) => `${Number(iso.slice(0, 4)) - 1911}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
const plus = (iso, n) => new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);
const rng = { from: roc(plus(today, -40)), to: roc(today) };
const sql = async (s) => (await db.getPool().query(s)).rows;
const h = { 'x-api-key': 'k' };
let seq = 0;
const issue = (agent, items, paid) => fire.run('external', { method: 'POST', headers: h, body: {
  source: 'car-b2b', extRef: `N${++seq}`, insuredName: '王小明', paid, payMethod: paid ? 'card' : undefined,
  agentToken: agent ? FA.ssoToken(agent) : undefined, items } });
const begin = plus(today, -8);
const finish = plus(begin, 365);

test.after(() => { db.getPool().end(); setTimeout(() => process.exit(process.exitCode || 0), 50); });

test('批改／退保／註銷', async () => {
  await db.getPool().query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await fire.run('init', { method: 'GET' });
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200);
  const ag = { t: 'E', c: 'E00001' };
  const ac = (await issue(ag, [{ kind: 'AC', premium: 12000, start: roc(begin), end: roc(finish) }], true)).data.policies[0].policyNo;
  const cc = (await issue(ag, [{ kind: 'CC', premium: 1448, start: roc(begin), end: roc(finish) }], true)).data.policies[0].policyNo;
  const ta = (await issue(ag, [{ kind: 'TA', premium: 1000, start: roc(plus(today, 10)), end: roc(plus(today, 15)) }], false)).data.policies[0].policyNo;
  const ac2 = (await issue(ag, [{ kind: 'AC', premium: 8000, start: roc(begin), end: roc(finish) }], false)).data.policies[0].policyNo;

  // 權限、查詢
  assert.strictEqual((await fire.run('endorse', { method: 'GET', query: { search: '王小明' }, headers: {} })).status, 401);
  assert.strictEqual((await end('GET', { search: '王小明' })).data.length, 4);
  let P = (await end('GET', { policy: ac })).data;
  assert.deepStrictEqual([P.net_prem, P.pay_state, P.terminated], [12000, 'paid', null]);

  // 批註
  assert.match((await end('POST', { action: 'quote', ipolicy1: ac, etype: 'N', changes: { nassured: '王小明' } })).data.error, /沒有變更/);
  const bn = await end('POST', { action: 'create', ipolicy1: ac, etype: 'N', changes: { nassured: '王大明', aassured: '台北市信義路 1 號' }, memo: '更名' });
  assert.strictEqual(bn.data.iendorse, `${ac}-01`);
  assert.strictEqual((await sql(`SELECT nassured FROM ao_plyedr_prem WHERE rtrim(ipolicy1) = '${ac}'`))[0].nassured.trim(), '王大明');

  // 批改加費 → 待收費 → 繳費；佣金 15%
  const add = await end('POST', { action: 'create', ipolicy1: ac, etype: 'E', delta: 1200, effDate: roc(today) });
  assert.strictEqual(add.data.prem_after, 13200);
  P = (await end('GET', { policy: ac })).data;
  const addRow = P.rows.find((r) => r.iendorse === `${ac}-02`);
  assert.deepStrictEqual([addRow.ftype, addRow.frcvpay, addRow.mprem_nt], ['E', 'N', 1200]);
  assert.strictEqual(P.commissions.find((c) => c.ledger_id === addRow.id).mcommit_nt, 180);
  // 未收費時不能減費、退保
  assert.match((await end('POST', { action: 'quote', ipolicy1: ac, etype: '1', reason: 'REQUEST', effDate: roc(today) })).data.error, /請先收費/);
  assert.strictEqual((await end('POST', { action: 'pay', ledgerId: addRow.id, payCond: '3' })).status, 200);
  assert.match((await end('POST', { action: 'quote', ipolicy1: ac2, etype: 'E', delta: -500, effDate: roc(today) })).data.error, /請先收費/);
  assert.match((await end('POST', { action: 'quote', ipolicy1: ac, etype: 'E', delta: -20000, effDate: roc(today) })).data.error, /不可小於 0/);

  // 退保（要保人申請，經過 8 天 ≦ 30 → 日割）
  const total = 365;
  const q1 = (await end('POST', { action: 'quote', ipolicy1: ac, etype: '1', reason: 'REQUEST', effDate: roc(today) })).data;
  const refundAc = Math.round((13200 * (total - 8)) / total);
  assert.deepStrictEqual([q1.method, q1.delta], ['PRORATA', -refundAc]);
  await end('POST', { action: 'create', ipolicy1: ac, etype: '1', reason: 'REQUEST', effDate: roc(today) });
  P = (await end('GET', { policy: ac })).data;
  assert.strictEqual(P.terminated, '1');
  const rfRow = P.rows.find((r) => r.ftype === '1');
  assert.deepStrictEqual([rfRow.frcvpay, rfRow.mprem_nt], ['F', -refundAc]);
  assert.strictEqual(P.commissions.find((c) => c.ledger_id === rfRow.id).mcommit_nt, Math.round(-refundAc * 0.15), '佣金依退費比例追回');
  assert.match((await end('POST', { action: 'quote', ipolicy1: ac, etype: 'E', delta: 100, effDate: roc(today) })).data.error, /不能再批改/);

  // 強制險報廢：扣固定費用 387.80 後日割；佣金定額 250 依比例追回
  await end('POST', { action: 'create', ipolicy1: cc, etype: '1', reason: 'SCRAP', effDate: roc(today) });
  const refundCc = Math.round(((1448 - 387.8) * (total - 8)) / total);
  P = (await end('GET', { policy: cc })).data;
  const ccRow = P.rows.find((r) => r.ftype === '1');
  assert.strictEqual(ccRow.mprem_nt, -refundCc);
  assert.strictEqual(P.commissions.find((c) => c.ledger_id === ccRow.id).mcommit_nt, Math.round((250 * -refundCc) / 1448));

  // 旅平險：生效前退保 → 全額；註銷（未收費）→ 沖銷
  const q2 = (await end('POST', { action: 'quote', ipolicy1: ta, etype: '5', reason: 'DUP' })).data;
  assert.deepStrictEqual([q2.delta, q2.settle], [-1000, 'X']);
  await end('POST', { action: 'create', ipolicy1: ta, etype: '5', reason: 'DUP' });
  P = (await end('GET', { policy: ta })).data;
  assert.deepStrictEqual(P.rows.map((r) => [r.mprem_nt, r.frcvpay]), [[1000, 'X'], [-1000, 'X']]);
  assert.strictEqual(P.net_prem, 0);

  // ── 財會：出單立帳（含批單）、收費、佣金 ──
  const pv = (await acct('GET', { op: 'preview', ...rng })).data;
  const iss = pv.vouchers.filter((v) => v.vtype === 'ISSUE');
  const lines = iss.flatMap((v) => v.lines);
  const arOf = (pol) => lines.filter((l) => l.account_code === '1151' && l.ipolicy1 === pol).map((l) => l.dr - l.cr);
  assert.deepStrictEqual(arOf(ac), [12000, 1200, -refundAc]);
  assert.deepStrictEqual(arOf(ta), [1000, -1000]);
  for (const v of pv.vouchers) assert.strictEqual(v.totalDr, v.totalCr, `${v.vtype} 借貸平衡`);
  await acct('POST', { op: 'create', ...rng });
  await acct('POST', { op: 'post', ...rng });

  let ar = (await acct('GET', { op: 'sub', kind: 'AR' })).data;
  assert.ok(ar.reconciled);
  const bal = Object.fromEntries(ar.items.map((x) => [x.ref, x.balance]));
  assert.deepStrictEqual([bal[ac], bal[cc], bal[ta], bal[ac2]], [-refundAc, -refundCc, undefined, 8000], '退費前應收為貸方餘額');

  // ── 退保費 ──
  const rf = (await acct('GET', { op: 'refundable' })).data;
  assert.deepStrictEqual(rf.rows.map((x) => [x.ipolicy1, x.amount]).sort(), [[ac, refundAc], [cc, refundCc]].sort());
  const acLedger = rf.rows.find((x) => x.ipolicy1 === ac);
  assert.match((await acct('POST', { op: 'refund', ledger_id: acLedger.id, payee_name: '王大明', pay_cond: '3', payee_bank: '812' })).data.error, /匯款/);
  let r1 = await acct('POST', { op: 'refund', ledger_id: acLedger.id, payee_name: '王大明', pay_cond: '3', payee_bank: '8120012', payee_account: '123456789012' });
  assert.strictEqual(r1.status, 200, JSON.stringify(r1.data));
  assert.match(r1.data.refund_no, /^F\d{11}$/);
  assert.strictEqual((await sql(`SELECT fstatus FROM ao_commit WHERE ledger_id = ${acLedger.id}`))[0].fstatus, 'R', '追回佣金改可付（下期扣回）');
  assert.strictEqual((await acct('POST', { op: 'refundcancel', id: r1.data.id, reason: '帳號錯' })).status, 200);
  assert.strictEqual((await sql(`SELECT rtrim(frcvpay) AS f FROM ao_plyedr_prem WHERE id = ${acLedger.id}`))[0].f, 'F');
  r1 = await acct('POST', { op: 'refund', ledger_id: acLedger.id, payee_name: '王大明', pay_cond: '3', payee_bank: '8120012', payee_account: '123456789013' });
  assert.match((await acct('POST', { op: 'refund', ledger_id: acLedger.id, payee_name: 'x', pay_cond: '1' })).data.error, /不是待退費/);

  const pv2 = (await acct('GET', { op: 'preview', ...rng })).data;
  assert.deepStrictEqual(pv2.vouchers.map((v) => v.vtype).sort(), ['COMMIT', 'REFUND'].sort().filter((x) => pv2.vouchers.some((v) => v.vtype === x)));
  const rv = pv2.vouchers.find((v) => v.vtype === 'REFUND');
  assert.deepStrictEqual(rv.lines.map((l) => [l.account_code, l.dr, l.cr, l.ipolicy1]), [['1151', refundAc, 0, ac], ['1113', 0, refundAc, '']]);
  assert.ok(!pv2.vouchers.some((v) => v.vtype === 'RECEIPT'), '退費不會被當成收費');
  await acct('POST', { op: 'create', ...rng });
  assert.match((await acct('POST', { op: 'refundcancel', id: r1.data.id, reason: 'x' })).data.error, /請先作廢或沖正/);
  await acct('POST', { op: 'post', ...rng });
  ar = (await acct('GET', { op: 'sub', kind: 'AR' })).data;
  assert.ok(ar.reconciled);
  assert.strictEqual(ar.items.find((x) => x.ref === ac), undefined, '退費後應收歸零');
  const tb = (await acct('GET', { op: 'trial', period: today.slice(0, 7) })).data;
  assert.ok(tb.totals.balanced);
  const refunds = (await acct('GET', { op: 'refunds', ...rng })).data;
  assert.deepStrictEqual(refunds.map((x) => x.status), ['已退費', '已作廢']);
});
