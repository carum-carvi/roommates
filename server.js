// Serwer: pliki statyczne + API grafiku (node:sqlite) + logowanie (Better Auth + better-sqlite3)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import Database from 'better-sqlite3';
import { betterAuth } from 'better-auth';
import { toNodeHandler, fromNodeHeaders } from 'better-auth/node';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'grafik.db');
const AUTH_DB_PATH = process.env.AUTH_DB_PATH || path.join(path.dirname(DB_PATH), 'auth.db');
const KEEP_DNI = 7;
const OSOBY = ['Zosia', 'Basia', 'Werka', 'Malwi'];
const PUB = path.join(__dirname, 'public');
const BASE_URL = process.env.BETTER_AUTH_URL || `http://localhost:${PORT}`;
const SECRET = process.env.BETTER_AUTH_SECRET || '';

if (SECRET.length < 32) {
  console.error('Ustaw BETTER_AUTH_SECRET (min. 32 znaki), np.: openssl rand -base64 32');
  process.exit(1);
}

/* ---------- logowanie (Better Auth) ---------- */
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const auth = betterAuth({
  database: new Database(AUTH_DB_PATH),
  baseURL: BASE_URL,
  secret: SECRET,
  trustedOrigins: (process.env.TRUSTED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
  emailAndPassword: {
    enabled: true,
    disableSignUp: process.env.ALLOW_SIGNUP !== 'true',   // zakładanie kont tylko, gdy je włączysz
    minPasswordLength: 8,
  },
});
let getMigrations;
try { ({ getMigrations } = await import('better-auth/db/migration')); }
catch { ({ getMigrations } = await import('better-auth/db')); }
const { runMigrations } = await getMigrations(auth.options);await runMigrations();
const authHandler = toNodeHandler(auth);
const sesja = async req => {
  try { return await auth.api.getSession({ headers: fromNodeHeaders(req.headers) }); }
  catch { return null; }
};

/* ---------- baza grafiku ---------- */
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
  const vals = rows.map(t.map);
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
  db.prepare('DELETE FROM wpisy WHERE data <= ?').run(graniczna);
  return {
    wpisy: db.prepare('SELECT * FROM wpisy ORDER BY data, godz_od').all(),
    stale: db.prepare('SELECT * FROM stale ORDER BY dzien, godz_od').all(),
  };
}

/* ---------- HTTP ---------- */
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
const PUBLICZNE = new Set(['/login.html', '/style.css']);

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/auth/')) return authHandler(req, res);   // logowanie, rejestracja, wylogowanie

    if (!PUBLICZNE.has(url.pathname) && !(await sesja(req))) {                 // wszystko inne wymaga logowania
      if (url.pathname.startsWith('/api/')) return json(res, 401, { blad: 'Zaloguj się' });
      res.writeHead(302, { Location: '/login.html' });
      return res.end();
    }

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
}).listen(PORT, () => console.log(`Grafik działa na porcie ${PORT} (${BASE_URL}), rejestracja: ${process.env.ALLOW_SIGNUP === 'true' ? 'WŁĄCZONA' : 'wyłączona'}`));
