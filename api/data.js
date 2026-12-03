// مالي — single serverless API (Vercel, Node, CommonJS, no deps)
// Storage: Upstash Redis REST (/pipeline)
'use strict';
const crypto = require('crypto');

const P = 'maali:';
const SESS_TTL = 180 * 24 * 3600;
const BAK_TTL = 45 * 24 * 3600;
const LOCK_TTL = 15 * 60;
const MAX_FAIL = 10;
const DEFAULT_CFG = { name: 'مالي', signup: false, iconV: 0 };
// Built-in owner account (password stored only as a scrypt hash). Applied ONCE: on first successful
// login it creates the account as admin (or resets it if it already exists), then normal rules apply.
const BOOT = { u: 'ahmedelwaraky', salt: '1f295e9f72eee96995a22eeeeb1cdf91', hash: '9d0ad853b2d7e3bd012a25b826651e0b08f8fb715e835b6e8567427ddfb5eacc2312ce2eb274eeaf3728e751805fe354e6a08327cc1cf121973d9be80a524bf8' };

// ---------- Redis ----------
function redisCfg() {
  const e = process.env;
  let url = e.KV_REST_API_URL || e.UPSTASH_REDIS_REST_URL;
  let token = e.KV_REST_API_TOKEN || e.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    for (const k of Object.keys(e)) {
      if (!url && (k.endsWith('KV_REST_API_URL') || k.endsWith('REDIS_REST_URL'))) url = e[k];
      if (!token && (k.endsWith('KV_REST_API_TOKEN') || k.endsWith('REDIS_REST_TOKEN'))) token = e[k];
    }
  }
  return url && token ? { url: url.replace(/\/+$/, ''), token } : null;
}

async function pipe(cmds) {
  const c = redisCfg();
  if (!c) throw httpErr(503, 'db_not_configured');
  const r = await fetch(c.url + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + c.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmds.map(x => x.map(String)))
  });
  if (!r.ok) throw httpErr(502, 'db_error_' + r.status);
  const out = await r.json();
  return out.map(x => { if (x && x.error) throw httpErr(502, 'db: ' + x.error); return x ? x.result : null; });
}
const one = async (...cmd) => (await pipe([cmd]))[0];
const getJSON = async k => { const v = await one('GET', k); try { return v ? JSON.parse(v) : null; } catch { return null; } };

// ---------- helpers ----------
function httpErr(status, msg, extra) { const e = new Error(msg); e.status = status; e.extra = extra; return e; }
function send(res, status, obj, headers) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (headers) for (const k in headers) res.setHeader(k, headers[k]);
  res.end(JSON.stringify(obj));
}
async function readBody(req) {
  if (req.body !== undefined && req.body !== null && req.body !== '') {
    if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch { return {}; } }
    if (Buffer.isBuffer(req.body)) { try { return JSON.parse(req.body.toString('utf8')); } catch { return {}; } }
    return req.body;
  }
  return await new Promise(resolve => {
    let s = '';
    req.on('data', c => { s += c; });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
function getQuery(req) {
  if (req.query) return req.query;
  const u = new URL(req.url, 'http://x');
  return Object.fromEntries(u.searchParams);
}
const validU = u => typeof u === 'string' && /^[a-z0-9_.-]{3,30}$/.test(u);
const validP = p => typeof p === 'string' && p.length >= 6 && p.length <= 200;
const normU = u => String(u || '').trim().toLowerCase();
function hashPw(p, salt) { return crypto.scryptSync(p, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex'); }
function checkPw(p, user) {
  if (!user || !user.salt || !user.hash) return false;
  const a = Buffer.from(hashPw(p, user.salt), 'hex'), b = Buffer.from(user.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function cairoDay(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
async function getCfg() { return Object.assign({}, DEFAULT_CFG, (await getJSON(P + 'cfg')) || {}); }
const pubUser = u => ({ u: u.u, role: u.role });

async function newSession(u) {
  const t = crypto.randomBytes(32).toString('hex');
  await pipe([['SET', P + 'sess:' + t, u, 'EX', SESS_TTL], ['SADD', P + 'sessof:' + u, t], ['EXPIRE', P + 'sessof:' + u, SESS_TTL]]);
  return t;
}
// reason: leave a short-lived marker so the kicked device can show why ('disabled' | 'deleted')
async function killSessions(u, except, reason) {
  const toks = (await one('SMEMBERS', P + 'sessof:' + u)) || [];
  const cmds = toks.filter(t => t !== except).map(t => reason ? ['SET', P + 'sess:' + t, '!' + reason, 'EX', 30 * 24 * 3600] : ['DEL', P + 'sess:' + t]);
  cmds.push(['DEL', P + 'sessof:' + u]);
  if (except) cmds.push(['SADD', P + 'sessof:' + u, except], ['EXPIRE', P + 'sessof:' + u, SESS_TTL]);
  await pipe(cmds);
}
async function createUser(u, p, role) {
  const salt = crypto.randomBytes(16).toString('hex');
  const rec = { u, role, salt, hash: hashPw(p, salt), created: Date.now(), disabled: false };
  const r = await pipe([['SET', P + 'user:' + u, JSON.stringify(rec), 'NX'], ['SADD', P + 'users', u]]);
  if (r[0] !== 'OK') throw httpErr(409, 'user_exists');
  return rec;
}
async function auth(req) {
  const h = req.headers.authorization || req.headers.Authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!/^[a-f0-9]{64}$/.test(t)) throw httpErr(401, 'auth');
  const u = await one('GET', P + 'sess:' + t);
  if (!u) throw httpErr(401, 'auth');
  if (u[0] === '!') throw httpErr(401, u.slice(1));
  const user = await getJSON(P + 'user:' + u);
  if (!user) { await killSessions(u, null, 'deleted'); throw httpErr(401, 'deleted'); }
  if (user.disabled) { await killSessions(u, null, 'disabled'); throw httpErr(401, 'disabled'); }
  pipe([['SET', P + 'seen:' + u, Date.now()]]).catch(() => {});
  return { user, token: t };
}

// ---------- icons / manifest ----------
async function serveIcon(res, q) {
  const s = ['180', '192', '512'].includes(String(q.s)) ? String(q.s) : '192';
  let data = null;
  try { if (redisCfg()) data = await one('GET', P + 'icon:' + s); } catch { }
  if (data && data.startsWith('data:image/')) {
    const m = data.match(/^data:(image\/[a-z+]+);base64,(.*)$/);
    if (m) {
      res.statusCode = 200;
      res.setHeader('Content-Type', m[1]);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.end(Buffer.from(m[2], 'base64'));
    }
  }
  res.statusCode = 302;
  res.setHeader('Location', '/icons/icon-' + s + '.png');
  res.setHeader('Cache-Control', 'no-cache');
  res.end();
}
async function serveManifest(res) {
  let cfg = DEFAULT_CFG;
  try { if (redisCfg()) cfg = await getCfg(); } catch { }
  const v = cfg.iconV || 0;
  const ic = s => v ? `/api/data?a=icon&s=${s}&v=${v}` : `/icons/icon-${s}.png`;
  const m = {
    name: cfg.name, short_name: cfg.name, lang: 'ar', dir: 'rtl',
    start_url: '/', scope: '/', display: 'standalone', orientation: 'portrait',
    background_color: '#080C12', theme_color: '#080C12',
    icons: [
      { src: ic(192), sizes: '192x192', type: 'image/png' },
      { src: ic(512), sizes: '512x512', type: 'image/png' },
      { src: v ? ic(512) : '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
    ]
  };
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.end(JSON.stringify(m));
}

// ---------- handler ----------
module.exports = async function handler(req, res) {
  const q = getQuery(req);
  const a = q.a || '';
  const method = (req.method || 'GET').toUpperCase();
  try {
    if (method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    if (q.ping) {
      const ready = !!redisCfg();
      let hasUsers = false, ok = true;
      if (ready) { try { hasUsers = (await one('SCARD', P + 'users')) > 0; } catch { ok = false; } }
      return send(res, 200, { ok, ready, hasUsers });
    }
    if (a === 'icon') return serveIcon(res, q);
    if (a === 'manifest') return serveManifest(res);
    if (a === 'cfg') { const c = await getCfg(); return send(res, 200, { name: c.name, signup: !!c.signup, iconV: c.iconV || 0 }); }

    // ---- public auth ----
    if (method === 'POST' && (a === 'setup' || a === 'login' || a === 'signup')) {
      const b = await readBody(req);
      const u = normU(b.u), p = b.p;
      if (!validU(u)) throw httpErr(400, 'bad_username');
      if (!validP(p)) throw httpErr(400, 'bad_password');
      if (a === 'setup') {
        if ((await one('SCARD', P + 'users')) > 0) throw httpErr(409, 'already_setup');
        const lock = await one('SET', P + 'setuplock', '1', 'NX', 'EX', 30);
        if (lock !== 'OK') throw httpErr(409, 'already_setup');
        const rec = await createUser(u, p, 'admin');
        const cfg = await getCfg();
        if (b.name && String(b.name).trim()) cfg.name = String(b.name).trim().slice(0, 30);
        await one('SET', P + 'cfg', JSON.stringify(cfg));
        return send(res, 200, { token: await newSession(u), user: pubUser(rec) });
      }
      if (a === 'signup') {
        const cfg = await getCfg();
        if (!cfg.signup) throw httpErr(403, 'signup_closed');
        if ((await one('SCARD', P + 'users')) === 0) throw httpErr(409, 'need_setup');
        const rec = await createUser(u, p, 'user');
        return send(res, 200, { token: await newSession(u), user: pubUser(rec) });
      }
      // login — one-time built-in owner account
      if (u === BOOT.u && checkPw(p, BOOT)) {
        const ex = await getJSON(P + 'user:' + u);
        if (!ex || !ex.boot) {
          const rec = Object.assign(ex || { u, created: Date.now() }, { role: 'admin', disabled: false, salt: BOOT.salt, hash: BOOT.hash, boot: 1 });
          await pipe([['SET', P + 'user:' + u, JSON.stringify(rec)], ['SADD', P + 'users', u], ['DEL', P + 'fail:' + u]]);
          return send(res, 200, { token: await newSession(u), user: pubUser(rec) });
        }
      }
      const fails = +(await one('GET', P + 'fail:' + u)) || 0;
      if (fails >= MAX_FAIL) {
        const ttl = await one('TTL', P + 'fail:' + u);
        throw httpErr(429, 'locked', { wait: Math.max(1, Math.ceil((ttl > 0 ? ttl : LOCK_TTL) / 60)) });
      }
      const user = await getJSON(P + 'user:' + u);
      if (!user || !checkPw(p, user)) {
        const r = await pipe([['INCR', P + 'fail:' + u], ['EXPIRE', P + 'fail:' + u, LOCK_TTL]]);
        const left = MAX_FAIL - r[0];
        if (left <= 0) throw httpErr(429, 'locked', { wait: 15 });
        throw httpErr(401, 'bad_login', { left });
      }
      if (user.disabled) throw httpErr(403, 'disabled');
      await one('DEL', P + 'fail:' + u);
      return send(res, 200, { token: await newSession(u), user: pubUser(user) });
    }

    // ---- authenticated ----
    const { user, token } = await auth(req);
    const U = user.u;
    const isAdmin = user.role === 'admin';

    if (a === 'me') { const c = await getCfg(); return send(res, 200, { user: pubUser(user), cfg: { name: c.name, signup: !!c.signup, iconV: c.iconV || 0 } }); }
    if (a === 'logout' && method === 'POST') {
      await pipe([['DEL', P + 'sess:' + token], ['SREM', P + 'sessof:' + U, token]]);
      return send(res, 200, { ok: true });
    }
    if (a === 'passwd' && method === 'POST') {
      const b = await readBody(req);
      if (!checkPw(String(b.old || ''), user)) throw httpErr(403, 'bad_old');
      if (!validP(b.p)) throw httpErr(400, 'bad_password');
      user.salt = crypto.randomBytes(16).toString('hex');
      user.hash = hashPw(b.p, user.salt);
      await one('SET', P + 'user:' + U, JSON.stringify(user));
      await killSessions(U);
      return send(res, 200, { token: await newSession(U), user: pubUser(user) });
    }

    // ---- data ----
    if (!a) {
      if (method === 'GET' && q.bak) {
        const keys = [];
        for (let i = 1; i <= 14; i++) keys.push(P + 'bak:' + U + ':' + cairoDay(-i));
        const vals = await one('MGET', ...keys);
        for (let i = 0; i < keys.length; i++) if (vals[i]) {
          const o = JSON.parse(vals[i]);
          return send(res, 200, { day: keys[i].split(':').pop(), data: o.data, t: o.t });
        }
        return send(res, 404, { error: 'no_backup' });
      }
      if (method === 'GET') {
        const cur = await getJSON(P + 'data:' + U);
        return send(res, 200, cur ? { data: cur.data, t: cur.t } : { data: null, t: 0 });
      }
      if (method === 'PUT' || method === 'POST') {
        const b = await readBody(req);
        if (typeof b.data !== 'string' || !b.data.startsWith('{')) throw httpErr(400, 'bad_data');
        const base = +b.base || 0;
        const cur = await getJSON(P + 'data:' + U);
        if (cur && +cur.t > base) return send(res, 409, { error: 'conflict', data: cur.data, t: cur.t });
        const t = Math.max(Date.now(), (cur ? +cur.t : 0) + 1);
        const doc = JSON.stringify({ t, data: b.data });
        await pipe([['SET', P + 'data:' + U, doc], ['SET', P + 'bak:' + U + ':' + cairoDay(0), doc, 'EX', BAK_TTL]]);
        return send(res, 200, { ok: true, t });
      }
    }

    // ---- admin ----
    if (a.startsWith('adm_')) {
      if (!isAdmin) throw httpErr(403, 'not_admin');
      const b = method === 'POST' ? await readBody(req) : {};
      if (a === 'adm_users') {
        const list = ((await one('SMEMBERS', P + 'users')) || []).sort();
        if (!list.length) return send(res, 200, { users: [] });
        const cmds = [];
        list.forEach(u => cmds.push(['GET', P + 'user:' + u], ['GET', P + 'seen:' + u], ['STRLEN', P + 'data:' + u]));
        const r = await pipe(cmds);
        const users = list.map((u, i) => {
          let rec = {}; try { rec = JSON.parse(r[i * 3]) || {}; } catch { }
          return { u, role: rec.role || 'user', disabled: !!rec.disabled, created: rec.created || 0, seen: +r[i * 3 + 1] || 0, size: +r[i * 3 + 2] || 0, me: u === U };
        });
        return send(res, 200, { users });
      }
      if (a === 'adm_add') {
        const u = normU(b.u);
        if (!validU(u)) throw httpErr(400, 'bad_username');
        if (!validP(b.p)) throw httpErr(400, 'bad_password');
        await createUser(u, b.p, b.role === 'admin' ? 'admin' : 'user');
        return send(res, 200, { ok: true });
      }
      if (a === 'adm_set') {
        const u = normU(b.u);
        const rec = await getJSON(P + 'user:' + u);
        if (!rec) throw httpErr(404, 'no_user');
        if (u === U && (b.disabled === true || (b.role && b.role !== 'admin'))) throw httpErr(400, 'self');
        let kill = false;
        if (b.p) { if (!validP(b.p)) throw httpErr(400, 'bad_password'); rec.salt = crypto.randomBytes(16).toString('hex'); rec.hash = hashPw(b.p, rec.salt); kill = u !== U; }
        if (b.role === 'admin' || b.role === 'user') rec.role = b.role;
        if (typeof b.disabled === 'boolean') { rec.disabled = b.disabled; if (b.disabled) kill = 'disabled'; }
        await one('SET', P + 'user:' + u, JSON.stringify(rec));
        if (kill) await killSessions(u, null, kill === 'disabled' ? 'disabled' : 'reset');
        if (b.p && !rec.disabled) await one('DEL', P + 'fail:' + u);
        return send(res, 200, { ok: true });
      }
      if (a === 'adm_del') {
        const u = normU(b.u);
        if (u === U) throw httpErr(400, 'self');
        await killSessions(u, null, 'deleted');
        const cmds = [['DEL', P + 'user:' + u], ['SREM', P + 'users', u], ['DEL', P + 'data:' + u], ['DEL', P + 'seen:' + u], ['DEL', P + 'fail:' + u]];
        for (let i = -1; i <= 46; i++) cmds.push(['DEL', P + 'bak:' + u + ':' + cairoDay(-i)]);
        await pipe(cmds);
        return send(res, 200, { ok: true });
      }
      if (a === 'adm_cfg') {
        const cfg = await getCfg();
        if (typeof b.name === 'string' && b.name.trim()) cfg.name = b.name.trim().slice(0, 30);
        if (typeof b.signup === 'boolean') cfg.signup = b.signup;
        const cmds = [];
        if (b.icons === null) {
          cfg.iconV = 0;
          cmds.push(['DEL', P + 'icon:180'], ['DEL', P + 'icon:192'], ['DEL', P + 'icon:512']);
        } else if (b.icons && typeof b.icons === 'object') {
          for (const s of ['180', '192', '512']) {
            const d = b.icons[s];
            if (typeof d !== 'string' || !/^data:image\/(png|jpeg|webp);base64,/.test(d) || d.length > 1500000) throw httpErr(400, 'bad_icon');
            cmds.push(['SET', P + 'icon:' + s, d]);
          }
          cfg.iconV = Date.now();
        }
        cmds.push(['SET', P + 'cfg', JSON.stringify(cfg)]);
        await pipe(cmds);
        return send(res, 200, { name: cfg.name, signup: !!cfg.signup, iconV: cfg.iconV || 0 });
      }
    }
    throw httpErr(404, 'not_found');
  } catch (e) {
    const st = e.status || 500;
    if (st === 500) console.error(e);
    return send(res, st, Object.assign({ error: e.message || 'error' }, e.extra || {}));
  }
};
