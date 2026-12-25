/**
 * 財會系統 API（Vercel Functions 與本機 server.js 共用）
 * 每個 handler 收 { method, query, body, headers }，回傳 { status, data, headers? }
 */
const db = require('./db');
const A = require('./auth');
const SCHEMA = require('./schema');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const ok = (data) => ({ status: 200, data });
const need = (method, allowed) => { if (!allowed.includes(method)) throw new HttpError(405, `不支援 ${method}`); };

function requireUser(headers) {
  const u = A.currentUser(headers);
  if (!u) throw new HttpError(401, '請先由產險系統登入');
  return u;
}

/** 日期：民國 7 碼或 YYYY-MM-DD */
function isoDate(v) {
  const s = String(v || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{7}$/.test(s)) return `${Number(s.slice(0, 3)) + 1911}-${s.slice(3, 5)}-${s.slice(5, 7)}`;
  return null;
}
function range(src, maxDays = 92) {
  const from = isoDate(src.from);
  const to = isoDate(src.to || src.from);
  if (!from || !to) throw new HttpError(400, '請輸入正確的日期區間（民國年月日 7 碼）');
  if (from > to) throw new HttpError(400, '起日不可大於迄日');
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > maxDays) throw new HttpError(400, `日期區間最多 ${maxDays} 天`);
  return [from, to];
}
/** 月份：民國 5 碼（11512）或 YYYY-MM */
function period(v) {
  const s = String(v || '').trim();
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  if (/^\d{5}$/.test(s)) return `${Number(s.slice(0, 3)) + 1911}-${s.slice(3, 5)}`;
  throw new HttpError(400, '月份請輸入民國年月 5 碼，例 11512');
}
/** 登錄付款欄位檢查 */
function payInput(b) {
  const t = (v, n) => String(v ?? '').trim().slice(0, n);
  const p = {
    iclose: t(b.iclose, 20), payee_name: t(b.payee_name, 60), payee_id: t(b.payee_id, 12).toUpperCase(),
    pay_cond: t(b.pay_cond, 1), payee_bank: t(b.payee_bank, 7), payee_account: t(b.payee_account, 20).replace(/[\s-]/g, ''),
    check_no: t(b.check_no, 20), amount: Number(b.amount), memo: t(b.memo, 100), pay_date: null,
  };
  if (!p.iclose) throw new HttpError(400, '缺少賠款號碼');
  if (!p.payee_name) throw new HttpError(400, '請輸入受款人');
  if (!['1', '2', '3'].includes(p.pay_cond)) throw new HttpError(400, '付款方式請選 現金／開票／匯款');
  if (!Number.isInteger(p.amount) || p.amount <= 0) throw new HttpError(400, '付款金額需為正整數');
  if (p.pay_cond === '3') {
    if (!/^\d{3,7}$/.test(p.payee_bank)) throw new HttpError(400, '匯款請輸入受款銀行代碼（3～7 碼數字）');
    if (!/^\d{6,16}$/.test(p.payee_account)) throw new HttpError(400, '匯款請輸入受款帳號（6～16 碼數字）');
  } else {
    p.payee_bank = ''; p.payee_account = '';
  }
  if (p.pay_cond !== '2') p.check_no = '';
  if (b.pay_date) {
    p.pay_date = isoDate(b.pay_date);
    if (!p.pay_date) throw new HttpError(400, '預定付款日格式錯誤（民國 7 碼）');
  }
  return p;
}

/** 佣金率草稿內容檢查；比率畫面輸入 %（15 = 15%） */
function rateRows(list) {
  if (!Array.isArray(list)) throw new HttpError(400, '缺少佣金率內容');
  if (list.length > 300) throw new HttpError(400, '佣金率最多 300 筆');
  return list.map((r, i) => {
    const n = i + 1;
    const agent = String(r.agent_type || '');
    if (!['E', 'B'].includes(agent)) throw new HttpError(400, `第 ${n} 筆：身分別請選 公司業代／保經`);
    const ibroker = agent === 'B' ? String(r.ibroker || '').trim().toUpperCase() : '';
    if (!/^[A-Z0-9]{0,10}$/.test(ibroker)) throw new HttpError(400, `第 ${n} 筆：保經代號格式錯誤`);
    const prefix = String(r.prefix || '').trim().toUpperCase();
    if (!/^[A-Z]{2,4}$/.test(prefix)) throw new HttpError(400, `第 ${n} 筆：請選險種`);
    const calc = String(r.calc || '');
    if (!['R', 'F'].includes(calc)) throw new HttpError(400, `第 ${n} 筆：計算方式請選 比率／定額`);
    const pct = Number(r.rate_pct);
    const fixed = Number(r.fixed_amt);
    if (calc === 'R' && !(Number.isFinite(pct) && pct >= 0 && pct <= 100)) throw new HttpError(400, `第 ${n} 筆：佣金率需在 0～100% 之間`);
    if (calc === 'R' && Math.round(pct * 100) !== pct * 100) throw new HttpError(400, `第 ${n} 筆：佣金率最多 2 位小數`);
    if (calc === 'F' && !(Number.isInteger(fixed) && fixed >= 0 && fixed <= 99999999)) throw new HttpError(400, `第 ${n} 筆：定額需為 0 以上的整數`);
    return { agent_type: agent, ibroker, prefix, calc, rate: calc === 'R' ? Math.round(pct * 100) / 10000 : 0, fixed_amt: calc === 'F' ? fixed : 0 };
  });
}

const txt = (v, n) => String(v ?? '').trim().slice(0, n);
const okBool = (v) => v === undefined ? true : v === true || v === 'true' || v === 1 || v === '1';

/** 保經代號檔欄位檢查 */
function brokerInput(b) {
  const r = {
    ibroker: txt(b.ibroker, 10).toUpperCase(), name: txt(b.name, 60), tax_id: txt(b.tax_id, 8), owner: txt(b.owner, 30),
    phone: txt(b.phone, 20), bank_code: txt(b.bank_code, 7), account_no: txt(b.account_no, 20).replace(/[\s-]/g, ''),
    account_name: txt(b.account_name, 60), active: okBool(b.active),
  };
  if (!/^[AB]\d{3}$/.test(r.ibroker)) throw new HttpError(400, '保經代號格式：保險經紀人 B＋3 碼數字、保險代理人 A＋3 碼數字（例 B001、A001）');
  if (!r.name) throw new HttpError(400, '請輸入保經公司名稱');
  if (r.tax_id && !/^\d{8}$/.test(r.tax_id)) throw new HttpError(400, '統一編號需為 8 碼數字');
  if (r.phone && !/^[0-9()#\-\s]{6,20}$/.test(r.phone)) throw new HttpError(400, '公司電話格式錯誤');
  if (r.bank_code && !/^\d{3,7}$/.test(r.bank_code)) throw new HttpError(400, '匯款銀行代碼需為 3～7 碼數字');
  if (r.account_no && !/^\d{6,16}$/.test(r.account_no)) throw new HttpError(400, '匯款帳號需為 6～16 碼數字');
  if (Boolean(r.bank_code) !== Boolean(r.account_no)) throw new HttpError(400, '匯款銀行代碼與帳號要一起填');
  return r;
}
/** 保經業代檔欄位檢查 */
function agentInput(a) {
  const r = { agent_code: txt(a.agent_code, 10), ibroker: txt(a.ibroker, 10).toUpperCase(), name: txt(a.name, 30),
    mobile: txt(a.mobile, 10), email: txt(a.email, 80), active: okBool(a.active) };
  if (!/^[A-Za-z0-9]{1,10}$/.test(r.agent_code)) throw new HttpError(400, '業代代號需為 1～10 碼英數字');
  if (!/^[AB]\d{3}$/.test(r.ibroker)) throw new HttpError(400, '請選保經代號');
  if (!r.name) throw new HttpError(400, '請輸入業代姓名');
  if (r.mobile && !/^09\d{8}$/.test(r.mobile)) throw new HttpError(400, '手機號碼格式：09 開頭 10 碼');
  if (r.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.email)) throw new HttpError(400, 'email 格式錯誤');
  return r;
}

/** 立暫收欄位檢查 */
function suspInput(b, line) {
  const at = line ? `第 ${line} 行：` : '';
  const p = {
    rcv_date: b.rcv_date ? isoDate(b.rcv_date) : null, src_type: txt(b.src_type, 1), amount: Number(String(b.amount ?? '').replace(/,/g, '')),
    payer: txt(b.payer, 120), match_key: txt(b.match_key, 40), note: txt(b.note, 100),
    acquirer: txt(b.acquirer, 20), auth_code: txt(b.auth_code, 12), card_last4: txt(b.card_last4, 4), line,
  };
  if (b.rcv_date && !p.rcv_date) throw new HttpError(400, `${at}入帳日格式錯誤（民國 7 碼）`);
  if (!/^[1-7]$/.test(p.src_type)) throw new HttpError(400, `${at}來源別請填 1～7`);
  if (!Number.isInteger(p.amount) || p.amount <= 0) throw new HttpError(400, `${at}金額需為正整數`);
  if (!p.payer) throw new HttpError(400, `${at}請輸入繳款人`);
  if (txt(b.card_last4, 40) && !/^\d{4}$/.test(txt(b.card_last4, 40))) throw new HttpError(400, `${at}卡號只存末四碼（4 位數字）`);
  if (p.src_type !== '3') { p.acquirer = ''; p.auth_code = ''; p.card_last4 = ''; }
  return p;
}
/** 批次匯入：每行 入帳日,來源別,金額,繳款人,比對鍵,備註[,收單行,授權碼,卡號末四碼] */
function suspImport(text) {
  const lines = String(text || '').split(/\r?\n/).map((l, i) => ({ l: l.trim(), i: i + 1 })).filter((x) => x.l);
  if (lines.length && !/^\d/.test(lines[0].l)) lines.shift(); // 標題列
  if (!lines.length) throw new HttpError(400, '沒有資料');
  if (lines.length > 300) throw new HttpError(400, '一次最多匯入 300 筆');
  return lines.map(({ l, i }) => {
    const c = (l.includes('\t') ? l.split('\t') : l.split(',')).map((x) => x.trim().replace(/^"|"$/g, ''));
    if (!isoDate(c[0])) throw new HttpError(400, `第 ${i} 行：入帳日格式錯誤（民國 7 碼或 YYYY-MM-DD）`);
    return suspInput({ rcv_date: c[0], src_type: c[1], amount: c[2], payer: c[3], match_key: c[4], note: c[5], acquirer: c[6], auth_code: c[7], card_last4: c[8] }, i);
  });
}
const ids = (v) => (Array.isArray(v) ? v : []).map(Number).filter((x) => Number.isInteger(x) && x > 0);

const strip = (vs) => vs.map(({ ledgerIds, bankTxns, ...v }) => ({ ...v, doc_count: ledgerIds.length }));

const handlers = {
  /**
   * 登入 /api/auth
   * POST { action:'sso', token }  選單憑證換本系統登入
   * GET  ?me=1                    目前登入者（未登入 401，附產險系統登入網址）
   * POST { action:'logout' }
   */
  async auth({ method, query, body, headers }) {
    need(method, ['GET', 'POST']);
    if (method === 'GET') {
      const u = A.currentUser(headers);
      if (!u) return { status: 401, data: { error: '請先由產險系統登入', login: `${A.PORTAL_URL}/login?next=/menu` } };
      return ok({ type: u.t, code: u.c, name: u.n, menu: `${A.PORTAL_URL}/menu` });
    }
    if (body.action === 'logout') return { status: 200, data: { ok: true }, headers: { 'Set-Cookie': A.clearCookie(headers) } };
    if (body.action !== 'sso') throw new HttpError(400, '不支援的動作');
    const r = await A.verifyPortalToken(String(body.token || '').slice(0, 600));
    if (r.error) return { status: 401, data: { error: r.error, login: `${A.PORTAL_URL}/login?next=/menu` } };
    return { status: 200, data: { ok: true }, headers: { 'Set-Cookie': A.sessionCookie(r.user, headers) } };
  },

  /**
   * 財會作業 /api/acct?op=…
   * GET  preview&from&to         傳票開立預覽（不寫入）
   * GET  vouchers&from&to[&status]  傳票清單
   * GET  voucher&no              傳票內容
   * GET  periods                 會計期間（各月傳票張數、是否已結帳）
   * GET  trial&period[&unposted=1]  科目餘額表／試算表
   * GET  sub&kind=AR|AP&asof     子帳（應收保費依保單＋帳齡／應付賠款依賠款號碼）
   * GET  ledger[&kw&frcvpay&ftype] / ledger&id   帳款檔
   * GET  suspense|bank|claims&from&to            暫收保費、銀行存款明細、理賠帳款
   * ── 暫收管理 ──
   * GET  susplist&from&to[&status&src&kw] / susp&id / suspledgers&kw / cardpending / cardsettles&from&to
   * POST { op:'suspreg', rcv_date, src_type, amount, payer, match_key, note, acquirer, auth_code, card_last4 }  立暫收（立即自動比對）
   * POST { op:'suspimport', text }  批次匯入；{ op:'suspauto', ids? } 自動比對
   * POST { op:'suspmatch', susp_id, match_date, items:[{ledger_id, amount}] } / { op:'suspunmatch', id, reason }
   * POST { op:'susphold', id, mode:'over'|'clear' } / { op:'susprefund', susp_id, amount, pay_date, payee_name, pay_cond, payee_bank, payee_account }
   * POST { op:'susprefundcancel', id, reason } / { op:'suspvoid', id, reason }
   * POST { op:'cardsettle', ids, settle_date, fee, acquirer } / { op:'cardunsettle', id, reason }
   * POST { op:'create', from, to }               傳票開立
   * POST { op:'post', nos } | { op:'post', from, to }  過帳
   * POST { op:'void', no, reason }               作廢（未過帳）
   * POST { op:'reverse', no, reason }            沖正（已過帳，開今天的沖正傳票）
   * POST { op:'close', period }                  月結
   * ── 理賠付款 ──
   * GET  payable[&kw]                            待付賠款（結案傳票已過帳、尚有未付金額）
   * GET  payments&from&to[&status]               付款單（依付款日）
   * POST { op:'payreg', iclose, payee_name, payee_id, pay_cond, payee_bank, payee_account, check_no, amount, pay_date, memo }
   * POST { op:'paycfm', ids, pay_date, check_nos:{id:支票號碼} }   確認付款（立銀行存款支出）
   * POST { op:'paycancel', id, reason }          取消付款（未開支出傳票者）
   * ── 佣金 ──
   * GET  rates                                   佣金率版本＋內容
   * GET  commits&from&to[&agent&fstatus&kw]      佣金帳款（依出單日）
   * POST { op:'ratenew', copy_from, eff_date, note }    複製成新版本（草稿）
   * POST { op:'ratesave', ver_id, eff_date, note, rows:[{agent_type, ibroker, prefix, calc, rate_pct, fixed_amt}] }
   * POST { op:'rateon'|'rateoff'|'ratedel', ver_id }    生效／停用（生效日未到）／刪除（草稿）
   * GET  commit&id                               佣金帳款全部欄位＋明細
   * GET  brokers                                 保經代號檔＋保經業代檔
   * POST { op:'brokersave', ibroker, name, tax_id, owner, phone, bank_code, account_no, account_name, active }
   * POST { op:'agentsave', agent_code, ibroker, name, mobile, email, active }
   * ── 佣金對帳單（自訂收費日期間；公司業代、保經分開） ──
   * GET  stmtpreview&agent&from&to  /  stmts&from&to[&agent&status]  /  stmt&id
   * POST { op:'stmtcreate', agent, from, to, payees? }
   * POST { op:'stmtconfirm', id, invoice_no, invoice_date, withhold_amt, pay_cond, payee_bank, payee_account, memo }
   * POST { op:'stmtpay', ids, pay_date } | { op:'stmtunpay', id } | { op:'stmtvoid', id, reason }
   */
  async acct({ method, query, body, headers }) {
    need(method, ['GET', 'POST']);
    const user = requireUser(headers);
    if (method === 'POST') {
      if (/^pu_/.test(String(body.op || ''))) return ok(await db.pu.post(body, user));
      switch (body.op) {
        case 'create': {
          const [from, to] = range(body);
          const r = await db.createVouchers(from, to, user.c);
          return ok({ ok: true, from, to, created: strip(r.vouchers), skipped: r.skipped });
        }
        case 'post': {
          if (Array.isArray(body.nos) && body.nos.length) return ok(await db.postVouchers({ nos: body.nos.map(String).slice(0, 500) }, user.c));
          const [from, to] = range(body, 366);
          return ok(await db.postVouchers({ from, to }, user.c));
        }
        case 'void':
          if (!body.no) throw new HttpError(400, '缺少傳票號碼');
          if (!String(body.reason || '').trim()) throw new HttpError(400, '請輸入作廢原因');
          return ok(await db.voidVoucher(String(body.no), body.reason, user.c));
        case 'reverse':
          if (!body.no) throw new HttpError(400, '缺少傳票號碼');
          if (!String(body.reason || '').trim()) throw new HttpError(400, '請輸入沖正原因');
          return ok(await db.reverseVoucher(String(body.no), body.reason, user.c));
        case 'close':
          return ok(await db.closePeriod(period(body.period), user.c, body.acks || {}, String(body.ack_all || '')));
        case 'payreg':
          return ok(await db.createPayment(payInput(body), user.c));
        case 'paycfm': {
          const ids = (Array.isArray(body.ids) ? body.ids : [body.id]).map(Number).filter((n) => n > 0).slice(0, 300);
          if (!ids.length) throw new HttpError(400, '請選擇付款單');
          const day = body.pay_date ? isoDate(body.pay_date) : null;
          if (body.pay_date && !day) throw new HttpError(400, '付款日格式錯誤（民國 7 碼）');
          const checkNos = {};
          for (const [k, v] of Object.entries(body.check_nos || {})) checkNos[Number(k)] = String(v).trim().slice(0, 20);
          return ok(await db.confirmPayments(ids, day, checkNos, user.c));
        }
        case 'ratenew': {
          const eff = isoDate(body.eff_date);
          if (!eff) throw new HttpError(400, '請輸入生效日（民國 7 碼）');
          return ok(await db.createRateVer(Number(body.copy_from) || null, eff, String(body.note || '').slice(0, 100), user.c));
        }
        case 'ratesave': {
          if (!Number(body.ver_id)) throw new HttpError(400, '缺少版本');
          const eff = body.eff_date ? isoDate(body.eff_date) : null;
          if (body.eff_date && !eff) throw new HttpError(400, '生效日格式錯誤（民國 7 碼）');
          return ok(await db.saveRateVer(Number(body.ver_id), { effDate: eff, note: body.note == null ? null : String(body.note).slice(0, 100), rows: rateRows(body.rows) }));
        }
        case 'rateon': return ok(await db.activateRateVer(Number(body.ver_id), user.c));
        case 'rateoff': return ok(await db.deactivateRateVer(Number(body.ver_id)));
        case 'ratedel': return ok(await db.deleteRateVer(Number(body.ver_id)));
        case 'refund': {
          const f = { ledger_id: Number(body.ledger_id), payee_name: txt(body.payee_name, 60), payee_id: txt(body.payee_id, 12).toUpperCase(),
            pay_cond: txt(body.pay_cond, 1), payee_bank: txt(body.payee_bank, 7), payee_account: txt(body.payee_account, 20).replace(/[\s-]/g, ''),
            check_no: txt(body.check_no, 20), memo: txt(body.memo, 100), pay_date: body.pay_date ? isoDate(body.pay_date) : null };
          if (!f.ledger_id) throw new HttpError(400, '缺少批單');
          if (!f.payee_name) throw new HttpError(400, '請輸入受款人');
          if (!['1', '2', '3', '4'].includes(f.pay_cond)) throw new HttpError(400, '退費方式請選 現金／開票／匯款／刷退');
          if (f.pay_cond === '3' && (!/^\d{3,7}$/.test(f.payee_bank) || !/^\d{6,16}$/.test(f.payee_account))) throw new HttpError(400, '匯款請輸入受款銀行代碼（3～7 碼）與帳號（6～16 碼）');
          if (f.pay_cond === '2' && !f.check_no) throw new HttpError(400, '開票請輸入支票號碼');
          if (f.pay_cond !== '3') { f.payee_bank = ''; f.payee_account = ''; }
          if (body.pay_date && !f.pay_date) throw new HttpError(400, '退費日格式錯誤（民國 7 碼）');
          return ok(await db.createRefund(f, user.c));
        }
        // ── 固定資產 ──
        case 'facat': {
          const f = { code: txt(body.code, 6).toUpperCase(), name: txt(body.name, 30), asset_code: txt(body.asset_code, 10), acc_code: txt(body.acc_code, 10),
            exp_code: txt(body.exp_code, 10), life_months: Number(body.life_months || 0), salvage_rate: Number(body.salvage_rate || 0), active: body.active !== false };
          if (!/^[A-Z0-9]{2,6}$/.test(f.code)) throw new HttpError(400, '類別代號 2～6 碼英數字');
          if (!f.name) throw new HttpError(400, '請輸入類別名稱');
          if (!Number.isInteger(f.life_months) || f.life_months < 0 || f.life_months > 1200) throw new HttpError(400, '耐用月數 0～1200');
          if (!(f.salvage_rate >= 0 && f.salvage_rate < 1)) throw new HttpError(400, '殘值率需在 0～1 之間（例如 0.1）');
          return ok(await db.fa.saveCategory(f));
        }
        case 'faadd': {
          const num = (v) => (v === '' || v === undefined || v === null ? null : Number(String(v).replace(/,/g, '')));
          const f = { mode: body.mode === 'opening' ? 'opening' : 'acquire', category: txt(body.category, 6), name: txt(body.name, 60), spec: txt(body.spec, 100),
            tag_no: txt(body.tag_no, 30), acquire_date: isoDate(body.acquire_date), cost: num(body.cost), salvage: num(body.salvage), life_months: num(body.life_months),
            opening_period: body.opening_period ? period(body.opening_period) : null, opening_acc: num(body.opening_acc) || 0,
            location: txt(body.location, 40), custodian: txt(body.custodian, 30), vendor: txt(body.vendor, 60), invoice_no: txt(body.invoice_no, 20), memo: txt(body.memo, 100),
            pay: body.pay === 'contra' ? 'contra' : 'bank', bank_code: txt(body.bank_code, 8), contra_code: txt(body.contra_code, 10) };
          if (!f.name) throw new HttpError(400, '請輸入資產名稱');
          if (!f.acquire_date) throw new HttpError(400, '取得日格式錯誤（民國 7 碼）');
          if (!Number.isInteger(f.cost) || f.cost <= 0) throw new HttpError(400, '成本需為正整數');
          for (const k of ['salvage', 'life_months']) if (f[k] !== null && (!Number.isInteger(f[k]) || f[k] < 0)) throw new HttpError(400, `${k === 'salvage' ? '殘值' : '耐用月數'}需為 0 或正整數`);
          if (f.mode === 'opening' && !f.opening_period) throw new HttpError(400, '請輸入系統起提月份');
          if (f.mode === 'acquire' && f.pay === 'contra' && !f.contra_code) throw new HttpError(400, '請輸入對方科目');
          return ok(await db.fa.add(f, user.c));
        }
        case 'faedit': return ok(await db.fa.edit(Number(body.id), { name: txt(body.name, 60), spec: txt(body.spec, 100), tag_no: txt(body.tag_no, 30),
          vendor: txt(body.vendor, 60), invoice_no: txt(body.invoice_no, 20), memo: txt(body.memo, 100) }));
        case 'famove': return ok(await db.fa.move(Number(body.id), { location: body.location === undefined ? undefined : txt(body.location, 40),
          custodian: body.custodian === undefined ? undefined : txt(body.custodian, 30), status: ['使用中', '閒置'].includes(body.status) ? body.status : undefined,
          day: body.day ? isoDate(body.day) : null, memo: txt(body.memo, 60) }, user.c));
        case 'facancel': {
          if (!txt(body.reason, 50)) throw new HttpError(400, '請輸入原因');
          return ok(await db.fa.cancel(Number(body.id), txt(body.reason, 50), user.c));
        }
        case 'fadispose': {
          const f = { kind: body.kind === '出售' ? '出售' : '報廢', day: isoDate(body.day), proceeds: Number(String(body.proceeds || 0).replace(/,/g, '')),
            bank_code: txt(body.bank_code, 8), buyer: txt(body.buyer, 40), memo: txt(body.memo, 60) };
          if (!f.day) throw new HttpError(400, '處分日格式錯誤（民國 7 碼）');
          if (!Number.isInteger(f.proceeds) || f.proceeds < 0) throw new HttpError(400, '售價需為 0 或正整數');
          return ok(await db.fa.dispose(Number(body.id), f, user.c));
        }
        case 'faundispose': return ok(await db.fa.undispose(Number(body.id)));
        case 'fadeprrun': return ok(await db.fa.deprRun(period(body.period), user.c));
        case 'fadeprcancel': return ok(await db.fa.deprCancel(period(body.period)));
        case 'facountstart': return ok(await db.fa.countStart(body.day ? isoDate(body.day) : null, txt(body.note, 100), user.c));
        case 'facountset': return ok(await db.fa.countSet(Number(body.id), { result: ['相符', '短少', '位置不符', '待報廢'].includes(body.result) ? body.result : '',
          actual_location: txt(body.actual_location, 40), note: txt(body.note, 100) }));
        case 'facountfinish': return ok(await db.fa.countFinish(Number(body.id), user.c));
        // ── 票據管理 ──
        case 'checkbook': {
          if (!txt(body.bank_code, 8)) throw new HttpError(400, '請選擇帳戶');
          return ok(await db.notes.addBook({ bank_code: txt(body.bank_code, 8), first: txt(body.first, 16), last: txt(body.last, 16),
            received_date: body.received_date ? isoDate(body.received_date) : null, note: txt(body.note, 100) }, user.c));
        }
        case 'checkbookactive': return ok(await db.notes.setBookActive(Number(body.id), Boolean(body.active)));
        case 'checkvoid': {
          if (!txt(body.reason, 100)) throw new HttpError(400, '請輸入作廢原因');
          return ok(await db.notes.voidBlank({ bank_code: txt(body.bank_code, 8), check_no: txt(body.check_no, 16), reason: txt(body.reason, 100) }, user.c));
        }
        case 'noteissue': {
          const f = { bank_code: txt(body.bank_code, 8), check_no: txt(body.check_no, 16), payee: txt(body.payee, 60), amount: Number(String(body.amount ?? '').replace(/,/g, '')),
            issue_date: body.issue_date ? isoDate(body.issue_date) : null, due_date: body.due_date ? isoDate(body.due_date) : null,
            contra_code: txt(body.contra_code, 10), memo: txt(body.memo, 100) };
          if ((body.issue_date && !f.issue_date) || (body.due_date && !f.due_date)) throw new HttpError(400, '日期格式錯誤（民國 7 碼）');
          if (!Number.isInteger(f.amount) || f.amount <= 0) throw new HttpError(400, '金額需為正整數');
          if (!f.payee) throw new HttpError(400, '請輸入受款人');
          if (!f.contra_code) throw new HttpError(400, '請輸入對方科目（借方）');
          return ok(await db.notes.issueManual(f, user.c));
        }
        case 'notecancel': {
          if (!txt(body.reason, 80)) throw new HttpError(400, '請輸入作廢原因');
          return ok(await db.notes.cancelManual(Number(body.id), txt(body.reason, 80), user.c));
        }
        case 'notemail': return ok(await db.notes.mail(Number(body.id), body.mail_date ? isoDate(body.mail_date) : null, txt(body.note, 100)));
        case 'noteclear': case 'noteunclear': {
          const id = Number(body.id); const kind = body.kind === 'R' ? 'R' : 'P';
          if (body.op === 'noteunclear') return ok(kind === 'R' ? await db.notes.unclearRecv(id) : await db.notes.unclearPay(id));
          const day = body.clear_date ? isoDate(body.clear_date) : null;
          if (body.clear_date && !day) throw new HttpError(400, '兌現日格式錯誤（民國 7 碼）');
          const sid = body.stmt_id ? Number(body.stmt_id) : null;
          return ok(kind === 'R' ? await db.notes.clearRecv(id, day, sid, user.c) : await db.notes.clearPay(id, day, sid, user.c));
        }
        case 'noterecv': {
          const f = { recv_date: body.recv_date ? isoDate(body.recv_date) : null, due_date: body.due_date ? isoDate(body.due_date) : null,
            check_no: txt(body.check_no, 20).toUpperCase(), payer_bank: txt(body.payer_bank, 30), drawer: txt(body.drawer, 60),
            amount: Number(String(body.amount ?? '').replace(/,/g, '')), payer: txt(body.payer, 120), match_key: txt(body.match_key, 40), memo: txt(body.memo, 100) };
          if ((body.recv_date && !f.recv_date) || (body.due_date && !f.due_date)) throw new HttpError(400, '日期格式錯誤（民國 7 碼）');
          if (!f.check_no) throw new HttpError(400, '請輸入票號');
          if (!f.payer_bank) throw new HttpError(400, '請輸入付款行');
          if (!f.drawer) throw new HttpError(400, '請輸入發票人');
          if (!Number.isInteger(f.amount) || f.amount <= 0) throw new HttpError(400, '金額需為正整數');
          return ok(await db.notes.receive(f, user.c));
        }
        case 'notedeposit': return ok(await db.notes.deposit(Number(body.id), txt(body.bank_code, 8), body.deposit_date ? isoDate(body.deposit_date) : null));
        case 'notebounce': {
          if (!txt(body.reason, 80)) throw new HttpError(400, '請輸入退票原因');
          return ok(await db.notes.bounce(Number(body.id), body.bounce_date ? isoDate(body.bounce_date) : null, txt(body.reason, 80), user.c));
        }
        case 'noteunbounce': return ok(await db.notes.unbounce(Number(body.id)));
        case 'noterecvvoid': {
          if (!txt(body.reason, 80)) throw new HttpError(400, '請輸入作廢原因');
          return ok(await db.notes.voidRecv(Number(body.id), txt(body.reason, 80), user.c));
        }
        // ── 銀存管理 ──
        case 'bankacct': {
          const a = {
            bank_code: txt(body.bank_code, 8).toUpperCase(), bank_name: txt(body.bank_name, 40), account_no: txt(body.account_no, 20).replace(/[\s-]/g, ''),
            account_code: txt(body.account_code, 10) || '1113', is_default: Boolean(body.is_default), active: body.active !== false,
            purpose: ['收款', '付款', '專戶', '一般'].includes(body.purpose) ? body.purpose : '一般',
            opening_date: body.opening_date ? isoDate(body.opening_date) : null, opening_balance: Number(String(body.opening_balance ?? 0).replace(/,/g, '')),
            note: txt(body.note, 100),
          };
          if (!/^[A-Z0-9]{2,8}$/.test(a.bank_code)) throw new HttpError(400, '帳戶代號 2～8 碼英數字');
          if (!a.bank_name) throw new HttpError(400, '請輸入銀行／分行名稱');
          if (body.opening_date && !a.opening_date) throw new HttpError(400, '期初日格式錯誤（民國 7 碼）');
          if (!Number.isInteger(a.opening_balance)) throw new HttpError(400, '期初餘額需為整數');
          return ok(await db.bank.saveAccount(a, Boolean(body.isNew)));
        }
        case 'bankfmt': return ok(await db.bank.saveFormat(txt(body.bank_code, 8), body.fmt || {}));
        case 'bankadj': {
          const f = { bank_code: txt(body.bank_code, 8), kind: txt(body.kind, 4), amount: Number(String(body.amount ?? '').replace(/,/g, '')),
            day: body.txn_date ? isoDate(body.txn_date) : null, to_bank: txt(body.to_bank, 8), contra_code: txt(body.contra_code, 10),
            summary: txt(body.summary, 80), stmt_id: body.stmt_id ? Number(body.stmt_id) : null };
          if (body.txn_date && !f.day) throw new HttpError(400, '日期格式錯誤（民國 7 碼）');
          if (!Number.isInteger(f.amount) || f.amount <= 0) throw new HttpError(400, '金額需為正整數');
          return ok(await db.bank.addAdjust(f, user.c));
        }
        case 'bankadjcancel': return ok(await db.bank.cancelAdjust(txt(body.ref_no, 20)));
        case 'stmtimport': return ok(await db.bank.importStmt(txt(body.bank_code, 8), body.text, user.c));
        case 'stmtauto': {
          const [f, t] = range(body, 366);
          const days = Math.min(Math.max(Number(body.days ?? 3) || 0, 0), 10);
          return ok(await db.bank.autoLink(txt(body.bank_code, 8), f, t, days, user.c));
        }
        case 'stmtdelete': {
          const [f, t] = body.dup ? range(body, 366) : [null, null];
          return ok(await db.bank.deleteStmt(txt(body.bank_code, 8), ids(body.ids), Boolean(body.dup), f, t));
        }
        case 'stmtlink': return ok(await db.bank.link(Number(body.id), ids(body.txn_ids), user.c));
        case 'stmtunlink': return ok(await db.bank.unlink(Number(body.id)));
        case 'stmtignore': {
          if (!txt(body.reason, 100)) throw new HttpError(400, '請輸入忽略原因');
          return ok(await db.bank.ignore(Number(body.id), txt(body.reason, 100), user.c));
        }
        case 'stmtsusp': return ok(await db.bank.stmtToSusp(Number(body.id), { payer: txt(body.payer, 120), match_key: body.match_key === undefined ? undefined : txt(body.match_key, 40) }, user.c));
        case 'reconconfirm': case 'reconcancel': {
          const per = period(body.period);
          if (body.op === 'reconcancel') return ok(await db.bank.cancelRecon(txt(body.bank_code, 8), per));
          const sb = body.stmt_balance === '' || body.stmt_balance === undefined || body.stmt_balance === null ? null : Number(String(body.stmt_balance).replace(/,/g, ''));
          if (sb !== null && !Number.isInteger(sb)) throw new HttpError(400, '對帳單餘額需為整數');
          return ok(await db.bank.confirmRecon(txt(body.bank_code, 8), per, sb, user.c));
        }
        // ── 暫收管理 ──
        case 'suspreg': return ok(await db.susp.register(suspInput(body), user.c));
        case 'suspimport': return ok(await db.susp.importRows(suspImport(body.text), user.c));
        case 'suspauto': return ok(await db.susp.autoMatch(ids(body.ids), user.c));
        case 'suspmatch': {
          const items = (Array.isArray(body.items) ? body.items : []).map((x) => ({ ledger_id: Number(x.ledger_id), amount: Number(x.amount) }))
            .filter((x) => x.amount);
          if (!items.length) throw new HttpError(400, '請輸入沖銷金額');
          if (items.some((x) => !Number.isInteger(x.ledger_id) || !Number.isInteger(x.amount) || x.amount <= 0)) throw new HttpError(400, '沖銷金額需為正整數');
          const day = body.match_date ? isoDate(body.match_date) : null;
          if (body.match_date && !day) throw new HttpError(400, '沖銷日格式錯誤（民國 7 碼）');
          return ok(await db.susp.manualMatch({ susp_id: Number(body.susp_id), day, items }, user.c));
        }
        case 'suspunmatch': return ok(await db.susp.cancelMatch(Number(body.id), txt(body.reason, 80), user.c));
        case 'susphold': return ok(await db.susp.setHold(Number(body.id), body.mode === 'over' ? 'over' : 'clear'));
        case 'susprefund': {
          const f = { susp_id: Number(body.susp_id), amount: Number(body.amount), day: body.pay_date ? isoDate(body.pay_date) : null,
            payee_name: txt(body.payee_name, 60), pay_cond: txt(body.pay_cond, 1), payee_bank: txt(body.payee_bank, 7),
            payee_account: txt(body.payee_account, 20).replace(/[\s-]/g, ''), memo: txt(body.memo, 100) };
          if (body.pay_date && !f.day) throw new HttpError(400, '退款日格式錯誤（民國 7 碼）');
          if (!Number.isInteger(f.amount) || f.amount <= 0) throw new HttpError(400, '退款金額需為正整數');
          if (!f.payee_name) throw new HttpError(400, '請輸入受款人');
          if (!['1', '3', '4'].includes(f.pay_cond)) throw new HttpError(400, '退款方式請選 現金／匯款／刷退');
          if (f.pay_cond === '3' && (!/^\d{3,7}$/.test(f.payee_bank) || !/^\d{6,16}$/.test(f.payee_account))) throw new HttpError(400, '匯款請輸入受款銀行代碼（3～7 碼）與帳號（6～16 碼）');
          if (f.pay_cond !== '3') { f.payee_bank = ''; f.payee_account = ''; }
          return ok(await db.susp.refund(f, user.c));
        }
        case 'susprefundcancel': return ok(await db.susp.cancelRefund(Number(body.id), txt(body.reason, 80), user.c));
        case 'suspvoid': {
          if (!txt(body.reason, 80)) throw new HttpError(400, '請輸入作廢原因');
          return ok(await db.susp.voidSusp(Number(body.id), txt(body.reason, 80), user.c));
        }
        case 'cardsettle': {
          const list = ids(body.ids);
          if (!list.length) throw new HttpError(400, '請勾選要撥款的信用卡暫收');
          const day = body.settle_date ? isoDate(body.settle_date) : null;
          if (body.settle_date && !day) throw new HttpError(400, '撥款日格式錯誤（民國 7 碼）');
          const fee = Number(body.fee || 0);
          if (!Number.isInteger(fee) || fee < 0) throw new HttpError(400, '手續費需為 0 或正整數');
          return ok(await db.susp.cardSettle({ ids: list, day, fee, acquirer: txt(body.acquirer, 20) }, user.c));
        }
        case 'cardunsettle': return ok(await db.susp.cardUnsettle(Number(body.id), txt(body.reason, 80), user.c));
        case 'reservecreate': return ok(await db.reserveCreate(period(body.period), user.c));
        case 'accountsave': return ok(await db.saveAccount(body || {}));
        case 'manualsave': {
          const d = isoDate(body.vdate);
          if (!d) throw new HttpError(400, '傳票日期格式錯誤（民國 7 碼）');
          return ok(await db.saveManual({ ...body, vdate: d }, user.c));
        }
        case 'reopen': return ok(await db.reopenPeriod(period(body.period), body.reason, user.c));
        case 'ricreate': return ok(await db.riCreate(period(body.period), user.c));
        case 'risave': return ok(await db.saveReinsurer(body || {}));
        case 'treatysave': {
          const eff = isoDate(body.eff_from);
          if (!eff) throw new HttpError(400, '生效日格式錯誤（民國 7 碼）');
          return ok(await db.saveTreaty({ ...body, eff_from: eff }, user.c));
        }
        case 'treatydel': return ok(await db.deleteTreaty(Number(body.id)));
        case 'ristmtcreate': return ok(await db.riStmtCreate(String(body.quarter || ''), user.c));
        case 'ristmtvoid': return ok(await db.riStmtVoid(Number(body.id)));
        case 'ristmtsettle': {
          const d = body.date ? isoDate(body.date) : null;
          if (body.date && !d) throw new HttpError(400, '結算日格式錯誤（民國 7 碼）');
          return ok(await db.riStmtSettle(Number(body.id), d, user.c));
        }
        case 'vatcreate': return ok(await db.vatCreate(period(body.period), user.c));
        case 'vatpay': {
          const d = body.pay_date ? isoDate(body.pay_date) : null;
          if (body.pay_date && !d) throw new HttpError(400, '繳款日格式錯誤（民國 7 碼）');
          return ok(await db.vatPay(period(body.period), d, user.c));
        }
        case 'refundcancel':
          if (!Number(body.id)) throw new HttpError(400, '缺少退費單');
          if (!String(body.reason || '').trim()) throw new HttpError(400, '請輸入取消原因');
          return ok(await db.cancelRefund(Number(body.id), body.reason, user.c));
        case 'brokersave': return ok(await db.saveBroker(brokerInput(body), user.c));
        case 'agentsave': return ok(await db.saveAgent(agentInput(body), user.c));
        case 'stmtcreate': {
          const [from, to] = range(body, 366);
          const agent = body.agent === 'B' ? 'B' : body.agent === 'E' ? 'E' : null;
          if (!agent) throw new HttpError(400, '請選身分別（公司業代／保經）');
          const payees = Array.isArray(body.payees) ? body.payees.map((x) => txt(x, 10)).filter(Boolean).slice(0, 500) : null;
          return ok(await db.createStatements(agent, from, to, payees, user.c));
        }
        case 'stmtconfirm': {
          if (!Number(body.id)) throw new HttpError(400, '缺少對帳單');
          const f = { invoice_no: txt(body.invoice_no, 10).toUpperCase(), invoice_date: body.invoice_date ? isoDate(body.invoice_date) : null,
            withhold_amt: Number(body.withhold_amt || 0), pay_cond: txt(body.pay_cond || '3', 1),
            payee_bank: txt(body.payee_bank, 7), payee_account: txt(body.payee_account, 20).replace(/[\s-]/g, ''), memo: txt(body.memo, 100) };
          if (f.invoice_no && !/^[A-Z]{2}\d{8}$/.test(f.invoice_no)) throw new HttpError(400, '發票號碼格式：2 碼英文＋8 碼數字');
          if (body.invoice_date && !f.invoice_date) throw new HttpError(400, '發票日期格式錯誤（民國 7 碼）');
          if (f.invoice_date && f.invoice_date > db.taipeiToday()) throw new HttpError(400, '發票日期不可晚於今天');
          if (!Number.isInteger(f.withhold_amt) || f.withhold_amt < 0) throw new HttpError(400, '代扣稅款需為 0 以上的整數');
          if (!['1', '2', '3'].includes(f.pay_cond)) throw new HttpError(400, '付款方式請選 現金／開票／匯款');
          if (f.payee_bank && !/^\d{3,7}$/.test(f.payee_bank)) throw new HttpError(400, '受款銀行代碼需為 3～7 碼數字');
          if (f.payee_account && !/^\d{6,16}$/.test(f.payee_account)) throw new HttpError(400, '受款帳號需為 6～16 碼數字');
          return ok(await db.confirmStatement(Number(body.id), f, user.c));
        }
        case 'stmtpay': {
          const ids = (Array.isArray(body.ids) ? body.ids : [body.id]).map(Number).filter((n) => n > 0).slice(0, 300);
          if (!ids.length) throw new HttpError(400, '請選擇對帳單');
          const day = body.pay_date ? isoDate(body.pay_date) : null;
          if (body.pay_date && !day) throw new HttpError(400, '付款日格式錯誤（民國 7 碼）');
          return ok(await db.payStatements(ids, day, user.c));
        }
        case 'stmtunpay':
          if (!Number(body.id)) throw new HttpError(400, '缺少對帳單');
          return ok(await db.unpayStatement(Number(body.id)));
        case 'stmtvoid':
          if (!Number(body.id)) throw new HttpError(400, '缺少對帳單');
          if (!String(body.reason || '').trim()) throw new HttpError(400, '請輸入作廢原因');
          return ok(await db.voidStatement(Number(body.id), body.reason, user.c));
        case 'paycancel':
          if (!Number(body.id)) throw new HttpError(400, '缺少付款單');
          if (!String(body.reason || '').trim()) throw new HttpError(400, '請輸入取消原因');
          return ok(await db.cancelPayment(Number(body.id), body.reason, user.c));
        default:
          throw new HttpError(400, '不支援的動作');
      }
    }
    if (/^pu_/.test(String(query.op || ''))) return ok(await db.pu.get(query, user));
    switch (query.op) {
      case 'preview': {
        const [from, to] = range(query);
        const r = await db.previewVouchers(from, to);
        return ok({ from, to, vouchers: strip(r.vouchers), skipped: r.skipped });
      }
      case 'vouchers': {
        const [from, to] = range(query, 366);
        return ok(await db.listVouchers(from, to, query.status));
      }
      case 'voucher': {
        const v = await db.getVoucher(String(query.no || ''));
        if (!v) throw new HttpError(404, '查無此傳票');
        return ok(v);
      }
      case 'periods': return ok(await db.listPeriods());
      case 'trial': return ok(await db.trialBalance(period(query.period), query.unposted === '1'));
      case 'sub': {
        const kind = ['AP', 'CM', 'RI'].includes(query.kind) ? query.kind : 'AR';
        const asof = isoDate(query.asof) || db.taipeiToday();
        return ok(await db.subledger(kind, asof));
      }
      case 'ledger': {
        if (query.id) {
          const r = await db.getLedger(query.id);
          if (!r) throw new HttpError(404, '查無此帳款');
          return ok(r);
        }
        return ok(await db.listLedger({ kw: String(query.kw || '').trim(), frcvpay: query.frcvpay || '', ftype: query.ftype || '' }));
      }
      case 'facats': return ok(await db.fa.listCategories());
      case 'falist': return ok(await db.fa.list({ status: txt(query.status, 4), category: txt(query.category, 6), kw: txt(query.kw, 40), asOf: query.as_of ? isoDate(query.as_of) : null }));
      case 'fa': return ok(await db.fa.get(Number(query.id)));
      case 'fadepr': return ok(await db.fa.deprPreview(period(query.period)));
      case 'fadeprruns': return ok(await db.fa.deprRuns());
      case 'famove': return ok(await db.fa.movement(period(query.from), period(query.to || query.from)));
      case 'facounts': return ok(await db.fa.countList());
      case 'facountitems': return ok(await db.fa.countItems(Number(query.id)));
      case 'checkbooks': return ok(await db.notes.listBooks());
      case 'nextcheck': return ok(await db.notes.nextCheck(txt(query.bank_code, 8)));
      case 'notepay': case 'noterecvlist': {
        const [f, t] = range(query, 732);
        const a = { from: f, to: t, status: txt(query.status, 4), kw: txt(query.kw, 40) };
        return ok(query.op === 'notepay' ? await db.notes.listPay(a) : await db.notes.listRecv(a));
      }
      case 'notecand': return ok(await db.notes.candidates(Number(query.stmt_id)));
      case 'gllines': {
        const [f, t] = range(query, 732);
        const code = txt(query.code, 10);
        if (!code) throw new HttpError(400, '請輸入科目代號');
        return ok(await db.glLines({ code, kw: txt(query.kw, 40), from: f, to: t }));
      }
      case 'bankaccts': return ok(await db.bank.listAccounts());
      case 'bankledger': { const [f, t] = range(query, 366); return ok(await db.bank.ledger(txt(query.bank_code, 8), f, t)); }
      case 'stmtlist': {
        const [f, t] = range(query, 366);
        return ok(await db.bank.listStmt(txt(query.bank_code, 8), f, t, ['未勾稽', '已勾稽', '忽略'].includes(query.status) ? query.status : ''));
      }
      case 'banktxnopen': {
        const [f, t] = range(query, 366);
        return ok(await db.bank.openTxns(txt(query.bank_code, 8), f, t, ['D', 'C'].includes(query.dc) ? query.dc : ''));
      }
      case 'recon': {
        const per = period(query.period);
        const sb = query.stmt_balance === undefined || query.stmt_balance === '' ? null : Number(String(query.stmt_balance).replace(/,/g, ''));
        if (sb !== null && !Number.isInteger(sb)) throw new HttpError(400, '對帳單餘額需為整數');
        return ok(await db.bank.recon(txt(query.bank_code, 8), per, sb));
      }
      case 'bankcheck': return ok(await db.bank.checkReport(period(query.period)));
      case 'reconlist': return ok(await db.bank.listRecon(txt(query.bank_code, 8)));
      case 'susplist': {
        const [f, t] = range(query, 366);
        const st = ['未結清', '未沖銷', '待人工', '部分沖銷', '已沖銷', '溢收待退', '已退款', '作廢'].includes(query.status) ? query.status : '';
        return ok(await db.susp.list({ from: f, to: t, status: st, src: /^[1-7]$/.test(query.src || '') ? query.src : '', kw: txt(query.kw, 40) }));
      }
      case 'susp': return ok(await db.susp.get(Number(query.id)));
      case 'suspledgers': return ok(await db.susp.openLedgers(txt(query.kw, 40)));
      case 'cardpending': return ok(await db.susp.cardPending());
      case 'cardsettles': { const [f, t] = range(query, 366); return ok(await db.susp.cardSettles(f, t)); }
      case 'suspense': { const [f, t] = range(query, 366); return ok(await db.listSuspense(f, t)); }
      case 'bank': { const [f, t] = range(query, 366); return ok(await db.listBankTxn(f, t)); }
      case 'claims': { const [f, t] = range(query, 366); return ok(await db.listClaims(f, t)); }
      case 'rates': return ok(await db.listRateVers());
      case 'commit': {
        const r = await db.getCommit(query.id);
        if (!r) throw new HttpError(404, '查無佣金帳款');
        return ok(r);
      }
      case 'brokers': return ok(await db.listBrokers());
      case 'reserve': return ok(await db.reservePreview(period(query.period)));
      case 'closecheck': return ok(await db.closeCheckList(period(query.period)));
      case 'accounts': return ok(await db.listAccounts());
      case 'manuals': {
        const from = isoDate(query.from), to = isoDate(query.to);
        if (!from || !to) throw new HttpError(400, '請輸入日期區間（民國 7 碼）');
        return ok(await db.listManual(from, to));
      }
      case 'periodlog': return ok(await db.periodLog());
      case 'fs': return ok(await db.financialStatements(period(query.period)));
      case 'ri': return ok(await db.riPreview(period(query.period)));
      case 'reinsurers': return ok(await db.listReinsurers());
      case 'treaties': return ok(await db.listTreaties());
      case 'ristmtpreview': return ok(await db.riStmtPreview(String(query.quarter || '')));
      case 'ristmts': return ok(await db.listRiStmts());
      case 'ristmt': return ok(await db.getRiStmt(Number(query.id)));
      case 'vat': return ok(await db.vatPreview(period(query.period)));
      case 'vats': return ok(await db.listVatRuns());
      case 'refundable': return ok(await db.listRefundable(txt(query.kw, 20)));
      case 'refunds': { const [f, t] = range(query, 366); return ok(await db.listRefunds(f, t, ['已退費', '已作廢'].includes(query.status) ? query.status : '')); }
      case 'stmtpreview': {
        const [from, to] = range(query, 366);
        return ok(await db.previewStatements(query.agent === 'B' ? 'B' : 'E', from, to));
      }
      case 'stmts': {
        const [from, to] = range(query, 366);
        return ok(await db.listStatements(from, to, ['E', 'B'].includes(query.agent) ? query.agent : '',
          ['已彙計', '已確認', '已付款', '已作廢'].includes(query.status) ? query.status : ''));
      }
      case 'stmt': {
        const r = await db.getStatement(query.id);
        if (!r) throw new HttpError(404, '查無對帳單');
        return ok(r);
      }
      case 'commits': {
        const [from, to] = range(query, 366);
        return ok(await db.listCommits({ from, to, agent: ['E', 'B'].includes(query.agent) ? query.agent : '',
          fstatus: ['N', 'R', 'S', 'P'].includes(query.fstatus) ? query.fstatus : '', kw: String(query.kw || '').trim().slice(0, 20) }));
      }
      case 'payable': return ok(await db.listPayable(String(query.kw || '').trim().slice(0, 20)));
      case 'payments': { const [f, t] = range(query, 366); return ok(await db.listPayments(f, t, query.status)); }
      default: throw new HttpError(400, '不支援的查詢');
    }
  },

  /** 建立財會新增的資料表／欄位（可重複執行；既有資料表由住火系統 /api/init 建立） */
  async init() {
    await db.getPool().query(SCHEMA);
    return ok({ ok: true, message: '財會資料表已更新' });
  },
};

async function run(name, { method, query = {}, body = {}, headers = {} }) {
  try {
    const h = handlers[name];
    if (!h) throw new HttpError(404, 'API not found');
    return await h({ method, query, body: body || {}, headers: headers || {} });
  } catch (e) {
    if (e.status) return { status: e.status, data: { error: e.message } };
    console.error(e);
    return { status: 500, data: { error: e.code ? `資料庫錯誤：${e.message}` : (e.message || '系統錯誤') } };
  }
}

function vercel(name) {
  return async (req, res) => {
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { body = {}; } }
    const r = await run(name, { method: req.method, query: req.query || {}, body, headers: req.headers || {} });
    res.setHeader('Cache-Control', 'no-store');
    for (const [k, v] of Object.entries(r.headers || {})) res.setHeader(k, v);
    res.status(r.status).json(r.data);
  };
}

module.exports = { run, vercel, handlers };
