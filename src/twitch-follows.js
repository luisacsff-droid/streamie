// Escucha los follows de un canal de Twitch por EventSub (WebSocket) con el token del streamer.
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const twitchAuth = require('./twitch-auth');

const WS_URL = process.env.TWITCH_EVENTSUB_URL || 'wss://eventsub.wss.twitch.tv/ws';

class FollowListener extends EventEmitter {
  constructor(userId) {
    super();
    this.userId = userId;
    this.ws = null;
    this.closedByUs = false;
    this.keepaliveMs = 15_000;
    this.watchdog = null;
  }

  async start(url = WS_URL) {
    this.auth = await twitchAuth.getAuth(this.userId);
    if (!this.auth) return false; // el streamer no ha conectado su cuenta: no hay follows
    this.open(url);
    return true;
  }

  open(url) {
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.on('message', (data) => this.onMessage(ws, data).catch((err) => this.emit('warn', err.message)));
    ws.on('close', () => {
      clearTimeout(this.watchdog);
      if (this.ws === ws && !this.closedByUs) this.retry();
    });
    ws.on('error', () => {});
  }

  // Si Twitch deja de mandar keepalive, se reconecta.
  pet() {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => this.ws?.terminate(), this.keepaliveMs + 10_000);
  }

  retry() {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => !this.closedByUs && this.open(WS_URL), 5000);
  }

  async onMessage(ws, data) {
    const msg = JSON.parse(String(data));
    const type = msg.metadata?.message_type;
    this.pet();
    if (type === 'session_welcome') {
      this.keepaliveMs = (msg.payload.session.keepalive_timeout_seconds || 10) * 1000;
      if (this.reconnecting) {
        this.reconnecting = false;
        return; // tras session_reconnect las suscripciones se conservan
      }
      await this.subscribe(msg.payload.session.id);
    } else if (type === 'session_reconnect') {
      // Twitch pide moverse a otra dirección: se abre la nueva y luego se cierra la vieja.
      this.reconnecting = true;
      const old = ws;
      this.open(msg.payload.session.reconnect_url);
      setTimeout(() => {
        try {
          old.close();
        } catch {
          /* ignorar */
        }
      }, 2000);
    } else if (type === 'notification' && msg.payload.subscription?.type === 'channel.follow') {
      const e = msg.payload.event;
      this.emit('follow', { uniqueId: e.user_login, name: e.user_name || e.user_login, avatar: '' }, msg.metadata.message_id);
    } else if (type === 'revocation') {
      this.emit('revoked');
    }
  }

  async subscribe(sessionId, again = true) {
    const body = {
      type: 'channel.follow',
      version: '2',
      condition: { broadcaster_user_id: this.auth.id, moderator_user_id: this.auth.id },
      transport: { method: 'websocket', session_id: sessionId },
    };
    try {
      await twitchAuth.helix('/eventsub/subscriptions', this.auth.access, { method: 'POST', body: JSON.stringify(body) });
      this.emit('ready', this.auth.login);
    } catch (err) {
      if (err.status === 401 && again) {
        this.auth = await twitchAuth.refresh(this.userId, this.auth);
        return this.subscribe(sessionId, false);
      }
      throw err;
    }
  }

  stop() {
    this.closedByUs = true;
    clearTimeout(this.watchdog);
    clearTimeout(this.retryTimer);
    try {
      this.ws?.close();
    } catch {
      /* ignorar */
    }
  }
}

module.exports = { FollowListener };
