// Mały serwer: pliki statyczne + API + baza SQLite (wbudowany moduł node:sqlite)
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 8080;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'grafik.db');
const HASLO = process.env.HASLO || '';          // puste = bez hasła
const KEEP_DNI = 7;
const OSOBY = ['Zosia', 'Basia', 'Werka', 'Malwi'];
const PUB = path.join(__dirname, 'public');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS wpisy (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    data TEXT NOT NULL, osoba TEXT NOT NULL,
    godz_od TEXT NOT NULL, godz_do TEXT NOT NULL,
    opis TEXT DEFAULT '', grupa TEXT
  );
  CREATE TABLE IF NOT EXISTS stale (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dzien INTEGER NOT NULL, osoba TEXT NOT NULL,
    godz_od TEXT NOT NULL, godz_do TEXT NOT NULL,
    opis TEXT DEFAULT '', obowiazuje_od TEXT, obowiazuje_do TEXT
  );
`);

/* ---------- walidacja ---------- */
const reData = /^\d{4}-\d{2}-\d{2}$/;
const reGodz = /^([01]?\d|2[0-3]):[0-5]\d$/;
const fail = m => { const e = new Error(m); e.status = 400; throw e; };
const txt = (s, n) => String(s == null ? '' : s).slice(0, n);

function wpis(r) {
  if (!OSOBY.includes(r.osoba)) fail('Nieznana osoba');
  if (!reData.test(r.data)) fail('Zła data');
  if (!reGodz.test(r.godz_od) || !reGodz.test(r.godz_do)) fail('Złe godziny');
  return [r.data, r.osoba, r.godz_od, r.godz_do, txt(r.opis, 200), r.grupa ? txt(r.grupa, 40) : null];
}
function stala(r) {
  if (!OSOBY.includes(r.osoba)) fail('Nieznana osoba');
  if (!Number.isInteger(r.dzien) || r.dzien < 0 || r.dzien > 6) fail('Zły dzień');
  if (!reGodz.test(r.godz_od) || !reGodz.test(r.godz_do)) fail('Złe godziny');
  const od = r.obowiazuje_od || null, dod = r.obowiazuje_do || null;
  if ((od && !reData.test(od)) || (dod && !reData.test(dod))) fail('Zła data');
  return [r.dzien, r.osoba, r.godz_od, r.godz_do, txt(r.opis, 200), od, dod];
}

const SQL = {
  wpisy: { cols: 'data, osoba, godz_od, godz_do, opis, grupa', n: 6, map: wpis },
  stale: { cols: 'dzien, osoba, godz_od, godz_do, opis, obowiazuje_od, obowiazuje_do', n: 7, map: stala },
};

function wstaw(tabela, rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 500) fail('Nieprawidłowe dane');
  const t = SQL[tabela];
  const q = db.prepare(`INSERT INTO ${tabela} (${t.cols}) VALUES (${Array(t.n).fill('?').join(',')})`);
  const vals = rows.map(t.map);                    // walidacja przed zapisem
  db.exec('BEGIN');
  try { vals.forEach(v => q.run(...v)); db.exec('COMMIT'); }
  catch (e) { db.exec('ROLLBACK'); throw e; }
  return { dodano: vals.length };
}

function usun(tabela, idsTxt) {
  const ids = String(idsTxt || '').split(',').map(Number).filter(Number.isInteger).slice(0, 500);
  if (!ids.length) fail('Brak identyfikatorów');
  db.prepare(`DELETE FROM ${tabela} WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
  return { usunieto: ids.length };
}

function dane() {
  const d = new Date(); d.setDate(d.getDate() - KEEP_DNI);
  const graniczna = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  db.prepare('DELETE FROM wpisy WHERE data <= ?').run(graniczna);   // data + 7 dni minęło
  return {
    wpisy: db.prepare('SELECT * FROM wpisy ORDER BY data, godz_od').all(),
    stale: db.prepare('SELECT * FROM stale ORDER BY dzien, godz_od').all(),
  };
}

/* ---------- HTTP ---------- */
const sha = s => crypto.createHash('sha256').update(s).digest();
function autoryzowany(req) {
  if (!HASLO) return true;
  const h = (req.headers.authorization || '').split(' ');
  if (h[0] !== 'Basic' || !h[1]) return false;
  const haslo = Buffer.from(h[1], 'base64').toString().split(':').slice(1).join(':');
  return crypto.timingSafeEqual(sha(haslo), sha(HASLO));
}

function body(req) {
  return new Promise((ok, no) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 1e6) { no(Object.assign(new Error('Za duże dane'), { status: 413 })); req.destroy(); } });
    req.on('end', () => { try { ok(JSON.parse(s || 'null')); } catch { no(Object.assign(new Error('Zły JSON'), { status: 400 })); } });
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
function statyczny(url, res) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const f = path.join(PUB, path.normalize(p));
  if (!f.startsWith(PUB + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); return res.end('Nie znaleziono'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(f).pipe(res);
}

const json = (res, code, o) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(o)); };

http.createServer(async (req, res) => {
  try {
    if (!autoryzowany(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Grafik"' }); return res.end('Wymagane hasło'); }
    const url = new URL(req.url, 'http://x');
    const m = url.pathname.match(/^\/api\/(dane|wpisy|stale)$/);
    if (!m) return statyczny(url, res);
    const zasob = m[1];
    if (zasob === 'dane' && req.method === 'GET') return json(res, 200, dane());
    if (zasob !== 'dane' && req.method === 'POST') return json(res, 200, wstaw(zasob, await body(req)));
    if (zasob !== 'dane' && req.method === 'DELETE') return json(res, 200, usun(zasob, url.searchParams.get('ids')));
    json(res, 405, { blad: 'Niedozwolona metoda' });
  } catch (e) {
    json(res, e.status || 500, { blad: e.status ? e.message : 'Błąd serwera' });
    if (!e.status) console.error(e);
  }
}).listen(PORT, () => console.log(`Grafik działa na porcie ${PORT}, baza: ${DB_PATH}`));
