// Inicio de sesión con Twitch (OAuth) para recibir los follows del canal por EventSub.
// Los tokens se guardan cifrados (AES-256-GCM con una llave derivada del Client Secret).
const crypto = require('crypto');
const config = require('./config');
const db = require('./db');

const ID_URL = process.env.TWITCH_ID_URL || 'https://id.twitch.tv';
const API_URL = process.env.TWITCH_API_URL || 'https://api.twitch.tv';
const SCOPES = 'moderator:read:followers';

const enabled = () => Boolean(config.twitchClientId && config.twitchClientSecret);
const redirectUri = () => `${config.baseUrl}/api/twitch/callback`;

// ---------- cifrado ----------
const key = () => crypto.createHash('sha256').update('mafy-twitch:' + config.twitchClientSecret).digest();
function seal(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
}
function open(text) {
  try {
    const [iv, tag, data] = String(text || '').split('.').map((s) => Buffer.from(s, 'base64url'));
    const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
    d.setAuthTag(tag);
    return JSON.parse(Buffer.concat([d.update(data), d.final()]).toString('utf8'));
  } catch {
    return null;
  }
}

// ---------- flujo OAuth ----------
const pending = new Map(); // state -> { userId, at }
function loginUrl(userId) {
  for (const [k, v] of pending) if (Date.now() - v.at > 10 * 60_000) pending.delete(k);
  const state = crypto.randomBytes(18).toString('base64url');
  pending.set(state, { userId, at: Date.now() });
  const q = new URLSearchParams({
    client_id: config.twitchClientId,
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: SCOPES,
    state,
    force_verify: 'true',
  });
  return `${ID_URL}/oauth2/authorize?${q}`;
}

async function tokenRequest(params) {
  const res = await fetch(`${ID_URL}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: config.twitchClientId, client_secret: config.twitchClientSecret, ...params }),
    signal: AbortSignal.timeout(10_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.message || `Twitch respondió ${res.status}`);
  return json;
}

async function helix(path, token, init = {}) {
  const res = await fetch(API_URL + '/helix' + path, {
    ...init,
    headers: { 'Client-Id': config.twitchClientId, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
    signal: AbortSignal.timeout(10_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(json.message || `Twitch respondió ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

// Twitch regresa aquí después de que el streamer acepta. Devuelve el id del usuario de Mafy.
async function finishLogin(state, code, sessionUserId) {
  const p = pending.get(state);
  pending.delete(state);
  if (!p || p.userId !== sessionUserId) throw new Error('El inicio de sesión con Twitch caducó. Inténtalo de nuevo.');
  const tok = await tokenRequest({ code, grant_type: 'authorization_code', redirect_uri: redirectUri() });
  const me = (await helix('/users', tok.access_token)).data?.[0];
  if (!me) throw new Error('No pude leer tu cuenta de Twitch.');
  const auth = { id: me.id, login: me.login, access: tok.access_token, refresh: tok.refresh_token };
  await db.setTwitchAuth(sessionUserId, seal(auth), me.login);
  return auth;
}

async function getAuth(userId) {
  const raw = await db.getTwitchAuth(userId);
  return raw ? open(raw) : null;
}

// Renueva el token vencido y lo guarda.
async function refresh(userId, auth) {
  const tok = await tokenRequest({ grant_type: 'refresh_token', refresh_token: auth.refresh });
  const next = { ...auth, access: tok.access_token, refresh: tok.refresh_token || auth.refresh };
  await db.setTwitchAuth(userId, seal(next), auth.login);
  return next;
}

async function logout(userId) {
  const auth = await getAuth(userId);
  await db.setTwitchAuth(userId, '', '');
  if (auth?.access && enabled()) {
    fetch(`${ID_URL}/oauth2/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: config.twitchClientId, token: auth.access }),
    }).catch(() => {});
  }
}

module.exports = { enabled, loginUrl, finishLogin, getAuth, refresh, logout, helix, _seal: seal, _open: open };
