/**
 * 整合測試：佣金帳款檔（住火出單寫入、收費改已收費、補建）＋佣金率版本控管（財會）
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
const acct = (method, x) => run('acct', method === 'GET' ? { method, query: x, headers } : { method, body: x, headers });
const today = db.taipeiToday();
const roc = (iso) => `${Number(iso.slice(0, 4)) - 1911}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
const plus = (n) => new Date(Date.parse(today) + n * 86400000).toISOString().slice(0, 10);
const rng = { from: roc(today), to: roc(today) };
const sql = async (s) => (await db.getPool().query(s)).rows;
const h = { 'x-api-key': 'k' };
let seq = 0;
const issue = (agent, items, paid) => fire.run('external', { method: 'POST', headers: h, body: {
  source: 'car-b2b', extRef: `X${++seq}`, insuredName: '測試', paid, payMethod: paid ? 'card' : undefined,
  agentToken: agent ? FA.ssoToken(agent) : undefined, items } });
const commitOf = async (policyNo) => (await sql(`SELECT c.*, d.insure_kind, d.calc, d.pcommit FROM ao_commit c JOIN ao_commit_dtl d ON d.commit_id = c.id WHERE rtrim(c.ipolicy1) = '${policyNo}'`))[0];

test.after(() => { db.getPool().end(); setTimeout(() => process.exit(process.exitCode || 0), 50); });

test('佣金帳款檔與佣金率版本', async () => {
  await db.getPool().query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  // 先有舊保單（佣金資料表還沒建立時出單 → 照常出單，不建佣金）
  await fire.run('init', { method: 'GET' });
  const old = await issue({ t: 'E', c: 'E00001' }, [{ kind: 'TA', premium: 2100, start: '1151210', end: '1151215' }], true);
  assert.strictEqual(old.status, 200, JSON.stringify(old.data));
  await db.getPool().query('DELETE FROM ao_commit'); // 模擬上線前出單、沒有佣金帳款
  const init = await fire.run('init', { method: 'GET' });
  assert.strictEqual(init.status, 200, JSON.stringify(init.data));
  assert.strictEqual(init.data.commission.created, 1, '補建舊保單');
  const oc = await commitOf(old.data.policies[0].policyNo);
  assert.strictEqual(oc.mcommit_nt, 315, 'TA 出單保費 2100 × 15%');
  assert.strictEqual(oc.fstatus, 'R', '已收費的補建為已收費');
  assert.strictEqual((await fire.run('init', { method: 'GET' })).data.commission.created, 0, '可重複執行');
  // 舊版（未稅保費）算出的、尚未立帳的佣金 → init 重算
  await db.getPool().query(`UPDATE ao_commit SET mpremium = 2000, mcommit = 300, mcommit_nt = 300`);
  const re = await fire.run('init', { method: 'GET' });
  assert.deepStrictEqual([re.data.commission.recalculated, re.data.commission.created], [1, 1]);
  assert.strictEqual((await commitOf(old.data.policies[0].policyNo)).mcommit_nt, 315);

  // B2C 網投：無佣金
  const c2b = await issue(null, [{ kind: 'AC', premium: 10500, start: '1151210', end: '1161210' }], true);
  assert.strictEqual(await commitOf(c2b.data.policies[0].policyNo), undefined);

  // 公司業代：強制險定額 250、任意險 15%（未稅）
  const e = await issue({ t: 'E', c: 'E00001' }, [{ kind: 'CC', premium: 1448, start: '1151210', end: '1161210' }, { kind: 'AC', premium: 27345, start: '1151210', end: '1161210' }], true);
  const [cc, ac] = e.data.policies.map((p) => p.policyNo);
  let r = await commitOf(cc);
  assert.deepStrictEqual([r.agent_type, r.mcommit_nt, r.insure_kind.trim(), r.calc, r.fstatus, r.ver_no.trim()], ['E', 250, '5122', 'F', 'R', 'V001']);
  assert.strictEqual(Number(r.mpremium), 1448, '強制險免營業稅');
  r = await commitOf(ac);
  assert.deepStrictEqual([r.mcommit_nt, r.insure_kind.trim(), Number(r.pcommit)], [4102, '5123', 0.15]);
  assert.strictEqual(Number(r.mpremium), 27345, '計佣保費＝出單保費');
  assert.ok(r.ircv.trim().startsWith('R'));

  // 保經：25%，未繳費 → 未收費
  const b = await issue({ t: 'B', c: 'BK0001' }, [{ kind: 'TA', premium: 1050, start: '1151210', end: '1151215' }], false);
  r = await commitOf(b.data.policies[0].policyNo);
  assert.deepStrictEqual([r.agent_type, r.ibroker.trim(), r.mcommit_nt, r.fstatus], ['B', 'BK0001', 263, 'N']);

  // ── 佣金率版本 ──
  let rates = (await acct('GET', { op: 'rates' })).data;
  assert.strictEqual(rates.current, 'V001');
  assert.strictEqual(rates.versions[0].rates.length, 8);
  assert.strictEqual((await acct('POST', { op: 'ratesave', ver_id: rates.versions[0].ver_id, rows: [] })).status, 409, '生效版本不能改');
  assert.strictEqual((await acct('POST', { op: 'rateoff', ver_id: rates.versions[0].ver_id })).status, 409, '已適用不能停用');

  const nv = await acct('POST', { op: 'ratenew', copy_from: rates.versions[0].ver_id, eff_date: roc(plus(-1)), note: 'BK0001 任意險 30%' });
  assert.strictEqual(nv.data.ver_no, 'V002');
  const base = rates.versions[0].rates.map((x) => ({ agent_type: x.agent_type, ibroker: x.ibroker, prefix: x.prefix, calc: x.calc, rate_pct: x.rate * 100, fixed_amt: x.fixed_amt }));
  // 欄位檢查
  assert.match((await acct('POST', { op: 'ratesave', ver_id: nv.data.ver_id, rows: [{ ...base[0], rate_pct: 120 }] })).data.error, /0～100%/);
  assert.match((await acct('POST', { op: 'ratesave', ver_id: nv.data.ver_id, rows: [base[0], base[0]] })).data.error, /重複/);
  // 少設定 → 不能生效
  await acct('POST', { op: 'ratesave', ver_id: nv.data.ver_id, rows: base.slice(1) });
  assert.match((await acct('POST', { op: 'rateon', ver_id: nv.data.ver_id })).data.error, /還缺/);
  const rows = [...base, { agent_type: 'B', ibroker: 'bk0001', prefix: 'AC', calc: 'R', rate_pct: 30, fixed_amt: 0 }];
  assert.strictEqual((await acct('POST', { op: 'ratesave', ver_id: nv.data.ver_id, rows })).status, 200);
  assert.match((await acct('POST', { op: 'rateon', ver_id: nv.data.ver_id })).data.error, /不可早於今天/, '不回溯');
  await acct('POST', { op: 'ratesave', ver_id: nv.data.ver_id, eff_date: roc(today), rows });
  const on = await acct('POST', { op: 'rateon', ver_id: nv.data.ver_id });
  assert.strictEqual(on.status, 200, JSON.stringify(on.data));
  assert.strictEqual((await acct('POST', { op: 'ratedel', ver_id: nv.data.ver_id })).status, 409, '生效不能刪');

  // 新版本：指定保經 30%、其他保經 25%；舊保單佣金不變
  const b1 = await issue({ t: 'B', c: 'BK0001' }, [{ kind: 'AC', premium: 10500, start: '1151210', end: '1161210' }], true);
  const b2 = await issue({ t: 'B', c: 'BK0002' }, [{ kind: 'AC', premium: 10500, start: '1151210', end: '1161210' }], true);
  r = await commitOf(b1.data.policies[0].policyNo);
  assert.deepStrictEqual([r.mcommit_nt, r.ver_no.trim()], [3150, 'V002']);
  assert.strictEqual((await commitOf(b2.data.policies[0].policyNo)).mcommit_nt, 2625);
  assert.strictEqual((await commitOf(ac)).mcommit_nt, 4102);

  // 未來版本可停用；草稿可刪
  const fv = await acct('POST', { op: 'ratenew', copy_from: nv.data.ver_id, eff_date: roc(plus(30)) });
  await acct('POST', { op: 'rateon', ver_id: fv.data.ver_id });
  assert.strictEqual((await acct('POST', { op: 'rateoff', ver_id: fv.data.ver_id })).status, 200);
  const dv = await acct('POST', { op: 'ratenew', eff_date: roc(plus(60)) });
  assert.strictEqual((await acct('GET', { op: 'rates' })).data.versions.find((v) => v.ver_id === dv.data.ver_id).rates.length, 0, '不複製＝空白');
  assert.strictEqual((await acct('POST', { op: 'ratedel', ver_id: dv.data.ver_id })).status, 200);
  rates = (await acct('GET', { op: 'rates' })).data;
  assert.strictEqual(rates.current, 'V002');
  assert.deepStrictEqual(rates.versions.map((v) => [v.ver_no, v.status]), [['V003', '停用'], ['V002', '生效'], ['V001', '生效']]);

  // 佣金帳款查詢
  const cm = (await acct('GET', { op: 'commits', ...rng })).data;
  assert.strictEqual(cm.rows.length, 6);
  assert.strictEqual(cm.totals.B, 263 + 3150 + 2625);
  assert.strictEqual(cm.totals.N, 263);
  assert.strictEqual(cm.rows.find((x) => x.ipolicy1 === ac).details[0].name, '佣金支出－任意汽車保險');
  assert.strictEqual((await acct('GET', { op: 'commits', ...rng, agent: 'E', kw: 'E00001' })).data.rows.length, 3);
});
