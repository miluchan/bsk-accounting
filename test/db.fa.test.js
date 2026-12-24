/**
 * 整合測試：固定資產（本機 PostgreSQL 5499 埠；npm run test:db）
 * 期初建檔、取得（銀行付款）、資本化門檻、提列折舊（月底後）、出售（處分利益）、傳票、增減表與總帳、盤點
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

process.env.DATABASE_URL = 'postgres://local/test?sslmode=disable';
const FIRE = process.env.FIRE_DIR || path.join(__dirname, '..', '..', 'fire-eq-quote-vercel');
const fire = require(path.join(FIRE, 'src', 'handlers'));
const { run } = require('../src/handlers');
const A = require('../src/auth');
const db = require('../src/db');
const { monthDepr } = require('../src/assets');

const headers = { host: 'localhost:3000', cookie: A.sessionCookie({ t: 'E', c: 'E00002', n: '' }, { host: 'localhost' }).split(';')[0] };
const acct = (method, x) => run('acct', method === 'GET' ? { method, query: x, headers } : { method, body: x, headers });
const ok = (r) => { assert.strictEqual(r.status, 200, JSON.stringify(r.data)); return r.data; };
const rocOf = (iso) => `${Number(iso.slice(0, 4)) - 1911}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
const today = db.taipeiToday();
const first = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).toISOString().slice(0, 10);
const pm = first.slice(0, 7);
const rocPm = rocOf(first).slice(0, 5);
const rocCm = rocOf(today).slice(0, 5);
const d = (dd) => `${pm}-${String(dd).padStart(2, '0')}`;

test.after(() => { db.getPool().end(); setTimeout(() => process.exit(process.exitCode || 0), 50); });

test('直線法：每月金額、最後一個月補尾差', () => {
  const a = { startIdx: 0, life: 3, depreciable: 100 };
  assert.deepStrictEqual([0, 1, 2].map((i) => monthDepr({ ...a, acc: [0, 33, 66][i] }, i)), [33, 33, 34]);
  assert.strictEqual(monthDepr({ ...a, acc: 100 }, 3), 0);
});

test('固定資產整合流程', async () => {
  await db.getPool().query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await fire.run('init', { method: 'GET' });
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200);
  const cats = ok(await acct('GET', { op: 'facats' }));
  assert.ok(cats.find((c) => c.code === 'COMP' && c.life_months === 72));

  // 門檻
  assert.match((await acct('POST', { op: 'faadd', category: 'COMP', name: '筆電', acquire_date: rocOf(d(10)), cost: 50000, bank_code: 'B001' })).data.error, /資本化門檻/);
  // 期初建檔：辦公設備 12 萬、5 年，已提 24 個月
  const o = ok(await acct('POST', { op: 'faadd', mode: 'opening', category: 'OFFC', name: '會議桌組', tag_no: 'T-0001', acquire_date: '1121101', cost: 120000,
    opening_period: rocPm, opening_acc: 48000, location: '總公司 3F', custodian: '王小明' }));
  // 取得：電腦設備 9 萬、銀行付款
  const c = ok(await acct('POST', { op: 'faadd', category: 'COMP', name: '伺服器', tag_no: 'T-0002', acquire_date: rocOf(d(10)), cost: 90000, bank_code: 'B001', vendor: '大同資訊', invoice_no: 'AB12345678' }));
  assert.match((await acct('POST', { op: 'faadd', category: 'COMP', name: 'x', tag_no: 'T-0002', acquire_date: rocOf(d(10)), cost: 90000, bank_code: 'B001' })).data.error, /標籤/);
  const [bt] = (await db.getPool().query(`SELECT dc, amount, src_type FROM ao_bank_txn WHERE ref_no = $1`, [c.asset_no])).rows;
  assert.deepStrictEqual([bt.dc, Number(bt.amount), bt.src_type.trim()], ['C', 90000, 'FAACQ']);

  // 折舊：上月試算、提列；本月還沒結束不能提列
  const pv = ok(await acct('GET', { op: 'fadepr', period: rocPm }));
  assert.deepStrictEqual(pv.items.map((i) => [i.category, i.amount]).sort(), [['COMP', 1250], ['OFFC', 2000]]);
  ok(await acct('POST', { op: 'fadeprrun', period: rocPm }));
  assert.match((await acct('POST', { op: 'fadeprrun', period: rocPm })).data.error, /已提列/);
  assert.match((await acct('POST', { op: 'fadeprrun', period: rocCm })).data.error, /還沒結束/);

  // 出售會議桌：累計 50,000、帳面 70,000，售 75,000 → 利益 5,000
  const ds = ok(await acct('POST', { op: 'fadispose', id: o.id, kind: '出售', day: rocOf(today), proceeds: 75000, bank_code: 'B001', buyer: '二手家具行' }));
  assert.deepStrictEqual([ds.acc, ds.gain], [50000, 5000]);

  // 傳票
  const rng = { from: rocOf(first), to: rocOf(today) };
  const v = ok(await acct('GET', { op: 'preview', ...rng })).vouchers;
  const lines = (t) => v.find((x) => x.vtype === t).lines.map((l) => [l.account_code, l.dr, l.cr]);
  assert.deepStrictEqual(lines('FAACQ'), [['1303', 90000, 0], ['1113', 0, 90000]]);
  assert.deepStrictEqual(lines('FADEPR'), [['6114', 1250, 0], ['6114', 2000, 0], ['1313', 0, 1250], ['1315', 0, 2000]]);
  assert.deepStrictEqual(lines('FADISP'), [['1315', 50000, 0], ['1113', 75000, 0], ['1305', 0, 120000], ['7102', 0, 5000]]);
  ok(await acct('POST', { op: 'create', ...rng }));
  ok(await acct('POST', { op: 'post', ...rng }));
  assert.match((await acct('POST', { op: 'facancel', id: c.id, reason: 'x' })).data.error, /已提列折舊/);
  assert.match((await acct('POST', { op: 'fadeprcancel', period: rocPm })).data.error, /請先作廢或沖正/);
  assert.match((await acct('POST', { op: 'faundispose', id: o.id })).data.error, /請先作廢或沖正/);

  // 增減表：電腦設備與總帳相符；會議桌是期初建檔（總帳由開帳記錄，這裡沒有開帳傳票）→ 不符
  const mv = ok(await acct('GET', { op: 'famove', from: rocPm, to: rocCm }));
  const comp = mv.rows.find((r) => r.code === 'COMP');
  assert.deepStrictEqual([comp.add, comp.cost_close, comp.depr, comp.acc_close, comp.gl_cost, comp.gl_acc], [90000, 90000, 1250, 1250, 90000, 1250]);
  const offc = mv.rows.find((r) => r.code === 'OFFC');
  assert.deepStrictEqual([offc.cost_open, offc.cost_out, offc.cost_close, offc.acc_open, offc.depr, offc.acc_out, offc.acc_close], [120000, 120000, 0, 48000, 2000, 50000, 0]);
  const cc = ok(await acct('GET', { op: 'closecheck', period: rocPm }));
  assert.match(cc.items.find((x) => x.key === 'fagl').detail, /辦公設備/);
  assert.strictEqual(cc.items.find((x) => x.key === 'fadepr').status, 'ok');

  // 財產目錄
  const list = ok(await acct('GET', { op: 'falist', status: '在帳' }));
  assert.deepStrictEqual(list.map((a) => [a.asset_no, a.acc, a.nbv]), [[c.asset_no, 1250, 88750]]);

  // 盤點
  const cs = ok(await acct('POST', { op: 'facountstart' }));
  assert.strictEqual(cs.cnt, 1);
  const items = ok(await acct('GET', { op: 'facountitems', id: cs.id }));
  assert.match((await acct('POST', { op: 'facountfinish', id: cs.id })).data.error, /未填/);
  ok(await acct('POST', { op: 'facountset', id: items[0].id, result: '相符' }));
  ok(await acct('POST', { op: 'facountfinish', id: cs.id }));
});
