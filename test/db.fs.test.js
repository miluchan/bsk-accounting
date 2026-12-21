/**
 * 整合測試：科目表、人工傳票／開帳、取消結帳、財務報表（傳統制）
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
const addM = (p, n) => { const d = new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(5, 7)) - 1 + n, 1)); return d.toISOString().slice(0, 7); };
const cur = today.slice(0, 7);
const prev = addM(cur, -1);
const rp = (p) => `${Number(p.slice(0, 4)) - 1911}${p.slice(5)}`;
const sql = async (s) => (await db.getPool().query(s)).rows;

test.after(() => { db.getPool().end(); setTimeout(() => process.exit(process.exitCode || 0), 50); });

test('科目表、人工傳票、財務報表', async () => {
  await db.getPool().query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await fire.run('init', { method: 'GET' });
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200);
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200, 'init 可重複執行');

  // 科目表
  const acs = (await acct('GET', { op: 'accounts' })).data;
  const ac = (c) => acs.find((a) => a.code === c);
  assert.deepStrictEqual([ac('3101').category, ac('3101').fs_line, ac('1312').dc, ac('1151').ctrl, ac('6101').fs_line, ac('5191').fs_line],
    ['權益', '股本', 'C', true, '業務、總務及管理費用', '業務、總務及管理費用']);
  assert.ok(acs.every((a) => a.fs_line), '每個科目都有財報項目');
  assert.strictEqual((await acct('POST', { op: 'accountsave', code: '6122', name: '書報雜誌', category: '費用', dc: 'D', fs_line: '業務、總務及管理費用' })).status, 200);
  assert.strictEqual((await acct('POST', { op: 'accountsave', code: '61A', name: 'x', category: '費用', dc: 'D' })).status, 400);

  // 上個月：股款入帳 6 億（人工傳票）
  const cap = await acct('POST', { op: 'manualsave', vdate: roc(`${prev}-01`), vkind: '收入傳票', summary: '股款入帳',
    lines: [{ account_code: '1113', dr: 600000000 }, { account_code: '3101', cr: 600000000 }] });
  assert.strictEqual(cap.status, 200, JSON.stringify(cap.data));
  assert.match((await acct('POST', { op: 'manualsave', vdate: roc(today), summary: 'x', lines: [{ account_code: '1113', dr: 1 }, { account_code: '6101', dr: 1 }] })).data.error, /借貸不平衡/);
  assert.match((await acct('POST', { op: 'manualsave', vdate: roc(today), summary: 'x', lines: [{ account_code: '1151', dr: 1 }, { account_code: '1113', cr: 1 }] })).data.error, /系統控制科目/);
  assert.match((await acct('POST', { op: 'manualsave', vdate: roc(today), summary: 'x', lines: [{ account_code: '1113', dr: 5, cr: 5 }, { account_code: '6101', cr: 0 }] })).data.error, /填一邊/);
  // 開帳傳票可用控制科目
  const op = await acct('POST', { op: 'manualsave', opening: true, vdate: roc(`${prev}-01`), summary: '開帳測試',
    lines: [{ account_code: '1151', dr: 100, ipolicy1: 'X1' }, { account_code: '2111', cr: 100 }] });
  assert.strictEqual(op.status, 200, JSON.stringify(op.data));
  assert.strictEqual((await acct('GET', { op: 'voucher', no: op.data.voucher_no })).data.vtype, 'OPEN');
  // 修改：改金額，不能跨月
  const ed = await acct('POST', { op: 'manualsave', voucher_no: op.data.voucher_no, opening: true, vdate: roc(`${prev}-02`), summary: '開帳測試（改）',
    lines: [{ account_code: '1151', dr: 200, ipolicy1: 'X1' }, { account_code: '2111', cr: 200 }] });
  assert.strictEqual(ed.status, 200, JSON.stringify(ed.data));
  assert.match((await acct('POST', { op: 'manualsave', voucher_no: op.data.voucher_no, opening: true, vdate: roc(today), summary: 'x',
    lines: [{ account_code: '1151', dr: 200 }, { account_code: '2111', cr: 200 }] })).data.error, /其他月份/);
  assert.strictEqual((await acct('POST', { op: 'void', no: op.data.voucher_no, reason: '測試' })).status, 200);
  await acct('POST', { op: 'post', nos: [cap.data.voucher_no] });
  assert.match((await acct('POST', { op: 'manualsave', voucher_no: cap.data.voucher_no, vdate: roc(`${prev}-01`), summary: 'x',
    lines: [{ account_code: '1113', dr: 1 }, { account_code: '3101', cr: 1 }] })).data.error, /不能修改/);

  // 上個月月結 → 取消結帳 → 補登 → 再結帳
  const rs = await acct('POST', { op: 'reservecreate', period: rp(prev) });
  if (rs.status === 200) await acct('POST', { op: 'post', nos: [rs.data.voucher_no] });
  if (Number(prev.slice(5)) % 2 === 0) {
    const vr = await acct('POST', { op: 'vatcreate', period: addM(prev, -1) });
    if (vr.data.voucher_no) await acct('POST', { op: 'post', nos: [vr.data.voucher_no] });
  }
  assert.match((await acct('POST', { op: 'close', period: rp(prev) })).data.error, /請先確認月結檢核清單：.*銀行存款/);
  const ck = (await acct('GET', { op: 'closecheck', period: rp(prev) })).data;
  assert.ok(ck.can_close);
  assert.deepStrictEqual(ck.items.filter((x) => x.level === 'hard').map((x) => x.status).filter((x) => x !== 'ok'), []);
  const need = ck.items.filter((x) => x.status === 'warn' || x.level === 'manual');
  assert.deepStrictEqual(need.map((x) => x.key), ['bank', 'estimates']);
  assert.match(ck.items.find((x) => x.key === 'bank').detail, /1113 總帳 \d+ 元、銀存帳/);
  assert.match((await acct('POST', { op: 'close', period: rp(prev), acks: { bank: '已核對' } })).data.error, /應計項目/);
  let cl = await acct('POST', { op: 'close', period: rp(prev), acks: { bank: '已核對對帳單', estimates: '開業首月無薪資' } });
  assert.strictEqual(cl.status, 200, JSON.stringify(cl.data));
  assert.match((await acct('POST', { op: 'manualsave', vdate: roc(`${prev}-05`), summary: '補登',
    lines: [{ account_code: '6121', dr: 3000 }, { account_code: '1113', cr: 3000 }] })).data.error, /結帳/);
  assert.strictEqual((await acct('POST', { op: 'reopen', period: rp(prev) })).status, 400, '要原因');
  assert.strictEqual((await acct('POST', { op: 'reopen', period: rp(addM(prev, -1)), reason: 'x' })).status, 409, '只能取消最後一個');
  assert.strictEqual((await acct('POST', { op: 'reopen', period: rp(prev), reason: '補登規費' })).status, 200);
  const fee = await acct('POST', { op: 'manualsave', vdate: roc(`${prev}-05`), vkind: '支出傳票', summary: '補登規費',
    lines: [{ account_code: '6121', dr: 3000 }, { account_code: '1113', cr: 3000 }] });
  assert.strictEqual(fee.status, 200);
  await acct('POST', { op: 'post', nos: [fee.data.voucher_no] });
  cl = await acct('POST', { op: 'close', ack_all: '測試確認', period: rp(prev) });
  assert.strictEqual(cl.status, 200, JSON.stringify(cl.data));
  const ck2 = (await acct('GET', { op: 'closecheck', period: rp(prev) })).data;
  assert.ok(ck2.closed);
  assert.strictEqual(ck2.saved.find((x) => x.item_key === 'bank').note, '已核對對帳單', '結帳快照保存確認說明');
  const log = (await acct('GET', { op: 'periodlog' })).data;
  assert.deepStrictEqual(log.slice(0, 3).map((x) => x.action), ['結帳', '取消結帳', '結帳']);

  // 本月：出單、費用
  const iss = await fire.run('external', { method: 'POST', headers: { 'x-api-key': 'k' }, body: { source: 'car-b2b', extRef: 'F1', insuredName: '測試', paid: true, payMethod: 'card',
    agentToken: FA.ssoToken({ t: 'E', c: 'E00001' }), items: [{ kind: 'AC', premium: 10000, start: roc(plus(today, 1)), end: roc(plus(today, 366)) }] } });
  assert.strictEqual(iss.status, 200);
  const rng = { from: roc(`${cur}-01`), to: roc(today) };
  await acct('POST', { op: 'create', ...rng });
  const ex = await acct('POST', { op: 'manualsave', vdate: roc(today), vkind: '支出傳票', summary: '房租',
    lines: [{ account_code: '6102', dr: 50000 }, { account_code: '1113', cr: 50000 }] });
  await acct('POST', { op: 'post', ...rng });
  const un = await acct('POST', { op: 'manualsave', vdate: roc(today), summary: '未過帳不入財報', lines: [{ account_code: '6103', dr: 7 }, { account_code: '1101', cr: 7 }] });
  assert.strictEqual(un.status, 200);
  const list = (await acct('GET', { op: 'manuals', from: roc(`${prev}-01`), to: roc(today) })).data;
  assert.ok(list.some((v) => v.voucher_no === ex.data.voucher_no));

  // 本月檢核：上月有規費、本月沒有 → 提醒估列；有未過帳傳票 → 硬性不通過
  const ckc = (await acct('GET', { op: 'closecheck', period: rp(cur) })).data;
  assert.match(ckc.items.find((x) => x.key === 'accrual').detail, /6121 會費及規費/);
  assert.strictEqual(ckc.items.find((x) => x.key === 'unposted').status, 'fail');
  assert.ok(!ckc.can_close);

  // 財務報表
  const fs = (await acct('GET', { op: 'fs', period: rp(cur) })).data;
  const bs = fs.balance_sheet;
  const line = (arr, n) => arr.find((x) => x.line === n).amount;
  assert.ok(bs.balanced, JSON.stringify([bs.total_assets, bs.total_liabilities, bs.total_equity]));
  assert.strictEqual(line(bs.equity, '股本'), 600000000);
  assert.strictEqual(line(bs.assets, '現金及約當現金'), 600000000 - 3000 - 50000 + 10000);   // 刷卡已收費入帳
  assert.strictEqual(fs.unposted, 1);
  const y = fs.income.ytd;
  assert.strictEqual(line(y.revenue, '保費收入'), 10000);
  assert.strictEqual(line(y.expense, '業務、總務及管理費用'), 53000);
  assert.strictEqual(fs.income.month.revenue.find((x) => x.line === '保費收入').amount, 10000);
  assert.strictEqual(line(fs.income.month.expense, '業務、總務及管理費用'), 50000, '當月不含上月規費');
  const re = bs.equity.find((x) => x.line === '保留盈餘');
  assert.strictEqual(re.amount, y.net);
  assert.strictEqual(y.net, y.pretax - y.tax);
  assert.strictEqual(bs.total_assets, bs.total_liabilities + 600000000 + y.net);
});
