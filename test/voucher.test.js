const test = require('node:test');
const assert = require('node:assert');
const V = require('../src/voucher');

const gl = V.DEFAULT_GL;
const row = (id, ipolicy1, amt, day, paid) => ({ id, ipolicy1, nassured: '王小明', mprem: amt, mprem_nt: amt, dplyend: day, dpay: paid ? day : null, frcvpay: paid ? 'P' : 'N' });

test('營業稅外加：保費 × 5%（公司負擔）', () => {
  assert.strictEqual(V.taxOf(27345, 0.05), 1367);
  assert.strictEqual(V.taxOf(1448, 0), 0);
});

test('出單立帳＋收費沖銷：每天各一張、借貸平衡、強制險不列營業稅', () => {
  const rows = [row(1, 'PF11511160001', 4053, '2026-11-16', false), row(2, 'CC11511190001', 1448, '2026-11-19', true), row(3, 'AC11511190001', 27345, '2026-11-19', true)];
  const r = V.buildVouchers(rows, rows.filter((x) => x.frcvpay === 'P'), gl);
  assert.strictEqual(r.skipped.length, 0);
  assert.deepStrictEqual(r.vouchers.map((v) => [v.vdate, v.vtype, v.totalDr]),
    [['2026-11-16', 'ISSUE', 4053 + 203], ['2026-11-19', 'ISSUE', 28793 + 1367], ['2026-11-19', 'RECEIPT', 28793]]);
  for (const v of r.vouchers) assert.strictEqual(v.totalDr, v.totalCr);
  const iss = r.vouchers[1].lines;
  assert.strictEqual(iss.find((l) => l.account_code === '4121').cr, 1448);
  assert.strictEqual(iss.find((l) => l.account_code === '4122').cr, 27345, '保費收入＝出單保費');
  assert.strictEqual(iss.find((l) => l.account_code === '5191').dr, 1367, '借 營業稅');
  assert.strictEqual(iss.find((l) => l.account_code === '2131').cr, 1367, '貸 應付營業稅');
  assert.strictEqual(iss.find((l) => l.account_code === '1151' && l.ipolicy1 === 'AC11511190001').dr, 27345, '應收＝出單保費');
  assert.strictEqual(r.vouchers[2].lines[0].account_code, '1113');
});

test('未設定字軌的帳款略過並列出原因', () => {
  const r = V.buildVouchers([row(9, 'XX11511190001', 100, '2026-11-19')], [], gl);
  assert.strictEqual(r.vouchers.length, 0);
  assert.match(r.skipped[0].reason, /XX/);
});

test('佣金立帳：借 佣金支出（依險類）／貸 應付佣金（依受款人）；佣金付款含代扣', () => {
  const commitRows = [
    { id: 1, ipolicy1: 'AC1', agent_type: 'E', iofficer: 'E00001', ibroker: '', dplyend: '2026-12-08', mcommit_nt: 4102, details: [{ insure_kind: '5123', mcommit_nt: 4102 }] },
    { id: 2, ipolicy1: 'CC1', agent_type: 'E', iofficer: 'E00001', ibroker: '', dplyend: '2026-12-08', mcommit_nt: 250, details: [{ insure_kind: '5122', mcommit_nt: 250 }] },
    { id: 3, ipolicy1: 'TA1', agent_type: 'B', iofficer: 'BA0001', ibroker: 'B001', dplyend: '2026-12-08', mcommit_nt: 250, details: [{ insure_kind: '5124', mcommit_nt: 250 }] },
    { id: 4, ipolicy1: 'TA2', agent_type: 'B', iofficer: 'BA0001', ibroker: 'B001', dplyend: '2026-12-08', mcommit_nt: 9, details: [{ insure_kind: '5124', mcommit_nt: 8 }] },
  ];
  const cpayRows = [{ id: 7, stmt_no: 'G11512080001', payee_code: 'E00001', payee_name: '張三', commit_amt: 4352, withhold_amt: 218, pay_date: '2026-12-09', bank_txn_id: 99 }];
  const r = V.buildVouchers([], [], gl, [], [], { commitRows, cpayRows });
  assert.deepStrictEqual(r.skipped.map((x) => x.reason), ['佣金明細合計與主檔不符']);
  const [cm, cp] = r.vouchers;
  assert.deepStrictEqual([cm.vtype, cm.vkind, cm.totalDr], ['COMMIT', '轉帳傳票', 4602]);
  assert.deepStrictEqual(cm.lines.map((l) => [l.account_code, l.dr, l.cr, l.ipolicy1]),
    [['5122', 250, 0, ''], ['5123', 4102, 0, ''], ['5124', 250, 0, ''], ['2151', 0, 250, 'B001'], ['2151', 0, 4352, 'E00001']]);
  assert.deepStrictEqual(cm.ledgerIds, [1, 2, 3]);
  assert.deepStrictEqual(cp.lines.map((l) => [l.account_code, l.dr, l.cr]), [['2151', 4352, 0], ['1113', 0, 4134], ['2171', 0, 218]]);
  assert.deepStrictEqual(cp.bankTxns, [{ bank_txn_id: 99 }]);
});

test('批單：減費、退費借貸相反（含營業稅對稱沖回）', () => {
  const rows = [
    { id: 1, ipolicy1: 'AC1', iendorse: '', ftype: 'P', mprem_nt: 1350, dplyend: '2026-12-09', nassured: '王' },
    { id: 2, ipolicy1: 'AC1', iendorse: 'AC1-01', ftype: '1', mprem_nt: -1350, dplyend: '2026-12-09', nassured: '王' },
  ];
  const r = V.buildVouchers(rows, [], gl);
  const v = r.vouchers[0];
  assert.deepStrictEqual(v.lines.map((l) => [l.account_code, l.dr, l.cr]), [['1151', 1350, 0], ['1151', 0, 1350]], '收入、稅額淨額為 0 不出分錄');
  const r2 = V.buildVouchers([rows[1]], [], gl);
  assert.deepStrictEqual(r2.vouchers[0].lines.map((l) => [l.account_code, l.dr, l.cr]),
    [['1151', 0, 1350], ['4122', 1350, 0], ['5191', 0, 68], ['2131', 68, 0]]);
  assert.strictEqual(V.taxOf(-1350, 0.05), -68);
});
