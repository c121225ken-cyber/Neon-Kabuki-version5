// NEON KABUKI のオンラインランキング（Cloudflare Workers + D1）
// Cloudflare の管理画面で、この内容をまるごと Worker に貼り付けて使います。手順は README.md にあります。
//
// ゲームのページには鍵を一切置きません。この Worker にできるのは
//   GET  /scores        ランキング用の記録一覧
//   GET  /score?id=…    1人分の記録
//   POST /score         自分の記録の保存（最初に決めた合言葉を知っているブラウザだけが上書きできる）
// の3つだけです。データベースは、Worker の設定で「DB」という名前でつないだ D1 です。

// ゲームを置いたサイト。ここ以外のページからの書き込みは断ります（ユーザー名が違う場合は書き換えてください）。
// 例: ['https://あなたのユーザー名.github.io']
const ALLOW_ORIGINS = ['https://c121225ken-cyber.github.io'];

const MAX_PLAYERS = 20000;     // 記録できる人数の上限（荒らし対策）
const NEW_PER_IP_DAY = 20;     // 1つの接続元が1日に作れる新しい記録の数
const MIN_INTERVAL_MS = 2000;  // 同じ人が続けて保存できる間隔
const LIST_LIMIT = 1000;       // 一覧で返す人数の上限
const LIST_CACHE_MS = 15000;   // 一覧を使い回す時間（データベースの読み取りを減らす）

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS scores(id TEXT PRIMARY KEY, sh TEXT NOT NULL, doc TEXT NOT NULL, best INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS scores_best ON scores(best DESC)',
  'CREATE TABLE IF NOT EXISTS newids(k TEXT PRIMARY KEY, n INTEGER NOT NULL)',
];
let ready = false, listCache = null;

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      if (!env.DB) return json({ error: 'no-db' }, 500, cors);
      if (!ready) { await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s))); ready = true; }
      const url = new URL(request.url);
      if (request.method === 'GET' && url.pathname === '/scores') return json(await listScores(env, url), 200, cors);
      if (request.method === 'GET' && url.pathname === '/score') return json(await getScore(env, url.searchParams.get('id')), 200, cors);
      if (request.method === 'POST' && url.pathname === '/score') {
        if (!originAllowed(origin)) return json({ error: 'origin' }, 403, cors);
        return await saveScore(env, request, cors);
      }
      if (request.method === 'GET' && url.pathname === '/') return json({ ok: true, app: 'neon-kabuki-ranking' }, 200, cors);
      return json({ error: 'not-found' }, 404, cors);
    } catch (e) {
      return json({ error: 'server', detail: String(e && e.message || e).slice(0, 120) }, 500, cors);
    }
  },
};

function originAllowed(o) { return ALLOW_ORIGINS.includes('*') || ALLOW_ORIGINS.includes(o); }
function corsHeaders(o) {
  const h = { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Max-Age': '86400', 'Vary': 'Origin' };
  if (ALLOW_ORIGINS.includes('*')) h['Access-Control-Allow-Origin'] = '*';
  else if (ALLOW_ORIGINS.includes(o)) h['Access-Control-Allow-Origin'] = o;
  return h;
}
function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), { status, headers: Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors) });
}
const ID_RE = /^[A-Za-z0-9]{20}$/, SECRET_RE = /^[A-Za-z0-9]{32}$/;

async function sha256(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(b), x => x.toString(16).padStart(2, '0')).join('');
}
const jstDate = (ms = Date.now()) => new Date(ms + 9 * 36e5).toISOString().slice(0, 10);

// ---- the same rules the game uses for a record: anything else is dropped ----
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
function cleanRec(r) {
  if (!r || typeof r !== 'object') return null;
  if (!int(r.score, 0, 999999999) || !int(r.floor, 1, 100) || !int(r.combo, 0, 99999) || !int(r.rank, 0, 6)) return null;
  return { score: r.score, floor: r.floor, combo: r.combo, rank: r.rank, at: int(r.at, 1, 4e12) ? r.at : 0 };
}
function cleanDoc(d) {
  const o = { v: 1 };
  if (!d || typeof d !== 'object') return o;
  if (typeof d.nick === 'string') o.nick = d.nick.slice(0, 16);
  for (const k of ['h', 's']) { const r = cleanRec(d[k]); if (r) o[k] = r; }
  const x = d.d;
  if (x && typeof x === 'object' && typeof x.date === 'string' && /^\d{4}-\d\d-\d\d$/.test(x.date)) {
    const r = cleanRec(x), now = Date.now();
    // a daily record must be for a date near today (Japan time)
    if (r && x.date >= jstDate(now - 2 * 864e5) && x.date <= jstDate(now + 864e5)) {
      r.date = x.date; r.ch = x.ch === 's' ? 's' : 'h'; r.cleared = !!x.cleared; r.done = !!x.done;
      if (Array.isArray(x.g) && x.g.length <= 2400 && x.g.every(v => int(v, 0, 999999999))) r.g = x.g.slice(0, x.g.length - x.g.length % 3);
      o.d = r;
    }
  }
  return o;
}
const bestOf = o => Math.max(o.h ? o.h.score : 0, o.s ? o.s.score : 0, o.d ? o.d.score : 0);

async function listScores(env, url) {
  const n = Math.max(1, Math.min(LIST_LIMIT, parseInt(url.searchParams.get('limit') || LIST_LIMIT, 10) || LIST_LIMIT));
  const now = Date.now();
  if (listCache && now - listCache.t < LIST_CACHE_MS && listCache.n >= n) return { docs: listCache.docs.slice(0, n) };
  const { results } = await env.DB.prepare('SELECT id, doc FROM scores ORDER BY best DESC LIMIT ?').bind(n).all();
  const docs = results.map(r => ({ id: r.id, doc: JSON.parse(r.doc) }));
  // ghost runs are large: keep them only for the top three of each day (that is all the game races against)
  const byDate = {};
  for (const x of docs) if (x.doc.d && x.doc.d.g) (byDate[x.doc.d.date] = byDate[x.doc.d.date] || []).push(x);
  for (const list of Object.values(byDate)) {
    list.sort((a, b) => b.doc.d.score - a.doc.d.score);
    list.slice(3).forEach(x => { x.doc.d = Object.assign({}, x.doc.d); delete x.doc.d.g; });
  }
  listCache = { t: now, n, docs };
  return { docs };
}

async function getScore(env, id) {
  if (!ID_RE.test(id || '')) return { doc: null };
  const row = await env.DB.prepare('SELECT doc FROM scores WHERE id = ?').bind(id).first();
  return { doc: row ? JSON.parse(row.doc) : null };
}

async function saveScore(env, request, cors) {
  const text = await request.text();
  if (text.length > 64000) return json({ error: 'too-large' }, 413, cors);
  let body;
  try { body = JSON.parse(text); } catch (e) { return json({ error: 'bad-json' }, 400, cors); }
  const { id, secret } = body || {};
  if (!ID_RE.test(id || '') || !SECRET_RE.test(secret || '')) return json({ error: 'bad-id' }, 400, cors);
  const doc = cleanDoc(body.doc), sh = await sha256(secret), now = Date.now();
  const row = await env.DB.prepare('SELECT sh, updated FROM scores WHERE id = ?').bind(id).first();
  if (row) {
    if (row.sh !== sh) return json({ error: 'bad-secret' }, 403, cors);
    if (now - row.updated < MIN_INTERVAL_MS) return json({ error: 'too-fast' }, 429, cors);
    await env.DB.prepare('UPDATE scores SET doc = ?, best = ?, updated = ? WHERE id = ?').bind(JSON.stringify(doc), bestOf(doc), now, id).run();
  } else {
    // a new player: limit how many one connection can create per day, and the total
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown', day = jstDate(now);
    const k = (await sha256(ip + '|' + day)).slice(0, 24) + '|' + day;
    const seen = await env.DB.prepare('SELECT n FROM newids WHERE k = ?').bind(k).first();
    if (seen && seen.n >= NEW_PER_IP_DAY) return json({ error: 'too-many-new' }, 429, cors);
    const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM scores').first();
    if (cnt && cnt.c >= MAX_PLAYERS) return json({ error: 'full' }, 503, cors);
    await env.DB.batch([
      env.DB.prepare('INSERT INTO scores(id, sh, doc, best, updated) VALUES(?, ?, ?, ?, ?)').bind(id, sh, JSON.stringify(doc), bestOf(doc), now),
      env.DB.prepare('INSERT INTO newids(k, n) VALUES(?, 1) ON CONFLICT(k) DO UPDATE SET n = n + 1').bind(k),
      env.DB.prepare('DELETE FROM newids WHERE k NOT LIKE ?').bind('%|' + day),
    ]);
  }
  listCache = null;
  return json({ ok: true }, 200, cors);
}
