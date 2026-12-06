/* 藍天產險 財會作業（前端） */
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (n) => (n === null || n === undefined || n === '' ? '' : Number(n).toLocaleString('zh-TW'));
  const nz = (n) => (Number(n) ? num(n) : '');
  const VTYPE = { ISSUE: '出單立帳', RECEIPT: '收費沖銷', CLAIM: '理賠結案', PAYMENT: '理賠付款', REVERSAL: '沖正' };
  const PAY = { 1: '現金', 2: '開票', 3: '匯款', 4: '信用卡', 5: '電子支付' };

  // ── 日期：畫面一律民國年 ──
  const taipei = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const roc = (iso) => { if (!iso) return ''; const [y, m, d] = String(iso).slice(0, 10).split('-'); return `${Number(y) - 1911}${m}${d || ''}`; };
  const rocP = (p) => roc(`${p}-01`).slice(0, 5); // YYYY-MM → 11512
  const rocShow = (iso) => { const r = roc(iso); return r.length === 7 ? `${r.slice(0, 3)}/${r.slice(3, 5)}/${r.slice(5)}` : r; };
  const today = taipei();
  const monthStart = today.slice(0, 8) + '01';

  // ── 共用 ──
  let me = null;
  const toast = (msg, err) => {
    const t = $('toast');
    t.textContent = msg; t.className = 'toast' + (err ? ' err' : '');
    clearTimeout(t._h); t._h = setTimeout(() => t.classList.add('hidden'), err ? 6000 : 3000);
  };
  async function api(path, opt = {}) {
    const r = await fetch(path, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, ...opt,
      body: opt.body ? JSON.stringify(opt.body) : undefined });
    const d = await r.json().catch(() => ({}));
    if (r.status === 401 && path.startsWith('/api/acct')) { location.href = d.login || '/'; throw new Error('請重新登入'); }
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  }
  const get = (op, params = {}) => api(`/api/acct?${new URLSearchParams({ op, ...params })}`);
  const post = (body) => api('/api/acct', { method: 'POST', body });
  async function busy(btn, fn) {
    btn.disabled = true;
    try { await fn(); } catch (e) { toast(e.message, true); } finally { btn.disabled = false; }
  }
  const empty = (msg) => `<div class="empty">${esc(msg)}</div>`;
  const tag = (s) => `<span class="tag ${esc(s)}">${esc(s)}</span>`;
  function csv(name, rows) {
    const text = '﻿' + rows.map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text], { type: 'text/csv' })), download: name });
    a.click(); URL.revokeObjectURL(a.href);
  }
  function modal(title, html) { $('mTitle').textContent = title; $('mBody').innerHTML = html; $('modal').classList.remove('hidden'); }
  $('mClose').onclick = () => $('modal').classList.add('hidden');
  $('modal').addEventListener('click', (e) => { if (e.target.id === 'modal') $('modal').classList.add('hidden'); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('modal').classList.add('hidden'); });

  // ── 分頁 ──
  document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('hidden', p.id !== `tab-${b.dataset.tab}`));
    if (b.dataset.tab === 'close') loadPeriods();
    if (b.dataset.tab === 'pay' && !b.dataset.loaded) { b.dataset.loaded = '1'; loadPayable().catch((e) => toast(e.message, true)); loadPayments().catch((e) => toast(e.message, true)); }
  }));

  // ── 傳票明細表格 ──
  function linesTable(lines) {
    const dr = lines.reduce((t, l) => t + Number(l.dr), 0);
    const cr = lines.reduce((t, l) => t + Number(l.cr), 0);
    return `<div class="wrap"><table class="t"><thead><tr><th class="c">#</th><th>科目</th><th class="n">借方</th><th class="n">貸方</th><th>子帳號</th><th>摘要</th></tr></thead><tbody>
      ${lines.map((l) => `<tr><td class="c">${l.line_no}</td><td>${esc(l.account_code)} ${esc(l.account_name || '')}</td>
        <td class="n money">${nz(l.dr)}</td><td class="n money">${nz(l.cr)}</td><td class="mono">${esc(l.ipolicy1 || '')}</td><td>${esc(l.memo)}</td></tr>`).join('')}
      </tbody><tfoot><tr><td></td><td>合計</td><td class="n">${num(dr)}</td><td class="n">${num(cr)}</td><td colspan="2">${dr === cr ? '<span class="ok">借貸平衡</span>' : '<span class="bad">不平衡</span>'}</td></tr></tfoot></table></div>`;
  }

  // ═════════ 傳票開立 ═════════
  $('cFrom').value = roc(today); $('cTo').value = roc(today);
  function renderCreate(d, created) {
    const vs = created ? d.created : d.vouchers;
    let html = '';
    if (d.skipped && d.skipped.length) {
      html += `<div class="msg err">下列帳款無法開立（請檢查科目設定）：${d.skipped.map((s) => esc(`${s.ipolicy1 || s.iclose || ''} ${s.reason || ''}`)).join('；')}</div>`;
    }
    if (!vs.length) return html + empty(created ? '沒有需要開立的傳票（區間內帳款都已開立）' : '區間內沒有待開立的帳款');
    html += `<div class="msg">${created ? `已開立 <b>${vs.length}</b> 張傳票，請到「傳票管理」過帳。` : `預覽：將開立 <b>${vs.length}</b> 張傳票（尚未寫入）。`}</div>`;
    html += vs.map((v) => `<div class="msg">
      <div><b class="mono">${esc(v.voucher_no || '（預覽）')}</b>　${rocShow(v.vdate)}　${esc(v.vkind)}・${esc(VTYPE[v.vtype] || v.vtype)}　${esc(v.summary)}　單據 ${v.doc_count} 筆</div>
      ${linesTable(v.lines)}</div>`).join('');
    return html;
  }
  $('btnPreview').onclick = (e) => busy(e.target, async () => {
    const d = await get('preview', { from: $('cFrom').value, to: $('cTo').value });
    $('createOut').innerHTML = renderCreate(d, false);
  });
  $('btnCreate').onclick = (e) => busy(e.target, async () => {
    if (!confirm(`確定開立 ${$('cFrom').value}～${$('cTo').value} 的傳票？`)) return;
    const d = await post({ op: 'create', from: $('cFrom').value, to: $('cTo').value });
    $('createOut').innerHTML = renderCreate(d, true);
    toast(`已開立 ${d.created.length} 張傳票`);
  });

  // ═════════ 傳票管理 ═════════
  $('vFrom').value = roc(monthStart); $('vTo').value = roc(today);
  let vRows = [];
  async function loadVouchers() {
    vRows = await get('vouchers', { from: $('vFrom').value, to: $('vTo').value, status: $('vStatus').value });
    if (!vRows.length) { $('vOut').innerHTML = empty('查無傳票'); return; }
    const cnt = (s) => vRows.filter((v) => v.status === s).length;
    $('vOut').innerHTML = `<div class="summary">
      <div class="card"><small>傳票</small><b>${vRows.length}</b></div>
      <div class="card"><small>待過帳</small><b>${cnt('已開立')}</b></div>
      <div class="card"><small>已過帳</small><b>${cnt('已過帳')}</b></div>
      <div class="card"><small>已沖正／已作廢</small><b>${cnt('已沖正')}／${cnt('已作廢')}</b></div></div>
      <div class="wrap"><table class="t"><thead><tr><th class="c"><input type="checkbox" id="vAll" aria-label="全選待過帳"></th><th>傳票號碼</th><th>日期</th><th>類別</th><th>摘要</th>
        <th class="n">借貸金額</th><th class="c">單據</th><th>狀態</th><th>開立／過帳</th><th></th></tr></thead><tbody>
      ${vRows.map((v) => `<tr>
        <td class="c">${v.status === '已開立' ? `<input type="checkbox" class="vSel" value="${esc(v.voucher_no)}">` : ''}</td>
        <td class="mono"><a href="#" data-no="${esc(v.voucher_no)}" class="vOpen">${esc(v.voucher_no)}</a></td>
        <td>${rocShow(v.vdate)}</td><td>${esc(v.vkind)}<br><small>${esc(VTYPE[v.vtype] || v.vtype)}</small></td>
        <td>${esc(v.summary)}${v.reversed_by ? `<br><small>沖正傳票 ${esc(v.reversed_by)}</small>` : ''}${v.void_reason ? `<br><small>作廢：${esc(v.void_reason)}</small>` : ''}</td>
        <td class="n money">${num(v.total_dr)}</td><td class="c">${v.doc_count || ''}</td><td>${tag(v.status)}</td>
        <td><small>${esc(v.created_by)}${v.posted_by ? ` ／ ${esc(v.posted_by)}` : ''}</small></td>
        <td style="white-space:nowrap">
          ${v.status === '已開立' && v.vtype !== 'REVERSAL' ? `<button class="small danger vVoid" data-no="${esc(v.voucher_no)}">作廢</button>` : ''}
          ${v.status === '已過帳' && v.vtype !== 'REVERSAL' ? `<button class="small vRev" data-no="${esc(v.voucher_no)}">沖正</button>` : ''}
        </td></tr>`).join('')}
      </tbody></table></div>`;
    $('vAll').onchange = (e) => document.querySelectorAll('.vSel').forEach((c) => { c.checked = e.target.checked; });
  }
  $('btnVList').onclick = (e) => busy(e.target, loadVouchers);
  $('btnPostSel').onclick = (e) => busy(e.target, async () => {
    const nos = [...document.querySelectorAll('.vSel:checked')].map((c) => c.value);
    if (!nos.length) return toast('請勾選要過帳的傳票', true);
    const r = await post({ op: 'post', nos });
    toast(`過帳 ${r.posted.length} 張${r.skipped.length ? `，略過 ${r.skipped.length} 張（${r.skipped.map((s) => s.reason).join('、')}）` : ''}`, r.skipped.length > 0);
    await loadVouchers();
  });
  $('btnPostAll').onclick = (e) => busy(e.target, async () => {
    if (!confirm(`將 ${$('vFrom').value}～${$('vTo').value} 所有「已開立」的傳票過帳？`)) return;
    const r = await post({ op: 'post', from: $('vFrom').value, to: $('vTo').value });
    toast(`過帳 ${r.posted.length} 張${r.skipped.length ? `，略過 ${r.skipped.length} 張` : ''}`, r.skipped.length > 0);
    await loadVouchers();
  });
  $('vOut').addEventListener('click', async (e) => {
    const t = e.target;
    if (t.classList.contains('vOpen')) { e.preventDefault(); return openVoucher(t.dataset.no); }
    if (t.classList.contains('vVoid')) {
      const reason = prompt(`作廢傳票 ${t.dataset.no}\n請輸入作廢原因（來源帳款會放回待開立）：`);
      if (!reason || !reason.trim()) return;
      return busy(t, async () => { await post({ op: 'void', no: t.dataset.no, reason }); toast(`${t.dataset.no} 已作廢`); await loadVouchers(); });
    }
    if (t.classList.contains('vRev')) {
      const reason = prompt(`沖正傳票 ${t.dataset.no}\n會開一張今天的沖正傳票（借貸對調，待過帳），來源帳款放回待開立。\n請輸入沖正原因：`);
      if (!reason || !reason.trim()) return;
      return busy(t, async () => {
        const r = await post({ op: 'reverse', no: t.dataset.no, reason });
        toast(`已開立沖正傳票 ${r.reversal_no}，請過帳；如需重開請到「傳票開立」`);
        await loadVouchers();
      });
    }
  });
  async function openVoucher(no) {
    try {
      const v = await get('voucher', { no });
      modal(`傳票 ${v.voucher_no}`, `<div class="kv">
        <div><span>日期</span>${rocShow(v.vdate)}</div><div><span>類別</span>${esc(v.vkind)}・${esc(VTYPE[v.vtype] || v.vtype)}</div>
        <div><span>狀態</span>${tag(v.status)}</div><div><span>單據</span>${v.doc_count} 筆</div>
        <div><span>開立</span>${esc(v.created_by)} ${v.created_at ? esc(String(v.created_at).slice(0, 16).replace('T', ' ')) : ''}</div>
        <div><span>過帳</span>${esc(v.posted_by || '')} ${v.posted_at ? esc(String(v.posted_at).slice(0, 16).replace('T', ' ')) : ''}</div>
        ${v.reversal_of ? `<div><span>沖正原傳票</span>${esc(v.reversal_of)}</div>` : ''}
        ${v.reversed_by ? `<div><span>沖正傳票</span>${esc(v.reversed_by)}</div>` : ''}
        ${v.void_reason ? `<div><span>作廢原因</span>${esc(v.void_reason)}</div>` : ''}
        <div style="grid-column:1/-1"><span>摘要</span>${esc(v.summary)}</div></div>${linesTable(v.lines)}`);
    } catch (e) { toast(e.message, true); }
  }

  // ═════════ 理賠付款 ═════════
  const PCOND = { 1: '現金', 2: '開票', 3: '匯款' };
  $('pFrom').value = roc(today.slice(0, 8) + '01'); $('pTo').value = roc(today); $('pCfmDate').value = roc(today);
  let payable = [];
  async function loadPayable() {
    payable = await get('payable', { kw: $('payKw').value.trim() });
    $('payableOut').innerHTML = payable.length ? `<div class="wrap"><table class="t"><thead><tr><th>賠款號碼</th><th>受理號碼</th><th>保單號碼</th><th>結案日</th>
      <th class="n">賠款金額</th><th class="n">已付款</th><th class="n">待付款</th><th class="n">未付</th><th></th></tr></thead><tbody>
      ${payable.map((r, i) => `<tr><td class="mono">${esc(r.iclose)}</td><td class="mono">${esc(r.iclaim)}</td><td class="mono">${esc(r.ipolicy1)}</td><td>${rocShow(r.dclose)}</td>
        <td class="n money">${num(r.claim_amt)}</td><td class="n">${nz(r.paid_amt)}</td><td class="n">${nz(r.pending_amt)}</td><td class="n money"><b>${num(r.unpaid)}</b></td>
        <td><button class="small primary payReg" data-i="${i}">登錄付款</button></td></tr>`).join('')}</tbody></table></div>` : empty('沒有待付賠款');
  }
  $('btnPayable').onclick = (e) => busy(e.target, loadPayable);
  $('payKw').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnPayable').click(); });
  $('payableOut').addEventListener('click', (e) => {
    if (!e.target.classList.contains('payReg')) return;
    const r = payable[Number(e.target.dataset.i)];
    modal(`登錄付款　${r.iclose}`, `<div class="kv"><div><span>受理號碼</span>${esc(r.iclaim)}</div><div><span>保單號碼</span>${esc(r.ipolicy1)}</div><div><span>未付金額</span><b>${num(r.unpaid)}</b></div></div>
      <div class="form">
        <label class="r" for="fPayee">受款人</label><input id="fPayee" maxlength="60">
        <label class="r" for="fPid">身分證／統編</label><input id="fPid" maxlength="12" placeholder="選填">
        <label class="r">付款方式</label><div class="radios">
          <label><input type="radio" name="fCond" value="3" checked> 匯款</label><label><input type="radio" name="fCond" value="2"> 開票</label><label><input type="radio" name="fCond" value="1"> 現金</label></div>
        <label class="r f3" for="fBank">受款銀行代碼</label><input class="f3" id="fBank" maxlength="7" inputmode="numeric" placeholder="例 812">
        <label class="r f3" for="fAcct">受款帳號</label><input class="f3" id="fAcct" maxlength="20" inputmode="numeric">
        <label class="r f2 hidden" for="fCheck">支票號碼</label><input class="f2 hidden" id="fCheck" maxlength="20" placeholder="可於確認付款時再填">
        <label class="r" for="fAmt">付款金額</label><input id="fAmt" inputmode="numeric" value="${r.unpaid}">
        <label class="r" for="fDate">預定付款日</label><input id="fDate" class="d7" maxlength="7" inputmode="numeric" value="${roc(today)}">
        <label class="r" for="fMemo">備註</label><input id="fMemo" maxlength="100">
      </div>
      <div class="form-actions"><button type="button" id="fCancel">取消</button><button type="button" id="fSave" class="primary">登錄</button></div>`);
    const sync = () => {
      const c = document.querySelector('input[name=fCond]:checked').value;
      document.querySelectorAll('.f3').forEach((x) => x.classList.toggle('hidden', c !== '3'));
      document.querySelectorAll('.f2').forEach((x) => x.classList.toggle('hidden', c !== '2'));
    };
    document.querySelectorAll('input[name=fCond]').forEach((x) => x.addEventListener('change', sync));
    $('fCancel').onclick = () => $('modal').classList.add('hidden');
    $('fPayee').focus();
    $('fSave').onclick = (ev) => busy(ev.target, async () => {
      const d = await post({ op: 'payreg', iclose: r.iclose, payee_name: $('fPayee').value, payee_id: $('fPid').value,
        pay_cond: document.querySelector('input[name=fCond]:checked').value, payee_bank: $('fBank').value, payee_account: $('fAcct').value,
        check_no: $('fCheck').value, amount: Number(String($('fAmt').value).replace(/,/g, '')), pay_date: $('fDate').value, memo: $('fMemo').value });
      $('modal').classList.add('hidden');
      toast(`已登錄付款單 ${d.pay_no}（待付款）`);
      $('pStatus').value = '待付款';
      if (d.pay_date < roc2iso($('pFrom').value) || d.pay_date > roc2iso($('pTo').value)) { $('pFrom').value = roc(d.pay_date); $('pTo').value = roc(d.pay_date); }
      await Promise.all([loadPayable(), loadPayments()]);
    });
  });
  const roc2iso = (r) => (/^\d{7}$/.test(r) ? `${Number(r.slice(0, 3)) + 1911}-${r.slice(3, 5)}-${r.slice(5)}` : '');
  const maskAcct = (a) => (a && a.length > 4 ? '•'.repeat(Math.min(a.length - 4, 8)) + a.slice(-4) : a || '');

  let payRows = [];
  async function loadPayments() {
    payRows = await get('payments', { from: $('pFrom').value, to: $('pTo').value, status: $('pStatus').value });
    if (!payRows.length) { $('payOut').innerHTML = empty('查無付款單'); return; }
    const sum = (s) => payRows.filter((r) => r.status === s).reduce((t, r) => t + Number(r.amount), 0);
    $('payOut').innerHTML = `<div class="summary"><div class="card"><small>待付款</small><b>${num(sum('待付款'))}</b></div>
      <div class="card"><small>已付款</small><b>${num(sum('已付款'))}</b></div></div>
      <div class="wrap"><table class="t"><thead><tr><th class="c"><input type="checkbox" id="pAll" aria-label="全選待付款"></th><th>付款單號</th><th>付款日</th><th>賠款號碼</th>
      <th>受款人</th><th>付款方式</th><th class="n">金額</th><th>狀態</th><th>支出傳票</th><th></th></tr></thead><tbody>
      ${payRows.map((r) => `<tr>
        <td class="c">${r.status === '待付款' ? `<input type="checkbox" class="pSel" value="${r.id}">` : ''}</td>
        <td class="mono">${esc(r.pay_no)}</td><td>${rocShow(r.pay_date)}</td><td class="mono">${esc(r.iclose)}</td>
        <td>${esc(r.payee_name)}${r.payee_id ? `<br><small>${esc(r.payee_id.slice(0, 2))}••••${esc(r.payee_id.slice(-2))}</small>` : ''}</td>
        <td>${esc(PCOND[r.pay_cond] || r.pay_cond)}${r.pay_cond === '3' ? `<br><small>${esc(r.payee_bank)} ${esc(maskAcct(r.payee_account))}</small>` : ''}
          ${r.pay_cond === '2' ? (r.status === '待付款' ? `<br><input class="pChk" data-id="${r.id}" value="${esc(r.check_no)}" placeholder="支票號碼" size="11">` : `<br><small>${esc(r.check_no)}</small>`) : ''}</td>
        <td class="n money">${num(r.amount)}</td>
        <td>${tag(r.status)}${r.void_reason ? `<br><small>${esc(r.void_reason)}</small>` : ''}</td>
        <td class="mono">${r.voucher_no ? `<a href="#" class="pV" data-no="${esc(r.voucher_no)}">${esc(r.voucher_no)}</a>` : (r.status === '已付款' ? '<small>待開立</small>' : '')}</td>
        <td>${r.status !== '已作廢' && !r.voucher_no ? `<button class="small danger pCancel" data-id="${r.id}" data-no="${esc(r.pay_no)}">取消</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div>`;
    $('pAll').onchange = (e) => document.querySelectorAll('.pSel').forEach((c) => { c.checked = e.target.checked; });
  }
  $('btnPayList').onclick = (e) => busy(e.target, loadPayments);
  $('btnPayCfm').onclick = (e) => busy(e.target, async () => {
    const ids = [...document.querySelectorAll('.pSel:checked')].map((c) => Number(c.value));
    if (!ids.length) return toast('請勾選要付款的付款單', true);
    const check_nos = {};
    document.querySelectorAll('.pChk').forEach((x) => { if (x.value.trim()) check_nos[x.dataset.id] = x.value.trim(); });
    if (!confirm(`確認付款 ${ids.length} 筆，付款日 ${$('pCfmDate').value}？\n會立銀行存款支出，之後到「傳票開立」開支出傳票。`)) return;
    const r = await post({ op: 'paycfm', ids, pay_date: $('pCfmDate').value, check_nos });
    toast(`已付款 ${r.paid.length} 筆${r.skipped.length ? `，略過 ${r.skipped.length} 筆（${r.skipped.map((s) => `${s.pay_no} ${s.reason}`).join('；')}）` : ''}`, r.skipped.length > 0);
    await Promise.all([loadPayments(), loadPayable()]);
  });
  $('payOut').addEventListener('click', (e) => {
    const t = e.target;
    if (t.classList.contains('pV')) { e.preventDefault(); return openVoucher(t.dataset.no); }
    if (!t.classList.contains('pCancel')) return;
    const reason = prompt(`取消付款單 ${t.dataset.no}\n已付款者會刪除銀行存款支出。請輸入取消原因：`);
    if (!reason || !reason.trim()) return;
    busy(t, async () => { await post({ op: 'paycancel', id: Number(t.dataset.id), reason }); toast(`${t.dataset.no} 已取消`); await Promise.all([loadPayments(), loadPayable()]); });
  });

  // ═════════ 月結 ═════════
  $('pMonth').value = rocP(today.slice(0, 7));
  async function loadPeriods() {
    try {
      const ps = await get('periods');
      $('pOut').innerHTML = `<div class="wrap"><table class="t"><thead><tr><th>月份</th><th>狀態</th><th class="n">待過帳</th><th class="n">已過帳</th><th class="n">作廢</th>
        <th class="n">本期借方</th><th class="n">本期貸方</th><th>結帳</th><th></th></tr></thead><tbody>
        ${ps.map((p) => `<tr><td>${rocP(p.period)}</td><td>${p.closed ? tag('已結帳') : '開放'}</td>
          <td class="n">${p.open_count ? `<span class="bad">${p.open_count}</span>` : 0}</td><td class="n">${p.posted_count}</td><td class="n">${p.void_count}</td>
          <td class="n money">${p.closed ? num(p.dr_total) : ''}</td><td class="n money">${p.closed ? num(p.cr_total) : ''}</td>
          <td><small>${p.closed ? `${esc(p.closed_by)} ${esc(String(p.closed_at).slice(0, 16).replace('T', ' '))}` : ''}</small></td>
          <td><button class="small pTrial" data-p="${esc(p.period)}">科目餘額表</button></td></tr>`).join('')}
        </tbody></table></div>`;
    } catch (e) { $('pOut').innerHTML = `<div class="msg err">${esc(e.message)}</div>`; }
  }
  $('pOut').addEventListener('click', (e) => {
    if (!e.target.classList.contains('pTrial')) return;
    $('tMonth').value = rocP(e.target.dataset.p);
    document.querySelector('.tabs button[data-tab="trial"]').click();
    $('btnTrial').click();
  });
  $('btnClose').onclick = (e) => busy(e.target, async () => {
    const p = $('pMonth').value.trim();
    if (!confirm(`確定將 ${p} 月結？結帳後不能再開立、過帳或作廢該月傳票，也不能解鎖。`)) return;
    const r = await post({ op: 'close', period: p });
    toast(`${p} 已結帳（借貸各 ${num(r.dr_total)}）`);
    await loadPeriods();
  });

  // ═════════ 科目餘額表 ═════════
  $('tMonth').value = rocP(today.slice(0, 7));
  let tData = null;
  const dc = (n) => [n > 0 ? n : 0, n < 0 ? -n : 0];
  $('btnTrial').onclick = (e) => busy(e.target, async () => {
    tData = await get('trial', { period: $('tMonth').value.trim(), unposted: $('tUnposted').checked ? '1' : '' });
    const d = tData;
    const t = d.totals;
    const head = `<div class="summary">
      <div class="card"><small>月份</small><b>${rocP(d.period)}</b><small>${d.closed ? '已結帳' : '開放中'}${d.includeUnposted ? '・含未過帳試算' : ''}</small></div>
      <div class="card"><small>本期借方／貸方</small><b>${num(t.dr)}／${num(t.cr)}</b></div>
      <div class="card"><small>檢核</small><b class="${t.balanced ? 'ok' : 'bad'}">${t.balanced ? '借貸平衡' : '不平衡'}</b></div>
      ${d.unposted ? `<div class="card"><small>本月未過帳傳票</small><b class="bad">${d.unposted} 張</b><small>${d.includeUnposted ? '已列入試算' : '未列入'}</small></div>` : ''}</div>`;
    if (!d.accounts.length) { $('tOut').innerHTML = head + empty('本月沒有已過帳的分錄'); return; }
    $('tOut').innerHTML = head + `<h3 style="margin:6px 0">藍天產險　科目餘額表　民國 ${rocP(d.period).slice(0, 3)} 年 ${rocP(d.period).slice(3)} 月</h3>
      <div class="wrap"><table class="t"><thead><tr><th>科目</th><th>名稱</th><th>類別</th><th class="n">期初借方</th><th class="n">期初貸方</th>
        <th class="n">本期借方</th><th class="n">本期貸方</th><th class="n">期末借方</th><th class="n">期末貸方</th></tr></thead><tbody>
      ${d.accounts.map((a) => { const [od, oc] = dc(a.opening); const [cd, cc] = dc(a.closing);
        return `<tr><td class="mono">${esc(a.code)}</td><td>${esc(a.name)}</td><td>${esc(a.category)}</td>
          <td class="n money">${nz(od)}</td><td class="n money">${nz(oc)}</td><td class="n money">${nz(a.dr)}</td><td class="n money">${nz(a.cr)}</td>
          <td class="n money">${nz(cd)}</td><td class="n money">${nz(cc)}</td></tr>`; }).join('')}
      </tbody><tfoot><tr><td colspan="3">合計</td><td class="n">${num(t.opening_dr)}</td><td class="n">${num(t.opening_cr)}</td>
        <td class="n">${num(t.dr)}</td><td class="n">${num(t.cr)}</td><td class="n">${num(t.closing_dr)}</td><td class="n">${num(t.closing_cr)}</td></tr></tfoot></table></div>`;
  });
  $('btnTrialCsv').onclick = () => {
    if (!tData) return toast('請先查詢', true);
    csv(`科目餘額表_${rocP(tData.period)}.csv`, [['科目', '名稱', '類別', '期初借方', '期初貸方', '本期借方', '本期貸方', '期末借方', '期末貸方'],
      ...tData.accounts.map((a) => [a.code, a.name, a.category, ...dc(a.opening), a.dr, a.cr, ...dc(a.closing)]),
      ['合計', '', '', tData.totals.opening_dr, tData.totals.opening_cr, tData.totals.dr, tData.totals.cr, tData.totals.closing_dr, tData.totals.closing_cr]]);
  };
  $('btnPrint').onclick = () => window.print();

  // ═════════ 子帳 ═════════
  $('sAsof').value = roc(today);
  let sData = null;
  $('btnSub').onclick = (e) => busy(e.target, async () => {
    sData = await get('sub', { kind: $('sKind').value, asof: $('sAsof').value });
    const d = sData;
    const ar = d.kind === 'AR';
    const order = ['0-30 天', '31-60 天', '61-90 天', '90 天以上'];
    const head = `<div class="summary">
      <div class="card"><small>${esc(d.account.code)} ${esc(d.account.name || '')}</small><b>${num(d.total)}</b><small>子帳合計（截至 ${rocShow(d.asof)}）</small></div>
      <div class="card"><small>總帳餘額</small><b>${num(d.gl_balance)}</b><small class="${d.reconciled ? 'ok' : 'bad'}">${d.reconciled ? '子帳＝總帳' : `差額 ${num(d.total - d.gl_balance)}`}</small></div>
      ${order.filter((k) => d.aging[k]).map((k) => `<div class="card"><small>${k}</small><b>${num(d.aging[k])}</b></div>`).join('')}</div>
      <p class="hint">只含已過帳傳票。帳齡以${ar ? '出單日' : '結案日'}起算。</p>`;
    if (!d.items.length) { $('sOut').innerHTML = head + empty('沒有未沖銷的餘額'); return; }
    $('sOut').innerHTML = head + `<div class="wrap"><table class="t"><thead><tr>
      ${ar ? '<th>保單號碼</th><th>被保險人</th><th class="c">險別</th><th>出單日</th><th class="n">保費</th><th>收費</th>'
        : '<th>賠款號碼</th><th>受理號碼</th><th>保單號碼</th><th>結案日</th>'}
      <th class="n">餘額</th><th class="n">天數</th><th>帳齡</th></tr></thead><tbody>
      ${d.items.map((r) => `<tr>${ar
        ? `<td class="mono">${esc(r.ref)}</td><td>${esc(r.nassured || '')}</td><td class="c">${esc(r.insure_type || '')}</td><td>${rocShow(r.base_date)}</td><td class="n">${num(r.mprem_nt)}</td><td>${r.frcvpay === 'P' ? '已收' : r.frcvpay === 'N' ? '未收' : ''}</td>`
        : `<td class="mono">${esc(r.ref)}</td><td class="mono">${esc(r.iclaim || '')}</td><td class="mono">${esc(r.ipolicy1 || '')}</td><td>${rocShow(r.base_date)}</td>`}
        <td class="n money">${num(r.balance)}</td><td class="n">${r.age_days ?? ''}</td><td>${esc(r.aging)}</td></tr>`).join('')}
      </tbody><tfoot><tr><td colspan="${ar ? 6 : 4}">合計 ${d.items.length} 筆</td><td class="n">${num(d.total)}</td><td colspan="2"></td></tr></tfoot></table></div>`;
  });
  $('btnSubCsv').onclick = () => {
    if (!sData) return toast('請先查詢', true);
    const ar = sData.kind === 'AR';
    csv(`子帳_${ar ? '應收保費' : '應付賠款'}_${roc(sData.asof)}.csv`, [
      ar ? ['保單號碼', '被保險人', '險別', '出單日', '保費', '餘額', '天數', '帳齡'] : ['賠款號碼', '受理號碼', '保單號碼', '結案日', '餘額', '天數', '帳齡'],
      ...sData.items.map((r) => (ar ? [r.ref, r.nassured, r.insure_type, roc(r.base_date), r.mprem_nt, r.balance, r.age_days, r.aging]
        : [r.ref, r.iclaim, r.ipolicy1, roc(r.base_date), r.balance, r.age_days, r.aging]))]);
  };

  // ═════════ 帳務查詢 ═════════
  $('qFrom').value = roc(monthStart); $('qTo').value = roc(today);
  $('qKind').onchange = () => {
    const led = $('qKind').value === 'ledger';
    document.querySelectorAll('.q-ledger').forEach((x) => x.classList.toggle('hidden', !led));
    document.querySelectorAll('.q-range').forEach((x) => x.classList.toggle('hidden', led));
    $('qOut').innerHTML = '';
  };
  $('btnQuery').onclick = (e) => busy(e.target, async () => {
    const k = $('qKind').value;
    const rg = { from: $('qFrom').value, to: $('qTo').value };
    if (k === 'ledger') {
      const rows = await get('ledger', { kw: $('qKw').value.trim(), frcvpay: $('qRcv').value });
      $('qOut').innerHTML = rows.length ? `<p class="hint">最多顯示 200 筆，點保單號碼看全部欄位。</p><div class="wrap"><table class="t"><thead><tr><th>保單號碼</th><th>出單日</th><th>被保險人</th><th class="c">險別</th>
        <th class="n">保費</th><th>收費</th><th>收費單號</th><th>付款</th><th>立帳傳票</th><th>收入傳票</th><th>業務員</th></tr></thead><tbody>
        ${rows.map((r) => `<tr><td class="mono"><a href="#" class="lOpen" data-id="${r.id}">${esc(r.ipolicy1)}</a></td><td>${rocShow(r.dplyend)}</td><td>${esc(r.nassured)}</td>
          <td class="c">${esc(r.insure_type)}</td><td class="n money">${num(r.mprem)}</td><td>${r.frcvpay === 'P' ? '已收' : '未收'}</td>
          <td class="mono">${esc(r.ipay)}</td><td>${esc(PAY[r.fpay_cond] || '')}</td><td class="mono">${esc(r.iacc)}</td><td class="mono">${esc(r.ircv_acc)}</td>
          <td>${esc(r.iofficer)}${r.ibroker ? `／${esc(r.ibroker)}` : ''}</td></tr>`).join('')}</tbody></table></div>` : empty('查無資料');
    } else if (k === 'suspense') {
      const rows = await get('suspense', rg);
      $('qOut').innerHTML = rows.length ? `<div class="wrap"><table class="t"><thead><tr><th>收費單號</th><th>入帳日</th><th>來源</th><th>來源單號</th><th>繳款人</th>
        <th class="n">金額</th><th>付款</th><th>狀態</th><th>收入傳票</th></tr></thead><tbody>
        ${rows.map((r) => `<tr><td class="mono">${esc(r.rcv_no)}</td><td>${rocShow(r.rcv_date)}</td><td>${esc(r.source)}</td><td class="mono">${esc(r.ref_no)}</td>
          <td>${esc(r.payer)}</td><td class="n money">${num(r.amount)}</td><td>${esc(PAY[r.pay_cond] || r.pay_cond)}</td><td>${esc(r.status)}</td><td class="mono">${esc(r.voucher_no || '')}</td></tr>`).join('')}
        </tbody></table></div>` : empty('查無暫收保費');
    } else if (k === 'bank') {
      const d = await get('bank', rg);
      $('qOut').innerHTML = `<div class="summary"><div class="card"><small>期初餘額</small><b>${num(d.opening)}</b></div><div class="card"><small>期末餘額</small><b>${num(d.closing)}</b></div></div>` +
        (d.rows.length ? `<div class="wrap"><table class="t"><thead><tr><th>日期</th><th>帳戶</th><th>摘要</th><th>單號</th><th>付款</th>
        <th class="n">存入</th><th class="n">支出</th><th class="n">餘額</th><th>傳票</th></tr></thead><tbody>
        ${d.rows.map((r) => `<tr><td>${rocShow(r.txn_date)}</td><td>${esc(r.bank_name)}</td><td>${esc(r.summary)}</td><td class="mono">${esc(r.ref_no)}</td>
          <td>${esc(PAY[r.pay_cond] || '')}</td><td class="n money">${r.dc === 'D' ? num(r.amount) : ''}</td><td class="n money">${r.dc === 'C' ? num(r.amount) : ''}</td>
          <td class="n">${num(r.balance)}</td><td class="mono">${esc(r.voucher_no || '')}</td></tr>`).join('')}</tbody></table></div>` : empty('區間內沒有銀行存款明細'));
    } else {
      const rows = await get('claims', rg);
      $('qOut').innerHTML = rows.length ? `<div class="wrap"><table class="t"><thead><tr><th>賠款號碼</th><th>結案日</th><th>受理號碼</th><th>保單號碼</th>
        <th class="n">決算金額</th><th>明細</th><th>傳票</th></tr></thead><tbody>
        ${rows.map((r) => `<tr><td class="mono">${esc(r.iclose)}</td><td>${rocShow(r.dclose)}</td><td class="mono">${esc(r.iclaim)}</td><td class="mono">${esc(r.ipolicy1)}</td>
          <td class="n money">${num(r.mstl_sum_nt)}</td><td>${r.details.map((x) => `${esc(x.insure_kind)} ${num(x.mstl_nt)}`).join('<br>')}</td><td class="mono">${esc(r.iacc)}</td></tr>`).join('')}
        </tbody></table></div>` : empty('查無理賠帳款');
    }
  });
  $('qOut').addEventListener('click', async (e) => {
    if (!e.target.classList.contains('lOpen')) return;
    e.preventDefault();
    try {
      const r = await get('ledger', { id: e.target.dataset.id });
      modal(`帳款 ${r.ipolicy1}`, `<div class="kv">${Object.entries(r).map(([k, v]) => `<div><span>${esc(k)}</span>${esc(v)}</div>`).join('')}</div>`);
    } catch (err) { toast(err.message, true); }
  });

  // ═════════ 登入（由產險系統選單帶 ?sso= 進入） ═════════
  async function boot() {
    const u = new URL(location.href);
    const sso = u.searchParams.get('sso');
    if (sso) {
      u.searchParams.delete('sso');
      history.replaceState(null, '', u.pathname + u.search);
      const r = await fetch('/api/auth', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'sso', token: sso }) });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        document.body.innerHTML = `<div class="msg err" style="max-width:520px;margin:60px auto">${esc(d.error || '登入失敗')}<br><br><a href="${esc(d.login || '/')}">回產險系統登入</a></div>`;
        return;
      }
    }
    const r = await fetch('/api/auth?me=1', { credentials: 'same-origin' });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { location.href = d.login || '/'; return; }
    me = d;
    $('who').textContent = `${d.code}${d.name ? ' ' + d.name : ''}`;
    $('btnMenu').onclick = () => { location.href = d.menu; };
    $('btnLogout').onclick = async () => {
      await fetch('/api/auth', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'logout' }) });
      location.href = d.menu;
    };
  }
  boot().catch((e) => toast(e.message, true));
})();
