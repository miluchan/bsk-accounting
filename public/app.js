/* 藍天產險 財會作業（前端） */
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (n) => (n === null || n === undefined || n === '' ? '' : Number(n).toLocaleString('zh-TW'));
  const nz = (n) => (Number(n) ? num(n) : '');
  const VTYPE = { ISSUE: '出單立帳', RECEIPT: '收費沖銷', CLAIM: '理賠結案', PAYMENT: '理賠付款', COMMIT: '佣金立帳', CPAY: '佣金付款', REFUND: '退保費', RESERVE: '準備金提存', VAT: '營業稅', VATPAY: '繳納營業稅', RI: '再保分出', RISET: '再保帳單結算', MANUAL: '人工傳票', OPEN: '開帳', SUSPIN: '立暫收', SMATCH: '暫收沖銷', SREFUND: '溢收退款', CSETTLE: '信用卡撥款', BANKADJ: '銀存異動', NRCLR: '應收票據兌現', NRBNC: '退票', NPCLR: '應付票據兌現', NPISSUE: '開票', FAACQ: '資產取得', FADEPR: '提列折舊', FADISP: '資產處分', APBILL: '應付立帳', APPAY: '廠商付款', REVERSAL: '沖正' };
  const PAY = { 1: '現金', 2: '支票', 3: '匯款', 4: '信用卡', 5: '電子支付' };
  /** 收費狀態：P 已收（負數為已退）、N 未收、F 待退費、X 沖銷（註銷且未收，不收不退） */
  const rcvLabel = (r) => ({ P: Number(r.mprem_nt ?? r.mprem) < 0 ? '已退' : '已收', N: '未收', F: '待退費', X: '沖銷' }[r.frcvpay] || r.frcvpay || '');

  // ── 日期：畫面一律民國年 ──
  const taipei = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const roc = (iso) => { if (!iso) return ''; const [y, m, d] = String(iso).slice(0, 10).split('-'); return `${String(Number(y) - 1911).padStart(3, '0')}${m}${d || ''}`; };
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
  function modal(title, html, wide) {
    $('mTitle').textContent = title; $('mBody').innerHTML = html;
    document.querySelector('#modal .box').classList.toggle('wide', Boolean(wide));
    $('modal').classList.remove('hidden');
  }
  $('mClose').onclick = () => $('modal').classList.add('hidden');
  $('modal').addEventListener('click', (e) => { if (e.target.id === 'modal') $('modal').classList.add('hidden'); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('modal').classList.add('hidden'); });

  // ── 分頁 ──
  document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('hidden', p.id !== `tab-${b.dataset.tab}`));
    if (b.dataset.tab === 'close') loadPeriods();
    if (b.dataset.tab === 'susp' && !b.dataset.loaded) { b.dataset.loaded = '1'; initSusp(); }
    if (b.dataset.tab === 'bank' && !b.dataset.loaded) { b.dataset.loaded = '1'; initBank(); }
    if (b.dataset.tab === 'notes' && !b.dataset.loaded) { b.dataset.loaded = '1'; initNotes(); }
    if (b.dataset.tab === 'fa' && !b.dataset.loaded) { b.dataset.loaded = '1'; initFa(); }
    if (b.dataset.tab === 'pu' && !b.dataset.loaded) { b.dataset.loaded = '1'; initPu(); }
    if (b.dataset.tab === 'ri' && !b.dataset.loaded) { b.dataset.loaded = '1'; loadRiMaster(); }
    if (b.dataset.tab === 'ristmt' && !b.dataset.loaded) { b.dataset.loaded = '1'; loadRiStmts(); }
    if (b.dataset.tab === 'manual' && !b.dataset.loaded) { b.dataset.loaded = '1'; initManual(); }
    if (b.dataset.tab === 'coa') loadCoa();
    if (b.dataset.tab === 'vat' && !b.dataset.loaded) { b.dataset.loaded = '1'; loadVatList(); }
    if (b.dataset.tab === 'refund' && !b.dataset.loaded) { b.dataset.loaded = '1'; loadRefundable().catch((e) => toast(e.message, true)); loadRefunds().catch((e) => toast(e.message, true)); }
    if (b.dataset.tab === 'broker') loadBrokers().catch((e) => toast(e.message, true));
    if (b.dataset.tab === 'stmt' && !b.dataset.loaded) { b.dataset.loaded = '1'; loadStmts().catch((e) => toast(e.message, true)); }
    if (b.dataset.tab === 'comm' && !b.dataset.loaded) { b.dataset.loaded = '1'; loadRates().catch((e) => toast(e.message, true)); }
    if (b.dataset.tab === 'pay' && !b.dataset.loaded) { b.dataset.loaded = '1'; loadPayable().catch((e) => toast(e.message, true)); loadPayments().catch((e) => toast(e.message, true)); }
  }));

  // ── 傳票明細表格 ──
  function linesTable(lines) {
    const dr = lines.reduce((t, l) => t + Number(l.dr), 0);
    const cr = lines.reduce((t, l) => t + Number(l.cr), 0);
    return `<div class="wrap"><table class="t"><thead><tr><th class="c">#</th><th>科目</th><th class="n">借方</th><th class="n">貸方</th><th>子帳號</th><th>摘要</th></tr></thead><tbody>
      ${lines.map((l) => `<tr><td class="c">${l.line_no}</td><td>${esc(l.account_code)} ${esc(l.account_name || '')}</td>
        <td class="n money">${nz(l.dr)}</td><td class="n money">${nz(l.cr)}</td><td class="mono">${esc(l.ipolicy1 || '')}${l.dept_code ? `<br><small>部門 ${esc(l.dept_code)}</small>` : ''}</td><td>${esc(l.memo)}</td></tr>`).join('')}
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

  // ═════════ 退保費 ═════════
  const RFTYPE = { E: '批減', 1: '退保', 5: '註銷' };
  const RFREASON = { REQUEST: '要保人申請', TRANSFER: '過戶', SCRAP: '報廢／繳銷牌照', INSURER: '公司終止', DUP: '重複投保', VOID: '自始無效' };
  const RFCOND = { 1: '現金', 2: '開票', 3: '匯款', 4: '刷退' };
  $('rlFrom').value = roc(monthStart); $('rlTo').value = roc(today);
  let rfRows = [];
  async function loadRefundable() {
    const d = await get('refundable', { kw: $('rfKw').value.trim() });
    rfRows = d.rows;
    const warn = d.no_voucher ? `<div class="msg err">另有 ${d.no_voucher} 筆待退費批單還沒開立批單立帳傳票，請先到「傳票開立」開立（出單立帳會一併開）。</div>` : '';
    $('rfOut').innerHTML = warn + (rfRows.length ? `<div class="wrap"><table class="t"><thead><tr><th>批單號碼</th><th>保單號碼</th><th>種類</th><th>被保險人</th><th>批改日</th><th class="n">退費金額</th><th>說明</th><th></th></tr></thead><tbody>
      ${rfRows.map((r, i) => `<tr><td class="mono">${esc(r.iendorse)}</td><td class="mono">${esc(r.ipolicy1)}</td><td>${RFTYPE[r.ftype] || r.ftype}${r.reason ? `<br><small>${esc(RFREASON[r.reason] || r.reason)}</small>` : ''}</td>
        <td>${esc(r.nassured)}</td><td>${rocShow(r.dplyend)}</td><td class="n money"><b>${num(r.amount)}</b></td><td><small>${esc(r.eprocess)}</small></td>
        <td><button class="small primary rfGo" data-i="${i}">退費</button></td></tr>`).join('')}</tbody></table></div>` : empty('沒有待退費的批單'));
  }
  $('btnRefundable').onclick = (e) => busy(e.target, loadRefundable);
  $('rfOut').addEventListener('click', (e) => {
    if (!e.target.classList.contains('rfGo')) return;
    const r = rfRows[Number(e.target.dataset.i)];
    modal(`退費　${r.iendorse}`, `<div class="kv"><div><span>保單號碼</span>${esc(r.ipolicy1)}</div><div><span>種類</span>${RFTYPE[r.ftype] || ''}</div><div><span>退費金額</span><b>${num(r.amount)}</b></div></div>
      <div class="form">
        <label class="r" for="rPayee">受款人</label><input id="rPayee" maxlength="60" value="${esc(r.nassured)}">
        <label class="r" for="rPid">身分證／統編</label><input id="rPid" maxlength="12" placeholder="選填">
        <label class="r">退費方式</label><div class="radios">
          <label><input type="radio" name="rCond" value="3" checked> 匯款</label><label><input type="radio" name="rCond" value="2"> 開票</label>
          <label><input type="radio" name="rCond" value="1"> 現金</label><label><input type="radio" name="rCond" value="4"> 刷退</label></div>
        <label class="r r3" for="rBank">受款銀行代碼</label><input class="r3" id="rBank" maxlength="7" inputmode="numeric">
        <label class="r r3" for="rAcct">受款帳號</label><input class="r3" id="rAcct" maxlength="20" inputmode="numeric">
        <label class="r r2 hidden" for="rCheck">支票號碼</label><input class="r2 hidden" id="rCheck" maxlength="20">
        <label class="r" for="rDate">退費日</label><input id="rDate" class="d7" maxlength="7" inputmode="numeric" value="${roc(today)}">
        <label class="r" for="rMemo">備註</label><input id="rMemo" maxlength="100">
      </div>
      <div class="form-actions"><button type="button" id="rCancel">取消</button><button type="button" id="rOk" class="primary">確認退費</button></div>`);
    const sync = () => { const c = document.querySelector('input[name=rCond]:checked').value;
      document.querySelectorAll('.r3').forEach((x) => x.classList.toggle('hidden', c !== '3')); document.querySelectorAll('.r2').forEach((x) => x.classList.toggle('hidden', c !== '2')); };
    document.querySelectorAll('input[name=rCond]').forEach((x) => x.addEventListener('change', sync));
    $('rCancel').onclick = () => $('modal').classList.add('hidden');
    $('rOk').onclick = (ev) => busy(ev.target, async () => {
      const d = await post({ op: 'refund', ledger_id: r.id, payee_name: $('rPayee').value, payee_id: $('rPid').value, pay_cond: document.querySelector('input[name=rCond]:checked').value,
        payee_bank: $('rBank').value, payee_account: $('rAcct').value, check_no: $('rCheck').value, pay_date: $('rDate').value, memo: $('rMemo').value });
      $('modal').classList.add('hidden');
      toast(`已退費，退費單號 ${d.refund_no}`);
      await Promise.all([loadRefundable(), loadRefunds()]);
    });
  });
  async function loadRefunds() {
    const rows = await get('refunds', { from: $('rlFrom').value, to: $('rlTo').value, status: $('rlStatus').value });
    $('rlOut').innerHTML = rows.length ? `<div class="wrap"><table class="t"><thead><tr><th>退費單號</th><th>退費日</th><th>保單／批單</th><th>受款人</th><th>方式</th><th class="n">金額</th><th>狀態</th><th>傳票</th><th></th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td class="mono">${esc(r.refund_no)}</td><td>${rocShow(r.pay_date)}</td><td class="mono">${esc(r.ipolicy1)}<br><small>${esc(r.iendorse)}</small></td>
        <td>${esc(r.payee_name)}</td><td>${RFCOND[r.pay_cond] || r.pay_cond}${r.pay_cond === '3' ? `<br><small>${esc(r.payee_bank)} ${esc(maskAcct(r.payee_account))}</small>` : r.check_no ? `<br><small>${esc(r.check_no)}</small>` : ''}</td>
        <td class="n money">${num(r.amount)}</td><td>${tag(r.status === '已退費' ? '已付款' : r.status)}${r.void_reason ? `<br><small>${esc(r.void_reason)}</small>` : ''}</td>
        <td class="mono">${r.voucher_no ? `<a href="#" class="rlV" data-no="${esc(r.voucher_no)}">${esc(r.voucher_no)}</a>` : r.status === '已退費' ? '<small>待開立</small>' : ''}</td>
        <td>${r.status === '已退費' && !r.voucher_no ? `<button class="small danger rlCancel" data-id="${r.id}" data-no="${esc(r.refund_no)}">取消</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div>` : empty('查無退費單');
  }
  $('btnRefunds').onclick = (e) => busy(e.target, loadRefunds);
  $('rlOut').addEventListener('click', (e) => {
    const t = e.target;
    if (t.classList.contains('rlV')) { e.preventDefault(); return openVoucher(t.dataset.no); }
    if (!t.classList.contains('rlCancel')) return;
    const reason = prompt(`取消退費 ${t.dataset.no}\n會刪除銀行存款支出，批單回到待退費。請輸入原因：`);
    if (!reason || !reason.trim()) return;
    busy(t, async () => { await post({ op: 'refundcancel', id: Number(t.dataset.id), reason }); toast(`${t.dataset.no} 已取消`); await Promise.all([loadRefundable(), loadRefunds()]); });
  });

  // ═════════ 佣金 ═════════
  const AGENT = { E: '公司業代', B: '保經' };
  const CSTAT = { N: '未收費', R: '已收費', S: '已彙計', P: '已支付' };
  let rateData = null;
  const pctText = (r) => (r.calc === 'F' ? `定額 ${num(r.fixed_amt)}` : `${+(r.rate * 100).toFixed(2)}%`);
  async function loadRates() {
    rateData = await get('rates');
    const d = rateData;
    $('rateCur').textContent = d.current ? `今天適用：${d.current}` : '目前沒有適用的版本';
    $('rateOut').innerHTML = `<div class="wrap"><table class="t"><thead><tr><th>版本</th><th>生效日</th><th>狀態</th><th>內容摘要</th><th>說明</th><th>建立／生效</th><th></th></tr></thead><tbody>
      ${d.versions.map((v) => {
        const gen = (a) => v.rates.filter((r) => r.agent_type === a && !r.ibroker).map((r) => `${esc(r.prefix)} ${pctText(r)}`).join('、');
        const special = v.rates.filter((r) => r.ibroker).length;
        return `<tr><td class="mono"><b>${esc(v.ver_no)}</b>${v.ver_no === d.current ? ' <span class="tag current">適用中</span>' : ''}</td>
          <td>${rocShow(v.eff_date)}</td><td>${tag(v.status)}</td>
          <td><small>公司業代：${gen('E') || '－'}<br>保經：${gen('B') || '－'}${special ? `<br>個別保經 ${special} 筆` : ''}</small></td>
          <td><small>${esc(v.note)}</small></td>
          <td><small>${esc(v.created_by)}${v.activated_by ? ` ／ ${esc(v.activated_by)}` : ''}</small></td>
          <td style="white-space:nowrap">
            <button class="small rOpen" data-id="${v.ver_id}">${v.status === '草稿' ? '編輯' : '檢視'}</button>
            <button class="small rCopy" data-id="${v.ver_id}">複製為新版本</button>
            ${v.status === '草稿' ? `<button class="small primary rOn" data-id="${v.ver_id}">生效</button> <button class="small danger rDel" data-id="${v.ver_id}">刪除</button>` : ''}
            ${v.status === '生效' && v.eff_date > d.today ? `<button class="small danger rOff" data-id="${v.ver_id}">停用</button>` : ''}
          </td></tr>`;
      }).join('')}</tbody></table></div>`;
  }
  $('btnRates').onclick = (e) => busy(e.target, loadRates);
  async function newVersion(copyFrom) {
    const eff = prompt(`${copyFrom ? '複製為新版本' : '新增空白版本'}\n請輸入生效日（民國 7 碼，不可早於今天）：`, roc(today));
    if (!eff) return;
    const note = prompt('版本說明（例：保經 BK0001 任意險調為 30%）：', '') || '';
    const v = await post({ op: 'ratenew', copy_from: copyFrom || null, eff_date: eff.trim(), note });
    toast(`已建立 ${v.ver_no}（草稿），請編輯後按「生效」`);
    await loadRates();
    openRateEditor(v.ver_id);
  }
  $('btnRateNew').onclick = (e) => busy(e.target, () => newVersion(null));

  function rateRowHtml(r, edit, d) {
    const pfOpts = d.prefixes.map((p) => `<option value="${esc(p.prefix)}"${p.prefix === r.prefix ? ' selected' : ''}>${esc(p.prefix)} ${esc(p.label)}</option>`).join('');
    if (!edit) {
      const pf = d.prefixes.find((p) => p.prefix === r.prefix);
      return `<tr><td>${AGENT[r.agent_type]}</td><td class="mono">${r.agent_type === 'B' ? esc(r.ibroker || '（全部）') : ''}</td>
        <td>${esc(r.prefix)} ${esc(pf ? pf.label : '')}</td><td>${r.calc === 'F' ? '定額' : '比率'}</td><td class="n">${r.calc === 'R' ? `${+(r.rate * 100).toFixed(2)}%` : ''}</td><td class="n">${r.calc === 'F' ? num(r.fixed_amt) : ''}</td></tr>`;
    }
    return `<tr class="rr"><td><select class="rA"><option value="E"${r.agent_type === 'E' ? ' selected' : ''}>公司業代</option><option value="B"${r.agent_type === 'B' ? ' selected' : ''}>保經</option></select></td>
      <td><input class="rB bk mono" list="bkList" value="${esc(r.ibroker || '')}" placeholder="（全部）" maxlength="10"${r.agent_type === 'E' ? ' disabled' : ''}></td>
      <td><select class="rP">${pfOpts}</select></td>
      <td><select class="rC"><option value="R"${r.calc === 'R' ? ' selected' : ''}>比率</option><option value="F"${r.calc === 'F' ? ' selected' : ''}>定額</option></select></td>
      <td class="n"><input class="rR pct" inputmode="decimal" value="${r.calc === 'R' ? +(Number(r.rate || 0) * 100).toFixed(2) : ''}"${r.calc === 'F' ? ' disabled' : ''}> %</td>
      <td class="n"><input class="rF amt" inputmode="numeric" value="${r.calc === 'F' ? Number(r.fixed_amt || 0) : ''}"${r.calc === 'R' ? ' disabled' : ''}></td>
      <td><button type="button" class="small danger rRm" aria-label="刪除這一列">✕</button></td></tr>`;
  }
  function openRateEditor(verId) {
    const d = rateData;
    const v = d.versions.find((x) => x.ver_id === verId);
    if (!v) return;
    const edit = v.status === '草稿';
    const rows = [...v.rates].sort((a, b) => (a.agent_type === b.agent_type ? (a.ibroker || '').localeCompare(b.ibroker || '') || a.prefix.localeCompare(b.prefix) : a.agent_type === 'E' ? -1 : 1));
    modal(`佣金率 ${v.ver_no}（${v.status}）`, `
      <div class="bar">${edit
        ? `<label>生效日 <input id="reEff" class="d7" maxlength="7" inputmode="numeric" value="${roc(v.eff_date)}"></label><label>說明 <input id="reNote" maxlength="100" size="40" value="${esc(v.note)}"></label>`
        : `<span>生效日 <b>${rocShow(v.eff_date)}</b></span><span>${esc(v.note)}</span>`}</div>
      <datalist id="bkList">${d.brokers.map((b) => `<option value="${esc(b.code)}">${esc(b.name)}</option>`).join('')}</datalist>
      <div class="wrap"><table class="t grid"><thead><tr><th>身分別</th><th>保經代號</th><th>險種</th><th>計算方式</th><th class="n">佣金率</th><th class="n">定額（每張）</th>${edit ? '<th></th>' : ''}</tr></thead>
        <tbody id="reBody">${rows.map((r) => rateRowHtml(r, edit, d)).join('')}</tbody></table></div>
      ${edit ? `<div class="form-actions" style="justify-content:space-between">
        <span><button type="button" id="reAdd">＋ 新增一列</button> <button type="button" id="reAddAll">補齊預設列</button></span>
        <span><button type="button" id="reSave">儲存草稿</button> <button type="button" id="reOn" class="primary">儲存並生效</button></span></div>
        <p class="hint">公司業代、保經（全部）兩種身分 × 每個險種都要有一列才能生效；個別保經代號的設定優先於「全部」。</p>` : ''}`, true);
    if (!edit) return;
    const body = $('reBody');
    body.addEventListener('change', (e) => {
      const tr = e.target.closest('tr');
      if (e.target.classList.contains('rA')) { const b = tr.querySelector('.rB'); b.disabled = e.target.value === 'E'; if (b.disabled) b.value = ''; }
      if (e.target.classList.contains('rC')) { tr.querySelector('.rR').disabled = e.target.value === 'F'; tr.querySelector('.rF').disabled = e.target.value === 'R'; }
    });
    body.addEventListener('click', (e) => { if (e.target.classList.contains('rRm')) e.target.closest('tr').remove(); });
    $('reAdd').onclick = () => body.insertAdjacentHTML('beforeend', rateRowHtml({ agent_type: 'B', ibroker: '', prefix: d.prefixes[0].prefix, calc: 'R', rate: 0 }, true, d));
    $('reAddAll').onclick = () => {
      const have = new Set([...body.querySelectorAll('tr.rr')].map((tr) => `${tr.querySelector('.rA').value}|${tr.querySelector('.rB').value.trim()}|${tr.querySelector('.rP').value}`));
      let n = 0;
      for (const a of ['E', 'B']) for (const p of d.prefixes) {
        if (have.has(`${a}||${p.prefix}`)) continue;
        body.insertAdjacentHTML('beforeend', rateRowHtml({ agent_type: a, ibroker: '', prefix: p.prefix, calc: p.prefix === 'CC' ? 'F' : 'R', rate: 0, fixed_amt: 0 }, true, d));
        n += 1;
      }
      toast(n ? `已補 ${n} 列，請填佣金率` : '預設列都已齊全');
    };
    const collect = () => [...body.querySelectorAll('tr.rr')].map((tr) => ({
      agent_type: tr.querySelector('.rA').value, ibroker: tr.querySelector('.rB').value.trim(), prefix: tr.querySelector('.rP').value,
      calc: tr.querySelector('.rC').value, rate_pct: Number(tr.querySelector('.rR').value || 0), fixed_amt: Number(tr.querySelector('.rF').value || 0) }));
    const save = () => post({ op: 'ratesave', ver_id: verId, eff_date: $('reEff').value.trim(), note: $('reNote').value, rows: collect() });
    $('reSave').onclick = (e) => busy(e.target, async () => { await save(); toast(`${v.ver_no} 已儲存`); await loadRates(); });
    $('reOn').onclick = (e) => busy(e.target, async () => {
      if (!confirm(`儲存並讓 ${v.ver_no} 自 ${$('reEff').value} 起生效？生效後不能修改。`)) return;
      await save();
      await post({ op: 'rateon', ver_id: verId });
      $('modal').classList.add('hidden');
      toast(`${v.ver_no} 已生效`);
      await loadRates();
    });
  }
  $('rateOut').addEventListener('click', (e) => {
    const t = e.target;
    const id = Number(t.dataset.id);
    if (t.classList.contains('rOpen')) return openRateEditor(id);
    if (t.classList.contains('rCopy')) return busy(t, () => newVersion(id));
    if (t.classList.contains('rOn')) {
      const v = rateData.versions.find((x) => x.ver_id === id);
      if (!confirm(`讓 ${v.ver_no} 自 ${rocShow(v.eff_date)} 起生效？生效後不能修改。`)) return;
      return busy(t, async () => { await post({ op: 'rateon', ver_id: id }); toast(`${v.ver_no} 已生效`); await loadRates(); });
    }
    if (t.classList.contains('rOff')) {
      if (!confirm('停用這個尚未開始適用的版本？')) return;
      return busy(t, async () => { await post({ op: 'rateoff', ver_id: id }); toast('已停用'); await loadRates(); });
    }
    if (t.classList.contains('rDel')) {
      if (!confirm('刪除這個草稿版本？')) return;
      return busy(t, async () => { await post({ op: 'ratedel', ver_id: id }); toast('已刪除'); await loadRates(); });
    }
  });

  $('cmFrom').value = roc(monthStart); $('cmTo').value = roc(today);
  let cmData = null;
  $('btnCommits').onclick = (e) => busy(e.target, async () => {
    cmData = await get('commits', { from: $('cmFrom').value, to: $('cmTo').value, agent: $('cmAgent').value, fstatus: $('cmStatus').value, kw: $('cmKw').value.trim() });
    const d = cmData;
    const head = `<div class="summary">
      <div class="card"><small>佣金合計（${d.totals.count} 筆）</small><b>${num(d.totals.commit)}</b></div>
      <div class="card"><small>公司業代／保經</small><b>${num(d.totals.E)}／${num(d.totals.B)}</b></div>
      <div class="card"><small>未收費（不可付）</small><b>${num(d.totals.N)}</b></div>
      <div class="card"><small>已收費（可付）</small><b>${num(d.totals.R)}</b></div></div>`;
    if (!d.rows.length) { $('cmOut').innerHTML = head + empty('查無佣金帳款'); return; }
    $('cmOut').innerHTML = head + `<p class="hint">最多顯示 500 筆。計佣保費＝未稅保費。</p><div class="wrap"><table class="t"><thead><tr><th>保單號碼</th><th>出單日</th><th>被保險人</th><th>身分別</th><th>業代</th><th>保經</th>
      <th class="n">保費</th><th class="n">計佣保費</th><th>險類（佣金科目）</th><th class="n">佣金率</th><th class="n">佣金</th><th>收支</th><th>收費日</th><th>版本</th></tr></thead><tbody>
      ${d.rows.map((r) => `<tr><td class="mono"><a href="#" class="cmOpen" data-id="${r.id}">${esc(r.ipolicy1)}</a></td><td>${rocShow(r.dplyend)}</td><td>${esc(r.nassured || '')}</td><td>${AGENT[r.agent_type] || ''}</td>
        <td class="mono">${esc(r.iofficer)}</td><td class="mono">${esc(r.ibroker)}</td><td class="n">${num(r.mprem_nt)}</td><td class="n">${num(Math.round(r.mpremium))}</td>
        <td>${r.details.map((x) => `${esc(x.insure_kind)} ${esc(x.name || '')}`).join('<br>')}</td>
        <td class="n">${r.details.map((x) => (x.calc === 'F' ? '定額' : `${+(Number(x.pcommit) * 100).toFixed(2)}%`)).join('<br>')}</td>
        <td class="n money"><b>${num(r.mcommit_nt)}</b></td><td>${tag(CSTAT[r.fstatus] || r.fstatus)}</td><td>${rocShow(r.drcv)}</td><td class="mono">${esc(r.ver_no)}</td></tr>`).join('')}
      </tbody></table></div>`;
  });
  // 佣金帳款明細（比照帳款檔：全部欄位）
  const COMMIT_LABEL = {
    ipolicy1: '1 保單號碼 1', ipolicy2: '2 保單號碼 2', iendorse: '3 批單號碼', iofficer: '4 經辦人', ibroker: '5 經紀人', icard: '6 保卡號碼',
    insure_type: '7 險別', ircv: '8 收費單號', drcv: '9 收費日', icur: '10 幣別', mcover: '11 保額', mpremium: '12 保費（計佣）', mcommit: '13 佣金',
    magent: '14 代理費', mdeal: '15 手續費', ptax: '16 代扣稅款', fbig_rcv: '17 大宗件否', igroup: '18 彙計單號', dgroup: '19 彙計日', ipay: '20 支付單號',
    dpay: '21 支付日', dplyend: '22 出單日', ftype: '23 保單型態', iacc: '24 立帳傳票', dacc: '25 立帳日期', mcommit_nt: '26 台幣佣金',
    magent_nt: '27 台幣代理費', mdeal_nt: '28 台幣手續費', fstatus: '29 收支註記', voucher: '30 彙計製票號碼', sys_source: '31 系統來源別',
    ibig_sales: '32 車商營業員代號', irelative: '33 車險關連保單號', id: '序號', ledger_id: '帳款 id', agent_type: '身分別', ver_no: '佣金率版本', created_at: '建立時間',
  };
  $('cmOut').addEventListener('click', async (e) => {
    if (!e.target.classList.contains('cmOpen')) return;
    e.preventDefault();
    try {
      const r = await get('commit', { id: e.target.dataset.id });
      const show = (k, v) => (k === 'fstatus' ? `${v} ${CSTAT[v] || ''}` : k === 'agent_type' ? `${v} ${AGENT[v] || ''}`
        : ['drcv', 'dgroup', 'dpay', 'dplyend', 'dacc'].includes(k) ? rocShow(v) : k === 'created_at' ? String(v || '').slice(0, 16).replace('T', ' ') : v);
      modal(`佣金帳款 ${r.ipolicy1}`, `<div class="kv">${Object.entries(COMMIT_LABEL).map(([k, l]) => `<div><span>${esc(l)}</span>${esc(show(k, r[k]) ?? '')}</div>`).join('')}</div>
        <h4 style="margin:8px 0">佣金明細檔（依險類）</h4>
        <div class="wrap"><table class="t"><thead><tr><th>險類（佣金科目）</th><th>計算</th><th class="n">佣金率</th><th class="n">計佣保費</th><th class="n">佣金</th><th class="n">台幣佣金</th><th>經辦人</th><th>經紀人</th></tr></thead><tbody>
        ${r.details.map((x) => `<tr><td>${esc(x.insure_kind)} ${esc(x.account_name || '')}</td><td>${x.calc === 'F' ? '定額' : '比率'}</td>
          <td class="n">${x.calc === 'F' ? '' : `${+(Number(x.pcommit) * 100).toFixed(2)}%`}</td><td class="n">${num(Math.round(x.mpremium))}</td>
          <td class="n">${esc(x.mcommit)}</td><td class="n money">${num(x.mcommit_nt)}</td><td class="mono">${esc(x.iofficer)}</td><td class="mono">${esc(x.ibroker)}</td></tr>`).join('')}
        </tbody></table></div>`, true);
    } catch (err) { toast(err.message, true); }
  });

  $('btnCommitsCsv').onclick = () => {
    if (!cmData) return toast('請先查詢', true);
    csv(`佣金帳款_${$('cmFrom').value}_${$('cmTo').value}.csv`, [['保單號碼', '出單日', '被保險人', '身分別', '業代', '保經', '保費', '計佣保費', '險類', '計算方式', '佣金率', '佣金', '收支', '收費單號', '收費日', '版本'],
      ...cmData.rows.map((r) => { const x = r.details[0] || {};
        return [r.ipolicy1, roc(r.dplyend), r.nassured, AGENT[r.agent_type], r.iofficer, r.ibroker, r.mprem_nt, r.mpremium, x.insure_kind, x.calc === 'F' ? '定額' : '比率',
          x.calc === 'F' ? '' : `${+(Number(x.pcommit) * 100).toFixed(2)}%`, r.mcommit_nt, CSTAT[r.fstatus], r.ircv, roc(r.drcv || ''), r.ver_no]; })]);
  };

  // ═════════ 佣金對帳單 ═════════
  $('stFrom').value = roc(monthStart); $('stTo').value = roc(today);
  $('slFrom').value = roc(monthStart); $('slTo').value = roc(today); $('slPayDate').value = roc(today);
  let stPrev = null;
  $('btnStPreview').onclick = (e) => busy(e.target, async () => {
    stPrev = await get('stmtpreview', { agent: $('stAgent').value, from: $('stFrom').value, to: $('stTo').value });
    const d = stPrev;
    const warn = d.no_voucher ? `<div class="msg err">期間內另有 ${d.no_voucher} 筆已收費佣金（${num(d.no_voucher_amt)}）還沒開佣金立帳傳票，不會列入；請先到「傳票開立」開立。</div>` : '';
    if (!d.list.length) { $('stPrevOut').innerHTML = warn + empty('沒有可彙計的佣金'); return; }
    const b = d.agent_type === 'B';
    $('stPrevOut').innerHTML = warn + `<div class="wrap"><table class="t"><thead><tr><th class="c"><input type="checkbox" id="stAll" checked aria-label="全選"></th>
      <th>受款人代號</th><th>名稱</th><th class="n">筆數</th><th>收費日</th><th class="n">佣金</th>${b ? '<th>匯款帳戶</th>' : ''}<th>說明</th></tr></thead><tbody>
      ${d.list.map((x) => `<tr><td class="c">${x.ok ? `<input type="checkbox" class="stSel" value="${esc(x.payee_code)}" checked>` : ''}</td>
        <td class="mono">${esc(x.payee_code)}</td><td>${esc(x.payee_name)}</td><td class="n">${x.cnt}</td><td>${rocShow(x.dmin)}～${rocShow(x.dmax)}</td>
        <td class="n money"><b>${num(x.amount)}</b></td>${b ? `<td class="mono">${esc(x.bank) || '<span class="bad">未設定</span>'}</td>` : ''}<td>${x.note ? `<span class="bad">${esc(x.note)}</span>` : ''}</td></tr>`).join('')}
      </tbody><tfoot><tr><td></td><td colspan="2">合計</td><td class="n">${d.list.reduce((t, x) => t + x.cnt, 0)}</td><td></td><td class="n">${num(d.list.reduce((t, x) => t + x.amount, 0))}</td><td colspan="${b ? 2 : 1}"></td></tr></tfoot></table></div>`;
    $('stAll').onchange = (ev) => document.querySelectorAll('.stSel').forEach((c) => { c.checked = ev.target.checked; });
  });
  $('btnStCreate').onclick = (e) => busy(e.target, async () => {
    if (!stPrev) return toast('請先預覽', true);
    const payees = [...document.querySelectorAll('.stSel:checked')].map((c) => c.value);
    if (!payees.length) return toast('請勾選受款人', true);
    if (!confirm(`產製 ${payees.length} 張${stPrev.agent_type === 'B' ? '保經' : '公司業代'}對帳單（收費日 ${$('stFrom').value}～${$('stTo').value}）？`)) return;
    const r = await post({ op: 'stmtcreate', agent: stPrev.agent_type, from: $('stFrom').value, to: $('stTo').value, payees });
    toast(`已產製 ${r.created.length} 張對帳單${r.skipped.length ? `，略過 ${r.skipped.length}` : ''}`, r.skipped.length > 0);
    stPrev = null; $('stPrevOut').innerHTML = '';
    $('slStatus').value = '已彙計';
    await loadStmts();
  });

  let stRows = [];
  async function loadStmts() {
    stRows = await get('stmts', { from: $('slFrom').value, to: $('slTo').value, agent: $('slAgent').value, status: $('slStatus').value });
    if (!stRows.length) { $('stListOut').innerHTML = empty('查無對帳單'); return; }
    $('stListOut').innerHTML = `<div class="wrap"><table class="t"><thead><tr><th class="c"><input type="checkbox" id="slAll" aria-label="全選已確認"></th><th>對帳單號</th><th>身分別</th><th>受款人</th>
      <th>收費日期間</th><th class="n">筆數</th><th class="n">佣金</th><th class="n">代扣</th><th class="n">實付</th><th>發票</th><th>狀態</th><th>付款日／傳票</th><th></th></tr></thead><tbody>
      ${stRows.map((r) => `<tr><td class="c">${r.status === '已確認' ? `<input type="checkbox" class="slSel" value="${r.id}">` : ''}</td>
        <td class="mono"><a href="#" class="slOpen" data-id="${r.id}">${esc(r.stmt_no)}</a></td><td>${AGENT[r.agent_type]}</td>
        <td><span class="mono">${esc(r.payee_code)}</span> ${esc(r.payee_name)}</td><td>${rocShow(r.period_from)}～${rocShow(r.period_to)}</td>
        <td class="n">${r.cnt}</td><td class="n money">${num(r.commit_amt)}</td><td class="n">${nz(r.withhold_amt)}</td><td class="n money"><b>${num(r.net_amt)}</b></td>
        <td class="mono">${esc(r.invoice_no)}${r.invoice_date ? `<br><small>${rocShow(r.invoice_date)}</small>` : ''}</td>
        <td>${tag(r.status)}${r.void_reason ? `<br><small>${esc(r.void_reason)}</small>` : ''}</td>
        <td>${rocShow(r.pay_date)}${r.voucher_no ? `<br><a href="#" class="slV mono" data-no="${esc(r.voucher_no)}">${esc(r.voucher_no)}</a>` : r.status === '已付款' ? '<br><small>待開傳票</small>' : ''}</td>
        <td style="white-space:nowrap">
          ${['已彙計', '已確認'].includes(r.status) ? `<button class="small primary slCfm" data-id="${r.id}">確認</button> <button class="small danger slVoid" data-id="${r.id}" data-no="${esc(r.stmt_no)}">作廢</button>` : ''}
          ${r.status === '已付款' && !r.voucher_no ? `<button class="small danger slUnpay" data-id="${r.id}" data-no="${esc(r.stmt_no)}">取消付款</button>` : ''}
        </td></tr>`).join('')}</tbody></table></div>`;
    $('slAll').onchange = (ev) => document.querySelectorAll('.slSel').forEach((c) => { c.checked = ev.target.checked; });
  }
  $('btnStList').onclick = (e) => busy(e.target, loadStmts);
  $('btnStPay').onclick = (e) => busy(e.target, async () => {
    const ids = [...document.querySelectorAll('.slSel:checked')].map((c) => Number(c.value));
    if (!ids.length) return toast('請勾選「已確認」的對帳單', true);
    if (!confirm(`付款 ${ids.length} 張對帳單，付款日 ${$('slPayDate').value}？會立銀行存款支出。`)) return;
    const r = await post({ op: 'stmtpay', ids, pay_date: $('slPayDate').value });
    toast(`已付款 ${r.paid.length} 張${r.skipped.length ? `，略過 ${r.skipped.length} 張（${r.skipped.map((x) => `${x.stmt_no} ${x.reason}`).join('；')}）` : ''}`, r.skipped.length > 0);
    await loadStmts();
  });
  function stmtHtml(d) {
    const p = d.payee || {};
    return `<div class="stmt-print">
      <h2 style="text-align:center;margin:0 0 4px">藍天產物保險股份有限公司</h2>
      <h3 style="text-align:center;margin:0 0 12px">${d.agent_type === 'B' ? '保經佣金對帳單' : '業務員佣金明細表'}</h3>
      <div class="kv">
        <div><span>對帳單號</span><b>${esc(d.stmt_no)}</b></div><div><span>收費日期間</span>${rocShow(d.period_from)}～${rocShow(d.period_to)}</div>
        <div><span>受款人</span>${esc(d.payee_code)} ${esc(d.payee_name)}</div>
        ${d.agent_type === 'B' ? `<div><span>統一編號</span>${esc(p.tax_id || '')}</div><div><span>負責人</span>${esc(p.owner || '')}</div><div><span>電話</span>${esc(p.phone || '')}</div>` : ''}
        <div><span>產製日</span>${rocShow(String(d.created_at).slice(0, 10))}</div><div><span>狀態</span>${esc(d.status)}</div>
      </div>
      <table class="t"><thead><tr><th>#</th><th>保單號碼</th><th>被保險人</th><th>出單日</th><th>收費日</th>${d.agent_type === 'B' ? '<th>業代</th>' : ''}<th>險類／佣金率</th><th class="n">保費</th><th class="n">佣金</th></tr></thead><tbody>
        ${d.items.map((x, i) => `<tr><td>${i + 1}</td><td class="mono">${esc(x.ipolicy1)}</td><td>${esc(x.nassured || '')}</td><td>${rocShow(x.dplyend)}</td><td>${rocShow(x.drcv)}</td>
          ${d.agent_type === 'B' ? `<td class="mono">${esc(x.iofficer)}</td>` : ''}<td><small>${esc(x.kinds || '')}</small></td><td class="n">${num(Math.round(x.mpremium))}</td><td class="n">${num(x.mcommit_nt)}</td></tr>`).join('')}
      </tbody><tfoot>
        <tr><td colspan="${d.agent_type === 'B' ? 8 : 7}">佣金合計（${d.cnt} 筆）</td><td class="n">${num(d.commit_amt)}</td></tr>
        ${Number(d.withhold_amt) ? `<tr><td colspan="${d.agent_type === 'B' ? 8 : 7}">代扣稅款</td><td class="n">-${num(d.withhold_amt)}</td></tr>` : ''}
        <tr><td colspan="${d.agent_type === 'B' ? 8 : 7}">實付金額</td><td class="n">${num(d.net_amt)}</td></tr></tfoot></table>
      ${d.agent_type === 'B' ? `<p style="margin-top:10px">請依佣金合計開立統一發票（抬頭：藍天產物保險股份有限公司）。${d.invoice_no ? `已收發票：${esc(d.invoice_no)}（${rocShow(d.invoice_date)}）` : ''}</p>` : ''}
      <p>匯款帳戶：${esc(d.payee_bank || '')} ${esc(d.payee_account || '')}</p></div>`;
  }
  function printHtml(title, inner) {
    const w = window.open('', '_blank');
    if (!w) return toast('瀏覽器擋住彈出視窗，請允許後再試', true);
    w.document.write(`<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>${esc(title)}</title><link rel="stylesheet" href="/style.css">
      <style>body{background:#fff;padding:20px}.t th{position:static}</style></head><body>${inner}<script>setTimeout(()=>print(),300)<\/script></body></html>`);
    w.document.close();
  }
  $('stListOut').addEventListener('click', async (e) => {
    const t = e.target;
    const id = Number(t.dataset.id);
    if (t.classList.contains('slV')) { e.preventDefault(); return openVoucher(t.dataset.no); }
    if (t.classList.contains('slOpen')) {
      e.preventDefault();
      try {
        const d = await get('stmt', { id });
        modal(`對帳單 ${d.stmt_no}`, stmtHtml(d) + `<div class="form-actions"><button type="button" id="slPrint" class="primary">列印</button><button type="button" id="slCsv">匯出 CSV</button></div>`, true);
        $('slPrint').onclick = () => printHtml(`對帳單 ${d.stmt_no}`, stmtHtml(d));
        $('slCsv').onclick = () => csv(`對帳單_${d.stmt_no}.csv`, [['保單號碼', '被保險人', '出單日', '收費日', '業代', '險類／佣金率', '保費', '佣金'],
          ...d.items.map((x) => [x.ipolicy1, x.nassured, roc(x.dplyend), roc(x.drcv || ''), x.iofficer, x.kinds, Math.round(x.mpremium), x.mcommit_nt]),
          ['佣金合計', '', '', '', '', '', '', d.commit_amt], ['代扣稅款', '', '', '', '', '', '', d.withhold_amt], ['實付', '', '', '', '', '', '', d.net_amt]]);
      } catch (err) { toast(err.message, true); }
      return;
    }
    if (t.classList.contains('slCfm')) {
      const r = stRows.find((x) => Number(x.id) === id);
      let bank = { bank: r.payee_bank, acct: r.payee_account };
      modal(`確認對帳單 ${r.stmt_no}`, `<div class="kv"><div><span>受款人</span>${esc(r.payee_code)} ${esc(r.payee_name)}</div><div><span>佣金合計</span><b>${num(r.commit_amt)}</b></div></div>
        <div class="form">
          ${r.agent_type === 'B' ? `<label class="r" for="cfInv">發票號碼</label><input id="cfInv" maxlength="10" value="${esc(r.invoice_no)}" placeholder="AB12345678">
          <label class="r" for="cfInvD">發票日期</label><input id="cfInvD" class="d7" maxlength="7" inputmode="numeric" value="${r.invoice_date ? roc(r.invoice_date) : ''}">`
          : `<label class="r" for="cfWht">代扣稅款</label><input id="cfWht" inputmode="numeric" value="${Number(r.withhold_amt) || 0}">`}
          <label class="r">付款方式</label><div class="radios">
            <label><input type="radio" name="cfCond" value="3"${r.pay_cond === '3' ? ' checked' : ''}> 匯款</label><label><input type="radio" name="cfCond" value="2"${r.pay_cond === '2' ? ' checked' : ''}> 開票</label><label><input type="radio" name="cfCond" value="1"${r.pay_cond === '1' ? ' checked' : ''}> 現金</label></div>
          <label class="r cf3" for="cfBank">受款銀行代碼</label><input class="cf3" id="cfBank" maxlength="7" inputmode="numeric" value="${esc(bank.bank)}">
          <label class="r cf3" for="cfAcct">受款帳號</label><input class="cf3" id="cfAcct" maxlength="20" inputmode="numeric" value="${esc(bank.acct)}">
          <label class="r" for="cfMemo">備註</label><input id="cfMemo" maxlength="100" value="${esc(r.memo)}">
        </div>
        <p class="hint">${r.agent_type === 'B' ? '保經需收到發票才能確認付款。' : '公司業代為員工，扣繳依薪資扣繳規定填寫（貸 代扣稅款）。'}</p>
        <div class="form-actions"><button type="button" id="cfCancel">取消</button><button type="button" id="cfOk" class="primary">確認</button></div>`);
      const sync = () => { const c = document.querySelector('input[name=cfCond]:checked').value; document.querySelectorAll('.cf3').forEach((x) => x.classList.toggle('hidden', c !== '3')); };
      document.querySelectorAll('input[name=cfCond]').forEach((x) => x.addEventListener('change', sync)); sync();
      $('cfCancel').onclick = () => $('modal').classList.add('hidden');
      $('cfOk').onclick = (ev) => busy(ev.target, async () => {
        const res = await post({ op: 'stmtconfirm', id, invoice_no: $('cfInv') ? $('cfInv').value : '', invoice_date: $('cfInvD') ? $('cfInvD').value : '',
          withhold_amt: $('cfWht') ? Number(String($('cfWht').value).replace(/,/g, '')) : 0, pay_cond: document.querySelector('input[name=cfCond]:checked').value,
          payee_bank: $('cfBank').value, payee_account: $('cfAcct').value, memo: $('cfMemo').value });
        $('modal').classList.add('hidden');
        toast(`${res.stmt_no} 已確認，實付 ${num(res.net_amt)}`);
        await loadStmts();
      });
      return;
    }
    if (t.classList.contains('slVoid')) {
      const reason = prompt(`作廢對帳單 ${t.dataset.no}\n佣金會放回「已收費（可付）」。請輸入作廢原因：`);
      if (!reason || !reason.trim()) return;
      return busy(t, async () => { await post({ op: 'stmtvoid', id, reason }); toast(`${t.dataset.no} 已作廢`); await loadStmts(); });
    }
    if (t.classList.contains('slUnpay')) {
      if (!confirm(`取消 ${t.dataset.no} 的付款？會刪除銀行存款支出，對帳單回到「已確認」。`)) return;
      return busy(t, async () => { await post({ op: 'stmtunpay', id }); toast(`${t.dataset.no} 已取消付款`); await loadStmts(); });
    }
  });

  // ═════════ 保經資料 ═════════
  let bkData = null;
  async function loadBrokers() {
    bkData = await get('brokers');
    const d = bkData;
    $('bkOut').innerHTML = d.brokers.length ? `<div class="wrap"><table class="t"><thead><tr><th>保經代號</th><th>類別</th><th>公司名稱</th><th>統編</th><th>負責人</th><th>電話</th><th>匯款帳戶</th><th class="n">業代</th><th>狀態</th><th></th></tr></thead><tbody>
      ${d.brokers.map((b) => `<tr><td class="mono"><b>${esc(b.ibroker)}</b></td><td>${b.ibroker[0] === 'B' ? '保險經紀人' : '保險代理人'}</td><td>${esc(b.name)}</td><td class="mono">${esc(b.tax_id)}</td>
        <td>${esc(b.owner)}</td><td>${esc(b.phone)}</td><td class="mono">${esc(b.bank_code)} ${esc(b.account_no)}${b.account_name ? `<br><small>${esc(b.account_name)}</small>` : ''}</td>
        <td class="n">${b.agent_count}</td><td>${b.active ? '使用中' : '<span class="bad">停用</span>'}</td><td><button class="small bkEdit" data-code="${esc(b.ibroker)}">修改</button></td></tr>`).join('')}
      </tbody></table></div>` : empty('尚未建立保經代號');
    const name = Object.fromEntries(d.brokers.map((b) => [b.ibroker, b.name]));
    $('agOut').innerHTML = (d.unmapped.length ? `<div class="msg err">下列保經業代登入代號還沒建保經業代檔（出單佣金會記在業代代號下）：${d.unmapped.map((u) => `<a href="#" class="agQuick mono" data-code="${esc(u.code)}" data-name="${esc(u.name)}">${esc(u.code)} ${esc(u.name)}</a>`).join('、')}</div>` : '')
      + (d.agents.length ? `<div class="wrap"><table class="t"><thead><tr><th>業代代號</th><th>姓名</th><th>保經代號</th><th>保經公司</th><th>手機</th><th>email</th><th>狀態</th><th></th></tr></thead><tbody>
      ${d.agents.map((a) => `<tr><td class="mono"><b>${esc(a.agent_code)}</b></td><td>${esc(a.name)}</td><td class="mono">${esc(a.ibroker)}</td><td>${esc(name[a.ibroker] || '')}</td>
        <td class="mono">${esc(a.mobile)}</td><td>${esc(a.email)}</td><td>${a.active ? '使用中' : '<span class="bad">停用</span>'}</td><td><button class="small agEdit" data-code="${esc(a.agent_code)}">修改</button></td></tr>`).join('')}
      </tbody></table></div>` : empty('尚未建立保經業代'));
  }
  $('btnBkReload').onclick = (e) => busy(e.target, loadBrokers);
  function brokerForm(b) {
    const isNew = !b;
    b = b || { ibroker: '', name: '', tax_id: '', owner: '', phone: '', bank_code: '', account_no: '', account_name: '', active: true };
    modal(isNew ? '新增保經公司' : `修改保經公司 ${b.ibroker}`, `<div class="form">
      <label class="r" for="bfCode">保經代號</label><input id="bfCode" maxlength="4" value="${esc(b.ibroker)}" placeholder="B001／A001"${isNew ? '' : ' disabled'}>
      <label class="r" for="bfName">公司名稱</label><input id="bfName" maxlength="60" value="${esc(b.name)}">
      <label class="r" for="bfTax">統一編號</label><input id="bfTax" maxlength="8" inputmode="numeric" value="${esc(b.tax_id)}">
      <label class="r" for="bfOwner">負責人</label><input id="bfOwner" maxlength="30" value="${esc(b.owner)}">
      <label class="r" for="bfPhone">公司電話</label><input id="bfPhone" maxlength="20" value="${esc(b.phone)}">
      <label class="r" for="bfBank">匯款銀行代碼</label><input id="bfBank" maxlength="7" inputmode="numeric" value="${esc(b.bank_code)}" placeholder="例 8120012（銀行＋分行）">
      <label class="r" for="bfAcct">匯款帳號</label><input id="bfAcct" maxlength="20" inputmode="numeric" value="${esc(b.account_no)}">
      <label class="r" for="bfAcctName">戶名</label><input id="bfAcctName" maxlength="60" value="${esc(b.account_name)}">
      <label class="r">狀態</label><label><input type="checkbox" id="bfActive"${b.active ? ' checked' : ''}> 使用中</label>
    </div><div class="form-actions"><button type="button" id="bfCancel">取消</button><button type="button" id="bfSave" class="primary">儲存</button></div>`);
    $('bfCancel').onclick = () => $('modal').classList.add('hidden');
    $('bfSave').onclick = (e) => busy(e.target, async () => {
      await post({ op: 'brokersave', ibroker: $('bfCode').value, name: $('bfName').value, tax_id: $('bfTax').value, owner: $('bfOwner').value, phone: $('bfPhone').value,
        bank_code: $('bfBank').value, account_no: $('bfAcct').value, account_name: $('bfAcctName').value, active: $('bfActive').checked });
      $('modal').classList.add('hidden'); toast('保經公司已儲存'); await loadBrokers();
    });
  }
  function agentForm(a, isNew) {
    a = a || { agent_code: '', ibroker: '', name: '', mobile: '', email: '', active: true };
    const opts = bkData.brokers.map((b) => `<option value="${esc(b.ibroker)}"${b.ibroker === a.ibroker ? ' selected' : ''}>${esc(b.ibroker)} ${esc(b.name)}</option>`).join('');
    if (!opts) return toast('請先建立保經代號檔', true);
    modal(isNew ? '新增保經業代' : `修改保經業代 ${a.agent_code}`, `<div class="form">
      <label class="r" for="afCode">業代代號</label><input id="afCode" maxlength="10" value="${esc(a.agent_code)}" placeholder="保經業代登入代號"${isNew ? '' : ' disabled'}>
      <label class="r" for="afBroker">保經代號</label><select id="afBroker">${opts}</select>
      <label class="r" for="afName">姓名</label><input id="afName" maxlength="30" value="${esc(a.name)}">
      <label class="r" for="afMobile">手機號碼</label><input id="afMobile" maxlength="10" inputmode="numeric" value="${esc(a.mobile)}" placeholder="09xxxxxxxx">
      <label class="r" for="afEmail">email</label><input id="afEmail" maxlength="80" type="email" value="${esc(a.email)}">
      <label class="r">狀態</label><label><input type="checkbox" id="afActive"${a.active ? ' checked' : ''}> 使用中</label>
    </div><p class="hint">儲存後，這位業代尚未立帳、未彙計的佣金帳款會改記到所選保經代號。</p>
    <div class="form-actions"><button type="button" id="afCancel">取消</button><button type="button" id="afSave" class="primary">儲存</button></div>`);
    $('afCancel').onclick = () => $('modal').classList.add('hidden');
    $('afSave').onclick = (e) => busy(e.target, async () => {
      const r = await post({ op: 'agentsave', agent_code: $('afCode').value, ibroker: $('afBroker').value, name: $('afName').value,
        mobile: $('afMobile').value, email: $('afEmail').value, active: $('afActive').checked });
      $('modal').classList.add('hidden'); toast(`保經業代已儲存${r.synced ? `，${r.synced} 筆佣金改記到 ${$('afBroker').value}` : ''}`); await loadBrokers();
    });
  }
  $('btnBkNew').onclick = () => brokerForm(null);
  $('btnAgNew').onclick = () => (bkData ? agentForm(null, true) : toast('資料載入中', true));
  $('bkOut').addEventListener('click', (e) => { if (e.target.classList.contains('bkEdit')) brokerForm(bkData.brokers.find((b) => b.ibroker === e.target.dataset.code)); });
  $('agOut').addEventListener('click', (e) => {
    if (e.target.classList.contains('agEdit')) return agentForm(bkData.agents.find((a) => a.agent_code === e.target.dataset.code), false);
    if (e.target.classList.contains('agQuick')) { e.preventDefault(); agentForm({ agent_code: e.target.dataset.code, ibroker: '', name: e.target.dataset.name, mobile: '', email: '', active: true }, true); }
  });

  // ═════════ 準備金 ═════════
  $('rsMonth').value = rocP(today.slice(0, 7));
  let rsData = null;
  async function calcReserve() {
    rsData = await get('reserve', { period: $('rsMonth').value.trim() });
    const d = rsData;
    const s = d.spr;
    const run = d.run;
    const head = `<div class="summary">
      <div class="card"><small>月底</small><b>${rocShow(d.asof)}</b><small>${d.closed ? '已結帳' : '開放中'}</small></div>
      <div class="card"><small>未滿期保費準備（本月底）</small><b>${num(d.upr_total)}</b><small>${d.policies.length} 張保單</small></div>
      <div class="card"><small>收回${d.prev_period ? `（${rocP(d.prev_period)}）` : ''}</small><b>${num(d.prev_total)}</b><small>${d.prev_period ? '上次提存' : '第一次提存，無可收回'}</small></div>
      <div class="card"><small>賠款準備（已報＋未報）</small><b>${num(d.os_total)}</b><small>收回 ${num(d.prev_os_total)}</small></div>
      <div class="card"><small>強制險特別準備淨變動</small><b>${num(s.change)}</b><small>餘額 ${num(s.balance)}</small></div>
      <div class="card"><small>準備金傳票</small><b class="mono" style="font-size:14px">${run ? `<a href="#" class="rsV" data-no="${esc(run.voucher_no)}">${esc(run.voucher_no)}</a>` : '尚未開立'}</b>
        <small class="${d.changed ? 'bad' : ''}">${run ? (d.changed ? '帳款已異動，請作廢或沖正後重開' : '與重算一致') : ''}</small></div></div>`;
    $('rsOut').innerHTML = head + `<div class="wrap"><table class="t"><thead><tr><th>險種</th><th class="n">保單數</th><th class="n">淨簽單保費</th><th class="n">收回（上次提存）</th><th class="n">本月底未滿期保費</th><th class="n">本月淨提存</th><th>科目（準備／提存／收回）</th></tr></thead><tbody>
      ${d.lines.map((l) => `<tr><td>${esc(l.prefix)} ${esc(l.label)}</td><td class="n">${l.policies}</td><td class="n">${num(l.premium)}</td><td class="n money">${nz(l.prev_upr)}</td>
        <td class="n money"><b>${num(l.upr)}</b></td><td class="n">${num(l.upr - l.prev_upr)}</td><td class="mono"><small>${esc(l.upr_code || '')}／${esc(l.upr_exp_code || '')}／${esc(l.upr_rev_code || '')}</small></td></tr>`).join('')}
      </tbody><tfoot><tr><td>合計</td><td class="n">${d.lines.reduce((t, l) => t + l.policies, 0)}</td><td class="n">${num(d.lines.reduce((t, l) => t + l.premium, 0))}</td>
        <td class="n">${num(d.prev_total)}</td><td class="n">${num(d.upr_total)}</td><td class="n">${num(d.upr_total - d.prev_total)}</td><td></td></tr></tfoot></table></div>
      <h3 class="sec">賠款準備（未決賠款準備）</h3>
      <div class="wrap"><table class="t"><thead><tr><th>險種</th><th class="n">當月滿期保費</th><th class="n">IBNR 比率</th><th class="n">收回（已報／未報）</th><th class="n">已報未付</th><th class="n">未報 IBNR</th><th class="n">本月底賠款準備</th><th>科目（準備／提存／收回）</th></tr></thead><tbody>
      ${d.lines.map((l) => `<tr><td>${esc(l.prefix)} ${esc(l.label)}</td><td class="n">${num(l.earned)}</td><td class="n">${+(l.ibnr_rate * 100).toFixed(2)}%</td>
        <td class="n">${l.prev_os || l.prev_ibnr ? `${num(l.prev_os)}／${num(l.prev_ibnr)}` : ''}</td><td class="n money">${nz(l.os)}</td><td class="n money">${nz(l.ibnr)}</td>
        <td class="n"><b>${num(l.os + l.ibnr)}</b></td><td class="mono"><small>${esc(l.os_code || '')}／${esc(l.os_exp_code || '')}／${esc(l.os_rev_code || '')}</small></td></tr>`).join('')}
      </tbody><tfoot><tr><td>合計</td><td class="n">${num(d.lines.reduce((t, l) => t + l.earned, 0))}</td><td></td><td class="n">${num(d.prev_os_total)}</td>
        <td class="n">${num(d.lines.reduce((t, l) => t + l.os, 0))}</td><td class="n">${num(d.lines.reduce((t, l) => t + l.ibnr, 0))}</td><td class="n">${num(d.os_total)}</td><td></td></tr></tfoot></table></div>
      ${d.claims_os.length ? `<details style="margin-top:8px"><summary>已報未付明細（${d.claims_os.length} 筆，月底當時的預估）</summary>
        <div class="wrap"><table class="t"><thead><tr><th>受理號碼</th><th>險類</th><th>保單／報價</th><th>說明</th><th>立案日</th><th>最後預估日</th><th class="n">預估金額</th></tr></thead><tbody>
        ${d.claims_os.map((x) => `<tr><td class="mono">${esc(x.iclaim)}</td><td>${x.kind === 'CC' ? '強制險' : '任意險'}</td><td class="mono">${esc(x.ipolicy1)}</td><td>${esc(x.description)}</td>
          <td>${rocShow(x.dreport)}</td><td>${rocShow(x.dchange)}</td><td class="n money">${num(x.amount)}</td></tr>`).join('')}</tbody></table></div></details>` : ''}
      <p class="hint">已報未付＝理賠系統「預估確立」寫入的未決賠款檔（依月底當時的預估重建）；IBNR＝當月滿期保費 × 比率（gl_premium_map.ibnr_rate，暫定強制／任意 5%、其他 2%，請精算訂定）。</p>
      <h3 class="sec">強制險特別準備（簡化算法）</h3>
      <div class="wrap"><table class="t"><tbody>
        <tr><td>本月簽單純保費（保費 − 每張扣除 ${num(s.deduct)}）</td><td class="n">${num(s.written)}</td></tr>
        <tr><td>＋ 上月底未滿期純保費</td><td class="n">${num(s.prev_upr_pure)}</td></tr>
        <tr><td>− 本月底未滿期純保費</td><td class="n">${num(s.upr_pure)}</td></tr>
        <tr><td><b>＝ 本月滿期純保費</b></td><td class="n"><b>${num(s.earned)}</b></td></tr>
        <tr><td>− 本月強制險已發生賠款（已決 ${num(s.paid_claims)}＋已報未付增減 ${num(s.os_change)}＋IBNR 增減 ${num(s.ibnr_change)}）</td><td class="n">${num(s.claims)}</td></tr>
        <tr><td><b>＝ 特別準備淨變動（正數提存／負數收回）</b></td><td class="n money"><b>${num(s.change)}</b></td></tr>
        <tr><td>特別準備金餘額（上次 ${num(s.prev_balance)}）</td><td class="n">${num(s.balance)}</td></tr>
      </tbody></table></div>
      <p class="hint">保單、已報未付明細請按「匯出明細」。</p>`;
  }
  $('btnRsCalc').onclick = (e) => busy(e.target, calcReserve);
  $('btnRsCreate').onclick = (e) => busy(e.target, async () => {
    if (!rsData || rsData.period !== (/^\d{5}$/.test($('rsMonth').value.trim()) ? `${Number($('rsMonth').value.slice(0, 3)) + 1911}-${$('rsMonth').value.slice(3)}` : '')) await calcReserve();
    if (!confirm(`開立 ${$('rsMonth').value} 準備金傳票（日期 ${rocShow(rsData.asof)}）？\n未滿期保費準備：收回 ${num(rsData.prev_total)}、提存 ${num(rsData.upr_total)}\n賠款準備：收回 ${num(rsData.prev_os_total)}、提存 ${num(rsData.os_total)}\n強制險特別準備 ${num(rsData.spr.change)}`)) return;
    const r = await post({ op: 'reservecreate', period: $('rsMonth').value.trim() });
    toast(r.voucher_no ? `已開立準備金傳票 ${r.voucher_no}，請到「傳票管理」過帳` : '本月沒有需要提存或收回的準備金，已記錄（月結可通過）');
    await calcReserve();
  });
  $('btnRsCsv').onclick = () => {
    if (!rsData) return toast('請先計算', true);
    if (rsData.claims_os.length) csv(`已報未付明細_${rocP(rsData.period)}.csv`, [['受理號碼', '險類', '保單／報價', '說明', '立案日', '最後預估日', '預估金額'],
      ...rsData.claims_os.map((x) => [x.iclaim, x.kind === 'CC' ? '強制險' : '任意險', x.ipolicy1, x.description, roc(x.dreport || ''), roc(x.dchange || ''), x.amount])]);
    csv(`未滿期保費明細_${rocP(rsData.period)}.csv`, [['保單號碼', '險種', '始期', '終期', '淨簽單保費', '未滿期保費', '強制險未滿期純保費', '已退保／註銷'],
      ...rsData.policies.map((p) => [p.ipolicy1, p.prefix, roc(p.dbegin || ''), roc(p.dend || ''), p.premium, p.upr, p.prefix === 'CC' ? p.upr_pure : '', p.terminated ? 'Y' : ''])]);
  };
  $('rsOut').addEventListener('click', (e) => { if (e.target.classList.contains('rsV')) { e.preventDefault(); openVoucher(e.target.dataset.no); } });

  // ═════════ 再保 ═════════
  $('riMonth').value = rocP(today.slice(0, 7));
  let riRef = { reinsurers: [], treaties: [] };
  const pct = (x) => `${Math.round(Number(x) * 10000) / 100}%`;
  async function calcRi() {
    const d = await get('ri', { period: $('riMonth').value.trim() });
    if (!d.treaties) { $('riOut').innerHTML = empty('尚未設定再保合約'); return; }
    $('riOut').innerHTML = `<div class="summary">
      <div class="card"><small>傳票日期</small><b>${rocShow(d.vdate)}</b><small>${d.closed ? '<span class="bad">該月已結帳</span>' : d.months.length > 1 ? `含 ${d.months.slice(0, -1).map(rocP).join('、')} 補提` : ''}</small></div>
      <div class="card"><small>待分保</small><b>${num(d.count)}</b><small>筆保費／賠款</small></div>
      <div class="card"><small>分出保費</small><b>${num(d.totals.premium)}</b></div>
      <div class="card"><small>再保佣金</small><b>${num(d.totals.commission)}</b></div>
      <div class="card"><small>攤回賠款</small><b>${num(d.totals.recovery)}</b></div></div>
      ${d.groups.length ? `<div class="wrap"><table class="t"><thead><tr><th>險種</th><th>再保人</th><th class="n">保單／批單</th><th class="n">賠案</th><th class="n">分出保費</th><th class="n">再保佣金</th><th class="n">攤回賠款</th><th class="n">淨額（應付）</th></tr></thead><tbody>
        ${d.groups.map((g) => `<tr><td>${esc(g.prefix)}</td><td>${esc(g.reinsurer)} ${esc(g.name)}</td><td class="n">${g.policies}</td><td class="n">${g.claims}</td><td class="n money">${num(g.premium)}</td>
          <td class="n">${num(g.commission)}</td><td class="n">${num(g.recovery)}</td><td class="n"><b>${num(g.premium - g.commission - g.recovery)}</b></td></tr>`).join('')}
      </tbody></table></div>` : empty('沒有待分保的保費或賠款')}`;
  }
  async function loadRiMaster() {
    try {
      const [re, tr] = await Promise.all([get('reinsurers'), get('treaties')]);
      riRef = { reinsurers: re, treaties: tr };
      $('reList').innerHTML = re.length ? `<div class="wrap"><table class="t"><thead><tr><th>代號</th><th>名稱</th><th>統一編號</th><th>聯絡人</th><th>電話</th><th>匯款帳戶</th><th>狀態</th><th></th></tr></thead><tbody>
        ${re.map((r) => `<tr><td class="mono">${esc(r.code)}</td><td>${esc(r.name)}</td><td class="mono">${esc(r.tax_id)}</td><td>${esc(r.contact)}</td><td>${esc(r.phone)}</td>
          <td class="mono">${r.bank_account ? `****${esc(r.bank_account.slice(-4))}` : ''}</td><td>${r.active ? '使用中' : '停用'}</td><td><button type="button" class="small reEdit" data-c="${esc(r.code)}">修改</button></td></tr>`).join('')}
        </tbody></table></div>` : empty('尚無再保人');
      $('trList').innerHTML = tr.length ? `<div class="wrap"><table class="t"><thead><tr><th>險種</th><th>生效日</th><th>分出合計</th><th>再保人成分</th><th>再保佣金率</th><th>說明</th><th class="n">已分保筆數</th><th></th></tr></thead><tbody>
        ${tr.map((t) => `<tr><td>${esc(t.prefix)}</td><td>${rocShow(t.eff_from)}</td><td><b>${pct(t.ceded)}</b></td><td>${t.shares.map((x) => `${esc(x.reinsurer)} ${esc(x.name)} ${pct(x.share)}`).join('<br>')}</td>
          <td>${pct(t.comm_rate)}</td><td>${esc(t.note)}</td><td class="n">${num(t.used)}</td>
          <td>${t.used ? '' : `<button type="button" class="small trEdit" data-id="${t.id}">修改</button> <button type="button" class="small trDel" data-id="${t.id}">刪除</button>`}</td></tr>`).join('')}
        </tbody></table></div><p class="hint">已分保的合約不能修改；條件改變時請「新增合約版本」並設定新的生效日，生效日之後出單的保單套新版。</p>` : empty('尚無合約');
    } catch (e) { $('trList').innerHTML = `<div class="msg err">${esc(e.message)}</div>`; }
  }
  function reinsurerForm(r) {
    const isNew = !r;
    r = r || { code: '', name: '', tax_id: '', contact: '', phone: '', bank_account: '', active: true };
    modal(isNew ? '新增再保人' : `修改再保人 ${r.code}`, `<div class="form">
      <label class="r">代號</label><span class="mono">${isNew ? '（自動編號 R###）' : esc(r.code)}</span>
      <label class="r" for="reName">名稱</label><input id="reName" maxlength="60" value="${esc(r.name)}">
      <label class="r" for="reTax">統一編號</label><input id="reTax" maxlength="8" inputmode="numeric" value="${esc(r.tax_id)}" placeholder="國外再保人可空白">
      <label class="r" for="reContact">聯絡人</label><input id="reContact" maxlength="30" value="${esc(r.contact)}">
      <label class="r" for="rePhone">電話</label><input id="rePhone" maxlength="20" value="${esc(r.phone)}">
      <label class="r" for="reBank">匯款帳戶</label><input id="reBank" maxlength="40" value="" placeholder="${r.bank_account ? `目前 ****${esc(r.bank_account.slice(-4))}，空白不變` : '銀行代號－帳號'}">
      <label class="r">狀態</label><label><input type="checkbox" id="reActive"${r.active ? ' checked' : ''}> 使用中</label>
    </div><div class="form-actions"><button type="button" id="reCancel">取消</button><button type="button" id="reSave" class="primary">儲存</button></div>`);
    $('reCancel').onclick = () => $('modal').classList.add('hidden');
    $('reSave').onclick = (e) => busy(e.target, async () => {
      await post({ op: 'risave', code: r.code, name: $('reName').value, tax_id: $('reTax').value, contact: $('reContact').value, phone: $('rePhone').value,
        bank_account: $('reBank').value.trim() || r.bank_account, active: $('reActive').checked });
      $('modal').classList.add('hidden'); toast('再保人已儲存'); await loadRiMaster();
    });
  }
  function treatyForm(t) {
    const isNew = !t;
    t = t || { prefix: 'PF', eff_from: today, comm_rate: 0.15, note: '', shares: [] };
    const reOpts = (sel) => `<option value="">（不選）</option>${riRef.reinsurers.filter((r) => r.active || r.code === sel).map((r) => `<option value="${esc(r.code)}"${r.code === sel ? ' selected' : ''}>${esc(r.code)} ${esc(r.name)}</option>`).join('')}`;
    const shares = [...t.shares, {}, {}, {}].slice(0, Math.max(3, t.shares.length));
    modal(isNew ? '新增再保合約版本' : `修改再保合約 ${t.prefix} ${rocShow(t.eff_from)}`, `<div class="form">
      <label class="r" for="trPrefix">險種</label><select id="trPrefix">${['PF', 'AC', 'TA'].map((p) => `<option${p === t.prefix ? ' selected' : ''}>${p}</option>`).join('')}</select>
      <label class="r" for="trEff">生效日</label><input id="trEff" class="d7" maxlength="7" inputmode="numeric" value="${roc(t.eff_from)}">
      <label class="r" for="trComm">再保佣金率 %</label><input id="trComm" type="number" step="0.01" min="0" max="99" value="${Math.round(t.comm_rate * 10000) / 100}">
      ${shares.map((x, i) => `<label class="r">再保人 ${i + 1}</label><span><select class="trRe">${reOpts(x.reinsurer)}</select> 成分 <input class="trSh" type="number" step="0.01" min="0" max="100" style="width:80px" value="${x.share ? Math.round(x.share * 10000) / 100 : ''}"> %</span>`).join('')}
      <label class="r" for="trNote">說明</label><input id="trNote" maxlength="100" value="${esc(t.note)}">
    </div><p class="hint">成分為占 100% 保費的比例，例如住火分出 20%＝甲 10%＋乙 10%。</p>
    <div class="form-actions"><button type="button" id="trCancel">取消</button><button type="button" id="trSave" class="primary">儲存</button></div>`);
    $('trCancel').onclick = () => $('modal').classList.add('hidden');
    $('trSave').onclick = (e) => busy(e.target, async () => {
      const re = [...document.querySelectorAll('.trRe')].map((x) => x.value);
      const sh = [...document.querySelectorAll('.trSh')].map((x) => Number(x.value) / 100);
      await post({ op: 'treatysave', id: t.id, prefix: $('trPrefix').value, eff_from: $('trEff').value.trim(), comm_rate: Number($('trComm').value) / 100, note: $('trNote').value,
        shares: re.map((r, i) => ({ reinsurer: r, share: sh[i] })).filter((x) => x.reinsurer && x.share) });
      $('modal').classList.add('hidden'); toast('再保合約已儲存'); await loadRiMaster();
    });
  }
  $('btnRiCalc').onclick = (e) => busy(e.target, calcRi);
  $('btnRiCreate').onclick = (e) => busy(e.target, async () => {
    if (!confirm(`開立 ${$('riMonth').value} 再保傳票（日期為月底，含之前未分保的補提）？`)) return;
    const r = await post({ op: 'ricreate', period: $('riMonth').value.trim() });
    toast(`已開立再保傳票 ${r.voucher_no}（${r.sources} 筆，分出保費 ${num(r.premium)}），請到「傳票管理」過帳`);
    await calcRi(); await loadRiMaster();
  });
  $('btnTrNew').onclick = () => treatyForm(null);
  $('btnReNew').onclick = () => reinsurerForm(null);
  $('tab-ri').addEventListener('click', (e) => {
    const b = e.target;
    if (b.classList.contains('reEdit')) reinsurerForm(riRef.reinsurers.find((r) => r.code === b.dataset.c));
    if (b.classList.contains('trEdit')) treatyForm(riRef.treaties.find((t) => t.id === Number(b.dataset.id)));
    if (b.classList.contains('trDel')) busy(b, async () => {
      if (!confirm('刪除這一版合約？')) return;
      await post({ op: 'treatydel', id: Number(b.dataset.id) }); toast('已刪除'); await loadRiMaster();
    });
  });

  // ── 再保帳單 ──
  {
    const y = Number(today.slice(0, 4));
    $('rqYear').innerHTML = [y, y - 1, y - 2].map((v) => `<option value="${v}">${v - 1911} 年</option>`).join('');
    const q = Math.ceil(Number(today.slice(5, 7)) / 3) - 1;   // 預設上一季
    if (q === 0) { $('rqYear').value = String(y - 1); $('rqQ').value = '4'; } else $('rqQ').value = String(q);
    $('rqDate').value = roc(today);
  }
  const rqQuarter = () => `${$('rqYear').value}Q${$('rqQ').value}`;
  const qLabel = (q) => `${Number(q.slice(0, 4)) - 1911} 年第 ${q[5]} 季`;
  async function previewRq() {
    const d = await get('ristmtpreview', { quarter: rqQuarter() });
    $('rqOut').innerHTML = `<p>${qLabel(d.quarter)}（${rocShow(d.from)}～${rocShow(d.to)}）${d.ended ? '' : '　<span class="bad">本季尚未結束</span>'}${d.pending ? `　<span class="bad">還有 ${d.pending} 筆待分保，請先開立再保傳票</span>` : ''}</p>
      ${d.rows.length ? `<div class="wrap"><table class="t"><thead><tr><th>再保人</th><th class="n">明細</th><th class="n">分出保費</th><th class="n">再保佣金</th><th class="n">攤回賠款</th><th class="n">淨額</th></tr></thead><tbody>
        ${d.rows.map((r) => `<tr><td>${esc(r.reinsurer)} ${esc(r.name)}</td><td class="n">${r.n}</td><td class="n">${num(r.premium)}</td><td class="n">${num(r.commission)}</td><td class="n">${num(r.recovery)}</td>
          <td class="n money"><b>${num(Math.abs(r.balance))}</b> ${r.balance > 0 ? '應付' : r.balance < 0 ? '應收' : ''}</td></tr>`).join('')}</tbody></table></div>` : empty('本季沒有未出帳單的分保明細')}`;
  }
  async function loadRiStmts() {
    try {
      const rs = await get('ristmts');
      $('rqList').innerHTML = rs.length ? `<div class="wrap"><table class="t"><thead><tr><th>帳單號碼</th><th>季別</th><th>再保人</th><th class="n">分出保費</th><th class="n">再保佣金</th><th class="n">攤回賠款</th><th class="n">淨額</th><th>狀態</th><th>結算</th><th></th></tr></thead><tbody>
        ${rs.map((r) => `<tr><td class="mono"><a href="#" class="rqView" data-id="${r.id}">${esc(r.stmt_no)}</a></td><td>${qLabel(r.quarter)}</td><td>${esc(r.reinsurer)} ${esc(r.name)}</td>
          <td class="n">${num(r.premium)}</td><td class="n">${num(r.commission)}</td><td class="n">${num(r.recovery)}</td>
          <td class="n money"><b>${num(Math.abs(r.balance))}</b> ${r.balance > 0 ? '應付' : r.balance < 0 ? '應收' : ''}</td><td>${tag(r.status)}</td>
          <td>${r.settle_voucher_no ? `${rocShow(r.settle_date)} <a href="#" class="rqV mono" data-no="${esc(r.settle_voucher_no)}">${esc(r.settle_voucher_no)}</a>` : ''}</td>
          <td>${r.status === '未結' ? `<button type="button" class="small primary rqSettle" data-id="${r.id}">結算</button> <button type="button" class="small rqVoid" data-id="${r.id}">作廢</button>` : ''}</td></tr>`).join('')}
        </tbody></table></div>` : empty('尚無再保帳單');
    } catch (e) { $('rqList').innerHTML = `<div class="msg err">${esc(e.message)}</div>`; }
  }
  async function viewRq(id) {
    const s = await get('ristmt', { id });
    const kind = { P: '保費', C: '賠款' };
    modal(`再保帳單 ${s.stmt_no}`, `<div id="rqPrint"><h3>藍天產物保險　再保帳單（Statement of Account）</h3>
      <p>再保人：${esc(s.reinsurer)} ${esc(s.name)}　${s.tax_id ? `統編 ${esc(s.tax_id)}　` : ''}季別：${qLabel(s.quarter)}　狀態：${esc(s.status)}${s.bank_account ? `　匯款帳戶 ${esc(s.bank_account)}` : ''}</p>
      <div class="wrap"><table class="t"><thead><tr><th>類別</th><th>日期</th><th>保單號碼</th><th>批單／賠款</th><th>險種</th><th class="n">成分</th><th class="n">保費／賠款(100%)</th><th class="n">分出保費</th><th class="n">再保佣金</th><th class="n">攤回賠款</th></tr></thead><tbody>
        ${s.lines.map((l) => `<tr><td>${kind[l.src_type]}</td><td>${rocShow(l.adate)}</td><td class="mono">${esc(l.ipolicy1)}</td><td class="mono">${esc(l.ref)}</td><td>${esc(l.prefix)}</td>
          <td class="n">${pct(l.share)}</td><td class="n">${num(l.base)}</td><td class="n">${nz(l.premium)}</td><td class="n">${nz(l.commission)}</td><td class="n">${nz(l.recovery)}</td></tr>`).join('')}
        <tr class="sum"><td colspan="7"><b>合計</b></td><td class="n"><b>${num(s.premium)}</b></td><td class="n"><b>${num(s.commission)}</b></td><td class="n"><b>${num(s.recovery)}</b></td></tr>
        <tr class="sum"><td colspan="7"><b>淨額（分出保費 − 再保佣金 − 攤回賠款）</b></td><td class="n" colspan="3"><b>${num(Math.abs(s.balance))} ${s.balance > 0 ? '本公司應付' : s.balance < 0 ? '本公司應收' : ''}</b></td></tr>
      </tbody></table></div></div>
      <div class="form-actions"><button type="button" id="rqCsv">匯出明細</button><button type="button" id="rqPrintBtn">列印</button></div>`, true);
    $('rqCsv').onclick = () => csv(`${s.stmt_no}.csv`, [['類別', '日期', '保單號碼', '批單／賠款', '險種', '成分', '保費／賠款', '分出保費', '再保佣金', '攤回賠款'],
      ...s.lines.map((l) => [kind[l.src_type], roc(l.adate), l.ipolicy1, l.ref, l.prefix, l.share, l.base, l.premium, l.commission, l.recovery])]);
    $('rqPrintBtn').onclick = () => {
      const w = window.open('', '_blank');
      w.document.write(`<html><head><meta charset="utf-8"><title>${esc(s.stmt_no)}</title><link rel="stylesheet" href="/style.css"></head><body style="padding:16px">${$('rqPrint').innerHTML}</body></html>`);
      w.document.close(); w.focus(); setTimeout(() => w.print(), 300);
    };
  }
  $('btnRqPreview').onclick = (e) => busy(e.target, previewRq);
  $('btnRqCreate').onclick = (e) => busy(e.target, async () => {
    if (!confirm(`產生 ${qLabel(rqQuarter())} 再保帳單（每家再保人一張）？`)) return;
    const r = await post({ op: 'ristmtcreate', quarter: rqQuarter() });
    toast(`已產生 ${r.stmts.length} 張再保帳單`); await previewRq(); await loadRiStmts();
  });
  $('tab-ristmt').addEventListener('click', (e) => {
    const b = e.target;
    if (b.classList.contains('rqView')) { e.preventDefault(); busy(b, () => viewRq(Number(b.dataset.id))); }
    if (b.classList.contains('rqV')) { e.preventDefault(); openVoucher(b.dataset.no); }
    if (b.classList.contains('rqVoid')) busy(b, async () => {
      if (!confirm('作廢這張再保帳單？明細會放回，可重新產生。')) return;
      await post({ op: 'ristmtvoid', id: Number(b.dataset.id) }); toast('已作廢'); await loadRiStmts();
    });
    if (b.classList.contains('rqSettle')) busy(b, async () => {
      if (!confirm(`以 ${$('rqDate').value} 結算這張再保帳單？會立銀行存款收支並開立傳票。`)) return;
      const r = await post({ op: 'ristmtsettle', id: Number(b.dataset.id), date: $('rqDate').value.trim() });
      toast(`已結算，${r.vkind} ${r.voucher_no}，請到「傳票管理」過帳`); await loadRiStmts();
    });
  });

  // ═════════ 人工傳票 ═════════
  let accts = [];
  async function loadAccts() {
    accts = await get('accounts');
    $('acctList').innerHTML = accts.filter((a) => a.active).map((a) => `<option value="${esc(a.code)} ${esc(a.name)}">`).join('');
  }
  const acctCode = (v) => String(v || '').trim().split(/\s+/)[0];
  function mRow(l = {}) {
    const tr = document.createElement('tr');
    const a = accts.find((x) => x.code === l.account_code);
    tr.innerHTML = `<td class="n mNo"></td><td><input class="mAcc" list="acctList" style="width:100%" value="${a ? esc(`${a.code} ${a.name}`) : esc(l.account_code || '')}"></td>
      <td><input class="mDr n" inputmode="numeric" style="width:100%;text-align:right" value="${l.dr ? l.dr : ''}"></td>
      <td><input class="mCr n" inputmode="numeric" style="width:100%;text-align:right" value="${l.cr ? l.cr : ''}"></td>
      <td><input class="mRef" maxlength="20" style="width:100%" value="${esc(l.ipolicy1 || '')}"></td>
      <td><input class="mMemo" maxlength="100" style="width:100%" value="${esc(l.memo || '')}"></td>
      <td><button type="button" class="small mDel" aria-label="刪除這一行">✕</button></td>`;
    $('mGrid').tBodies[0].appendChild(tr);
    mSum();
  }
  const amt = (v) => Number(String(v || '').replace(/,/g, '')) || 0;
  function mSum() {
    const rows = [...$('mGrid').tBodies[0].rows];
    rows.forEach((r, i) => { r.querySelector('.mNo').textContent = i + 1; });
    const dr = rows.reduce((t, r) => t + amt(r.querySelector('.mDr').value), 0);
    const cr = rows.reduce((t, r) => t + amt(r.querySelector('.mCr').value), 0);
    $('mDr').textContent = num(dr); $('mCr').textContent = num(cr);
    $('mDiff').innerHTML = dr === cr ? (dr ? '<span class="ok">借貸平衡</span>' : '') : `<span class="bad">差額 ${num(dr - cr)}</span>`;
  }
  let mEditNo = '';
  function mReset(v) {
    mEditNo = v ? v.voucher_no : '';
    $('mEditing').textContent = v ? `修改 ${v.voucher_no}` : '';
    $('mDate').value = v ? roc(String(v.vdate).slice(0, 10)) : roc(today);
    $('mKind').value = v ? v.vkind : '轉帳傳票';
    $('mOpen').checked = v ? v.vtype === 'OPEN' : false;
    $('mSummary').value = v ? v.summary : '';
    $('mDocs').value = v ? v.doc_count : 0;
    $('mGrid').tBodies[0].innerHTML = '';
    (v ? v.lines.map((l) => ({ ...l, dr: Number(l.dr), cr: Number(l.cr) })) : [{}, {}]).forEach(mRow);
  }
  async function loadManualList() {
    const d = new Date(Date.parse(today) - 92 * 86400000).toISOString().slice(0, 10);
    const rs = await get('manuals', { from: roc(d), to: roc(today.slice(0, 4) + '-12-31') });
    $('mList').innerHTML = rs.length ? `<div class="wrap"><table class="t"><thead><tr><th>傳票號碼</th><th>日期</th><th>類別</th><th>種類</th><th>摘要</th><th class="n">金額</th><th>狀態</th><th>製單</th><th></th></tr></thead><tbody>
      ${rs.map((v) => `<tr><td class="mono"><a href="#" class="mView" data-no="${esc(v.voucher_no)}">${esc(v.voucher_no)}</a></td><td>${rocShow(v.vdate)}</td><td>${v.vtype === 'OPEN' ? '開帳' : '人工'}</td>
        <td>${esc(v.vkind)}</td><td>${esc(v.summary)}</td><td class="n money">${num(v.total_dr)}</td><td>${tag(v.status)}</td><td>${esc(v.created_by)}</td>
        <td>${v.status === '已開立' ? `<button type="button" class="small mEdit" data-no="${esc(v.voucher_no)}">修改</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div>` : empty('尚無人工傳票');
  }
  async function initManual() {
    await loadAccts();
    mReset(null);
    await loadManualList();
  }
  $('mGrid').addEventListener('input', mSum);
  $('mGrid').addEventListener('click', (e) => {
    if (e.target.classList.contains('mDel')) { e.target.closest('tr').remove(); mSum(); }
  });
  $('mAdd').onclick = () => mRow();
  $('mNew').onclick = () => mReset(null);
  $('mTplCap').onclick = () => {
    $('mKind').value = '收入傳票'; $('mOpen').checked = false;
    if (!$('mSummary').value) $('mSummary').value = '股東繳納股款（現金增資／設立）';
    $('mGrid').tBodies[0].innerHTML = '';
    mRow({ account_code: '1113', memo: '股款存入' }); mRow({ account_code: '3101', memo: '普通股股本' });
  };
  $('mSave').onclick = (e) => busy(e.target, async () => {
    const lines = [...$('mGrid').tBodies[0].rows].map((r) => ({ account_code: acctCode(r.querySelector('.mAcc').value), dr: amt(r.querySelector('.mDr').value),
      cr: amt(r.querySelector('.mCr').value), ipolicy1: r.querySelector('.mRef').value, memo: r.querySelector('.mMemo').value }));
    const r = await post({ op: 'manualsave', voucher_no: mEditNo || undefined, vdate: $('mDate').value.trim(), vkind: $('mKind').value, opening: $('mOpen').checked,
      summary: $('mSummary').value, doc_count: Number($('mDocs').value) || 0, lines });
    toast(`${mEditNo ? '已修改' : '已開立'}傳票 ${r.voucher_no}，請到「傳票管理」過帳`);
    mReset(null); await loadManualList();
  });
  $('mList').addEventListener('click', (e) => {
    const b = e.target;
    if (b.classList.contains('mView')) { e.preventDefault(); openVoucher(b.dataset.no); }
    if (b.classList.contains('mEdit')) busy(b, async () => { mReset(await get('voucher', { no: b.dataset.no })); window.scrollTo(0, 0); });
  });

  // ═════════ 科目表 ═════════
  let coa = [];
  async function loadCoa() {
    try { coa = await get('accounts'); renderCoa(); } catch (e) { $('cOut').innerHTML = `<div class="msg err">${esc(e.message)}</div>`; }
  }
  function renderCoa() {
    const cat = $('cCat').value, qq = $('cQ').value.trim();
    const rows = coa.filter((a) => (!cat || a.category === cat) && (!qq || a.code.includes(qq) || a.name.includes(qq)));
    $('cOut').innerHTML = `<div class="wrap"><table class="t"><thead><tr><th>代號</th><th>名稱</th><th>類別</th><th>借貸</th><th>財報項目</th><th>控制</th><th class="n">分錄數</th><th>狀態</th><th>說明</th><th></th></tr></thead><tbody>
      ${rows.map((a) => `<tr class="${a.active ? '' : 'muted'}"><td class="mono">${esc(a.code)}</td><td>${esc(a.name)}</td><td>${esc(a.category)}</td><td>${a.dc === 'D' ? '借' : '貸'}</td>
        <td>${esc(a.fs_line)}</td><td>${a.ctrl ? '系統' : ''}</td><td class="n">${num(a.used)}</td><td style="white-space:nowrap">${a.active ? '使用中' : '停用'}</td><td><small>${esc(a.note)}</small></td>
        <td><button type="button" class="small cEdit" data-c="${esc(a.code)}">修改</button></td></tr>`).join('')}
      </tbody></table></div><p class="hint">共 ${rows.length} 個科目</p>`;
  }
  const FS_LINES = { 資產: ['現金及約當現金', '應收款項', '預付款項', '本期所得稅資產', '投資', '再保險合約資產', '不動產及設備', '使用權資產', '無形資產', '遞延所得稅資產', '其他資產'],
    負債: ['應付款項', '本期所得稅負債', '保險負債', '租賃負債', '遞延所得稅負債', '其他負債'], 權益: ['股本', '資本公積', '保留盈餘', '其他權益'],
    收入: ['保費收入', '再保費收入', '攤回再保賠款', '收回各項責任準備', '佣金及手續費收入', '利息收入', '金融資產評價利益', '處分投資利益', '兌換利益', '其他營業收入', '營業外收入'],
    費用: ['再保費支出', '佣金及手續費支出', '保險賠款', '再保賠款', '提存各項責任準備', '業務、總務及管理費用', '金融資產評價損失', '處分投資損失', '兌換損失', '其他營業支出', '營業外支出', '所得稅費用'] };
  function coaForm(a) {
    const isNew = !a;
    a = a || { code: '', name: '', category: '費用', dc: 'D', fs_line: '業務、總務及管理費用', active: true, note: '', used: 0 };
    const opts = (cat, sel) => FS_LINES[cat].map((x) => `<option${x === sel ? ' selected' : ''}>${x}</option>`).join('');
    modal(isNew ? '新增會計科目' : `修改會計科目 ${a.code}`, `<div class="form">
      <label class="r" for="caCode">代號</label><input id="caCode" maxlength="4" inputmode="numeric" value="${esc(a.code)}"${isNew ? '' : ' disabled'}>
      <label class="r" for="caName">名稱</label><input id="caName" maxlength="60" value="${esc(a.name)}">
      <label class="r" for="caCat">類別</label><select id="caCat"${a.used ? ' disabled' : ''}>${Object.keys(FS_LINES).map((c) => `<option${c === a.category ? ' selected' : ''}>${c}</option>`).join('')}</select>
      <label class="r" for="caDc">借貸方向</label><select id="caDc"${a.used ? ' disabled' : ''}><option value="D"${a.dc === 'D' ? ' selected' : ''}>借方</option><option value="C"${a.dc === 'C' ? ' selected' : ''}>貸方（含備抵科目，如累計折舊）</option></select>
      <label class="r" for="caFs">財報項目</label><select id="caFs">${opts(a.category, a.fs_line)}</select>
      <label class="r" for="caNote">說明</label><input id="caNote" maxlength="100" value="${esc(a.note)}">
      <label class="r">狀態</label><label><input type="checkbox" id="caActive"${a.active ? ' checked' : ''}> 使用中</label>
    </div>${a.ctrl ? '<p class="hint">系統控制科目：由業務作業自動入帳，人工傳票不能使用。</p>' : ''}
    <div class="form-actions"><button type="button" id="caCancel">取消</button><button type="button" id="caSave" class="primary">儲存</button></div>`);
    $('caCat').onchange = () => { $('caFs').innerHTML = opts($('caCat').value, ''); $('caDc').value = ['資產', '費用'].includes($('caCat').value) ? 'D' : 'C'; };
    $('caCancel').onclick = () => $('modal').classList.add('hidden');
    $('caSave').onclick = (e) => busy(e.target, async () => {
      await post({ op: 'accountsave', code: $('caCode').value.trim(), name: $('caName').value, category: $('caCat').value, dc: $('caDc').value,
        fs_line: $('caFs').value, note: $('caNote').value, active: $('caActive').checked });
      $('modal').classList.add('hidden'); toast('科目已儲存'); await loadCoa(); accts = [];
    });
  }
  $('cCat').onchange = renderCoa;
  $('cQ').oninput = renderCoa;
  $('cNew').onclick = () => coaForm(null);
  $('cOut').addEventListener('click', (e) => { if (e.target.classList.contains('cEdit')) coaForm(coa.find((a) => a.code === e.target.dataset.c)); });
  $('cCsv').onclick = () => csv('會計科目表.csv', [['代號', '名稱', '類別', '借貸', '財報項目', '系統控制', '狀態', '說明'],
    ...coa.map((a) => [a.code, a.name, a.category, a.dc === 'D' ? '借' : '貸', a.fs_line, a.ctrl ? '是' : '', a.active ? '使用中' : '停用', a.note])]);

  // ═════════ 財務報表 ═════════
  $('fMonth').value = rocP(today.slice(0, 7));
  let fsData = null;
  function fsSection(title, lines, total, key, detail) {
    const val = (x) => (key ? x[key] : x.amount);
    return `<tr class="grp"><td colspan="${key ? 3 : 2}"><b>${title}</b></td></tr>
      ${lines.map((x) => `<tr><td style="padding-left:20px">${esc(x.line)}</td>${key ? `<td class="n money">${num(x.m)}</td><td class="n money">${num(x.y)}</td>` : `<td class="n money">${num(x.amount)}</td>`}</tr>
        ${detail ? x.accounts.map((a) => `<tr class="dtl"><td style="padding-left:40px"><small>${esc(a.code)} ${esc(a.name)}</small></td>${key ? `<td class="n"><small>${num(a.m)}</small></td><td class="n"><small>${num(a.y)}</small></td>` : `<td class="n"><small>${num(a.amount)}</small></td>`}</tr>`).join('') : ''}`).join('')}
      <tr class="sum"><td><b>${title}合計</b></td>${key ? `<td class="n"><b>${num(total[0])}</b></td><td class="n"><b>${num(total[1])}</b></td>` : `<td class="n"><b>${num(total)}</b></td>`}</tr>`;
  }
  function mergeIS(m, y, part) {
    return y[part].map((ly) => {
      const lm = m[part].find((x) => x.line === ly.line) || { amount: 0, accounts: [] };
      const codes = [...new Set([...lm.accounts, ...ly.accounts].map((a) => a.code + '|' + a.name))];
      return { line: ly.line, m: lm.amount, y: ly.amount, accounts: codes.map((k) => { const [code, name] = k.split('|');
        return { code, name, m: (lm.accounts.find((a) => a.code === code) || {}).amount || 0, y: (ly.accounts.find((a) => a.code === code) || {}).amount || 0 }; }) };
    }).filter((x) => x.m || x.y);
  }
  function renderFs() {
    const d = fsData, det = $('fDetail').checked, bs = d.balance_sheet, m = d.income.month, y = d.income.ytd;
    const nz0 = (arr) => arr.filter((x) => x.amount || x.accounts.length);   // 只列有金額的項目
    const row2 = (label, a, b, cls = 'sum') => `<tr class="${cls}"><td><b>${label}</b></td><td class="n"><b>${num(a)}</b></td><td class="n"><b>${num(b)}</b></td></tr>`;
    $('fOut').innerHTML = `${d.unposted ? `<div class="msg err">截至 ${rocShow(d.asof)} 還有 ${d.unposted} 張傳票未過帳，未列入報表</div>` : ''}
      <div id="fsPrint"><div class="fs-grid">
      <div><h3 class="sec">資產負債表 <small class="hint">${rocShow(d.asof)}</small></h3>
        <div class="wrap"><table class="t fs"><thead><tr><th>項目</th><th class="n">金額</th></tr></thead><tbody>
        ${fsSection('資產', nz0(bs.assets), bs.total_assets, null, det)}
        ${fsSection('負債', nz0(bs.liabilities), bs.total_liabilities, null, det)}
        ${fsSection('權益', nz0(bs.equity), bs.total_equity, null, det)}
        <tr class="sum"><td><b>負債及權益總計</b></td><td class="n"><b>${num(bs.total_liabilities + bs.total_equity)}</b></td></tr>
        </tbody></table></div>
        <p class="${bs.balanced ? 'ok' : 'bad'}">${bs.balanced ? '資產＝負債＋權益' : `不平衡，差額 ${num(bs.total_assets - bs.total_liabilities - bs.total_equity)}`}</p></div>
      <div><h3 class="sec">綜合損益表 <small class="hint">${rocP(d.period)} 當月／${rocShow(d.ys)}～${rocShow(d.asof)} 累計</small></h3>
        <div class="wrap"><table class="t fs"><thead><tr><th>項目</th><th class="n">當月</th><th class="n">本年累計</th></tr></thead><tbody>
        ${fsSection('營業收入', mergeIS(m, y, 'revenue'), [m.revenue_total, y.revenue_total], 'm', det)}
        ${fsSection('營業支出', mergeIS(m, y, 'expense'), [m.expense_total, y.expense_total], 'm', det)}
        ${row2('營業利益（損失）', m.operating, y.operating)}
        ${row2('營業外收入及支出', m.non_operating.net, y.non_operating.net, '')}
        ${row2('稅前淨利（淨損）', m.pretax, y.pretax)}
        ${row2('所得稅費用（利益）', m.tax, y.tax, '')}
        ${row2('本期淨利（淨損）', m.net, y.net)}
        ${row2('其他綜合損益', 0, 0, '')}
        ${row2('本期綜合損益總額', m.net, y.net)}
        </tbody></table></div></div></div></div>`;
  }
  $('btnFs').onclick = (e) => busy(e.target, async () => { fsData = await get('fs', { period: $('fMonth').value.trim() }); renderFs(); });
  $('fDetail').onchange = () => { if (fsData) renderFs(); };
  $('btnFsPrint').onclick = () => {
    if (!fsData) return toast('請先產生報表', true);
    const w = window.open('', '_blank');
    w.document.write(`<html><head><meta charset="utf-8"><title>財務報表 ${rocP(fsData.period)}</title><link rel="stylesheet" href="/style.css"></head><body style="padding:16px">
      <h2>藍天產物保險　財務報表（管理報表，傳統制）</h2>${$('fsPrint').innerHTML}<p class="hint">列印時間 ${new Date().toLocaleString('zh-TW')}</p></body></html>`);
    w.document.close(); w.focus(); setTimeout(() => w.print(), 300);
  };
  $('btnFsCsv').onclick = () => {
    if (!fsData) return toast('請先產生報表', true);
    const d = fsData, bs = d.balance_sheet, rows = [['報表', '區分', '項目', '科目', '當月', '本年累計／餘額']];
    for (const [sec, arr] of [['資產', bs.assets], ['負債', bs.liabilities], ['權益', bs.equity]]) {
      for (const x of arr) { rows.push(['資產負債表', sec, x.line, '', '', x.amount]); x.accounts.forEach((a) => rows.push(['資產負債表', sec, x.line, `${a.code} ${a.name}`, '', a.amount])); }
    }
    for (const part of ['revenue', 'expense']) {
      for (const x of mergeIS(d.income.month, d.income.ytd, part)) {
        rows.push(['綜合損益表', part === 'revenue' ? '營業收入' : '營業支出', x.line, '', x.m, x.y]);
        x.accounts.forEach((a) => rows.push(['綜合損益表', part === 'revenue' ? '營業收入' : '營業支出', x.line, `${a.code} ${a.name}`, a.m, a.y]));
      }
    }
    rows.push(['綜合損益表', '', '本期淨利（淨損）', '', d.income.month.net, d.income.ytd.net]);
    csv(`財務報表_${rocP(d.period)}.csv`, rows);
  };

  // ═════════ 營業稅 ═════════
  {
    const m = Number(today.slice(5, 7));
    const d = new Date(Date.UTC(Number(today.slice(0, 4)), m - 1 - (m % 2 ? 2 : 1), 1)).toISOString().slice(0, 7);   // 預設：雙月→本期（月結前開立）；單月→上一期（待申報繳納）
    $('vtMonth').value = rocP(d);
    $('vtPayDate').value = roc(today);
  }
  let vtData = null;
  const vtPeriodIso = () => { const v = $('vtMonth').value.trim(); return /^\d{5}$/.test(v) ? `${Number(v.slice(0, 3)) + 1911}-${v.slice(3)}` : v; };
  const vtLabel = (d) => `${rocP(d.from.slice(0, 7))}～${rocP(d.to.slice(0, 7))}`;
  async function calcVat() {
    vtData = await get('vat', { period: $('vtMonth').value.trim() });
    const d = vtData;
    const run = d.run;
    const row = (label, amt, cls = '') => `<tr class="${cls}"><td>${label}</td><td class="n money">${num(amt)}</td></tr>`;
    $('vtOut').innerHTML = `<div class="summary">
      <div class="card"><small>申報期</small><b>${vtLabel(d)}</b><small>${d.closed ? '期末月已結帳' : `期末 ${rocShow(d.to)}`}</small></div>
      <div class="card"><small>銷售額</small><b>${num(d.sales)}</b><small>${d.raw_sales < 0 ? `計算為 ${num(d.raw_sales)}，以 0 計` : ''}</small></div>
      <div class="card"><small>應納稅額（5%）</small><b>${num(d.tax)}</b><small>已計提 ${num(d.booked)}</small></div>
      <div class="card"><small>營業稅傳票</small><b class="mono" style="font-size:14px">${run ? (run.voucher_no ? `<a href="#" class="vtV" data-no="${esc(run.voucher_no)}">${esc(run.voucher_no)}</a>` : '不需傳票（調整 0）') : '尚未開立'}</b>
        <small class="${d.changed ? 'bad' : ''}">${run ? (d.changed ? '帳款已異動，請作廢或沖正後重開' : `調整 ${num(run.adjust)}，與重算一致`) : `本期調整 ${num(d.adjust)}`}</small></div>
      <div class="card"><small>繳納</small><b class="mono" style="font-size:14px">${run && run.pay_voucher_no ? `<a href="#" class="vtV" data-no="${esc(run.pay_voucher_no)}">${esc(run.pay_voucher_no)}</a>` : '尚未繳納'}</b>
        <small>${run && run.pay_date ? rocShow(run.pay_date) : ''}</small></div></div>
      <div id="vtReport">
      <h3 class="sec">營業稅計算表（產物保險業，比照 403 申報書銷售額欄位）<small class="hint">${vtLabel(d)}</small></h3>
      <div class="wrap"><table class="t"><thead><tr><th>項目</th><th class="n">金額</th></tr></thead><tbody>
        ${d.lines.filter((l) => l.taxable).map((l) => row(`保費收入－${esc(l.prefix)} ${esc(l.label)}（${l.rows} 筆）`, l.premium)).join('')}
        ${row('<b>（1）保費收入合計（應稅）</b>', d.premium)}
        ${row('（2）再保費收入（尚無再保業務）', d.reins_in)}
        ${row('（3）佣金及手續費收入（再保佣金收入）', d.commission_in)}
        ${row('（4）減：分出保費（比例再保）', d.ceded)}
        ${row(`（5）減：自留賠款＝賠款 ${num(d.gross_claims)} − 攤回再保賠款 ${num(d.recovery)}（不含強制險）`, d.claims)}
        ${row('<b>銷售額＝（1）＋（2）＋（3）−（4）−（5）</b>', d.sales, 'sum')}
        ${row(`<b>應納稅額＝銷售額 × ${d.rate * 100}%</b>`, d.tax, 'sum')}
        ${row('減：本期已計提（舊版出單逐張計提）', d.booked)}
        ${row(`<b>本期營業稅傳票（借 ${esc(d.tax_code)} 營業稅／貸 ${esc(d.tax_ap)} 應付營業稅）</b>`, d.adjust, 'sum')}
      </tbody></table></div>
      <h3 class="sec">不列入銷售額</h3>
      <div class="wrap"><table class="t"><thead><tr><th>項目</th><th class="n">金額</th></tr></thead><tbody>
        ${d.lines.filter((l) => !l.taxable).map((l) => row(`保費收入－${esc(l.prefix)} ${esc(l.label)}（${l.rows} 筆，免列銷售額）`, l.premium)).join('')}
        ${d.claim_lines.filter((x) => !x.deduct).map((x) => row(`賠款 ${esc(x.kind)} 強制險（${x.cases} 案，不從銷售額扣除）`, x.amount)).join('')}
      </tbody></table></div>
      ${d.claim_lines.length ? `<h3 class="sec">自留賠款明細（結案日在期間內）</h3><div class="wrap"><table class="t"><thead><tr><th>險類科目</th><th class="n">案件數</th><th class="n">賠款</th><th>扣除</th></tr></thead><tbody>
        ${d.claim_lines.map((x) => `<tr><td class="mono">${esc(x.kind)}</td><td class="n">${x.cases}</td><td class="n money">${num(x.amount)}</td><td>${x.deduct ? '是' : '否（強制險）'}</td></tr>`).join('')}</tbody></table></div>` : ''}
      </div>`;
  }
  async function loadVatList() {
    try {
      const rs = await get('vats');
      $('vtList').innerHTML = rs.length ? `<div class="wrap"><table class="t"><thead><tr><th>申報期</th><th class="n">應稅保費</th><th class="n">自留賠款</th><th class="n">銷售額</th><th class="n">稅額</th>
        <th class="n">已計提</th><th class="n">傳票金額</th><th>營業稅傳票</th><th>繳納</th></tr></thead><tbody>
        ${rs.map((r) => `<tr><td><a href="#" class="vtP" data-p="${esc(r.period)}">${rocP(r.period)}～${rocP(String(r.pto).slice(0, 7))}</a></td><td class="n">${num(r.premium)}</td><td class="n">${num(r.claims)}</td>
          <td class="n">${num(r.sales)}</td><td class="n money"><b>${num(r.tax)}</b></td><td class="n">${nz(r.booked)}</td><td class="n">${num(r.adjust)}</td>
          <td class="mono">${r.voucher_no ? `<a href="#" class="vtV" data-no="${esc(r.voucher_no)}">${esc(r.voucher_no)}</a>` : '—'}</td>
          <td>${r.pay_voucher_no ? `${rocShow(r.pay_date)} <a href="#" class="vtV mono" data-no="${esc(r.pay_voucher_no)}">${esc(r.pay_voucher_no)}</a>` : (r.tax ? '<span class="bad">未繳</span>' : '免繳')}</td></tr>`).join('')}
        </tbody></table></div>` : empty('尚無申報紀錄');
    } catch (e) { $('vtList').innerHTML = `<div class="msg err">${esc(e.message)}</div>`; }
  }
  $('btnVtCalc').onclick = (e) => busy(e.target, calcVat);
  $('btnVtCreate').onclick = (e) => busy(e.target, async () => {
    if (!vtData || vtData.period !== vtPeriodIso()) await calcVat();
    const d = vtData;
    if (!confirm(`開立 ${vtLabel(d)} 營業稅傳票（日期 ${rocShow(d.to)}）？\n銷售額 ${num(d.sales)}、稅額 ${num(d.tax)}、已計提 ${num(d.booked)}\n傳票金額 ${num(d.adjust)}`)) return;
    const r = await post({ op: 'vatcreate', period: $('vtMonth').value.trim() });
    toast(r.voucher_no ? `已開立營業稅傳票 ${r.voucher_no}，請到「傳票管理」過帳` : '已記錄（調整 0，不需傳票）');
    await calcVat(); await loadVatList();
  });
  $('btnVtPay').onclick = (e) => busy(e.target, async () => {
    if (!vtData || vtData.period !== vtPeriodIso()) await calcVat();
    const d = vtData;
    if (!d.run) return toast('請先開立營業稅傳票', true);
    if (!confirm(`繳納 ${vtLabel(d)} 營業稅 ${num(d.run.tax)} 元（繳款日 ${$('vtPayDate').value}）？\n會立銀行存款支出並開立支出傳票（借 應付營業稅／貸 銀行存款）`)) return;
    const r = await post({ op: 'vatpay', period: $('vtMonth').value.trim(), pay_date: $('vtPayDate').value.trim() });
    toast(`已繳納，支出傳票 ${r.voucher_no}，請到「傳票管理」過帳`);
    await calcVat(); await loadVatList();
  });
  $('btnVtPrint').onclick = () => {
    if (!vtData) return toast('請先計算', true);
    const w = window.open('', '_blank');
    w.document.write(`<html><head><meta charset="utf-8"><title>營業稅計算表 ${vtLabel(vtData)}</title><link rel="stylesheet" href="/style.css"></head><body style="padding:16px">
      <h2>藍天產物保險　營業稅計算表　${vtLabel(vtData)}</h2>${$('vtReport').innerHTML}<p class="hint">列印時間 ${new Date().toLocaleString('zh-TW')}</p></body></html>`);
    w.document.close(); w.focus(); setTimeout(() => w.print(), 300);
  };
  $('tab-vat').addEventListener('click', (e) => {
    if (e.target.classList.contains('vtV')) { e.preventDefault(); openVoucher(e.target.dataset.no); }
    if (e.target.classList.contains('vtP')) { e.preventDefault(); $('vtMonth').value = rocP(e.target.dataset.p); busy($('btnVtCalc'), calcVat); }
  });

  // ═════════ 月結 ═════════
  $('pMonth').value = rocP(today.slice(0, 7));
  async function loadPeriods() {
    try {
      const ps = await get('periods');
      const lastClosed = ps.filter((p) => p.closed).map((p) => p.period).sort().pop();
      $('pOut').innerHTML = `<div class="wrap"><table class="t"><thead><tr><th>月份</th><th>狀態</th><th class="n">待過帳</th><th class="n">已過帳</th><th class="n">作廢</th>
        <th class="n">本期借方</th><th class="n">本期貸方</th><th>結帳</th><th></th></tr></thead><tbody>
        ${ps.map((p) => `<tr><td>${rocP(p.period)}</td><td>${p.closed ? tag('已結帳') : '開放'}</td>
          <td class="n">${p.open_count ? `<span class="bad">${p.open_count}</span>` : 0}</td><td class="n">${p.posted_count}</td><td class="n">${p.void_count}</td>
          <td class="n money">${p.closed ? num(p.dr_total) : ''}</td><td class="n money">${p.closed ? num(p.cr_total) : ''}</td>
          <td><small>${p.closed ? `${esc(p.closed_by)} ${esc(String(p.closed_at).slice(0, 16).replace('T', ' '))}` : ''}</small></td>
          <td><button class="small pTrial" data-p="${esc(p.period)}">科目餘額表</button>
            ${p.closed && p.period === lastClosed ? ` <button class="small pReopen" data-p="${esc(p.period)}">取消結帳</button>` : ''}</td></tr>`).join('')}
        </tbody></table></div>`;
      const lg = await get('periodlog');
      $('pLog').innerHTML = lg.length ? `<div class="wrap"><table class="t"><thead><tr><th>月份</th><th>動作</th><th>原因</th><th>人員</th><th>時間</th></tr></thead><tbody>
        ${lg.map((x) => `<tr><td>${rocP(x.period)}</td><td>${esc(x.action)}</td><td>${esc(x.reason)}</td><td>${esc(x.user_code)}</td><td><small>${esc(String(x.at).slice(0, 16).replace('T', ' '))}</small></td></tr>`).join('')}
        </tbody></table></div>` : empty('尚無紀錄');
    } catch (e) { $('pOut').innerHTML = `<div class="msg err">${esc(e.message)}</div>`; }
  }
  $('pOut').addEventListener('click', (e) => {
    if (e.target.classList.contains('pReopen')) {
      const p = e.target.dataset.p;
      const reason = prompt(`取消 ${rocP(p)} 結帳的原因（會留紀錄）：`);
      if (!reason) return;
      busy(e.target, async () => { await post({ op: 'reopen', period: rocP(p), reason }); toast(`${rocP(p)} 已取消結帳`); await loadPeriods(); });
      return;
    }
    if (!e.target.classList.contains('pTrial')) return;
    $('tMonth').value = rocP(e.target.dataset.p);
    document.querySelector('.tabs button[data-tab="trial"]').click();
    $('btnTrial').click();
  });
  let ckData = null;
  const LV = { hard: '硬性', warn: '提醒', manual: '人工確認' };
  const ST = { ok: '<span class="ok">✓ 通過</span>', fail: '<span class="bad">✗ 未通過</span>', warn: '<span class="warn">! 異常</span>', na: '<span class="hint">—</span>' };
  async function loadCheck() {
    ckData = await get('closecheck', { period: $('pMonth').value.trim() });
    const d = ckData;
    const saved = Object.fromEntries((d.saved || []).map((x) => [x.item_key, x]));
    const need = (x) => x.status === 'warn' || x.level === 'manual';
    const tabBtn = (t) => (t ? ` <a href="#" class="ckGo" data-tab="${t}">前往</a>` : '');
    $('ckOut').innerHTML = `<h3 class="sec">月結檢核清單 <small class="hint">${rocP(d.period)}${d.closed ? '（已結帳，以下為結帳時的確認說明）' : ''}</small></h3>
      <div class="wrap"><table class="t"><thead><tr><th style="width:80px">類別</th><th>檢核項目</th><th style="width:90px">結果</th><th>說明</th><th style="width:260px">確認說明</th></tr></thead><tbody>
      ${d.items.map((x) => `<tr><td>${LV[x.level]}</td><td>${esc(x.title)}${!['ok', 'na'].includes(x.status) ? tabBtn(x.tab) : ''}</td><td>${x.level === 'manual' ? '<span class="hint">人工</span>' : ST[x.status]}</td>
        <td><small>${esc(x.detail || '')}</small></td>
        <td>${d.closed ? `<small>${esc((saved[x.key] || {}).note || '')}</small>` : need(x) ? `<input class="ckNote" data-k="${esc(x.key)}" maxlength="200" style="width:100%" placeholder="${x.level === 'manual' ? '例：已核對' : '說明原因或處理方式'}">` : ''}</td></tr>`).join('')}
      </tbody></table></div>
      ${d.closed ? '' : d.can_close ? '<p class="hint">硬性條件全部通過；「異常」與「人工確認」項目填寫確認說明後即可月結，說明會隨結帳留存。</p>' : '<p class="bad">還有硬性條件未通過，處理後再按「檢核清單」重新檢查。</p>'}`;
  }
  $('btnCheck').onclick = (e) => busy(e.target, loadCheck);
  $('ckOut').addEventListener('click', (e) => {
    if (!e.target.classList.contains('ckGo')) return;
    e.preventDefault();
    const b = document.querySelector(`.tabs button[data-tab="${e.target.dataset.tab}"]`);
    if (b) b.click();
  });
  $('btnClose').onclick = (e) => busy(e.target, async () => {
    const p = $('pMonth').value.trim();
    if (!ckData || ckData.period !== (/^\d{5}$/.test(p) ? `${Number(p.slice(0, 3)) + 1911}-${p.slice(3)}` : p)) { await loadCheck(); return toast('請先看完檢核清單、填寫確認說明，再按一次「月結」'); }
    const acks = {};
    document.querySelectorAll('.ckNote').forEach((i) => { if (i.value.trim()) acks[i.dataset.k] = i.value.trim(); });
    if (!confirm(`確定將 ${p} 月結？結帳後不能再開立、過帳或作廢該月傳票。`)) return;
    const r = await post({ op: 'close', period: p, acks });
    toast(`${p} 已結帳（借貸各 ${num(r.dr_total)}）`);
    await loadPeriods(); await loadCheck();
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
  // 子帳欄位：AR 應收保費（依保單）、AP 應付保險賠款（依賠款）、CM 應付佣金（依受款人）
  const SUBCOLS = {
    AR: { name: '應收保費', base: '出單日', cols: [
      ['保單號碼', (r) => r.ref, 'mono'], ['被保險人', (r) => r.nassured || ''], ['險別', (r) => r.insure_type || '', 'c'], ['出單日', (r) => r.base_date, '', rocShow],
      ['保費', (r) => r.mprem_nt, 'n', num], ['收費', rcvLabel]] },
    AP: { name: '應付賠款', base: '結案日', cols: [
      ['賠款號碼', (r) => r.ref, 'mono'], ['受理號碼', (r) => r.iclaim || '', 'mono'], ['保單號碼', (r) => r.ipolicy1 || '', 'mono'], ['結案日', (r) => r.base_date, '', rocShow]] },
    CM: { name: '應付佣金', base: '最早出單日', cols: [
      ['受款人代號', (r) => r.ref, 'mono'], ['名稱', (r) => r.payee_name || ''], ['身分別', (r) => ({ E: '公司業代', B: '保經' }[r.agent_type] || '')],
      ['未收費（不可付）', (r) => r.unreceived, 'n', nz], ['已收費（可付）', (r) => r.payable, 'n', nz], ['已彙計', (r) => r.grouped, 'n', nz]] },
    RI: { name: '再保往來', base: '最後交易日', cols: [['再保人代號', (r) => r.ref, 'mono'], ['名稱', (r) => r.payee_name || '']] },
  };
  $('btnSub').onclick = (e) => busy(e.target, async () => {
    sData = await get('sub', { kind: $('sKind').value, asof: $('sAsof').value });
    const d = sData;
    const cfg = SUBCOLS[d.kind];
    const order = ['0-30 天', '31-60 天', '61-90 天', '90 天以上'];
    const head = `<div class="summary">
      <div class="card"><small>${esc(d.account.code)} ${esc(d.account.name || '')}</small><b>${num(d.total)}</b><small>子帳合計（截至 ${rocShow(d.asof)}）</small></div>
      <div class="card"><small>總帳餘額</small><b>${num(d.gl_balance)}</b><small class="${d.reconciled ? 'ok' : 'bad'}">${d.reconciled ? '子帳＝總帳' : `差額 ${num(d.total - d.gl_balance)}`}</small></div>
      ${order.filter((k) => d.aging[k]).map((k) => `<div class="card"><small>${k}</small><b>${num(d.aging[k])}</b></div>`).join('')}</div>
      <p class="hint">只含已過帳傳票。帳齡以${cfg.base}起算。${d.kind === 'RI' ? '再保往來淨額＝應付再保往來（分出保費）− 應收再保往來（再保佣金、攤回賠款）；正數為應付再保人，負數為應收。' : ''}${d.kind === 'CM' ? '應付佣金依受款人（保經代號／公司業代代號）；未收費、可付、已彙計為佣金帳款檔中已立帳未支付的金額。' : ''}</p>`;
    if (!d.items.length) { $('sOut').innerHTML = head + empty('沒有未沖銷的餘額'); return; }
    $('sOut').innerHTML = head + `<div class="wrap"><table class="t"><thead><tr>
      ${cfg.cols.map(([h, , c]) => `<th class="${c === 'n' ? 'n' : c === 'c' ? 'c' : ''}">${h}</th>`).join('')}
      <th class="n">餘額</th><th class="n">天數</th><th>帳齡</th></tr></thead><tbody>
      ${d.items.map((r) => `<tr>${cfg.cols.map(([, f, c, fmt]) => `<td class="${c || ''}">${fmt ? fmt(f(r)) : esc(f(r))}</td>`).join('')}
        <td class="n money">${num(r.balance)}</td><td class="n">${r.age_days ?? ''}</td><td>${esc(r.aging)}</td></tr>`).join('')}
      </tbody><tfoot><tr><td colspan="${cfg.cols.length}">合計 ${d.items.length} 筆</td><td class="n">${num(d.total)}</td><td colspan="2"></td></tr></tfoot></table></div>`;
  });
  $('btnSubCsv').onclick = () => {
    if (!sData) return toast('請先查詢', true);
    const cfg = SUBCOLS[sData.kind];
    csv(`子帳_${cfg.name}_${roc(sData.asof)}.csv`, [[...cfg.cols.map(([h]) => h), '餘額', '天數', '帳齡'],
      ...sData.items.map((r) => [...cfg.cols.map(([, f]) => f(r)), r.balance, r.age_days, r.aging])]);
  };

  // ═════════ 帳務查詢 ═════════
  $('qFrom').value = roc(monthStart); $('qTo').value = roc(today);
  $('qKind').onchange = () => {
    const led = $('qKind').value === 'ledger';
    document.querySelectorAll('.q-ledger').forEach((x) => x.classList.toggle('hidden', !led));
    document.querySelectorAll('.q-range').forEach((x) => x.classList.toggle('hidden', led));
    document.querySelectorAll('.q-gl').forEach((x) => x.classList.toggle('hidden', $('qKind').value !== 'gl'));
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
          <td class="c">${esc(r.insure_type)}</td><td class="n money">${num(r.mprem)}</td><td${r.frcvpay === 'F' ? ' class="warn"' : ''}>${esc(rcvLabel(r))}</td>
          <td class="mono">${esc(r.ipay)}</td><td>${esc(PAY[r.fpay_cond] || '')}</td><td class="mono">${esc(r.iacc)}</td><td class="mono">${esc(r.ircv_acc)}</td>
          <td>${esc(r.iofficer)}${r.ibroker ? `／${esc(r.ibroker)}` : ''}</td></tr>`).join('')}</tbody></table></div>` : empty('查無資料');
    } else if (k === 'gl') {
      const d = await get('gllines', { ...rg, code: $('qCode').value.trim(), kw: $('qSub').value.trim() });
      const dr = d.rows.filter((r) => r.posted).reduce((t, r) => t + r.dr, 0); const cr = d.rows.filter((r) => r.posted).reduce((t, r) => t + r.cr, 0);
      $('qOut').innerHTML = `<div class="summary"><div class="card"><small>${esc(d.account.code)} ${esc(d.account.name)}</small><b style="font-size:15px">${esc($('qSub').value.trim() || '全部子帳號')}</b></div>
        <div class="card"><small>期初（起日前已過帳）</small><b>${num(d.opening)}</b></div><div class="card"><small>本期借方／貸方</small><b>${num(dr)}／${num(cr)}</b></div>
        <div class="card"><small>期末（已過帳，借正貸負）</small><b>${num(d.closing)}</b></div></div>` +
        (d.rows.length ? `<div class="wrap"><table class="t"><thead><tr><th>傳票日</th><th>傳票號碼</th><th>類別</th><th>狀態</th><th>子帳號</th><th>摘要</th><th class="n">借方</th><th class="n">貸方</th><th class="n">餘額</th></tr></thead><tbody>
        ${d.rows.map((r) => `<tr${r.posted ? '' : ' class="muted"'}><td>${rocShow(r.vdate)}</td><td class="mono"><a href="#" class="glV" data-no="${esc(r.voucher_no)}">${esc(r.voucher_no)}</a></td><td>${esc(r.vlabel)}</td>
          <td>${esc(r.status)}</td><td class="mono">${esc(r.ipolicy1)}</td><td>${esc(r.memo)}</td><td class="n">${r.dr ? num(r.dr) : ''}</td><td class="n">${r.cr ? num(r.cr) : ''}</td>
          <td class="n money">${r.balance === null ? '<small>未過帳</small>' : num(r.balance)}</td></tr>`).join('')}</tbody></table></div><p class="hint">灰色＝未過帳（不計入餘額）；已作廢傳票不列。</p>` : empty('區間內沒有分錄'));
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
    if (e.target.classList.contains('glV')) { e.preventDefault(); return openVoucher(e.target.dataset.no); }
    if (!e.target.classList.contains('lOpen')) return;
    e.preventDefault();
    try {
      const r = await get('ledger', { id: e.target.dataset.id });
      modal(`帳款 ${r.ipolicy1}`, `<div class="kv">${Object.entries(r).map(([k, v]) => `<div><span>${esc(k)}</span>${esc(v)}</div>`).join('')}</div>`);
    } catch (err) { toast(err.message, true); }
  });

  // ═════════ 暫收管理 ═════════
  const SRC = { 1: '現金／臨櫃', 2: '匯款／虛擬帳號', 3: '信用卡', 4: '電子支付', 5: '通路代收', 6: '支票', 7: '保經整批匯款' };
  const ago = (days) => new Date(Date.parse(today) - days * 86400000).toISOString().slice(0, 10);
  let slRows = [];
  function initSusp() {
    $('spDate').value = roc(today); $('slFrom').value = roc(ago(180)); $('slTo').value = roc(today);
    $('cpDate').value = roc(today); $('csFrom').value = roc(monthStart); $('csTo').value = roc(today);
    loadSusp().catch((e) => toast(e.message, true));
    loadCardPending().catch((e) => toast(e.message, true));
    loadSettles().catch((e) => toast(e.message, true));
  }
  $('spSrc').onchange = () => document.querySelectorAll('.sp-card').forEach((x) => x.classList.toggle('hidden', $('spSrc').value !== '3'));
  const matchMsg = (d) => (d.matched ? `已自動沖銷 ${(d.policies || []).join('、')}` : `列待人工：${d.note || ''}`);
  $('btnSpReg').onclick = (e) => busy(e.target, async () => {
    const d = await post({ op: 'suspreg', rcv_date: $('spDate').value, src_type: $('spSrc').value, amount: $('spAmt').value.replace(/,/g, ''),
      payer: $('spPayer').value, match_key: $('spKey').value, note: $('spNote').value, acquirer: $('spAcq').value, auth_code: $('spAuth').value, card_last4: $('spLast4').value });
    toast(`已立暫收 ${d.rcv_no}；${matchMsg(d)}`, !d.matched);
    ['spAmt', 'spPayer', 'spKey', 'spNote', 'spAuth', 'spLast4'].forEach((k) => { $(k).value = ''; });
    await Promise.all([loadSusp(), $('spSrc').value === '3' ? loadCardPending() : null]);
  });
  $('btnSpImp').onclick = () => {
    modal('批次匯入暫收', `<p class="hint">每行一筆，逗號或 Tab 分隔（可直接從 Excel 貼上）；第一行若是標題會略過。一次最多 300 筆，全部檢查通過才寫入。</p>
      <p class="mono" style="font-size:12.5px;background:#f6f3f1;padding:8px;border-radius:4px">入帳日,來源別,金額,繳款人,比對鍵,備註,收單行,授權碼,卡號末四碼<br>${roc(today)},2,12500,王小明,PF11512200001,<br>${roc(today)},3,3000,陳大華,Q12345,,中國信託,123456,4321</p>
      <p class="hint">來源別：1 現金　2 匯款／虛擬帳號　3 信用卡　7 保經整批匯款（4 電子支付、5 通路代收尚未簽約，6 支票待票據管理）。入帳日可用民國 7 碼或 YYYY-MM-DD。</p>
      <textarea id="impText" rows="10" style="width:100%;font-family:Consolas,monospace"></textarea>
      <div class="form-actions"><button type="button" id="impCancel">取消</button><button type="button" id="impOk" class="primary">匯入</button></div>`, true);
    $('impCancel').onclick = () => $('modal').classList.add('hidden');
    $('impOk').onclick = (ev) => busy(ev.target, async () => {
      const d = await post({ op: 'suspimport', text: $('impText').value });
      $('modal').classList.add('hidden');
      toast(`已匯入 ${d.count} 筆，自動沖銷 ${d.matched} 筆${d.count - d.matched ? `，${d.count - d.matched} 筆待人工` : ''}`);
      await Promise.all([loadSusp(), loadCardPending()]);
    });
  };

  async function loadSusp() {
    slRows = await get('susplist', { from: $('slFrom').value, to: $('slTo').value, status: $('slStatus').value, src: $('slSrc').value, kw: $('slKw').value.trim() });
    const live = slRows.filter((r) => r.status !== '作廢');
    const sumOf = (f) => live.filter(f).reduce((t, r) => t + r.balance, 0);
    $('slSum').innerHTML = slRows.length ? `<div class="card"><small>筆數</small><b>${num(slRows.length)}</b></div>
      <div class="card"><small>入帳金額</small><b>${num(live.reduce((t, r) => t + r.amount, 0))}</b></div>
      <div class="card"><small>暫收餘額</small><b>${num(sumOf(() => true))}</b></div>
      <div class="card"><small>待人工</small><b class="${live.some((r) => r.status === '待人工') ? 'bad' : ''}">${num(live.filter((r) => r.status === '待人工').length)} 筆</b></div>
      <div class="card"><small>溢收待退</small><b>${num(sumOf((r) => r.status === '溢收待退'))}</b></div>` : '';
    $('slOut').innerHTML = slRows.length ? `<div class="wrap"><table class="t"><thead><tr><th>收費單號</th><th>入帳日</th><th>來源</th><th>繳款人</th><th>比對鍵</th>
      <th class="n">金額</th><th class="n">已沖銷</th><th class="n">已退款</th><th class="n">餘額</th><th>狀態</th><th>立暫收傳票</th><th></th></tr></thead><tbody>
      ${slRows.map((r, i) => `<tr${r.status === '作廢' ? ' class="muted"' : ''}><td class="mono">${esc(r.rcv_no)}</td><td>${rocShow(r.rcv_date)}</td>
        <td>${esc(SRC[r.src] || '')}${r.src === '3' && r.card_last4 ? `<br><small>末四碼 ${esc(r.card_last4)}</small>` : ''}</td>
        <td>${esc(r.payer)}${r.note ? `<br><small>${esc(r.note)}</small>` : ''}</td><td class="mono">${esc(r.match_key || r.ref_no)}</td>
        <td class="n money">${num(r.amount)}</td><td class="n">${nz(r.matched_amt)}</td><td class="n">${nz(r.refund_amt)}</td><td class="n money"><b>${nz(r.balance)}</b></td>
        <td>${r.auto ? tag('自動') + '<br><small>線上繳費入帳即沖銷</small>' : tag(r.status)}${r.match_note && r.balance ? `<br><small class="warn">${esc(r.match_note)}</small>` : ''}</td>
        <td class="mono">${r.in_voucher ? `<a href="#" class="slV" data-no="${esc(r.in_voucher)}">${esc(r.in_voucher)}</a>` : r.auto || r.status === '作廢' ? '' : '<small>待開立</small>'}</td>
        <td>${r.auto ? '' : `<button class="small ${['待人工', '未沖銷', '部分沖銷', '溢收待退'].includes(r.status) ? 'primary' : ''} slGo" data-i="${i}">${['待人工', '未沖銷', '部分沖銷', '溢收待退'].includes(r.status) ? '處理' : '明細'}</button>`}</td></tr>`).join('')}
      </tbody></table></div>` : empty('查無暫收資料');
  }
  $('btnSl').onclick = (e) => busy(e.target, loadSusp);
  $('btnSlAuto').onclick = (e) => busy(e.target, async () => {
    const d = await post({ op: 'suspauto' });
    toast(`比對 ${d.checked} 筆，自動沖銷 ${d.matched} 筆${d.held.length ? `，${d.held.length} 筆仍待人工` : ''}`);
    await loadSusp();
  });
  $('btnSlCsv').onclick = () => csv(`暫收清單_${roc(today)}.csv`, [['收費單號', '入帳日', '來源', '繳款人', '比對鍵', '金額', '已沖銷', '已退款', '餘額', '狀態', '說明', '立暫收傳票'],
    ...slRows.map((r) => [r.rcv_no, roc(r.rcv_date), SRC[r.src] || '', r.payer, r.match_key || r.ref_no, r.amount, r.matched_amt, r.refund_amt, r.balance, r.auto ? '自動沖銷' : r.status, r.match_note, r.in_voucher || ''])]);
  $('slOut').addEventListener('click', (e) => {
    const t = e.target;
    if (t.classList.contains('slV')) { e.preventDefault(); return openVoucher(t.dataset.no); }
    if (t.classList.contains('slGo')) openSusp(slRows[Number(t.dataset.i)].id).catch((err) => toast(err.message, true));
  });

  /** 暫收明細／處理（沖銷、退款、作廢） */
  async function openSusp(id) {
    const s = await get('susp', { id });
    const live = ['待人工', '未沖銷', '部分沖銷', '溢收待退'].includes(s.status) && s.balance > 0;
    const vlink = (no) => (no ? `<a href="#" class="mV mono" data-no="${esc(no)}">${esc(no)}</a>` : '<small>待開立</small>');
    const ms = s.matches.map((m) => `<tr${m.status === '作廢' ? ' class="muted"' : ''}><td>${m.kind === 'M' ? '沖銷' : '退款'}</td><td>${rocShow(m.match_date)}</td>
      <td class="mono">${m.kind === 'M' ? `${esc(m.ipolicy1)}${m.iendorse ? `<br><small>批單 ${esc(m.iendorse)}</small>` : ''}` : `${esc(m.refund_no)}<br><small>${esc(m.payee_name)}${m.pay_cond === '3' ? ` ${esc(m.payee_bank)} ${esc(maskAcct(m.payee_account))}` : ''}</small>`}</td>
      <td class="n money">${num(m.amount)}</td><td>${m.diff_type ? `<span class="warn">${esc(m.diff_type)}</span>` : ''}</td><td>${tag(m.status)}${m.void_reason ? `<br><small>${esc(m.void_reason)}</small>` : ''}</td>
      <td>${m.status === '有效' ? vlink(m.voucher_no) : ''}</td>
      <td>${m.status === '有效' && !m.voucher_no ? `<button class="small danger mUndo" data-id="${m.id}" data-k="${m.kind}">取消</button>` : ''}</td></tr>`).join('');
    modal(`暫收　${s.rcv_no}`, `<div class="kv">
        <div><span>入帳日</span>${rocShow(s.rcv_date)}</div><div><span>來源</span>${esc(SRC[s.src] || '')}</div><div><span>繳款人</span>${esc(s.payer)}</div>
        <div><span>比對鍵</span><span class="mono">${esc(s.match_key || s.ref_no)}</span></div><div><span>金額</span><b>${num(s.amount)}</b></div><div><span>餘額</span><b class="money">${num(s.balance)}</b></div>
        <div><span>狀態</span>${tag(s.status)}</div><div><span>立暫收傳票</span>${s.in_voucher ? vlink(s.in_voucher) : s.status === '作廢' ? '' : '<small>待開立</small>'}</div>
        ${s.src === '3' ? `<div><span>信用卡</span>${esc(s.acquirer || '')} ${s.card_last4 ? `末四碼 ${esc(s.card_last4)}` : ''}${s.settle_no ? `<br><small>撥款 ${esc(s.settle_no)}</small>` : '<br><small>未撥款</small>'}</div>` : ''}
        ${s.match_note && s.balance ? `<div style="grid-column:1/-1"><span>比對結果</span><span class="warn">${esc(s.match_note)}</span></div>` : ''}
        ${s.void_reason ? `<div style="grid-column:1/-1"><span>作廢原因</span>${esc(s.void_reason)}</div>` : ''}</div>
      ${ms ? `<div class="wrap"><table class="t"><thead><tr><th>類別</th><th>日期</th><th>保單／退款單</th><th class="n">金額</th><th>差額</th><th>狀態</th><th>傳票</th><th></th></tr></thead><tbody>${ms}</tbody></table></div>` : ''}
      ${live && s.status !== '溢收待退' ? `<h3 class="sec">沖銷</h3>
        <div class="bar"><label>帳款 <input id="mKw" value="${esc(s.match_key || s.ref_no || '')}" placeholder="保單號碼／被保險人／報價單號" style="width:220px"></label>
          <button type="button" id="mFind">查詢未收帳款</button><label>沖銷日 <input id="mDate" class="d7" maxlength="7" inputmode="numeric" value="${roc(today)}"></label></div>
        <div id="mLed"></div>` : ''}
      ${s.status === '溢收待退' && s.balance > 0 ? `<h3 class="sec">退款</h3><div class="form">
          <label class="r" for="fAmt">退款金額</label><input id="fAmt" inputmode="numeric" value="${s.balance}">
          <label class="r" for="fPayee">受款人</label><input id="fPayee" maxlength="60" value="${esc(s.payer)}">
          <label class="r">退款方式</label><div class="radios"><label><input type="radio" name="fCond" value="3" checked> 匯款</label><label><input type="radio" name="fCond" value="1"> 現金</label><label><input type="radio" name="fCond" value="4"> 刷退</label></div>
          <label class="r f3" for="fBank">受款銀行代碼</label><input class="f3" id="fBank" maxlength="7" inputmode="numeric">
          <label class="r f3" for="fAcct">受款帳號</label><input class="f3" id="fAcct" maxlength="20" inputmode="numeric">
          <label class="r" for="fDate">退款日</label><input id="fDate" class="d7" maxlength="7" inputmode="numeric" value="${roc(today)}">
          <label class="r" for="fMemo">備註</label><input id="fMemo" maxlength="100"></div>
        <div class="form-actions"><button type="button" id="fGo" class="primary">確認退款</button></div>` : ''}
      <div class="sp-actions">
        ${live && s.status !== '溢收待退' ? '<button type="button" id="aOver">轉溢收待退</button>' : ''}
        ${s.status === '溢收待退' ? '<button type="button" id="aClear">取消溢收待退（改回沖銷）</button>' : ''}
        ${['待人工', '未沖銷'].includes(s.status) && !s.matched_amt && !s.refund_amt && !s.in_voucher && !s.settle_id ? '<button type="button" id="aVoid" class="danger">作廢暫收</button>' : ''}
      </div>`, true);
    const reopen = async () => { await openSusp(id); await loadSusp(); };
    $('mBody').querySelectorAll('.mV').forEach((a) => a.addEventListener('click', (ev) => { ev.preventDefault(); openVoucher(a.dataset.no); }));
    $('mBody').querySelectorAll('.mUndo').forEach((b) => b.addEventListener('click', () => {
      const reason = prompt(b.dataset.k === 'M' ? '取消沖銷：帳款回到未收（佣金回未收費）。請輸入原因：' : '取消退款：刪除銀存支出，暫收回溢收待退。請輸入原因：');
      if (!reason || !reason.trim()) return;
      busy(b, async () => { await post({ op: b.dataset.k === 'M' ? 'suspunmatch' : 'susprefundcancel', id: Number(b.dataset.id), reason }); toast('已取消'); await reopen(); });
    }));
    if ($('aOver')) $('aOver').onclick = (ev) => busy(ev.target, async () => { await post({ op: 'susphold', id, mode: 'over' }); toast('已轉溢收待退'); await reopen(); });
    if ($('aClear')) $('aClear').onclick = (ev) => busy(ev.target, async () => { await post({ op: 'susphold', id, mode: 'clear' }); await reopen(); });
    if ($('aVoid')) $('aVoid').onclick = (ev) => {
      const reason = prompt(`作廢暫收 ${s.rcv_no}\n會一併刪除銀存收入。請輸入原因：`);
      if (!reason || !reason.trim()) return;
      busy(ev.target, async () => { await post({ op: 'suspvoid', id, reason }); toast(`${s.rcv_no} 已作廢`); $('modal').classList.add('hidden'); await loadSusp(); });
    };
    if ($('fGo')) {
      const sync = () => { const c = document.querySelector('input[name=fCond]:checked').value; document.querySelectorAll('.f3').forEach((x) => x.classList.toggle('hidden', c !== '3')); };
      document.querySelectorAll('input[name=fCond]').forEach((x) => x.addEventListener('change', sync));
      $('fGo').onclick = (ev) => busy(ev.target, async () => {
        const d = await post({ op: 'susprefund', susp_id: id, amount: $('fAmt').value.replace(/,/g, ''), payee_name: $('fPayee').value, pay_cond: document.querySelector('input[name=fCond]:checked').value,
          payee_bank: $('fBank').value, payee_account: $('fAcct').value, pay_date: $('fDate').value, memo: $('fMemo').value });
        toast(`已退款，退款單號 ${d.refund_no}`); await reopen();
      });
    }
    if ($('mFind')) {
      let led = [];
      const total = () => [...document.querySelectorAll('.alloc')].reduce((t, x) => t + (Number(x.value.replace(/,/g, '')) || 0), 0);
      const showTotal = () => { const t = total(); $('mTot').innerHTML = `本次沖銷 <b>${num(t)}</b>／暫收餘額 ${num(s.balance)}${t > s.balance ? ' <span class="bad">超過餘額</span>' : t && t < s.balance ? `（沖銷後餘額 ${num(s.balance - t)}）` : ''}`; };
      const find = async () => {
        led = await get('suspledgers', { kw: $('mKw').value.trim() });
        let left = s.balance;
        $('mLed').innerHTML = led.length ? `<div class="wrap"><table class="t"><thead><tr><th>保單號碼</th><th>批單</th><th>被保險人</th><th>出單日</th><th class="n">保費</th><th class="n">已沖</th><th class="n">未收</th><th class="n">本次沖銷</th></tr></thead><tbody>
          ${led.map((l, i) => { const a = Math.max(0, Math.min(l.remain, left)); left -= a; return `<tr><td class="mono">${esc(l.ipolicy1)}</td><td class="mono">${esc(l.iendorse)}</td><td>${esc(l.nassured)}</td><td>${rocShow(l.dplyend)}</td>
            <td class="n">${num(l.mprem_nt)}</td><td class="n">${nz(l.done)}</td><td class="n money">${num(l.remain)}</td><td class="n"><input class="alloc" data-i="${i}" inputmode="numeric" value="${a || ''}"></td></tr>`; }).join('')}
          </tbody></table></div><div class="bar" style="margin-top:8px"><span id="mTot"></span><button type="button" id="mGo" class="primary">確認沖銷</button></div>
          <p class="hint">沖銷金額小於未收＝短收（帳款維持未收，等補繳後再沖）；暫收沖完仍有餘額＝部分沖銷，可再沖其他保單或轉溢收待退。</p>` : empty('查無未收帳款');
        if (!led.length) return;
        document.querySelectorAll('.alloc').forEach((x) => x.addEventListener('input', showTotal));
        showTotal();
        $('mGo').onclick = (ev) => busy(ev.target, async () => {
          const items = [...document.querySelectorAll('.alloc')].map((x) => ({ ledger_id: led[Number(x.dataset.i)].id, amount: Number(x.value.replace(/,/g, '')) || 0 })).filter((x) => x.amount);
          const d = await post({ op: 'suspmatch', susp_id: id, match_date: $('mDate').value, items });
          toast(`已沖銷 ${num(d.matched)} 元，暫收狀態：${d.status}`); await reopen();
        });
      };
      $('mFind').onclick = (ev) => busy(ev.target, find);
      if ($('mKw').value) find().catch((err) => toast(err.message, true));
    }
  }

  // 信用卡撥款
  let cpRows = [];
  async function loadCardPending() {
    cpRows = await get('cardpending');
    $('cpOut').innerHTML = cpRows.length ? `<div class="wrap"><table class="t"><thead><tr><th class="c"><input type="checkbox" id="cpAll"></th><th>收費單號</th><th>入帳日</th><th>繳款人</th><th>收單行</th><th>授權碼</th><th>末四碼</th><th class="n">金額</th><th>立暫收傳票</th></tr></thead><tbody>
      ${cpRows.map((r, i) => `<tr><td class="c">${r.in_voucher ? `<input type="checkbox" class="cpChk" data-i="${i}">` : ''}</td><td class="mono">${esc(r.rcv_no)}</td><td>${rocShow(r.rcv_date)}</td><td>${esc(r.payer)}</td>
        <td>${esc(r.acquirer || '')}</td><td class="mono">${esc(r.auth_code || '')}</td><td class="mono">${esc(r.card_last4 || '')}</td><td class="n money">${num(r.amount)}</td>
        <td class="mono">${r.in_voucher ? esc(r.in_voucher) : '<small class="warn">待開立（先開傳票才能撥款）</small>'}</td></tr>`).join('')}</tbody></table></div>` : empty('沒有待撥款的信用卡暫收');
    const sync = () => { const sel = [...document.querySelectorAll('.cpChk:checked')].map((x) => cpRows[Number(x.dataset.i)]);
      const g = sel.reduce((t, r) => t + r.amount, 0); const fee = Number($('cpFee').value.replace(/,/g, '')) || 0;
      $('cpSel').textContent = sel.length ? `勾選 ${sel.length} 筆，撥款總額 ${num(g)}，實撥 ${num(g - fee)}` : ''; };
    document.querySelectorAll('.cpChk').forEach((x) => x.addEventListener('change', sync));
    $('cpFee').oninput = sync;
    if ($('cpAll')) $('cpAll').onchange = (e) => { document.querySelectorAll('.cpChk').forEach((x) => { x.checked = e.target.checked; }); sync(); };
    sync();
  }
  $('btnCpLoad').onclick = (e) => busy(e.target, loadCardPending);
  $('btnCpGo').onclick = (e) => busy(e.target, async () => {
    const ids = [...document.querySelectorAll('.cpChk:checked')].map((x) => cpRows[Number(x.dataset.i)].id);
    if (!ids.length) throw new Error('請勾選要撥款的信用卡暫收');
    const d = await post({ op: 'cardsettle', ids, settle_date: $('cpDate').value, fee: $('cpFee').value.replace(/,/g, '') || 0, acquirer: $('cpAcq').value });
    toast(`已登錄撥款 ${d.settle_no}，實撥 ${num(d.net)} 元`);
    $('cpFee').value = '0';
    await Promise.all([loadCardPending(), loadSettles(), loadSusp()]);
  });
  async function loadSettles() {
    const rows = await get('cardsettles', { from: $('csFrom').value, to: $('csTo').value });
    $('csOut').innerHTML = rows.length ? `<div class="wrap"><table class="t"><thead><tr><th>撥款單號</th><th>撥款日</th><th>收單行</th><th class="n">筆數</th><th class="n">撥款總額</th><th class="n">手續費</th><th class="n">實撥</th><th>狀態</th><th>傳票</th><th></th></tr></thead><tbody>
      ${rows.map((r) => `<tr${r.status === '作廢' ? ' class="muted"' : ''}><td class="mono">${esc(r.settle_no)}</td><td>${rocShow(r.settle_date)}</td><td>${esc(r.acquirer)}</td><td class="n">${r.cnt}</td>
        <td class="n money">${num(r.gross)}</td><td class="n">${nz(r.fee)}</td><td class="n money">${num(r.net)}</td><td>${tag(r.status)}</td>
        <td class="mono">${r.voucher_no ? `<a href="#" class="csV" data-no="${esc(r.voucher_no)}">${esc(r.voucher_no)}</a>` : r.status === '有效' ? '<small>待開立</small>' : ''}</td>
        <td>${r.status === '有效' && !r.voucher_no ? `<button class="small danger csUndo" data-id="${r.id}" data-no="${esc(r.settle_no)}">取消</button>` : ''}</td></tr>`).join('')}</tbody></table></div>` : empty('查無撥款紀錄');
  }
  $('btnCs').onclick = (e) => busy(e.target, loadSettles);
  $('csOut').addEventListener('click', (e) => {
    const t = e.target;
    if (t.classList.contains('csV')) { e.preventDefault(); return openVoucher(t.dataset.no); }
    if (!t.classList.contains('csUndo')) return;
    const reason = prompt(`取消撥款 ${t.dataset.no}\n會刪除銀存收入，信用卡暫收回到待撥款。請輸入原因：`);
    if (!reason || !reason.trim()) return;
    busy(t, async () => { await post({ op: 'cardunsettle', id: Number(t.dataset.id), reason }); toast(`${t.dataset.no} 已取消`); await Promise.all([loadCardPending(), loadSettles()]); });
  });

  // ═════════ 銀存管理 ═════════
  const ADJ = { INT: '利息收入', FEE: '銀行手續費', XFER: '帳戶間轉帳', OIN: '其他收入', OOUT: '其他支出' };
  let bkAccts = []; let bkRows = []; let bsRows = [];
  const bkCode = () => $('bkAcct').value;
  const rocP5 = (iso) => roc(iso).slice(0, 5);
  async function loadBankAccts(keep) {
    bkAccts = await get('bankaccts');
    const cur = keep || bkCode();
    $('bkAcct').innerHTML = bkAccts.map((a) => `<option value="${esc(a.bank_code)}"${a.active ? '' : ' disabled'}>${esc(a.bank_code)} ${esc(a.bank_name)}${a.is_default ? '（預設收費）' : ''}${a.active ? '' : '（停用）'}</option>`).join('');
    if (cur && bkAccts.some((a) => a.bank_code === cur)) $('bkAcct').value = cur;
  }
  function initBank() {
    $('bkFrom').value = roc(monthStart); $('bkTo').value = roc(today);
    const pm = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).toISOString().slice(0, 10);
    $('rcPeriod').value = rocP5(pm);
    $('ckPeriod').value = rocP5(pm);
    loadBankAccts().then(loadBank).catch((e) => toast(e.message, true));
  }
  async function loadBank() {
    await Promise.all([loadLedger(), loadStmt(), loadReconHist()]);
  }
  async function loadLedger() {
    const d = await get('bankledger', { bank_code: bkCode(), from: $('bkFrom').value, to: $('bkTo').value });
    bkRows = d.rows;
    const a = d.account;
    const dep = bkRows.filter((r) => r.dc === 'D').reduce((t, r) => t + r.amount, 0);
    const wd = bkRows.filter((r) => r.dc === 'C').reduce((t, r) => t + r.amount, 0);
    $('bkSum').innerHTML = `<div class="card"><small>帳號</small><b class="mono" style="font-size:15px">${esc(maskAcct(a.account_no))}</b></div>
      <div class="card"><small>期初（區間前）</small><b>${num(d.opening)}</b></div><div class="card"><small>存入</small><b>${num(dep)}</b></div>
      <div class="card"><small>提出</small><b>${num(wd)}</b></div><div class="card"><small>帳上餘額</small><b>${num(d.closing)}</b></div>
      <div class="card"><small>未勾稽</small><b>${num(bkRows.filter((r) => !r.stmt_id).length)} 筆</b></div>`;
    $('bkLed').innerHTML = bkRows.length ? `<div class="wrap"><table class="t"><thead><tr><th>日期</th><th>來源</th><th>摘要</th><th>單號</th><th class="n">存入</th><th class="n">提出</th><th class="n">餘額</th><th>傳票</th><th>對帳單</th><th></th></tr></thead><tbody>
      ${bkRows.map((r) => `<tr><td>${rocShow(r.txn_date)}</td><td>${esc(r.src_label)}</td><td>${esc(r.summary)}</td><td class="mono">${esc(r.ref_no)}</td>
        <td class="n">${r.dc === 'D' ? num(r.amount) : ''}</td><td class="n">${r.dc === 'C' ? num(r.amount) : ''}</td><td class="n money">${num(r.balance)}</td>
        <td class="mono">${r.voucher_no ? `<a href="#" class="bkV" data-no="${esc(r.voucher_no)}">${esc(r.voucher_no)}</a>` : '<small>待開立</small>'}</td>
        <td>${r.stmt_id ? `✓ <small>${rocShow(r.stmt_date)}</small>` : ''}</td>
        <td>${ADJ[r.src_type] && !r.voucher_no && !r.stmt_id ? `<button class="small danger bkDel" data-no="${esc(r.ref_no)}">刪除</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div>` : empty('區間內沒有銀存異動');
  }
  $('btnBk').onclick = (e) => busy(e.target, loadBank);
  $('bkAcct').onchange = () => loadBank().catch((e) => toast(e.message, true));
  $('btnBkCsv').onclick = () => csv(`銀存明細_${bkCode()}_${roc(today)}.csv`, [['日期', '來源', '摘要', '單號', '存入', '提出', '餘額', '傳票', '勾稽對帳單日'],
    ...bkRows.map((r) => [roc(r.txn_date), r.src_label, r.summary, r.ref_no, r.dc === 'D' ? r.amount : '', r.dc === 'C' ? r.amount : '', r.balance, r.voucher_no || '', r.stmt_date ? roc(r.stmt_date) : ''])]);
  $('bkLed').addEventListener('click', (e) => {
    const t = e.target;
    if (t.classList.contains('bkV')) { e.preventDefault(); return openVoucher(t.dataset.no); }
    if (!t.classList.contains('bkDel')) return;
    if (!confirm(`刪除銀存異動 ${t.dataset.no}？`)) return;
    busy(t, async () => { await post({ op: 'bankadjcancel', ref_no: t.dataset.no }); toast('已刪除'); await loadLedger(); });
  });

  /** 其他異動（可由對帳單列帶入） */
  function openAdj(stmt) {
    const others = bkAccts.filter((a) => a.active && a.bank_code !== bkCode());
    const kind0 = stmt ? (stmt.dc === 'D' ? 'INT' : 'FEE') : 'INT';
    modal(`其他異動　${bkCode()}`, `<div class="form">
        <label class="r" for="ajKind">類別</label><select id="ajKind">${Object.entries(ADJ).map(([k, v]) => `<option value="${k}"${k === kind0 ? ' selected' : ''}>${v}</option>`).join('')}</select>
        <label class="r" for="ajDate">日期</label><input id="ajDate" class="d7" maxlength="7" inputmode="numeric" value="${stmt ? roc(stmt.txn_date) : roc(today)}">
        <label class="r" for="ajAmt">金額</label><input id="ajAmt" inputmode="numeric" value="${stmt ? stmt.amount : ''}">
        <label class="r aj-x" for="ajTo">轉入帳戶</label><select id="ajTo" class="aj-x">${others.map((a) => `<option value="${esc(a.bank_code)}">${esc(a.bank_code)} ${esc(a.bank_name)}</option>`).join('')}</select>
        <label class="r aj-o" for="ajContra">對方科目</label><input id="ajContra" class="aj-o" maxlength="10" placeholder="空白＝預設">
        <label class="r" for="ajSum">摘要</label><input id="ajSum" maxlength="80" value="${stmt ? esc(stmt.summary) : ''}"></div>
      <p class="hint">利息收入 → 借 銀行存款／貸 利息收入 4401；銀行手續費 → 借 手續費支出 6122／貸 銀行存款；帳戶間轉帳 → 兩個帳戶各一筆；其他收入預設 4501、其他支出預設 5501，可改對方科目（不可用有子帳的科目）。${stmt ? '<br>登錄後自動與這列對帳單勾稽。' : ''}</p>
      <div class="form-actions"><button type="button" id="ajGo" class="primary">登錄</button></div>`);
    const sync = () => { const k = $('ajKind').value;
      document.querySelectorAll('.aj-x').forEach((x) => x.classList.toggle('hidden', k !== 'XFER'));
      document.querySelectorAll('.aj-o').forEach((x) => x.classList.toggle('hidden', k === 'XFER')); };
    $('ajKind').onchange = sync; sync();
    $('ajGo').onclick = (ev) => busy(ev.target, async () => {
      const d = await post({ op: 'bankadj', bank_code: bkCode(), kind: $('ajKind').value, txn_date: $('ajDate').value, amount: $('ajAmt').value.replace(/,/g, ''),
        to_bank: $('ajTo').value, contra_code: $('ajContra').value, summary: $('ajSum').value, stmt_id: stmt ? stmt.id : null });
      $('modal').classList.add('hidden'); toast(`已登錄 ${d.ref_no}`); await loadBank();
    });
  }
  $('btnBkAdj').onclick = () => openAdj(null);

  // 帳戶維護
  $('btnBkAcct').onclick = () => {
    const form = (a) => `<div class="form">
        <label class="r" for="baCode">帳戶代號</label><input id="baCode" maxlength="8" value="${esc(a.bank_code || '')}"${a.bank_code ? ' disabled' : ''} placeholder="例 B002">
        <label class="r" for="baName">銀行／分行</label><input id="baName" maxlength="40" value="${esc(a.bank_name || '')}">
        <label class="r" for="baNo">帳號</label><input id="baNo" maxlength="20" inputmode="numeric" value="${esc(a.account_no || '')}">
        <label class="r" for="baGl">對應科目</label><input id="baGl" maxlength="10" value="${esc(a.account_code || '1113')}">
        <label class="r" for="baPur">用途</label><select id="baPur">${['收款', '付款', '專戶', '一般'].map((x) => `<option${x === (a.purpose || '一般') ? ' selected' : ''}>${x}</option>`).join('')}</select>
        <label class="r" for="baOd">期初日</label><input id="baOd" class="d7" maxlength="7" inputmode="numeric" value="${a.opening_date ? roc(a.opening_date) : ''}">
        <label class="r" for="baOb">期初餘額</label><input id="baOb" inputmode="numeric" value="${a.opening_balance || 0}">
        <label class="r">設定</label><div class="radios"><label><input type="checkbox" id="baDef"${a.is_default ? ' checked' : ''}> 預設收費帳戶</label><label><input type="checkbox" id="baAct"${a.active === false ? '' : ' checked'}> 使用中</label></div>
        <label class="r" for="baNote">備註</label><input id="baNote" maxlength="100" value="${esc(a.note || '')}"></div>
      <p class="hint">期初餘額＝期初日開始前的銀行餘額（例如開帳傳票記入銀行存款的金額），月結會比對「銀存帳＝總帳」。已有確認的調節表後不能再改期初。</p>
      <div class="form-actions"><button type="button" id="baBack">回清單</button><button type="button" id="baGo" class="primary">儲存</button></div>`;
    const listView = () => {
      $('mTitle').textContent = '銀行帳戶維護';
      $('mBody').innerHTML = `<div class="wrap"><table class="t"><thead><tr><th>代號</th><th>銀行／分行</th><th>帳號</th><th>科目</th><th>用途</th><th>期初日</th><th class="n">期初餘額</th><th>狀態</th><th></th></tr></thead><tbody>
        ${bkAccts.map((a, i) => `<tr${a.active ? '' : ' class="muted"'}><td class="mono">${esc(a.bank_code)}</td><td>${esc(a.bank_name)}${a.is_default ? ' <span class="tag 有效">預設收費</span>' : ''}</td><td class="mono">${esc(maskAcct(a.account_no))}</td>
          <td>${esc(a.account_code)} ${esc(a.account_name || '')}</td><td>${esc(a.purpose)}</td><td>${a.opening_date ? rocShow(a.opening_date) : ''}</td><td class="n">${num(a.opening_balance)}</td>
          <td>${a.active ? '使用中' : '停用'}</td><td><button class="small baEdit" data-i="${i}">修改</button></td></tr>`).join('')}</tbody></table></div>
        <div class="form-actions"><button type="button" id="baNew" class="primary">新增帳戶</button></div>`;
      $('mBody').querySelectorAll('.baEdit').forEach((b) => b.addEventListener('click', () => editView(bkAccts[Number(b.dataset.i)])));
      $('baNew').onclick = () => editView({});
    };
    const editView = (a) => {
      $('mTitle').textContent = a.bank_code ? `修改帳戶　${a.bank_code}` : '新增帳戶';
      $('mBody').innerHTML = form(a);
      $('baBack').onclick = listView;
      $('baGo').onclick = (ev) => busy(ev.target, async () => {
        await post({ op: 'bankacct', isNew: !a.bank_code, bank_code: $('baCode').value, bank_name: $('baName').value, account_no: $('baNo').value, account_code: $('baGl').value,
          purpose: $('baPur').value, opening_date: $('baOd').value, opening_balance: $('baOb').value, is_default: $('baDef').checked, active: $('baAct').checked, note: $('baNote').value });
        toast('已儲存'); await loadBankAccts(a.bank_code || $('baCode').value.toUpperCase()); listView(); await loadBank();
      });
    };
    modal('銀行帳戶維護', '', true);
    listView();
  };

  // 對帳單
  async function loadStmt() {
    bsRows = await get('stmtlist', { bank_code: bkCode(), from: $('bkFrom').value, to: $('bkTo').value, status: $('stStatus').value });
    $('stOut').innerHTML = bsRows.length ? `<div class="wrap"><table class="t"><thead><tr><th>交易日</th><th>摘要</th><th>備註</th><th class="n">存入</th><th class="n">提出</th><th class="n">餘額</th><th>狀態</th><th>勾稽的銀存明細</th><th></th></tr></thead><tbody>
      ${bsRows.map((s, i) => `<tr${s.status === '忽略' ? ' class="muted"' : ''}><td>${rocShow(s.txn_date)}</td><td>${esc(s.summary)}</td><td class="mono">${esc(s.ref)}</td>
        <td class="n">${s.dc === 'D' ? num(s.amount) : ''}</td><td class="n">${s.dc === 'C' ? num(s.amount) : ''}</td><td class="n">${s.balance === null ? '' : num(s.balance)}</td>
        <td>${tag(s.status)}${s.ignore_reason ? `<br><small>${esc(s.ignore_reason)}</small>` : ''}${s.dup ? '<br><small class="ngv">可能重複匯入</small>' : ''}${s.bal_break ? '<br><small class="warn">餘額不連續</small>' : ''}</td>
        <td>${s.txns.map((t) => `<small class="mono">${esc(t.ref_no || t.id)}</small> <small>${num(t.amount)}</small>`).join('<br>')}</td>
        <td>${s.status === '未勾稽' ? `<button class="small primary stLink" data-i="${i}">勾稽</button> ${s.dc === 'D' ? `<button class="small stSusp" data-i="${i}">立暫收</button> ` : ''}<button class="small stNote" data-i="${i}">票據兌現</button> <button class="small stAdj" data-i="${i}">其他異動</button> <button class="small stIgn" data-i="${i}">忽略</button> <button class="small danger stDel" data-i="${i}">刪除</button>`
          : `<button class="small danger stUn" data-i="${i}">取消</button>${s.status === '忽略' ? ` <button class="small danger stDel" data-i="${i}">刪除</button>` : ''}`}</td></tr>`).join('')}</tbody></table></div>` : empty('查無對帳單資料');
    const nd = bsRows.filter((x) => x.dup).length; const nb = bsRows.filter((x) => x.bal_break).length;
    if (nd || nb) $('stOut').insertAdjacentHTML('afterbegin', `<p class="warn">${nd ? `有 ${nd} 列可能是重複匯入（同日、同金額、同摘要的列已存在）。` : ''}${nb ? `有 ${nb} 列餘額不連續（前一列餘額 ± 本列金額 ≠ 本列餘額），請核對對帳單是否漏列或餘額欄有誤。` : ''}</p>`);
  }
  $('btnSt').onclick = (e) => busy(e.target, loadStmt);
  $('stStatus').onchange = () => loadStmt().catch((e) => toast(e.message, true));
  $('btnStDup').onclick = (e) => {
    const n = bsRows.filter((x) => x.dup).length;
    if (!confirm(`刪除查詢區間內「可能重複匯入」的未勾稽對帳單列${n ? `（目前畫面 ${n} 列）` : ''}？`)) return;
    busy(e.target, async () => {
      const d = await post({ op: 'stmtdelete', bank_code: bkCode(), dup: true, from: $('bkFrom').value, to: $('bkTo').value });
      toast(`已刪除 ${d.deleted} 列`); await loadStmt();
    });
  };
  $('btnStAuto').onclick = (e) => busy(e.target, async () => {
    const d = await post({ op: 'stmtauto', bank_code: bkCode(), from: $('bkFrom').value, to: $('bkTo').value, days: $('stDays').value });
    toast(`檢查 ${d.checked} 列，自動勾稽 ${d.linked} 列`); await loadBank();
  });
  const FMT_LABEL = { skip: '略過前幾行（標題）', date: '日期欄', summary: '摘要欄', dep: '存入欄', wd: '提出欄', amt: '金額欄（正存負提，用這欄就不填存入／提出）', bal: '餘額欄', ref: '備註欄（虛擬帳號、帳號）' };
  $('btnStFmt').onclick = () => {
    const a = bkAccts.find((x) => x.bank_code === bkCode()) || {};
    const f = a.stmt_format || {};
    modal(`對帳單欄位設定　${bkCode()}`, `<p class="hint">填欄位是第幾欄（從 1 起算，0＝沒有這欄）。各銀行網銀匯出的格式不同，每個帳戶各自設定一次。</p><div class="form">
      ${Object.entries(FMT_LABEL).map(([k, v]) => `<label class="r" for="fm_${k}">${v}</label><input id="fm_${k}" inputmode="numeric" style="width:70px" value="${f[k] ?? ''}">`).join('')}</div>
      <div class="form-actions"><button type="button" id="fmGo" class="primary">儲存</button></div>`);
    $('fmGo').onclick = (ev) => busy(ev.target, async () => {
      const fmt = Object.fromEntries(Object.keys(FMT_LABEL).map((k) => [k, $(`fm_${k}`).value || 0]));
      await post({ op: 'bankfmt', bank_code: bkCode(), fmt });
      $('modal').classList.add('hidden'); toast('已儲存欄位設定'); await loadBankAccts(bkCode());
    });
  };
  $('btnStImp').onclick = () => {
    const a = bkAccts.find((x) => x.bank_code === bkCode()) || {};
    const f = a.stmt_format || {};
    const cols = ['date', 'summary', 'dep', 'wd', 'amt', 'bal', 'ref'].filter((k) => Number(f[k])).sort((x, y) => f[x] - f[y]).map((k) => `第 ${f[k]} 欄 ${FMT_LABEL[k].replace(/（.*/, '')}`).join('、');
    modal(`匯入對帳單　${bkCode()}`, `<p class="hint">從網銀匯出的 CSV 或 Excel 全選複製後貼上。目前欄位設定：${esc(cols)}；略過前 ${Number(f.skip) || 0} 行。格式不同請先按「欄位設定」。重複匯入同一份會自動略過已匯入的列。</p>
      <textarea id="stText" rows="12" style="width:100%;font-family:Consolas,monospace"></textarea>
      <div class="form-actions"><button type="button" id="stGo" class="primary">匯入</button></div>`, true);
    $('stGo').onclick = (ev) => busy(ev.target, async () => {
      const d = await post({ op: 'stmtimport', bank_code: bkCode(), text: $('stText').value });
      $('modal').classList.add('hidden'); toast(`已匯入 ${d.added} 列${d.skipped ? `，略過重複 ${d.skipped} 列` : ''}${d.rebalanced ? `（其中 ${d.rebalanced} 列更新餘額）` : ''}`); await loadStmt();
    });
  };
  $('stOut').addEventListener('click', (e) => {
    const t = e.target;
    if (!t.dataset.i) return;
    const s = bsRows[Number(t.dataset.i)];
    if (t.classList.contains('stAdj')) return openAdj(s);
    if (t.classList.contains('stNote')) {
      return busy(t, async () => {
        const c = await get('notecand', { stmt_id: s.id });
        modal(`票據兌現　${rocShow(s.txn_date)}　${s.dc === 'D' ? '存入' : '提出'} ${num(s.amount)}`, c.rows.length ? `<p class="hint">${c.kind === 'R' ? '同金額、未兌現的應收票據' : '這個帳戶同金額、未兌現的應付票據'}；選一張登錄兌現（兌現日＝對帳單日），並與這列勾稽。</p>
          <div class="wrap"><table class="t"><thead><tr><th></th><th>單號</th><th>票號</th><th>${c.kind === 'R' ? '發票人' : '受款人'}</th><th>${c.kind === 'R' ? '到期日' : '開票日'}</th><th class="n">金額</th></tr></thead><tbody>
          ${c.rows.map((x, j) => `<tr><td class="c"><input type="radio" name="ncPick" value="${j}"${j ? '' : ' checked'}></td><td class="mono">${esc(x.note_no)}</td><td class="mono">${esc(x.check_no)}</td>
            <td>${esc(c.kind === 'R' ? x.drawer : x.payee)}</td><td>${rocShow(c.kind === 'R' ? x.due_date : x.issue_date)}</td><td class="n money">${num(x.amount)}</td></tr>`).join('')}</tbody></table></div>
          <div class="form-actions"><button type="button" id="ncGo" class="primary">兌現並勾稽</button></div>` : empty('沒有同金額、未兌現的票據'), true);
        if (!c.rows.length) return;
        $('ncGo').onclick = (ev) => busy(ev.target, async () => {
          const x = c.rows[Number(document.querySelector('input[name=ncPick]:checked').value)];
          await post({ op: 'noteclear', kind: c.kind, id: x.id, clear_date: roc(s.txn_date), stmt_id: s.id });
          $('modal').classList.add('hidden'); toast(`${x.check_no} 已兌現並勾稽`); await loadBank();
        });
      });
    }
    if (t.classList.contains('stDel')) {
      if (!confirm(`刪除這列對帳單？\n${rocShow(s.txn_date)} ${s.summary} ${num(s.amount)}`)) return;
      return busy(t, async () => { await post({ op: 'stmtdelete', bank_code: bkCode(), ids: [s.id] }); toast('已刪除'); await loadStmt(); });
    }
    if (t.classList.contains('stIgn')) {
      const reason = prompt('忽略這列對帳單（不需入帳，例如銀行當日沖回）。請輸入原因：');
      if (!reason || !reason.trim()) return;
      return busy(t, async () => { await post({ op: 'stmtignore', id: s.id, reason }); await loadStmt(); });
    }
    if (t.classList.contains('stUn')) {
      if (!confirm('取消這列對帳單的勾稽／忽略？')) return;
      return busy(t, async () => { await post({ op: 'stmtunlink', id: s.id }); await loadBank(); });
    }
    if (t.classList.contains('stSusp')) {
      const payer = prompt(`以這列存入 ${num(s.amount)} 元立暫收（匯款），並勾稽。\n繳款人：`, s.summary);
      if (payer === null) return;
      return busy(t, async () => {
        const d = await post({ op: 'stmtsusp', id: s.id, payer });
        toast(`已立暫收 ${d.rcv_no}；${d.matched ? `已自動沖銷 ${(d.policies || []).join('、')}` : `列待人工：${d.note || ''}`}`, !d.matched); await loadBank();
      });
    }
    if (t.classList.contains('stLink')) {
      const from = new Date(Date.parse(s.txn_date) - 15 * 86400000).toISOString().slice(0, 10);
      const to = new Date(Date.parse(s.txn_date) + 15 * 86400000).toISOString().slice(0, 10);
      busy(t, async () => {
        const txns = await get('banktxnopen', { bank_code: bkCode(), from: roc(from), to: roc(to > today ? today : to), dc: s.dc });
        modal(`勾稽對帳單　${rocShow(s.txn_date)}　${s.dc === 'D' ? '存入' : '提出'} ${num(s.amount)}`, `<p class="hint">${esc(s.summary)} ${esc(s.ref)}。勾選的銀存明細合計需等於對帳單金額（可多筆對一列，例如銀行把幾筆合併入帳）。只列前後 15 天、同方向、未勾稽的明細。</p>
          ${txns.length ? `<div class="wrap"><table class="t"><thead><tr><th></th><th>日期</th><th>來源</th><th>摘要</th><th>單號</th><th class="n">金額</th></tr></thead><tbody>
            ${txns.map((x, i) => `<tr><td class="c"><input type="checkbox" class="lkChk" data-i="${i}"${x.amount === s.amount ? '' : ''}></td><td>${rocShow(x.txn_date)}</td><td>${esc(x.src_label)}</td><td>${esc(x.summary)}</td><td class="mono">${esc(x.ref_no)}</td><td class="n money">${num(x.amount)}</td></tr>`).join('')}
            </tbody></table></div><div class="bar" style="margin-top:8px"><span id="lkTot"></span><button type="button" id="lkGo" class="primary">勾稽</button></div>` : empty('前後 15 天沒有可勾稽的銀存明細；可用「立暫收」或「其他異動」登錄')}`, true);
        if (!txns.length) return;
        const sync = () => { const sum = [...document.querySelectorAll('.lkChk:checked')].reduce((a, x) => a + txns[Number(x.dataset.i)].amount, 0);
          $('lkTot').innerHTML = `勾選合計 <b>${num(sum)}</b>／對帳單 ${num(s.amount)}${sum && sum !== s.amount ? ' <span class="bad">不相符</span>' : ''}`; };
        document.querySelectorAll('.lkChk').forEach((x) => x.addEventListener('change', sync)); sync();
        $('lkGo').onclick = (ev) => busy(ev.target, async () => {
          await post({ op: 'stmtlink', id: s.id, txn_ids: [...document.querySelectorAll('.lkChk:checked')].map((x) => txns[Number(x.dataset.i)].id) });
          $('modal').classList.add('hidden'); toast('已勾稽'); await loadBank();
        });
      });
    }
  });

  // 餘額調節表
  const rcRow = (label, v, cls = '') => `<tr class="${cls}"><td class="lbl">${label}</td><td class="n money">${v === null ? '—' : num(v)}</td></tr>`;
  const rcItems = (list, f) => list.map((x) => `<tr class="item"><td>${rocShow(x.txn_date)} ${esc(x.summary)} <span class="mono">${esc(x[f] || '')}</span>${x.dup ? ' <small class="ngv">可能重複匯入</small>' : ''}</td><td class="n">${num(x.amount)}</td></tr>`).join('');
  async function calcRecon() {
    const r = await get('recon', { bank_code: bkCode(), period: $('rcPeriod').value, stmt_balance: $('rcBal').value.replace(/,/g, '') });
    $('rcOut').innerHTML = `<div class="fs-grid"><div><h4>公司帳</h4><table class="t recon"><tbody>
        ${rcRow(`帳上餘額（${rocShow(r.end_date)}）`, r.book_balance)}
        ${rcRow('加：銀行已收、公司未記', r.bank_d)}${rcItems(r.items.bankD, 'ref')}
        ${rcRow('減：銀行已付、公司未記', r.bank_c)}${rcItems(r.items.bankC, 'ref')}
        ${rcRow('調整後餘額', r.adj_book, 'tot')}</tbody></table></div>
      <div><h4>銀行對帳單</h4><table class="t recon"><tbody>
        ${rcRow(`對帳單餘額${r.stmt_last_date ? `（對帳單最後一筆 ${rocShow(r.stmt_last_date)}）` : ''}`, r.stmt_balance)}
        ${rcRow('加：在途存款（公司已記、銀行未入）', r.in_transit)}${rcItems(r.items.inTransit, 'ref_no')}
        ${rcRow('減：未兌現支出（公司已記、銀行未扣）', r.outstanding)}${rcItems(r.items.outstanding, 'ref_no')}
        ${rcRow('調整後餘額', r.adj_bank, 'tot')}</tbody></table></div></div>
      <p>${r.diff === null ? '<span class="warn">對帳單沒有餘額，請輸入對帳單月底餘額</span>' : r.diff === 0 ? '<b style="color:var(--ok)">✓ 兩邊調整後餘額相符，可以確認</b>' : `<span class="bad">差額 ${num(r.diff)} 元：請檢查未勾稽的對帳單與銀存明細</span>`}</p>`;
    return r;
  }
  $('btnRc').onclick = (e) => busy(e.target, calcRecon);
  $('btnRcOk').onclick = (e) => busy(e.target, async () => {
    await post({ op: 'reconconfirm', bank_code: bkCode(), period: $('rcPeriod').value, stmt_balance: $('rcBal').value.replace(/,/g, '') });
    toast('已確認調節表'); await Promise.all([calcRecon(), loadReconHist()]);
  });
  async function loadReconHist() {
    const rows = await get('reconlist', { bank_code: bkCode() });
    $('rcHist').innerHTML = rows.length ? `<h4>已確認的調節表</h4><div class="wrap"><table class="t"><thead><tr><th>月份</th><th class="n">帳上餘額</th><th class="n">銀行已收未記</th><th class="n">銀行已付未記</th><th class="n">對帳單餘額</th><th class="n">在途存款</th><th class="n">未兌現支出</th><th class="n">調整後餘額</th><th>確認人／時間</th><th></th></tr></thead><tbody>
      ${rows.map((r, i) => `<tr><td>${esc(rocP5(`${r.period}-01`))}</td><td class="n">${num(r.book_balance)}</td><td class="n">${nz(r.bank_d)}</td><td class="n">${nz(r.bank_c)}</td><td class="n">${num(r.stmt_balance)}</td>
        <td class="n">${nz(r.in_transit)}</td><td class="n">${nz(r.outstanding)}</td><td class="n money">${num(r.adj_balance)}</td><td>${esc(r.confirmed_by)} <small>${esc(String(r.confirmed_at).slice(0, 16).replace('T', ' '))}</small></td>
        <td>${i === 0 ? `<button class="small danger rcUn" data-p="${esc(r.period)}">取消確認</button>` : ''}</td></tr>`).join('')}</tbody></table></div>` : '';
    $('rcHist').querySelectorAll('.rcUn').forEach((b) => b.addEventListener('click', () => {
      if (!confirm(`取消 ${rocP5(`${b.dataset.p}-01`)} 的調節表確認？取消後該月對帳單才能再修改勾稽。`)) return;
      busy(b, async () => { await post({ op: 'reconcancel', bank_code: bkCode(), period: rocP5(`${b.dataset.p}-01`) }); await loadReconHist(); });
    }));
  }

  // 月結核對報表
  let bkCkData = null;
  const bkOkMark = (ok) => (ok ? '<span class="okv">✓ 相符</span>' : '<span class="ngv">✗ 不符</span>');
  const bkSigned = (v) => (v < 0 ? `(${num(-v)})` : num(v || 0));
  function bkCkHtml(d) {
    const p5 = rocP5(d.start);
    const acctTbl = (m, credit) => {
      const show = (v) => num((credit ? -v : v) || 0);
      return `<table class="t recon"><tbody>
        <tr><td class="lbl">期初餘額（${rocShow(d.start)} 前）</td><td></td><td class="n money">${show(m.opening)}</td></tr>
        ${m.rows.map((r) => `<tr class="item"><td>${esc(r.label)}</td><td class="n">${r.dr ? `借 ${num(r.dr)}` : ''}</td><td class="n">${r.cr ? `貸 ${num(r.cr)}` : ''}</td></tr>`).join('') || '<tr class="item"><td colspan="3">本月無異動</td></tr>'}
        <tr><td class="lbl">本月合計</td><td class="n">借 ${num(m.dr)}</td><td class="n">貸 ${num(m.cr)}</td></tr>
        <tr class="tot"><td>期末餘額（${rocShow(d.end)}）${credit ? '（貸方）' : ''}</td><td></td><td class="n money">${show(m.closing)}</td></tr></tbody></table>`;
    };
    const one = (r) => `<table class="t recon"><tbody>
      <tr><td class="lbl">總帳 ${esc(r.code)} ${esc(r.name)} 期末</td><td class="n money">${num(r.gl)}</td></tr>
      <tr><td class="lbl">銀存帳期末（${esc(r.accounts.join('、'))}，含期初餘額）</td><td class="n money">${num(r.book)}</td></tr>
      <tr class="tot"><td>差額（總帳 − 銀存帳）</td><td class="n money">${bkSigned(r.diff)}</td></tr>
      <tr class="item"><td>① 減：帳戶期初餘額設定（銀存帳有、總帳由開帳等傳票記錄）</td><td class="n">${bkSigned(-r.opening)}</td></tr>
      <tr class="item"><td>② 加：總帳有、未登錄銀存的分錄（開帳、人工傳票等）</td><td class="n">${bkSigned(r.unlinked_total)}</td></tr>
      <tr class="item"><td>③ 減：銀存有、未入總帳的明細（未開傳票、未過帳）</td><td class="n">${bkSigned(-r.not_gl_total)}</td></tr>
      <tr class="item"><td>④ 加：傳票金額與銀存明細不符</td><td class="n">${bkSigned(r.mismatch_total)}</td></tr>
      ${r.pre_opening_total ? `<tr class="item"><td>⑤ 加：帳戶期初日前已入總帳的銀存明細（已含在期初餘額）</td><td class="n">${bkSigned(r.pre_opening_total)}</td></tr>` : ''}
      <tr class="tot"><td>未能解釋的差額</td><td class="n money">${r.residual === 0 ? '0 ✓' : `<span class="ngv">${bkSigned(r.residual)}</span>`}</td></tr></tbody></table>
      ${r.unlinked.length ? `<p><b>② 明細</b></p><table class="t"><thead><tr><th>傳票日</th><th>傳票號碼</th><th>類別</th><th>摘要</th><th class="n">金額</th></tr></thead><tbody>
        ${r.unlinked.map((x) => `<tr><td>${rocShow(x.vdate)}</td><td class="mono">${esc(x.voucher_no)}</td><td>${esc(x.label)}</td><td>${esc(x.summary)}</td><td class="n">${bkSigned(x.amount)}</td></tr>`).join('')}</tbody></table>` : ''}
      ${r.not_gl.length ? `<p><b>③ 明細</b></p><table class="t"><thead><tr><th>日期</th><th>帳戶</th><th>單號</th><th>摘要</th><th class="n">存入</th><th class="n">提出</th><th>原因</th></tr></thead><tbody>
        ${r.not_gl.map((x) => `<tr><td>${rocShow(x.txn_date)}</td><td>${esc(x.bank_code)}</td><td class="mono">${esc(x.ref_no)}</td><td>${esc(x.summary)}</td><td class="n">${x.dc === 'D' ? num(x.amount) : ''}</td><td class="n">${x.dc === 'C' ? num(x.amount) : ''}</td><td>${esc(x.reason)}</td></tr>`).join('')}</tbody></table>` : ''}
      ${r.mismatch.length ? `<p><b>④ 明細</b></p><table class="t"><thead><tr><th>傳票號碼</th><th>類別</th><th class="n">傳票</th><th class="n">銀存</th><th class="n">差</th></tr></thead><tbody>
        ${r.mismatch.map((x) => `<tr><td class="mono">${esc(x.voucher_no)}</td><td>${esc(x.label)}</td><td class="n">${bkSigned(x.gl)}</td><td class="n">${bkSigned(x.book)}</td><td class="n">${bkSigned(x.diff)}</td></tr>`).join('')}</tbody></table>` : ''}`;
    const rcOne = (r) => `<table class="t recon"><tbody>
      <tr><td class="lbl">帳上餘額</td><td class="n money">${num(r.book_balance)}</td><td class="lbl">對帳單餘額${r.stmt_last_date ? `（${rocShow(r.stmt_last_date)}）` : ''}</td><td class="n money">${r.stmt_balance === null ? '—' : num(r.stmt_balance)}</td></tr>
      <tr><td>加：銀行已收、公司未記</td><td class="n">${num(r.bank_d)}</td><td>加：在途存款</td><td class="n">${num(r.in_transit)}</td></tr>
      <tr><td>減：銀行已付、公司未記</td><td class="n">${num(r.bank_c)}</td><td>減：未兌現支出</td><td class="n">${num(r.outstanding)}</td></tr>
      <tr class="tot"><td>調整後</td><td class="n money">${num(r.adj_book)}</td><td>調整後</td><td class="n money">${r.adj_bank === null ? '—' : num(r.adj_bank)}</td></tr></tbody></table>
      <p>${r.stmt_lines ? `本月對帳單 ${r.stmt_lines} 列；` : '<span class="warn">本月尚未匯入對帳單</span>；'}${r.diff === null ? '沒有對帳單餘額' : r.diff === 0 ? '<span class="okv">差額 0</span>' : `<span class="ngv">差額 ${bkSigned(r.diff)}</span>`}；${r.confirmed ? `已確認（${esc(r.confirmed.by)} ${esc(String(r.confirmed.at).slice(0, 10))}）` : '<span class="warn">未確認</span>'}</p>`;
    return `<div class="ck">
      <h2 style="margin:4px 0">藍天產險　銀行存款月結核對報表　民國 ${Number(p5.slice(0, 3))} 年 ${Number(p5.slice(3))} 月</h2>
      <p class="hint">期間 ${rocShow(d.start)}～${rocShow(d.end)}；總帳數字只含已過帳傳票${d.unposted ? `（<span class="warn">相關科目還有 ${d.unposted} 張傳票未過帳</span>）` : ''}。</p>
      <h4>一、收款核對</h4>
      <div class="formula">應收保費：期初 ＋ 出單（借）－ 收款（貸）＝ 期末 ＝ 子帳（未收保單）；收款分兩條路：線上繳費入帳即沖銷（收費沖銷：借 銀行存款／貸 應收保費），或先立暫收再沖銷（立暫收：借 銀行存款／貸 暫收保費；暫收沖銷：借 暫收保費／貸 應收保費）。</div>
      <table class="t"><thead><tr><th>勾稽</th><th class="n">左</th><th class="n">右</th><th>結果</th></tr></thead><tbody>
        ${d.checks.map((c) => `<tr><td>${esc(c.label)}</td><td class="n">${num(c.a)}</td><td class="n">${num(c.b)}</td><td>${bkOkMark(c.ok)}</td></tr>`).join('')}</tbody></table>
      <div class="fs-grid"><div><p><b>${esc(d.ar.code)} ${esc(d.ar.name)}</b></p>${acctTbl(d.ar)}<p>子帳合計 ${num(d.ar.subledger)}　${bkOkMark(d.ar.subledger === d.ar.closing)}</p></div>
        <div><p><b>${esc(d.susp.code)} ${esc(d.susp.name)}</b></p>${acctTbl(d.susp, true)}</div></div>
      ${d.banks.map((b) => `<p><b>${esc(b.code)} ${esc(b.name)}</b></p>${acctTbl(b)}`).join('')}
      <h4>二、銀存帳與總帳核對</h4>
      <div class="formula">總帳銀行存款 − 銀存帳 ＝ ② − ① − ③ ＋ ④（＋ ⑤）；「未能解釋的差額」應為 0。① 和 ② 通常互相抵銷（例如開帳傳票記入銀行存款、帳戶期初餘額也設同一金額）。</div>
      ${d.recon.map(one).join('')}
      <h4>三、銀存收支彙總（本月）</h4>
      ${d.flow.map((f) => `<p><b>${esc(f.bank_code)} ${esc(f.bank_name)}</b>　期初 ${num(f.opening)}　期末 ${num(f.closing)}</p>
        ${f.rows.length ? `<table class="t"><thead><tr><th>存提</th><th>來源</th><th class="n">筆數</th><th class="n">金額</th></tr></thead><tbody>
          ${f.rows.map((r) => `<tr><td>${r.dc === 'D' ? '存入' : '提出'}</td><td>${esc(r.label)}</td><td class="n">${r.count}</td><td class="n">${num(r.amount)}</td></tr>`).join('')}
          <tr class="tot"><td colspan="3">存入合計／提出合計</td><td class="n">${num(f.rows.filter((r) => r.dc === 'D').reduce((t, r) => t + r.amount, 0))}／${num(f.rows.filter((r) => r.dc === 'C').reduce((t, r) => t + r.amount, 0))}</td></tr></tbody></table>` : '<p class="hint">本月無異動</p>'}`).join('')}
      <h4>四、餘額調節表（月底）</h4>
      ${d.rc.map((r) => `<p><b>${esc(r.bank_code)} ${esc(r.bank_name)}</b></p>${rcOne(r)}`).join('')}
      <p class="hint">列印時間 ${new Date().toLocaleString('zh-TW')}</p></div>`;
  }
  $('btnCk').onclick = (e) => busy(e.target, async () => {
    bkCkData = await get('bankcheck', { period: $('ckPeriod').value });
    $('ckOut').innerHTML = bkCkHtml(bkCkData);
  });
  $('btnCkPrint').onclick = () => {
    if (!bkCkData) return toast('請先產生報表', true);
    printHtml('銀行存款月結核對報表', bkCkHtml(bkCkData));
  };

  // ═════════ 票據管理 ═════════
  let nrRows = []; let npRows = []; let nbAccts = [];
  const NSRC = { PAYMENT: '理賠付款', REFUND: '退保費', MANUAL: '其他開票' };
  function initNotes() {
    $('nrDate').value = roc(today); $('nrFrom').value = roc(ago(365)); $('nrTo').value = roc(today);
    $('npFrom').value = roc(ago(365)); $('npTo').value = roc(today);
    get('bankaccts').then((a) => { nbAccts = a.filter((x) => x.active); }).catch(() => {});
    Promise.all([loadNr(), loadNp(), loadCb()]).catch((e) => toast(e.message, true));
  }
  const bankOpts = (sel) => nbAccts.map((a) => `<option value="${esc(a.bank_code)}"${a.bank_code === sel || (!sel && a.is_default) ? ' selected' : ''}>${esc(a.bank_code)} ${esc(a.bank_name)}</option>`).join('');
  /** 小表單對話框：fields [{ id, label, value, type:'date'|'bank'|'text' }] */
  function askForm(title, fields, onOk, note = '') {
    modal(title, `<div class="form">${fields.map((f) => `<label class="r" for="af_${f.id}">${f.label}</label>${f.type === 'bank'
      ? `<select id="af_${f.id}">${bankOpts(f.value)}</select>`
      : `<input id="af_${f.id}"${f.type === 'date' ? ' class="d7" maxlength="7" inputmode="numeric"' : ''} value="${esc(f.value ?? '')}">`}`).join('')}</div>
      ${note ? `<p class="hint">${note}</p>` : ''}<div class="form-actions"><button type="button" id="afOk" class="primary">確定</button></div>`);
    $('afOk').onclick = (ev) => busy(ev.target, async () => {
      const v = Object.fromEntries(fields.map((f) => [f.id, $(`af_${f.id}`).value]));
      await onOk(v); $('modal').classList.add('hidden');
    });
  }

  $('btnNr').onclick = (e) => busy(e.target, async () => {
    const d = await post({ op: 'noterecv', recv_date: $('nrDate').value, check_no: $('nrNo').value, payer_bank: $('nrBank').value, drawer: $('nrDrawer').value,
      amount: $('nrAmt').value.replace(/,/g, ''), due_date: $('nrDue').value, payer: $('nrPayer').value, match_key: $('nrKey').value, memo: $('nrMemo').value });
    toast(`已收票 ${d.note_no}，暫收 ${d.rcv_no}；${d.matched ? `已自動沖銷 ${(d.policies || []).join('、')}` : `列待人工：${d.note || ''}`}`, !d.matched);
    ['nrNo', 'nrBank', 'nrDrawer', 'nrAmt', 'nrDue', 'nrPayer', 'nrKey', 'nrMemo'].forEach((k) => { $(k).value = ''; });
    await loadNr();
  });
  async function loadNr() {
    nrRows = await get('noterecvlist', { from: $('nrFrom').value, to: $('nrTo').value, status: $('nrStatus').value, kw: $('nrKw').value.trim() });
    const open = nrRows.filter((r) => ['收票', '託收中'].includes(r.status));
    $('nrOut').innerHTML = nrRows.length ? `<p class="hint">未兌現 ${open.length} 張、${num(open.reduce((t, r) => t + r.amount, 0))} 元${open.some((r) => r.due_date < today) ? `；<span class="warn">已到期未兌現 ${open.filter((r) => r.due_date < today).length} 張</span>` : ''}</p>
      <div class="wrap"><table class="t"><thead><tr><th>收票單號</th><th>票號</th><th>付款行</th><th>發票人／繳款人</th><th class="n">金額</th><th>收票日</th><th>到期日</th><th>暫收</th><th>狀態</th><th>託收／兌現</th><th>傳票</th><th></th></tr></thead><tbody>
      ${nrRows.map((r, i) => `<tr${r.status === '作廢' ? ' class="muted"' : ''}><td class="mono">${esc(r.note_no)}</td><td class="mono">${esc(r.check_no)}</td><td>${esc(r.payer_bank)}</td>
        <td>${esc(r.drawer)}${r.payer && r.payer !== r.drawer ? `<br><small>${esc(r.payer)}</small>` : ''}</td><td class="n money">${num(r.amount)}</td><td>${rocShow(r.recv_date)}</td>
        <td${['收票', '託收中'].includes(r.status) && r.due_date < today ? ' class="warn"' : ''}>${rocShow(r.due_date)}</td>
        <td class="mono">${esc(r.rcv_no)}<br><small>${esc(r.susp_status)}${r.matched_amt ? ` 已沖 ${num(r.matched_amt)}` : ''}</small></td>
        <td>${tag(r.status)}${r.bounce_reason ? `<br><small>${esc(r.bounce_reason)}</small>` : ''}</td>
        <td>${r.deposit_bank ? `${esc(r.deposit_bank)} ${r.deposit_date ? rocShow(r.deposit_date) : ''}` : ''}${r.clear_date ? `<br><small>兌現 ${rocShow(r.clear_date)}</small>` : ''}${r.bounce_date ? `<br><small>退票 ${rocShow(r.bounce_date)}</small>` : ''}</td>
        <td class="mono">${[r.in_voucher, r.clear_voucher, r.bounce_voucher].filter(Boolean).map((v) => `<a href="#" class="nV" data-no="${esc(v)}">${esc(v)}</a>`).join('<br>')}</td>
        <td>${r.status === '收票' ? `<button class="small nrDep" data-i="${i}">託收</button> ` : ''}${['收票', '託收中'].includes(r.status) ? `<button class="small primary nrClr" data-i="${i}">兌現</button> <button class="small danger nrBnc" data-i="${i}">退票</button>` : ''}
          ${['收票', '託收中'].includes(r.status) && !r.in_voucher && !r.matched_amt ? ` <button class="small danger nrVoid" data-i="${i}">作廢</button>` : ''}
          ${r.status === '已兌現' && !r.clear_voucher ? `<button class="small danger nrUnclr" data-i="${i}">取消兌現</button>` : ''}
          ${r.status === '退票' && !r.bounce_voucher ? `<button class="small danger nrUnbnc" data-i="${i}">取消退票</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div>` : empty('查無應收票據');
  }
  $('btnNrQ').onclick = (e) => busy(e.target, loadNr);
  $('nrStatus').onchange = () => loadNr().catch((e) => toast(e.message, true));
  $('nrOut').addEventListener('click', (e) => {
    const t = e.target;
    if (t.classList.contains('nV')) { e.preventDefault(); return openVoucher(t.dataset.no); }
    if (!t.dataset.i) return;
    const r = nrRows[Number(t.dataset.i)];
    const done = async (msg) => { toast(msg); await loadNr(); };
    if (t.classList.contains('nrDep')) askForm(`託收　${r.check_no}`, [{ id: 'bank', label: '存入帳戶', type: 'bank' }, { id: 'day', label: '託收日', type: 'date', value: roc(today) }],
      async (v) => { await post({ op: 'notedeposit', id: r.id, bank_code: v.bank, deposit_date: v.day }); await done('已登錄託收'); });
    if (t.classList.contains('nrClr')) askForm(`兌現　${r.check_no}　${num(r.amount)}`, [{ id: 'day', label: '兌現日', type: 'date', value: roc(today) }],
      async (v) => { await post({ op: 'noteclear', kind: 'R', id: r.id, clear_date: v.day }); await done('已兌現，銀存已記存入'); },
      `存入帳戶：${esc(r.deposit_bank || '預設收費帳戶')}。也可在「銀存管理」對帳單的存入列按「票據兌現」，同時勾稽。`);
    if (t.classList.contains('nrBnc')) askForm(`退票　${r.check_no}　${num(r.amount)}`, [{ id: 'day', label: '退票日', type: 'date', value: roc(today) }, { id: 'reason', label: '退票原因', value: '' }],
      async (v) => { const d = await post({ op: 'notebounce', id: r.id, bounce_date: v.day, reason: v.reason }); await done(d.voucher ? '已退票，請到「傳票開立」開立退票傳票' : '已退票，暫收一併作廢'); },
      r.matched_amt ? '<span class="warn">這張支票已沖銷保費，請先到「暫收管理」取消沖銷（帳款回到未收）再退票。</span>' : '立暫收傳票已開立者，退票會產生退票傳票（借 暫收保費／貸 應收票據）；未開立者暫收直接作廢。');
    const simple = (cls, op, confirmMsg, msg, needReason) => {
      if (!t.classList.contains(cls)) return;
      const reason = needReason ? prompt(confirmMsg) : (confirm(confirmMsg) ? 'ok' : null);
      if (!reason || !reason.trim()) return;
      busy(t, async () => { await post({ op, id: r.id, kind: 'R', reason }); await done(msg); });
    };
    simple('nrVoid', 'noterecvvoid', `作廢收票 ${r.check_no}（暫收一併作廢）。請輸入原因：`, '已作廢', true);
    simple('nrUnclr', 'noteunclear', `取消兌現 ${r.check_no}？銀存存入會刪除。`, '已取消兌現');
    simple('nrUnbnc', 'noteunbounce', `取消退票 ${r.check_no}？`, '已取消退票');
  });

  async function loadNp() {
    npRows = await get('notepay', { from: $('npFrom').value, to: $('npTo').value, status: $('npStatus').value, kw: $('npKw').value.trim() });
    const open = npRows.filter((r) => ['已開票', '已寄出'].includes(r.status));
    $('npOut').innerHTML = npRows.length ? `<p class="hint">未兌現 ${open.length} 張、${num(open.reduce((t, r) => t + r.amount, 0))} 元</p>
      <div class="wrap"><table class="t"><thead><tr><th>開票單號</th><th>票號</th><th>帳戶</th><th>受款人</th><th class="n">金額</th><th>開票日</th><th>到期日</th><th>來源</th><th>狀態</th><th>寄出／兌現</th><th>傳票</th><th></th></tr></thead><tbody>
      ${npRows.map((r, i) => `<tr${r.status === '作廢' ? ' class="muted"' : ''}><td class="mono">${esc(r.note_no)}</td><td class="mono">${esc(r.check_no)}</td><td>${esc(r.bank_code)}</td><td>${esc(r.payee)}</td>
        <td class="n money">${num(r.amount)}</td><td>${rocShow(r.issue_date)}</td><td>${rocShow(r.due_date)}</td>
        <td>${esc(NSRC[r.src_type] || r.src_type)}${r.src_no ? `<br><small class="mono">${esc(r.src_no)}</small>` : ''}${r.contra_code ? `<br><small>借 ${esc(r.contra_code)}</small>` : ''}</td>
        <td>${tag(r.status)}${r.void_reason ? `<br><small>${esc(r.void_reason)}</small>` : ''}</td>
        <td>${r.mail_date ? `寄出 ${rocShow(r.mail_date)}${r.mail_note ? ` <small>${esc(r.mail_note)}</small>` : ''}` : ''}${r.clear_date ? `<br>兌現 ${rocShow(r.clear_date)}` : ''}</td>
        <td class="mono">${[r.issue_voucher, r.clear_voucher].filter(Boolean).map((v) => `<a href="#" class="nV" data-no="${esc(v)}">${esc(v)}</a>`).join('<br>')}${!r.issue_voucher && r.status !== '作廢' ? '<small>開票傳票待開立</small>' : ''}</td>
        <td>${r.status === '已開票' ? `<button class="small npMail" data-i="${i}">寄出</button> ` : ''}${['已開票', '已寄出'].includes(r.status) ? `<button class="small primary npClr" data-i="${i}">兌現</button>` : ''}
          ${r.src_type === 'MANUAL' && ['已開票', '已寄出'].includes(r.status) && !r.issue_voucher ? ` <button class="small danger npVoid" data-i="${i}">作廢</button>` : ''}
          ${r.status === '已兌現' && !r.clear_voucher ? `<button class="small danger npUnclr" data-i="${i}">取消兌現</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div><p class="hint">理賠付款、退保費開的支票要作廢重開，請到該作業「取消付款／取消退費」（支票會一併作廢）後重新付款。</p>` : empty('查無應付票據');
  }
  $('btnNpQ').onclick = (e) => busy(e.target, loadNp);
  $('npStatus').onchange = () => loadNp().catch((e) => toast(e.message, true));
  $('npOut').addEventListener('click', (e) => {
    const t = e.target;
    if (t.classList.contains('nV')) { e.preventDefault(); return openVoucher(t.dataset.no); }
    if (!t.dataset.i) return;
    const r = npRows[Number(t.dataset.i)];
    const done = async (msg) => { toast(msg); await Promise.all([loadNp(), loadCb()]); };
    if (t.classList.contains('npMail')) askForm(`寄出　${r.check_no}`, [{ id: 'day', label: '寄出日', type: 'date', value: roc(today) }, { id: 'note', label: '寄送方式', value: '掛號' }],
      async (v) => { await post({ op: 'notemail', id: r.id, mail_date: v.day, note: v.note }); await done('已登錄寄出'); });
    if (t.classList.contains('npClr')) askForm(`兌現　${r.check_no}　${num(r.amount)}`, [{ id: 'day', label: '兌現日', type: 'date', value: roc(today) }],
      async (v) => { await post({ op: 'noteclear', kind: 'P', id: r.id, clear_date: v.day }); await done('已兌現，銀存已記提出'); },
      '通常在「銀存管理」對帳單的提出列按「票據兌現」，同時勾稽。');
    if (t.classList.contains('npVoid')) {
      const reason = prompt(`作廢支票 ${r.check_no}。請輸入原因：`);
      if (reason && reason.trim()) busy(t, async () => { await post({ op: 'notecancel', id: r.id, reason }); await done('已作廢'); });
    }
    if (t.classList.contains('npUnclr') && confirm(`取消兌現 ${r.check_no}？銀存提出會刪除。`)) busy(t, async () => { await post({ op: 'noteunclear', kind: 'P', id: r.id }); await done('已取消兌現'); });
  });
  $('btnNpNew').onclick = async () => {
    const bank = (nbAccts.find((a) => a.purpose === '付款') || nbAccts.find((a) => a.is_default) || {}).bank_code;
    const nx = bank ? await get('nextcheck', { bank_code: bank }).catch(() => ({})) : {};
    modal('其他開票', `<div class="form">
        <label class="r" for="nmBank">付款帳戶</label><select id="nmBank">${bankOpts(bank)}</select>
        <label class="r" for="nmNo">票號</label><input id="nmNo" maxlength="16" value="${esc(nx.check_no || '')}">
        <label class="r" for="nmPayee">受款人</label><input id="nmPayee" maxlength="60">
        <label class="r" for="nmAmt">金額</label><input id="nmAmt" inputmode="numeric">
        <label class="r" for="nmDate">開票日</label><input id="nmDate" class="d7" maxlength="7" inputmode="numeric" value="${roc(today)}">
        <label class="r" for="nmDue">到期日</label><input id="nmDue" class="d7" maxlength="7" inputmode="numeric" placeholder="空白＝開票日">
        <label class="r" for="nmCode">對方科目（借）</label><input id="nmCode" maxlength="10" placeholder="例 2111 應付費用、6xxx 費用">
        <label class="r" for="nmMemo">摘要</label><input id="nmMemo" maxlength="100"></div>
      <p class="hint">傳票：借 對方科目／貸 應付票據 2101（「傳票開立」一併開立）。理賠、退保費請在各作業選「開票」，不要在這裡開。</p>
      <div class="form-actions"><button type="button" id="nmGo" class="primary">開票</button></div>`);
    $('nmBank').onchange = async () => { const r = await get('nextcheck', { bank_code: $('nmBank').value }).catch(() => ({})); $('nmNo').value = r.check_no || ''; };
    $('nmGo').onclick = (ev) => busy(ev.target, async () => {
      const d = await post({ op: 'noteissue', bank_code: $('nmBank').value, check_no: $('nmNo').value, payee: $('nmPayee').value, amount: $('nmAmt').value.replace(/,/g, ''),
        issue_date: $('nmDate').value, due_date: $('nmDue').value, contra_code: $('nmCode').value, memo: $('nmMemo').value });
      $('modal').classList.add('hidden'); toast(`已開票 ${d.note_no}（${d.check_no}）`); await Promise.all([loadNp(), loadCb()]);
    });
  };

  async function loadCb() {
    const rows = await get('checkbooks');
    $('cbOut').innerHTML = rows.length ? `<div class="wrap"><table class="t"><thead><tr><th>帳戶</th><th>起號</th><th>迄號</th><th class="n">張數</th><th class="n">已用／作廢</th><th class="n">剩餘</th><th>領用日</th><th>狀態</th><th></th></tr></thead><tbody>
      ${rows.map((b) => `<tr${b.active ? '' : ' class="muted"'}><td>${esc(b.bank_code)}</td><td class="mono">${esc(b.first)}</td><td class="mono">${esc(b.last)}</td><td class="n">${b.total}</td><td class="n">${b.used}</td>
        <td class="n${b.left < 10 ? ' warn' : ''}">${b.left}</td><td>${b.received_date ? rocShow(b.received_date) : ''}</td><td>${b.active ? '使用中' : '停用'}</td>
        <td><button class="small cbAct" data-id="${b.id}" data-a="${b.active ? '0' : '1'}">${b.active ? '停用' : '啟用'}</button></td></tr>`).join('')}</tbody></table></div>`
      : empty('尚未登錄支票簿（沒有支票簿時，票號只檢查格式與重複）');
    $('cbOut').querySelectorAll('.cbAct').forEach((b) => b.addEventListener('click', () => busy(b, async () => { await post({ op: 'checkbookactive', id: Number(b.dataset.id), active: b.dataset.a === '1' }); await loadCb(); })));
  }
  $('btnCbNew').onclick = () => askForm('新增支票簿', [{ id: 'bank', label: '帳戶', type: 'bank' }, { id: 'first', label: '起號', value: '' }, { id: 'last', label: '迄號', value: '' },
    { id: 'day', label: '領用日', type: 'date', value: roc(today) }, { id: 'note', label: '備註', value: '' }],
  async (v) => { await post({ op: 'checkbook', bank_code: v.bank, first: v.first, last: v.last, received_date: v.day, note: v.note }); toast('已新增支票簿'); await loadCb(); },
  '票號格式：0～4 個英文字母＋固定位數數字，例如 AB0000001～AB0000050。');
  $('btnCbVoid').onclick = () => askForm('作廢空白支票', [{ id: 'bank', label: '帳戶', type: 'bank' }, { id: 'no', label: '票號', value: '' }, { id: 'reason', label: '原因', value: '填錯撕毀' }],
    async (v) => { await post({ op: 'checkvoid', bank_code: v.bank, check_no: v.no, reason: v.reason }); toast('已登錄作廢'); await loadCb(); });

  // ═════════ 固定資產 ═════════
  let faRows = []; let faCats = []; let fmData = null;
  const p5 = (iso) => roc(iso).slice(0, 5);
  const pr = (p) => (p && /^\d{4}-\d{2}$/.test(p) ? `${Number(p.slice(0, 4)) - 1911}/${p.slice(5, 7)}` : esc(p || ''));
  function initFa() {
    const pm = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).toISOString().slice(0, 10);
    $('fdPeriod').value = p5(pm); $('fmFrom').value = p5(`${today.slice(0, 4)}-01-01`); $('fmTo').value = p5(today);
    get('bankaccts').then((a) => { if (!nbAccts.length) nbAccts = a.filter((x) => x.active); }).catch(() => {});
    loadFaCats().then(() => Promise.all([loadFa(), loadFdRuns(), loadFc()])).catch((e) => toast(e.message, true));
  }
  async function loadFaCats() {
    faCats = await get('facats');
    const cur = $('faCat').value;
    $('faCat').innerHTML = `<option value="">全部</option>${faCats.map((c) => `<option value="${esc(c.code)}">${esc(c.name)}</option>`).join('')}`;
    $('faCat').value = cur;
  }
  async function loadFa() {
    faRows = await get('falist', { status: $('faStatus').value, category: $('faCat').value, kw: $('faKw').value.trim() });
    const live = faRows.filter((r) => ['使用中', '閒置'].includes(r.status));
    $('faSum').innerHTML = `<div class="card"><small>在帳資產</small><b>${live.length} 項</b></div><div class="card"><small>成本</small><b>${num(live.reduce((t, r) => t + r.cost, 0))}</b></div>
      <div class="card"><small>累計折舊</small><b>${num(live.reduce((t, r) => t + r.acc, 0))}</b></div><div class="card"><small>帳面價值</small><b>${num(live.reduce((t, r) => t + r.nbv, 0))}</b></div>`;
    $('faOut').innerHTML = faRows.length ? `<div class="wrap"><table class="t"><thead><tr><th>財產編號</th><th>標籤</th><th>名稱</th><th>類別</th><th>取得日</th><th class="n">成本</th><th class="n">累計折舊</th><th class="n">帳面價值</th><th class="n">耐用</th><th>地點／保管人</th><th>狀態</th><th></th></tr></thead><tbody>
      ${faRows.map((r, i) => `<tr${['已出售', '已報廢', '作廢'].includes(r.status) ? ' class="muted"' : ''}><td class="mono">${esc(r.asset_no)}</td><td class="mono">${esc(r.tag_no)}</td><td>${esc(r.name)}${r.spec ? `<br><small>${esc(r.spec)}</small>` : ''}</td>
        <td>${esc(r.cat_name)}</td><td>${rocShow(r.acquire_date)}${r.source === '期初' ? '<br><small>期初建檔</small>' : ''}</td><td class="n money">${num(r.cost)}</td><td class="n">${num(r.acc)}</td><td class="n money">${num(r.nbv)}</td>
        <td class="n">${r.life_months ? `${r.life_months} 月` : '不提'}</td><td>${esc(r.location)}${r.custodian ? `<br><small>${esc(r.custodian)}</small>` : ''}</td><td>${tag(r.status)}</td>
        <td><button class="small faGo" data-i="${i}">明細</button></td></tr>`).join('')}</tbody></table></div>` : empty('查無資產');
  }
  $('btnFa').onclick = (e) => busy(e.target, loadFa);
  $('faStatus').onchange = $('faCat').onchange = () => loadFa().catch((e) => toast(e.message, true));
  $('btnFaCsv').onclick = () => csv(`財產目錄_${roc(today)}.csv`, [['財產編號', '標籤', '名稱', '規格', '類別', '取得日', '成本', '殘值', '耐用月數', '累計折舊', '帳面價值', '地點', '保管人', '廠商', '發票號碼', '狀態'],
    ...faRows.map((r) => [r.asset_no, r.tag_no, r.name, r.spec, r.cat_name, roc(r.acquire_date), r.cost, r.salvage, r.life_months, r.acc, r.nbv, r.location, r.custodian, r.vendor, r.invoice_no, r.status])]);

  /** 新增資產／期初建檔 */
  function faForm(opening) {
    const catOpts = faCats.filter((c) => c.active).map((c) => `<option value="${esc(c.code)}">${esc(c.name)}（${c.life_months ? `${c.life_months} 月` : '不提折舊'}）</option>`).join('');
    modal(opening ? '期初建檔（系統上線前已有的資產）' : '新增資產（本期取得）', `<div class="form">
        <label class="r" for="fnCat">類別</label><select id="fnCat">${catOpts}</select>
        <label class="r" for="fnName">名稱</label><input id="fnName" maxlength="60">
        <label class="r" for="fnSpec">規格</label><input id="fnSpec" maxlength="100">
        <label class="r" for="fnTag">財產標籤號</label><input id="fnTag" maxlength="30">
        <label class="r" for="fnDate">取得日</label><input id="fnDate" class="d7" maxlength="7" inputmode="numeric" value="${opening ? '' : roc(today)}">
        <label class="r" for="fnCost">成本</label><input id="fnCost" inputmode="numeric" placeholder="含稅（進項稅額不扣抵）">
        <label class="r" for="fnSal">殘值</label><input id="fnSal" inputmode="numeric" placeholder="空白＝依類別殘值率">
        <label class="r" for="fnLife">耐用月數</label><input id="fnLife" inputmode="numeric" placeholder="空白＝依類別">
        ${opening ? `<label class="r" for="fnOp">系統起提月份</label><input id="fnOp" maxlength="5" inputmode="numeric" placeholder="例 11512">
        <label class="r" for="fnOa">期初累計折舊</label><input id="fnOa" inputmode="numeric" placeholder="起提月份前已提的累計折舊">` : `
        <label class="r">付款</label><div class="radios"><label><input type="radio" name="fnPay" value="bank" checked> 銀行付款</label><label><input type="radio" name="fnPay" value="contra"> 對方科目（應付費用等）</label></div>
        <label class="r fn-b" for="fnBank">付款帳戶</label><select id="fnBank" class="fn-b">${bankOpts()}</select>
        <label class="r fn-c hidden" for="fnContra">對方科目</label><input id="fnContra" class="fn-c hidden" maxlength="10" placeholder="例 2111 應付費用">`}
        <label class="r" for="fnLoc">存放地點</label><input id="fnLoc" maxlength="40">
        <label class="r" for="fnCus">保管人</label><input id="fnCus" maxlength="30">
        <label class="r" for="fnVen">廠商</label><input id="fnVen" maxlength="60">
        <label class="r" for="fnInv">發票號碼</label><input id="fnInv" maxlength="20">
        <label class="r" for="fnMemo">備註</label><input id="fnMemo" maxlength="100"></div>
      <p class="hint">${opening ? '期初建檔不開傳票（資產與累計折舊已在開帳餘額）；系統從起提月份開始提折舊，最後一個月補足尾差。' : '開立「資產取得」傳票：借 資產科目／貸 銀行存款（並記銀存支出）或對方科目。成本未達 8 萬元請列費用。'}</p>
      <div class="form-actions"><button type="button" id="fnGo" class="primary">${opening ? '建檔' : '新增'}</button></div>`, true);
    if (!opening) document.querySelectorAll('input[name=fnPay]').forEach((x) => x.addEventListener('change', () => {
      const c = document.querySelector('input[name=fnPay]:checked').value === 'contra';
      document.querySelectorAll('.fn-b').forEach((y) => y.classList.toggle('hidden', c)); document.querySelectorAll('.fn-c').forEach((y) => y.classList.toggle('hidden', !c));
    }));
    $('fnGo').onclick = (ev) => busy(ev.target, async () => {
      const d = await post({ op: 'faadd', mode: opening ? 'opening' : 'acquire', category: $('fnCat').value, name: $('fnName').value, spec: $('fnSpec').value, tag_no: $('fnTag').value,
        acquire_date: $('fnDate').value, cost: $('fnCost').value.replace(/,/g, ''), salvage: $('fnSal').value.replace(/,/g, ''), life_months: $('fnLife').value,
        opening_period: opening ? $('fnOp').value : '', opening_acc: opening ? $('fnOa').value.replace(/,/g, '') : '',
        pay: opening ? '' : document.querySelector('input[name=fnPay]:checked').value, bank_code: opening ? '' : $('fnBank').value, contra_code: opening ? '' : $('fnContra').value,
        location: $('fnLoc').value, custodian: $('fnCus').value, vendor: $('fnVen').value, invoice_no: $('fnInv').value, memo: $('fnMemo').value });
      $('modal').classList.add('hidden'); toast(`已${opening ? '建檔' : '新增'} ${d.asset_no}`); await loadFa();
    });
  }
  $('btnFaNew').onclick = () => faForm(false);
  $('btnFaOpen').onclick = () => faForm(true);

  async function openFa(id) {
    const a = await get('fa', { id });
    const live = ['使用中', '閒置'].includes(a.status);
    const acq = a.changes.find((c) => c.kind === '取得');
    const disp = a.changes.find((c) => ['出售', '報廢'].includes(c.kind));
    const vl = (no) => (no ? `<a href="#" class="faV mono" data-no="${esc(no)}">${esc(no)}</a>` : '');
    modal(`資產　${a.asset_no}　${a.name}`, `<div class="kv">
        <div><span>類別</span>${esc(a.cat_name)}</div><div><span>標籤</span>${esc(a.tag_no)}</div><div><span>狀態</span>${tag(a.status)}</div>
        <div><span>取得日</span>${rocShow(a.acquire_date)}${a.source === '期初' ? '（期初建檔）' : ''}</div><div><span>成本</span>${num(a.cost)}</div><div><span>殘值</span>${num(a.salvage)}</div>
        <div><span>耐用</span>${a.life_months ? `${a.life_months} 月，${pr(a.start_period)} 起提` : '不提折舊'}</div><div><span>累計折舊</span>${num(a.acc)}${a.opening_acc ? `<br><small>含期初 ${num(a.opening_acc)}</small>` : ''}</div>
        <div><span>帳面價值</span><b>${num(a.cost - a.acc)}</b></div><div><span>地點／保管人</span>${esc(a.location)} ${esc(a.custodian)}</div><div><span>廠商／發票</span>${esc(a.vendor)} ${esc(a.invoice_no)}</div>
        ${a.memo ? `<div style="grid-column:1/-1"><span>備註</span>${esc(a.memo)}</div>` : ''}</div>
      <h4>異動</h4><div class="wrap"><table class="t"><thead><tr><th>日期</th><th>類別</th><th class="n">金額</th><th class="n">累計折舊</th><th class="n">售價</th><th class="n">損益</th><th>說明</th><th>傳票</th></tr></thead><tbody>
        ${a.changes.map((c) => `<tr><td>${rocShow(c.change_date)}</td><td>${esc(c.kind)}</td><td class="n">${c.amount ? num(c.amount) : ''}</td><td class="n">${c.acc_depr ? num(c.acc_depr) : ''}</td>
          <td class="n">${c.proceeds ? num(c.proceeds) : ''}</td><td class="n">${c.gain ? num(c.gain) : ''}</td><td>${esc(c.memo)}</td><td>${vl(c.voucher_no) || (['取得', '出售', '報廢'].includes(c.kind) ? '<small>待開立</small>' : '')}</td></tr>`).join('')}</tbody></table></div>
      ${a.depr.length ? `<h4>折舊（${a.depr.length} 個月，合計 ${num(a.depr.reduce((t, x) => t + x.amount, 0))}）</h4><p class="hint">${a.depr.slice(-12).map((x) => `${pr(x.period)}：${num(x.amount)}`).join('　')}</p>` : ''}
      <div class="sp-actions">
        ${live ? '<button type="button" id="faE">修改資料</button><button type="button" id="faM">移轉／閒置／復用</button><button type="button" id="faD" class="danger">出售／報廢</button>' : ''}
        ${live && !a.depr.length && !(acq && acq.voucher_no) ? '<button type="button" id="faX" class="danger">取消（登錄錯誤）</button>' : ''}
        ${disp && !disp.voucher_no ? '<button type="button" id="faU" class="danger">取消處分</button>' : ''}
      </div>`, true);
    const back = async () => { await openFa(id); await loadFa(); };
    $('mBody').querySelectorAll('.faV').forEach((x) => x.addEventListener('click', (ev) => { ev.preventDefault(); openVoucher(x.dataset.no); }));
    if ($('faE')) $('faE').onclick = () => askForm('修改資料', [{ id: 'name', label: '名稱', value: a.name }, { id: 'spec', label: '規格', value: a.spec }, { id: 'tag', label: '財產標籤號', value: a.tag_no },
      { id: 'ven', label: '廠商', value: a.vendor }, { id: 'inv', label: '發票號碼', value: a.invoice_no }, { id: 'memo', label: '備註', value: a.memo }],
    async (v) => { await post({ op: 'faedit', id, name: v.name, spec: v.spec, tag_no: v.tag, vendor: v.ven, invoice_no: v.inv, memo: v.memo }); toast('已修改'); await back(); },
    '成本、殘值、耐用月數等金額欄位不能修改；登錄錯誤請「取消」後重新新增。');
    if ($('faM')) $('faM').onclick = () => askForm('移轉／閒置／復用', [{ id: 'loc', label: '存放地點', value: a.location }, { id: 'cus', label: '保管人', value: a.custodian },
      { id: 'st', label: '狀態（使用中／閒置）', value: a.status }, { id: 'day', label: '日期', type: 'date', value: roc(today) }, { id: 'memo', label: '說明', value: '' }],
    async (v) => { await post({ op: 'famove', id, location: v.loc, custodian: v.cus, status: v.st.trim(), day: v.day, memo: v.memo }); toast('已登錄'); await back(); },
    '閒置資產仍照常提列折舊。');
    if ($('faD')) $('faD').onclick = () => askForm('出售／報廢', [{ id: 'kind', label: '處分（出售／報廢）', value: '報廢' }, { id: 'day', label: '處分日', type: 'date', value: roc(today) },
      { id: 'price', label: '售價（報廢填 0）', value: '0' }, { id: 'bank', label: '收款帳戶', type: 'bank' }, { id: 'buyer', label: '買受人', value: '' }, { id: 'memo', label: '說明', value: '' }],
    async (v) => { const d = await post({ op: 'fadispose', id, kind: v.kind.trim(), day: v.day, proceeds: v.price.replace(/,/g, ''), bank_code: v.bank, buyer: v.buyer, memo: v.memo });
      toast(`已處分：累計折舊 ${num(d.acc)}，處分${d.gain >= 0 ? '利益' : '損失'} ${num(Math.abs(d.gain))}`); await back(); },
    '處分當月不提折舊，前一個月的折舊須已提列。傳票：借 累計折舊、銀行存款（售價）、處分損失／貸 資產成本、處分利益。出售固定資產的營業稅請與會計師確認後另行處理。');
    if ($('faX')) $('faX').onclick = (ev) => { const r = prompt('取消這筆資產（銀存支出一併刪除）。請輸入原因：'); if (r && r.trim()) busy(ev.target, async () => { await post({ op: 'facancel', id, reason: r }); toast('已取消'); $('modal').classList.add('hidden'); await loadFa(); }); };
    if ($('faU')) $('faU').onclick = (ev) => { if (confirm('取消處分？資產回到使用中。')) busy(ev.target, async () => { await post({ op: 'faundispose', id }); toast('已取消處分'); await back(); }); };
  }
  $('faOut').addEventListener('click', (e) => { if (e.target.classList.contains('faGo')) openFa(faRows[Number(e.target.dataset.i)].id).catch((err) => toast(err.message, true)); });

  // 類別設定
  $('btnFaCat').onclick = () => {
    const row = (c, i) => `<tr><td><input class="fcC" data-i="${i}" value="${esc(c.code || '')}" maxlength="6" style="width:60px"${c.code ? ' disabled' : ''}></td>
      <td><input class="fcN" value="${esc(c.name || '')}" maxlength="30" style="width:110px"></td><td><input class="fcA" value="${esc(c.asset_code || '')}" style="width:60px"></td>
      <td><input class="fcD" value="${esc(c.acc_code || '')}" style="width:60px"></td><td><input class="fcE" value="${esc(c.exp_code || '')}" style="width:60px"></td>
      <td><input class="fcL" value="${c.life_months ?? ''}" style="width:60px;text-align:right"></td><td><input class="fcS" value="${c.salvage_rate ?? 0}" style="width:60px;text-align:right"></td>
      <td><input type="checkbox" class="fcT"${c.active === false ? '' : ' checked'}></td><td><button class="small primary fcSave" data-i="${i}">儲存</button></td></tr>`;
    const all = [...faCats, {}];
    modal('資產類別設定', `<div class="wrap"><table class="t"><thead><tr><th>代號</th><th>名稱</th><th>資產科目</th><th>累計折舊</th><th>折舊費用</th><th>耐用月數</th><th>殘值率</th><th>使用</th><th></th></tr></thead><tbody>
      ${all.map(row).join('')}</tbody></table></div><p class="hint">耐用年限請依會計師意見（可參考「固定資產耐用年數表」）；耐用月數 0＝不提折舊（土地）。已有資產的類別不能改資產、累計折舊科目。最後一列可新增類別。</p>`, true);
    $('mBody').querySelectorAll('.fcSave').forEach((b) => b.addEventListener('click', () => {
      const tr = b.closest('tr'); const v = (cls) => tr.querySelector(cls);
      busy(b, async () => {
        await post({ op: 'facat', code: v('.fcC').value, name: v('.fcN').value, asset_code: v('.fcA').value, acc_code: v('.fcD').value, exp_code: v('.fcE').value,
          life_months: v('.fcL').value, salvage_rate: v('.fcS').value, active: v('.fcT').checked });
        toast('已儲存'); await loadFaCats(); $('btnFaCat').onclick();
      });
    }));
  };

  // 折舊
  async function showDepr(d) {
    const byCat = new Map();
    for (const i of d.items) byCat.set(i.cat_name, (byCat.get(i.cat_name) || 0) + i.amount);
    $('fdOut').innerHTML = `<p>${d.run ? `<b>${pr(d.period)} 已提列</b>（${esc(d.run.run_by)}）${d.run.voucher_no ? `，傳票 <a href="#" class="fdV mono" data-no="${esc(d.run.voucher_no)}">${esc(d.run.voucher_no)}</a>` : '，傳票待開立'}` : `<b>${pr(d.period)} 試算</b>（尚未提列）`}：
      ${d.items.length} 項、合計 ${num(d.total)} 元${byCat.size ? `（${[...byCat].map(([k, v]) => `${esc(k)} ${num(v)}`).join('、')}）` : ''}</p>
      ${d.missing.length ? `<p class="warn">前一個月的折舊尚未提列：${esc(d.missing.join('、'))}</p>` : ''}
      ${d.items.length ? `<div class="wrap"><table class="t"><thead><tr><th>財產編號</th><th>名稱</th><th>類別</th><th class="n">本月折舊</th>${d.run ? '' : '<th class="n">提列後累計</th><th class="n">提列後帳面價值</th>'}</tr></thead><tbody>
        ${d.items.map((i) => `<tr><td class="mono">${esc(i.asset_no)}</td><td>${esc(i.name)}</td><td>${esc(i.cat_name)}</td><td class="n money">${num(i.amount)}</td>${d.run ? '' : `<td class="n">${num(i.acc_after)}</td><td class="n">${num(i.nbv_after)}</td>`}</tr>`).join('')}</tbody></table></div>` : ''}`;
    $('fdOut').querySelectorAll('.fdV').forEach((x) => x.addEventListener('click', (ev) => { ev.preventDefault(); openVoucher(x.dataset.no); }));
  }
  $('btnFdCalc').onclick = (e) => busy(e.target, async () => showDepr(await get('fadepr', { period: $('fdPeriod').value })));
  $('btnFdRun').onclick = (e) => busy(e.target, async () => {
    const d = await post({ op: 'fadeprrun', period: $('fdPeriod').value });
    toast(`已提列 ${d.cnt} 項、${num(d.total)} 元，請到「傳票開立」開立折舊傳票`);
    await Promise.all([showDepr(await get('fadepr', { period: $('fdPeriod').value })), loadFdRuns(), loadFa()]);
  });
  $('btnFdCancel').onclick = (e) => { if (confirm(`取消 ${$('fdPeriod').value} 的折舊提列？`)) busy(e.target, async () => { await post({ op: 'fadeprcancel', period: $('fdPeriod').value }); toast('已取消'); $('fdOut').innerHTML = ''; await Promise.all([loadFdRuns(), loadFa()]); }); };
  async function loadFdRuns() {
    const rows = await get('fadeprruns');
    $('fdRuns').innerHTML = rows.length ? `<h4 style="margin:14px 0 6px">提列紀錄</h4><div class="wrap"><table class="t"><thead><tr><th>月份</th><th class="n">項數</th><th class="n">折舊金額</th><th>傳票日</th><th>傳票</th><th>提列人</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td>${pr(r.period)}</td><td class="n">${r.cnt}</td><td class="n money">${num(r.total)}</td><td>${rocShow(r.run_date)}</td><td class="mono">${esc(r.voucher_no || '待開立')}</td><td>${esc(r.run_by)}</td></tr>`).join('')}</tbody></table></div>` : '';
  }

  // 增減表
  function fmHtml(d) {
    const tot = (k) => d.rows.reduce((t, r) => t + r[k], 0);
    const ok2 = (a, b) => (a === b ? '<span class="okv">✓</span>' : `<span class="ngv">差 ${num(a - b)}</span>`);
    return `<h2 style="margin:4px 0">藍天產險　資產增減表　${pr(d.from)}～${pr(d.to)}</h2><div class="wrap"><table class="t"><thead>
      <tr><th rowspan="2">類別</th><th colspan="4" class="c">成本</th><th colspan="4" class="c">累計折舊</th><th rowspan="2" class="n">期末帳面價值</th><th colspan="2" class="c">總帳（已過帳）</th></tr>
      <tr><th class="n">期初</th><th class="n">增加</th><th class="n">處分</th><th class="n">期末</th><th class="n">期初</th><th class="n">提列</th><th class="n">處分</th><th class="n">期末</th><th class="n">資產科目</th><th class="n">累計折舊</th></tr></thead><tbody>
      ${d.rows.map((r) => `<tr><td>${esc(r.name)}<br><small>${esc(r.asset_code)}${r.acc_code ? ` / ${esc(r.acc_code)}` : ''}</small></td><td class="n">${num(r.cost_open)}</td><td class="n">${num(r.add + r.opening_in)}${r.opening_in ? `<br><small>含期初建檔 ${num(r.opening_in)}</small>` : ''}</td>
        <td class="n">${num(r.cost_out)}</td><td class="n money">${num(r.cost_close)}</td><td class="n">${num(r.acc_open)}</td><td class="n">${num(r.depr)}</td><td class="n">${num(r.acc_out)}</td><td class="n money">${num(r.acc_close)}</td>
        <td class="n money">${num(r.nbv_close)}</td><td class="n">${num(r.gl_cost)} ${ok2(r.gl_cost, r.cost_close)}</td><td class="n">${num(r.gl_acc)} ${r.acc_code ? ok2(r.gl_acc, r.acc_close) : ''}</td></tr>`).join('')}
      <tr class="tot"><td>合計</td>${['cost_open', 'add', 'cost_out', 'cost_close', 'acc_open', 'depr', 'acc_out', 'acc_close', 'nbv_close', 'gl_cost', 'gl_acc'].map((k) => `<td class="n">${num(k === 'add' ? tot('add') + tot('opening_in') : tot(k))}</td>`).join('')}</tr>
      </tbody></table></div><p class="hint">期初建檔的資產若開帳時沒有記入總帳，資產科目會顯示差額。列印時間 ${new Date().toLocaleString('zh-TW')}</p>`;
  }
  $('btnFm').onclick = (e) => busy(e.target, async () => { fmData = await get('famove', { from: $('fmFrom').value, to: $('fmTo').value }); $('fmOut').innerHTML = fmHtml(fmData); });
  $('btnFmPrint').onclick = () => (fmData ? printHtml('資產增減表', fmHtml(fmData)) : toast('請先產生報表', true));

  // 盤點
  async function loadFc() {
    const rows = await get('facounts');
    $('fcOut').innerHTML = rows.length ? `<div class="wrap"><table class="t"><thead><tr><th>盤點單號</th><th>盤點日</th><th class="n">項數</th><th class="n">未填</th><th class="n">差異</th><th>狀態</th><th></th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td class="mono">${esc(r.count_no)}</td><td>${rocShow(r.count_date)}</td><td class="n">${r.cnt}</td><td class="n">${r.todo}</td><td class="n${r.diff ? ' warn' : ''}">${r.diff}</td><td>${tag(r.status)}</td>
        <td><button class="small fcOpen" data-id="${r.id}" data-no="${esc(r.count_no)}" data-st="${esc(r.status)}">${r.status === '盤點中' ? '登錄結果' : '查看'}</button></td></tr>`).join('')}</tbody></table></div>` : empty('尚無盤點紀錄');
    $('fcOut').querySelectorAll('.fcOpen').forEach((b) => b.addEventListener('click', () => openCount(Number(b.dataset.id), b.dataset.no, b.dataset.st === '盤點中').catch((e) => toast(e.message, true))));
  }
  async function openCount(id, no, open) {
    const items = await get('facountitems', { id });
    const RES = ['', '相符', '短少', '位置不符', '待報廢'];
    modal(`財產盤點　${no}`, `<div class="wrap"><table class="t"><thead><tr><th>財產編號</th><th>標籤</th><th>名稱</th><th>帳載地點／保管人</th><th>盤點結果</th><th>實際地點</th><th>說明</th>${open ? '<th></th>' : ''}</tr></thead><tbody>
      ${items.map((x) => `<tr data-id="${x.id}"><td class="mono">${esc(x.asset_no)}</td><td class="mono">${esc(x.tag_no)}</td><td>${esc(x.name)}</td><td>${esc(x.book_location)} ${esc(x.book_custodian)}</td>
        <td>${open ? `<select class="ciR">${RES.map((r) => `<option${r === x.result ? ' selected' : ''}>${r}</option>`).join('')}</select>` : esc(x.result)}</td>
        <td>${open ? `<input class="ciL" value="${esc(x.actual_location)}" style="width:110px">` : esc(x.actual_location)}</td><td>${open ? `<input class="ciN" value="${esc(x.note)}" style="width:130px">` : esc(x.note)}</td>
        ${open ? '<td><button class="small ciSave">存</button></td>' : ''}</tr>`).join('')}</tbody></table></div>
      ${open ? `<div class="form-actions"><button type="button" id="ciAll">全部標相符（未填者）</button><button type="button" id="ciDone" class="primary">完成盤點</button></div>` : ''}
      <p class="hint">短少、待報廢請依公司規定簽核後，到財產目錄辦理報廢；位置不符請辦理移轉。</p>`, true);
    if (!open) return;
    const save = (tr) => post({ op: 'facountset', id: Number(tr.dataset.id), result: tr.querySelector('.ciR').value, actual_location: tr.querySelector('.ciL').value, note: tr.querySelector('.ciN').value });
    $('mBody').querySelectorAll('.ciSave').forEach((b) => b.addEventListener('click', () => busy(b, async () => { await save(b.closest('tr')); toast('已儲存'); })));
    $('ciAll').onclick = (ev) => busy(ev.target, async () => {
      for (const tr of $('mBody').querySelectorAll('tr[data-id]')) if (!tr.querySelector('.ciR').value) { tr.querySelector('.ciR').value = '相符'; await save(tr); }
      toast('已標相符');
    });
    $('ciDone').onclick = (ev) => busy(ev.target, async () => { await post({ op: 'facountfinish', id }); $('modal').classList.add('hidden'); toast('盤點完成'); await loadFc(); });
  }
  $('btnFcStart').onclick = (e) => { if (confirm('開始盤點？會列出所有在帳資產。')) busy(e.target, async () => { const d = await post({ op: 'facountstart' }); toast(`盤點 ${d.count_no}：${d.cnt} 項`); await loadFc(); openCount(d.id, d.count_no, true); }); };

  // ═════════ 庶務採購 ═════════
  let puM = null; let puVen = []; let puView = 'inbox';
  const DT = { PR: '請購單', PO: '採購單', AP: '請款單' };
  const lvl = (k) => (puM && puM.levels[k]) || `層級 ${k}`;
  const deptName = (c) => { const d = puM && puM.depts.find((x) => x.code === c); return d ? d.name : c; };
  const deptOpts = (sel) => puM.depts.filter((d) => d.active).map((d) => `<option value="${esc(d.code)}"${d.code === sel ? ' selected' : ''}>${d.parent_code && d.kind !== '處' ? '　' : ''}${esc(d.name)}（${esc(d.code)}）</option>`).join('');
  const catOpts = (sel) => puM.cats.filter((c) => c.active || c.code === sel).map((c) => `<option value="${esc(c.code)}"${c.code === sel ? ' selected' : ''}>${esc(c.name)}${c.fa_category ? '（資產）' : ''}</option>`).join('');
  const venOpts = (sel) => `<option value="">— 選廠商 —</option>${puVen.filter((v) => v.active || v.code === sel).map((v) => `<option value="${esc(v.code)}"${v.code === sel ? ' selected' : ''}>${esc(v.code)} ${esc(v.name)}${v.kind === '個人' ? '（個人）' : ''}</option>`).join('')}`;
  const incOpts = (sel) => `<option value="">（不扣繳）</option>${Object.entries(puM.income).map(([k, v]) => `<option value="${k}"${k === sel ? ' selected' : ''}>${k} ${esc(v)}</option>`).join('')}`;
  const rd = (v) => String(v || '').replace(/,/g, '');
  async function loadPuMaster() {
    [puM, puVen] = await Promise.all([get('pu_master'), get('pu_vendors', { all: '1' })]);
    $('puMe').textContent = puM.me ? `您的核准權限：${lvl(puM.me.level)}（${deptName(puM.me.dept_code)}）` : '您不在授權人員名單（可建立單據，不能核准）';
  }
  function initPu() {
    get('bankaccts').then((a) => { if (!nbAccts.length) nbAccts = a.filter((x) => x.active); }).catch(() => {});
    loadPuMaster().then(() => showPu('inbox')).catch((e) => toast(e.message, true));
  }
  document.querySelectorAll('#puNav button').forEach((b) => b.addEventListener('click', () => showPu(b.dataset.v)));
  async function showPu(v) {
    puView = v;
    document.querySelectorAll('#puNav button').forEach((x) => x.classList.toggle('on', x.dataset.v === v));
    try { await ({ inbox: puInbox, pr: puPRs, po: puPOs, recv: puRecvs, ap: puAPs, pay: puPays, rpt: puRpt, vendor: puVendors, master: puMaster })[v](); } catch (e) { toast(e.message, true); }
  }
  const refreshPu = () => showPu(puView);
  async function refreshInboxN() { try { const n = (await get('pu_inbox')).length; $('puInboxN').textContent = n ? `(${n})` : ''; } catch (e) { /* 略 */ } }

  /** 簽核紀錄 */
  const signHtml = (list) => (list && list.length ? `<h4>簽核紀錄</h4><div class="wrap"><table class="t"><thead><tr><th>時間</th><th>動作</th><th>人員</th><th>層級</th><th>說明</th></tr></thead><tbody>
    ${list.map((x) => `<tr><td>${esc(String(x.at).slice(0, 16).replace('T', ' '))}</td><td>${esc(x.action)}</td><td>${esc(x.emp_code)} ${esc(x.emp_name)}</td><td>${x.level ? esc(lvl(x.level)) : ''}</td><td>${esc(x.memo)}</td></tr>`).join('')}</tbody></table></div>` : '');
  /** 簽核按鈕（簽核中：核准、退回、撤回） */
  function signBtns(dt, d) {
    if (d.status !== '簽核中') return '';
    return `${puM.me ? '<button type="button" class="primary sgA">核准</button><button type="button" class="danger sgR">退回</button>' : ''}<button type="button" class="sgC">撤回</button>`;
  }
  function bindSign(dt, id, reopen) {
    const after = async (msg) => { toast(msg); await reopen(); refreshPu(); refreshInboxN(); };
    const b = (cls, fn) => { const x = $('mBody').querySelector(cls); if (x) x.onclick = (ev) => busy(ev.target, fn); };
    b('.sgA', async () => { await post({ op: 'pu_approve', doc_type: dt, id }); await after('已核准'); });
    b('.sgR', async () => { const m = prompt('退回原因：'); if (!m) return; await post({ op: 'pu_reject', doc_type: dt, id, memo: m }); await after('已退回'); });
    b('.sgC', async () => { await post({ op: 'pu_recall', doc_type: dt, id }); await after('已撤回，可修改後重新送簽'); });
    b('.sgV', async () => { const r = prompt(`作廢${DT[dt]}，請輸入原因：`); if (!r) return; await post({ op: 'pu_void', doc_type: dt, id, reason: r }); $('modal').classList.add('hidden'); toast('已作廢'); refreshPu(); refreshInboxN(); });
  }
  /** 存檔後的訊息 */
  const saveMsg = (d) => (d.approved ? `已核准（${lvl(d.need_level)}）` : d.need_level ? `已送簽，需 ${lvl(d.need_level)}核准${d.approve_note ? `；您無法直接核准：${d.approve_note}` : ''}` : '已存檔');

  // ── 待我簽核 ──
  async function puInbox() {
    const rows = await get('pu_inbox');
    $('puInboxN').textContent = rows.length ? `(${rows.length})` : '';
    $('puView').innerHTML = `<h3 class="sec">待我簽核</h3>${rows.length ? `<div class="wrap"><table class="t"><thead><tr><th>單據</th><th>號碼</th><th>日期</th><th>部門</th><th>廠商</th><th>說明</th><th class="n">金額</th><th>需核准</th><th></th></tr></thead><tbody>
      ${rows.map((r, i) => `<tr><td>${esc(r.label)}</td><td class="mono">${esc(r.no)}</td><td>${rocShow(r.day)}</td><td>${esc(r.dept_name)}</td><td>${esc(r.vendor_name)}</td><td>${esc(r.purpose)}</td>
        <td class="n money">${num(r.amount)}</td><td>${esc(lvl(r.need_level))}</td><td><button class="small primary ibGo" data-i="${i}">開啟</button></td></tr>`).join('')}</tbody></table></div>` : empty(puM.me ? '目前沒有待您簽核的單據' : '您不在授權人員名單，沒有可簽核的單據')}`;
    $('puView').querySelectorAll('.ibGo').forEach((b) => b.addEventListener('click', () => { const r = rows[Number(b.dataset.i)]; ({ PR: openPR, PO: openPO, AP: openAP })[r.doc_type](r.id).catch((e) => toast(e.message, true)); }));
  }

  // ── 品項明細編輯（請購、採購） ──
  function itemEditor(lines, ro) {
    const tr = (l) => `<tr data-pr="${l.pr_line_id || ''}"><td><select class="ilC">${catOpts(l.item_cat)}</select></td><td><input class="ilN" maxlength="60" value="${esc(l.item_name || '')}"></td>
      <td><input class="ilS" maxlength="100" value="${esc(l.spec || '')}"></td><td><input class="ilQ" inputmode="decimal" style="text-align:right" value="${l.qty ?? 1}"></td>
      <td><input class="ilU" maxlength="6" style="width:50px" value="${esc(l.unit || '')}"></td><td><input class="ilP" inputmode="numeric" style="text-align:right" value="${l.price ?? ''}"></td>
      <td class="n ilA">${num(Math.round(Number(l.qty || 0) * Number(l.price || 0)))}</td><td><button type="button" class="small ilDel">刪</button></td></tr>`;
    if (ro) {
      return `<div class="wrap"><table class="t"><thead><tr><th>#</th><th>類別</th><th>品名</th><th>規格</th><th class="n">數量</th><th>單位</th><th class="n">單價</th><th class="n">金額</th>${ro === 'po' ? '<th class="n">已驗收</th>' : ''}</tr></thead><tbody>
        ${lines.map((l) => `<tr><td>${l.line_no}</td><td>${esc(l.cat_name || l.item_cat)}</td><td>${esc(l.item_name)}</td><td>${esc(l.spec)}</td><td class="n">${num(l.qty)}</td><td>${esc(l.unit)}</td>
          <td class="n">${num(l.price)}</td><td class="n money">${num(l.amount)}</td>${ro === 'po' ? `<td class="n">${num(l.recv_qty)}</td>` : ''}</tr>`).join('')}</tbody></table></div>`;
    }
    return `<div class="wrap"><table class="t ed"><thead><tr><th>類別</th><th>品名</th><th>規格</th><th style="width:70px">數量</th><th>單位</th><th style="width:100px">單價（含稅）</th><th class="n">金額</th><th></th></tr></thead>
      <tbody id="ilBody">${(lines.length ? lines : [{}]).map(tr).join('')}</tbody></table></div>
      <div class="bar"><button type="button" id="ilAdd" class="small">加一列</button><span class="puTotal" id="ilTot" style="margin-left:auto"></span></div>`;
  }
  function bindItemEditor() {
    const body = $('ilBody');
    const recalc = () => {
      let tot = 0;
      body.querySelectorAll('tr').forEach((tr) => { const a = Math.round(Number(rd(tr.querySelector('.ilQ').value)) * Number(rd(tr.querySelector('.ilP').value))) || 0; tr.querySelector('.ilA').textContent = num(a); tot += a; });
      $('ilTot').textContent = `合計 ${num(tot)} 元`;
    };
    body.addEventListener('input', recalc);
    body.addEventListener('click', (e) => { if (e.target.classList.contains('ilDel')) { e.target.closest('tr').remove(); recalc(); } });
    $('ilAdd').onclick = () => { const tmp = document.createElement('tbody'); tmp.innerHTML = itemEditor([{}]).match(/<tbody id="ilBody">([\s\S]*?)<\/tbody>/)[1]; body.appendChild(tmp.firstElementChild); recalc(); };
    recalc();
  }
  const readItems = () => [...$('ilBody').querySelectorAll('tr')].map((tr) => ({ pr_line_id: tr.dataset.pr || null, item_cat: tr.querySelector('.ilC').value, item_name: tr.querySelector('.ilN').value,
    spec: tr.querySelector('.ilS').value, qty: rd(tr.querySelector('.ilQ').value), unit: tr.querySelector('.ilU').value, price: rd(tr.querySelector('.ilP').value) })).filter((l) => l.item_name.trim() || Number(l.price));
  const saveBtns = (id) => `<div class="form-actions"><button type="button" class="${id}" data-m="save">存檔（草稿）</button><button type="button" class="${id}" data-m="submit">存檔並送簽</button>
    ${puM.me ? `<button type="button" class="primary ${id}" data-m="approve">存檔、送簽並核准</button>` : ''}</div>`;

  // ── 請購 ──
  async function puPRs() {
    $('puView').innerHTML = `<h3 class="sec">請購單 <small class="hint">請購核准後轉採購單；同一位操作者可連續完成</small></h3>
      <div class="bar"><label>狀態 <select id="prSt"><option value="">全部</option><option>草稿</option><option>簽核中</option><option>已核准</option><option>退回</option><option>已轉採購</option><option>作廢</option></select></label>
      <label>部門 <select id="prDept"><option value="">全部</option>${deptOpts('')}</select></label><label>關鍵字 <input id="prKw" style="width:140px"></label>
      <button type="button" id="btnPrQ">查詢</button><button type="button" id="btnPrNew" class="primary">新增請購…</button></div><div id="prOut"></div>`;
    const load = async () => {
      const rows = await get('pu_prs', { status: $('prSt').value, dept: $('prDept').value, kw: $('prKw').value.trim() });
      $('prOut').innerHTML = rows.length ? `<div class="wrap"><table class="t"><thead><tr><th>請購單號</th><th>請購日</th><th>部門</th><th>請購人</th><th>用途</th><th class="n">金額</th><th>狀態</th><th>採購單</th><th></th></tr></thead><tbody>
        ${rows.map((r) => `<tr${r.status === '作廢' ? ' class="muted"' : ''}><td class="mono">${esc(r.pr_no)}</td><td>${rocShow(r.req_date)}</td><td>${esc(r.dept_name)}</td><td>${esc(r.requester)}</td><td>${esc(r.purpose)}</td>
          <td class="n money">${num(r.amount)}</td><td>${tag(r.status)}</td><td class="mono">${esc(r.po_no || '')}</td><td><button class="small prGo" data-id="${r.id}">開啟</button></td></tr>`).join('')}</tbody></table></div>` : empty('查無請購單');
      $('prOut').querySelectorAll('.prGo').forEach((b) => b.addEventListener('click', () => openPR(Number(b.dataset.id)).catch((e) => toast(e.message, true))));
    };
    $('btnPrQ').onclick = (e) => busy(e.target, load);
    $('prSt').onchange = $('prDept').onchange = () => load().catch((e) => toast(e.message, true));
    $('btnPrNew').onclick = () => prForm(null);
    await load();
  }
  function prForm(d) {
    modal(d ? `修改請購單　${d.pr_no}` : '新增請購單', `<div class="form">
      <label class="r" for="prfDept">請購部門</label><select id="prfDept">${deptOpts(d ? d.dept_code : (puM.me && puM.me.dept_code) || '')}</select>
      <label class="r" for="prfReq">請購人</label><input id="prfReq" maxlength="30" value="${esc(d ? d.requester : (me && me.name) || '')}">
      <label class="r" for="prfDate">請購日</label><input id="prfDate" class="d7" maxlength="7" value="${roc(d ? d.req_date : today)}">
      <label class="r" for="prfNeed">需用日</label><input id="prfNeed" class="d7" maxlength="7" value="${d && d.need_date ? roc(d.need_date) : ''}">
      <label class="r" for="prfPur">用途</label><input id="prfPur" maxlength="100" value="${esc(d ? d.purpose : '')}"></div>
      <h4>品項</h4>${itemEditor(d ? d.lines : [], false)}
      <p class="hint">單價請填含稅金額（進項稅額不能扣抵）。資產類品項單價達 ${num((puM.params.find((p) => p.key === 'fa_threshold') || {}).value)} 元，驗收時會自動建財產卡片。</p>${saveBtns('prSave')}`, true);
    bindItemEditor();
    $('mBody').querySelectorAll('.prSave').forEach((b) => b.addEventListener('click', () => busy(b, async () => {
      const r = await post({ op: 'pu_pr', id: d ? d.id : null, dept_code: $('prfDept').value, requester: $('prfReq').value, req_date: $('prfDate').value, need_date: $('prfNeed').value,
        purpose: $('prfPur').value, lines: readItems(), submit: b.dataset.m !== 'save', approve: b.dataset.m === 'approve' });
      toast(`${r.pr_no}：${saveMsg(r)}`); await openPR(r.id); refreshPu(); refreshInboxN();
    })));
  }
  async function openPR(id) {
    const d = await get('pu_pr', { id });
    if (['草稿', '退回'].includes(d.status)) {
      prForm(d);
      $('mBody').insertAdjacentHTML('beforeend', `${d.status === '退回' ? '<p class="warn">已退回，請依簽核意見修改後重新送簽。</p>' : ''}<div class="sp-actions"><button type="button" class="danger sgV">作廢</button></div>${signHtml(d.signs)}`);
      bindSign('PR', id, () => openPR(id));
      return;
    }
    modal(`請購單　${d.pr_no}`, `<div class="kv"><div><span>狀態</span>${tag(d.status)}</div><div><span>部門</span>${esc(d.dept_name)}</div><div><span>請購人</span>${esc(d.requester)}</div>
      <div><span>請購日</span>${rocShow(d.req_date)}</div><div><span>需用日</span>${rocShow(d.need_date)}</div><div><span>金額</span><b>${num(d.amount)}</b>${d.need_level ? `（需${esc(lvl(d.need_level))}）` : ''}</div>
      <div style="grid-column:1/-1"><span>用途</span>${esc(d.purpose)}</div>${d.pos.length ? `<div style="grid-column:1/-1"><span>採購單</span>${d.pos.map((p) => `<a href="#" class="prPo mono" data-id="${p.id}">${esc(p.po_no)}</a>（${esc(p.status)}）`).join('、')}</div>` : ''}</div>
      ${itemEditor(d.lines, 'pr')}
      <div class="sp-actions">${signBtns('PR', d)}${d.status === '已核准' ? `<label>廠商 <select id="prVen">${venOpts('')}</select></label><button type="button" class="primary" id="prToPo">轉採購單</button>
        <button type="button" class="danger sgV">作廢</button>` : ''}</div>${signHtml(d.signs)}`, true);
    bindSign('PR', id, () => openPR(id));
    $('mBody').querySelectorAll('.prPo').forEach((x) => x.addEventListener('click', (ev) => { ev.preventDefault(); openPO(Number(x.dataset.id)); }));
    if ($('prToPo')) $('prToPo').onclick = (ev) => busy(ev.target, async () => { const r = await post({ op: 'pu_po_from_pr', pr_id: id, vendor_code: $('prVen').value }); toast(`已建立採購單 ${r.po_no}（草稿），請確認單價與報價後送簽`); await openPO(r.id); refreshPu(); });
  }

  // ── 採購 ──
  async function puPOs() {
    $('puView').innerHTML = `<h3 class="sec">採購單 <small class="hint">由已核准的請購單轉入；達報價門檻需附報價</small></h3>
      <div class="bar"><label>狀態 <select id="poSt"><option value="">全部</option><option>草稿</option><option>簽核中</option><option>已核准</option><option>退回</option><option>待驗收</option><option>部分驗收</option><option>已驗收</option><option>結案</option><option>作廢</option></select></label>
      <label>廠商 <select id="poVen">${venOpts('').replace('— 選廠商 —', '全部')}</select></label><label>關鍵字 <input id="poKw" style="width:140px"></label><button type="button" id="btnPoQ">查詢</button></div><div id="poOut"></div>`;
    const load = async () => {
      const rows = await get('pu_pos', { status: $('poSt').value, vendor: $('poVen').value, kw: $('poKw').value.trim() });
      $('poOut').innerHTML = rows.length ? poTable(rows) : empty('查無採購單');
      $('poOut').querySelectorAll('.poGo').forEach((b) => b.addEventListener('click', () => openPO(Number(b.dataset.id)).catch((e) => toast(e.message, true))));
    };
    $('btnPoQ').onclick = (e) => busy(e.target, load);
    $('poSt').onchange = $('poVen').onchange = () => load().catch((e) => toast(e.message, true));
    await load();
  }
  const poTable = (rows, btn = '開啟') => `<div class="wrap"><table class="t"><thead><tr><th>採購單號</th><th>採購日</th><th>部門</th><th>廠商</th><th>請購單</th><th class="n">金額</th><th>狀態</th><th></th></tr></thead><tbody>
    ${rows.map((r) => `<tr${r.status === '作廢' ? ' class="muted"' : ''}><td class="mono">${esc(r.po_no)}</td><td>${rocShow(r.po_date)}</td><td>${esc(r.dept_name)}</td><td>${esc(r.vendor_name)}</td><td class="mono">${esc(r.pr_no || '')}</td>
      <td class="n money">${num(r.amount)}</td><td>${tag(r.status)}</td><td><button class="small poGo" data-id="${r.id}">${btn}</button></td></tr>`).join('')}</tbody></table></div>`;
  async function openPO(id) {
    const d = await get('pu_po', { id });
    const qmin = (puM.params.find((p) => p.key === 'quote_min') || {}).value; const qcnt = (puM.params.find((p) => p.key === 'quote_count') || {}).value;
    if (['草稿', '退回'].includes(d.status)) {
      const qs = d.quotes.length ? d.quotes : [{ vendor_name: d.vendor_name, amount: d.amount, selected: true }];
      const qtr = (x, i) => `<tr><td><input class="qN" maxlength="60" value="${esc(x.vendor_name || '')}"></td><td><input class="qA" inputmode="numeric" style="text-align:right" value="${x.amount ?? ''}"></td>
        <td><input class="qD d7" maxlength="7" value="${x.quote_date ? roc(x.quote_date) : ''}"></td><td class="c"><input type="radio" name="qSel" class="qS" value="${i}"${x.selected ? ' checked' : ''}></td><td><input class="qM" maxlength="100" value="${esc(x.memo || '')}"></td></tr>`;
      modal(`採購單　${d.po_no}`, `${d.status === '退回' ? '<p class="warn">已退回，請依簽核意見修改後重新送簽。</p>' : ''}<div class="form">
        <label class="r">請購單</label><div class="mono">${esc(d.pr_no || '')}　${esc(d.dept_name)}</div>
        <label class="r" for="pofVen">廠商</label><select id="pofVen">${venOpts(d.vendor_code)}</select>
        <label class="r" for="pofDate">採購日</label><input id="pofDate" class="d7" maxlength="7" value="${roc(d.po_date)}">
        <label class="r" for="pofDel">交貨日</label><input id="pofDel" class="d7" maxlength="7" value="${d.deliver_date ? roc(d.deliver_date) : ''}">
        <label class="r" for="pofMemo">備註</label><input id="pofMemo" maxlength="100" value="${esc(d.memo)}"></div>
        <h4>品項</h4>${itemEditor(d.lines, false)}
        <h4>報價 <small class="hint">採購金額達 ${num(qmin)} 元需附 ${num(qcnt)} 家報價並勾選得標；不足請填說明</small></h4>
        <div class="wrap"><table class="t ed"><thead><tr><th>報價廠商</th><th>金額</th><th>報價日</th><th>得標</th><th>說明</th></tr></thead><tbody id="qBody">${[...qs, {}, {}].slice(0, Math.max(qs.length, Number(qcnt) || 3)).map(qtr).join('')}</tbody></table></div>
        <div class="bar"><button type="button" class="small" id="qAdd">加一家</button><label>報價不足說明 <input id="pofQr" maxlength="100" style="width:280px" value="${esc(d.quote_reason)}" placeholder="例：原廠獨家、延續合約"></label></div>
        ${saveBtns('poSave')}<div class="sp-actions"><button type="button" class="danger sgV">作廢</button></div>${signHtml(d.signs)}`, true);
      bindItemEditor();
      $('qAdd').onclick = () => { const k = $('qBody').children.length; $('qBody').insertAdjacentHTML('beforeend', qtr({}, k)); };
      $('mBody').querySelectorAll('.poSave').forEach((b) => b.addEventListener('click', () => busy(b, async () => {
        const quotes = [...$('qBody').querySelectorAll('tr')].map((tr) => ({ vendor_name: tr.querySelector('.qN').value, amount: rd(tr.querySelector('.qA').value), quote_date: tr.querySelector('.qD').value,
          selected: tr.querySelector('.qS').checked, memo: tr.querySelector('.qM').value })).filter((x) => x.vendor_name.trim());
        const r = await post({ op: 'pu_po', id, vendor_code: $('pofVen').value, po_date: $('pofDate').value, deliver_date: $('pofDel').value, memo: $('pofMemo').value,
          quote_reason: $('pofQr').value, lines: readItems(), quotes, submit: b.dataset.m !== 'save', approve: b.dataset.m === 'approve' });
        toast(`${r.po_no}：${saveMsg(r)}`); await openPO(id); refreshPu(); refreshInboxN();
      })));
      bindSign('PO', id, () => openPO(id));
      return;
    }
    modal(`採購單　${d.po_no}`, `<div class="kv"><div><span>狀態</span>${tag(d.status)}</div><div><span>廠商</span>${esc(d.vendor_name)}</div><div><span>部門</span>${esc(d.dept_name)}</div>
      <div><span>採購日</span>${rocShow(d.po_date)}</div><div><span>交貨日</span>${rocShow(d.deliver_date)}</div><div><span>金額</span><b>${num(d.amount)}</b>${d.need_level ? `（需${esc(lvl(d.need_level))}）` : ''}</div>
      <div><span>請購單</span>${esc(d.pr_no || '')}</div>${d.quote_reason ? `<div><span>報價說明</span>${esc(d.quote_reason)}</div>` : ''}${d.memo ? `<div><span>備註</span>${esc(d.memo)}</div>` : ''}</div>
      ${itemEditor(d.lines, 'po')}
      ${d.quotes.length ? `<h4>報價</h4><p>${d.quotes.map((x) => `${x.selected ? '<b>✓ ' : ''}${esc(x.vendor_name)} ${num(x.amount)}${x.selected ? '</b>' : ''}`).join('　')}</p>` : ''}
      ${d.recvs.length ? `<h4>驗收</h4><p>${d.recvs.map((r) => `<a href="#" class="poRc mono" data-id="${r.id}">${esc(r.recv_no)}</a> ${rocShow(r.recv_date)} ${num(r.amount)}${r.status === '作廢' ? '（作廢）' : ''}`).join('　')}</p>` : ''}
      <div class="sp-actions">${signBtns('PO', d)}${['已核准', '部分驗收'].includes(d.status) ? '<button type="button" class="primary" id="poRecv">驗收…</button>' : ''}
        ${d.status === '部分驗收' ? '<button type="button" id="poClose">結案（不再交貨）</button>' : ''}${['已核准'].includes(d.status) ? '<button type="button" class="danger sgV">作廢</button>' : ''}</div>${signHtml(d.signs)}`, true);
    bindSign('PO', id, () => openPO(id));
    $('mBody').querySelectorAll('.poRc').forEach((x) => x.addEventListener('click', (ev) => { ev.preventDefault(); openRecv(Number(x.dataset.id)); }));
    if ($('poRecv')) $('poRecv').onclick = () => recvForm(d);
    if ($('poClose')) $('poClose').onclick = (ev) => { const r = prompt('結案原因：'); if (r) busy(ev.target, async () => { await post({ op: 'pu_po_close', id, reason: r }); toast('已結案'); await openPO(id); refreshPu(); }); };
  }

  // ── 驗收 ──
  function recvForm(po) {
    const th = po.fa_threshold;
    const open = po.lines.filter((l) => l.qty > l.recv_qty);
    modal(`驗收　${po.po_no}　${po.vendor_name}`, `<div class="form"><label class="r" for="rcDate">驗收日</label><input id="rcDate" class="d7" maxlength="7" value="${roc(today)}">
      <label class="r" for="rcBy">驗收人</label><input id="rcBy" maxlength="30" value="${esc((me && me.name) || '')}"><label class="r" for="rcMemo">備註</label><input id="rcMemo" maxlength="100"></div>
      <div class="wrap"><table class="t ed"><thead><tr><th>品名</th><th class="n">單價</th><th class="n">未驗收</th><th style="width:80px">本次驗收</th><th>存放地點</th><th>保管人</th></tr></thead><tbody>
      ${open.map((l) => { const fa = l.fa_category && l.price >= th; return `<tr data-id="${l.id}"><td>${esc(l.item_name)} ${esc(l.spec)}${fa ? '<br><small class="warn">單價達門檻：每件建一張財產卡片</small>' : ''}</td><td class="n">${num(l.price)}</td>
        <td class="n">${num(l.qty - l.recv_qty)} ${esc(l.unit)}</td><td><input class="rcQ" inputmode="decimal" style="text-align:right" value="${l.qty - l.recv_qty}"></td>
        <td>${fa ? '<input class="rcL" maxlength="40">' : '<input class="rcL" type="hidden">'}</td><td>${fa ? '<input class="rcC" maxlength="30">' : '<input class="rcC" type="hidden">'}</td></tr>`; }).join('')}</tbody></table></div>
      <p class="hint">財產卡片的標籤號可在「固定資產」補登；資產由請款傳票入帳（借 資產科目），不另開取得傳票。</p>
      <div class="form-actions"><button type="button" class="primary" id="rcGo">確定驗收</button></div>`, true);
    $('rcGo').onclick = (ev) => busy(ev.target, async () => {
      const lines = [...$('mBody').querySelectorAll('tr[data-id]')].map((tr) => ({ po_line_id: Number(tr.dataset.id), qty: rd(tr.querySelector('.rcQ').value), location: tr.querySelector('.rcL').value, custodian: tr.querySelector('.rcC').value }));
      const r = await post({ op: 'pu_recv', po_id: po.id, recv_date: $('rcDate').value, receiver: $('rcBy').value, memo: $('rcMemo').value, lines });
      toast(`驗收 ${r.recv_no} 完成${r.assets ? `，已建立 ${r.assets} 張財產卡片` : ''}`); await openRecv(r.id); refreshPu();
    });
  }
  async function openRecv(id) {
    const r = await get('pu_recv', { id });
    modal(`驗收單　${r.recv_no}`, `<div class="kv"><div><span>狀態</span>${tag(r.status)}</div><div><span>採購單</span>${esc(r.po_no)}</div><div><span>廠商</span>${esc(r.vendor_name)}</div>
      <div><span>驗收日</span>${rocShow(r.recv_date)}</div><div><span>驗收人</span>${esc(r.receiver)}</div>${r.memo ? `<div><span>備註</span>${esc(r.memo)}</div>` : ''}</div>
      <div class="wrap"><table class="t"><thead><tr><th>品名</th><th class="n">數量</th><th class="n">金額</th><th>財產卡片</th><th>請款單</th></tr></thead><tbody>
      ${r.lines.map((l) => `<tr><td>${esc(l.item_name)} ${esc(l.spec)}</td><td class="n">${num(l.qty)} ${esc(l.unit)}</td><td class="n money">${num(l.amount)}</td>
        <td class="mono">${l.assets.map((a) => esc(a.asset_no)).join('<br>')}</td><td class="mono">${esc(l.ap_no || '')}</td></tr>`).join('')}</tbody></table></div>
      <div class="sp-actions">${r.status === '有效' && !r.lines.some((l) => l.ap_no) ? '<button type="button" class="danger" id="rcVoid">作廢驗收</button>' : ''}</div>`, true);
    if ($('rcVoid')) $('rcVoid').onclick = (ev) => { const x = prompt('作廢驗收（財產卡片一併作廢）。原因：'); if (x) busy(ev.target, async () => { await post({ op: 'pu_recv_void', id, reason: x }); toast('已作廢'); await openRecv(id); refreshPu(); }); };
  }
  async function puRecvs() {
    const [pos, ub] = await Promise.all([get('pu_pos', { status: '待驗收' }), get('pu_unbilled')]);
    $('puView').innerHTML = `<h3 class="sec">待驗收的採購單</h3>${pos.length ? poTable(pos, '驗收…') : empty('沒有待驗收的採購單')}
      <h3 class="sec">已驗收、尚未請款 <small class="hint">月底若金額重大，請以人工傳票估列應付費用</small></h3>
      ${ub.length ? `<div class="wrap"><table class="t"><thead><tr><th>驗收單</th><th>驗收日</th><th>採購單</th><th>廠商</th><th>品名</th><th class="n">數量</th><th class="n">金額</th><th>財產</th></tr></thead><tbody>
        ${ub.map((u) => `<tr><td class="mono"><a href="#" class="ubRc" data-no="${esc(u.recv_no)}">${esc(u.recv_no)}</a></td><td>${rocShow(u.recv_date)}</td><td class="mono">${esc(u.po_no)}</td><td>${esc(u.vendor_name)}</td>
          <td>${esc(u.item_name)}</td><td class="n">${num(u.qty)}</td><td class="n money">${num(u.amount)}</td><td>${u.fa_ids.length ? `${u.fa_ids.length} 件` : ''}</td></tr>`).join('')}</tbody></table></div>` : empty('沒有')}`;
    $('puView').querySelectorAll('.poGo').forEach((b) => b.addEventListener('click', () => get('pu_po', { id: Number(b.dataset.id) }).then(recvForm).catch((e) => toast(e.message, true))));
  }

  // ── 請款 ──
  async function puAPs() {
    $('puView').innerHTML = `<h3 class="sec">請款單（應付帳款） <small class="hint">依驗收請款，或房租、水電、郵電、顧問費等直接請款</small></h3>
      <div class="bar"><label>狀態 <select id="apSt"><option value="">全部</option><option>草稿</option><option>簽核中</option><option>已核准</option><option>退回</option><option>已付款</option><option>作廢</option></select></label>
      <label>廠商 <select id="apVen">${venOpts('').replace('— 選廠商 —', '全部')}</select></label><label>關鍵字 <input id="apKw" style="width:140px"></label>
      <button type="button" id="btnApQ">查詢</button><button type="button" id="btnApNew" class="primary">新增請款…</button></div><div id="apOut"></div>`;
    const load = async () => {
      const rows = await get('pu_aps', { status: $('apSt').value, vendor: $('apVen').value, kw: $('apKw').value.trim() });
      $('apOut').innerHTML = rows.length ? apTable(rows) : empty('查無請款單');
      $('apOut').querySelectorAll('.apGo').forEach((b) => b.addEventListener('click', () => openAP(Number(b.dataset.id)).catch((e) => toast(e.message, true))));
    };
    $('btnApQ').onclick = (e) => busy(e.target, load);
    $('apSt').onchange = $('apVen').onchange = () => load().catch((e) => toast(e.message, true));
    $('btnApNew').onclick = () => apForm(null).catch((e) => toast(e.message, true));
    await load();
  }
  const apTable = (rows, pick) => `<div class="wrap"><table class="t"><thead><tr>${pick ? '<th><input type="checkbox" id="payAll"></th>' : ''}<th>請款單號</th><th>立帳日</th><th>廠商</th><th>發票</th><th>到期日</th>
    <th class="n">金額</th><th class="n">代扣</th><th class="n">實付</th><th>狀態</th><th>傳票</th><th></th></tr></thead><tbody>
    ${rows.map((r) => `<tr${r.status === '作廢' ? ' class="muted"' : ''}>${pick ? `<td><input type="checkbox" class="payPick" value="${r.id}"${r.has_account ? '' : ' disabled title="廠商沒有匯款帳戶"'}></td>` : ''}
      <td class="mono">${esc(r.ap_no)}</td><td>${rocShow(r.ap_date)}</td><td>${esc(r.vendor_name)}${r.has_account === false ? '<br><small class="warn">無匯款帳戶</small>' : ''}</td><td>${esc(r.inv_no)}</td>
      <td${pick && r.due_date <= today ? ' class="warn"' : ''}>${rocShow(r.due_date)}</td><td class="n money">${num(r.amount)}</td><td class="n">${nz(r.wht + r.nhi)}</td><td class="n money">${num(r.net)}</td>
      <td>${tag(r.status)}</td><td class="mono">${esc(r.voucher_no || '')}</td><td><button class="small apGo" data-id="${r.id}">開啟</button></td></tr>`).join('')}</tbody></table></div>`;
  async function apForm(d) {
    const vc0 = d ? d.vendor_code : '';
    modal(d ? `修改請款單　${d.ap_no}` : '新增請款單', `${d && d.status === '退回' ? '<p class="warn">已退回，請依簽核意見修改後重新送簽。</p>' : ''}<div class="form">
      <label class="r" for="apfVen">廠商</label><select id="apfVen">${venOpts(vc0)}</select>
      <label class="r" for="apfDept">部門</label><select id="apfDept">${deptOpts(d ? d.dept_code : (puM.me && puM.me.dept_code) || '')}</select>
      <label class="r" for="apfDate">立帳日</label><input id="apfDate" class="d7" maxlength="7" value="${roc(d ? d.ap_date : today)}">
      <label class="r" for="apfInv">發票／收據號碼</label><input id="apfInv" maxlength="20" value="${esc(d ? d.inv_no : '')}">
      <label class="r" for="apfInvD">發票日</label><input id="apfInvD" class="d7" maxlength="7" value="${d && d.inv_date ? roc(d.inv_date) : ''}">
      <label class="r" for="apfDue">付款到期日</label><input id="apfDue" class="d7" maxlength="7" value="${d ? roc(d.due_date) : ''}" placeholder="空白＝發票日＋付款天數">
      <label class="r apfInc" for="apfInc">所得類別</label><select id="apfInc" class="apfInc">${incOpts(d ? d.income_type : '')}</select>
      <label class="r" for="apfMemo">備註</label><input id="apfMemo" maxlength="100" value="${esc(d ? d.memo : '')}"></div>
      <h4>已驗收未請款 <small class="hint">勾選加入請款（金額可依發票調整）</small></h4><div id="apfUb"></div>
      <h4>請款明細</h4><div class="wrap"><table class="t ed"><thead><tr><th>來源</th><th>類別</th><th>說明</th><th>費用部門</th><th style="width:110px">金額（含稅）</th><th></th></tr></thead><tbody id="alBody"></tbody></table></div>
      <div class="bar"><button type="button" class="small" id="alAdd">加一列（直接請款）</button><span class="puTotal" id="alTot" style="margin-left:auto"></span></div>
      <p class="hint">個人（律師、會計師、房東等）付款時代扣所得稅 ${Math.round(((puM.params.find((p) => p.key === 'wht_rate') || {}).value || 0) * 100)}%，執行業務、稿費、租金單次達 ${num((puM.params.find((p) => p.key === 'nhi_min') || {}).value)} 元另扣補充保費。</p>
      ${saveBtns('apSave')}${d ? `<div class="sp-actions"><button type="button" class="danger sgV">作廢</button></div>${signHtml(d.signs)}` : ''}`, true);
    const alRow = (l) => `<tr data-rl="${l.recv_line_id || ''}"><td>${l.recv_line_id ? `<small>驗收</small><br><span class="mono">${esc(l.src || '')}</span>` : '<small>直接</small>'}</td>
      <td>${l.recv_line_id ? `${esc(l.cat_name || l.item_cat)}<input type="hidden" class="alC" value="${esc(l.item_cat)}">` : `<select class="alC">${catOpts(l.item_cat)}</select>`}</td>
      <td><input class="alD" maxlength="100" value="${esc(l.description || '')}"></td><td><select class="alDp"><option value="">（同表頭）</option>${deptOpts(l.dept_code || '')}</select></td>
      <td><input class="alA" inputmode="numeric" style="text-align:right" value="${l.amount ?? ''}"></td><td><button type="button" class="small alDel">刪</button></td></tr>`;
    const body = $('alBody');
    const recalc = () => { const t = [...body.querySelectorAll('.alA')].reduce((s, x) => s + (Number(rd(x.value)) || 0), 0); $('alTot').textContent = `合計 ${num(t)} 元`; };
    const incShow = () => { const v = puVen.find((x) => x.code === $('apfVen').value); document.querySelectorAll('.apfInc').forEach((x) => x.classList.toggle('hidden', !(v && v.kind === '個人'))); if (v && v.kind === '個人' && !d) $('apfInc').value = v.income_type || ''; };
    let ub = [];
    const loadUb = async () => {
      const vc = $('apfVen').value;
      ub = vc ? await get('pu_unbilled', { vendor: vc }) : [];
      const inBody = new Set([...body.querySelectorAll('tr')].map((tr) => tr.dataset.rl).filter(Boolean));
      $('apfUb').innerHTML = ub.length ? `<div class="wrap"><table class="t"><thead><tr><th></th><th>驗收單</th><th>驗收日</th><th>採購單</th><th>品名</th><th class="n">金額</th></tr></thead><tbody>
        ${ub.map((u, i) => `<tr><td><input type="checkbox" class="ubPick" data-i="${i}"${inBody.has(String(u.recv_line_id)) ? ' checked disabled' : ''}></td><td class="mono">${esc(u.recv_no)}</td><td>${rocShow(u.recv_date)}</td><td class="mono">${esc(u.po_no)}</td>
          <td>${esc(u.item_name)}${u.fa_ids.length ? `（財產 ${u.fa_ids.length} 件）` : ''}</td><td class="n">${num(u.amount)}</td></tr>`).join('')}</tbody></table></div>` : empty(vc ? '這家廠商沒有待請款的驗收' : '請先選廠商');
      $('apfUb').querySelectorAll('.ubPick').forEach((c) => c.addEventListener('change', () => {
        const u = ub[Number(c.dataset.i)];
        if (c.checked) { body.insertAdjacentHTML('beforeend', alRow({ recv_line_id: u.recv_line_id, src: u.recv_no, item_cat: u.item_cat, cat_name: u.cat_name, description: `${u.item_name}（${u.recv_no}）`, dept_code: u.dept_code, amount: u.amount })); c.disabled = true; recalc(); }
      }));
    };
    if (d) d.lines.forEach((l) => body.insertAdjacentHTML('beforeend', alRow({ ...l, src: l.recv_line_id ? '驗收' : '' })));
    body.addEventListener('input', recalc);
    body.addEventListener('click', (e) => { if (e.target.classList.contains('alDel')) { e.target.closest('tr').remove(); recalc(); loadUb(); } });
    $('alAdd').onclick = () => { body.insertAdjacentHTML('beforeend', alRow({})); recalc(); };
    $('apfVen').onchange = () => { incShow(); body.querySelectorAll('tr[data-rl]:not([data-rl=""])').forEach((tr) => tr.remove()); recalc(); loadUb().catch((e) => toast(e.message, true)); };
    incShow(); recalc(); await loadUb();
    $('mBody').querySelectorAll('.apSave').forEach((b) => b.addEventListener('click', () => busy(b, async () => {
      const lines = [...body.querySelectorAll('tr')].map((tr) => ({ recv_line_id: tr.dataset.rl ? Number(tr.dataset.rl) : null, item_cat: tr.querySelector('.alC').value, description: tr.querySelector('.alD').value,
        dept_code: tr.querySelector('.alDp').value, amount: rd(tr.querySelector('.alA').value) }));
      const r = await post({ op: 'pu_ap', id: d ? d.id : null, vendor_code: $('apfVen').value, dept_code: $('apfDept').value, ap_date: $('apfDate').value, inv_no: $('apfInv').value,
        inv_date: $('apfInvD').value, due_date: $('apfDue').value, income_type: $('apfInc').value, memo: $('apfMemo').value, lines, submit: b.dataset.m !== 'save', approve: b.dataset.m === 'approve' });
      toast(`${r.ap_no}：${saveMsg(r)}${r.wht || r.nhi ? `；代扣所得稅 ${num(r.wht)}、補充保費 ${num(r.nhi)}，實付 ${num(r.net)}` : ''}`); await openAP(r.id); refreshPu(); refreshInboxN();
    })));
    if (d) bindSign('AP', d.id, () => openAP(d.id));
  }
  async function openAP(id) {
    const d = await get('pu_ap', { id });
    if (['草稿', '退回'].includes(d.status)) return apForm(d);
    modal(`請款單　${d.ap_no}`, `<div class="kv"><div><span>狀態</span>${tag(d.status)}</div><div><span>廠商</span>${esc(d.vendor_name)}${d.vendor_kind === '個人' ? '（個人）' : ''}</div><div><span>部門</span>${esc(d.dept_name)}</div>
      <div><span>立帳日</span>${rocShow(d.ap_date)}</div><div><span>發票</span>${esc(d.inv_no)} ${rocShow(d.inv_date)}</div><div><span>到期日</span>${rocShow(d.due_date)}</div>
      <div><span>金額</span><b>${num(d.amount)}</b>${d.need_level ? `（需${esc(lvl(d.need_level))}）` : ''}</div>
      ${d.income_type ? `<div><span>所得類別</span>${esc(d.income_type)} ${esc(puM.income[d.income_type] || '')}</div><div><span>代扣所得稅</span>${num(d.wht)}</div><div><span>補充保費</span>${num(d.nhi)}</div>` : ''}
      <div><span>實付</span><b>${num(d.net)}</b></div><div><span>立帳傳票</span>${d.voucher_no ? `<a href="#" class="apV mono">${esc(d.voucher_no)}</a>` : '待開立（核准後在「傳票開立」）'}</div>
      ${d.pay_no ? `<div><span>付款</span>${esc(d.pay_no)} ${rocShow(d.pay_date)}</div>` : ''}${d.memo ? `<div><span>備註</span>${esc(d.memo)}</div>` : ''}</div>
      <div class="wrap"><table class="t"><thead><tr><th>#</th><th>說明</th><th>類別</th><th>科目</th><th>部門</th><th class="n">金額</th></tr></thead><tbody>
      ${d.lines.map((l) => `<tr><td>${l.line_no}</td><td>${esc(l.description)}${l.fa_ids.length ? `<br><small>財產 ${l.fa_ids.length} 件</small>` : ''}</td><td>${esc(l.cat_name)}</td><td>${esc(l.account_code)} ${esc(l.account_name)}</td><td>${esc(l.dept_name)}</td><td class="n money">${num(l.amount)}</td></tr>`).join('')}</tbody></table></div>
      <div class="sp-actions">${signBtns('AP', d)}${d.status === '已核准' && !d.voucher_no ? '<button type="button" class="danger sgV">作廢</button>' : ''}</div>${signHtml(d.signs)}`, true);
    bindSign('AP', id, () => openAP(id));
    const v = $('mBody').querySelector('.apV'); if (v) v.onclick = (ev) => { ev.preventDefault(); openVoucher(d.voucher_no); };
  }

  // ── 付款 ──
  async function puPays() {
    $('puView').innerHTML = `<h3 class="sec">待付款 <small class="hint">已核准的請款單；以匯款為主，勾選後登錄付款（每家廠商一筆銀存支出）</small></h3>
      <div class="bar"><label>到期日至 <input id="pyDue" class="d7" maxlength="7" style="width:80px" placeholder="全部"></label><button type="button" id="btnPyQ">查詢</button>
      <label>付款日 <input id="pyDate" class="d7" maxlength="7" value="${roc(today)}" style="width:80px"></label><label>付款帳戶 <select id="pyBank">${bankOpts()}</select></label>
      <button type="button" id="btnPyGo" class="primary">登錄付款</button><span id="pySum" class="hint"></span></div><div id="pyOut"></div>
      <h3 class="sec">付款紀錄</h3><div id="pyHist"></div>`;
    let rows = [];
    const sum = () => { const ids = [...document.querySelectorAll('.payPick:checked')].map((x) => Number(x.value)); const t = rows.filter((r) => ids.includes(r.id)).reduce((s, r) => s + r.net, 0); $('pySum').textContent = ids.length ? `已選 ${ids.length} 筆、實付 ${num(t)} 元` : ''; return ids; };
    const load = async () => {
      rows = await get('pu_aps', { status: '待付款', due_to: $('pyDue').value });
      $('pyOut').innerHTML = rows.length ? apTable(rows, true) : empty('沒有待付款的請款單');
      $('pyOut').addEventListener('change', (e) => { if (e.target.id === 'payAll') document.querySelectorAll('.payPick:not(:disabled)').forEach((x) => { x.checked = e.target.checked; }); sum(); });
      $('pyOut').querySelectorAll('.apGo').forEach((b) => b.addEventListener('click', () => openAP(Number(b.dataset.id)).catch((e) => toast(e.message, true))));
      const h = await get('pu_pays');
      $('pyHist').innerHTML = h.length ? `<div class="wrap"><table class="t"><thead><tr><th>付款單號</th><th>付款日</th><th>帳戶</th><th class="n">筆數</th><th class="n">實付</th><th>狀態</th><th>傳票</th><th></th></tr></thead><tbody>
        ${h.map((p) => `<tr${p.status === '取消' ? ' class="muted"' : ''}><td class="mono">${esc(p.pay_no)}</td><td>${rocShow(p.pay_date)}</td><td>${esc(p.bank_code)} ${esc(p.bank_name)}</td><td class="n">${p.cnt}</td>
          <td class="n money">${num(p.amount)}</td><td>${tag(p.status)}</td><td class="mono">${esc(p.voucher_no || '')}</td><td><button class="small pyGo" data-id="${p.id}">匯款明細</button></td></tr>`).join('')}</tbody></table></div>` : '';
      $('pyHist').querySelectorAll('.pyGo').forEach((b) => b.addEventListener('click', () => openPay(Number(b.dataset.id)).catch((e) => toast(e.message, true))));
    };
    $('btnPyQ').onclick = (e) => busy(e.target, load);
    $('btnPyGo').onclick = (e) => busy(e.target, async () => {
      const ids = sum(); if (!ids.length) throw new Error('請勾選要付款的請款單');
      if (!confirm(`登錄付款 ${ids.length} 筆？（請確認已實際匯出）`)) return;
      const r = await post({ op: 'pu_pay', ap_ids: ids, pay_date: $('pyDate').value, bank_code: $('pyBank').value });
      toast(`付款 ${r.pay_no}：${r.vendors} 家、${num(r.amount)} 元；付款傳票在「傳票開立」開立`); await load(); openPay(r.id);
    });
    await load();
  }
  async function openPay(id) {
    const p = await get('pu_payinfo', { id });
    modal(`付款　${p.pay_no}`, `<div class="kv"><div><span>付款日</span>${rocShow(p.pay_date)}</div><div><span>帳戶</span>${esc(p.bank_code)} ${esc(p.bank_name)}</div><div><span>實付合計</span><b>${num(p.amount)}</b></div>
      <div><span>狀態</span>${tag(p.status)}</div><div><span>傳票</span>${esc(p.voucher_no || '待開立')}</div></div>
      <h4>匯款清單</h4><div class="wrap"><table class="t"><thead><tr><th>廠商</th><th>受款銀行</th><th>帳號</th><th>戶名</th><th class="n">匯款金額</th><th>請款單</th></tr></thead><tbody>
      ${p.remit.map((r) => `<tr><td>${esc(r.vendor_name)}</td><td class="mono">${esc(r.bank)}</td><td class="mono">${esc(r.account)}</td><td>${esc(r.account_name)}</td><td class="n money">${num(r.net)}</td><td class="mono">${esc(r.aps.join('、'))}</td></tr>`).join('')}</tbody></table></div>
      <h4>請款明細</h4><div class="wrap"><table class="t"><thead><tr><th>請款單</th><th>廠商</th><th>發票</th><th class="n">金額</th><th class="n">代扣所得稅</th><th class="n">補充保費</th><th class="n">實付</th></tr></thead><tbody>
      ${p.aps.map((a) => `<tr><td class="mono">${esc(a.ap_no)}</td><td>${esc(a.vendor_name)}</td><td>${esc(a.inv_no)}</td><td class="n">${num(a.amount)}</td><td class="n">${nz(a.wht)}</td><td class="n">${nz(a.nhi)}</td><td class="n money">${num(a.net)}</td></tr>`).join('')}</tbody></table></div>
      <div class="sp-actions"><button type="button" id="pyCsv">匯出匯款檔（CSV，含完整帳號）</button>${p.status === '有效' && !p.voucher_no ? '<button type="button" class="danger" id="pyCancel">取消付款</button>' : ''}</div>`, true);
    $('pyCsv').onclick = (ev) => busy(ev.target, async () => {
      const f = await get('pu_payinfo', { id, full: '1' });
      csv(`匯款_${f.pay_no}.csv`, [['受款銀行代碼', '受款帳號', '戶名', '金額', '附言'], ...f.remit.map((r) => [r.bank, r.account, r.account_name, r.net, `${f.pay_no} ${r.aps.join(',')}`.slice(0, 40)])]);
    });
    if ($('pyCancel')) $('pyCancel').onclick = (ev) => { if (confirm('取消這筆付款？請款單回到待付款，銀存支出一併刪除。')) busy(ev.target, async () => { await post({ op: 'pu_pay_cancel', id }); toast('已取消付款'); $('modal').classList.add('hidden'); refreshPu(); }); };
  }

  // ── 報表 ──
  async function puRpt() {
    const y = Number(today.slice(0, 4)) - 1911;
    $('puView').innerHTML = `<h3 class="sec">應付帳款明細與帳齡</h3><div class="bar"><label>截至 <input id="agDate" class="d7" maxlength="7" value="${roc(today)}" style="width:80px"></label><button type="button" id="btnAg">產生</button><button type="button" id="btnAgCsv">匯出 CSV</button></div><div id="agOut"></div>
      <h3 class="sec">扣繳明細 <small class="hint">依付款日；年度結束後據以申報扣繳憑單（身分證字號在廠商資料）</small></h3><div class="bar"><label>年度 <input id="whY" maxlength="3" value="${y}" style="width:60px"></label><button type="button" id="btnWh">產生</button><button type="button" id="btnWhCsv">匯出 CSV</button></div><div id="whOut"></div>
      <h3 class="sec">部門費用表 <small class="hint">已過帳傳票的費用科目（6101～6999）依部門；未分部門的費用列在「未分部門」</small></h3>
      <div class="bar"><label>期間 <input id="deFrom" class="d7" maxlength="7" value="${roc(today.slice(0, 5) + '01-01')}" style="width:80px"></label><label>至 <input id="deTo" class="d7" maxlength="7" value="${roc(today)}" style="width:80px"></label>
      <button type="button" id="btnDe">產生</button><button type="button" id="btnDePrint">列印</button><button type="button" id="btnDeCsv">匯出 CSV</button></div><div id="deOut"></div>`;
    let ag = null; let wh = null; let de = null;
    $('btnAg').onclick = (e) => busy(e.target, async () => {
      ag = await get('pu_aging', { as_of: $('agDate').value });
      const by = {}; ag.rows.forEach((r) => { by[r.bucket] = (by[r.bucket] || 0) + r.amount; });
      $('agOut').innerHTML = `<div class="summary">${['未到期', '逾期 1～30 天', '逾期 31～60 天', '逾期 60 天以上'].map((k) => `<div class="card"><small>${k}</small><b>${num(by[k] || 0)}</b></div>`).join('')}
        <div class="card"><small>總帳 2113（已過帳）</small><b>${num(ag.gl)}</b><small>${ag.gl === ag.booked ? '<span class="ok">與已立帳明細相符</span>' : `<span class="bad">已立帳明細 ${num(ag.booked)}</span>`}</small></div></div>
        ${ag.rows.length ? `<div class="wrap"><table class="t"><thead><tr><th>廠商</th><th>請款單</th><th>立帳日</th><th>發票</th><th>到期日</th><th class="n">逾期天數</th><th class="n">金額</th><th>立帳傳票</th></tr></thead><tbody>
        ${ag.rows.map((r) => `<tr><td>${esc(r.vendor_name)}</td><td class="mono">${esc(r.ap_no)}</td><td>${rocShow(r.ap_date)}</td><td>${esc(r.inv_no)}</td><td>${rocShow(r.due_date)}</td><td class="n${r.over_days > 0 ? ' warn' : ''}">${r.over_days > 0 ? r.over_days : ''}</td>
          <td class="n money">${num(r.amount)}</td><td class="mono">${esc(r.voucher_no || '待開立')}</td></tr>`).join('')}</tbody></table></div>` : empty('沒有未付的應付帳款')}`;
    });
    $('btnAgCsv').onclick = () => (ag ? csv(`應付帳款_${roc(ag.as_of)}.csv`, [['廠商代號', '廠商', '請款單', '立帳日', '發票', '到期日', '逾期天數', '金額', '立帳傳票'], ...ag.rows.map((r) => [r.vendor_code, r.vendor_name, r.ap_no, roc(r.ap_date), r.inv_no, roc(r.due_date), r.over_days, r.amount, r.voucher_no])]) : toast('請先產生報表', true));
    $('btnWh').onclick = (e) => busy(e.target, async () => {
      wh = await get('pu_wht', { year: Number($('whY').value) + 1911 });
      $('whOut').innerHTML = wh.rows.length ? `<div class="wrap"><table class="t"><thead><tr><th>所得類別</th><th>所得人</th><th>證號</th><th class="n">次數</th><th class="n">給付總額</th><th class="n">扣繳稅額</th><th class="n">補充保費</th></tr></thead><tbody>
        ${wh.rows.map((r) => `<tr><td>${esc(r.income_type)} ${esc(r.income_label)}</td><td>${esc(r.vendor_name)}</td><td class="mono">${esc(r.tax_id)}</td><td class="n">${r.cnt}</td><td class="n money">${num(r.amount)}</td><td class="n">${num(r.wht)}</td><td class="n">${num(r.nhi)}</td></tr>`).join('')}
        <tr class="tot"><td colspan="4">合計</td>${['amount', 'wht', 'nhi'].map((k) => `<td class="n">${num(wh.rows.reduce((s, r) => s + r[k], 0))}</td>`).join('')}</tr></tbody></table></div>` : empty('這個年度沒有扣繳');
    });
    $('btnWhCsv').onclick = () => (wh ? csv(`扣繳明細_${wh.year}.csv`, [['所得類別', '所得人代號', '所得人', '次數', '給付總額', '扣繳稅額', '補充保費'], ...wh.rows.map((r) => [r.income_type, r.vendor_code, r.vendor_name, r.cnt, r.amount, r.wht, r.nhi])]) : toast('請先產生報表', true));
    const deHtml = () => {
      const depts = [...new Set(de.rows.map((r) => r.dept_code))].sort();
      const accts = [...new Map(de.rows.map((r) => [r.account_code, r.account_name])).entries()];
      const cell = (a, dp) => (de.rows.find((r) => r.account_code === a && r.dept_code === dp) || {}).amount || 0;
      return `<h2 style="margin:4px 0">藍天產險　部門費用表　${rocShow(de.from)}～${rocShow(de.to)}</h2><div class="wrap"><table class="t"><thead><tr><th>科目</th>${depts.map((dp) => `<th class="n">${esc(dp ? deptName(dp) : '未分部門')}</th>`).join('')}<th class="n">合計</th></tr></thead><tbody>
        ${accts.map(([a, nm]) => `<tr><td>${esc(a)} ${esc(nm)}</td>${depts.map((dp) => `<td class="n">${nz(cell(a, dp))}</td>`).join('')}<td class="n money">${num(depts.reduce((s, dp) => s + cell(a, dp), 0))}</td></tr>`).join('')}
        <tr class="tot"><td>合計</td>${depts.map((dp) => `<td class="n">${num(accts.reduce((s, [a]) => s + cell(a, dp), 0))}</td>`).join('')}<td class="n">${num(de.rows.reduce((s, r) => s + r.amount, 0))}</td></tr></tbody></table></div>`;
    };
    $('btnDe').onclick = (e) => busy(e.target, async () => { de = await get('pu_deptexp', { from: $('deFrom').value, to: $('deTo').value }); $('deOut').innerHTML = de.rows.length ? deHtml() : empty('期間內沒有已過帳的費用'); });
    $('btnDePrint').onclick = () => (de ? printHtml('部門費用表', deHtml()) : toast('請先產生報表', true));
    $('btnDeCsv').onclick = () => (de ? csv(`部門費用_${roc(de.from)}_${roc(de.to)}.csv`, [['科目', '科目名稱', '部門代號', '部門', '金額'], ...de.rows.map((r) => [r.account_code, r.account_name, r.dept_code, r.dept_name || '未分部門', r.amount])]) : toast('請先產生報表', true));
  }

  // ── 廠商 ──
  async function puVendors() {
    puVen = await get('pu_vendors', { all: '1' });
    $('puView').innerHTML = `<h3 class="sec">廠商資料</h3><div class="bar"><button type="button" class="primary" id="vnNew">新增廠商…</button></div>
      ${puVen.length ? `<div class="wrap"><table class="t"><thead><tr><th>代號</th><th>名稱</th><th>類別</th><th>統編／證號</th><th>聯絡人</th><th>電話</th><th>受款銀行／帳號</th><th class="n">付款天數</th><th>狀態</th><th></th></tr></thead><tbody>
      ${puVen.map((v, i) => `<tr${v.active ? '' : ' class="muted"'}><td class="mono">${esc(v.code)}</td><td>${esc(v.name)}</td><td>${esc(v.kind)}${v.income_type ? `<br><small>${esc(v.income_type)} ${esc(puM.income[v.income_type] || '')}</small>` : ''}</td>
        <td class="mono">${esc(v.tax_id_masked)}</td><td>${esc(v.contact)}</td><td>${esc(v.phone)}</td><td class="mono">${esc(v.bank_code)} ${esc(v.bank_account_masked)}</td><td class="n">${v.pay_days ?? '預設'}</td>
        <td>${v.active ? '使用中' : '停用'}</td><td><button class="small vnGo" data-i="${i}">修改</button></td></tr>`).join('')}</tbody></table></div>` : empty('尚無廠商')}`;
    $('vnNew').onclick = () => vendorForm(null);
    $('puView').querySelectorAll('.vnGo').forEach((b) => b.addEventListener('click', () => vendorForm(puVen[Number(b.dataset.i)])));
  }
  function vendorForm(v) {
    modal(v ? `廠商　${v.code}` : '新增廠商', `<div class="form">
      <label class="r" for="vnName">名稱</label><input id="vnName" maxlength="60" value="${esc(v ? v.name : '')}">
      <label class="r">類別</label><div class="radios"><label><input type="radio" name="vnKind" value="公司"${!v || v.kind === '公司' ? ' checked' : ''}> 公司行號（開發票）</label><label><input type="radio" name="vnKind" value="個人"${v && v.kind === '個人' ? ' checked' : ''}> 個人（需代扣）</label></div>
      <label class="r" for="vnTax">統編／身分證字號</label><input id="vnTax" maxlength="10" placeholder="${v ? `目前 ${esc(v.tax_id_masked)}，空白＝不變` : ''}">
      <label class="r vnI" for="vnInc">預設所得類別</label><select id="vnInc" class="vnI">${incOpts(v ? v.income_type : '')}</select>
      <label class="r" for="vnCt">聯絡人</label><input id="vnCt" maxlength="30" value="${esc(v ? v.contact : '')}">
      <label class="r" for="vnPh">電話</label><input id="vnPh" maxlength="20" value="${esc(v ? v.phone : '')}">
      <label class="r" for="vnEm">Email</label><input id="vnEm" maxlength="60" value="${esc(v ? v.email : '')}">
      <label class="r" for="vnAd">地址</label><input id="vnAd" maxlength="100" value="${esc(v ? v.address : '')}">
      <label class="r" for="vnBk">受款銀行代碼</label><input id="vnBk" maxlength="7" inputmode="numeric" value="${esc(v ? v.bank_code : '')}" placeholder="3～7 碼（含分行）">
      <label class="r" for="vnAc">受款帳號</label><input id="vnAc" maxlength="16" inputmode="numeric" placeholder="${v && v.bank_account_masked ? `目前 ${esc(v.bank_account_masked)}，空白＝不變` : ''}">
      <label class="r" for="vnAn">戶名</label><input id="vnAn" maxlength="60" value="${esc(v ? v.account_name : '')}">
      <label class="r" for="vnPd">付款天數</label><input id="vnPd" inputmode="numeric" value="${v && v.pay_days !== null ? v.pay_days : ''}" placeholder="空白＝參數預設">
      <label class="r" for="vnMemo">備註</label><input id="vnMemo" maxlength="100" value="${esc(v ? v.memo : '')}">
      <label class="r" for="vnAct">使用中</label><input type="checkbox" id="vnAct"${!v || v.active ? ' checked' : ''}></div>
      <div class="form-actions"><button type="button" class="primary" id="vnGo">儲存</button></div>`);
    const ks = () => { const p = document.querySelector('input[name=vnKind]:checked').value === '個人'; document.querySelectorAll('.vnI').forEach((x) => x.classList.toggle('hidden', !p)); };
    document.querySelectorAll('input[name=vnKind]').forEach((x) => x.addEventListener('change', ks)); ks();
    $('vnGo').onclick = (ev) => busy(ev.target, async () => {
      const r = await post({ op: 'pu_vendor', code: v ? v.code : '', keep_secret: Boolean(v), name: $('vnName').value, kind: document.querySelector('input[name=vnKind]:checked').value, tax_id: $('vnTax').value,
        income_type: $('vnInc').value, contact: $('vnCt').value, phone: $('vnPh').value, email: $('vnEm').value, address: $('vnAd').value, bank_code: $('vnBk').value, bank_account: $('vnAc').value,
        account_name: $('vnAn').value, pay_days: $('vnPd').value, memo: $('vnMemo').value, active: $('vnAct').checked });
      $('modal').classList.add('hidden'); toast(`已儲存 ${r.code}`); await puVendors();
    });
  }

  // ── 授權與基本資料 ──
  async function puMaster() {
    await loadPuMaster();
    const m = puM;
    const authTbl = (dt) => { const rows = m.auth.filter((a) => a.doc_type === dt); return `<div class="card" style="min-width:250px"><b>${DT[dt]}</b><table class="t ed" data-dt="${dt}"><thead><tr><th>金額上限（含）</th><th>核准層級</th><th></th></tr></thead><tbody>
      ${rows.map((a) => `<tr><td><input class="auM" inputmode="numeric" style="text-align:right" value="${a.max_amount ?? ''}" placeholder="無上限"></td><td><select class="auL">${[1, 2, 3, 4].map((k) => `<option value="${k}"${k === a.level ? ' selected' : ''}>${esc(lvl(k))}</option>`).join('')}</select></td>
        <td><button type="button" class="small auDel">刪</button></td></tr>`).join('')}</tbody></table><div class="bar" style="margin-top:6px"><button type="button" class="small auAdd">加一列</button><button type="button" class="small primary auSave">儲存</button></div></div>`; };
    $('puView').innerHTML = `<h3 class="sec">授權分權表 <small class="hint">金額由小到大；最後一列空白＝無上限。部門主管核准本部門、處長核准本處及所屬部門、總經理與董事長不限</small></h3>
      <div class="summary">${['PR', 'PO', 'AP'].map(authTbl).join('')}</div>
      <h3 class="sec">授權人員</h3><div class="wrap"><table class="t"><thead><tr><th>員工代號</th><th>姓名</th><th>部門</th><th>職稱</th><th>核准層級</th><th>狀態</th><th></th></tr></thead><tbody>
      ${m.approvers.map((a, i) => `<tr${a.active ? '' : ' class="muted"'}><td class="mono">${esc(a.emp_code)}</td><td>${esc(a.name)}</td><td>${esc(a.dept_name)}</td><td>${esc(a.title)}</td><td>${esc(lvl(a.level))}</td><td>${a.active ? '使用中' : '停用'}</td>
        <td><button class="small apvGo" data-i="${i}">修改</button></td></tr>`).join('')}</tbody></table></div><div class="bar"><button type="button" id="apvNew">新增授權人員…</button></div>
      <h3 class="sec">參數</h3><div class="wrap"><table class="t ed" id="pmTbl"><thead><tr><th>參數</th><th>說明</th><th style="width:140px">值</th></tr></thead><tbody>
      ${m.params.map((p) => `<tr><td class="mono">${esc(p.key)}</td><td>${esc(p.label)}</td><td><input data-k="${esc(p.key)}" style="text-align:right" value="${p.value}"></td></tr>`).join('')}</tbody></table></div>
      <div class="bar"><button type="button" class="primary" id="pmSave">儲存參數</button><span class="hint">比率請輸入小數（0.1＝10%）</span></div>
      <h3 class="sec">品項類別 <small class="hint">指定資產類別的品項，單價達資本化門檻時驗收自動建財產卡片，未達門檻列費用科目</small></h3>
      <div class="wrap"><table class="t ed"><thead><tr><th>代號</th><th>名稱</th><th>費用科目</th><th>資產類別</th><th>使用</th><th></th></tr></thead><tbody>
      ${[...m.cats, {}].map((c) => `<tr><td><input class="icC" maxlength="6" style="width:70px" value="${esc(c.code || '')}"${c.code ? ' disabled' : ''}></td><td><input class="icN" maxlength="30" value="${esc(c.name || '')}"></td>
        <td><input class="icE" maxlength="10" style="width:70px" value="${esc(c.exp_code || '')}"> <small>${esc(c.exp_name || '')}</small></td>
        <td><select class="icF"><option value="">（費用類）</option>${m.fa_cats.map((f) => `<option value="${esc(f.code)}"${f.code === c.fa_category ? ' selected' : ''}>${esc(f.name)}</option>`).join('')}</select></td>
        <td><input type="checkbox" class="icA"${c.active === false ? '' : ' checked'}></td><td><button type="button" class="small primary icSave">儲存</button></td></tr>`).join('')}</tbody></table></div>
      <h3 class="sec">部門 <small class="hint">依組織圖；費用依部門入帳</small></h3>
      <div class="wrap"><table class="t ed"><thead><tr><th>代號</th><th>名稱</th><th>上層</th><th>層級</th><th>排序</th><th>使用</th><th></th></tr></thead><tbody>
      ${[...m.depts, {}].map((d) => `<tr><td><input class="dpC" maxlength="8" style="width:70px" value="${esc(d.code || '')}"${d.code ? ' disabled' : ''}></td><td><input class="dpN" maxlength="30" value="${esc(d.name || '')}"></td>
        <td><select class="dpP"><option value="">（無）</option>${m.depts.map((x) => `<option value="${esc(x.code)}"${x.code === d.parent_code ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select></td>
        <td><select class="dpK">${['室', '處', '部', '中心'].map((k) => `<option${k === (d.kind || '部') ? ' selected' : ''}>${k}</option>`).join('')}</select></td><td><input class="dpS" style="width:50px" value="${d.sort ?? ''}"></td>
        <td><input type="checkbox" class="dpA"${d.active === false ? '' : ' checked'}></td><td><button type="button" class="small primary dpSave">儲存</button></td></tr>`).join('')}</tbody></table></div>`;
    const V = $('puView');
    V.querySelectorAll('table[data-dt]').forEach((tb) => {
      const card = tb.closest('.card');
      card.querySelector('.auAdd').onclick = () => tb.tBodies[0].insertAdjacentHTML('beforeend', `<tr><td><input class="auM" inputmode="numeric" style="text-align:right" placeholder="無上限"></td><td><select class="auL">${[1, 2, 3, 4].map((k) => `<option value="${k}">${esc(lvl(k))}</option>`).join('')}</select></td><td><button type="button" class="small auDel">刪</button></td></tr>`);
      tb.addEventListener('click', (e) => { if (e.target.classList.contains('auDel')) e.target.closest('tr').remove(); });
      card.querySelector('.auSave').onclick = (ev) => busy(ev.target, async () => {
        const rows = [...tb.tBodies[0].rows].map((tr) => ({ max_amount: rd(tr.querySelector('.auM').value) || null, level: tr.querySelector('.auL').value }));
        await post({ op: 'pu_auth', doc_type: tb.dataset.dt, rows }); toast(`${DT[tb.dataset.dt]}授權表已儲存`); await puMaster();
      });
    });
    const apvForm = (a) => askForm(a ? `授權人員　${a.emp_code}` : '新增授權人員', [{ id: 'code', label: '員工代號', value: a ? a.emp_code : '' }, { id: 'name', label: '姓名', value: a ? a.name : '' },
      { id: 'dept', label: '部門代號', value: a ? a.dept_code : '' }, { id: 'title', label: '職稱', value: a ? a.title : '' }, { id: 'level', label: '核准層級（1 部門主管、2 處長、3 總經理、4 董事長）', value: a ? a.level : '1' },
      { id: 'act', label: '使用中（Y／N）', value: !a || a.active ? 'Y' : 'N' }],
    async (v) => { await post({ op: 'pu_approver', emp_code: v.code, name: v.name, dept_code: v.dept.trim().toUpperCase(), title: v.title, level: v.level, active: !/^n/i.test(v.act.trim()) }); toast('已儲存'); await puMaster(); },
    `部門代號：${m.depts.map((d) => `${d.code} ${d.name}`).join('、')}`);
    $('apvNew').onclick = () => apvForm(null);
    V.querySelectorAll('.apvGo').forEach((b) => b.addEventListener('click', () => apvForm(m.approvers[Number(b.dataset.i)])));
    $('pmSave').onclick = (ev) => busy(ev.target, async () => { const values = Object.fromEntries([...$('pmTbl').querySelectorAll('input[data-k]')].map((x) => [x.dataset.k, x.value])); await post({ op: 'pu_params', values }); toast('參數已儲存'); await loadPuMaster(); });
    V.querySelectorAll('.icSave').forEach((b) => b.addEventListener('click', () => { const tr = b.closest('tr'); busy(b, async () => {
      await post({ op: 'pu_itemcat', code: tr.querySelector('.icC').value, name: tr.querySelector('.icN').value, exp_code: tr.querySelector('.icE').value, fa_category: tr.querySelector('.icF').value, active: tr.querySelector('.icA').checked });
      toast('已儲存'); await puMaster(); }); }));
    V.querySelectorAll('.dpSave').forEach((b) => b.addEventListener('click', () => { const tr = b.closest('tr'); busy(b, async () => {
      await post({ op: 'pu_dept', code: tr.querySelector('.dpC').value, name: tr.querySelector('.dpN').value, parent_code: tr.querySelector('.dpP').value, kind: tr.querySelector('.dpK').value, sort: tr.querySelector('.dpS').value, active: tr.querySelector('.dpA').checked });
      toast('已儲存'); await puMaster(); }); }));
  }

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
