const test = require('node:test');
const assert = require('node:assert');
const U = require('../src/upr');

test('月底、上月', () => {
  assert.strictEqual(U.monthEnd('2026-02'), '2026-02-28');
  assert.strictEqual(U.monthEnd('2026-12'), '2026-12-31');
  assert.strictEqual(U.prevPeriod('2027-01'), '2026-12');
});

test('未到期比例：尚未生效全額、已到期 0、期間中按日', () => {
  assert.strictEqual(U.unexpiredRatio('2027-01-05', '2027-01-10', '2026-12-31'), 1);
  assert.strictEqual(U.unexpiredRatio('2026-01-01', '2026-12-31', '2026-12-31'), 0);
  assert.strictEqual(U.unexpiredRatio('2026-12-01', '2027-12-01', '2026-12-31'), 335 / 365);
});

test('逐張計算：原保單＋批加、退保後為 0、月底後簽單不算、強制險純保費', () => {
  const rows = [
    { ipolicy1: 'AC1', ftype: 'P', mprem_nt: 36500, dplyend: '2026-12-01', dbegin: '2026-12-01', dend: '2027-12-01' },
    { ipolicy1: 'AC1', ftype: 'E', mprem_nt: 3350, dplyend: '2026-12-31', dbegin: '2026-12-01', dend: '2027-12-01', eff_date: '2026-12-31' },
    { ipolicy1: 'AC2', ftype: 'P', mprem_nt: 10000, dplyend: '2026-12-02', dbegin: '2026-12-01', dend: '2027-12-01' },
    { ipolicy1: 'AC2', ftype: '1', mprem_nt: -9000, dplyend: '2026-12-20', dbegin: '2026-12-01', dend: '2027-12-01', eff_date: '2026-12-20' },
    { ipolicy1: 'AC3', ftype: 'P', mprem_nt: 5000, dplyend: '2027-01-02', dbegin: '2027-01-02', dend: '2028-01-02' },
    { ipolicy1: 'CC1', ftype: 'P', mprem_nt: 1448, dplyend: '2026-12-01', dbegin: '2026-12-01', dend: '2027-12-01' },
  ];
  const r = U.computeUpr(rows, { AC2: '2026-12-20' }, '2026-12-31', { CC: 387.8 });
  assert.deepStrictEqual(r.policies.map((p) => [p.ipolicy1, p.upr]), [['AC1', 33500 + 3350], ['AC2', 0], ['CC1', 1329]]);
  assert.deepStrictEqual([r.byPrefix.AC.upr, r.byPrefix.AC.policies], [36850, 2]);
  assert.strictEqual(r.byPrefix.CC.upr_pure, Math.round(1060.2 * 335 / 365 * 100) / 100);
  assert.strictEqual(U.writtenPure(rows, '2026-12-01', '2026-12-31', 'CC', 387.8), 1060.2);
});
