// Cloudflare Workers + Durable Objects — 24/7 Hostless Persistent Planet Server
// Persists all wood logs/blocks, flowers & recent chat 24/7,
// and assigns the FIRST connected player in each room as World Leader (controlling School Friends & Monster Waves)
// while syncing all wood, co-op monster combat, sword slashes, and friends to everyone!

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return new Response(JSON.stringify({ ok: true, service: 'johnny-planet-24x7' }), {
        headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }
      });
    }
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Johnny Chan 24/7 Planet Multiplayer Server is running.', {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' }
      });
    }
    const roomName = (url.searchParams.get('room') || 'MAIN').toUpperCase().slice(0, 24);
    const id = env.PLANET_ROOM.idFromName(roomName);
    const stub = env.PLANET_ROOM.get(id);
    return stub.fetch(request);
  }
};

export class PlanetRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Map(); // insertion-ordered: ws -> { id, name, outfit, p, f }
    this.leaderId = null;
    this.loaded = false;
    this.woods = [];
    this.flowers = [];
    this.recentChat = [];
    this.friendsSnap = { active: false, list: [] };
    this.tdSnap = { active: false, wave: 0, rem: 0, crocs: [] };
  }

  async ensureLoaded() {
    if (this.loaded) return;
    const [w, b, f, c] = await Promise.all([
      this.state.storage.get('woods'),
      this.state.storage.get('blocks'),
      this.state.storage.get('flowers'),
      this.state.storage.get('recentChat')
    ]);
    if (Array.isArray(w)) {
      this.woods = w;
    } else if (Array.isArray(b)) {
      this.woods = b.map((x, idx) => ({
        uid: 'legacy_' + idx,
        isBlock: true,
        style: x.style || 0,
        gx: x.gx || 0, gz: x.gz || 0, layer: x.layer || 0,
        r0: x.r0, r1: x.r1, mode: 0, base: (x.layer || 0) * 1.5,
        organized: true, dir: x.dir, fwd: [1, 0, 0]
      }));
    } else {
      this.woods = [];
    }
    this.flowers = Array.isArray(f) ? f : [];
    this.recentChat = Array.isArray(c) ? c : [];
    this.loaded = true;
  }

  recomputeLeader() {
    const first = this.sessions.values().next();
    return first.done ? null : first.value.id;
  }

  broadcast(payload, excludeWs = null) {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
    for (const ws of this.sessions.keys()) {
      if (ws === excludeWs) continue;
      try { ws.send(raw); } catch (_) { this.sessions.delete(ws); }
    }
  }

  async fetch(request) {
    await this.ensureLoaded();
    const url = new URL(request.url);
    const playerId = (url.searchParams.get('id') || ('p_' + crypto.randomUUID().slice(0, 8))).slice(0, 24);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    const meta = { id: playerId, name: '旅人', outfit: 'photographer', p: [0.82, 0.36, 0.44], f: [0, 0, 1] };
    this.sessions.set(server, meta);
    if (!this.leaderId) {
      this.leaderId = meta.id;
    }

    const players = [];
    for (const [ws, m] of this.sessions.entries()) {
      if (ws !== server) players.push({ id: m.id, name: m.name, outfit: m.outfit, p: m.p });
    }
    server.send(JSON.stringify({
      type: 'worldSync',
      leaderId: this.leaderId,
      players,
      woods: this.woods,
      flowers: this.flowers,
      recentChat: this.recentChat,
      friends: this.friendsSnap,
      td: this.tdSnap
    }));

    server.addEventListener('message', async (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (!msg || typeof msg !== 'object') return;
      msg.from = meta.id;

      if (msg.type === 'join' || msg.type === 'state') {
        if (typeof msg.name === 'string') meta.name = msg.name.slice(0, 14);
        if (typeof msg.outfit === 'string') meta.outfit = msg.outfit.slice(0, 20);
        if (Array.isArray(msg.p) && msg.p.length === 3) meta.p = msg.p;
        if (Array.isArray(msg.f) && msg.f.length === 3) meta.f = msg.f;
        this.broadcast({
          type: 'state',
          from: meta.id,
          name: meta.name,
          outfit: meta.outfit,
          p: meta.p,
          f: meta.f,
          mv: !!msg.mv
        }, server);
      } else if (msg.type === 'chat' && typeof msg.text === 'string') {
        const text = msg.text.trim().slice(0, 60);
        if (!text) return;
        const entry = { name: meta.name, text, ts: Date.now() };
        this.recentChat.push(entry);
        if (this.recentChat.length > 20) this.recentChat.shift();
        this.state.storage.put('recentChat', this.recentChat);
        this.broadcast({ type: 'chat', from: meta.id, name: meta.name, outfit: meta.outfit, text }, server);
      } else if (msg.type === 'woodUpsert' && Array.isArray(msg.dir)) {
        const uid = String(msg.uid || ('w_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6))).slice(0, 48);
        const rec = {
          uid,
          isBlock: !!msg.isBlock,
          style: msg.style || 0,
          gx: msg.gx || 0, gz: msg.gz || 0, layer: msg.layer || 0,
          r0: msg.r0 != null ? msg.r0 : null,
          r1: msg.r1 != null ? msg.r1 : null,
          mode: msg.mode || 0,
          base: msg.base || 0,
          organized: !!msg.organized,
          dir: msg.dir,
          fwd: Array.isArray(msg.fwd) ? msg.fwd : [1, 0, 0]
        };
        this.woods = this.woods.filter((w) => w.uid !== uid && !(rec.isBlock && w.isBlock && w.gx === rec.gx && w.gz === rec.gz && w.layer === rec.layer));
        this.woods.push(rec);
        if (this.woods.length > 180) this.woods.shift();
        this.state.storage.put('woods', this.woods);
        this.broadcast({ type: 'woodUpsert', from: meta.id, ...rec }, server);
      } else if (msg.type === 'woodRemove' && typeof msg.uid === 'string') {
        const prevLen = this.woods.length;
        this.woods = this.woods.filter((w) => w.uid !== msg.uid);
        if (this.woods.length !== prevLen) this.state.storage.put('woods', this.woods);
        this.broadcast({ type: 'woodRemove', from: meta.id, uid: msg.uid }, server);
      } else if (msg.type === 'block' && Array.isArray(msg.dir)) {
        const uid = 'b_' + msg.gx + '_' + msg.gz + '_' + msg.layer;
        const rec = {
          uid, isBlock: true, style: msg.style || 0,
          gx: msg.gx || 0, gz: msg.gz || 0, layer: msg.layer || 0,
          r0: msg.r0, r1: msg.r1, mode: 0, base: (msg.layer || 0) * 1.5,
          organized: true, dir: msg.dir, fwd: [1, 0, 0]
        };
        this.woods = this.woods.filter((w) => w.uid !== uid);
        this.woods.push(rec);
        if (this.woods.length > 180) this.woods.shift();
        this.state.storage.put('woods', this.woods);
        this.broadcast({ type: 'woodUpsert', from: meta.id, ...rec }, server);
      } else if (msg.type === 'flower' && Array.isArray(msg.dir)) {
        const rec = { kind: msg.kind || 'cosmos', stage: msg.stage || 2, dir: msg.dir, lilyIdx: msg.lilyIdx || 0 };
        this.flowers.push(rec);
        if (this.flowers.length > 80) this.flowers.shift();
        this.state.storage.put('flowers', this.flowers);
        this.broadcast(msg, server);
      } else if (msg.type === 'friendsSync' && meta.id === this.leaderId) {
        this.friendsSnap = { active: !!msg.active, list: Array.isArray(msg.list) ? msg.list.slice(0, 6) : [] };
        this.broadcast({ type: 'friendsSync', from: meta.id, ...this.friendsSnap }, server);
      } else if (msg.type === 'tdSync' && meta.id === this.leaderId) {
        this.tdSnap = {
          active: !!msg.active,
          wave: msg.wave || 0,
          rem: msg.rem || 0,
          crocs: Array.isArray(msg.crocs) ? msg.crocs.slice(0, 48) : []
        };
        this.broadcast({ type: 'tdSync', from: meta.id, ...this.tdSnap }, server);
      } else if (msg.type === 'tdHit' && typeof msg.cid === 'string') {
        this.broadcast({
          type: 'tdHit',
          from: meta.id,
          cid: msg.cid,
          dmg: Math.min(200, Math.max(1, Number(msg.dmg) || 28)),
          popColor: typeof msg.popColor === 'string' ? msg.popColor.slice(0, 16) : '#38bdf8'
        }, server);
      } else if (msg.type === 'slashFx' && Array.isArray(msg.p)) {
        this.broadcast({ type: 'slashFx', from: meta.id, p: msg.p }, server);
      }
    });

    const cleanup = () => {
      if (!this.sessions.has(server)) return;
      this.sessions.delete(server);
      this.broadcast({ type: 'leave', from: meta.id });
      if (meta.id === this.leaderId) {
        this.leaderId = this.recomputeLeader();
        if (!this.leaderId) {
          this.friendsSnap = { active: false, list: [] };
          this.tdSnap = { active: false, wave: 0, rem: 0, crocs: [] };
        } else {
          this.broadcast({ type: 'leader', leaderId: this.leaderId });
        }
      }
    };
    server.addEventListener('close', cleanup);
    server.addEventListener('error', cleanup);

    return new Response(null, { status: 101, webSocket: client });
  }
}
