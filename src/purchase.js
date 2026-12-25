/**
 * 庶務採購（第六階段 v1.15）
 *
 * 流程：請購 PR → 簽核 → 採購 PO（附報價）→ 簽核 → 驗收 → 請款 AP（發票）→ 簽核 → 付款（匯款）
 *   同一位操作者可以連續完成多個步驟（存檔並送簽、有權限者可直接核准）
 *   房租、水電、郵電等固定支出可不經請購／採購，直接請款
 *
 * 授權分權表 ao_pu_auth：單據別 × 金額上限 → 核准層級（1 部門主管、2 處長、3 總經理、4 董事長）
 *   授權人員 ao_pu_approver：部門主管核准本部門；處長核准本處及所屬部門；總經理、董事長不限部門
 * 參數 ao_pu_param：報價門檻與家數、資本化門檻、扣繳稅率、補充保費、付款天數、可否核准自己的單據
 *
 * 固定資產：品項類別有對應資產類別、且單價達資本化門檻 → 驗收時逐件建立資產卡片（來源「採購」）
 *   資產的總帳由請款傳票入帳（借 資產科目），固定資產作業不另開取得傳票
 *
 * 傳票
 *   APBILL 應付立帳  轉帳傳票（立帳日）：借 費用（依部門）／固定資產／貸 應付帳款－廠商 2113（子帳＝廠商代號）
 *   APPAY  廠商付款  支出傳票（付款日）：借 應付帳款－廠商／貸 銀行存款（實付）、代扣稅款 2171、代扣補充保費 2173
 */

const VTYPES = {
  APBILL: { kind: '轉帳傳票', label: '應付立帳' },
  APPAY: { kind: '支出傳票', label: '廠商付款' },
};
const AP_ACCT = '2113';
const WHT_ACCT = '2171';
const NHI_ACCT = '2173';
const LEVELS = { 1: '部門主管', 2: '處長', 3: '總經理', 4: '董事長' };
const INCOME = { '9A': '執行業務所得', '9B': '稿費', 51: '租賃所得', 92: '其他所得' };
const NHI_TYPES = ['9A', '9B', '51'];
const DOCS = {
  PR: { tbl: 'ao_pr', no: 'pr_no', label: '請購單', dayCol: 'req_date' },
  PO: { tbl: 'ao_po', no: 'po_no', label: '採購單', dayCol: 'po_date' },
  AP: { tbl: 'ao_ap', no: 'ap_no', label: '請款單', dayCol: 'ap_date' },
};

/** 代扣所得稅、補充保費（純函式） */
function withholding({ kind, income_type: it, amount }, pm) {
  if (kind !== '個人' || !INCOME[it]) return { wht: 0, nhi: 0 };
  let wht = Math.round(amount * pm.wht_rate);
  if (wht <= pm.wht_free) wht = 0;
  const nhi = NHI_TYPES.includes(it) && amount >= pm.nhi_min ? Math.round(amount * pm.nhi_rate) : 0;
  return { wht, nhi };
}

module.exports = function make({ tx, q, DbError, assertOpen, taipeiToday, roc, trimRow, POSTED, FA }) {
  const n = (v) => Math.round(Number(v) || 0);
  const d10 = (v) => (v ? (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10) : null);
  const t = (v) => String(v ?? '').trim();
  const str = (v, max) => t(v).slice(0, max);
  const bad = (msg) => new DbError(400, msg);
  const addDays = (d, k) => new Date(Date.parse(d) + k * 86400000).toISOString().slice(0, 10);
  function day(v, what, optional) {
    const s = t(v);
    if (!s && optional) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    if (/^\d{7}$/.test(s)) return `${Number(s.slice(0, 3)) + 1911}-${s.slice(3, 5)}-${s.slice(5, 7)}`;
    throw bad(`${what}格式錯誤（民國年月日 7 碼）`);
  }
  function money(v, what, allowZero = true) {
    const x = Number(String(v ?? '').replace(/,/g, ''));
    if (!Number.isInteger(x) || x < 0 || (!allowZero && x === 0)) throw bad(`${what}需為${allowZero ? '0 或' : ''}正整數`);
    return x;
  }
  const mask = (s, keep = 4) => { const x = t(s); return x.length > keep ? `${'*'.repeat(x.length - keep)}${x.slice(-keep)}` : x; };
  const row = (r) => {
    const x = trimRow(r);
    for (const k of Object.keys(x)) {
      if (/^(id|.*_id)$/.test(k) && k !== 'tax_id' && x[k] !== null && x[k] !== undefined && !Array.isArray(x[k])) x[k] = Number(x[k]);
      if (['amount', 'price', 'wht', 'nhi', 'net', 'max_amount'].includes(k) && x[k] !== null) x[k] = n(x[k]);
      if (['qty', 'recv_qty'].includes(k)) x[k] = Number(x[k]);
      if (x[k] instanceof Date) x[k] = d10(x[k]);
    }
    return x;
  };

  async function nextNo(client, prefix, d) {
    const { rows: [r] } = await client.query(
      `INSERT INTO policy_no_seq (prefix, day, last) VALUES ($1, $2, 1)
       ON CONFLICT (prefix, day) DO UPDATE SET last = policy_no_seq.last + 1 RETURNING last`, [prefix, d]);
    return `${prefix}${roc(d)}${String(r.last).padStart(4, '0')}`;
  }
  async function params(client) {
    const run = client ? (s) => client.query(s).then((r) => r.rows) : (s) => q(s);
    return Object.fromEntries((await run('SELECT key, value FROM ao_pu_param')).map((r) => [r.key.trim(), Number(r.value)]));
  }

  // ═════════ 基本資料 ═════════
  async function depts() { return (await q('SELECT * FROM ao_dept ORDER BY sort, code')).map(row); }
  async function saveDept(b) {
    const p = { code: str(b.code, 8).toUpperCase(), name: str(b.name, 30), parent_code: str(b.parent_code, 8).toUpperCase(), kind: str(b.kind, 4) || '部', sort: Number(b.sort) || 0, active: b.active !== false };
    if (!/^[A-Z0-9]{2,8}$/.test(p.code)) throw bad('部門代號為 2～8 碼英數字');
    if (!p.name) throw bad('請輸入部門名稱');
    if (p.parent_code === p.code) throw bad('上層部門不可是自己');
    if (p.parent_code && !(await q('SELECT 1 FROM ao_dept WHERE code = $1', [p.parent_code])).length) throw bad('上層部門不存在');
    await q(`INSERT INTO ao_dept (code, name, parent_code, kind, sort, active) VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, parent_code = EXCLUDED.parent_code, kind = EXCLUDED.kind, sort = EXCLUDED.sort, active = EXCLUDED.active RETURNING code`,
    [p.code, p.name, p.parent_code, p.kind, p.sort, p.active]);
    return { code: p.code };
  }

  async function approvers() {
    return (await q('SELECT a.*, d.name AS dept_name FROM ao_pu_approver a LEFT JOIN ao_dept d ON d.code = a.dept_code ORDER BY a.level DESC, a.dept_code, a.emp_code')).map(row);
  }
  async function saveApprover(b) {
    const p = { emp_code: str(b.emp_code, 10).toUpperCase(), name: str(b.name, 30), dept_code: str(b.dept_code, 8), title: str(b.title, 20), level: Number(b.level), active: b.active !== false };
    if (!p.emp_code) throw bad('請輸入員工代號');
    if (!p.name) throw bad('請輸入姓名');
    if (!LEVELS[p.level]) throw bad('核准層級請選 1～4');
    if (!(await q('SELECT 1 FROM ao_dept WHERE code = $1', [p.dept_code])).length) throw bad('部門不存在');
    await q(`INSERT INTO ao_pu_approver (emp_code, name, dept_code, title, level, active) VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (emp_code) DO UPDATE SET name = EXCLUDED.name, dept_code = EXCLUDED.dept_code, title = EXCLUDED.title, level = EXCLUDED.level, active = EXCLUDED.active RETURNING emp_code`,
    [p.emp_code, p.name, p.dept_code, p.title || LEVELS[p.level], p.level, p.active]);
    return { emp_code: p.emp_code };
  }

  async function authList() { return (await q('SELECT * FROM ao_pu_auth ORDER BY doc_type, max_amount NULLS LAST')).map(row); }
  /** 整組取代某單據別的授權表：rows [{ max_amount|null, level }]，金額遞增、層級遞增，最後一列無上限 */
  async function saveAuth(b) {
    const docType = str(b.doc_type, 2);
    if (!DOCS[docType]) throw bad('單據別錯誤');
    const rows = (Array.isArray(b.rows) ? b.rows : []).map((r) => ({
      max: r.max_amount === null || r.max_amount === '' || r.max_amount === undefined ? null : money(r.max_amount, '金額上限', false), level: Number(r.level) }));
    if (!rows.length) throw bad('至少一列');
    rows.forEach((r, i) => {
      if (!LEVELS[r.level]) throw bad(`第 ${i + 1} 列：層級請選 1～4`);
      if (i < rows.length - 1 && r.max === null) throw bad('只有最後一列可以「無上限」');
      if (i > 0 && (r.max !== null && r.max <= rows[i - 1].max)) throw bad('金額上限需由小到大');
      if (i > 0 && r.level < rows[i - 1].level) throw bad('金額越高，核准層級不可越低');
    });
    if (rows[rows.length - 1].max !== null) throw bad('最後一列需為「無上限」');
    return tx(async (client) => {
      await client.query('DELETE FROM ao_pu_auth WHERE doc_type = $1', [docType]);
      for (const r of rows) await client.query('INSERT INTO ao_pu_auth (doc_type, max_amount, level) VALUES ($1, $2, $3)', [docType, r.max, r.level]);
      return { doc_type: docType, cnt: rows.length };
    });
  }

  async function paramList() { return (await q('SELECT * FROM ao_pu_param ORDER BY key')).map((r) => ({ key: r.key.trim(), value: Number(r.value), label: r.label.trim() })); }
  async function saveParams(b) {
    const vals = b.values || {};
    return tx(async (client) => {
      const { rows } = await client.query('SELECT key FROM ao_pu_param');
      const keys = rows.map((r) => r.key.trim());
      for (const [k, v] of Object.entries(vals)) {
        if (!keys.includes(k)) throw bad(`參數 ${k} 不存在`);
        const x = Number(v);
        if (!Number.isFinite(x) || x < 0) throw bad(`參數 ${k} 需為 0 以上的數字`);
        if (/rate$/.test(k) && x >= 1) throw bad(`${k} 是比率，請輸入小數（例 0.1＝10%）`);
        await client.query('UPDATE ao_pu_param SET value = $2 WHERE key = $1', [k, x]);
      }
      return { cnt: Object.keys(vals).length };
    });
  }

  async function itemCats() {
    return (await q(`SELECT c.*, g.name AS exp_name, f.name AS fa_name FROM ao_pu_item_cat c LEFT JOIN gl_accounts g ON g.code = c.exp_code
        LEFT JOIN ao_fa_category f ON f.code = c.fa_category ORDER BY (c.fa_category <> ''), c.code`)).map(row);
  }
  async function saveItemCat(b) {
    const p = { code: str(b.code, 6).toUpperCase(), name: str(b.name, 30), exp_code: str(b.exp_code, 10), fa_category: str(b.fa_category, 6).toUpperCase(), active: b.active !== false };
    if (!/^[A-Z0-9]{2,6}$/.test(p.code)) throw bad('類別代號為 2～6 碼英數字');
    if (!p.name) throw bad('請輸入類別名稱');
    const [g] = await q('SELECT ctrl, active, category FROM gl_accounts WHERE code = $1', [p.exp_code]);
    if (!g || !g.active) throw bad(`費用科目 ${p.exp_code} 不存在或已停用`);
    if (g.ctrl) throw bad(`${p.exp_code} 是控制科目，不能當費用科目`);
    if (p.fa_category && !(await q('SELECT 1 FROM ao_fa_category WHERE code = $1 AND active', [p.fa_category])).length) throw bad('固定資產類別不存在');
    await q(`INSERT INTO ao_pu_item_cat (code, name, exp_code, fa_category, active) VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, exp_code = EXCLUDED.exp_code, fa_category = EXCLUDED.fa_category, active = EXCLUDED.active RETURNING code`,
    [p.code, p.name, p.exp_code, p.fa_category, p.active]);
    return { code: p.code };
  }

  async function vendors({ kw, all } = {}) {
    const rows = await q(`SELECT * FROM ao_vendor WHERE ($1 = '' OR code ILIKE $1 OR name ILIKE $1 OR tax_id ILIKE $1) AND ($2 OR active) ORDER BY code`,
      [kw ? `%${kw}%` : '', Boolean(all)]);
    return rows.map((r) => { const x = row(r); x.bank_account_masked = mask(x.bank_account); x.tax_id_masked = x.kind === '個人' ? mask(x.tax_id, 3) : x.tax_id; delete x.bank_account; delete x.tax_id; return x; });
  }
  async function vendor(code) {
    const [v] = await q('SELECT * FROM ao_vendor WHERE code = $1', [code]);
    if (!v) throw new DbError(404, '查無廠商');
    return row(v);
  }
  async function saveVendor(b) {
    const p = { code: str(b.code, 8).toUpperCase(), name: str(b.name, 60), kind: b.kind === '個人' ? '個人' : '公司', tax_id: str(b.tax_id, 10).toUpperCase(),
      contact: str(b.contact, 30), phone: str(b.phone, 20), email: str(b.email, 60), address: str(b.address, 100),
      bank_code: str(b.bank_code, 7), bank_account: str(b.bank_account, 20).replace(/[\s-]/g, ''), account_name: str(b.account_name, 60),
      pay_days: b.pay_days === '' || b.pay_days === null || b.pay_days === undefined ? null : Number(b.pay_days),
      income_type: str(b.income_type, 2), active: b.active !== false, memo: str(b.memo, 100) };
    if (!p.name) throw bad('請輸入廠商名稱');
    if (p.kind === '公司' && p.tax_id && !/^\d{8}$/.test(p.tax_id)) throw bad('統一編號為 8 碼數字');
    if (p.kind === '個人' && !/^[A-Z][A-Z0-9]\d{8}$/.test(p.tax_id)) throw bad('個人請輸入身分證字號或居留證號（扣繳申報用）');
    if (p.kind === '個人' && p.income_type && !INCOME[p.income_type]) throw bad('所得類別請選 9A／9B／51／92');
    if (p.kind === '公司') p.income_type = '';
    if (p.bank_code && !/^\d{3,7}$/.test(p.bank_code)) throw bad('受款銀行代碼為 3～7 碼數字');
    if (p.bank_account && !/^\d{6,16}$/.test(p.bank_account)) throw bad('受款帳號為 6～16 碼數字');
    if (p.pay_days !== null && (!Number.isInteger(p.pay_days) || p.pay_days < 0 || p.pay_days > 180)) throw bad('付款天數為 0～180');
    return tx(async (client) => {
      if (!p.code) {
        const { rows: [m] } = await client.query(`SELECT COALESCE(MAX(substr(code, 2)::int), 0) + 1 AS k FROM ao_vendor WHERE code ~ '^V[0-9]+$'`);
        p.code = `V${String(m.k).padStart(4, '0')}`;
      } else if (!/^[A-Z0-9]{2,8}$/.test(p.code)) throw bad('廠商代號為 2～8 碼英數字');
      const { rows: [old] } = await client.query('SELECT bank_account, tax_id FROM ao_vendor WHERE code = $1', [p.code]);
      // 編輯時帳號／證號欄空白＝不變（畫面只顯示遮罩）
      if (old && b.keep_secret) { if (!p.bank_account) p.bank_account = old.bank_account.trim(); if (!p.tax_id) p.tax_id = old.tax_id.trim(); }
      if (p.tax_id) {
        const { rows: [dup] } = await client.query('SELECT code FROM ao_vendor WHERE tax_id = $1 AND code <> $2', [p.tax_id, p.code]);
        if (dup) throw new DbError(409, `統編／證號已用於廠商 ${dup.code.trim()}`);
      }
      await client.query(
        `INSERT INTO ao_vendor (code, name, kind, tax_id, contact, phone, email, address, bank_code, bank_account, account_name, pay_days, income_type, active, memo)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, kind = EXCLUDED.kind, tax_id = EXCLUDED.tax_id, contact = EXCLUDED.contact, phone = EXCLUDED.phone,
           email = EXCLUDED.email, address = EXCLUDED.address, bank_code = EXCLUDED.bank_code, bank_account = EXCLUDED.bank_account, account_name = EXCLUDED.account_name,
           pay_days = EXCLUDED.pay_days, income_type = EXCLUDED.income_type, active = EXCLUDED.active, memo = EXCLUDED.memo`,
        [p.code, p.name, p.kind, p.tax_id, p.contact, p.phone, p.email, p.address, p.bank_code, p.bank_account, p.account_name, p.pay_days, p.income_type, p.active, p.memo]);
      return { code: p.code };
    });
  }

  // ═════════ 簽核 ═════════
  async function needLevel(client, docType, amount) {
    const { rows } = await client.query('SELECT max_amount, level FROM ao_pu_auth WHERE doc_type = $1 ORDER BY max_amount NULLS LAST', [docType]);
    const r = rows.find((x) => x.max_amount === null || amount <= n(x.max_amount));
    if (!r) throw new DbError(409, `授權分權表沒有${DOCS[docType].label} ${amount} 元的核准層級，請先設定`);
    return Number(r.level);
  }
  /** 授權人員能否核准某部門某層級的單據 */
  async function scopeOk(client, appr, deptCode, level) {
    if (!appr || appr.level < level) return false;
    if (appr.level >= 3) return true;
    const mine = appr.dept_code.trim();
    if (mine === deptCode) return true;
    if (appr.level === 2) {
      let cur = deptCode;
      for (let i = 0; i < 6 && cur; i += 1) {
        const { rows: [d] } = await client.query('SELECT parent_code FROM ao_dept WHERE code = $1', [cur]);
        cur = d ? d.parent_code.trim() : '';
        if (cur === mine) return true;
      }
    }
    return false;
  }
  async function sign(client, docType, id, action, user, level = 0, memo = '') {
    await client.query('INSERT INTO ao_pu_sign (doc_type, doc_id, action, emp_code, emp_name, level, memo) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [docType, id, action, user.c || '', user.n || '', level, String(memo || '').slice(0, 100)]);
  }
  async function lockDoc(client, docType, id) {
    const D = DOCS[docType];
    if (!D) throw bad('單據別錯誤');
    const { rows: [d] } = await client.query(`SELECT * FROM ${D.tbl} WHERE id = $1 FOR UPDATE`, [id]);
    if (!d) throw new DbError(404, `查無${D.label}`);
    return d;
  }
  async function signs(docType, id) {
    return (await q('SELECT * FROM ao_pu_sign WHERE doc_type = $1 AND doc_id = $2 ORDER BY id', [docType, id])).map(row);
  }

  /** 送簽前檢查（各單據） */
  async function checkSubmit(client, docType, d) {
    if (n(d.amount) <= 0) throw bad('金額需大於 0');
    if (docType === 'PO') {
      const pm = await params(client);
      if (n(d.amount) >= pm.quote_min && !t(d.quote_reason)) {
        const { rows: qs } = await client.query('SELECT selected FROM ao_po_quote WHERE po_id = $1', [d.id]);
        if (qs.length < pm.quote_count) throw bad(`採購金額達 ${pm.quote_min} 元，需附 ${pm.quote_count} 家報價（或填寫報價不足說明）`);
        if (!qs.some((x) => x.selected)) throw bad('請勾選得標的報價');
      }
    }
  }
  async function submit(docType, id, user, alsoApprove) {
    const r = await tx(async (client) => {
      const d = await lockDoc(client, docType, id);
      if (!['草稿', '退回'].includes(d.status.trim())) throw new DbError(409, `狀態為「${d.status.trim()}」，不能送簽`);
      await checkSubmit(client, docType, d);
      const level = await needLevel(client, docType, n(d.amount));
      await client.query(`UPDATE ${DOCS[docType].tbl} SET status = '簽核中', need_level = $2 WHERE id = $1`, [id, level]);
      await sign(client, docType, id, '送簽', user, 0, `${n(d.amount)} 元，需 ${LEVELS[level]}核准`);
      return { id, need_level: level, need_label: LEVELS[level] };
    });
    if (alsoApprove) {
      const can = await canApprove(docType, id, user);
      if (can.ok) { await approve(docType, id, user, ''); r.approved = true; } else r.approve_note = can.reason;
    }
    return r;
  }
  async function canApprove(docType, id, user, client) {
    const run = async (c) => {
      const { rows: [d] } = await c.query(`SELECT * FROM ${DOCS[docType].tbl} WHERE id = $1`, [id]);
      if (!d) return { ok: false, reason: '查無單據' };
      const { rows: [a] } = await c.query('SELECT * FROM ao_pu_approver WHERE emp_code = $1 AND active', [user.c || '']);
      if (!a) return { ok: false, reason: `${user.c || ''} 不在授權人員名單` };
      if (!(await scopeOk(c, a, d.dept_code.trim(), d.need_level))) return { ok: false, reason: `需${LEVELS[d.need_level]}以上、且有權核准 ${d.dept_code.trim()} 部門` };
      const pm = await params(c);
      if (!pm.self_approve && d.created_by.trim() === (user.c || '')) return { ok: false, reason: '不能核准自己建立的單據（參數 self_approve＝0）' };
      return { ok: true, level: a.level };
    };
    if (client) return run(client);
    return tx(run);
  }
  async function approve(docType, id, user, memo) {
    return tx(async (client) => {
      const d = await lockDoc(client, docType, id);
      if (d.status.trim() !== '簽核中') throw new DbError(409, `狀態為「${d.status.trim()}」，不是簽核中`);
      const can = await canApprove(docType, id, user, client);
      if (!can.ok) throw new DbError(403, `無權核准：${can.reason}`);
      if (docType === 'AP') await apOnApprove(client, d);
      await client.query(`UPDATE ${DOCS[docType].tbl} SET status = '已核准' WHERE id = $1`, [id]);
      await sign(client, docType, id, '核准', user, can.level, memo);
      return { id, status: '已核准' };
    });
  }
  async function reject(docType, id, user, memo) {
    return tx(async (client) => {
      const d = await lockDoc(client, docType, id);
      if (d.status.trim() !== '簽核中') throw new DbError(409, '不是簽核中');
      const can = await canApprove(docType, id, user, client);
      if (!can.ok) throw new DbError(403, `無權退回：${can.reason}`);
      if (!t(memo)) throw bad('請輸入退回原因');
      await client.query(`UPDATE ${DOCS[docType].tbl} SET status = '退回' WHERE id = $1`, [id]);
      await sign(client, docType, id, '退回', user, can.level, memo);
      return { id, status: '退回' };
    });
  }
  async function recall(docType, id, user) {
    return tx(async (client) => {
      const d = await lockDoc(client, docType, id);
      if (d.status.trim() !== '簽核中') throw new DbError(409, '不是簽核中');
      await client.query(`UPDATE ${DOCS[docType].tbl} SET status = '草稿' WHERE id = $1`, [id]);
      await sign(client, docType, id, '撤回', user);
      return { id, status: '草稿' };
    });
  }
  /** 待我簽核 */
  async function inbox(user) {
    const out = [];
    for (const [docType, D] of Object.entries(DOCS)) {
      const rows = await q(`SELECT id FROM ${D.tbl} WHERE status = '簽核中' ORDER BY id`);
      for (const r of rows) {
        const c = await canApprove(docType, Number(r.id), user);
        if (c.ok) {
          const [d] = await q(`SELECT x.*, dp.name AS dept_name${docType === 'PR' ? '' : ', v.name AS vendor_name'} FROM ${D.tbl} x LEFT JOIN ao_dept dp ON dp.code = x.dept_code
            ${docType === 'PR' ? '' : 'LEFT JOIN ao_vendor v ON v.code = x.vendor_code'} WHERE x.id = $1`, [r.id]);
          const x = row(d);
          out.push({ doc_type: docType, label: D.label, id: x.id, no: x[D.no], dept_name: x.dept_name, vendor_name: x.vendor_name || '', amount: x.amount,
            need_level: x.need_level, day: x[D.dayCol], purpose: x.purpose || x.memo || '' });
        }
      }
    }
    return out;
  }

  // ═════════ 明細檢查 ═════════
  async function catMap(client) {
    const { rows } = await client.query('SELECT * FROM ao_pu_item_cat');
    return Object.fromEntries(rows.map((r) => [r.code.trim(), row(r)]));
  }
  async function checkDept(client, code) {
    const { rows: [d] } = await client.query('SELECT active FROM ao_dept WHERE code = $1', [code]);
    if (!d || !d.active) throw bad(`部門 ${code || '（空白）'} 不存在或已停用`);
  }
  function itemLines(list, cats) {
    if (!Array.isArray(list) || !list.length) throw bad('請至少輸入一個品項');
    if (list.length > 100) throw bad('品項最多 100 列');
    return list.map((l, i) => {
      const k = i + 1;
      const c = cats[str(l.item_cat, 6)];
      if (!c || !c.active) throw bad(`第 ${k} 列：請選品項類別`);
      const name = str(l.item_name, 60);
      if (!name) throw bad(`第 ${k} 列：請輸入品名`);
      const qty = Number(String(l.qty ?? '').replace(/,/g, ''));
      if (!(qty > 0) || Math.round(qty * 100) !== qty * 100) throw bad(`第 ${k} 列：數量需大於 0（最多 2 位小數）`);
      const price = money(l.price, `第 ${k} 列：單價`);
      return { id: l.id ? Number(l.id) : null, pr_line_id: l.pr_line_id ? Number(l.pr_line_id) : null, item_cat: c.code, item_name: name, spec: str(l.spec, 100), qty, unit: str(l.unit, 6), price, amount: Math.round(qty * price) };
    });
  }

  // ═════════ 請購 ═════════
  async function savePR(b, user) {
    return tx(async (client) => {
      const cats = await catMap(client);
      const p = { dept_code: str(b.dept_code, 8), requester: str(b.requester, 30) || user.n || '', req_date: day(b.req_date || taipeiToday(), '請購日'),
        need_date: day(b.need_date, '需用日', true), purpose: str(b.purpose, 100) };
      await checkDept(client, p.dept_code);
      if (!p.purpose) throw bad('請輸入請購用途');
      const lines = itemLines(b.lines, cats);
      const amount = lines.reduce((s, l) => s + l.amount, 0);
      let id = b.id ? Number(b.id) : null; let no;
      if (id) {
        const d = await lockDoc(client, 'PR', id);
        if (!['草稿', '退回'].includes(d.status.trim())) throw new DbError(409, `狀態為「${d.status.trim()}」，不能修改`);
        await client.query('UPDATE ao_pr SET dept_code = $2, requester = $3, req_date = $4, need_date = $5, purpose = $6, amount = $7 WHERE id = $1',
          [id, p.dept_code, p.requester, p.req_date, p.need_date, p.purpose, amount]);
        await client.query('DELETE FROM ao_pr_line WHERE pr_id = $1', [id]);
        no = d.pr_no.trim();
      } else {
        no = await nextNo(client, 'PR', p.req_date);
        const { rows: [r] } = await client.query(
          `INSERT INTO ao_pr (pr_no, dept_code, requester, req_date, need_date, purpose, amount, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [no, p.dept_code, p.requester, p.req_date, p.need_date, p.purpose, amount, user.c || '']);
        id = Number(r.id);
      }
      for (const [i, l] of lines.entries()) {
        await client.query('INSERT INTO ao_pr_line (pr_id, line_no, item_cat, item_name, spec, qty, unit, price, amount) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
          [id, i + 1, l.item_cat, l.item_name, l.spec, l.qty, l.unit, l.price, l.amount]);
      }
      return { id, pr_no: no, amount };
    }).then(async (r) => (b.submit ? { ...r, ...(await submit('PR', r.id, user, b.approve)) } : r));
  }
  async function getPR(id) {
    const [d] = await q('SELECT p.*, dp.name AS dept_name FROM ao_pr p LEFT JOIN ao_dept dp ON dp.code = p.dept_code WHERE p.id = $1', [id]);
    if (!d) throw new DbError(404, '查無請購單');
    const lines = (await q('SELECT l.*, c.name AS cat_name FROM ao_pr_line l LEFT JOIN ao_pu_item_cat c ON c.code = l.item_cat WHERE l.pr_id = $1 ORDER BY line_no', [id])).map(row);
    const pos = (await q(`SELECT id, po_no, status, amount FROM ao_po WHERE pr_id = $1 ORDER BY id`, [id])).map(row);
    return { ...row(d), lines, pos, signs: await signs('PR', id) };
  }
  async function listPR({ status, dept, kw, from, to } = {}) {
    return (await q(`SELECT p.*, dp.name AS dept_name, (SELECT po_no FROM ao_po o WHERE o.pr_id = p.id AND o.status <> '作廢' ORDER BY id DESC LIMIT 1) AS po_no
        FROM ao_pr p LEFT JOIN ao_dept dp ON dp.code = p.dept_code
       WHERE ($1 = '' OR p.status = $1) AND ($2 = '' OR p.dept_code = $2) AND ($3 = '' OR p.pr_no ILIKE $3 OR p.purpose ILIKE $3 OR p.requester ILIKE $3)
         AND ($4::date IS NULL OR p.req_date >= $4) AND ($5::date IS NULL OR p.req_date <= $5)
       ORDER BY p.id DESC LIMIT 300`, [status || '', dept || '', kw ? `%${kw}%` : '', from || null, to || null])).map(row);
  }
  async function voidPR(id, user, reason) {
    return tx(async (client) => {
      const d = await lockDoc(client, 'PR', id);
      if (['作廢', '已轉採購'].includes(d.status.trim())) throw new DbError(409, d.status.trim() === '作廢' ? '已作廢' : '已轉採購單，請先作廢採購單');
      await client.query(`UPDATE ao_pr SET status = '作廢' WHERE id = $1`, [id]);
      await sign(client, 'PR', id, '作廢', user, 0, reason);
      return { id };
    });
  }

  // ═════════ 採購 ═════════
  /** 已核准的請購單轉採購單（草稿） */
  async function poFromPR(b, user) {
    return tx(async (client) => {
      const pr = await lockDoc(client, 'PR', Number(b.pr_id));
      if (pr.status.trim() !== '已核准') throw new DbError(409, `請購單狀態為「${pr.status.trim()}」，核准後才能轉採購`);
      const vc = str(b.vendor_code, 8);
      const { rows: [v] } = await client.query('SELECT active FROM ao_vendor WHERE code = $1', [vc]);
      if (!v || !v.active) throw bad('請選廠商');
      const poDate = day(b.po_date || taipeiToday(), '採購日');
      const no = await nextNo(client, 'PO', poDate);
      const { rows: [r] } = await client.query(
        `INSERT INTO ao_po (po_no, pr_id, dept_code, vendor_code, po_date, amount, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [no, pr.id, pr.dept_code, vc, poDate, pr.amount, user.c || '']);
      await client.query(`INSERT INTO ao_po_line (po_id, pr_line_id, line_no, item_cat, item_name, spec, qty, unit, price, amount)
        SELECT $1, id, line_no, item_cat, item_name, spec, qty, unit, price, amount FROM ao_pr_line WHERE pr_id = $2 ORDER BY line_no`, [r.id, pr.id]);
      await client.query(`UPDATE ao_pr SET status = '已轉採購' WHERE id = $1`, [pr.id]);
      return { id: Number(r.id), po_no: no };
    });
  }
  async function savePO(b, user) {
    return tx(async (client) => {
      const id = Number(b.id);
      const d = await lockDoc(client, 'PO', id);
      if (!['草稿', '退回'].includes(d.status.trim())) throw new DbError(409, `狀態為「${d.status.trim()}」，不能修改`);
      const cats = await catMap(client);
      const vc = str(b.vendor_code, 8);
      const { rows: [v] } = await client.query('SELECT active FROM ao_vendor WHERE code = $1', [vc]);
      if (!v || !v.active) throw bad('請選廠商');
      const lines = itemLines(b.lines, cats);
      const amount = lines.reduce((s, l) => s + l.amount, 0);
      const quotes = (Array.isArray(b.quotes) ? b.quotes : []).filter((x) => t(x.vendor_name)).map((x, i) => ({
        vendor_name: str(x.vendor_name, 60), amount: money(x.amount, `報價 ${i + 1}：金額`, false), quote_date: day(x.quote_date, `報價 ${i + 1}：日期`, true), selected: Boolean(x.selected), memo: str(x.memo, 100) }));
      if (quotes.filter((x) => x.selected).length > 1) throw bad('得標報價只能勾一家');
      await client.query('UPDATE ao_po SET vendor_code = $2, po_date = $3, deliver_date = $4, amount = $5, quote_reason = $6, memo = $7 WHERE id = $1',
        [id, vc, day(b.po_date, '採購日'), day(b.deliver_date, '交貨日', true), amount, str(b.quote_reason, 100), str(b.memo, 100)]);
      await client.query('DELETE FROM ao_po_line WHERE po_id = $1', [id]);
      for (const [i, l] of lines.entries()) {
        await client.query('INSERT INTO ao_po_line (po_id, pr_line_id, line_no, item_cat, item_name, spec, qty, unit, price, amount) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
          [id, l.pr_line_id, i + 1, l.item_cat, l.item_name, l.spec, l.qty, l.unit, l.price, l.amount]);
      }
      await client.query('DELETE FROM ao_po_quote WHERE po_id = $1', [id]);
      for (const x of quotes) {
        await client.query('INSERT INTO ao_po_quote (po_id, vendor_name, amount, quote_date, selected, memo) VALUES ($1, $2, $3, $4, $5, $6)', [id, x.vendor_name, x.amount, x.quote_date, x.selected, x.memo]);
      }
      return { id, po_no: d.po_no.trim(), amount };
    }).then(async (r) => (b.submit ? { ...r, ...(await submit('PO', r.id, user, b.approve)) } : r));
  }
  async function getPO(id) {
    const [d] = await q(`SELECT o.*, dp.name AS dept_name, v.name AS vendor_name, p.pr_no FROM ao_po o LEFT JOIN ao_dept dp ON dp.code = o.dept_code
        LEFT JOIN ao_vendor v ON v.code = o.vendor_code LEFT JOIN ao_pr p ON p.id = o.pr_id WHERE o.id = $1`, [id]);
    if (!d) throw new DbError(404, '查無採購單');
    const lines = (await q(`SELECT l.*, c.name AS cat_name, c.fa_category FROM ao_po_line l LEFT JOIN ao_pu_item_cat c ON c.code = l.item_cat WHERE l.po_id = $1 ORDER BY line_no`, [id])).map(row);
    const quotes = (await q('SELECT * FROM ao_po_quote WHERE po_id = $1 ORDER BY id', [id])).map(row);
    const recvs = (await q(`SELECT r.*, (SELECT COALESCE(SUM(amount), 0) FROM ao_po_recv_line x WHERE x.recv_id = r.id)::bigint AS amount FROM ao_po_recv r WHERE r.po_id = $1 ORDER BY r.id`, [id])).map(row);
    const th = await FA.threshold({ query: (s, a) => q(s, a).then((rows) => ({ rows })) });
    return { ...row(d), lines, quotes, recvs, fa_threshold: th, signs: await signs('PO', id) };
  }
  async function listPO({ status, vendor, kw, from, to } = {}) {
    return (await q(`SELECT o.*, dp.name AS dept_name, v.name AS vendor_name, p.pr_no FROM ao_po o LEFT JOIN ao_dept dp ON dp.code = o.dept_code
        LEFT JOIN ao_vendor v ON v.code = o.vendor_code LEFT JOIN ao_pr p ON p.id = o.pr_id
       WHERE ($1 = '' OR o.status = $1 OR ($1 = '待驗收' AND o.status IN ('已核准', '部分驗收'))) AND ($2 = '' OR o.vendor_code = $2)
         AND ($3 = '' OR o.po_no ILIKE $3 OR v.name ILIKE $3 OR o.memo ILIKE $3) AND ($4::date IS NULL OR o.po_date >= $4) AND ($5::date IS NULL OR o.po_date <= $5)
       ORDER BY o.id DESC LIMIT 300`, [status || '', vendor || '', kw ? `%${kw}%` : '', from || null, to || null])).map(row);
  }
  async function voidPO(id, user, reason) {
    return tx(async (client) => {
      const d = await lockDoc(client, 'PO', id);
      if (d.status.trim() === '作廢') throw new DbError(409, '已作廢');
      const { rows: [r] } = await client.query(`SELECT count(*)::int AS k FROM ao_po_recv WHERE po_id = $1 AND status = '有效'`, [id]);
      if (r.k) throw new DbError(409, '已有驗收單，請先作廢驗收單（或用「結案」）');
      await client.query(`UPDATE ao_po SET status = '作廢' WHERE id = $1`, [id]);
      if (d.pr_id) await client.query(`UPDATE ao_pr SET status = '已核准' WHERE id = $1 AND status = '已轉採購'`, [d.pr_id]);
      await sign(client, 'PO', id, '作廢', user, 0, reason);
      return { id };
    });
  }
  /** 部分驗收後不再交貨：結案 */
  async function closePO(id, user, reason) {
    return tx(async (client) => {
      const d = await lockDoc(client, 'PO', id);
      if (!['已核准', '部分驗收'].includes(d.status.trim())) throw new DbError(409, `狀態為「${d.status.trim()}」`);
      await client.query(`UPDATE ao_po SET status = '結案' WHERE id = $1`, [id]);
      await sign(client, 'PO', id, '結案', user, 0, reason);
      return { id };
    });
  }
  async function poStatus(client, poId) {
    const { rows: [s] } = await client.query('SELECT SUM(qty) AS q, SUM(recv_qty) AS r FROM ao_po_line WHERE po_id = $1', [poId]);
    const st = Number(s.r) <= 0 ? '已核准' : Number(s.r) >= Number(s.q) ? '已驗收' : '部分驗收';
    await client.query(`UPDATE ao_po SET status = $2 WHERE id = $1 AND status IN ('已核准', '部分驗收', '已驗收')`, [poId, st]);
  }

  // ═════════ 驗收 ═════════
  async function createRecv(b, user) {
    return tx(async (client) => {
      const po = await lockDoc(client, 'PO', Number(b.po_id));
      if (!['已核准', '部分驗收'].includes(po.status.trim())) throw new DbError(409, `採購單狀態為「${po.status.trim()}」，核准後才能驗收`);
      const recvDate = day(b.recv_date || taipeiToday(), '驗收日');
      if (recvDate > taipeiToday()) throw bad('驗收日不可晚於今天');
      if (recvDate < d10(po.po_date)) throw bad('驗收日不可早於採購日');
      const { rows: pl } = await client.query(`SELECT l.*, c.fa_category FROM ao_po_line l JOIN ao_pu_item_cat c ON c.code = l.item_cat WHERE l.po_id = $1 FOR UPDATE OF l`, [po.id]);
      const th = await FA.threshold(client);
      const { rows: [v] } = await client.query('SELECT name FROM ao_vendor WHERE code = $1', [po.vendor_code]);
      const want = (Array.isArray(b.lines) ? b.lines : []).filter((l) => Number(l.qty) > 0);
      if (!want.length) throw bad('請輸入驗收數量');
      const no = await nextNo(client, 'RC', recvDate);
      const { rows: [r] } = await client.query(
        `INSERT INTO ao_po_recv (recv_no, po_id, recv_date, receiver, memo, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [no, po.id, recvDate, str(b.receiver, 30) || user.n || '', str(b.memo, 100), user.c || '']);
      let assets = 0;
      for (const w of want) {
        const l = pl.find((x) => String(x.id) === String(w.po_line_id));
        if (!l) throw bad('驗收品項不屬於這張採購單');
        const qty = Number(w.qty);
        const left = Number(l.qty) - Number(l.recv_qty);
        if (qty > left + 1e-9) throw bad(`${l.item_name.trim()}：驗收數量 ${qty} 超過未驗收數量 ${left}`);
        // 最後一批用餘額，避免四捨五入差額
        const { rows: [got] } = await client.query(`SELECT COALESCE(SUM(x.amount), 0)::bigint AS a FROM ao_po_recv_line x JOIN ao_po_recv r ON r.id = x.recv_id
          WHERE x.po_line_id = $1 AND r.status = '有效'`, [l.id]);
        const amount = Math.abs(qty - left) < 1e-9 ? n(l.amount) - n(got.a) : Math.round(qty * n(l.price));
        const isAsset = t(l.fa_category) && n(l.price) >= th;
        if (isAsset && !Number.isInteger(qty)) throw bad(`${l.item_name.trim()}：資產類品項數量需為整數（逐件建財產卡片）`);
        const { rows: [rl] } = await client.query(
          `INSERT INTO ao_po_recv_line (recv_id, po_line_id, qty, amount, location, custodian) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [r.id, l.id, qty, amount, str(w.location, 40), str(w.custodian, 30)]);
        if (isAsset) {
          const ids = [];
          for (let k = 0; k < qty; k += 1) {
            const cost = k === qty - 1 ? amount - n(l.price) * (qty - 1) : n(l.price);
            const a = await FA.addTx(client, { mode: 'purchase', category: t(l.fa_category), name: t(l.item_name), spec: t(l.spec), tag_no: '', acquire_date: recvDate, cost,
              location: str(w.location, 40), custodian: str(w.custodian, 30), vendor: v ? t(v.name) : '', invoice_no: '', memo: `採購 ${t(po.po_no)}`, recv_line_id: Number(rl.id), ref: no }, user.c);
            ids.push(a.id);
          }
          await client.query('UPDATE ao_po_recv_line SET fa_ids = $2::bigint[] WHERE id = $1', [rl.id, ids]);
          assets += ids.length;
        }
        await client.query('UPDATE ao_po_line SET recv_qty = recv_qty + $2 WHERE id = $1', [l.id, qty]);
      }
      await poStatus(client, po.id);
      return { id: Number(r.id), recv_no: no, assets };
    });
  }
  async function getRecv(id) {
    const [r] = await q(`SELECT r.*, o.po_no, o.vendor_code, v.name AS vendor_name FROM ao_po_recv r JOIN ao_po o ON o.id = r.po_id LEFT JOIN ao_vendor v ON v.code = o.vendor_code WHERE r.id = $1`, [id]);
    if (!r) throw new DbError(404, '查無驗收單');
    const lines = (await q(`SELECT x.*, l.item_name, l.spec, l.unit, l.price, a.ap_no FROM ao_po_recv_line x JOIN ao_po_line l ON l.id = x.po_line_id
        LEFT JOIN ao_ap_line al ON al.id = x.ap_line_id LEFT JOIN ao_ap a ON a.id = al.ap_id WHERE x.recv_id = $1 ORDER BY l.line_no`, [id])).map(row);
    for (const l of lines) {
      l.fa_ids = (l.fa_ids || []).map(Number);
      l.assets = l.fa_ids.length ? (await q('SELECT id, asset_no, status FROM ao_fa_asset WHERE id = ANY($1::bigint[]) ORDER BY id', [l.fa_ids])).map(row) : [];
    }
    return { ...row(r), lines };
  }
  async function voidRecv(id, user, reason) {
    return tx(async (client) => {
      const { rows: [r] } = await client.query('SELECT * FROM ao_po_recv WHERE id = $1 FOR UPDATE', [id]);
      if (!r) throw new DbError(404, '查無驗收單');
      if (r.status.trim() !== '有效') throw new DbError(409, '已作廢');
      const { rows: lines } = await client.query('SELECT * FROM ao_po_recv_line WHERE recv_id = $1', [id]);
      if (lines.some((l) => l.ap_line_id)) throw new DbError(409, '已請款，請先作廢請款單');
      const fa = lines.flatMap((l) => (l.fa_ids || []).map(Number));
      if (fa.length) {
        const { rows: [dp] } = await client.query('SELECT count(*)::int AS k FROM ao_fa_depr WHERE asset_id = ANY($1::bigint[])', [fa]);
        if (dp.k) throw new DbError(409, '驗收產生的固定資產已提列折舊，不能作廢驗收（請用資產處分）');
        const { rows: [ds] } = await client.query(`SELECT count(*)::int AS k FROM ao_fa_asset WHERE id = ANY($1::bigint[]) AND status NOT IN ('使用中', '閒置')`, [fa]);
        if (ds.k) throw new DbError(409, '驗收產生的固定資產已處分');
        await assertOpen(client, d10(r.recv_date), '作廢驗收');
        await client.query(`UPDATE ao_fa_asset SET status = '作廢', memo = left(memo || ' 驗收作廢', 100) WHERE id = ANY($1::bigint[])`, [fa]);
      }
      for (const l of lines) await client.query('UPDATE ao_po_line SET recv_qty = recv_qty - $2 WHERE id = $1', [l.po_line_id, l.qty]);
      await client.query(`UPDATE ao_po_recv SET status = '作廢', memo = left(memo || ' 作廢：' || $2, 100) WHERE id = $1`, [id, `${String(reason || '').slice(0, 40)}（${user.c || ''}）`]);
      await poStatus(client, r.po_id);
      return { id };
    });
  }
  /** 已驗收、尚未請款的明細（請款選取用） */
  async function unbilled(vendorCode) {
    return (await q(`SELECT x.id AS recv_line_id, x.qty, x.amount, x.fa_ids, r.recv_no, r.recv_date, o.po_no, o.vendor_code, o.dept_code, v.name AS vendor_name,
        l.item_cat, l.item_name, l.spec, l.unit, c.name AS cat_name
        FROM ao_po_recv_line x JOIN ao_po_recv r ON r.id = x.recv_id JOIN ao_po o ON o.id = r.po_id JOIN ao_po_line l ON l.id = x.po_line_id
        LEFT JOIN ao_vendor v ON v.code = o.vendor_code LEFT JOIN ao_pu_item_cat c ON c.code = l.item_cat
       WHERE r.status = '有效' AND x.ap_line_id IS NULL AND ($1 = '' OR o.vendor_code = $1) ORDER BY r.recv_date, r.id, l.line_no`, [vendorCode || ''])).map((r) => {
      const x = row(r); x.fa_ids = (x.fa_ids || []).map(Number); return x;
    });
  }

  // ═════════ 請款（應付帳款）═════════
  async function saveAP(b, user) {
    return tx(async (client) => {
      const cats = await catMap(client);
      const pm = await params(client);
      const { rows: [v] } = await client.query('SELECT * FROM ao_vendor WHERE code = $1', [str(b.vendor_code, 8)]);
      if (!v || !v.active) throw bad('請選廠商');
      const p = { dept_code: str(b.dept_code, 8), ap_date: day(b.ap_date || taipeiToday(), '立帳日'), inv_no: str(b.inv_no, 20), inv_date: day(b.inv_date, '發票日', true),
        due_date: day(b.due_date, '付款到期日', true), income_type: v.kind.trim() === '個人' ? str(b.income_type, 2) || v.income_type.trim() : '', memo: str(b.memo, 100) };
      await checkDept(client, p.dept_code);
      if (p.income_type && !INCOME[p.income_type]) throw bad('所得類別請選 9A／9B／51／92');
      if (!p.due_date) p.due_date = addDays(p.inv_date || p.ap_date, v.pay_days ?? pm.pay_days);
      const th = await FA.threshold(client);
      const raw = Array.isArray(b.lines) ? b.lines : [];
      if (!raw.length) throw bad('請至少一列請款明細');
      let id = b.id ? Number(b.id) : null;
      if (id) {
        const d = await lockDoc(client, 'AP', id);
        if (!['草稿', '退回'].includes(d.status.trim())) throw new DbError(409, `狀態為「${d.status.trim()}」，不能修改`);
      }
      const lines = [];
      for (const [i, l] of raw.entries()) {
        const k = i + 1;
        const amount = money(l.amount, `第 ${k} 列：金額`, false);
        const dept = str(l.dept_code, 8) || p.dept_code;
        await checkDept(client, dept);
        if (l.recv_line_id) {
          const { rows: [x] } = await client.query(`SELECT x.*, l.item_cat, l.item_name, o.vendor_code, r.status, r.recv_no, f.asset_code
              FROM ao_po_recv_line x JOIN ao_po_recv r ON r.id = x.recv_id JOIN ao_po o ON o.id = r.po_id JOIN ao_po_line l ON l.id = x.po_line_id
              JOIN ao_pu_item_cat c ON c.code = l.item_cat LEFT JOIN ao_fa_category f ON f.code = c.fa_category WHERE x.id = $1 FOR UPDATE OF x`, [Number(l.recv_line_id)]);
          if (!x || x.status.trim() !== '有效') throw bad(`第 ${k} 列：驗收明細不存在或已作廢`);
          if (x.vendor_code.trim() !== v.code.trim()) throw bad(`第 ${k} 列：驗收單 ${x.recv_no.trim()} 不是這家廠商`);
          const { rows: [owner] } = x.ap_line_id ? await client.query('SELECT ap_id FROM ao_ap_line WHERE id = $1', [x.ap_line_id]) : { rows: [] };
          if (owner && Number(owner.ap_id) !== id) throw new DbError(409, `第 ${k} 列：驗收單 ${x.recv_no.trim()} 已請款`);
          const fa = (x.fa_ids || []).map(Number);
          lines.push({ recv_line_id: Number(x.id), item_cat: x.item_cat.trim(), description: str(l.description, 100) || `${x.item_name.trim()}（${x.recv_no.trim()}）`, dept_code: dept,
            account_code: fa.length ? x.asset_code.trim() : cats[x.item_cat.trim()].exp_code, amount, fa_ids: fa });
        } else {
          const c = cats[str(l.item_cat, 6)];
          if (!c || !c.active) throw bad(`第 ${k} 列：請選品項類別`);
          if (c.fa_category && amount >= th) throw bad(`第 ${k} 列：${c.name} 達資本化門檻 ${th} 元，請走採購、驗收（驗收時建財產卡片）`);
          if (!t(l.description)) throw bad(`第 ${k} 列：請輸入說明`);
          lines.push({ recv_line_id: null, item_cat: c.code, description: str(l.description, 100), dept_code: dept, account_code: c.exp_code, amount, fa_ids: [] });
        }
      }
      const amount = lines.reduce((s, l) => s + l.amount, 0);
      const { wht, nhi } = withholding({ kind: v.kind.trim(), income_type: p.income_type, amount }, pm);
      let no;
      if (id) {
        const { rows: [d] } = await client.query('SELECT ap_no FROM ao_ap WHERE id = $1', [id]);
        no = d.ap_no.trim();
        await client.query('UPDATE ao_po_recv_line SET ap_line_id = NULL WHERE ap_line_id IN (SELECT id FROM ao_ap_line WHERE ap_id = $1)', [id]);
        await client.query('DELETE FROM ao_ap_line WHERE ap_id = $1', [id]);
        await client.query(`UPDATE ao_ap SET vendor_code = $2, dept_code = $3, ap_date = $4, inv_no = $5, inv_date = $6, due_date = $7, amount = $8, income_type = $9,
          wht = $10, nhi = $11, net = $12, memo = $13 WHERE id = $1`,
        [id, v.code, p.dept_code, p.ap_date, p.inv_no, p.inv_date, p.due_date, amount, p.income_type, wht, nhi, amount - wht - nhi, p.memo]);
      } else {
        no = await nextNo(client, 'AP', p.ap_date);
        const { rows: [r] } = await client.query(
          `INSERT INTO ao_ap (ap_no, vendor_code, dept_code, ap_date, inv_no, inv_date, due_date, amount, income_type, wht, nhi, net, memo, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
          [no, v.code, p.dept_code, p.ap_date, p.inv_no, p.inv_date, p.due_date, amount, p.income_type, wht, nhi, amount - wht - nhi, p.memo, user.c || '']);
        id = Number(r.id);
      }
      for (const [i, l] of lines.entries()) {
        const { rows: [al] } = await client.query(
          `INSERT INTO ao_ap_line (ap_id, line_no, recv_line_id, item_cat, description, dept_code, account_code, amount, fa_ids) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::bigint[]) RETURNING id`,
          [id, i + 1, l.recv_line_id, l.item_cat, l.description, l.dept_code, l.account_code, l.amount, l.fa_ids]);
        if (l.recv_line_id) await client.query('UPDATE ao_po_recv_line SET ap_line_id = $2 WHERE id = $1', [l.recv_line_id, al.id]);
      }
      return { id, ap_no: no, amount, wht, nhi, net: amount - wht - nhi };
    }).then(async (r) => (b.submit ? { ...r, ...(await submit('AP', r.id, user, b.approve)) } : r));
  }
  /** 核准時：資產類請款金額與驗收不同 → 調整財產卡片成本（未提折舊才可） */
  async function apOnApprove(client, d) {
    const { rows: lines } = await client.query(`SELECT * FROM ao_ap_line WHERE ap_id = $1 AND cardinality(fa_ids) > 0`, [d.id]);
    for (const l of lines) {
      const ids = l.fa_ids.map(Number).sort((a, b) => a - b);
      const { rows: as } = await client.query('SELECT id, cost, status FROM ao_fa_asset WHERE id = ANY($1::bigint[]) ORDER BY id', [ids]);
      const sum = as.reduce((s, a) => s + n(a.cost), 0);
      if (sum === n(l.amount)) continue;
      const { rows: [dp] } = await client.query('SELECT count(*)::int AS k FROM ao_fa_depr WHERE asset_id = ANY($1::bigint[])', [ids]);
      if (dp.k) throw new DbError(409, `「${l.description.trim()}」請款 ${n(l.amount)} 元與財產成本 ${sum} 元不同，且已提列折舊；請以驗收金額請款或另行調整`);
      const each = Math.floor(n(l.amount) / as.length);
      for (const [k, a] of as.entries()) {
        const cost = k === as.length - 1 ? n(l.amount) - each * (as.length - 1) : each;
        if (cost <= 0) throw bad('請款金額太小');
        await client.query('UPDATE ao_fa_asset SET cost = $2 WHERE id = $1', [a.id, cost]);
        await client.query(`UPDATE ao_fa_change SET amount = $2 WHERE asset_id = $1 AND kind = '取得'`, [a.id, cost]);
      }
    }
  }
  async function getAP(id) {
    const [d] = await q(`SELECT a.*, dp.name AS dept_name, v.name AS vendor_name, v.kind AS vendor_kind, p.pay_no, p.pay_date FROM ao_ap a LEFT JOIN ao_dept dp ON dp.code = a.dept_code
        LEFT JOIN ao_vendor v ON v.code = a.vendor_code LEFT JOIN ao_ap_pay p ON p.id = a.pay_id WHERE a.id = $1`, [id]);
    if (!d) throw new DbError(404, '查無請款單');
    const lines = (await q(`SELECT l.*, c.name AS cat_name, g.name AS account_name, dp.name AS dept_name FROM ao_ap_line l LEFT JOIN ao_pu_item_cat c ON c.code = l.item_cat
        LEFT JOIN gl_accounts g ON g.code = l.account_code LEFT JOIN ao_dept dp ON dp.code = l.dept_code WHERE l.ap_id = $1 ORDER BY line_no`, [id])).map((r) => { const x = row(r); x.fa_ids = (x.fa_ids || []).map(Number); return x; });
    return { ...row(d), lines, signs: await signs('AP', id) };
  }
  async function listAP({ status, vendor, kw, from, to, dueTo } = {}) {
    return (await q(`SELECT a.*, dp.name AS dept_name, v.name AS vendor_name, v.kind AS vendor_kind, v.bank_code AS v_bank, v.bank_account <> '' AS has_account, p.pay_no
        FROM ao_ap a LEFT JOIN ao_dept dp ON dp.code = a.dept_code LEFT JOIN ao_vendor v ON v.code = a.vendor_code LEFT JOIN ao_ap_pay p ON p.id = a.pay_id
       WHERE ($1 = '' OR a.status = $1 OR ($1 = '待付款' AND a.status = '已核准')) AND ($2 = '' OR a.vendor_code = $2)
         AND ($3 = '' OR a.ap_no ILIKE $3 OR v.name ILIKE $3 OR a.inv_no ILIKE $3 OR a.memo ILIKE $3)
         AND ($4::date IS NULL OR a.ap_date >= $4) AND ($5::date IS NULL OR a.ap_date <= $5) AND ($6::date IS NULL OR a.due_date <= $6)
       ORDER BY ${status === '待付款' ? 'a.due_date, a.id' : 'a.id DESC'} LIMIT 500`, [status || '', vendor || '', kw ? `%${kw}%` : '', from || null, to || null, dueTo || null])).map(row);
  }
  async function voidAP(id, user, reason) {
    return tx(async (client) => {
      const d = await lockDoc(client, 'AP', id);
      if (d.status.trim() === '作廢') throw new DbError(409, '已作廢');
      if (d.pay_id) throw new DbError(409, '已付款，請先取消付款');
      if (d.voucher_no) throw new DbError(409, `立帳傳票 ${d.voucher_no.trim()} 已開立，請先作廢或沖正`);
      await client.query('UPDATE ao_po_recv_line SET ap_line_id = NULL WHERE ap_line_id IN (SELECT id FROM ao_ap_line WHERE ap_id = $1)', [id]);
      await client.query(`UPDATE ao_ap SET status = '作廢' WHERE id = $1`, [id]);
      await sign(client, 'AP', id, '作廢', user, 0, reason);
      return { id };
    });
  }

  // ═════════ 付款 ═════════
  async function createPay(b, user) {
    return tx(async (client) => {
      const ids = (Array.isArray(b.ap_ids) ? b.ap_ids : []).map(Number).filter(Boolean);
      if (!ids.length) throw bad('請勾選要付款的請款單');
      const payDate = day(b.pay_date || taipeiToday(), '付款日');
      if (payDate > taipeiToday()) throw bad('付款日不可晚於今天（實際匯出後再登錄）');
      await assertOpen(client, payDate, '付款');
      const { rows: [bk] } = await client.query('SELECT * FROM ao_bank_accounts WHERE bank_code = $1 AND active', [str(b.bank_code, 8)]);
      if (!bk) throw bad('付款帳戶不存在或已停用');
      const { rows: aps } = await client.query(`SELECT a.*, v.name AS vendor_name, v.bank_code AS vb, v.bank_account AS va FROM ao_ap a JOIN ao_vendor v ON v.code = a.vendor_code
         WHERE a.id = ANY($1::bigint[]) ORDER BY a.vendor_code, a.id FOR UPDATE OF a`, [ids]);
      if (aps.length !== ids.length) throw bad('有請款單不存在');
      for (const a of aps) {
        if (a.status.trim() !== '已核准' || a.pay_id) throw new DbError(409, `${a.ap_no.trim()} 狀態為「${a.status.trim()}」，核准後、未付款才能付款`);
        if (d10(a.ap_date) > payDate) throw bad(`${a.ap_no.trim()} 立帳日晚於付款日`);
        if (!t(a.vb) || !t(a.va)) throw bad(`${a.vendor_name.trim()} 沒有匯款帳戶，請先到廠商資料補上`);
      }
      const no = await nextNo(client, 'PY', payDate);
      const total = aps.reduce((s, a) => s + n(a.net), 0);
      const { rows: [p] } = await client.query(`INSERT INTO ao_ap_pay (pay_no, pay_date, bank_code, amount, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [no, payDate, bk.bank_code, total, user.c || '']);
      const byV = new Map();
      for (const a of aps) { const k = a.vendor_code.trim(); if (!byV.has(k)) byV.set(k, []); byV.get(k).push(a); }
      for (const [vc, list] of byV) {
        const net = list.reduce((s, a) => s + n(a.net), 0);
        await client.query(
          `INSERT INTO ao_bank_txn (txn_date, bank_code, dc, amount, summary, ref_no, pay_cond, src_type, created_by) VALUES ($1, $2, 'C', $3, $4, $5, '3', 'APPAY', $6)`,
          [payDate, bk.bank_code, net, `付款 ${list[0].vendor_name.trim()} ${list.map((a) => a.ap_no.trim()).join(',')}`.slice(0, 100), no, user.c || '']);
        void vc;
      }
      await client.query(`UPDATE ao_ap SET pay_id = $1, status = '已付款' WHERE id = ANY($2::bigint[])`, [p.id, ids]);
      return { id: Number(p.id), pay_no: no, amount: total, vendors: byV.size };
    });
  }
  async function cancelPay(id) {
    return tx(async (client) => {
      const { rows: [p] } = await client.query('SELECT * FROM ao_ap_pay WHERE id = $1 FOR UPDATE', [id]);
      if (!p || p.status.trim() !== '有效') throw new DbError(404, '付款不存在或已取消');
      if (p.voucher_no) throw new DbError(409, `付款傳票 ${p.voucher_no.trim()} 已開立，請先作廢或沖正`);
      await assertOpen(client, d10(p.pay_date), '取消付款');
      const { rows: tx2 } = await client.query(`SELECT id, stmt_id FROM ao_bank_txn WHERE ref_no = $1 AND src_type = 'APPAY'`, [p.pay_no]);
      if (tx2.some((x) => x.stmt_id)) throw new DbError(409, '銀存支出已與對帳單勾稽，請先取消勾稽');
      await client.query(`DELETE FROM ao_bank_txn WHERE ref_no = $1 AND src_type = 'APPAY'`, [p.pay_no]);
      await client.query(`UPDATE ao_ap SET pay_id = NULL, status = '已核准' WHERE pay_id = $1`, [id]);
      await client.query(`UPDATE ao_ap_pay SET status = '取消' WHERE id = $1`, [id]);
      return { id };
    });
  }
  async function listPay({ from, to } = {}) {
    return (await q(`SELECT p.*, b.bank_name, (SELECT count(*)::int FROM ao_ap a WHERE a.pay_id = p.id) AS cnt FROM ao_ap_pay p LEFT JOIN ao_bank_accounts b ON b.bank_code = p.bank_code
       WHERE ($1::date IS NULL OR p.pay_date >= $1) AND ($2::date IS NULL OR p.pay_date <= $2) ORDER BY p.id DESC LIMIT 200`, [from || null, to || null])).map(row);
  }
  /** 付款明細（匯款清單）；full＝匯出給銀行用的完整帳號 */
  async function getPay(id, full) {
    const [p] = await q('SELECT p.*, b.bank_name FROM ao_ap_pay p LEFT JOIN ao_bank_accounts b ON b.bank_code = p.bank_code WHERE p.id = $1', [id]);
    if (!p) throw new DbError(404, '查無付款');
    const aps = (await q(`SELECT a.id, a.ap_no, a.inv_no, a.amount, a.wht, a.nhi, a.net, a.vendor_code, v.name AS vendor_name, v.bank_code AS v_bank, v.bank_account, v.account_name
        FROM ao_ap a JOIN ao_vendor v ON v.code = a.vendor_code WHERE a.pay_id = $1 ORDER BY a.vendor_code, a.id`, [id])).map(row);
    const remit = [];
    for (const a of aps) {
      let r = remit.find((x) => x.vendor_code === a.vendor_code);
      if (!r) { r = { vendor_code: a.vendor_code, vendor_name: a.vendor_name, bank: a.v_bank, account: full ? a.bank_account : mask(a.bank_account), account_name: a.account_name || a.vendor_name, net: 0, aps: [] }; remit.push(r); }
      r.net += a.net; r.aps.push(a.ap_no);
    }
    for (const a of aps) delete a.bank_account;
    return { ...row(p), aps, remit };
  }

  // ═════════ 報表 ═════════
  /** 應付帳款明細（未付）＋帳齡 */
  async function aging(asOf) {
    const d = asOf || taipeiToday();
    const rows = (await q(`SELECT a.id, a.ap_no, a.vendor_code, v.name AS vendor_name, a.ap_date, a.inv_no, a.due_date, a.amount, a.net, a.status, a.voucher_no
        FROM ao_ap a JOIN ao_vendor v ON v.code = a.vendor_code
       WHERE a.status IN ('已核准', '已付款') AND a.ap_date <= $1 AND (a.pay_id IS NULL OR (SELECT pay_date FROM ao_ap_pay p WHERE p.id = a.pay_id) > $1)
       ORDER BY a.vendor_code, a.due_date`, [d])).map(row);
    for (const r of rows) {
      const over = Math.round((Date.parse(d) - Date.parse(r.due_date)) / 86400000);
      r.over_days = over;
      r.bucket = over <= 0 ? '未到期' : over <= 30 ? '逾期 1～30 天' : over <= 60 ? '逾期 31～60 天' : '逾期 60 天以上';
    }
    const [g] = await q(`SELECT COALESCE(SUM(l.cr - l.dr), 0)::bigint AS b FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no
       WHERE l.account_code = $1 AND v.vdate <= $2 AND v.status = ANY($3)`, [AP_ACCT, d, POSTED]);
    const booked = rows.filter((r) => r.voucher_no).reduce((s, r) => s + r.amount, 0);
    return { as_of: d, rows, total: rows.reduce((s, r) => s + r.amount, 0), booked, gl: n(g.b) };
  }
  /** 扣繳明細（依付款日年度）：個人所得類別、給付總額、扣繳稅額、補充保費 */
  async function whtReport(year) {
    const rows = (await q(`SELECT a.vendor_code, v.name AS vendor_name, v.tax_id, a.income_type, count(*)::int AS cnt,
        SUM(a.amount)::bigint AS amount, SUM(a.wht)::bigint AS wht, SUM(a.nhi)::bigint AS nhi
        FROM ao_ap a JOIN ao_vendor v ON v.code = a.vendor_code JOIN ao_ap_pay p ON p.id = a.pay_id
       WHERE a.income_type <> '' AND p.status = '有效' AND p.pay_date >= $1 AND p.pay_date <= $2
       GROUP BY a.vendor_code, v.name, v.tax_id, a.income_type ORDER BY a.income_type, a.vendor_code`, [`${year}-01-01`, `${year}-12-31`])).map(row);
    for (const r of rows) { r.tax_id = mask(r.tax_id, 3); r.income_label = INCOME[r.income_type] || r.income_type; }
    return { year, rows };
  }
  /** 部門費用表：已過帳傳票的費用科目依部門 */
  async function deptExpense(from, to) {
    const rows = (await q(`SELECT l.dept_code, COALESCE(dp.name, '') AS dept_name, l.account_code, g.name AS account_name, SUM(l.dr - l.cr)::bigint AS amount
        FROM gl_voucher_line l JOIN gl_voucher v ON v.voucher_no = l.voucher_no JOIN gl_accounts g ON g.code = l.account_code LEFT JOIN ao_dept dp ON dp.code = l.dept_code
       WHERE v.status = ANY($3) AND v.vdate BETWEEN $1 AND $2 AND l.account_code BETWEEN '6101' AND '6999'
       GROUP BY l.dept_code, dp.name, l.account_code, g.name HAVING SUM(l.dr - l.cr) <> 0 ORDER BY l.account_code, l.dept_code`, [from, to, POSTED])).map(row);
    return { from, to, rows };
  }

  // ═════════ 傳票 ═════════
  async function ready(client) { return (await client.query("SELECT to_regclass('public.ao_ap') IS NOT NULL AS ok")).rows[0].ok; }
  const notSrc = (alias, vtype) => `NOT EXISTS (SELECT 1 FROM gl_voucher_src g WHERE g.ledger_id = ${alias}.id AND g.vtype = '${vtype}')`;
  async function pending(client, from, to) {
    if (!(await ready(client))) return { bills: [], pays: [] };
    const { rows: bills } = await client.query(
      `SELECT a.id, a.ap_no, a.ap_date AS vdate, a.amount, a.vendor_code, v.name AS vendor_name, a.inv_no FROM ao_ap a JOIN ao_vendor v ON v.code = a.vendor_code
        WHERE a.status IN ('已核准', '已付款') AND a.voucher_no IS NULL AND a.ap_date BETWEEN $1 AND $2 AND ${notSrc('a', 'APBILL')} ORDER BY a.id`, [from, to]);
    for (const b of bills) b.lines = (await client.query('SELECT * FROM ao_ap_line WHERE ap_id = $1 ORDER BY line_no', [b.id])).rows;
    const { rows: pays } = await client.query(
      `SELECT p.id, p.pay_no, p.pay_date AS vdate, p.amount, b.account_code AS bank_acct FROM ao_ap_pay p JOIN ao_bank_accounts b ON b.bank_code = p.bank_code
        WHERE p.status = '有效' AND p.voucher_no IS NULL AND p.pay_date BETWEEN $1 AND $2 AND ${notSrc('p', 'APPAY')} ORDER BY p.id`, [from, to]);
    for (const p of pays) {
      p.vendors = (await client.query(`SELECT a.vendor_code, v.name AS vendor_name, SUM(a.amount)::bigint AS amount, SUM(a.wht)::bigint AS wht, SUM(a.nhi)::bigint AS nhi, SUM(a.net)::bigint AS net
          FROM ao_ap a JOIN ao_vendor v ON v.code = a.vendor_code WHERE a.pay_id = $1 GROUP BY a.vendor_code, v.name ORDER BY a.vendor_code`, [p.id])).rows;
    }
    return { bills, pays };
  }
  const pendingCount = (p) => p.bills.length + p.pays.length;
  function build(p) {
    const out = [];
    for (const b of p.bills) {
      const d = d10(b.vdate);
      out.push({ vtype: 'APBILL', vkind: '轉帳傳票', vdate: d, summary: `${roc(d)} 應付立帳 ${t(b.ap_no)} ${t(b.vendor_name)} ${t(b.inv_no)}`.trim().slice(0, 100), ledgerIds: [b.id], lines: [
        ...b.lines.map((l) => ({ account_code: t(l.account_code), dr: n(l.amount), cr: 0, ipolicy1: '', dept_code: t(l.dept_code), memo: `${t(l.description)}`.slice(0, 100) })),
        { account_code: AP_ACCT, dr: 0, cr: n(b.amount), ipolicy1: t(b.vendor_code), memo: `${t(b.vendor_name)} ${t(b.ap_no)}`.slice(0, 100) }] });
    }
    for (const p2 of p.pays) {
      const d = d10(p2.vdate);
      const wht = p2.vendors.reduce((s, x) => s + n(x.wht), 0);
      const nhi = p2.vendors.reduce((s, x) => s + n(x.nhi), 0);
      out.push({ vtype: 'APPAY', vkind: '支出傳票', vdate: d, summary: `${roc(d)} 廠商付款 ${t(p2.pay_no)}（${p2.vendors.length} 家）`, ledgerIds: [p2.id], lines: [
        ...p2.vendors.map((x) => ({ account_code: AP_ACCT, dr: n(x.amount), cr: 0, ipolicy1: t(x.vendor_code), memo: `付款 ${t(x.vendor_name)}`.slice(0, 100) })),
        ...p2.vendors.map((x) => ({ account_code: t(p2.bank_acct), dr: 0, cr: n(x.net), ipolicy1: '', memo: `匯款 ${t(x.vendor_name)}`.slice(0, 100) })),
        { account_code: WHT_ACCT, dr: 0, cr: wht, ipolicy1: '', memo: `代扣所得稅 ${t(p2.pay_no)}` },
        { account_code: NHI_ACCT, dr: 0, cr: nhi, ipolicy1: '', memo: `代扣補充保費 ${t(p2.pay_no)}` },
      ].filter((l) => l.dr || l.cr) });
    }
    return out;
  }
  async function writeback(client, v) {
    if (v.vtype === 'APBILL') {
      await client.query('UPDATE ao_ap SET voucher_no = $1 WHERE id = ANY($2::bigint[])', [v.voucher_no, v.ledgerIds]);
    } else {
      const { rows } = await client.query('UPDATE ao_ap_pay SET voucher_no = $1 WHERE id = ANY($2::bigint[]) RETURNING pay_no', [v.voucher_no, v.ledgerIds]);
      await client.query(`UPDATE ao_bank_txn SET voucher_no = $1 WHERE src_type = 'APPAY' AND ref_no = ANY($2::varchar[])`, [v.voucher_no, rows.map((r) => r.pay_no.trim())]);
    }
  }
  async function release(client, no) {
    if (!(await ready(client))) return;
    await client.query('UPDATE ao_ap SET voucher_no = NULL WHERE voucher_no = $1', [no]);
    await client.query('UPDATE ao_ap_pay SET voucher_no = NULL WHERE voucher_no = $1', [no]);
  }
  /** 月結提醒：已驗收未請款（月底應估列）、到期未付、應付帳款子帳與總帳 */
  async function closeWarnings(client, lastDay) {
    if (!(await ready(client))) return [];
    const out = [];
    const { rows: [u] } = await client.query(`SELECT count(*)::int AS k, COALESCE(SUM(x.amount), 0)::bigint AS a FROM ao_po_recv_line x JOIN ao_po_recv r ON r.id = x.recv_id
       WHERE r.status = '有效' AND x.ap_line_id IS NULL AND r.recv_date <= $1`, [lastDay]);
    out.push({ key: 'pu_recv', title: '已驗收的採購都已請款', ok: !u.k, detail: u.k ? `${u.k} 筆、${n(u.a)} 元已驗收未請款（若金額重大，月底請以人工傳票估列應付費用）` : '', tab: 'pu' });
    const { rows: [due] } = await client.query(`SELECT count(*)::int AS k, COALESCE(SUM(net), 0)::bigint AS a FROM ao_ap WHERE status = '已核准' AND due_date <= $1`, [lastDay]);
    out.push({ key: 'pu_due', title: '到期的廠商請款都已付款', ok: !due.k, detail: due.k ? `${due.k} 筆、${n(due.a)} 元已到期未付款` : '', tab: 'pu' });
    const ag = await aging(lastDay);
    out.push({ key: 'pu_gl', title: '應付帳款－廠商與總帳相符', ok: ag.booked === ag.gl, detail: ag.booked === ag.gl ? '' : `應付明細（已立帳未付）${ag.booked} 元／總帳 ${AP_ACCT} ${ag.gl} 元`, tab: 'pu' });
    return out;
  }

  // ═════════ API ═════════
  async function post(b, user) {
    const id = Number(b.id);
    switch (b.op) {
      case 'pu_dept': return saveDept(b);
      case 'pu_approver': return saveApprover(b);
      case 'pu_auth': return saveAuth(b);
      case 'pu_params': return saveParams(b);
      case 'pu_itemcat': return saveItemCat(b);
      case 'pu_vendor': return saveVendor(b);
      case 'pu_pr': return savePR(b, user);
      case 'pu_po_from_pr': return poFromPR(b, user);
      case 'pu_po': return savePO(b, user);
      case 'pu_po_close': return closePO(id, user, str(b.reason, 60));
      case 'pu_recv': return createRecv(b, user);
      case 'pu_recv_void': return voidRecv(id, user, str(b.reason, 60));
      case 'pu_ap': return saveAP(b, user);
      case 'pu_pay': return createPay(b, user);
      case 'pu_pay_cancel': return cancelPay(id);
      case 'pu_submit': return submit(str(b.doc_type, 2), id, user, Boolean(b.approve));
      case 'pu_approve': return approve(str(b.doc_type, 2), id, user, str(b.memo, 100));
      case 'pu_reject': return reject(str(b.doc_type, 2), id, user, str(b.memo, 100));
      case 'pu_recall': return recall(str(b.doc_type, 2), id, user);
      case 'pu_void': {
        const dt = str(b.doc_type, 2); const r = str(b.reason, 60);
        if (dt === 'PR') return voidPR(id, user, r);
        if (dt === 'PO') return voidPO(id, user, r);
        if (dt === 'AP') return voidAP(id, user, r);
        throw bad('單據別錯誤');
      }
      default: throw bad(`未知的操作 ${b.op}`);
    }
  }
  async function get(qy, user) {
    const id = Number(qy.id);
    const dd = (v) => (v ? day(v, '日期') : null);
    switch (qy.op) {
      case 'pu_master': return { depts: await depts(), approvers: await approvers(), auth: await authList(), params: await paramList(), cats: await itemCats(),
        fa_cats: (await q('SELECT code, name FROM ao_fa_category WHERE active ORDER BY asset_code')).map(row), levels: LEVELS, income: INCOME,
        me: (await q('SELECT * FROM ao_pu_approver WHERE emp_code = $1 AND active', [user.c || ''])).map(row)[0] || null };
      case 'pu_vendors': return vendors({ kw: str(qy.kw, 40), all: qy.all === '1' });
      case 'pu_vendor': { const v = await vendor(str(qy.code, 8)); v.bank_account = mask(v.bank_account); v.tax_id = v.kind === '個人' ? mask(v.tax_id, 3) : v.tax_id; return v; }
      case 'pu_inbox': return inbox(user);
      case 'pu_prs': return listPR({ status: str(qy.status, 4), dept: str(qy.dept, 8), kw: str(qy.kw, 40), from: dd(qy.from), to: dd(qy.to) });
      case 'pu_pr': return getPR(id);
      case 'pu_pos': return listPO({ status: str(qy.status, 4), vendor: str(qy.vendor, 8), kw: str(qy.kw, 40), from: dd(qy.from), to: dd(qy.to) });
      case 'pu_po': return getPO(id);
      case 'pu_recv': return getRecv(id);
      case 'pu_unbilled': return unbilled(str(qy.vendor, 8));
      case 'pu_aps': return listAP({ status: str(qy.status, 4), vendor: str(qy.vendor, 8), kw: str(qy.kw, 40), from: dd(qy.from), to: dd(qy.to), dueTo: dd(qy.due_to) });
      case 'pu_ap': return getAP(id);
      case 'pu_pays': return listPay({ from: dd(qy.from), to: dd(qy.to) });
      case 'pu_payinfo': return getPay(id, qy.full === '1');
      case 'pu_aging': return aging(dd(qy.as_of));
      case 'pu_wht': return whtReport(Number(qy.year) || Number(taipeiToday().slice(0, 4)));
      case 'pu_deptexp': return deptExpense(dd(qy.from), dd(qy.to));
      case 'pu_wht_calc': {
        const pm = await params();
        return withholding({ kind: str(qy.kind, 2), income_type: str(qy.income_type, 2), amount: Number(qy.amount) || 0 }, pm);
      }
      default: throw bad(`未知的查詢 ${qy.op}`);
    }
  }

  return { VTYPES, post, get, pending, pendingCount, build, writeback, release, closeWarnings, withholding: (x, pm) => withholding(x, pm) };
};

module.exports.withholding = withholding;
module.exports.INCOME = INCOME;
