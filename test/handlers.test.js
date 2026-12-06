const test = require('node:test');
const assert = require('node:assert');
const { run } = require('../src/handlers');
const A = require('../src/auth');

const host = { host: 'localhost:3000' };
const cookieOf = (r) => String(r.headers['Set-Cookie']).split(';')[0];

test('未登入：/api/acct 回 401；/api/auth 附產險系統登入網址', async () => {
  assert.strictEqual((await run('acct', { method: 'GET', query: { op: 'periods' }, headers: host })).status, 401);
  const me = await run('auth', { method: 'GET', query: { me: '1' }, headers: host });
  assert.strictEqual(me.status, 401);
  assert.match(me.data.login, /\/login\?next=\/menu$/);
});

test('選單憑證：公司業代可登入，保經業代／網投客戶不行', async () => {
  const orig = global.fetch;
  const reply = { E1: { code: 'E00001', type: 'E', typeName: '公司業代' }, B1: { code: 'B00001', type: 'B' }, C1: { code: 'A1', type: 'C' } };
  global.fetch = async (url) => {
    const t = new URL(url).searchParams.get('verify');
    return { ok: Boolean(reply[t]), json: async () => reply[t] || { error: '憑證無效' } };
  };
  try {
    const r = await run('auth', { method: 'POST', body: { action: 'sso', token: 'E1' }, headers: host });
    assert.strictEqual(r.status, 200);
    const me = await run('auth', { method: 'GET', query: {}, headers: { ...host, cookie: cookieOf(r) } });
    assert.deepStrictEqual([me.data.type, me.data.code], ['E', 'E00001']);
    assert.match((await run('auth', { method: 'POST', body: { action: 'sso', token: 'B1' }, headers: host })).data.error, /限公司業代/);
    assert.match((await run('auth', { method: 'POST', body: { action: 'sso', token: 'C1' }, headers: host })).data.error, /限公司業代/);
    assert.strictEqual((await run('auth', { method: 'POST', body: { action: 'sso', token: 'zz' }, headers: host })).status, 401);
    const out = await run('auth', { method: 'POST', body: { action: 'logout' }, headers: host });
    assert.match(out.headers['Set-Cookie'], /Max-Age=0/);
  } finally {
    global.fetch = orig;
  }
});

test('Cookie 被竄改 → 視為未登入', async () => {
  const c = A.sessionCookie({ t: 'E', c: 'E00001' }, host).split(';')[0];
  const bad = c.replace('acct_sess=', 'acct_sess=x');
  assert.strictEqual(A.currentUser({ cookie: c }).c, 'E00001');
  assert.strictEqual(A.currentUser({ cookie: bad }), null);
});

test('參數檢查：日期區間、月份、作廢需原因（在連資料庫之前擋下）', async () => {
  const headers = { ...host, cookie: A.sessionCookie({ t: 'E', c: 'E00001' }, host).split(';')[0] };
  const get = (query) => run('acct', { method: 'GET', query, headers });
  const post = (body) => run('acct', { method: 'POST', body, headers });
  assert.strictEqual((await get({ op: 'preview', from: '1151231', to: '1151201' })).status, 400);
  assert.strictEqual((await get({ op: 'preview', from: '1150101', to: '1151231' })).status, 400, '開立最多 92 天');
  assert.strictEqual((await get({ op: 'trial', period: '2026/12' })).status, 400);
  assert.strictEqual((await post({ op: 'void', no: 'V1' })).status, 400);
  assert.strictEqual((await post({ op: 'reverse', no: 'V1', reason: ' ' })).status, 400);
  assert.strictEqual((await post({ op: 'xx' })).status, 400);
  assert.strictEqual((await run('acct', { method: 'DELETE', headers })).status, 405);
  // 參數正確、但本機沒有資料庫 → 503
  const r = await get({ op: 'trial', period: '11512' });
  assert.strictEqual(r.status, 503);
});
