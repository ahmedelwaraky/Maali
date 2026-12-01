// Maali — multi-user cloud API (Vercel Serverless Function + Upstash Redis).
// Only env vars needed: the ones Vercel adds when you connect Upstash Redis
//   KV_REST_API_URL / KV_REST_API_TOKEN   (or UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)
// The first account created becomes the admin.
const crypto = require('crypto');

const P = 'maali:';
const SESS_TTL = 60 * 60 * 24 * 180; // 180 days
const BAK_TTL = 60 * 60 * 24 * 45;
const DEF_CFG = { name: 'مالي', signup: false, iconV: 0 };

function conn() {
  const e = process.env, ks = Object.keys(e);
  const url = e.KV_REST_API_URL || e.UPSTASH_REDIS_REST_URL || e[ks.find(k => /(KV_REST_API_URL|REDIS_REST_URL)$/.test(k))];
  const tok = e.KV_REST_API_TOKEN || e.UPSTASH_REDIS_REST_TOKEN || e[ks.find(k => /(KV_REST_API_TOKEN|REDIS_REST_TOKEN)$/.test(k) && !/READ_ONLY/.test(k))];
  return url && tok ? { url: url.replace(/\/$/, ''), tok } : null;
}
let C;
async function R(...cmds) {
  const r = await fetch(C.url + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + C.tok, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmds),
  });
  if (!r.ok) throw new Error('redis_http_' + r.status);
  return (await r.json()).map(x => { if (x.error) throw new Error(x.error); return x.result; });
}
const J = v => { try { return v ? JSON.parse(v) : null; } catch (e) { return null; } };
const day = (o = 0) => new Date(Date.now() - o * 864e5).toISOString().slice(0, 10);
const normU = u => String(u || '').trim().toLowerCase();
const validU = u => /^[a-z0-9_.-]{3,30}$/.test(u);
const hashPw = (p, salt) => crypto.scryptSync(String(p), salt, 64).toString('hex');
function checkPw(p, user) {
  const a = Buffer.from(hashPw(p, user.salt), 'hex'), b = Buffer.from(user.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function newUser(u, p, role) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { u, salt, hash: hashPw(p, salt), role, created: Date.now(), disabled: false };
}
async function cfg() { return Object.assign({}, DEF_CFG, J((await R(['GET', P + 'cfg']))[0]) || {}); }
async function session(u) {
  const t = crypto.randomBytes(32).toString('hex');
  await R(['SET', P + 'sess:' + t, u, 'EX', String(SESS_TTL)], ['SADD', P + 'sessof:' + u, t]);
  return t;
}
async function killSessions(u) {
  const [ts] = await R(['SMEMBERS', P + 'sessof:' + u]);
  const cmds = (ts || []).map(t => ['DEL', P + 'sess:' + t]);
  cmds.push(['DEL', P + 'sessof:' + u]);
  await R(...cmds);
}
async function auth(req) {
  const h = req.headers.authorization || '', t = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!/^[a-f0-9]{64}$/.test(t)) return null;
  const [u] = await R(['GET', P + 'sess:' + t]);
  if (!u) return null;
  const [uj] = await R(['GET', P + 'user:' + u]);
  const user = J(uj);
  if (!user || user.disabled) return null;
  return { user, token: t };
}
const pass = p => typeof p === 'string' && p.length >= 6 && p.length <= 100;
const body = req => { let b = req.body; if (typeof b === 'string') b = J(b); return b || {}; };
const pub = u => ({ u: u.u, role: u.role });

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const q = req.query || {}, a = q.a || '';
  const send = (s, o) => res.status(s).json(o);
  C = conn();

  if (q.ping !== undefined) {
    if (!C) return send(200, { ok: true, ready: false });
    try { const [n] = await R(['SCARD', P + 'users']); return send(200, { ok: true, ready: true, hasUsers: n > 0, v: 2 }); }
    catch (e) { return send(200, { ok: true, ready: false, error: 'redis' }); }
  }
  if (!C) return send(503, { ok: false, error: 'not_configured' });

  try {
    // ---------- public: branding ----------
    if (a === 'cfg') { const c = await cfg(); return send(200, { ok: true, name: c.name, signup: !!c.signup, iconV: c.iconV || 0 }); }
    if (a === 'icon') {
      const s = ['180', '192', '512'].includes(String(q.s)) ? String(q.s) : '192';
      const [d] = await R(['GET', P + 'icon:' + s]);
      if (!d) { res.statusCode = 302; res.setHeader('Location', '/icon-' + s + '.png'); return res.end(); }
      const m = /^data:(image\/[a-z+]+);base64,(.+)$/.exec(d);
      if (!m) { res.statusCode = 302; res.setHeader('Location', '/icon-' + s + '.png'); return res.end(); }
      res.setHeader('Content-Type', m[1]);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return res.status(200).end(Buffer.from(m[2], 'base64'));
    }
    if (a === 'manifest') {
      const c = await cfg(), v = c.iconV || 0, ic = s => '/api/data?a=icon&s=' + s + '&v=' + v;
      res.setHeader('Content-Type', 'application/manifest+json');
      return res.status(200).end(JSON.stringify({
        name: c.name, short_name: c.name, lang: 'ar', dir: 'rtl', start_url: '/', scope: '/', display: 'standalone',
        orientation: 'portrait', background_color: '#080C12', theme_color: '#080C12',
        icons: [{ src: ic(192), sizes: '192x192', type: 'image/png' }, { src: ic(512), sizes: '512x512', type: 'image/png' },
          { src: ic(512), sizes: '512x512', type: 'image/png', purpose: 'maskable' }],
      }));
    }

    // ---------- accounts ----------
    if (a === 'setup' || a === 'signup' || a === 'login') {
      if (req.method !== 'POST') return send(405, { ok: false });
      const b = body(req), u = normU(b.u), p = b.p;
      if (a === 'login') {
        const [fails] = await R(['GET', P + 'fail:' + u]);
        if (+fails >= 10) return send(429, { ok: false, error: 'too_many' });
        const user = J((await R(['GET', P + 'user:' + u]))[0]);
        if (!user || !checkPw(p, user)) { await R(['INCR', P + 'fail:' + u], ['EXPIRE', P + 'fail:' + u, '900']); return send(401, { ok: false, error: 'bad_login' }); }
        if (user.disabled) return send(403, { ok: false, error: 'disabled' });
        await R(['DEL', P + 'fail:' + u]);
        return send(200, { ok: true, token: await session(u), user: pub(user) });
      }
      if (!validU(u)) return send(400, { ok: false, error: 'bad_user' });
      if (!pass(p)) return send(400, { ok: false, error: 'bad_pass' });
      const [n] = await R(['SCARD', P + 'users']);
      if (a === 'setup' && n > 0) return send(409, { ok: false, error: 'already_setup' });
      if (a === 'signup') { const c = await cfg(); if (!n || !c.signup) return send(403, { ok: false, error: 'signup_closed' }); }
      const user = newUser(u, p, a === 'setup' ? 'admin' : 'user');
      const [created] = await R(['SET', P + 'user:' + u, JSON.stringify(user), 'NX']);
      if (!created) return send(409, { ok: false, error: 'user_exists' });
      await R(['SADD', P + 'users', u]);
      if (a === 'setup' && b.name) await R(['SET', P + 'cfg', JSON.stringify(Object.assign({}, DEF_CFG, { name: String(b.name).slice(0, 30) }))]);
      return send(200, { ok: true, token: await session(u), user: pub(user) });
    }

    // everything below needs a session
    const ses = await auth(req);
    if (!ses) return send(401, { ok: false, error: 'auth' });
    const me = ses.user, U = me.u;
    await R(['SET', P + 'seen:' + U, String(Date.now())]);

    if (a === 'me') return send(200, { ok: true, user: pub(me) });
    if (a === 'logout') { await R(['DEL', P + 'sess:' + ses.token], ['SREM', P + 'sessof:' + U, ses.token]); return send(200, { ok: true }); }
    if (a === 'passwd') {
      const b = body(req);
      if (!checkPw(b.old, me)) return send(401, { ok: false, error: 'bad_old' });
      if (!pass(b.p)) return send(400, { ok: false, error: 'bad_pass' });
      const nu = Object.assign({}, me, newUser(U, b.p, me.role), { created: me.created });
      await R(['SET', P + 'user:' + U, JSON.stringify(nu)]);
      await killSessions(U);
      return send(200, { ok: true, token: await session(U) });
    }

    // ---------- admin ----------
    if (a.startsWith('adm_')) {
      if (me.role !== 'admin') return send(403, { ok: false, error: 'admin_only' });
      const b = body(req);
      if (a === 'adm_users') {
        const [list] = await R(['SMEMBERS', P + 'users']);
        const us = list || [];
        if (!us.length) return send(200, { ok: true, users: [] });
        const rows = await R(...us.flatMap(u => [['GET', P + 'user:' + u], ['GET', P + 'seen:' + u], ['STRLEN', P + 'data:' + u]]));
        const users = us.map((u, i) => { const x = J(rows[i * 3]) || {}; return { u, role: x.role, disabled: !!x.disabled, created: x.created, seen: +rows[i * 3 + 1] || 0, size: rows[i * 3 + 2] || 0 }; })
          .sort((x, y) => (x.role === 'admin' ? -1 : 0) - (y.role === 'admin' ? -1 : 0) || x.created - y.created);
        const c = await cfg();
        return send(200, { ok: true, users, cfg: { name: c.name, signup: !!c.signup, iconV: c.iconV || 0 } });
      }
      if (a === 'adm_add') {
        const u = normU(b.u);
        if (!validU(u)) return send(400, { ok: false, error: 'bad_user' });
        if (!pass(b.p)) return send(400, { ok: false, error: 'bad_pass' });
        const [created] = await R(['SET', P + 'user:' + u, JSON.stringify(newUser(u, b.p, b.role === 'admin' ? 'admin' : 'user')), 'NX']);
        if (!created) return send(409, { ok: false, error: 'user_exists' });
        await R(['SADD', P + 'users', u]);
        return send(200, { ok: true });
      }
      if (a === 'adm_set' || a === 'adm_del') {
        const u = normU(b.u), x = J((await R(['GET', P + 'user:' + u]))[0]);
        if (!x) return send(404, { ok: false, error: 'no_user' });
        if (u === U && (a === 'adm_del' || b.disabled || b.role === 'user')) return send(400, { ok: false, error: 'self' });
        if (a === 'adm_del') {
          await killSessions(u);
          await R(['DEL', P + 'user:' + u], ['DEL', P + 'data:' + u], ['DEL', P + 'seen:' + u], ['SREM', P + 'users', u]);
          return send(200, { ok: true });
        }
        if (b.p !== undefined) { if (!pass(b.p)) return send(400, { ok: false, error: 'bad_pass' }); Object.assign(x, newUser(u, b.p, x.role), { created: x.created, disabled: x.disabled }); await killSessions(u); }
        if (b.disabled !== undefined) { x.disabled = !!b.disabled; if (x.disabled) await killSessions(u); }
        if (b.role === 'admin' || b.role === 'user') x.role = b.role;
        await R(['SET', P + 'user:' + u, JSON.stringify(x)]);
        return send(200, { ok: true });
      }
      if (a === 'adm_cfg') {
        const c = await cfg();
        if (typeof b.name === 'string' && b.name.trim()) c.name = b.name.trim().slice(0, 30);
        if (b.signup !== undefined) c.signup = !!b.signup;
        if (b.icons === null) { await R(['DEL', P + 'icon:180'], ['DEL', P + 'icon:192'], ['DEL', P + 'icon:512']); c.iconV = Date.now(); }
        else if (b.icons) {
          const ok = ['180', '192', '512'].every(s => typeof b.icons[s] === 'string' && /^data:image\/(png|jpeg);base64,/.test(b.icons[s]) && b.icons[s].length < 900000);
          if (!ok) return send(400, { ok: false, error: 'bad_icon' });
          await R(...['180', '192', '512'].map(s => ['SET', P + 'icon:' + s, b.icons[s]]));
          c.iconV = Date.now();
        }
        await R(['SET', P + 'cfg', JSON.stringify(c)]);
        return send(200, { ok: true, cfg: { name: c.name, signup: !!c.signup, iconV: c.iconV || 0 } });
      }
      return send(404, { ok: false });
    }

    // ---------- this user's data ----------
    const DK = P + 'data:' + U, BK = P + 'bak:' + U + ':';
    if (req.method === 'GET') {
      if (q.bak !== undefined) {
        const [vals] = await R(['MGET', ...Array.from({ length: 14 }, (_, i) => BK + day(i + 1))]);
        const o = J((vals || []).find(Boolean));
        return send(200, { ok: true, data: o ? o.data : null, t: o ? o.t : 0 });
      }
      const o = J((await R(['GET', DK]))[0]);
      return send(200, { ok: true, data: o ? o.data : null, t: o ? o.t : 0 });
    }
    if (req.method === 'PUT' || req.method === 'POST') {
      const b = body(req);
      if (typeof b.data !== 'string' || !J(b.data)) return send(400, { ok: false, error: 'bad_body' });
      const cur = J((await R(['GET', DK]))[0]);
      if (cur && cur.t > (+b.base || 0)) return send(409, { ok: false, error: 'conflict', data: cur.data, t: cur.t });
      const t = Math.max(Date.now(), cur ? cur.t + 1 : 0), val = JSON.stringify({ data: b.data, t });
      await R(['SET', DK, val], ['SET', BK + day(0), val, 'EX', String(BAK_TTL)]);
      return send(200, { ok: true, t });
    }
    return send(405, { ok: false });
  } catch (e) {
    return send(500, { ok: false, error: 'server', detail: String(e.message || e) });
  }
};
