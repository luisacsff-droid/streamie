// Gestiona una conexión al TikTok LIVE por streamer, con reconexión y conteo de horas.
const { TikTokLiveConnection, WebcastEvent, ControlEvent, UserOfflineError, getRandomPresets } = require('tiktok-live-connector');

// Pedimos todo a TikTok "desde México en español", para que los nombres de los regalos
// lleguen como los ve el streamer (Rosa, Tulipán…) y no en inglés.
const MX_LOCATION = { lang_country: 'es-MX', lang: 'es', country: 'MX', tz_name: 'America/Mexico_City' };
function clientPresets() {
  try {
    return { ...getRandomPresets(), location: MX_LOCATION };
  } catch {
    return undefined;
  }
}

// Descarga el catálogo de regalos del LIVE (nombres, imagen y monedas) sin frenar la conexión.
async function loadGiftCatalog(conn) {
  try {
    const gifts = await conn.fetchAvailableGifts();
    if (Array.isArray(gifts) && gifts.length) {
      const n = await db.saveGiftCatalog(
        gifts.map((g) => ({
          id: String(g.id ?? ''),
          name: g.name || '',
          diamonds: Number(g.diamond_count ?? g.diamondCount) || 0,
          image: g.image?.url_list?.[0] || g.image?.urlList?.[0] || g.icon?.url_list?.[0] || g.icon?.urlList?.[0] || '',
        }))
      );
      console.log(`[live] catálogo de regalos actualizado (${n})`);
    }
  } catch (err) {
    console.warn('[live] no se pudo bajar la lista de regalos:', err?.message);
  }
}
const config = require('./config');
const db = require('./db');
const hub = require('./hub');
const state = require('./state');
const pipeline = require('./pipeline');
const top = require('./modules/top');
const twitch = require('./twitch');
const { FollowListener } = require('./twitch-follows');
const { getPlan } = require('./plans');

const WAIT_RETRY_MS = 60_000; // revisar cada minuto si ya empezó el LIVE
const WAIT_MAX_MS = 3 * 3600_000; // dejar de esperar tras 3 horas
const USAGE_TICK_MS = 60_000;
const MAX_ERROR_RETRIES = 5;
const TWITCH_CHECK_MS = 5 * 60_000; // cada 5 minutos se revisa si el stream de Twitch sigue en vivo

const lives = new Map(); // userId -> estado de conexión

function publicStatus(userId) {
  const l = lives.get(userId);
  if (!l) return { status: 'offline', message: '' };
  return { status: l.status, message: l.message, username: l.username, platform: l.platform, follows: l.followsState || null, since: l.since, viewers: l.viewers || 0 };
}

function setStatus(userId, status, message = '') {
  const l = lives.get(userId);
  if (!l) return;
  l.status = status;
  l.message = message;
  if (status === 'live') l.since = Date.now();
  hub.send(userId, { type: 'live:status', ...publicStatus(userId) }, ['dashboard']);
}

const pushStatus = (userId) => hub.send(userId, { type: 'live:status', ...publicStatus(userId) }, ['dashboard']);

function activeCount() {
  let n = 0;
  for (const l of lives.values()) if (l.status === 'live' || l.status === 'connecting') n++;
  return n;
}

function limitMessage(user) {
  const { hours, period } = getPlan(user.plan).liveHours;
  return period === 'week'
    ? `Usaste tus ${hours} horas de LIVE de esta semana. Se renuevan el lunes, o pásate a Pro para seguir.`
    : `Usaste tus ${hours} horas de LIVE de este mes.`;
}

async function remainingSeconds(user) {
  const { hours, period } = getPlan(user.plan).liveHours;
  return hours * 3600 - (await db.getUsageSeconds(user.id, period));
}

// La librería ha cambiado nombres de campos entre versiones (v2: comment/giftDetails,
// v3: content/gift). Leemos ambos para no depender de una sola.
const img = (m) => m?.urlList?.[0] || m?.url?.[0] || '';

const toUser = (u = {}) => {
  const handle = u.uniqueId || u.displayId || '';
  return {
    uniqueId: handle || String(u.id || u.userId || ''),
    name: u.nickname || handle || 'alguien',
    avatar: img(u.avatarThumb) || img(u.profilePicture),
  };
};

// TikTok puede volver a mandar mensajes ya recibidos (sobre todo al reconectar). Se descartan
// los repetidos (por msgId) y los viejos (más de 2 min), para que la voz no lea chat atrasado.
const STALE_MS = 2 * 60_000;
function isRepeatOrOld(userId, d) {
  const l = lives.get(userId);
  const common = d?.common || {};
  let t = Number(common.createTime || d?.createTime || 0);
  if (t && t < 1e12) t *= 1000; // a veces viene en segundos
  if (t && Date.now() - t > STALE_MS) return true;
  const id = String(common.msgId || d?.msgId || '');
  if (!l || !id || id === '0') return false;
  if (!l.seenMsgs) l.seenMsgs = new Set();
  if (l.seenMsgs.has(id)) return true;
  l.seenMsgs.add(id);
  if (l.seenMsgs.size > 2000) l.seenMsgs.delete(l.seenMsgs.values().next().value);
  return false;
}

function wire(userId, conn) {
  const emit = (event) => pipeline.handleEvent(userId, event);

  // Stickers (emotes) del chat: llegan solos o dentro de un mensaje.
  const emitStickers = (user, list) => {
    for (const e of list || []) {
      const em = e?.emote || e;
      const id = em?.emoteId || em?.emote_id;
      if (id) emit({ kind: 'sticker', user, sticker: { id: String(id), image: img(em.image) } });
    }
  };

  conn.on(WebcastEvent.CHAT, (d) => {
    if (isRepeatOrOld(userId, d)) return;
    const user = toUser(d.user);
    emitStickers(user, d.emotes);
    const comment = d.content ?? d.comment ?? '';
    if (!comment) return;
    emit({ kind: 'chat', user, comment });
  });

  conn.on(WebcastEvent.EMOTE, (d) => !isRepeatOrOld(userId, d) && emitStickers(toUser(d.user), d.emoteList || d.emotes));

  conn.on(WebcastEvent.GIFT, (d) => {
    const g = d.gift || d.giftDetails || {};
    const type = g.type ?? g.giftType;
    // Los regalos en racha (tipo 1) llegan varias veces; solo se procesa el final.
    if (type === 1 && !d.repeatEnd) return;
    if (isRepeatOrOld(userId, d)) return;
    emit({
      kind: 'gift',
      user: toUser(d.user),
      gift: {
        id: d.giftId,
        name: g.name || g.giftName || 'regalo',
        image: img(g.icon) || img(g.image) || img(g.giftImage),
        diamonds: Number(g.diamondCount) || 0,
        count: Number(d.repeatCount) || 1,
      },
    });
  });

  // Me gusta (tap tap): llegan en grupos; likeCount es cuántos mandó en este grupo.
  conn.on(WebcastEvent.LIKE, (d) => {
    if (isRepeatOrOld(userId, d)) return;
    emit({ kind: 'like', user: toUser(d.user), count: Number(d.likeCount) || 1 });
  });

  conn.on(WebcastEvent.FOLLOW, (d) => emit({ kind: 'follow', user: toUser(d.user) }));
  conn.on(WebcastEvent.SHARE, (d) => emit({ kind: 'share', user: toUser(d.user) }));

  conn.on(WebcastEvent.ROOM_USER, (d) => {
    const l = lives.get(userId);
    if (l) l.viewers = Number(d.viewerCount ?? d.total) || 0;
  });

  conn.on(WebcastEvent.STREAM_END, () => {
    pipeline.log(userId, { kind: 'system', text: 'El LIVE terminó.' });
    stop(userId, 'El LIVE terminó.');
  });

  conn.on(ControlEvent.DISCONNECTED, () => {
    const l = lives.get(userId);
    if (!l || l.stopping) return;
    pipeline.log(userId, { kind: 'system', text: 'Se perdió la conexión, reintentando…' });
    schedule(userId, 5000);
  });

  conn.on(ControlEvent.ERROR, ({ info, exception }) => {
    console.warn(`[live ${userId}]`, info, exception?.message || '');
  });
}

function schedule(userId, ms) {
  const l = lives.get(userId);
  if (!l || l.stopping) return;
  clearTimeout(l.retryTimer);
  l.retryTimer = setTimeout(() => attempt(userId), ms);
}

// ---------- Twitch ----------
function wireTwitch(userId, conn) {
  conn.on('event', (ev) => {
    if (ev.msgId) {
      if (isRepeatOrOld(userId, { common: { msgId: ev.msgId } })) return;
    }
    pipeline.handleEvent(userId, ev);
  });
  conn.on('disconnected', () => {
    const l = lives.get(userId);
    if (!l || l.stopping) return;
    setStatus(userId, 'connecting', 'Se perdió la conexión con Twitch, reintentando…');
    schedule(userId, 5000);
  });
}

// Follows: solo si el streamer conectó su cuenta de Twitch (se queda abierto aunque el chat se reconecte).
function startFollows(userId, l) {
  if (l.follows) return;
  const f = new FollowListener(userId);
  l.follows = f;
  const setF = (state, text) => {
    l.followsState = state;
    pushStatus(userId);
    if (text) pipeline.log(userId, { kind: 'system', text });
  };
  setF('starting');
  f.on('follow', (user, msgId) => {
    if (msgId && isRepeatOrOld(userId, { common: { msgId: 'f' + msgId } })) return;
    pipeline.handleEvent(userId, { kind: 'follow', user });
  });
  f.on('ready', (login) => {
    const mismatch = login && login !== l.username;
    setF('on', mismatch
      ? `Ojo: tu cuenta de Twitch conectada es ${login}, pero el canal es ${l.username}. Los follows que salen son los de ${login}.`
      : 'Alertas de follow de Twitch activadas');
  });
  f.on('warn', (m) => {
    console.warn(`[twitch follows ${userId}]`, m);
    setF('error', `No pude activar los follows de Twitch (${String(m).slice(0, 80)}). Desconecta y vuelve a conectar tu cuenta de Twitch.`);
  });
  f.on('revoked', () => setF('error', 'Twitch quitó el permiso de follows. Vuelve a conectar tu cuenta.'));
  f.start()
    .then((ok) => {
      if (!ok) setF('off', 'Tu cuenta de Twitch no está conectada: no saldrán alertas de follow. Usa el botón morado “Conectar mi cuenta de Twitch”.');
    })
    .catch((err) => f.emit('warn', err.message));
}

async function attemptTwitch(userId, l) {
  startFollows(userId, l);
  if (!(await twitch.isLive(l.username))) {
    if (Date.now() - l.startedAt > WAIT_MAX_MS) return stop(userId, 'Dejé de esperar: el stream no empezó en 3 horas.');
    setStatus(userId, 'waiting', `${l.username} no está en vivo en Twitch. Me conecto solo cuando empiece.`);
    return schedule(userId, WAIT_RETRY_MS);
  }
  setStatus(userId, 'connecting', `Conectando al chat de Twitch de ${l.username}…`);
  const conn = new twitch.TwitchChat(l.username);
  l.conn = conn;
  wireTwitch(userId, conn);
  try {
    await conn.connect();
    if (l.stopping) return conn.disconnect();
    l.errors = 0;
    if (!l.everConnected) state.resetSession(userId);
    l.everConnected = true;
    setStatus(userId, 'live', `Conectado al stream de Twitch de ${l.username}`);
    pipeline.log(userId, { kind: 'system', text: `Conectado al chat de Twitch de ${l.username}` });
    // Las horas solo cuentan mientras el stream está en vivo.
    clearInterval(l.liveCheck);
    l.liveCheck = setInterval(async () => {
      if (l.stopping) return clearInterval(l.liveCheck);
      const on = await twitch.isLive(l.username);
      if (!on && l.status === 'live') {
        l.offlineSince = Date.now();
        setStatus(userId, 'waiting', 'Tu stream de Twitch está apagado. Sigo escuchando el chat y no cuento horas.');
      } else if (on && l.status === 'waiting') {
        l.offlineSince = 0;
        setStatus(userId, 'live', `Conectado al stream de Twitch de ${l.username}`);
      } else if (!on && l.offlineSince && Date.now() - l.offlineSince > WAIT_MAX_MS) {
        stop(userId, 'Me desconecté: tu stream lleva 3 horas apagado.');
      }
    }, TWITCH_CHECK_MS);
  } catch (err) {
    if (l.stopping) return;
    l.errors = (l.errors || 0) + 1;
    console.warn(`[twitch ${userId}] error al conectar:`, err?.message);
    if (l.errors > MAX_ERROR_RETRIES) return stop(userId, `No pude conectar al chat de Twitch: ${err?.message || 'error desconocido'}`);
    setStatus(userId, 'error', `Error al conectar con Twitch (intento ${l.errors}/${MAX_ERROR_RETRIES}), reintentando…`);
    schedule(userId, 5000 * 2 ** l.errors);
  }
}

async function attempt(userId) {
  const l = lives.get(userId);
  if (!l || l.stopping) return;
  let user;
  try {
    user = await db.getUser(userId);
  } catch (err) {
    console.warn(`[live ${userId}] base de datos no disponible:`, err.message);
    return schedule(userId, 10_000);
  }
  if (!user) return stop(userId);

  if ((await remainingSeconds(user)) <= 0) {
    return stop(userId, limitMessage(user));
  }
  if (activeCount() >= config.maxConnections) {
    setStatus(userId, 'waiting', 'Servidor lleno, reintentando en un minuto…');
    return schedule(userId, WAIT_RETRY_MS);
  }

  try {
    l.conn?.removeAllListeners();
    l.conn?.disconnect?.();
  } catch {
    /* ignorar */
  }

  if (l.platform === 'twitch') return attemptTwitch(userId, l);

  setStatus(userId, 'connecting', `Conectando a @${l.username}…`);
  const conn = new TikTokLiveConnection(l.username, {
    signApiKey: config.eulerApiKey || undefined,
    processInitialData: false,
    enableExtendedGiftInfo: false,
    clientPresets: clientPresets(),
  });
  l.conn = conn;
  wire(userId, conn);

  try {
    await conn.connect();
    if (l.stopping) return conn.disconnect();
    l.errors = 0;
    state.resetSession(userId);
    loadGiftCatalog(conn);
    setStatus(userId, 'live', `Conectado al LIVE de @${l.username}`);
    pipeline.log(userId, { kind: 'system', text: `Conectado al LIVE de @${l.username}` });
  } catch (err) {
    if (l.stopping) return;
    const offline = err instanceof UserOfflineError || /offline|not.*live|isn't online/i.test(err?.message || '');
    if (offline) {
      if (Date.now() - l.startedAt > WAIT_MAX_MS) return stop(userId, 'Dejé de esperar: el LIVE no empezó en 3 horas.');
      setStatus(userId, 'waiting', `@${l.username} no está en vivo. Me conecto solo cuando empiece.`);
      return schedule(userId, WAIT_RETRY_MS);
    }
    l.errors = (l.errors || 0) + 1;
    console.warn(`[live ${userId}] error al conectar:`, err?.message);
    if (l.errors > MAX_ERROR_RETRIES) {
      const reason = /room id/i.test(err?.message || '')
        ? `No encontré a @${l.username} en TikTok. Revisa que el usuario esté bien escrito.`
        : `No pude conectar: ${err?.message || 'error desconocido'}`;
      return stop(userId, reason);
    }
    setStatus(userId, 'error', `Error al conectar (intento ${l.errors}/${MAX_ERROR_RETRIES}), reintentando…`);
    schedule(userId, 5000 * 2 ** l.errors);
  }
}

async function start(user) {
  const platform = user.platform === 'twitch' ? 'twitch' : 'tiktok';
  const username = (platform === 'twitch' ? user.twitchUsername : user.tiktokUsername || '').replace(/^@/, '').trim();
  if (!username) throw new Error(platform === 'twitch' ? 'Primero guarda tu canal de Twitch.' : 'Primero guarda tu usuario de TikTok.');
  if ((await remainingSeconds(user)) <= 0) throw new Error(limitMessage(user));

  stop(user.id, '', true);
  top.reset(user.id); // los tops empiezan de cero en cada LIVE (no al reconectarse solo)
  const l = { username, platform, status: 'connecting', message: '', startedAt: Date.now(), errors: 0, stopping: false };
  lives.set(user.id, l);

  // Cuenta las horas solo mientras está conectado al LIVE.
  l.usageTimer = setInterval(async () => {
    if (l.status !== 'live') return;
    try {
      await db.addUsage(user.id, USAGE_TICK_MS / 1000);
      const fresh = await db.getUser(user.id);
      if (fresh && (await remainingSeconds(fresh)) <= 0) stop(user.id, limitMessage(fresh));
    } catch (err) {
      console.warn('[live] no se pudo registrar el uso:', err.message);
    }
  }, USAGE_TICK_MS);

  attempt(user.id);
  return publicStatus(user.id);
}

function stop(userId, message = '', silent = false) {
  const l = lives.get(userId);
  if (!l) return;
  l.stopping = true;
  clearTimeout(l.retryTimer);
  clearInterval(l.usageTimer);
  clearInterval(l.liveCheck);
  l.follows?.stop();
  try {
    l.conn?.removeAllListeners();
    l.conn?.disconnect?.();
  } catch {
    /* ignorar */
  }
  lives.delete(userId);
  if (!silent) hub.send(userId, { type: 'live:status', status: 'offline', message }, ['dashboard']);
}

function stopAll() {
  for (const id of [...lives.keys()]) stop(id, 'Servidor reiniciándose.');
}

module.exports = { start, stop, stopAll, publicStatus, remainingSeconds, activeCount, _wire: wire };
