/**
 * 整合測試：暫收管理（本機 PostgreSQL 5499 埠；npm run test:db）
 * 立暫收 → 自動比對／待人工 → 人工沖銷（短收）→ 溢收待退 → 退款 → 信用卡撥款 → 傳票 → 作廢傳票、取消沖銷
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

const headers = { host: 'localhost:3000', cookie: A.sessionCookie({ t: 'E', c: 'E00002', n: '' }, { host: 'localhost' }).split(';')[0] };
const acct = (method, x) => run('acct', method === 'GET' ? { method, query: x, headers } : { method, body: x, headers });
const today = db.taipeiToday();
const rocToday = `${Number(today.slice(0, 4)) - 1911}${today.slice(5, 7)}${today.slice(8, 10)}`;
const rng = { from: rocToday, to: rocToday };
const sql = async (s, p) => (await db.getPool().query(s, p)).rows;
const ledgerOf = async (policy) => (await sql(`SELECT id, rtrim(frcvpay) AS f, rtrim(ipay) AS ipay, mprem_nt FROM ao_plyedr_prem WHERE rtrim(ipolicy1) = $1`, [policy]))[0];
const ok = (r) => { assert.strictEqual(r.status, 200, JSON.stringify(r.data)); return r.data; };

test.after(() => { db.getPool().end(); setTimeout(() => process.exit(process.exitCode || 0), 50); });

test('暫收管理整合流程', async () => {
  await db.getPool().query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await fire.run('init', { method: 'GET' });
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200);
  // 重跑兩邊的 init（改名後的檢視表不影響）
  assert.strictEqual((await fire.run('init', { method: 'GET' })).status, 200);
  assert.strictEqual((await run('init', { method: 'GET' })).status, 200);
  assert.strictEqual((await sql(`SELECT relkind FROM pg_class WHERE relname = 'prem_suspense'`))[0].relkind, 'v');

  const h = { 'x-api-key': 'k' };
  const issue = async (extRef, premium, paid) => {
    const r = await fire.run('external', { method: 'POST', headers: h, body: { source: 'car-online', extRef, insuredName: `客戶${extRef}`, paid, payMethod: 'card',
      items: [{ kind: 'AC', premium, start: '1151206', end: '1161206' }] } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    return r.data.policies[0].policyNo;
  };
  const pA = await issue('QA', 20000, false);
  const pB = await issue('QB', 10000, false);
  const pC = await issue('QC', 3000, false);
  const pAuto = await issue('QZ', 5000, true);   // 線上繳費、入帳當下自動沖銷（舊流程）
  assert.strictEqual((await ledgerOf(pAuto)).f, 'P');

  // 尚未開放的來源別
  assert.match((await acct('POST', { op: 'suspreg', src_type: '4', amount: 100, payer: 'x' })).data.error, /尚未開放/);
  assert.strictEqual((await acct('POST', { op: 'suspreg', src_type: '2', amount: 1.5, payer: 'x' })).status, 400);

  // ① 匯款，比對鍵＝外部單號，金額相符 → 自動沖銷
  const r1 = ok(await acct('POST', { op: 'suspreg', src_type: '2', amount: 20000, payer: '客戶QA', match_key: 'QA' }));
  assert.strictEqual(r1.matched, true);
  assert.match(r1.rcv_no, /^R\d{11}$/);
  let la = await ledgerOf(pA);
  assert.deepStrictEqual([la.f, la.ipay], ['P', r1.rcv_no]);
  const [bt] = await sql('SELECT dc, amount, src_type, suspense_id FROM ao_bank_txn WHERE ref_no = $1', [r1.rcv_no]);
  assert.deepStrictEqual([bt.dc, Number(bt.amount), bt.src_type.trim(), Number(bt.suspense_id)], ['D', 20000, 'SUSP', r1.id]);

  // ② 短收：9000 對 10000 → 待人工；人工沖銷 9000（帳款仍未收）
  const r2 = ok(await acct('POST', { op: 'suspreg', src_type: '1', amount: 9000, payer: '客戶QB', match_key: pB }));
  assert.strictEqual(r2.matched, false);
  assert.match(r2.note, /短收 1000/);
  let s2 = ok(await acct('GET', { op: 'susp', id: r2.id }));
  assert.strictEqual(s2.status, '待人工');
  const led = ok(await acct('GET', { op: 'suspledgers', kw: 'QB' }));
  assert.deepStrictEqual(led.map((x) => [x.ipolicy1, x.remain]), [[pB, 10000]]);
  assert.match((await acct('POST', { op: 'suspmatch', susp_id: r2.id, items: [{ ledger_id: led[0].id, amount: 9500 }] })).data.error, /超過暫收餘額/);
  ok(await acct('POST', { op: 'suspmatch', susp_id: r2.id, items: [{ ledger_id: led[0].id, amount: 9000 }] }));
  s2 = ok(await acct('GET', { op: 'susp', id: r2.id }));
  assert.deepStrictEqual([s2.status, s2.balance, s2.matches[0].diff_type], ['已沖銷', 0, '短收']);
  assert.strictEqual((await ledgerOf(pB)).f, 'N');

  // ③ 補繳 1500（溢收 500）→ 待人工；人工沖 1000 → 部分沖銷；轉溢收待退 → 退款 500
  const r3 = ok(await acct('POST', { op: 'suspreg', src_type: '2', amount: 1500, payer: '客戶QB', match_key: 'QB' }));
  assert.match(r3.note, /應收 1000 元不符（溢收 500/);
  ok(await acct('POST', { op: 'suspmatch', susp_id: r3.id, items: [{ ledger_id: led[0].id, amount: 1000 }] }));
  assert.strictEqual((await ledgerOf(pB)).f, 'P');
  assert.strictEqual(ok(await acct('GET', { op: 'susp', id: r3.id })).status, '部分沖銷');
  assert.match((await acct('POST', { op: 'susprefund', susp_id: r3.id, amount: 500, payee_name: '客戶QB', pay_cond: '1' })).data.error, /溢收待退/);
  ok(await acct('POST', { op: 'susphold', id: r3.id, mode: 'over' }));
  assert.match((await acct('POST', { op: 'susprefund', susp_id: r3.id, amount: 600, payee_name: '客戶QB', pay_cond: '1' })).data.error, /超過暫收餘額 500/);
  const rf = ok(await acct('POST', { op: 'susprefund', susp_id: r3.id, amount: 500, payee_name: '客戶QB', pay_cond: '3', payee_bank: '812', payee_account: '1234567890' }));
  assert.strictEqual(rf.status, '已沖銷');
  assert.match(rf.refund_no, /^SR\d{11}$/);

  // ④ 信用卡（批次匯入）：一筆自動沖銷、一筆找不到保單
  const im = ok(await acct('POST', { op: 'suspimport', text: `入帳日,來源別,金額,繳款人,比對鍵,備註\n${rocToday},3,3000,客戶QC,QC,,中國信託,123456,4321\n${rocToday},7,8000,某保經,X999,月結` }));
  assert.deepStrictEqual([im.count, im.matched], [2, 1]);
  assert.match((await acct('POST', { op: 'suspimport', text: `${rocToday},3,100,x,QC,,,,12345` })).data.error, /第 1 行：卡號只存末四碼/);
  const card = ok(await acct('GET', { op: 'cardpending' }));
  assert.deepStrictEqual(card.map((x) => [x.card_last4, x.amount]), [['4321', 3000]]);
  assert.match((await acct('POST', { op: 'cardsettle', ids: [card[0].id], fee: 45 })).data.error, /立暫收傳票尚未開立/);

  // 線上自動沖銷的資料不能再處理
  const autoRow = ok(await acct('GET', { op: 'susplist', ...rng })).find((x) => x.auto);
  assert.ok(autoRow);
  assert.deepStrictEqual([autoRow.matched_amt, autoRow.balance], [5000, 0]);
  assert.match((await acct('POST', { op: 'suspvoid', id: autoRow.id, reason: 'x' })).data.error, /自動沖銷/);

  // ⑤ 傳票：立暫收、暫收沖銷、溢收退款；自動沖銷那筆仍開收費沖銷傳票
  const pv = ok(await acct('GET', { op: 'preview', ...rng }));
  const types = pv.vouchers.map((v) => v.vtype);
  for (const t of ['SUSPIN', 'SMATCH', 'SREFUND', 'RECEIPT']) assert.ok(types.includes(t), `${t} 未產生：${types}`);
  const rec = pv.vouchers.find((v) => v.vtype === 'RECEIPT');
  assert.deepStrictEqual(rec.lines.filter((l) => l.cr).map((l) => l.ipolicy1.trim()), [pAuto]);
  const sin = pv.vouchers.find((v) => v.vtype === 'SUSPIN');
  assert.deepStrictEqual(sin.lines.filter((l) => l.dr).map((l) => [l.account_code, l.dr]), [['1113', 20000 + 9000 + 1500 + 8000], ['1143', 3000]]);
  const cr = ok(await acct('POST', { op: 'create', ...rng }));
  assert.ok(cr.created.length >= 5);
  ok(await acct('POST', { op: 'post', ...rng }));

  // 信用卡撥款（手續費 45）→ 撥款傳票
  const st = ok(await acct('POST', { op: 'cardsettle', ids: [card[0].id], fee: 45, acquirer: '中國信託' }));
  assert.deepStrictEqual([st.gross, st.net], [3000, 2955]);
  const cr2 = ok(await acct('POST', { op: 'create', ...rng }));
  assert.deepStrictEqual(cr2.created.map((v) => v.vtype), ['CSETTLE']);
  ok(await acct('POST', { op: 'post', ...rng }));

  // 科目餘額：暫收保費＝未沖銷餘額（保經 8000）；收款機構已撥清；應收保費（三張都收足）＝0
  const period = today.slice(0, 7);
  const tb = ok(await acct('GET', { op: 'trial', period }));
  const bal = (code) => { const r = tb.accounts.find((x) => x.code.trim() === code); return r ? Number(r.closing) : 0; };
  const rowOf = (code) => tb.accounts.find((x) => x.code.trim() === code);
  assert.ok(rowOf('2183'), JSON.stringify(Object.keys(tb)));
  assert.strictEqual(Math.abs(bal('2183')), 8000);
  assert.strictEqual(bal('1143'), 0);
  assert.strictEqual(bal('1151'), 0);
  const chk = ok(await acct('GET', { op: 'bankcheck', period: today.slice(0, 4) - 1911 + today.slice(5, 7) }));
  assert.ok(chk.checks.every((c) => c.ok), JSON.stringify(chk.checks));
  assert.ok(chk.checks[0].a > 0);
  assert.strictEqual(chk.recon[0].residual, 0);

  // ⑥ 已開傳票的沖銷不能取消；沖正後才能取消 → 帳款回未收
  s2 = ok(await acct('GET', { op: 'susp', id: r2.id }));
  const m2 = s2.matches[0];
  assert.match((await acct('POST', { op: 'suspunmatch', id: m2.id, reason: '錯沖' })).data.error, /請先作廢或沖正/);
  ok(await acct('POST', { op: 'reverse', no: m2.voucher_no, reason: '錯沖' }));
  ok(await acct('POST', { op: 'suspunmatch', id: m2.id, reason: '錯沖' }));
  assert.strictEqual((await ledgerOf(pB)).f, 'N');
  s2 = ok(await acct('GET', { op: 'susp', id: r2.id }));
  assert.deepStrictEqual([s2.status, s2.balance], ['未沖銷', 9000]);

  // ⑦ 作廢暫收：立暫收傳票已開立 → 不可；新登錄未開傳票 → 可（銀存收入一併刪除）
  assert.match((await acct('POST', { op: 'suspvoid', id: im.rows[1].id, reason: '重複' })).data.error, /立暫收傳票/);
  const r9 = ok(await acct('POST', { op: 'suspreg', src_type: '2', amount: 777, payer: '誤登', match_key: '' }));
  assert.match(r9.note, /沒有比對鍵/);
  ok(await acct('POST', { op: 'suspvoid', id: r9.id, reason: '誤登' }));
  assert.strictEqual((await sql('SELECT count(*)::int AS n FROM ao_bank_txn WHERE ref_no = $1', [r9.rcv_no]))[0].n, 0);

  // 清單篩選、月結檢核
  const open = ok(await acct('GET', { op: 'susplist', ...rng, status: '未結清' }));
  assert.deepStrictEqual(open.map((x) => x.payer).sort(), ['某保經', '客戶QB'].sort());
  const cc = ok(await acct('GET', { op: 'closecheck', period: `${Number(today.slice(0, 4)) - 1911}${today.slice(5, 7)}` }));
  assert.ok(cc.items.find((x) => x.key === 'suspense'));
  const src = cc.items.find((x) => x.key === 'sources');
  assert.match(src.detail, /暫收／銀存／票據／資產／採購 \d/); // 沖正後的沖銷傳票、取消沖銷……還有待開立
});
