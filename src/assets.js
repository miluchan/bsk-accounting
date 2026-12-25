/**
 * 固定資產（第五階段 v1.14）
 *
 * 類別 ao_fa_category：資產科目、累計折舊科目、折舊費用科目、耐用年限（月）、殘值率
 * 資產卡片 ao_fa_asset：財產編號 FA…、財產標籤號、取得日、成本、殘值、耐用月數、存放地點、保管人、狀態
 *   資本化門檻 8 萬元（未達列費用）；折舊從取得當月開始提（直線法，最後一個月補足尾差）
 *   期初建檔：系統上線前已有的資產，帶期初累計折舊，不開傳票（已在開帳餘額）
 * 異動 ao_fa_change：取得、移轉、閒置／復用、出售、報廢
 * 折舊 ao_fa_depr_run（每月一批）＋ ao_fa_depr（逐資產）
 * 盤點 ao_fa_count_batch ＋ ao_fa_count
 *
 * 傳票
 *   FAACQ  取得    轉帳／支出傳票：借 資產科目／貸 銀行存款（記銀存支出）或對方科目（應付費用等）
 *   FADEPR 折舊    轉帳傳票（月底）：借 折舊（攤銷）費用／貸 累計折舊（攤銷），依類別
 *   FADISP 處分    轉帳傳票：借 累計折舊、銀行存款（售價）、處分損失／貸 資產成本、處分利益
 */

const VTYPES = {
  FAACQ: { kind: '轉帳傳票', label: '資產取得' },
  FADEPR: { kind: '轉帳傳票', label: '提列折舊' },
  FADISP: { kind: '轉帳傳票', label: '資產處分' },
};
const THRESHOLD = 80000;   // 資本化門檻（元）
const GAIN = '7102';       // 處分不動產及設備利益
const LOSS = '7202';       // 處分不動產及設備損失

const lastDayOf = (period) => {
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
const monthIdx = (p) => { const [y, m] = String(p).slice(0, 7).split('-').map(Number); return y * 12 + m - 1; };
const periodOfIdx = (i) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;

/** 單一資產某月折舊（純函式）：start 起提月、life 月數、depreciable＝成本－殘值、acc 該月前累計 */
function monthDepr({ startIdx, life, depreciable, acc }, idx) {
  if (life <= 0 || depreciable <= 0) return 0;
  const k = idx - startIdx + 1;          // 第幾個月
  if (k < 1) return 0;
  const left = depreciable - acc;
  if (left <= 0) return 0;
  if (k >= life) return left;            // 最後一個月（或逾期）補足尾差
  return Math.min(Math.round(depreciable / life), left);
}

module.exports = function make({ tx, q, DbError, assertOpen, taipeiToday, roc, periodOf, trimRow, POSTED }) {
  const n = (v) => Math.round(Number(v) || 0);
  const d10 = (v) => (v ? String(v).slice(0, 10) : null);

  async function nextNo(client, prefix, day) {
    const { rows: [r] } = await client.query(
      `INSERT INTO policy_no_seq (prefix, day, last) VALUES ($1, $2, 1)
       ON CONFLICT (prefix, day) DO UPDATE SET last = policy_no_seq.last + 1 RETURNING last`, [prefix, day]);
    return `${prefix}${roc(day)}${String(r.last).padStart(4, '0')}`;
  }
  async function account(client, code, what) {
    const { rows: [g] } = await client.query('SELECT code, ctrl, active, category FROM gl_accounts WHERE code = $1', [code]);
    if (!g || !g.active) throw new DbError(400, `${what || '科目'} ${code} 不存在或已停用`);
    return g;
  }

  // ═════════ 類別 ═════════
  async function listCategories() {
    return (await q(`SELECT c.*, a.name AS asset_name, d.name AS acc_name, e.name AS exp_name FROM ao_fa_category c
        LEFT JOIN gl_accounts a ON a.code = c.asset_code LEFT JOIN gl_accounts d ON d.code = c.acc_code LEFT JOIN gl_accounts e ON e.code = c.exp_code
        ORDER BY c.asset_code`)).map((r) => ({ ...trimRow(r), salvage_rate: Number(r.salvage_rate) }));
  }
  async function saveCategory(p) {
    return tx(async (client) => {
      await account(client, p.asset_code, '資產科目');
      if (p.life_months > 0) { await account(client, p.acc_code, '累計折舊科目'); await account(client, p.exp_code, '折舊費用科目'); }
      const { rows: [u] } = await client.query('SELECT count(*)::int AS n FROM ao_fa_asset WHERE category = $1', [p.code]);
      const { rows: [old] } = await client.query('SELECT * FROM ao_fa_category WHERE code = $1', [p.code]);
      if (old && u.n && (old.asset_code.trim() !== p.asset_code || old.acc_code.trim() !== p.acc_code)) {
        throw new DbError(409, '已有資產使用這個類別，不能改資產／累計折舊科目');
      }
      await client.query(
        `INSERT INTO ao_fa_category (code, name, asset_code, acc_code, exp_code, life_months, salvage_rate, active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, asset_code = EXCLUDED.asset_code, acc_code = EXCLUDED.acc_code, exp_code = EXCLUDED.exp_code,
           life_months = EXCLUDED.life_months, salvage_rate = EXCLUDED.salvage_rate, active = EXCLUDED.active`,
        [p.code, p.name, p.asset_code, p.acc_code, p.exp_code, p.life_months, p.salvage_rate, p.active]);
      return { code: p.code };
    });
  }

  // ═════════ 資產 ═════════
  /** 截至 period（含）的累計折舊：期初累計＋已提列 */
  const ACC_SQL = (alias, per) => `(${alias}.opening_acc + COALESCE((SELECT SUM(d.amount) FROM ao_fa_depr d WHERE d.asset_id = ${alias}.id AND d.period <= ${per}), 0))`;

  async function list({ status, category, kw, asOf }) {
    const per = periodOf(asOf || taipeiToday());
    const rows = await q(
      `SELECT a.*, c.name AS cat_name, ${ACC_SQL('a', '$4')}::bigint AS acc,
              (SELECT max(d.period) FROM ao_fa_depr d WHERE d.asset_id = a.id) AS last_depr
         FROM ao_fa_asset a JOIN ao_fa_category c ON c.code = a.category
        WHERE ($1 = '' OR ($1 = '在帳' AND a.status IN ('使用中', '閒置')) OR a.status = $1) AND ($2 = '' OR a.category = $2)
          AND ($3 = '' OR a.asset_no ILIKE $3 OR a.tag_no ILIKE $3 OR a.name ILIKE $3 OR a.custodian ILIKE $3 OR a.location ILIKE $3)
        ORDER BY a.category, a.asset_no`, [status || '', category || '', kw ? `%${kw}%` : '', per]);
    return rows.map((r) => {
      const x = trimRow(r);
      const gone = ['已出售', '已報廢', '作廢'].includes(x.status);
      return { ...x, id: Number(x.id), cost: n(x.cost), salvage: n(x.salvage), opening_acc: n(x.opening_acc), acc: gone ? 0 : n(x.acc), nbv: gone ? 0 : n(x.cost) - n(x.acc) };
    });
  }

  async function get(id) {
    const [a] = await q(`SELECT a.*, c.name AS cat_name, ${ACC_SQL('a', "'9999-12'")}::bigint AS acc FROM ao_fa_asset a JOIN ao_fa_category c ON c.code = a.category WHERE a.id = $1`, [id]);
    if (!a) throw new DbError(404, '查無資產');
    const changes = await q('SELECT * FROM ao_fa_change WHERE asset_id = $1 ORDER BY change_date, id', [id]);
    const depr = await q('SELECT d.period, d.amount, r.voucher_no FROM ao_fa_depr d JOIN ao_fa_depr_run r ON r.id = d.run_id WHERE d.asset_id = $1 ORDER BY d.period', [id]);
    return { ...trimRow(a), id: Number(a.id), cost: n(a.cost), salvage: n(a.salvage), opening_acc: n(a.opening_acc), acc: n(a.acc),
      changes: changes.map((c) => ({ ...trimRow(c), id: Number(c.id), amount: n(c.amount), proceeds: n(c.proceeds), gain: n(c.gain) })),
      depr: depr.map((d) => ({ ...trimRow(d), amount: n(d.amount) })) };
  }

  /**
   * 新增資產
   *  mode 'acquire'：本期取得，開取得傳票；pay 'bank'（bank_code，記銀存支出）或 'contra'（contra_code）
   *  mode 'opening'：期初建檔（系統上線前已有），opening_period 起由系統提折舊，opening_acc 為該月前累計折舊；不開傳票
   */
  /** 資本化門檻：庶務採購參數 fa_threshold（未設定用 8 萬） */
  async function threshold(client) {
    const { rows: [t] } = await client.query("SELECT to_regclass('public.ao_pu_param') IS NOT NULL AS ok");
    if (!t.ok) return THRESHOLD;
    const { rows: [r] } = await client.query("SELECT value FROM ao_pu_param WHERE key = 'fa_threshold'");
    return r ? n(r.value) : THRESHOLD;
  }
  async function add(p, user) { return tx((client) => addTx(client, p, user)); }
  /** mode：acquire 本期取得（開 FAACQ 傳票）／opening 期初建檔／purchase 庶務採購驗收（由請款傳票入帳，不開 FAACQ） */
  async function addTx(client, p, user) {
    {
      const { rows: [c] } = await client.query('SELECT * FROM ao_fa_category WHERE code = $1 AND active', [p.category]);
      if (!c) throw new DbError(400, '資產類別不存在或已停用');
      const th = await threshold(client);
      if (p.cost < th) throw new DbError(400, `成本 ${p.cost} 元未達資本化門檻 ${th} 元，請列為費用（人工傳票或其他開票）`);
      const life = p.life_months ?? c.life_months;
      const salvage = p.salvage ?? Math.round(p.cost * Number(c.salvage_rate));
      if (salvage < 0 || salvage >= p.cost) throw new DbError(400, '殘值需小於成本');
      if (p.acquire_date > taipeiToday()) throw new DbError(400, '取得日不可晚於今天');
      let startPeriod = periodOf(p.acquire_date);
      let openingAcc = 0;
      if (p.mode === 'opening') {
        startPeriod = p.opening_period;
        if (!startPeriod || monthIdx(startPeriod) < monthIdx(p.acquire_date)) throw new DbError(400, '系統起提月份不可早於取得月份');
        openingAcc = p.opening_acc || 0;
        if (openingAcc < 0 || openingAcc > p.cost - salvage) throw new DbError(400, '期初累計折舊需在 0～（成本－殘值）之間');
      } else if (p.mode === 'purchase') {
        await assertOpen(client, p.acquire_date, '資產取得');
      } else {
        await assertOpen(client, p.acquire_date, '資產取得');
        if (p.pay === 'bank') {
          const { rows: [b] } = await client.query('SELECT * FROM ao_bank_accounts WHERE bank_code = $1 AND active', [p.bank_code]);
          if (!b) throw new DbError(400, '付款帳戶不存在或已停用');
        } else {
          const g = await account(client, p.contra_code, '對方科目');
          if (g.ctrl) throw new DbError(400, `${p.contra_code} 有明細子帳，請改用其他科目或銀行付款`);
          if (/^11/.test(p.contra_code)) throw new DbError(400, '現金類請選「銀行付款」');
        }
      }
      if (p.tag_no) {
        const { rows: [t] } = await client.query(`SELECT asset_no FROM ao_fa_asset WHERE tag_no = $1 AND status <> '作廢'`, [p.tag_no]);
        if (t) throw new DbError(409, `財產標籤 ${p.tag_no} 已用於 ${t.asset_no.trim()}`);
      }
      const no = await nextNo(client, 'FA', p.acquire_date);
      const { rows: [a] } = await client.query(
        `INSERT INTO ao_fa_asset (asset_no, tag_no, name, spec, category, acquire_date, cost, salvage, life_months, start_period, opening_acc,
                                  location, custodian, vendor, invoice_no, source, status, memo, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, '使用中', $17, $18) RETURNING id`,
        [no, p.tag_no, p.name, p.spec, p.category, p.acquire_date, p.cost, salvage, life, startPeriod, openingAcc,
          p.location, p.custodian, p.vendor, p.invoice_no, p.mode === 'opening' ? '期初' : p.mode === 'purchase' ? '採購' : '取得', p.memo, user || '']);
      if (p.mode === 'purchase') {
        await client.query('UPDATE ao_fa_asset SET recv_line_id = $2 WHERE id = $1', [a.id, p.recv_line_id || null]);
        await client.query(`INSERT INTO ao_fa_change (asset_id, kind, change_date, amount, memo, created_by) VALUES ($1, '取得', $2, $3, $4, $5)`,
          [a.id, p.acquire_date, p.cost, `採購驗收 ${p.ref || ''}（由請款傳票入帳）`.slice(0, 100), user || '']);
      } else if (p.mode !== 'opening') {
        let txnId = null;
        if (p.pay === 'bank') {
          const { rows: [t] } = await client.query(
            `INSERT INTO ao_bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond, src_type, created_by)
             VALUES ($1, $2, 'C', $3, $4, $5, '3', 'FAACQ', $6) RETURNING id`,
            [p.acquire_date, p.bank_code, p.cost, `購置 ${p.name} ${p.vendor}`.trim().slice(0, 100), no, user || '']);
          txnId = t.id;
        }
        await client.query(
          `INSERT INTO ao_fa_change (asset_id, kind, change_date, amount, contra_code, bank_code, bank_txn_id, memo, created_by)
           VALUES ($1, '取得', $2, $3, $4, $5, $6, $7, $8)`,
          [a.id, p.acquire_date, p.cost, p.pay === 'bank' ? '' : p.contra_code, p.pay === 'bank' ? p.bank_code : '', txnId, `${p.vendor} ${p.invoice_no}`.trim(), user || '']);
      } else {
        await client.query(`INSERT INTO ao_fa_change (asset_id, kind, change_date, amount, memo, created_by) VALUES ($1, '期初', $2, $3, $4, $5)`,
          [a.id, p.acquire_date, p.cost, `期初建檔，起提 ${startPeriod}，期初累計折舊 ${openingAcc}`, user || '']);
      }
      return { id: Number(a.id), asset_no: no };
    }
  }

  async function lock(client, id) {
    const { rows: [a] } = await client.query('SELECT a.*, c.asset_code, c.acc_code, c.exp_code FROM ao_fa_asset a JOIN ao_fa_category c ON c.code = a.category WHERE a.id = $1 FOR UPDATE OF a', [id]);
    if (!a) throw new DbError(404, '查無資產');
    return a;
  }

  /** 修改卡片資料（名稱、規格、標籤、廠商、發票、備註）；成本等金額欄位不可改 */
  async function edit(id, p) {
    return tx(async (client) => {
      const a = await lock(client, id);
      if (p.tag_no && p.tag_no !== a.tag_no.trim()) {
        const { rows: [t] } = await client.query(`SELECT asset_no FROM ao_fa_asset WHERE tag_no = $1 AND id <> $2 AND status <> '作廢'`, [p.tag_no, id]);
        if (t) throw new DbError(409, `財產標籤 ${p.tag_no} 已用於 ${t.asset_no.trim()}`);
      }
      await client.query('UPDATE ao_fa_asset SET name = $2, spec = $3, tag_no = $4, vendor = $5, invoice_no = $6, memo = $7 WHERE id = $1',
        [id, p.name || a.name, p.spec, p.tag_no, p.vendor, p.invoice_no, p.memo]);
      return { id };
    });
  }

  /** 移轉（地點、保管人）、閒置、復用 */
  async function move(id, p, user) {
    return tx(async (client) => {
      const a = await lock(client, id);
      if (!['使用中', '閒置'].includes(a.status.trim())) throw new DbError(409, `狀態為「${a.status.trim()}」`);
      const st = p.status || a.status.trim();
      const memo = [
        p.location !== undefined && p.location !== a.location.trim() ? `地點 ${a.location.trim() || '—'} → ${p.location || '—'}` : '',
        p.custodian !== undefined && p.custodian !== a.custodian.trim() ? `保管人 ${a.custodian.trim() || '—'} → ${p.custodian || '—'}` : '',
        st !== a.status.trim() ? `${a.status.trim()} → ${st}` : '', p.memo || '',
      ].filter(Boolean).join('；');
      if (!memo) throw new DbError(400, '沒有變更');
      await client.query('UPDATE ao_fa_asset SET location = $2, custodian = $3, status = $4 WHERE id = $1',
        [id, p.location ?? a.location.trim(), p.custodian ?? a.custodian.trim(), st]);
      await client.query(`INSERT INTO ao_fa_change (asset_id, kind, change_date, memo, created_by) VALUES ($1, $2, $3, $4, $5)`,
        [id, st !== a.status.trim() ? (st === '閒置' ? '閒置' : '復用') : '移轉', p.day || taipeiToday(), memo.slice(0, 100), user || '']);
      return { id };
    });
  }

  /** 取消取得（登錄錯誤）：取得傳票未開、未提折舊 */
  async function cancel(id, reason, user) {
    return tx(async (client) => {
      const a = await lock(client, id);
      if (a.status.trim() === '作廢') throw new DbError(409, '已作廢');
      if (a.source.trim() === '採購') throw new DbError(409, '這筆資產由庶務採購驗收產生，請到「庶務採購」作廢驗收單');
      const { rows: [d] } = await client.query('SELECT count(*)::int AS n FROM ao_fa_depr WHERE asset_id = $1', [id]);
      if (d.n) throw new DbError(409, '已提列折舊，不能取消；請用處分（報廢）');
      const { rows: chg } = await client.query(`SELECT * FROM ao_fa_change WHERE asset_id = $1 AND kind IN ('取得', '出售', '報廢')`, [id]);
      if (chg.some((c) => c.kind.trim() !== '取得')) throw new DbError(409, '已處分，請先取消處分');
      const acq = chg.find((c) => c.kind.trim() === '取得');
      if (acq && acq.voucher_no) throw new DbError(409, `取得傳票 ${acq.voucher_no.trim()} 已開立，請先作廢或沖正`);
      if (acq) {
        await assertOpen(client, acq.change_date, '取消取得');
        if (acq.bank_txn_id) {
          const { rows: [t] } = await client.query('SELECT stmt_id FROM ao_bank_txn WHERE id = $1', [acq.bank_txn_id]);
          if (t && t.stmt_id) throw new DbError(409, '銀存支出已與對帳單勾稽，請先取消勾稽');
          await client.query('DELETE FROM ao_bank_txn WHERE id = $1', [acq.bank_txn_id]);
        }
        await client.query('DELETE FROM ao_fa_change WHERE id = $1', [acq.id]);
      }
      await client.query(`UPDATE ao_fa_asset SET status = '作廢', memo = left(memo || ' 作廢：' || $2, 100) WHERE id = $1`, [id, `${String(reason || '').slice(0, 50)}（${user || ''}）`]);
      return { id };
    });
  }

  /** 處分：出售（售價入銀行）或報廢；處分月份不提折舊，前一個月的折舊須已提列 */
  async function dispose(id, p, user) {
    return tx(async (client) => {
      await assertOpen(client, p.day, '資產處分');
      if (p.day > taipeiToday()) throw new DbError(400, '處分日不可晚於今天');
      const a = await lock(client, id);
      if (!['使用中', '閒置'].includes(a.status.trim())) throw new DbError(409, `狀態為「${a.status.trim()}」`);
      if (p.day < d10(a.acquire_date)) throw new DbError(400, '處分日不可早於取得日');
      const idx = monthIdx(p.day);
      const startIdx = monthIdx(a.start_period.trim());
      const { rows: dr } = await client.query('SELECT period, amount FROM ao_fa_depr WHERE asset_id = $1', [id]);
      const acc = n(a.opening_acc) + dr.reduce((t, r) => t + n(r.amount), 0);
      const depreciable = n(a.cost) - n(a.salvage);
      if (a.life_months > 0 && acc < depreciable && idx - 1 >= startIdx && !dr.some((r) => r.period.trim() === periodOfIdx(idx - 1))) {
        throw new DbError(409, `請先提列 ${periodOfIdx(idx - 1)} 的折舊再處分`);
      }
      if (dr.some((r) => monthIdx(r.period.trim()) >= idx)) throw new DbError(409, '處分月份以後已提列折舊，請先取消該月折舊');
      const proceeds = p.kind === '出售' ? p.proceeds : 0;
      const gain = proceeds - (n(a.cost) - acc);
      let txnId = null;
      if (proceeds > 0) {
        const { rows: [b] } = await client.query('SELECT * FROM ao_bank_accounts WHERE bank_code = $1 AND active', [p.bank_code]);
        if (!b) throw new DbError(400, '收款帳戶不存在或已停用');
        const { rows: [t] } = await client.query(
          `INSERT INTO ao_bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond, src_type, created_by)
           VALUES ($1, $2, 'D', $3, $4, $5, '3', 'FADISP', $6) RETURNING id`,
          [p.day, p.bank_code, proceeds, `出售 ${a.name.trim()} ${p.buyer || ''}`.trim().slice(0, 100), a.asset_no.trim(), user || '']);
        txnId = t.id;
      }
      await client.query(
        `INSERT INTO ao_fa_change (asset_id, kind, change_date, amount, acc_depr, proceeds, gain, bank_code, bank_txn_id, memo, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [id, p.kind, p.day, a.cost, acc, proceeds, gain, proceeds > 0 ? p.bank_code : '', txnId, `${p.buyer || ''} ${p.memo || ''}`.trim().slice(0, 100), user || '']);
      await client.query(`UPDATE ao_fa_asset SET status = $2, disposed_date = $3 WHERE id = $1`, [id, p.kind === '出售' ? '已出售' : '已報廢', p.day]);
      return { id, acc, gain };
    });
  }

  async function undispose(id) {
    return tx(async (client) => {
      const a = await lock(client, id);
      if (!['已出售', '已報廢'].includes(a.status.trim())) throw new DbError(409, '不是已處分的資產');
      const { rows: [c] } = await client.query(`SELECT * FROM ao_fa_change WHERE asset_id = $1 AND kind IN ('出售', '報廢') ORDER BY id DESC LIMIT 1`, [id]);
      if (c.voucher_no) throw new DbError(409, `處分傳票 ${c.voucher_no.trim()} 已開立，請先作廢或沖正`);
      await assertOpen(client, c.change_date, '取消處分');
      if (c.bank_txn_id) {
        const { rows: [t] } = await client.query('SELECT stmt_id FROM ao_bank_txn WHERE id = $1', [c.bank_txn_id]);
        if (t && t.stmt_id) throw new DbError(409, '銀存收入已與對帳單勾稽，請先取消勾稽');
        await client.query('DELETE FROM ao_bank_txn WHERE id = $1', [c.bank_txn_id]);
      }
      await client.query('DELETE FROM ao_fa_change WHERE id = $1', [c.id]);
      await client.query(`UPDATE ao_fa_asset SET status = '使用中', disposed_date = NULL WHERE id = $1`, [id]);
      return { id };
    });
  }

  // ═════════ 折舊 ═════════
  /** 試算某月折舊（不寫入）：逐資產金額；缺前月折舊者列出 */
  async function deprCalc(client, period) {
    const idx = monthIdx(period);
    const { rows: assets } = await client.query(
      `SELECT a.*, c.exp_code, c.acc_code, c.name AS cat_name FROM ao_fa_asset a JOIN ao_fa_category c ON c.code = a.category
        WHERE a.status <> '作廢' AND a.life_months > 0 AND a.start_period <= $1
          AND (a.disposed_date IS NULL OR a.disposed_date > $2)
        ORDER BY a.category, a.asset_no`, [period, lastDayOf(period)]);
    const { rows: dr } = await client.query('SELECT asset_id, period, amount FROM ao_fa_depr WHERE asset_id = ANY($1::bigint[])', [assets.map((a) => a.id)]);
    const items = []; const missing = [];
    for (const a of assets) {
      // 處分月份不提
      if (a.disposed_date && monthIdx(a.disposed_date) <= idx) continue;
      const mine = dr.filter((r) => String(r.asset_id) === String(a.id));
      const before = mine.filter((r) => monthIdx(r.period.trim()) < idx);
      const acc = n(a.opening_acc) + before.reduce((t, r) => t + n(r.amount), 0);
      const startIdx = monthIdx(a.start_period.trim());
      const depreciable = n(a.cost) - n(a.salvage);
      if (acc >= depreciable) continue;
      if (idx > startIdx && !before.some((r) => monthIdx(r.period.trim()) === idx - 1)) { missing.push(`${a.asset_no.trim()}（缺 ${periodOfIdx(idx - 1)}）`); continue; }
      // 期初建檔：第幾個月以取得月起算
      const amt = monthDepr({ startIdx: monthIdx(a.acquire_date), life: Number(a.life_months), depreciable, acc }, idx);
      if (amt > 0) items.push({ asset_id: Number(a.id), asset_no: a.asset_no.trim(), name: a.name.trim(), category: a.category.trim(), cat_name: a.cat_name.trim(),
        exp_code: a.exp_code.trim(), acc_code: a.acc_code.trim(), amount: amt, acc_after: acc + amt, nbv_after: n(a.cost) - acc - amt });
    }
    return { period, items, missing, total: items.reduce((t, i) => t + i.amount, 0) };
  }

  async function deprPreview(period) {
    return tx(async (client) => {
      const { rows: [r] } = await client.query('SELECT * FROM ao_fa_depr_run WHERE period = $1', [period]);
      if (r) {
        const { rows } = await client.query(
          `SELECT d.asset_id, d.amount, a.asset_no, a.name, a.category, c.name AS cat_name FROM ao_fa_depr d JOIN ao_fa_asset a ON a.id = d.asset_id
             JOIN ao_fa_category c ON c.code = a.category WHERE d.run_id = $1 ORDER BY a.category, a.asset_no`, [r.id]);
        return { period, run: { ...trimRow(r), id: Number(r.id), total: n(r.total) }, items: rows.map((x) => ({ ...trimRow(x), asset_id: Number(x.asset_id), amount: n(x.amount) })),
          total: n(r.total), missing: [] };
      }
      return { ...(await deprCalc(client, period)), run: null };
    });
  }

  async function deprRun(period, user) {
    const end = lastDayOf(period);
    if (end > taipeiToday()) throw new DbError(400, `${period} 還沒結束，月底後才能提列（可先試算）`);
    return tx(async (client) => {
      await assertOpen(client, end, '提列折舊');
      const { rows: [r] } = await client.query('SELECT 1 FROM ao_fa_depr_run WHERE period = $1', [period]);
      if (r) throw new DbError(409, `${period} 已提列`);
      const c = await deprCalc(client, period);
      if (c.missing.length) throw new DbError(409, `以下資產前一個月的折舊尚未提列：${c.missing.slice(0, 10).join('、')}`);
      if (!c.items.length) throw new DbError(409, '這個月沒有需要提列折舊的資產');
      const { rows: [run] } = await client.query(
        `INSERT INTO ao_fa_depr_run (period, run_date, total, cnt, run_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [period, end, c.total, c.items.length, user || '']);
      for (const i of c.items) {
        await client.query('INSERT INTO ao_fa_depr (run_id, asset_id, period, amount) VALUES ($1, $2, $3, $4)', [run.id, i.asset_id, period, i.amount]);
      }
      return { period, total: c.total, cnt: c.items.length };
    });
  }

  async function deprCancel(period) {
    return tx(async (client) => {
      const { rows: [r] } = await client.query('SELECT * FROM ao_fa_depr_run WHERE period = $1 FOR UPDATE', [period]);
      if (!r) throw new DbError(404, `${period} 沒有提列紀錄`);
      if (r.voucher_no) throw new DbError(409, `折舊傳票 ${r.voucher_no.trim()} 已開立，請先作廢或沖正`);
      const { rows: [later] } = await client.query('SELECT period FROM ao_fa_depr_run WHERE period > $1 LIMIT 1', [period]);
      if (later) throw new DbError(409, `請先取消 ${later.period.trim()} 的折舊`);
      await assertOpen(client, r.run_date, '取消折舊');
      await client.query('DELETE FROM ao_fa_depr WHERE run_id = $1', [r.id]);
      await client.query('DELETE FROM ao_fa_depr_run WHERE id = $1', [r.id]);
      return { period };
    });
  }

  async function deprRuns() {
    return (await q('SELECT * FROM ao_fa_depr_run ORDER BY period DESC LIMIT 36')).map((r) => ({ ...trimRow(r), id: Number(r.id), total: n(r.total) }));
  }

  // ═════════ 報表 ═════════
  /** 資產增減表（依類別）：期初成本／累計折舊、本期增加、處分、提列、期末；並與總帳比對 */
  async function movement(fromPeriod, toPeriod) {
    return tx(async (client) => {
      const start = `${fromPeriod}-01`; const end = lastDayOf(toPeriod);
      const { rows: cats } = await client.query('SELECT * FROM ao_fa_category ORDER BY asset_code');
      const { rows: assets } = await client.query(`SELECT * FROM ao_fa_asset WHERE status <> '作廢'`);
      const { rows: dr } = await client.query('SELECT asset_id, period, amount FROM ao_fa_depr');
      const { rows: chg } = await client.query(`SELECT * FROM ao_fa_change WHERE kind IN ('出售', '報廢')`);
      const accAt = (a, day) => n(a.opening_acc) + dr.filter((r) => String(r.asset_id) === String(a.id) && lastDayOf(r.period.trim()) <= day).reduce((t, r) => t + n(r.amount), 0);
      const inBook = (a, day) => d10(a.acquire_date) <= day && !(a.disposed_date && d10(a.disposed_date) <= day);
      const prev = new Date(Date.parse(start) - 86400000).toISOString().slice(0, 10);
      const out = [];
      for (const c of cats) {
        const my = assets.filter((a) => a.category.trim() === c.code.trim());
        const row = { code: c.code.trim(), name: c.name.trim(), asset_code: c.asset_code.trim(), acc_code: c.acc_code.trim() };
        row.cost_open = my.filter((a) => inBook(a, prev)).reduce((t, a) => t + n(a.cost), 0);
        row.add = my.filter((a) => d10(a.acquire_date) >= start && d10(a.acquire_date) <= end && a.source.trim() !== '期初').reduce((t, a) => t + n(a.cost), 0);
        row.opening_in = my.filter((a) => d10(a.acquire_date) >= start && d10(a.acquire_date) <= end && a.source.trim() === '期初').reduce((t, a) => t + n(a.cost), 0);
        const disp = chg.filter((x) => my.some((a) => String(a.id) === String(x.asset_id)) && d10(x.change_date) >= start && d10(x.change_date) <= end);
        row.cost_out = disp.reduce((t, x) => t + n(x.amount), 0);
        row.cost_close = my.filter((a) => inBook(a, end)).reduce((t, a) => t + n(a.cost), 0);
        row.acc_open = my.filter((a) => inBook(a, prev)).reduce((t, a) => t + accAt(a, prev), 0);
        row.depr = dr.filter((r) => my.some((a) => String(a.id) === String(r.asset_id)) && r.period.trim() >= fromPeriod && r.period.trim() <= toPeriod).reduce((t, r) => t + n(r.amount), 0);
        row.acc_out = disp.reduce((t, x) => t + n(x.acc_depr), 0);
        row.acc_close = my.filter((a) => inBook(a, end)).reduce((t, a) => t + accAt(a, end), 0);
        row.nbv_close = row.cost_close - row.acc_close;
        // 總帳（已過帳）
        const glOf = async (code) => (code ? n((await client.query(
          `SELECT COALESCE(SUM(l.dr - l.cr), 0)::bigint AS b FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
            WHERE l.account_code = $1 AND v.vdate <= $2 AND v.status = ANY($3)`, [code, end, POSTED])).rows[0].b) : 0);
        row.gl_cost = await glOf(row.asset_code);
        row.gl_acc = c.acc_code.trim() ? -(await glOf(row.acc_code)) : 0;
        if (my.length || row.gl_cost || row.gl_acc) out.push(row);
      }
      return { from: fromPeriod, to: toPeriod, rows: out };
    });
  }

  // ═════════ 盤點 ═════════
  async function countStart(day, note, user) {
    return tx(async (client) => {
      const { rows: [o] } = await client.query(`SELECT count_no FROM ao_fa_count_batch WHERE status = '盤點中'`);
      if (o) throw new DbError(409, `盤點 ${o.count_no.trim()} 尚未完成`);
      const d = day || taipeiToday();
      const no = await nextNo(client, 'FC', d);
      const { rows: [b] } = await client.query(`INSERT INTO ao_fa_count_batch (count_no, count_date, note, created_by) VALUES ($1, $2, $3, $4) RETURNING id`, [no, d, note || '', user || '']);
      await client.query(
        `INSERT INTO ao_fa_count (batch_id, asset_id, book_location, book_custodian)
         SELECT $1, id, location, custodian FROM ao_fa_asset WHERE status IN ('使用中', '閒置')`, [b.id]);
      const { rows: [c] } = await client.query('SELECT count(*)::int AS n FROM ao_fa_count WHERE batch_id = $1', [b.id]);
      return { id: Number(b.id), count_no: no, cnt: c.n };
    });
  }
  async function countList() {
    return (await q(`SELECT b.*, (SELECT count(*)::int FROM ao_fa_count c WHERE c.batch_id = b.id) AS cnt,
        (SELECT count(*)::int FROM ao_fa_count c WHERE c.batch_id = b.id AND c.result = '') AS todo,
        (SELECT count(*)::int FROM ao_fa_count c WHERE c.batch_id = b.id AND c.result NOT IN ('', '相符')) AS diff
        FROM ao_fa_count_batch b ORDER BY b.id DESC LIMIT 24`)).map((r) => ({ ...trimRow(r), id: Number(r.id) }));
  }
  async function countItems(batchId) {
    return (await q(`SELECT c.*, a.asset_no, a.tag_no, a.name, a.status AS asset_status FROM ao_fa_count c JOIN ao_fa_asset a ON a.id = c.asset_id
        WHERE c.batch_id = $1 ORDER BY a.location, a.asset_no`, [batchId])).map((r) => ({ ...trimRow(r), id: Number(r.id) }));
  }
  async function countSet(id, p) {
    return tx(async (client) => {
      const { rows: [c] } = await client.query(`SELECT c.*, b.status FROM ao_fa_count c JOIN ao_fa_count_batch b ON b.id = c.batch_id WHERE c.id = $1 FOR UPDATE OF c`, [id]);
      if (!c) throw new DbError(404, '查無盤點資料');
      if (c.status.trim() !== '盤點中') throw new DbError(409, '盤點已完成');
      await client.query('UPDATE ao_fa_count SET result = $2, actual_location = $3, note = $4 WHERE id = $1', [id, p.result, p.actual_location, p.note]);
      return { id };
    });
  }
  async function countFinish(batchId, user) {
    return tx(async (client) => {
      const { rows: [b] } = await client.query('SELECT * FROM ao_fa_count_batch WHERE id = $1 FOR UPDATE', [batchId]);
      if (!b || b.status.trim() !== '盤點中') throw new DbError(409, '盤點不存在或已完成');
      const { rows: [t] } = await client.query(`SELECT count(*)::int AS n FROM ao_fa_count WHERE batch_id = $1 AND result = ''`, [batchId]);
      if (t.n) throw new DbError(409, `還有 ${t.n} 項未填盤點結果`);
      await client.query(`UPDATE ao_fa_count_batch SET status = '已完成', finished_at = now(), finished_by = $2 WHERE id = $1`, [batchId, user || '']);
      return { id: batchId };
    });
  }

  // ═════════ 傳票 ═════════
  async function ready(client) { return (await client.query("SELECT to_regclass('public.ao_fa_asset') IS NOT NULL AS ok")).rows[0].ok; }
  const notSrc = (alias, vtype) => `NOT EXISTS (SELECT 1 FROM gl_voucher_src g WHERE g.ledger_id = ${alias}.id AND g.vtype = '${vtype}')`;

  async function pending(client, from, to) {
    if (!(await ready(client))) return { acq: [], depr: [], disp: [] };
    const { rows: acq } = await client.query(
      `SELECT x.id, x.change_date AS vdate, x.amount, x.contra_code, x.bank_code, x.bank_txn_id, a.asset_no, a.name, c.asset_code, b.account_code AS bank_acct
         FROM ao_fa_change x JOIN ao_fa_asset a ON a.id = x.asset_id JOIN ao_fa_category c ON c.code = a.category LEFT JOIN ao_bank_accounts b ON b.bank_code = x.bank_code
        WHERE x.kind = '取得' AND a.source <> '採購' AND x.voucher_no IS NULL AND x.change_date BETWEEN $1 AND $2 AND ${notSrc('x', 'FAACQ')}`, [from, to]);
    const { rows: depr } = await client.query(
      `SELECT r.id, r.period, r.run_date AS vdate FROM ao_fa_depr_run r WHERE r.voucher_no IS NULL AND r.run_date BETWEEN $1 AND $2 AND ${notSrc('r', 'FADEPR')}`, [from, to]);
    for (const r of depr) {
      r.lines = (await client.query(
        `SELECT c.exp_code, c.acc_code, c.name, SUM(d.amount)::bigint AS amt FROM ao_fa_depr d JOIN ao_fa_asset a ON a.id = d.asset_id JOIN ao_fa_category c ON c.code = a.category
          WHERE d.run_id = $1 GROUP BY c.exp_code, c.acc_code, c.name ORDER BY c.acc_code`, [r.id])).rows;
    }
    const { rows: disp } = await client.query(
      `SELECT x.id, x.kind, x.change_date AS vdate, x.amount, x.acc_depr, x.proceeds, x.gain, x.bank_txn_id, a.asset_no, a.name, c.asset_code, c.acc_code, b.account_code AS bank_acct
         FROM ao_fa_change x JOIN ao_fa_asset a ON a.id = x.asset_id JOIN ao_fa_category c ON c.code = a.category LEFT JOIN ao_bank_accounts b ON b.bank_code = x.bank_code
        WHERE x.kind IN ('出售', '報廢') AND x.voucher_no IS NULL AND x.change_date BETWEEN $1 AND $2 AND ${notSrc('x', 'FADISP')}`, [from, to]);
    return { acq, depr, disp };
  }
  const pendingCount = (p) => p.acq.length + p.depr.length + p.disp.length;

  function build(p) {
    const out = [];
    const t = (v) => String(v || '').trim();
    for (const r of p.acq) {
      const d = d10(r.vdate); const amt = n(r.amount);
      out.push({ vtype: 'FAACQ', vkind: r.bank_txn_id ? '支出傳票' : '轉帳傳票', vdate: d, summary: `${roc(d)} 資產取得 ${t(r.asset_no)} ${t(r.name)}`.slice(0, 100), ledgerIds: [r.id], lines: [
        { account_code: t(r.asset_code), dr: amt, cr: 0, ipolicy1: t(r.asset_no), memo: `取得 ${t(r.name)}`.slice(0, 100) },
        { account_code: r.bank_txn_id ? t(r.bank_acct) : t(r.contra_code), dr: 0, cr: amt, ipolicy1: '', memo: `購置 ${t(r.asset_no)}` }] });
    }
    for (const r of p.depr) {
      const d = d10(r.vdate);
      out.push({ vtype: 'FADEPR', vkind: '轉帳傳票', vdate: d, summary: `${roc(d)} 提列 ${r.period.trim()} 折舊`, ledgerIds: [r.id], lines: [
        ...r.lines.map((l) => ({ account_code: t(l.exp_code), dr: n(l.amt), cr: 0, ipolicy1: '', memo: `${t(l.name)} 折舊` })),
        ...r.lines.map((l) => ({ account_code: t(l.acc_code), dr: 0, cr: n(l.amt), ipolicy1: '', memo: `${t(l.name)} 累計折舊` }))] });
    }
    for (const r of p.disp) {
      const d = d10(r.vdate); const gain = n(r.gain);
      const lines = [
        { account_code: t(r.acc_code), dr: n(r.acc_depr), cr: 0, ipolicy1: t(r.asset_no), memo: `${r.kind.trim()} ${t(r.name)} 沖銷累計折舊`.slice(0, 100) },
        { account_code: t(r.bank_acct), dr: n(r.proceeds), cr: 0, ipolicy1: '', memo: `出售 ${t(r.asset_no)} 價款` },
        { account_code: LOSS, dr: gain < 0 ? -gain : 0, cr: 0, ipolicy1: '', memo: `處分損失 ${t(r.asset_no)}` },
        { account_code: t(r.asset_code), dr: 0, cr: n(r.amount), ipolicy1: t(r.asset_no), memo: `${r.kind.trim()} ${t(r.name)} 沖銷成本`.slice(0, 100) },
        { account_code: GAIN, dr: 0, cr: gain > 0 ? gain : 0, ipolicy1: '', memo: `處分利益 ${t(r.asset_no)}` },
      ].filter((l) => l.dr || l.cr);
      out.push({ vtype: 'FADISP', vkind: n(r.proceeds) ? '收入傳票' : '轉帳傳票', vdate: d, summary: `${roc(d)} 資產${r.kind.trim()} ${t(r.asset_no)}`, ledgerIds: [r.id], lines });
    }
    return out;
  }

  async function writeback(client, v) {
    if (v.vtype === 'FADEPR') {
      await client.query('UPDATE ao_fa_depr_run SET voucher_no = $1 WHERE id = ANY($2::bigint[])', [v.voucher_no, v.ledgerIds]);
    } else {
      const { rows } = await client.query('UPDATE ao_fa_change SET voucher_no = $1 WHERE id = ANY($2::bigint[]) RETURNING bank_txn_id', [v.voucher_no, v.ledgerIds]);
      await client.query('UPDATE ao_bank_txn SET voucher_no = $1 WHERE id = ANY($2::bigint[])', [v.voucher_no, rows.map((r) => r.bank_txn_id).filter(Boolean)]);
    }
  }
  async function release(client, no) {
    if (!(await ready(client))) return;
    await client.query('UPDATE ao_fa_change SET voucher_no = NULL WHERE voucher_no = $1', [no]);
    await client.query('UPDATE ao_fa_depr_run SET voucher_no = NULL WHERE voucher_no = $1', [no]);
  }

  /** 月結：本月折舊已提列；財產目錄與總帳相符；盤點完成 */
  async function closeWarnings(client, period) {
    if (!(await ready(client))) return [];
    const out = [];
    const { rows: [run] } = await client.query('SELECT 1 FROM ao_fa_depr_run WHERE period = $1', [period]);
    const c = await deprCalc(client, period);
    out.push({ key: 'fadepr', title: '本月固定資產折舊已提列', ok: Boolean(run) || !c.items.length,
      detail: run || !c.items.length ? '' : `${period} 有 ${c.items.length} 項資產、${c.total} 元折舊尚未提列`, tab: 'fa' });
    const mv = await movement(period, period);
    const diffs = mv.rows.filter((r) => r.gl_cost !== r.cost_close || r.gl_acc !== r.acc_close)
      .map((r) => `${r.name}：成本 總帳 ${r.gl_cost}／財產目錄 ${r.cost_close}；累計折舊 總帳 ${r.gl_acc}／財產目錄 ${r.acc_close}`);
    out.push({ key: 'fagl', title: '財產目錄與總帳固定資產科目相符', ok: !diffs.length, detail: diffs.join('。'), tab: 'fa' });
    const { rows: [cb] } = await client.query(`SELECT count_no FROM ao_fa_count_batch WHERE status = '盤點中' LIMIT 1`);
    if (cb) out.push({ key: 'facount', title: '財產盤點已完成', ok: false, detail: `盤點 ${cb.count_no.trim()} 尚未完成`, tab: 'fa' });
    return out;
  }

  return {
    VTYPES, THRESHOLD, threshold, addTx, listCategories, saveCategory, list, get, add, edit, move, cancel, dispose, undispose,
    deprPreview, deprRun, deprCancel, deprRuns, movement, countStart, countList, countItems, countSet, countFinish,
    pending, pendingCount, build, writeback, release, closeWarnings,
  };
};

module.exports.monthDepr = monthDepr;
module.exports.lastDayOf = lastDayOf;
