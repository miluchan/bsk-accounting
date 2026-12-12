/**
 * 整合測試：營業稅外加、保經代號檔／保經業代檔、佣金立帳傳票、佣金對帳單（自訂期間）、佣金付款傳票、應付佣金子帳、月結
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
const rng = { from: roc(today), to: roc(today) };
const sql = async (s) => (await db.getPool().query(s)).rows;
const h = { 'x-api-key': 'k' };
let seq = 0;
const issue = (agent, items, paid) => fire.run('external', { method: 'POST', headers: h, body: {
  source: 'car-b2b', extRef: `S${++seq}`, insuredName: '測試', paid, payMethod: paid ? 'card' : undefined,
  agentToken: agent ? FA.ssoToken(agent) : undefined, items } });
const it = (kind, premium) => ({ kind, premium, start: '1151210', end: '1161210' });

test.after(() => { db.getPool().end(); setTimeout(() => process.exit(process.exitCode || 0), 50); });

test('佣金立帳、對帳單、付款', async () => {
  await db.getPool().query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await fire.run('init', { method: 'GET' });
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200);
  await sql(`INSERT INTO sys_users (user_type, user_code, user_name, pwd_hash) VALUES ('E', 'E00001', '張三', 'x'), ('B', 'BA0001', '李四', 'x')`);

  // 保經代號檔、保經業代檔
  assert.match((await acct('POST', { op: 'brokersave', ibroker: 'C001', name: 'x' })).data.error, /B＋3 碼/);
  assert.match((await acct('POST', { op: 'brokersave', ibroker: 'B001', name: '大安保經', tax_id: '1234' })).data.error, /統一編號/);
  assert.strictEqual((await acct('POST', { op: 'brokersave', ibroker: 'B001', name: '大安保險經紀人', tax_id: '12345678', owner: '王大安',
    phone: '02-2345-6789', bank_code: '8120012', account_no: '1234-5678-9012', account_name: '大安保險經紀人股份有限公司' })).status, 200);
  assert.match((await acct('POST', { op: 'agentsave', agent_code: 'BA0001', ibroker: 'B009', name: '李四' })).data.error, /不存在/);
  assert.match((await acct('POST', { op: 'agentsave', agent_code: 'BA0001', ibroker: 'B001', name: '李四', mobile: '0912' })).data.error, /手機/);
  let br = (await acct('GET', { op: 'brokers' })).data;
  assert.deepStrictEqual(br.unmapped.map((x) => x.code), ['BA0001']);

  // 業代還沒對應前出單 → 經紀人＝帳款檔（業代代號）；存保經業代後同步成保經代號
  const b0 = await issue({ t: 'B', c: 'BA0001' }, [it('TA', 1000)], true);
  const sync = await acct('POST', { op: 'agentsave', agent_code: 'BA0001', ibroker: 'B001', name: '李四', mobile: '0912345678', email: 'li@example.com' });
  assert.strictEqual(sync.data.synced, 1);
  br = (await acct('GET', { op: 'brokers' })).data;
  assert.deepStrictEqual([br.brokers[0].agent_count, br.unmapped.length, br.brokers[0].account_no], [1, 0, '123456789012']);

  // 出單：公司業代 AC（已繳）、CC（已繳）、PF（未繳）；保經 AC（已繳）
  const e1 = await issue({ t: 'E', c: 'E00001' }, [it('CC', 1448), it('AC', 27345)], true);
  const e2 = await issue({ t: 'E', c: 'E00001' }, [it('TA', 2000)], false);
  const b1 = await issue({ t: 'B', c: 'BA0001' }, [it('AC', 10000)], true);
  const bc = (await sql(`SELECT rtrim(ibroker) AS b, mcommit_nt FROM ao_commit WHERE rtrim(ipolicy1) = '${b1.data.policies[0].policyNo}'`))[0];
  assert.deepStrictEqual([bc.b, bc.mcommit_nt], ['B001', 2500], '保經業代出單 → 經紀人＝保經代號');

  // 傳票：出單立帳＋佣金立帳
  const pv = (await acct('GET', { op: 'preview', ...rng })).data;
  const iss = pv.vouchers.find((v) => v.vtype === 'ISSUE');
  const line = (v, code, key = '') => v.lines.filter((l) => l.account_code === code && (!key || l.ipolicy1 === key));
  assert.strictEqual(line(iss, '4122')[0].cr, 27345 + 10000, '保費收入＝出單保費');
  assert.strictEqual(line(iss, '5191').length, 0, '出單不計提營業稅（改整期計算）');
  const cmv = pv.vouchers.find((v) => v.vtype === 'COMMIT');
  assert.strictEqual(cmv.vkind, '轉帳傳票');
  assert.strictEqual(line(cmv, '2151', 'E00001')[0].cr, 250 + 4102 + 300);
  assert.strictEqual(line(cmv, '2151', 'B001')[0].cr, 250 + 2500);
  assert.strictEqual(line(cmv, '5123')[0].dr, 4102 + 2500);

  // 對帳單：佣金還沒立帳 → 不能彙計
  let sp = (await acct('GET', { op: 'stmtpreview', agent: 'E', ...rng })).data;
  assert.deepStrictEqual([sp.list.length, sp.no_voucher], [0, 2]);
  await acct('POST', { op: 'create', ...rng });
  sp = (await acct('GET', { op: 'stmtpreview', agent: 'E', ...rng })).data;
  assert.deepStrictEqual(sp.list.map((x) => [x.payee_code, x.payee_name, x.cnt, x.amount]), [['E00001', '張三', 2, 4352]], '未繳費的 TA 不列入（實收實付）');
  sp = (await acct('GET', { op: 'stmtpreview', agent: 'B', ...rng })).data;
  assert.deepStrictEqual(sp.list.map((x) => [x.payee_code, x.payee_name, x.amount, x.bank]), [['B001', '大安保險經紀人', 2750, '8120012 123456789012']]);

  const ce = (await acct('POST', { op: 'stmtcreate', agent: 'E', ...rng })).data.created[0];
  const cb = (await acct('POST', { op: 'stmtcreate', agent: 'B', ...rng })).data.created[0];
  assert.match(ce.stmt_no, /^G\d{11}$/);
  assert.strictEqual((await acct('POST', { op: 'stmtcreate', agent: 'E', ...rng })).data.created.length, 0, '不重複彙計');
  assert.strictEqual((await sql(`SELECT count(*)::int AS n FROM ao_commit WHERE igroup = '${ce.stmt_no}' AND fstatus = 'S'`))[0].n, 2);
  const st = (await acct('GET', { op: 'stmt', id: cb.id })).data;
  assert.deepStrictEqual([st.items.length, st.payee.tax_id, st.payee_account], [2, '12345678', '123456789012']);

  // 確認：保經要發票；公司業代可扣繳
  assert.match((await acct('POST', { op: 'stmtconfirm', id: cb.id })).data.error, /發票號碼/);
  assert.match((await acct('POST', { op: 'stmtconfirm', id: cb.id, invoice_no: 'AB123', invoice_date: roc(today) })).data.error, /2 碼英文/);
  assert.strictEqual((await acct('POST', { op: 'stmtconfirm', id: cb.id, invoice_no: 'ab12345678', invoice_date: roc(today), pay_cond: '3', payee_bank: '8120012', payee_account: '123456789012' })).status, 200);
  assert.match((await acct('POST', { op: 'stmtconfirm', id: ce.id, withhold_amt: 218, pay_cond: '3' })).data.error, /受款銀行/);
  assert.strictEqual((await acct('POST', { op: 'stmtconfirm', id: ce.id, withhold_amt: 218, pay_cond: '1' })).data.net_amt, 4134);

  // 作廢再重產（保經）
  await acct('POST', { op: 'stmtvoid', id: cb.id, reason: '發票錯' });
  assert.strictEqual((await sql(`SELECT count(*)::int AS n FROM ao_commit WHERE agent_type = 'B' AND fstatus = 'R' AND igroup = ''`))[0].n, 2);
  const cb2 = (await acct('POST', { op: 'stmtcreate', agent: 'B', ...rng, payees: ['B001'] })).data.created[0];
  await acct('POST', { op: 'stmtconfirm', id: cb2.id, invoice_no: 'AB12345679', invoice_date: roc(today), pay_cond: '3', payee_bank: '8120012', payee_account: '123456789012' });

  // 付款 → 銀存支出、佣金已支付；取消付款再付
  let pay = (await acct('POST', { op: 'stmtpay', ids: [ce.id, cb2.id] })).data;
  assert.strictEqual(pay.paid.length, 2);
  assert.strictEqual((await acct('POST', { op: 'stmtunpay', id: ce.id })).status, 200);
  pay = (await acct('POST', { op: 'stmtpay', ids: [ce.id] })).data;
  assert.strictEqual(pay.paid.length, 1);
  assert.strictEqual((await sql(`SELECT count(*)::int AS n FROM ao_commit WHERE fstatus = 'P'`))[0].n, 4);
  const bank = (await acct('GET', { op: 'bank', ...rng })).data;
  assert.deepStrictEqual(bank.rows.filter((r) => r.dc === 'C').map((r) => Number(r.amount)).sort((a, b) => a - b), [2750, 4134]);

  // 佣金付款傳票 → 不能取消付款；過帳 → 應付佣金子帳
  const c2 = (await acct('POST', { op: 'create', ...rng })).data;
  assert.deepStrictEqual(c2.created.map((v) => v.vtype), ['CPAY']);
  const cpv = (await acct('GET', { op: 'voucher', no: c2.created[0].voucher_no })).data;
  assert.deepStrictEqual(cpv.lines.map((l) => [l.account_code, Number(l.dr), Number(l.cr)]),
    [['2151', 4352, 0], ['2151', 2750, 0], ['1113', 0, 6884], ['2171', 0, 218]]);
  assert.match((await acct('POST', { op: 'stmtunpay', id: ce.id })).data.error, /請先作廢或沖正/);
  await acct('POST', { op: 'post', ...rng });
  const cm = (await acct('GET', { op: 'sub', kind: 'CM' })).data;
  assert.ok(cm.reconciled);
  assert.deepStrictEqual(cm.items.map((x) => [x.ref, x.balance, x.payee_name, x.unreceived]), [['E00001', 300, '張三', 300]], '只剩未收費的 TA 佣金');
  const tb = (await acct('GET', { op: 'trial', period: today.slice(0, 7) })).data;
  assert.ok(tb.totals.balanced);

  if (process.env.NO_CLOSE) return; // 畫面測試用：保留資料、不結帳
  // 月結：有未立帳佣金 → 擋
  assert.strictEqual((await issue({ t: 'E', c: 'E00001' }, [it('TA', 3000)], false)).status, 200);
  let close = await acct('POST', { op: 'close', ack_all: '測試確認', period: today.slice(0, 7) });
  assert.match(close.data.error, /出單 1、.*佣金 1、/);
  await acct('POST', { op: 'create', ...rng });
  await acct('POST', { op: 'post', ...rng });
  { const rs = await acct('POST', { op: 'reservecreate', period: today.slice(0, 7) }); assert.strictEqual(rs.status, 200, JSON.stringify(rs.data)); await acct('POST', { op: 'post', nos: [rs.data.voucher_no] }); }
  { let pm = String(today.slice(0, 7)); if (/^\d{5}$/.test(pm)) pm = `${Number(pm.slice(0, 3)) + 1911}-${pm.slice(3)}`; { const rr = await acct('POST', { op: 'ricreate', period: pm }); if (rr.status === 200) await acct('POST', { op: 'post', nos: [rr.data.voucher_no] }); } if (Number(pm.slice(5)) % 2 === 0) { const vr = await acct('POST', { op: 'vatcreate', period: `${pm.slice(0, 5)}${String(Number(pm.slice(5)) - 1).padStart(2, '0')}` }); assert.strictEqual(vr.status, 200, JSON.stringify(vr.data)); if (vr.data.voucher_no) await acct('POST', { op: 'post', nos: [vr.data.voucher_no] }); } }
  close = await acct('POST', { op: 'close', ack_all: '測試確認', period: today.slice(0, 7) });
  assert.strictEqual(close.status, 200, JSON.stringify(close.data));

  // 佣金帳款明細
  const one = (await sql(`SELECT id FROM ao_commit WHERE rtrim(ipolicy1) = '${e1.data.policies[1].policyNo}'`))[0];
  const d = (await acct('GET', { op: 'commit', id: one.id })).data;
  assert.deepStrictEqual([d.fstatus, d.igroup, d.ipay, d.details[0].account_name], ['P', ce.stmt_no, ce.stmt_no, '佣金支出－任意汽車保險']);
  void b0; void e2;
});
