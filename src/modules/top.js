// Tops del LIVE: quién ha dado más tap tap (me gusta) y quién ha regalado más monedas.
// Viven en memoria y se reinician al pulsar "Conectar" o con el botón "Reiniciar tops".
const hub = require('../hub');
const state = require('../state');

const SIZE = 3;
const PUSH_MS = 1000; // los me gusta llegan muy seguido: se manda como máximo 1 vez por segundo

function boards(userId) {
  const s = state.get(userId);
  if (!s.top) s.top = { likes: new Map(), gifts: new Map(), timer: null };
  return s.top;
}

function add(userId, board, user, amount) {
  const n = Number(amount);
  if (!user?.uniqueId || !(n > 0)) return;
  const b = boards(userId);
  const map = b[board];
  const row = map.get(user.uniqueId) || { id: user.uniqueId, name: user.name, avatar: user.avatar, n: 0 };
  row.n += n;
  // Se guarda el nombre y la foto más recientes.
  if (user.name) row.name = user.name;
  if (user.avatar) row.avatar = user.avatar;
  map.set(user.uniqueId, row);
  if (map.size > 5000) trim(map);
  schedule(userId);
}

// Si un LIVE enorme junta demasiadas personas, se quedan las 1000 con más puntos.
function trim(map) {
  const keep = [...map.values()].sort((a, b) => b.n - a.n).slice(0, 1000);
  map.clear();
  for (const r of keep) map.set(r.id, r);
}

const topOf = (map) =>
  [...map.values()]
    .sort((a, b) => b.n - a.n)
    .slice(0, SIZE)
    .map(({ name, avatar, n }) => ({ name, avatar, n }));

function snapshot(userId) {
  const b = boards(userId);
  return { type: 'top', likes: topOf(b.likes), gifts: topOf(b.gifts) };
}

function schedule(userId) {
  const b = boards(userId);
  if (b.timer) return;
  b.timer = setTimeout(() => {
    b.timer = null;
    push(userId);
  }, PUSH_MS);
}

const push = (userId) => hub.send(userId, snapshot(userId), ['top', 'dashboard']);

function reset(userId) {
  const b = boards(userId);
  b.likes.clear();
  b.gifts.clear();
  push(userId);
}

module.exports = { add, snapshot, reset };
