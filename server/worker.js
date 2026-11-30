// Cloudflare Workers + Durable Objects — 24/7 Official Persistent World, Private Rooms & Practice Leaderboard (v2.2)
// - Official Mode (mode=official / public): ONE single shared 24/7 world ("official:MAIN") where everyone's
//   edits (wood blocks, round wood logs, flowers, grass wear, chat, practice leaderboard) are permanently persisted 24/7.
// - Private Mode (mode=private): Fresh isolated room per room code ("private:<ROOM>").
// - Master Authority: First connected player (or sole player) is Master (leaderId), exclusively controlling
//   Night Mode (晚間模式) & Tower Defense (防塔模式), while all players see each other's colored pet squirrels,
//   co-op outfit skills (Space/F), and shared building.

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type'
    };
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    if (url.pathname === '/health') {
      return new Response(JSON.stringify({ ok: true, service: 'johnny-planet-24x7', version: 2.2 }), {
        headers: { 'content-type': 'application/json', ...cors }
      });
    }
    if (url.pathname === '/status' || url.pathname === '/leaderboard') {
      const id = env.PLANET_ROOM.idFromName('official:MAIN');
      const stub = env.PLANET_ROOM.get(id);
      return stub.fetch(request);
    }
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Johnny Chan 24/7 Official Planet Server (v2.2) is running.', {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8', ...cors }
      });
    }
    const rawMode = (url.searchParams.get('mode') || 'official').toLowerCase();
    const isPrivate = rawMode === 'private';
    let roomKey;
    if (isPrivate) {
      const rawRoom = (url.searchParams.get('room') || 'JC-0000').toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24) || 'JC-0000';
      roomKey = `private:${rawRoom}`;
    } else {
      roomKey = 'official:MAIN';
    }
    const id = env.PLANET_ROOM.idFromName(roomKey);
    const stub = env.PLANET_ROOM.get(id);
    return stub.fetch(request);
  }
};

export class PlanetRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Map(); // insertion-ordered: ws -> { id, name, outfit, p, f, pp, pf, pfl, pc }
    this.leaderId = null;
    this.loaded = false;
    this.woods = [];
    this.crafts = [];
    this.flowers = [];
    this.wearStamps = [];
    this.recentChat = [];
    this.leaderboard = []; // [{ name, score, ts }] sorted desc by score
    this.worldMode = { night: false };
    this.friendsSnap = { active: false, list: [] };
    this.tdSnap = { active: false, wave: 0, rem: 0, crocs: [] };
    this.wearDirty = false;
    this.lastWearSave = 0;
  }

  async ensureLoaded() {
    if (this.loaded) return;
    const [w, b, f, c, ws, wm, lb, cr] = await Promise.all([
      this.state.storage.get('woods'),
      this.state.storage.get('blocks'),
      this.state.storage.get('flowers'),
      this.state.storage.get('recentChat'),
      this.state.storage.get('wearStamps'),
      this.state.storage.get('worldMode'),
      this.state.storage.get('leaderboard'),
      this.state.storage.get('crafts')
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
    this.wearStamps = Array.isArray(ws) ? ws : [];
    this.worldMode = (wm && typeof wm === 'object') ? { night: !!wm.night } : { night: false };
    this.leaderboard = Array.isArray(lb) ? lb : [];
    this.crafts = Array.isArray(cr) ? cr : [];
    // Shared library works: each one lives under its own key (they can carry an image), plus an ordered id index
    const ids = await this.state.storage.get('workIds');
    this.workIds = Array.isArray(ids) ? ids.slice(-48) : [];
    this.works = new Map();
    if (this.workIds.length) {
      const recs = await this.state.storage.get(this.workIds.map((id) => 'work:' + id));
      this.workIds = this.workIds.filter((id) => {
        const rec = recs.get('work:' + id);
        if (rec) this.works.set(id, rec);
        return !!rec;
      });
    }
    this.loaded = true;
  }

  upsertLeaderboard(rawName, rawScore) {
    const name = String(rawName || '旅人').trim().slice(0, 14) || '旅人';
    const score = Math.max(0, Math.min(99999, Math.floor(Number(rawScore) || 0)));
    if (score <= 0) return false;
    const key = name.toLowerCase();
    const idx = this.leaderboard.findIndex((e) => (e.name || '').toLowerCase() === key);
    let changed = false;
    if (idx >= 0) {
      if (score > (this.leaderboard[idx].score || 0)) {
        this.leaderboard[idx] = { name, score, ts: Date.now() };
        changed = true;
      }
    } else {
      this.leaderboard.push({ name, score, ts: Date.now() });
      changed = true;
    }
    if (changed) {
      this.leaderboard.sort((a, b) => (b.score - a.score) || (a.ts - b.ts));
      if (this.leaderboard.length > 30) this.leaderboard.length = 30;
      this.state.storage.put('leaderboard', this.leaderboard);
    }
    return changed;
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

  flushWearIfNeeded(force = false) {
    if (!this.wearDirty) return;
    const now = Date.now();
    if (force || now - this.lastWearSave >= 2000) {
      this.wearDirty = false;
      this.lastWearSave = now;
      this.state.storage.put('wearStamps', this.wearStamps);
    }
  }

  async fetch(request) {
    await this.ensureLoaded();
    const url = new URL(request.url);
    const cors = {
      'content-type': 'application/json',
      'access-control-allow-origin': '*'
    };
    if (url.pathname === '/status') {
      return new Response(JSON.stringify({
        ok: true,
        online: this.sessions.size,
        woods: this.woods.length,
        crafts: this.crafts.length,
        works: this.workIds.length,
        flowers: this.flowers.length,
        wearStamps: this.wearStamps.length,
        leaderboardCount: this.leaderboard.length
      }), { headers: cors });
    }
    if (url.pathname === '/leaderboard') {
      if (request.method === 'POST') {
        try {
          const body = await request.json();
          if (body && body.score != null) {
            const changed = this.upsertLeaderboard(body.name, body.score);
            if (changed) this.broadcast({ type: 'leaderboard', list: this.leaderboard });
          }
        } catch (_) {}
      }
      return new Response(JSON.stringify({ ok: true, list: this.leaderboard }), { headers: cors });
    }

    const mode = (url.searchParams.get('mode') || 'official').toLowerCase() === 'private' ? 'private' : 'official';
    const playerId = (url.searchParams.get('id') || ('p_' + crypto.randomUUID().slice(0, 8))).slice(0, 24);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    const meta = {
      id: playerId, name: '旅人', outfit: 'photographer',
      p: [0.82, 0.36, 0.44], f: [0, 0, 1],
      pp: [0.80, 0.38, 0.45], pf: 0, pfl: 0, pc: 0xffffff
    };
    this.sessions.set(server, meta);
    if (!this.leaderId) {
      this.leaderId = meta.id;
    }

    const players = [];
    for (const [ws, m] of this.sessions.entries()) {
      if (ws !== server) {
        players.push({
          id: m.id, name: m.name, outfit: m.outfit, p: m.p, f: m.f,
          pp: m.pp, pf: m.pf, pfl: m.pfl, pc: m.pc
        });
      }
    }
    server.send(JSON.stringify({
      type: 'worldSync',
      mode,
      leaderId: this.leaderId,
      players,
      woods: this.woods,
      crafts: this.crafts,
      flowers: this.flowers,
      wearStamps: this.wearStamps,
      worldMode: this.worldMode,
      recentChat: this.recentChat,
      leaderboard: this.leaderboard,
      friends: this.friendsSnap,
      td: this.tdSnap
    }));

    // library works go out one message each (they can carry an image); the owner key never leaves the server
    for (const id of this.workIds) {
      const rec = this.works.get(id);
      if (rec) { const { key, ...pub } = rec; server.send(JSON.stringify({ type: 'workUpsert', ...pub })); }
    }

    server.addEventListener('message', async (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (!msg || typeof msg !== 'object') return;
      msg.from = meta.id;

      if (msg.type === 'ping') {
        try { server.send(JSON.stringify({ type: 'pong', t: msg.t || Date.now() })); } catch (_) {}
        return;
      }

      if (msg.type === 'join' || msg.type === 'state') {
        if (typeof msg.name === 'string') meta.name = msg.name.slice(0, 14);
        if (typeof msg.outfit === 'string') meta.outfit = msg.outfit.slice(0, 20);
        if (Array.isArray(msg.p) && msg.p.length === 3) meta.p = msg.p;
        if (Array.isArray(msg.f) && msg.f.length === 3) meta.f = msg.f;
        if (Array.isArray(msg.pp) && msg.pp.length === 3) meta.pp = msg.pp;
        if (typeof msg.pf === 'number') meta.pf = msg.pf | 0;
        if (msg.pfl != null) meta.pfl = msg.pfl ? 1 : 0;
        if (typeof msg.pc === 'number') meta.pc = msg.pc | 0;
        this.broadcast({
          type: 'state',
          from: meta.id,
          name: meta.name,
          outfit: meta.outfit,
          p: meta.p,
          f: meta.f,
          mv: !!msg.mv,
          sl: !!msg.sl,
          pp: meta.pp,
          pf: meta.pf,
          pfl: meta.pfl,
          pc: meta.pc
        }, server);
      } else if (msg.type === 'chat' && typeof msg.text === 'string') {
        const text = msg.text.trim().slice(0, 60);
        if (!text) return;
        const entry = { name: meta.name, text, ts: Date.now() };
        this.recentChat.push(entry);
        if (this.recentChat.length > 40) this.recentChat.shift();
        this.state.storage.put('recentChat', this.recentChat);
        this.broadcast({ type: 'chat', from: meta.id, name: meta.name, outfit: meta.outfit, text }, server);
      } else if (msg.type === 'practiceScore') {
        const changed = this.upsertLeaderboard(msg.name || meta.name, msg.score);
        if (changed) this.broadcast({ type: 'leaderboard', list: this.leaderboard });
      } else if (msg.type === 'woodUpsert' && Array.isArray(msg.dir) && msg.dir.length === 3) {
        const uid = String(msg.uid || ('w_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6))).slice(0, 48);
        const matKind = typeof msg.matKind === 'string' ? msg.matKind.slice(0, 20) : (msg.isBlock ? 'mc_block' : 'photo_cyl');
        const rec = {
          uid,
          isBlock: !!msg.isBlock,
          matKind,
          style: msg.style || 0,
          rot: msg.rot || 0,
          rx: msg.rx || 0, ry: msg.ry || 0, rz: msg.rz || 0,
          hitsLeft: msg.hitsLeft != null ? Number(msg.hitsLeft) : null,
          gx: msg.gx || 0, gz: msg.gz || 0, layer: msg.layer || 0,
          r0: msg.r0 != null ? msg.r0 : null,
          r1: msg.r1 != null ? msg.r1 : null,
          mode: msg.mode || 0,
          base: Number(msg.base) || 0,
          organized: !!msg.organized,
          dir: msg.dir,
          fwd: Array.isArray(msg.fwd) && msg.fwd.length === 3 ? msg.fwd : [1, 0, 0]
        };
        this.woods = this.woods.filter((w) => w.uid !== uid && !(rec.isBlock && w.isBlock && (w.matKind || 'mc_block') === rec.matKind && w.gx === rec.gx && w.gz === rec.gz && w.layer === rec.layer));
        this.woods.push(rec);
        if (this.woods.length > 600) this.woods.shift();
        this.state.storage.put('woods', this.woods);
        this.broadcast({ type: 'woodUpsert', from: meta.id, ...rec }, server);
      } else if (msg.type === 'woodRemove' && typeof msg.uid === 'string') {
        const prevLen = this.woods.length;
        this.woods = this.woods.filter((w) => w.uid !== msg.uid);
        if (this.woods.length !== prevLen) this.state.storage.put('woods', this.woods);
        this.broadcast({ type: 'woodRemove', from: meta.id, uid: msg.uid }, server);
      } else if (msg.type === 'craftUpsert' && Array.isArray(msg.dir) && msg.dir.length === 3 && Array.isArray(msg.parts)) {
        const uid = String(msg.uid || ('cr_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6))).slice(0, 48);
        const roleStr = String(msg.role || msg.roleId || '').slice(0, 24);
        const rec = {
          uid,
          gx: msg.gx || 0, gz: msg.gz || 0, layer: msg.layer || 0,
          r0: msg.r0 != null ? msg.r0 : null,
          r1: msg.r1 != null ? msg.r1 : null,
          base: Number(msg.base) || 0,
          dir: msg.dir,
          fwd: Array.isArray(msg.fwd) && msg.fwd.length === 3 ? msg.fwd : [1, 0, 0],
          craftRot: msg.craftRot || 0,
          craftHeight: Number(msg.craftHeight) || 1.5,
          overallScale: Number(msg.overallScale) || 1.0,
          role: roleStr,
          roleId: roleStr,
          name: typeof msg.name === 'string' ? msg.name.trim().slice(0, 22) : '',
          author: typeof msg.author === 'string' ? msg.author.trim().slice(0, 18) : (meta.name || ''),
          parts: msg.parts.slice(0, 32)
        };
        this.crafts = this.crafts.filter((c) => c.uid !== uid);
        this.crafts.push(rec);
        if (this.crafts.length > 60) this.crafts.shift();
        this.state.storage.put('crafts', this.crafts);
        this.broadcast({ type: 'craftUpsert', from: meta.id, ...rec }, server);
      } else if (msg.type === 'workUpsert' && typeof msg.uid === 'string' && typeof msg.title === 'string') {
        const uid = msg.uid.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
        const title = msg.title.trim().slice(0, 24);
        const img = (typeof msg.img === 'string' && msg.img.length <= 96000 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(msg.img)) ? msg.img : '';
        const text = String(msg.text || '').slice(0, 6000);
        const key = String(msg.key || '').slice(0, 40);
        const prev = this.works.get(uid);
        // a work can only be replaced by whoever holds its owner key
        if (uid && title && key && (img || text.trim()) && (!prev || prev.key === key)) {
          const rec = {
            uid, title, text, img, key,
            author: String(msg.author || meta.name || '旅人').trim().slice(0, 18) || '旅人',
            desc: String(msg.desc || '').trim().slice(0, 80),
            color: /^#[0-9a-fA-F]{6}$/.test(msg.color || '') ? msg.color : '#b84c14',
            ts: prev ? prev.ts : Date.now()
          };
          this.works.set(uid, rec);
          if (!prev) this.workIds.push(uid);
          while (this.workIds.length > 48) {
            const old = this.workIds.shift();
            this.works.delete(old);
            this.state.storage.delete('work:' + old);
            this.broadcast({ type: 'workRemove', uid: old });
          }
          this.state.storage.put('work:' + uid, rec);
          this.state.storage.put('workIds', this.workIds);
          const { key: _k, ...pub } = rec;
          this.broadcast({ type: 'workUpsert', from: meta.id, ...pub }, server);
        }
      } else if (msg.type === 'workRemove' && typeof msg.uid === 'string') {
        const rec = this.works.get(msg.uid);
        if (rec && rec.key === String(msg.key || '')) {
          this.works.delete(msg.uid);
          this.workIds = this.workIds.filter((id) => id !== msg.uid);
          this.state.storage.delete('work:' + msg.uid);
          this.state.storage.put('workIds', this.workIds);
          this.broadcast({ type: 'workRemove', from: meta.id, uid: msg.uid }, server);
        }
      } else if (msg.type === 'craftRemove' && typeof msg.uid === 'string') {
        const prevLen = this.crafts.length;
        this.crafts = this.crafts.filter((c) => c.uid !== msg.uid);
        if (this.crafts.length !== prevLen) this.state.storage.put('crafts', this.crafts);
        this.broadcast({ type: 'craftRemove', from: meta.id, uid: msg.uid }, server);
      } else if (msg.type === 'block' && Array.isArray(msg.dir) && msg.dir.length === 3) {
        const uid = 'b_' + msg.gx + '_' + msg.gz + '_' + msg.layer;
        const rec = {
          uid, isBlock: true, style: msg.style || 0,
          gx: msg.gx || 0, gz: msg.gz || 0, layer: msg.layer || 0,
          r0: msg.r0, r1: msg.r1, mode: 0, base: (msg.layer || 0) * 1.5,
          organized: true, dir: msg.dir, fwd: [1, 0, 0]
        };
        this.woods = this.woods.filter((w) => w.uid !== uid);
        this.woods.push(rec);
        if (this.woods.length > 600) this.woods.shift();
        this.state.storage.put('woods', this.woods);
        this.broadcast({ type: 'woodUpsert', from: meta.id, ...rec }, server);
      } else if ((msg.type === 'flowerUpsert' || msg.type === 'flower') && Array.isArray(msg.dir) && msg.dir.length === 3) {
        const uid = String(msg.uid || ('fl_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6))).slice(0, 48);
        const rec = {
          uid,
          kind: typeof msg.kind === 'string' ? msg.kind.slice(0, 16) : 'cosmos',
          stage: Math.max(0, Math.min(6, Number(msg.stage) || 1)),
          dir: msg.dir,
          lilyIdx: Number(msg.lilyIdx) || 0,
          variantId: typeof msg.variantId === 'string' ? msg.variantId.slice(0, 20) : ''
        };
        const existingIdx = this.flowers.findIndex((f) =>
          (f.uid && f.uid === uid) ||
          (Array.isArray(f.dir) && (f.dir[0] * rec.dir[0] + f.dir[1] * rec.dir[1] + f.dir[2] * rec.dir[2]) > 0.9996)
        );
        if (existingIdx >= 0) {
          this.flowers[existingIdx] = {
            ...this.flowers[existingIdx],
            ...rec,
            stage: Math.max(this.flowers[existingIdx].stage || 0, rec.stage)
          };
        } else {
          this.flowers.push(rec);
          if (this.flowers.length > 240) this.flowers.shift();
        }
        this.state.storage.put('flowers', this.flowers);
        this.broadcast({ type: 'flowerUpsert', from: meta.id, ...rec }, server);
      } else if (msg.type === 'treeShake' && typeof msg.treeIdx === 'number') {
        this.broadcast({ type: 'treeShake', from: meta.id, treeIdx: msg.treeIdx | 0 }, server);
      } else if (msg.type === 'wear' && Array.isArray(msg.d) && msg.d.length === 3) {
        const m = Math.max(0.5, Math.min(6, Number(msg.m) || 1));
        const stamp = [
          Math.round(msg.d[0] * 10000) / 10000,
          Math.round(msg.d[1] * 10000) / 10000,
          Math.round(msg.d[2] * 10000) / 10000,
          m
        ];
        this.wearStamps.push(stamp);
        if (this.wearStamps.length > 2000) this.wearStamps.shift();
        this.wearDirty = true;
        this.flushWearIfNeeded(false);
        this.broadcast({ type: 'wear', from: meta.id, d: msg.d, m }, server);
      } else if (msg.type === 'worldMode' && meta.id === this.leaderId) {
        this.worldMode = { night: !!msg.night };
        this.state.storage.put('worldMode', this.worldMode);
        this.broadcast({ type: 'worldMode', from: meta.id, night: this.worldMode.night }, server);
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
          dmg: Math.min(250, Math.max(0, Number(msg.dmg) || 0)),
          slow: Math.min(5, Math.max(0, Number(msg.slow) || 0)),
          blind: Math.min(5, Math.max(0, Number(msg.blind) || 0)),
          freeze: Math.min(5, Math.max(0, Number(msg.freeze) || 0)),
          push: Math.min(5, Math.max(0, Number(msg.push) || 0)),
          p: Array.isArray(msg.p) && msg.p.length === 3 ? msg.p : null,
          popColor: typeof msg.popColor === 'string' ? msg.popColor.slice(0, 16) : '#38bdf8'
        }, server);
      } else if (msg.type === 'slashFx' && Array.isArray(msg.p) && msg.p.length === 3) {
        this.broadcast({ type: 'slashFx', from: meta.id, p: msg.p }, server);
      } else if (msg.type === 'skillFx' && typeof msg.sk === 'string' && Array.isArray(msg.p) && msg.p.length === 3) {
        this.broadcast({
          type: 'skillFx',
          from: meta.id,
          sk: msg.sk.slice(0, 20),
          p: msg.p,
          f: Array.isArray(msg.f) && msg.f.length === 3 ? msg.f : null,
          r: Number(msg.r) || 0,
          heal: Number(msg.heal) || 0,
          dur: Number(msg.dur) || 0,
          range: Number(msg.range) || 0
        }, server);
      }
    });

    const cleanup = () => {
      if (!this.sessions.has(server)) return;
      this.sessions.delete(server);
      this.flushWearIfNeeded(true);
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
