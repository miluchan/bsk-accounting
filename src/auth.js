/**
 * 財會系統登入：統一由產險系統（住火）登入，從功能選單進入
 * 選單帶 ?sso=憑證 → 向產險系統 /api/auth?verify= 驗證 → 限公司業代（E）→ 發本系統的登入 Cookie
 * 環境變數：SESSION_SECRET（本系統 Cookie 簽章，自訂亂碼）、PORTAL_URL（預設 https://fire-eq-quote-sigma.vercel.app）
 */
const crypto = require('crypto');

const COOKIE = 'acct_sess';
const HOURS = 12;
const PORTAL_URL = (process.env.PORTAL_URL || 'https://fire-eq-quote-sigma.vercel.app').replace(/\/$/, '');
const ALLOWED = ['E']; // 財會作業限公司業代

function secret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  if (process.env.VERCEL) throw Object.assign(new Error('伺服器未設定 SESSION_SECRET'), { status: 503 });
  return 'dev-only-secret';
}
const hmac = (s) => crypto.createHmac('sha256', secret()).update(s).digest('base64url');

function sign(p) {
  const b = Buffer.from(JSON.stringify(p)).toString('base64url');
  return `${b}.${hmac(b)}`;
}
function verify(t) {
  const [b, m] = String(t || '').split('.');
  if (!b || !m) return null;
  const want = Buffer.from(hmac(b));
  const got = Buffer.from(m);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  try {
    const p = JSON.parse(Buffer.from(b, 'base64url').toString());
    return p.exp > Date.now() ? p : null;
  } catch (_) {
    return null;
  }
}

function cookies(headers) {
  const out = {};
  for (const part of String(headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const local = (headers) => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(String(headers.host || ''));
const sessionCookie = (u, headers) =>
  `${COOKIE}=${sign({ ...u, exp: Date.now() + HOURS * 3600000 })}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${HOURS * 3600}${local(headers) ? '' : '; Secure'}`;
const clearCookie = (headers) => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${local(headers) ? '' : '; Secure'}`;
const currentUser = (headers) => verify(cookies(headers)[COOKIE]);

/** 向產險系統驗證選單憑證 */
async function verifyPortalToken(token) {
  let r, d;
  try {
    r = await fetch(`${PORTAL_URL}/api/auth?verify=${encodeURIComponent(token)}`);
    d = await r.json().catch(() => ({}));
  } catch (e) {
    return { error: '無法連線產險系統驗證登入：' + e.message };
  }
  if (!r.ok || !d.code) return { error: d.error || '登入憑證無效或已逾時，請由產險系統選單重新進入' };
  if (!ALLOWED.includes(d.type)) return { error: '財會作業限公司業代使用' };
  return { user: { t: d.type, c: d.code, n: d.typeName || '' } };
}

module.exports = { PORTAL_URL, sessionCookie, clearCookie, currentUser, verifyPortalToken };
