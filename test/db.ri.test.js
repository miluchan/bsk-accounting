/**
 * 整合測試：再保（比例性再保分出）
 * 預設合約、補提、批減、攤回賠款、強制險不分出、合約版本、作廢放回、季帳單結算、再保往來子帳、營業稅連動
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
const plus = (iso, n) => new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);
const cur = today.slice(0, 7);
const ext = (body) => fire.run('external', { method: 'POST', headers: { 'x-api-key': 'k' }, body });
let seq = 0;
const issue = (kind, premium) => ext({ source: 'car-b2b', extRef: `R${++seq}`, insuredName: '測試', paid: true, payMethod: 'card',
  agentToken: FA.ssoToken({ t: 'E', c: 'E00001' }), items: [{ kind, premium, start: roc(plus(today, 1)), end: roc(plus(today, 366)) }] });
const sql = async (s) => (await db.getPool().query(s)).rows;
const sum = (lines, code, k) => lines.filter((l) => l.account_code === code).reduce((t, l) => t + Number(l[k]), 0);

test.after(() => { db.getPool().end(); setTimeout(() => process.exit(process.exitCode || 0), 50); });

test('再保分出', async () => {
  await db.getPool().query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await fire.run('init', { method: 'GET' });
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200);
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200, 'init 可重複執行、不重複建立預設合約');

  const tr = (await acct('GET', { op: 'treaties' })).data;
  assert.deepStrictEqual(tr.map((t) => [t.prefix, t.eff_from, t.ceded, t.comm_rate]),
    [['AC', '2026-01-01', 0.25, 0.15], ['PF', '2026-01-01', 0.2, 0.15], ['TA', '2026-01-01', 0.2, 0.15]]);
  assert.deepStrictEqual(tr[0].shares.map((x) => [x.reinsurer, x.share]), [['R001', 0.15], ['R002', 0.1]]);

  for (const [k, p] of [['AC', 10000], ['TA', 2000], ['CC', 1448], ['TA', 5000]]) assert.strictEqual((await issue(k, p)).status, 200);
  const pol = async (amt) => (await sql(`SELECT rtrim(ipolicy1) AS p FROM ao_plyedr_prem WHERE mprem_nt = ${amt} AND ftype = 'P'`))[0].p;
  const ac = await pol(10000);
  await sql(`UPDATE ao_plyedr_prem SET dplyend = '2026-02-10' WHERE ipolicy1 = '${ac}'`);          // 年初出單：補提
  await sql(`UPDATE ao_plyedr_prem SET dplyend = '2025-12-20' WHERE mprem_nt = 5000`);             // 合約生效前：不分出
  // 批減（原保單 2/10 出單 → 適用 AC 合約）
  await sql(`INSERT INTO ao_plyedr_prem (ipolicy1, iendorse, ftype, dplyend, mprem_nt) VALUES ('${ac}', 'E${ac}', 'E', '${today}', -2000)`);
  const cl = await ext({ type: 'claim-close', claimNo: 'C9', policyNo: ac, items: [{ kind: 'AC', amount: 8000 }, { kind: 'CC', amount: 3000 }] });
  assert.strictEqual(cl.status, 200, JSON.stringify(cl.data));

  const pv = (await acct('GET', { op: 'ri', period: roc(today).slice(0, 5) })).data;
  assert.deepStrictEqual(pv.months, ['2026-02', cur]);
  assert.deepStrictEqual([pv.count, pv.totals.premium, pv.totals.commission, pv.totals.recovery], [4, 2400, 360, 2000]);
  assert.deepStrictEqual(pv.groups.map((g) => [g.prefix, g.reinsurer, g.premium, g.commission, g.recovery]),
    [['AC', 'R001', 1200, 180, 1200], ['AC', 'R002', 800, 120, 800], ['TA', 'R001', 200, 30, 0], ['TA', 'R002', 200, 30, 0]]);

  // 合約已用不能改 → 開傳票後才會被用；先開傳票
  let c = await acct('POST', { op: 'ricreate', period: roc(today).slice(0, 5) });
  assert.strictEqual(c.status, 200, JSON.stringify(c.data));
  let v = (await acct('GET', { op: 'voucher', no: c.data.voucher_no })).data;
  assert.deepStrictEqual([v.vtype, v.vkind, v.vdate.slice(0, 7)], ['RI', '轉帳傳票', cur]);
  assert.match(v.summary, /補提/);
  assert.strictEqual(sum(v.lines, '5302', 'dr'), 2000);
  assert.strictEqual(sum(v.lines, '5303', 'dr'), 400);
  assert.strictEqual(sum(v.lines, '2161', 'cr'), 2400);
  assert.strictEqual(sum(v.lines, '4301', 'cr'), 360);
  assert.strictEqual(sum(v.lines, '4312', 'cr'), 2000);
  assert.strictEqual(sum(v.lines, '1161', 'dr'), 2360);
  assert.strictEqual(v.lines.reduce((t, l) => t + Number(l.dr), 0), v.lines.reduce((t, l) => t + Number(l.cr), 0));
  assert.deepStrictEqual(v.lines.filter((l) => l.account_code === '2161').map((l) => [l.ipolicy1, Number(l.cr)]), [['R001', 1200], ['R002', 800], ['R001', 200], ['R002', 200]]);
  assert.strictEqual((await acct('POST', { op: 'ricreate', period: roc(today).slice(0, 5) })).status, 409, '沒有待分保');

  const acT = tr[0];
  assert.match((await acct('POST', { op: 'treatysave', id: acT.id, prefix: 'AC', eff_from: '1150101', comm_rate: 0.2, shares: acT.shares })).data.error, /新增一版/);
  assert.strictEqual((await acct('POST', { op: 'treatysave', prefix: 'AC', eff_from: '1151215', comm_rate: 0.2, shares: [{ reinsurer: 'R001', share: 0.6 }, { reinsurer: 'R002', share: 0.5 }] })).status, 400, '合計超過 100%');
  const nv = await acct('POST', { op: 'treatysave', prefix: 'AC', eff_from: roc(plus(today, 4)), comm_rate: 0.2, note: '新版', shares: [{ reinsurer: 'R001', share: 0.2 }] });
  assert.strictEqual(nv.status, 200, JSON.stringify(nv.data));
  assert.strictEqual((await issue('AC', 4000)).status, 200);
  await sql(`UPDATE ao_plyedr_prem SET dplyend = '${plus(today, 5)}' WHERE mprem_nt = 4000`);
  const pv2 = (await acct('GET', { op: 'ri', period: roc(today).slice(0, 5) })).data;
  assert.deepStrictEqual(pv2.groups.map((g) => [g.prefix, g.reinsurer, g.premium, g.commission]), [['AC', 'R001', 800, 160]], '新版合約：R001 20%、佣金 20%');

  // 作廢再保傳票 → 分保明細放回待分保
  assert.strictEqual((await acct('POST', { op: 'void', no: c.data.voucher_no, reason: '重開' })).status, 200);
  assert.strictEqual((await sql('SELECT count(*)::int AS n FROM ri_cession'))[0].n, 0);
  c = await acct('POST', { op: 'ricreate', period: roc(today).slice(0, 5) });
  assert.deepStrictEqual([c.data.sources, c.data.premium, c.data.commission, c.data.recovery], [5, 3200, 520, 2000]);
  await acct('POST', { op: 'post', nos: [c.data.voucher_no] });

  // 營業稅：本期分出保費、攤回賠款
  const vp = Number(cur.slice(5)) % 2 ? cur : `${cur.slice(0, 5)}${String(Number(cur.slice(5)) - 1).padStart(2, '0')}`;
  const vat = (await acct('GET', { op: 'vat', period: vp })).data;
  assert.deepStrictEqual([vat.ceded, vat.gross_claims, vat.recovery, vat.claims], [400 - 500 + 800, 8000, 2000, 6000]);

  // 季帳單：2026Q1（2/10 出單的 AC）
  const sp = (await acct('GET', { op: 'ristmtpreview', quarter: '2026Q1' })).data;
  assert.deepStrictEqual(sp.rows.map((r) => [r.reinsurer, r.premium, r.commission, r.recovery, r.balance]), [['R001', 1500, 225, 0, 1275], ['R002', 1000, 150, 0, 850]]);
  const qNow = `${cur.slice(0, 4)}Q${Math.ceil(Number(cur.slice(5)) / 3)}`;
  assert.match((await acct('POST', { op: 'ristmtcreate', quarter: qNow })).data.error, /還沒結束/);
  const sc = await acct('POST', { op: 'ristmtcreate', quarter: '2026Q1' });
  assert.strictEqual(sc.status, 200, JSON.stringify(sc.data));
  assert.deepStrictEqual(sc.data.stmts.map((x) => [x.stmt_no, x.balance]), [['RS2026Q1R001', 1275], ['RS2026Q1R002', 850]]);
  assert.match((await acct('POST', { op: 'reverse', no: c.data.voucher_no, reason: 'x' })).data.error, /已出再保帳單/);
  const [s1, s2] = sc.data.stmts;
  const det = (await acct('GET', { op: 'ristmt', id: s1.id })).data;
  assert.deepStrictEqual(det.lines.map((l) => [l.src_type, l.ipolicy1, l.premium, l.commission]), [['P', ac, 1500, 225]]);

  await sql(`UPDATE gl_voucher SET status = '已開立' WHERE voucher_no = '${c.data.voucher_no}'`);
  assert.match((await acct('POST', { op: 'ristmtsettle', id: s1.id })).data.error, /尚未過帳/);
  await sql(`UPDATE gl_voucher SET status = '已過帳' WHERE voucher_no = '${c.data.voucher_no}'`);
  let st = await acct('POST', { op: 'ristmtsettle', id: s1.id });
  assert.strictEqual(st.status, 200, JSON.stringify(st.data));
  assert.strictEqual(st.data.vkind, '支出傳票');
  const sv = (await acct('GET', { op: 'voucher', no: st.data.voucher_no })).data;
  assert.deepStrictEqual(sv.lines.map((l) => [l.account_code, Number(l.dr), Number(l.cr)]), [['2161', 1500, 0], ['1161', 0, 225], ['1113', 0, 1275]]);
  assert.strictEqual((await sql(`SELECT count(*)::int AS n FROM ao_bank_txn WHERE dc = 'C' AND amount = 1275`))[0].n, 1);
  assert.strictEqual((await acct('POST', { op: 'ristmtsettle', id: s1.id })).status, 409);
  assert.match((await acct('POST', { op: 'ristmtvoid', id: s1.id })).data.error, /結算傳票/);
  assert.strictEqual((await acct('POST', { op: 'void', no: st.data.voucher_no, reason: '重結' })).status, 200);
  assert.strictEqual((await sql(`SELECT count(*)::int AS n FROM ao_bank_txn WHERE amount = 1275`))[0].n, 0);
  st = await acct('POST', { op: 'ristmtsettle', id: s1.id });
  await acct('POST', { op: 'post', nos: [st.data.voucher_no] });
  assert.strictEqual((await acct('POST', { op: 'ristmtvoid', id: s2.id })).status, 200);
  const sc2 = await acct('POST', { op: 'ristmtcreate', quarter: '2026Q1' });
  assert.deepStrictEqual(sc2.data.stmts.map((x) => x.stmt_no), ['RS2026Q1R002-2']);

  // 再保往來子帳（月底，含再保傳票）：R001 = 應付 (1200+200+800) − 應收 (180+30+160+1200) − 結算 (1500 − 225)
  const sub = (await acct('GET', { op: 'sub', kind: 'RI', asof: roc(c.data.vdate) })).data;
  assert.ok(sub.reconciled);
  const r1 = sub.items.find((x) => x.ref === 'R001');
  assert.strictEqual(r1.balance, (1200 + 200 + 800) - (180 + 30 + 160 + 1200) - (1500 - 225));
  assert.strictEqual(r1.payee_name, '甲再保險公司');

  // 再保人維護
  const rs = await acct('POST', { op: 'risave', name: '丙再保', tax_id: '12345678' });
  assert.strictEqual(rs.data.code, 'R003');
  assert.strictEqual((await acct('POST', { op: 'risave', name: 'x', tax_id: '12' })).status, 400);
  assert.strictEqual((await acct('POST', { op: 'treatysave', prefix: 'CC', eff_from: '1160101', comm_rate: 0.1, shares: [{ reinsurer: 'R001', share: 0.1 }] })).status, 400, '強制險不分出');
});
