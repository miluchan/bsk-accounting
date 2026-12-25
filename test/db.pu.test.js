/**
 * 整合測試：庶務採購（本機 PostgreSQL 5499 埠；npm run test:db）
 * 授權、請購→採購（報價）→驗收（自動建財產）→請款（調整資產成本）→直接請款（個人代扣）→付款→傳票→報表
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
const { withholding } = require('../src/purchase');

const hdr = (c) => ({ host: 'localhost:3000', cookie: A.sessionCookie({ t: 'E', c, n: c }, { host: 'localhost' }).split(';')[0] });
const as = (c) => (method, x) => run('acct', method === 'GET' ? { method, query: x, headers: hdr(c) } : { method, body: x, headers: hdr(c) });
const acct = as('E00002');
const ok = (r) => { assert.strictEqual(r.status, 200, JSON.stringify(r.data)); return r.data; };
const err = async (p, re) => { const r = await p; assert.notStrictEqual(r.status, 200, JSON.stringify(r.data)); assert.match(r.data.error, re); };
const rocOf = (iso) => `${Number(iso.slice(0, 4)) - 1911}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
const today = db.taipeiToday();

test.after(() => { db.getPool().end(); setTimeout(() => process.exit(process.exitCode || 0), 50); });

test('代扣所得稅、補充保費', () => {
  const pm = { wht_rate: 0.1, wht_free: 2000, nhi_rate: 0.0211, nhi_min: 20000 };
  assert.deepStrictEqual(withholding({ kind: '個人', income_type: '9A', amount: 30000 }, pm), { wht: 3000, nhi: 633 });
  assert.deepStrictEqual(withholding({ kind: '個人', income_type: '9A', amount: 20000 }, pm), { wht: 0, nhi: 422 });
  assert.deepStrictEqual(withholding({ kind: '個人', income_type: '92', amount: 50000 }, pm), { wht: 5000, nhi: 0 });
  assert.deepStrictEqual(withholding({ kind: '公司', income_type: '9A', amount: 50000 }, pm), { wht: 0, nhi: 0 });
});

test('庶務採購整合流程', async () => {
  await db.getPool().query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await fire.run('init', { method: 'GET' });
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200);
  const m = ok(await acct('GET', { op: 'pu_master' }));
  assert.ok(m.depts.find((d) => d.code === 'A02' && d.parent_code === 'A00'));
  assert.strictEqual(m.auth.filter((x) => x.doc_type === 'PR').length, 4);
  assert.strictEqual(m.me, null);

  // 授權人員
  ok(await acct('POST', { op: 'pu_approver', emp_code: 'E00002', name: '總經理', dept_code: 'GM', level: 3 }));
  ok(await acct('POST', { op: 'pu_approver', emp_code: 'E00010', name: '整合行銷經理', dept_code: 'S01', level: 1 }));
  ok(await acct('POST', { op: 'pu_approver', emp_code: 'E00011', name: '行政處長', dept_code: 'A00', level: 2 }));
  await err(acct('POST', { op: 'pu_auth', doc_type: 'PR', rows: [{ max_amount: 50000, level: 2 }, { max_amount: 10000, level: 3 }, { max_amount: null, level: 4 }] }), /由小到大/);

  // 廠商
  const v1 = ok(await acct('POST', { op: 'pu_vendor', name: '大同資訊', kind: '公司', tax_id: '12345678', bank_code: '0081234', bank_account: '123456789012', pay_days: 30 }));
  const v2 = ok(await acct('POST', { op: 'pu_vendor', name: '王律師', kind: '個人', tax_id: 'A123456789', income_type: '9A', bank_code: '8120001', bank_account: '9876543210' }));
  await err(acct('POST', { op: 'pu_vendor', name: '某人', kind: '個人' }), /身分證/);
  const vl = ok(await acct('GET', { op: 'pu_vendors' }));
  assert.strictEqual(vl.find((x) => x.code === v2.code).tax_id_masked, '*******789');

  // 請購：行政處 永續行政部
  const pr = ok(await acct('POST', { op: 'pu_pr', dept_code: 'A02', purpose: '新進同仁設備', req_date: rocOf(today), submit: true, approve: false, lines: [
    { item_cat: 'COMP', item_name: '筆記型電腦', qty: 2, unit: '台', price: 90000 }, { item_cat: 'STAT', item_name: '文具組', qty: 10, unit: '組', price: 500 }] }));
  assert.deepStrictEqual([pr.amount, pr.need_level], [185000, 2]);
  await err(as('E00010')('POST', { op: 'pu_approve', doc_type: 'PR', id: pr.id }), /無權核准/);      // 別部門的部門主管
  ok(await as('E00011')('POST', { op: 'pu_approve', doc_type: 'PR', id: pr.id }));                    // 行政處長核准所屬部門
  const inbox = ok(await acct('GET', { op: 'pu_inbox' }));
  assert.strictEqual(inbox.length, 0);

  // 採購：報價不足不能送簽
  const po = ok(await acct('POST', { op: 'pu_po_from_pr', pr_id: pr.id, vendor_code: v1.code }));
  const pod = ok(await acct('GET', { op: 'pu_po', id: po.id }));
  const lines = pod.lines.map((l) => ({ pr_line_id: l.pr_line_id, item_cat: l.item_cat, item_name: l.item_name, qty: l.qty, unit: l.unit, price: l.price }));
  await err(acct('POST', { op: 'pu_po', id: po.id, vendor_code: v1.code, po_date: rocOf(today), lines, submit: true }), /3 家報價/);
  const q3 = [{ vendor_name: '大同資訊', amount: 185000, selected: true }, { vendor_name: '燦坤', amount: 190000 }, { vendor_name: '順發', amount: 192000 }];
  const sp = ok(await acct('POST', { op: 'pu_po', id: po.id, vendor_code: v1.code, po_date: rocOf(today), lines, quotes: q3, submit: true, approve: true }));
  assert.strictEqual(sp.approved, true);
  assert.strictEqual(ok(await acct('GET', { op: 'pu_pr', id: pr.id })).status, '已轉採購');

  // 驗收：電腦單價 9 萬 ≥ 門檻 → 建 2 筆財產
  const po2 = ok(await acct('GET', { op: 'pu_po', id: po.id }));
  const [lc, ls] = po2.lines;
  await err(acct('POST', { op: 'pu_recv', po_id: po.id, lines: [{ po_line_id: lc.id, qty: 3 }] }), /超過未驗收數量/);
  const rc = ok(await acct('POST', { op: 'pu_recv', po_id: po.id, recv_date: rocOf(today), lines: [{ po_line_id: lc.id, qty: 2, location: '總公司 5F', custodian: '林小美' }, { po_line_id: ls.id, qty: 10 }] }));
  assert.strictEqual(rc.assets, 2);
  assert.strictEqual(ok(await acct('GET', { op: 'pu_po', id: po.id })).status, '已驗收');
  const fa = ok(await acct('GET', { op: 'falist', status: '在帳' }));
  assert.deepStrictEqual(fa.map((a) => [a.source, a.cost, a.custodian]), [['採購', 90000, '林小美'], ['採購', 90000, '林小美']]);

  // 請款：電腦發票 179,000（議價）→ 核准時財產成本調為 89,500
  const ub = ok(await acct('GET', { op: 'pu_unbilled', vendor: v1.code }));
  assert.strictEqual(ub.length, 2);
  const ap1 = ok(await acct('POST', { op: 'pu_ap', vendor_code: v1.code, dept_code: 'A02', ap_date: rocOf(today), inv_no: 'AB12345678', inv_date: rocOf(today),
    lines: ub.map((u) => ({ recv_line_id: u.recv_line_id, amount: u.fa_ids.length ? 179000 : u.amount })), submit: true, approve: true }));
  assert.deepStrictEqual([ap1.amount, ap1.wht, ap1.net, ap1.need_level, ap1.approved], [184000, 0, 184000, 2, true]);
  assert.deepStrictEqual(ok(await acct('GET', { op: 'falist', status: '在帳' })).map((a) => a.cost), [89500, 89500]);
  await err(acct('POST', { op: 'pu_recv_void', id: rc.id, reason: 'x' }), /已請款/);

  // 直接請款：律師費（個人 9A）代扣 10%、補充保費 2.11%；資產類達門檻不能直接請款
  await err(acct('POST', { op: 'pu_ap', vendor_code: v1.code, dept_code: 'A02', lines: [{ item_cat: 'COMP', description: '伺服器', amount: 100000 }] }), /請走採購/);
  const ap2 = ok(await acct('POST', { op: 'pu_ap', vendor_code: v2.code, dept_code: 'CMP', ap_date: rocOf(today), inv_no: '收據001',
    lines: [{ item_cat: 'MAIN', description: '法律顧問費 12 月', amount: 30000 }], submit: true }));
  assert.deepStrictEqual([ap2.wht, ap2.nhi, ap2.net, ap2.need_level], [3000, 633, 26367, 1]);
  // 不可核准自己的單據
  ok(await acct('POST', { op: 'pu_params', values: { self_approve: 0 } }));
  await err(acct('POST', { op: 'pu_approve', doc_type: 'AP', id: ap2.id }), /自己建立/);
  ok(await acct('POST', { op: 'pu_params', values: { self_approve: 1 } }));
  ok(await acct('POST', { op: 'pu_approve', doc_type: 'AP', id: ap2.id }));

  // 付款
  const pay = ok(await acct('POST', { op: 'pu_pay', ap_ids: [ap1.id, ap2.id], pay_date: rocOf(today), bank_code: 'B001' }));
  assert.deepStrictEqual([pay.amount, pay.vendors], [210367, 2]);
  const { rows: bt } = await db.getPool().query(`SELECT amount FROM ao_bank_txn WHERE src_type = 'APPAY' ORDER BY amount`);
  assert.deepStrictEqual(bt.map((x) => Number(x.amount)), [26367, 184000]);
  const pi = ok(await acct('GET', { op: 'pu_payinfo', id: pay.id }));
  assert.strictEqual(pi.remit.find((r) => r.vendor_code === v1.code).account, '********9012');
  assert.strictEqual(ok(await acct('GET', { op: 'pu_payinfo', id: pay.id, full: '1' })).remit.find((r) => r.vendor_code === v1.code).account, '123456789012');

  // 傳票
  const rng = { from: rocOf(today), to: rocOf(today) };
  const v = ok(await acct('GET', { op: 'preview', ...rng })).vouchers;
  assert.ok(!v.some((x) => x.vtype === 'FAACQ'));
  const bills = v.filter((x) => x.vtype === 'APBILL').map((x) => x.lines.map((l) => [l.account_code, l.dr, l.cr, l.dept_code || '']));
  assert.deepStrictEqual(bills, [
    [['1303', 179000, 0, 'A02'], ['6103', 5000, 0, 'A02'], ['2113', 0, 184000, '']],
    [['6117', 30000, 0, 'CMP'], ['2113', 0, 30000, '']]]);
  const pv = v.find((x) => x.vtype === 'APPAY').lines.map((l) => [l.account_code, l.dr, l.cr]);
  assert.deepStrictEqual(pv, [['2113', 184000, 0], ['2113', 30000, 0], ['1113', 0, 184000], ['1113', 0, 26367], ['2171', 0, 3000], ['2173', 0, 633]]);
  ok(await acct('POST', { op: 'create', ...rng }));
  ok(await acct('POST', { op: 'post', ...rng }));
  await err(acct('POST', { op: 'pu_pay_cancel', id: pay.id }), /請先作廢或沖正/);

  // 報表
  const ag = ok(await acct('GET', { op: 'pu_aging', as_of: rocOf(today) }));
  assert.deepStrictEqual([ag.rows.length, ag.gl], [0, 0]);
  const de = ok(await acct('GET', { op: 'pu_deptexp', ...rng }));
  assert.deepStrictEqual(de.rows.map((r) => [r.account_code, r.dept_code, r.amount]), [['6103', 'A02', 5000], ['6117', 'CMP', 30000]]);
  const wh = ok(await acct('GET', { op: 'pu_wht', year: today.slice(0, 4) }));
  assert.deepStrictEqual(wh.rows.map((r) => [r.income_type, r.amount, r.wht, r.nhi, r.tax_id]), [['9A', 30000, 3000, 633, '*******789']]);
  const mv = ok(await acct('GET', { op: 'famove', from: rocOf(today).slice(0, 5), to: rocOf(today).slice(0, 5) }));
  const comp = mv.rows.find((r) => r.code === 'COMP');
  assert.deepStrictEqual([comp.add, comp.gl_cost], [179000, 179000]);
  const cc = ok(await acct('GET', { op: 'closecheck', period: rocOf(today).slice(0, 5) }));
  assert.strictEqual(cc.items.find((x) => x.key === 'pu_gl').status, 'ok');
  assert.strictEqual(cc.items.find((x) => x.key === 'pu_recv').status, 'ok');
});
