// Conexión al chat de Twitch (solo lectura, sin cuenta ni llaves) por IRC sobre WebSocket.
// Emite eventos ya traducidos al formato de Mafy: chat, bits, sub, subgift y raid.
const { EventEmitter } = require('events');
const WebSocket = require('ws');

const IRC_URL = 'wss://irc-ws.chat.twitch.tv:443';
const JOIN_TIMEOUT_MS = 15_000;

// Twitch usa nombres de 4 a 25 letras, números o guion bajo.
const validChannel = (c) => /^[a-z0-9_]{3,25}$/.test(c);

// Separa una línea IRC con etiquetas: @tags :prefijo COMANDO #canal :texto
function parse(line) {
  const msg = { tags: {}, prefix: '', command: '', params: [] };
  let rest = line;
  if (rest.startsWith('@')) {
    const sp = rest.indexOf(' ');
    for (const kv of rest.slice(1, sp).split(';')) {
      const i = kv.indexOf('=');
      const k = i < 0 ? kv : kv.slice(0, i);
      const v = i < 0 ? '' : kv.slice(i + 1);
      msg.tags[k] = v.replace(/\\s/g, ' ').replace(/\\:/g, ';').replace(/\\\\/g, '\\').replace(/\\r|\\n/g, '');
    }
    rest = rest.slice(sp + 1);
  }
  if (rest.startsWith(':')) {
    const sp = rest.indexOf(' ');
    msg.prefix = rest.slice(1, sp);
    rest = rest.slice(sp + 1);
  }
  const trail = rest.indexOf(' :');
  const head = trail >= 0 ? rest.slice(0, trail) : rest;
  const parts = head.split(' ').filter(Boolean);
  msg.command = parts.shift() || '';
  msg.params = parts;
  if (trail >= 0) msg.params.push(rest.slice(trail + 2));
  return msg;
}

const userOf = (tags, prefix) => {
  const login = (tags.login || prefix.split('!')[0] || '').toLowerCase();
  return { uniqueId: login, name: tags['display-name'] || login, avatar: '' };
};

class TwitchChat extends EventEmitter {
  constructor(channel) {
    super();
    this.channel = String(channel || '').toLowerCase().replace(/^[#@]/, '');
    this.ws = null;
    this.closedByUs = false;
  }

  connect() {
    if (!validChannel(this.channel)) return Promise.reject(new Error('Nombre de canal de Twitch inválido.'));
    return new Promise((resolve, reject) => {
      let joined = false;
      const ws = new WebSocket(IRC_URL);
      this.ws = ws;
      const timer = setTimeout(() => {
        if (!joined) {
          reject(new Error('Twitch no respondió a tiempo.'));
          this.disconnect();
        }
      }, JOIN_TIMEOUT_MS);

      ws.on('open', () => {
        ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
        ws.send('PASS SCHMOOPIIE');
        ws.send(`NICK justinfan${10000 + Math.floor(Math.random() * 80000)}`);
        ws.send(`JOIN #${this.channel}`);
      });

      ws.on('message', (data) => {
        for (const line of String(data).split('\r\n')) {
          if (!line) continue;
          const m = parse(line);
          if (m.command === 'PING') {
            ws.send(`PONG :${m.params[0] || 'tmi.twitch.tv'}`);
            continue;
          }
          if (!joined && (m.command === 'ROOMSTATE' || m.command === '366')) {
            joined = true;
            clearTimeout(timer);
            resolve();
            continue;
          }
          if (m.command === 'NOTICE' && !joined) {
            clearTimeout(timer);
            reject(new Error(m.params[1] || 'Twitch rechazó la conexión.'));
            this.disconnect();
            continue;
          }
          if (m.command === 'RECONNECT') {
            ws.close();
            continue;
          }
          this.handle(m);
        }
      });

      ws.on('close', () => {
        clearTimeout(timer);
        if (!joined) reject(new Error('Se cerró la conexión con Twitch.'));
        else if (!this.closedByUs) this.emit('disconnected');
      });
      ws.on('error', (err) => {
        if (!joined) {
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  handle(m) {
    const t = m.tags;
    if (m.command === 'PRIVMSG') {
      const user = userOf(t, m.prefix);
      const bits = Number(t.bits) || 0;
      let text = m.params[1] || '';
      if (text.startsWith('\u0001ACTION ')) text = text.slice(8).replace(/\u0001$/, ''); // mensajes /me
      if (bits > 0) {
        this.emit('event', { kind: 'bits', user, count: bits, msgId: t.id });
        text = text.replace(/\b[a-z]+\d+\b/gi, ' '); // quita los "Cheer100" del texto
      }
      text = text.replace(/\s+/g, ' ').trim();
      if (text) this.emit('event', { kind: 'chat', user, comment: text, msgId: t.id });
      return;
    }
    if (m.command === 'USERNOTICE') {
      const user = userOf(t, m.prefix);
      const id = t['msg-id'];
      if (id === 'sub' || id === 'resub') {
        this.emit('event', { kind: 'sub', user, count: Number(t['msg-param-cumulative-months']) || 1, msgId: t.id });
      } else if (id === 'subgift' || id === 'anonsubgift') {
        // Las subs regaladas de una "mystery gift" ya se avisan juntas: se ignoran las individuales.
        if (t['msg-param-origin-id'] && t['msg-param-community-gift-id']) return;
        this.emit('event', { kind: 'subgift', user, count: 1, msgId: t.id });
      } else if (id === 'submysterygift' || id === 'anonsubmysterygift') {
        this.emit('event', { kind: 'subgift', user, count: Number(t['msg-param-mass-gift-count']) || 1, msgId: t.id });
      } else if (id === 'raid') {
        this.emit('event', { kind: 'raid', user: { ...user, name: t['msg-param-displayName'] || user.name }, count: Number(t['msg-param-viewerCount']) || 0, msgId: t.id });
      }
    }
  }

  disconnect() {
    this.closedByUs = true;
    try {
      this.ws?.close();
    } catch {
      /* ignorar */
    }
  }
}

// ¿Está en vivo el canal? Usa un servicio público; si falla, se asume que sí (no bloquea al streamer).
async function isLive(channel) {
  try {
    const res = await fetch(`https://decapi.me/twitch/uptime/${encodeURIComponent(channel)}`, {
      signal: AbortSignal.timeout(8000),
    });
    const text = (await res.text()).toLowerCase();
    if (!res.ok) return true;
    return !text.includes('is offline');
  } catch {
    return true;
  }
}

module.exports = { TwitchChat, isLive, validChannel, _parse: parse };
