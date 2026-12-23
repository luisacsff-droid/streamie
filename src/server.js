// Servidor principal: API del panel, páginas, overlays y WebSocket.
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');

const config = require('./config');
const db = require('./db');
const hub = require('./hub');
const live = require('./live');
const state = require('./state');
const billing = require('./billing');
const pipeline = require('./pipeline');
const songs = require('./modules/songs');
const top = require('./modules/top');
const twitchAuth = require('./twitch-auth');
const { normalizeSettings } = require('./settings');
const media = require('./media');
const { getPlan, PLANS, PREMIUM_VOICES } = require('./plans');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

const PUBLIC = path.join(__dirname, '..', 'public');
const COOKIE = 'mafy_session';

// ---------- utilidades ----------
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Límite simple de intentos por IP (login/registro).
const attempts = new Map();
function rateLimit(max, windowMs) {
  return (req, res, next) => {
    const key = `${req.path}|${req.ip}`;
    const now = Date.now();
    const list = (attempts.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length >= max) return res.status(429).json({ error: 'Demasiados intentos, espera un momento.' });
    list.push(now);
    attempts.set(key, list);
    next();
  };
}
setInterval(() => attempts.clear(), 15 * 60_000).unref();

function setSessionCookie(res, token) {
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProd,
    maxAge: 30 * 864e5,
  });
}

async function auth(req, res, next) {
  const user = await db.userBySession(req.cookies[COOKIE]);
  if (!user) return res.status(401).json({ error: 'Inicia sesión.' });
  req.user = user;
  next();
}

function overlayUrls(user) {
  const k = encodeURIComponent(user.overlayKey);
  return {
    alerts: `${config.baseUrl}/o/alerts?k=${k}`,
    player: `${config.baseUrl}/o/player?k=${k}`,
    songs: `${config.baseUrl}/o/songs?k=${k}`,
    visualizer: `${config.baseUrl}/o/visualizer?k=${k}`,
    topLikes: `${config.baseUrl}/o/top?type=likes&k=${k}`,
    topGifts: `${config.baseUrl}/o/top?type=gifts&k=${k}`,
  };
}

async function me(user) {
  const plan = getPlan(user.plan);
  const used = await db.getUsageSeconds(user.id, plan.liveHours.period);
  return {
    email: user.email,
    plan: plan.id,
    planInfo: plan,
    plans: PLANS,
    tiktokUsername: user.tiktokUsername,
    platform: user.platform,
    twitchUsername: user.twitchUsername,
    twitchAccount: { enabled: twitchAuth.enabled(), login: user.twitchLogin },
    settings: user.settings,
    overlayKey: user.overlayKey,
    overlays: overlayUrls(user),
    usage: { usedSeconds: used, limitSeconds: plan.liveHours.hours * 3600, period: plan.liveHours.period },
    voices: PREMIUM_VOICES,
    features: {
      billing: billing.enabled(),
      premiumTts: Boolean(config.googleTtsKey),
      youtubeSearch: Boolean(config.youtubeKey),
      signing: Boolean(config.eulerApiKey),
    },
    live: live.publicStatus(user.id),
    isAdmin: config.adminEmails.includes(user.email),
    pricing: { ...(await billing.pricing()), isFounder: user.founder },
    subscription: { has: user.plan === 'pro' && Boolean(user.mpSub || user.proUntil), proUntil: user.proUntil },
    appName: config.appName,
  };
}

app.use(express.json({ limit: '64kb' }));
app.use(cookieParser());

// Las API que cambian datos solo aceptan JSON (protección básica contra CSRF junto con SameSite).
app.use('/api', (req, res, next) => {
  // Excepción: subir archivos manda el audio/imagen tal cual (el navegador exige permiso previo para eso).
  const isUpload = req.method === 'POST' && req.path === '/media' && (req.is('audio/*') || req.is('image/*'));
  const isWebhook = req.path === '/billing/webhook'; // Mercado Pago
  if (req.method !== 'GET' && !isUpload && !isWebhook && !req.is('application/json')) {
    return res.status(415).json({ error: 'Se esperaba JSON.' });
  }
  next();
});

// ---------- cuenta ----------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

app.post(
  '/api/register',
  rateLimit(10, 15 * 60_000),
  wrap(async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!EMAIL_RE.test(email) || email.length > 200) throw new HttpError(400, 'Correo inválido.');
    if (password.length < 8) throw new HttpError(400, 'La contraseña debe tener al menos 8 caracteres.');
    if (await db.getUserByEmail(email)) throw new HttpError(409, 'Ese correo ya tiene cuenta.');
    const user = await db.createUser(email, await bcrypt.hash(password, 10));
    setSessionCookie(res, await db.createSession(user.id));
    res.json(await me(user));
  })
);

app.post(
  '/api/login',
  rateLimit(20, 15 * 60_000),
  wrap(async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const user = await db.getUserByEmail(email);
    const ok = user && (await bcrypt.compare(String(req.body.password || ''), user.passHash));
    if (!ok) throw new HttpError(401, 'Correo o contraseña incorrectos.');
    setSessionCookie(res, await db.createSession(user.id));
    res.json(await me(user));
  })
);

app.post('/api/logout', async (req, res) => {
  if (req.cookies[COOKIE]) await db.deleteSession(req.cookies[COOKIE]);
  res.clearCookie(COOKIE);
  res.json({ ok: true });
});

// Precios públicos (para la página principal).
app.get('/api/pricing', async (req, res) => res.json(await billing.pricing()));

app.get('/api/me', auth, async (req, res) => res.json(await me(req.user)));

// ---------- configuración ----------
app.put('/api/tiktok', auth, async (req, res) => {
  const name = String(req.body.username || '').trim().replace(/^@/, '');
  if (name && !/^[\w.]{2,24}$/.test(name)) throw new HttpError(400, 'Usuario de TikTok inválido.');
  await db.setUsername(req.user.id, name);
  res.json(await me(await db.getUser(req.user.id)));
});

// Plataforma (TikTok o Twitch) y canal de Twitch. No se cambia con un LIVE conectado.
app.put('/api/platform', auth, async (req, res) => {
  const platform = req.body.platform === 'twitch' ? 'twitch' : 'tiktok';
  const twitchName = req.body.twitchUsername === undefined
    ? req.user.twitchUsername
    : String(req.body.twitchUsername || '').trim().replace(/^[@#]/, '').toLowerCase();
  if (twitchName && !/^[a-z0-9_]{3,25}$/.test(twitchName)) throw new HttpError(400, 'Canal de Twitch inválido.');
  const st = live.publicStatus(req.user.id).status;
  if (platform !== req.user.platform && st !== 'offline') {
    throw new HttpError(409, 'Desconéctate antes de cambiar de plataforma.');
  }
  await db.setPlatform(req.user.id, platform, twitchName);
  pipeline.pushConfig(req.user.id);
  res.json(await me(await db.getUser(req.user.id)));
});

// ---------- cuenta de Twitch (para alertas de follow) ----------
app.get('/api/twitch/login', auth, (req, res) => {
  if (!twitchAuth.enabled()) return res.redirect('/app?twitch=off');
  res.redirect(twitchAuth.loginUrl(req.user.id));
});
app.get('/api/twitch/callback', auth, async (req, res) => {
  if (req.query.error) return res.redirect('/app?twitch=cancel');
  try {
    const a = await twitchAuth.finishLogin(String(req.query.state || ''), String(req.query.code || ''), req.user.id);
    // Se aprovecha para dejar el canal correcto y el modo Twitch.
    if (live.publicStatus(req.user.id).status === 'offline') await db.setPlatform(req.user.id, 'twitch', a.login);
    pipeline.pushConfig(req.user.id);
    res.redirect('/app?twitch=ok');
  } catch (err) {
    console.warn('[twitch] login:', err.message);
    res.redirect('/app?twitch=error');
  }
});
app.post('/api/twitch/logout', auth, async (req, res) => {
  await twitchAuth.logout(req.user.id);
  res.json(await me(await db.getUser(req.user.id)));
});

app.put('/api/settings', auth, async (req, res) => {
  // Mezcla lo recibido sobre lo actual y valida contra el plan.
  const merged = normalizeSettings(deepAssign(structuredClone(req.user.settings), req.body), req.user.plan);
  await db.saveSettings(req.user.id, merged);
  pipeline.pushConfig(req.user.id);
  res.json(await me(await db.getUser(req.user.id)));
});

function deepAssign(target, src) {
  if (!src || typeof src !== 'object') return target;
  for (const [k, v] of Object.entries(src)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && target[k] && typeof target[k] === 'object') {
      deepAssign(target[k], v);
    } else {
      target[k] = v;
    }
  }
  return target;
}

app.post('/api/overlay-key/rotate', auth, async (req, res) => {
  hub.kick(req.user.id);
  await db.rotateKey(req.user.id);
  res.json(await me(await db.getUser(req.user.id)));
});

// ---------- conexión al LIVE ----------
app.post('/api/live/start', auth, async (req, res) => {
  try {
    await live.start(req.user);
  } catch (err) {
    throw new HttpError(400, err.message);
  }
  res.json(live.publicStatus(req.user.id));
});

app.post('/api/live/stop', auth, (req, res) => {
  live.stop(req.user.id, 'Desconectado.');
  res.json({ status: 'offline' });
});

app.get('/api/log', auth, (req, res) => res.json(state.get(req.user.id).log));

// Probar el sonido de un sticker sin estar en vivo.
app.post(
  '/api/test/sticker',
  auth,
  wrap(async (req, res) => {
    const id = String(req.body.stickerId || '').slice(0, 40);
    if (!id) throw new HttpError(400, 'Falta el sticker.');
    const rule = req.user.settings.stickerSounds.find((r) => r.stickerId === id);
    await pipeline.handleEvent(req.user.id, {
      kind: 'sticker',
      simulated: true,
      user: { uniqueId: 'viewer_prueba_' + Date.now(), name: 'viewer_prueba', avatar: '' },
      sticker: { id, image: (await db.listStickers(req.user.id)).find((x) => x.id === id)?.image || rule?.stickerImage || '' },
    });
    res.json({ ok: true });
  })
);

// ---------- pruebas (eventos simulados) ----------
const FAKE_NAMES = ['luna_gamer', 'el_profe_mx', 'sofi.dance', 'carlitos99', 'mariana_live', 'tacos_al_pastor'];
const FAKE_GIFTS = [
  { name: 'Rosa', diamonds: 1 },
  { name: 'TikTok', diamonds: 1 },
  { name: 'Corazón', diamonds: 5 },
  { name: 'Dona', diamonds: 30 },
  { name: 'Sombrero', diamonds: 99 },
  { name: 'León', diamonds: 29999 },
];
const pick = (a) => a[crypto.randomInt(a.length)];

app.post(
  '/api/test/:kind',
  auth,
  wrap(async (req, res) => {
    const kind = req.params.kind;
    if (!['chat', 'gift', 'follow', 'share', 'like', 'bits', 'sub', 'subgift', 'raid'].includes(kind)) throw new HttpError(400, 'Tipo inválido.');
    const name = String(req.body.user || '').trim().slice(0, 30) || pick(FAKE_NAMES);
    const event = { kind, simulated: true, user: { uniqueId: name, name, avatar: '' } };
    if (kind === 'chat') {
      event.comment = String(req.body.comment || '¡Hola desde la prueba!').slice(0, 300);
    }
    if (kind === 'gift') {
      // Se puede probar un regalo concreto (para escuchar su sonido) o uno al azar.
      const g = req.body.giftName ? { name: String(req.body.giftName).slice(0, 60), diamonds: 1 } : pick(FAKE_GIFTS);
      event.gift = {
        id: String(req.body.giftId || '').replace(/[^0-9]/g, ''),
        name: g.name,
        image: /^https:\/\/[^\s"'<>]+$/i.test(req.body.image || '') ? String(req.body.image).slice(0, 600) : '',
        diamonds: Number(req.body.diamonds) || g.diamonds,
        count: req.body.giftName ? 1 : 1 + crypto.randomInt(5),
      };
    }
    if (kind === 'like') event.count = 5 + crypto.randomInt(46);
    if (kind === 'bits') event.count = [100, 500, 1000][crypto.randomInt(3)];
    if (kind === 'sub') event.count = 1;
    if (kind === 'subgift') event.count = 5;
    if (kind === 'raid') event.count = 25 + crypto.randomInt(200);
    await pipeline.handleEvent(req.user.id, event);
    res.json({ ok: true });
  })
);

app.post(
  '/api/top/reset',
  auth,
  wrap(async (req, res) => {
    top.reset(req.user.id);
    res.json({ ok: true });
  })
);

// ---------- eventos manuales ----------
app.post(
  '/api/events/:id/fire',
  auth,
  wrap(async (req, res) => {
    const ok = await pipeline.fireEvent(req.user.id, String(req.params.id), String(req.body.user || '').slice(0, 40));
    if (!ok) throw new HttpError(404, 'Ese evento ya no existe.');
    res.json({ ok: true });
  })
);

// ---------- regalos recibidos ----------
app.get('/api/gifts-seen', auth, async (req, res) => res.json(await db.listGifts(req.user.id)));
app.get('/api/stickers-seen', auth, async (req, res) => res.json(await db.listStickers(req.user.id)));



// ---------- archivos (sonidos e imágenes) ----------
const mediaView = (m) => ({ id: m.id, kind: m.kind, name: m.name, size: m.size, url: media.mediaUrl(m.id) });

app.get('/api/media', auth, async (req, res) => res.json((await db.listMedia(req.user.id)).map(mediaView)));

app.post(
  '/api/media',
  auth,
  express.raw({ type: ['audio/*', 'image/*'], limit: '5mb' }),
  async (req, res) => {
    const plan = getPlan(req.user.plan);
    const data = req.body;
    if (!Buffer.isBuffer(data) || !data.length) throw new HttpError(400, 'No llegó ningún archivo.');
    if (data.length > plan.media.maxBytes) {
      throw new HttpError(413, `El archivo pesa más de ${Math.round(plan.media.maxBytes / 1e6)} MB, el máximo de tu plan.`);
    }
    if ((await db.countMedia(req.user.id)) >= plan.media.maxFiles) {
      throw new HttpError(400, `Ya tienes ${plan.media.maxFiles} archivos, el máximo de tu plan. Borra alguno para subir otro.`);
    }
    const type = media.detect(data);
    if (!type) throw new HttpError(400, 'Formato no permitido. Usa MP3, WAV, OGG o M4A para sonidos, y PNG, JPG, GIF o WEBP para imágenes.');
    let name = 'archivo';
    try {
      name = decodeURIComponent(req.get('x-filename') || 'archivo');
    } catch {
      /* nombre inválido: se usa el genérico */
    }
    const id = await db.addMedia(req.user.id, { ...type, name: media.cleanName(name), data });
    res.json(mediaView({ id, kind: type.kind, name: media.cleanName(name), size: data.length }));
  }
);

app.delete('/api/media/:id', auth, async (req, res) => {
  const id = String(req.params.id);
  if (!(await db.deleteMedia(id, req.user.id))) throw new HttpError(404, 'Ese archivo no existe.');
  // Quita el archivo de donde se estaba usando.
  const s = structuredClone(req.user.settings);
  const strip = (o) => {
    if (o.soundId === id) o.soundId = '';
    if (o.imageId === id) o.imageId = '';
  };
  strip(s.alerts);
  s.giftSounds.forEach(strip);
  s.stickerSounds.forEach(strip);
  s.events.forEach(strip);
  await db.saveSettings(req.user.id, normalizeSettings(s, req.user.plan));
  pipeline.pushConfig(req.user.id);
  res.json(await me(await db.getUser(req.user.id)));
});

// ---------- canciones ----------
app.get('/api/songs', auth, (req, res) => res.json(songs.snapshot(req.user.id)));
app.post('/api/songs/:action', auth, (req, res) => {
  try {
    songs.control(req.user.id, req.params.action, String(req.body.songId || ''));
  } catch (err) {
    throw new HttpError(400, err.message);
  }
  res.json(songs.snapshot(req.user.id));
});

// ---------- pagos ----------
app.post(
  '/api/billing/checkout',
  auth,
  rateLimit(10, 15 * 60_000),
  wrap(async (req, res) => {
    if (!billing.enabled()) throw new HttpError(400, 'Los pagos aún no están configurados.');
    try {
      const url = req.body.mode === 'once'
        ? await billing.oneMonthUrl(req.user)
        : await billing.checkoutUrl(req.user, req.body.payerEmail);
      res.json({ url });
    } catch (err) {
      throw new HttpError(400, err.message);
    }
  })
);
// Estado de la suscripción (se revisa con Mercado Pago en el momento).
app.post(
  '/api/billing/sync',
  auth,
  wrap(async (req, res) => {
    if (!billing.enabled()) throw new HttpError(400, 'Los pagos aún no están configurados.');
    try {
      const st = await billing.sync(req.user, req.body.paymentId);
      pipeline.pushConfig(req.user.id);
      res.json(st);
    } catch (err) {
      throw new HttpError(502, err.message);
    }
  })
);
app.post(
  '/api/billing/cancel',
  auth,
  wrap(async (req, res) => {
    if (!billing.enabled()) throw new HttpError(400, 'Los pagos aún no están configurados.');
    try {
      const st = await billing.cancel(req.user);
      pipeline.pushConfig(req.user.id);
      res.json(st);
    } catch (err) {
      throw new HttpError(400, err.message);
    }
  })
);
// Avisos de Mercado Pago. Responde 200 rápido; la suscripción se vuelve a pedir a la API.
app.post('/api/billing/webhook', async (req, res) => {
  if (!billing.enabled()) return res.status(200).end();
  if (!billing.verify(req.headers, req.query)) console.warn('[billing] aviso con firma inválida (se revisa con la API de todas formas)');
  try {
    const userId = await billing.handleNotification(req.query, req.body);
    if (userId) pipeline.pushConfig(userId);
  } catch (err) {
    console.warn('[billing] webhook:', err.message);
    return res.status(500).end(); // Mercado Pago lo reintentará
  }
  res.status(200).json({ received: true });
});

// ---------- administración ----------
app.post('/api/admin/plan', auth, async (req, res) => {
  if (!config.adminEmails.includes(req.user.email)) throw new HttpError(403, 'Solo administradores.');
  const target = await db.getUserByEmail(String(req.body.email || '').trim().toLowerCase());
  if (!target) throw new HttpError(404, 'Usuario no encontrado.');
  if (!PLANS[req.body.plan]) throw new HttpError(400, 'Plan inválido.');
  await db.setPlan(target.id, req.body.plan);
  pipeline.pushConfig(target.id);
  res.json({ ok: true });
});

// ---------- páginas ----------
// Archivos subidos: públicos por su id largo y aleatorio (los overlays los necesitan sin sesión).
app.get('/media/:id', async (req, res) => {
  const m = await db.getMedia(String(req.params.id));
  if (!m) return res.status(404).end();
  res.set({
    'Content-Type': m.mime,
    'Content-Length': m.size,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
  });
  res.end(m.data);
});

app.get('/health', (req, res) => res.json({ ok: true, live: live.activeCount() }));
app.get('/app', (req, res) => res.sendFile(path.join(PUBLIC, 'dashboard.html')));
app.get('/o/alerts', (req, res) => res.sendFile(path.join(PUBLIC, 'overlay-alerts.html')));
app.get('/o/player', (req, res) => res.sendFile(path.join(PUBLIC, 'player.html')));
app.get('/o/songs', (req, res) => res.sendFile(path.join(PUBLIC, 'overlay-songs.html')));
// Términos y aviso de privacidad, con los datos de contacto y precios actuales.
const fs = require('fs');
const LEGAL_UPDATED = '11 de noviembre de 2026';
const escHtml = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function legalPage(file, title) {
  return (req, res) => {
    const dir = path.join(__dirname, 'legal');
    const email = config.contactEmail
      ? `<a href="mailto:${escHtml(config.contactEmail)}">${escHtml(config.contactEmail)}</a>`
      : '<b>[correo de contacto pendiente]</b>';
    const vars = {
      TITLE: title,
      UPDATED: LEGAL_UPDATED,
      LEGAL_NAME: escHtml(config.legalName || 'el equipo de Mafy'),
      CONTACT_EMAIL: email,
      PRO_PRICE: config.proPriceMxn,
      FOUNDER_PRICE: config.founderPriceMxn,
      FOUNDER_SLOTS: config.founderSlots,
      FREE_HOURS: PLANS.free.liveHours.hours,
    };
    const fill = (t) => t.replace(/\{\{(\w+)\}\}/g, (_, k) => (k in vars ? String(vars[k]) : ''));
    vars.BODY = fill(fs.readFileSync(path.join(dir, file), 'utf8'));
    const html = fill(fs.readFileSync(path.join(dir, 'layout.html'), 'utf8'));
    res.set('Cache-Control', 'no-cache').type('html').send(html);
  };
}
app.get('/terminos', legalPage('terminos.html', 'Términos y condiciones'));
app.get('/privacidad', legalPage('privacidad.html', 'Aviso de privacidad'));

app.get('/o/visualizer', (req, res) => res.sendFile(path.join(PUBLIC, 'overlay-visualizer.html')));
app.get('/o/top', (req, res) => res.sendFile(path.join(PUBLIC, 'overlay-top.html')));
// Código y estilos: el navegador siempre pregunta si hay versión nueva (así una actualización
// no se mezcla con archivos viejos guardados). Imágenes: se guardan un día.
app.use(
  express.static(PUBLIC, {
    extensions: ['html'],
    setHeaders(res, file) {
      res.setHeader('Cache-Control', /\.(js|css|html)$/.test(file) ? 'no-cache' : 'public, max-age=86400');
    },
  })
);

// ---------- errores ----------
app.use('/api', (req, res) => res.status(404).json({ error: 'No encontrado.' }));
app.use((err, req, res, next) => {
  const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
  if (status >= 500) console.error(err);
  const message = err.type === 'entity.too.large' ? 'El archivo es demasiado grande.' : err.message;
  res.status(status).json({ error: status >= 500 ? 'Error interno.' : message });
});

// ---------- WebSocket ----------
const server = http.createServer(app);
hub.attach(server);

hub.onJoin(async (userId, role, ws) => {
  const user = await db.getUser(userId).catch(() => null);
  if (!user) return;
  hub.sendTo(ws, pipeline.helloFor(user));
  if (role === 'player' || role === 'songs' || role === 'dashboard') hub.sendTo(ws, songs.snapshot(userId));
  if (role === 'dashboard') hub.sendTo(ws, { type: 'live:status', ...live.publicStatus(userId) });
  if (role === 'top' || role === 'dashboard') hub.sendTo(ws, top.snapshot(userId));
});

hub.onMessage((userId, role, msg) => {
  if (role !== 'player') return;
  // Niveles del audio de la PC (capturados en el Reproductor) → visualizadores del stream.
  if (msg.type === 'viz:levels') {
    const ok = (a, max) => Array.isArray(a) && a.length <= max && a.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
    if (ok(msg.l, 128) && (msg.w === undefined || ok(msg.w, 64))) hub.send(userId, { type: 'viz:levels', l: msg.l, w: msg.w }, ['visualizer']);
    return;
  }
  songs.onPlayerMessage(userId, msg);
});

setInterval(() => db.purgeSessions().catch(() => {}), 6 * 3600_000).unref();

// Lista de regalos clásicos de TikTok incluida con la app, para que el selector nunca esté vacío.
async function seedGifts() {
  try {
    const gifts = require('./data/gifts.json');
    const n = await db.saveGiftCatalog(
      gifts.map((g) => ({ id: g.id, name: g.name, image: g.image, diamonds: g.coins })),
      { keepExisting: true }
    );
    console.log(`Regalos precargados: ${n}`);
  } catch (err) {
    console.warn('No se pudo precargar la lista de regalos:', err.message);
  }
}

db.init()
  .then(seedGifts)
  .then(() => server.listen(config.port, onListening))
  .catch((err) => {
    console.error('No se pudo conectar a la base de datos. Revisa DATABASE_URL.', err.message);
    process.exit(1);
  });

function onListening() {
  console.log(`${config.appName} escuchando en ${config.baseUrl}`);
  if (!config.eulerApiKey) console.warn('⚠  Falta EULER_API_KEY: la conexión al LIVE puede fallar o limitarse.');
  if (!config.youtubeKey) console.warn('ℹ  Sin YOUTUBE_API_KEY: song request solo acepta links de YouTube.');
  if (!config.googleTtsKey) console.warn('ℹ  Sin GOOGLE_TTS_API_KEY: TTS usa solo la voz del navegador.');
}

function shutdown() {
  live.stopAll();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

module.exports = { app, server };
