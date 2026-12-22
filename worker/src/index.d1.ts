/**
 * Shade Pull Plan Tracker — Cloudflare Worker API
 *
 *  - D1 holds the plan, the four stock reports, TRR, dashboard edits, users and activity.
 *  - The pull plan calculation (the Excel SUMIF/VLOOKUP logic) runs as one SQL query.
 *  - A Durable Object (LiveHub) keeps WebSocket connections and pushes a message to every
 *    open dashboard whenever data changes, so all screens update in real time.
 */

export interface Env {
  DB: D1Database;
  /** MAS Kreeda's own database (everything except users and logins, which stay in DB) */
  DB_KREEDA?: D1Database;
  /** set per request: the system asked for, and the main database (users, login key) */
  DIV?: Div; MAIN?: D1Database;
  HUB?: DurableObjectNamespace; // optional: without it the dashboard refreshes every 20 s instead of instantly
  /** v266: Cloudflare Realtime TURN (dashboard → Realtime → TURN) — set both as Secrets, never in code. Without them calls use STUN only (fine inside one office network) */
  TURN_KEY_ID?: string;
  TURN_KEY_TOKEN?: string;
  /** v275: mail straight from the worker — Cloudflare Email Service (a "Send email" binding named EMAIL + MAIL_FROM,
   *  an address of a domain onboarded to Email Sending) and / or Microsoft 365 (an Entra app with Mail.Send:
   *  MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET as Secrets, MS_SENDER = the mailbox it sends as). The Gmail script
   *  stays for reading and replying to the planner team's mails, and sends whatever these could not. */
  EMAIL?: { send(m: unknown): Promise<{ messageId?: string }> };
  MAIL_FROM?: string;
  MS_TENANT_ID?: string;
  MS_CLIENT_ID?: string;
  MS_CLIENT_SECRET?: string;
  MS_SENDER?: string;
  JWT_SECRET?: string; // optional: a random key is created and kept in D1 when not set
  ADMIN_USER?: string;
  ADMIN_PASSWORD?: string;
  ALLOWED_ORIGINS?: string; // comma separated, e.g. "https://shade.vercel.app,http://localhost:3000"
  /** v249: Cloudflare Workers AI (Settings → Bindings → Workers AI, name AI) — optional: only the AI explanations use it */
  AI?: { run(model: string, inputs: unknown, opts?: unknown): Promise<unknown> };
}

type Role = 'admin' | 'head' | 'editor' | 'viewer';
/**
 * Two systems in one: MAS Active (DB) and MAS Kreeda (DB_KREEDA). Each has its own plans, reports, picks, packing lists,
 * settings, uploads and activity. Users and passwords are kept once (DB): each user has access to one or both;
 * Admin and Head have both and switch in the header. The website sends the system in the X-Div header.
 */
type Div = 'active' | 'kreeda';
const DIV_NAME: Record<Div, string> = { active: 'MAS Active', kreeda: 'MAS Kreeda' };
/** the users table and the login key always come from the main database */
const udb = (env: Env) => env.MAIN ?? env.DB;
const parseDivs = (v: unknown): Div[] => { const d = String(v ?? '').toLowerCase().split(',').map((x) => x.trim()).filter((x): x is Div => x === 'active' || x === 'kreeda'); return d.length ? Array.from(new Set(d)) : ['active']; };
const divCache = new Map<string, { d: Div[]; at: number }>();
async function userDivs(env: Env, u: string, role: Role): Promise<Div[]> {
  if (role === 'admin' || role === 'head') return ['active', 'kreeda'];
  const c = divCache.get(u);
  if (c && Date.now() - c.at < 20000) return c.d;
  let d: Div[] = ['active'];
  try { d = parseDivs((await udb(env).prepare('SELECT divs FROM users WHERE username = ?').bind(u).first<{ divs: string | null }>())?.divs); } catch { /* column added on first run */ }
  divCache.set(u, { d, at: Date.now() });
  return d;
}
const hubName = (env: Env) => (env.DIV === 'kreeda' ? 'kreeda' : 'main');
/** admin: everything incl. system settings · head: everything except system settings · editor (user): own plan and picks · viewer: read only */
const isBoss = (s: Session | null) => !!s && (s.role === 'admin' || s.role === 'head');
interface Session { u: string; role: Role; exp: number; /** v167: signed in with the maintenance password of this shutdown (its id) */ mp?: string; /** v228: signed in on the MAS Plan Portal */ app?: 'portal' }

const STOCK_SRCS = ['zmmbe', 'kfc', 'pfc', 'plant'] as const;
const ALL_SRCS = ['plan', ...STOCK_SRCS, 'trr'] as const;
type Src = (typeof ALL_SRCS)[number];

const SRC_LABEL: Record<Src, string> = {
  plan: 'Day plan', zmmbe: 'ZMMBE', kfc: 'ZMMBE KFC', pfc: 'ZMMBE PFC', plant: 'PLANT report', trr: 'TRR',
};

// ---------------------------------------------------------------- helpers

const enc = new TextEncoder();
const now = () => new Date().toISOString();

function b64url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(s: string): Uint8Array {
  const pad = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** Signing key: the JWT_SECRET secret if set, otherwise a random key created once and kept in D1. */
let cachedSecret: string | null = null;
async function getSecret(env: Env): Promise<string> {
  if (env.JWT_SECRET) return env.JWT_SECRET;
  if (cachedSecret) return cachedSecret;
  const db = udb(env);
  await db.prepare('CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL)').run();
  const fresh = b64url(crypto.getRandomValues(new Uint8Array(32)));
  await db.prepare("INSERT OR IGNORE INTO config (k, v) VALUES ('jwt_secret', ?)").bind(fresh).run();
  const row = await db.prepare("SELECT v FROM config WHERE k = 'jwt_secret'").first<{ v: string }>();
  cachedSecret = row!.v;
  return cachedSecret;
}

async function hmacKey(secret: string) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function signToken(env: Env, s: Session): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify(s)));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(await getSecret(env)), enc.encode(body));
  return body + '.' + b64url(sig);
}
async function verifyToken(env: Env, token: string | null): Promise<Session | null> {
  if (!token || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(await getSecret(env)), fromB64url(sig), enc.encode(body));
  if (!ok) return null;
  try {
    const s = JSON.parse(new TextDecoder().decode(fromB64url(body))) as Session;
    if (!(s.exp > Date.now())) return null;
    // v228: a Portal sign-in stops (within a minute, on every route) when the Admin takes the user's Portal access away
    if (s.app === 'portal' && s.role !== 'admin' && !(await portalOk(env, s.u))) return null;
    return s;
  } catch { return null; }
}

async function hashPassword(password: string, saltB64?: string) {
  const salt = saltB64 ? fromB64url(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256);
  return { hash: b64url(bits), salt: b64url(salt) };
}
function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/** SAP numbers come as 1001724370, "1001724370", "0001001724370" or 10.0 — make them one form. */
export function normId(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = String(v).trim();
  if (/^\d+\.0+$/.test(s)) s = s.replace(/\.0+$/, '');
  if (/^\d+$/.test(s)) s = s.replace(/^0+(?=\d)/, '');
  if (/^[a-z]{1,4}\d+$/i.test(s)) s = s.toUpperCase(); // SOs like E101697207
  return s;
}
export function lineKey(so: unknown, li: unknown, item: unknown) {
  return `${normId(so)}|${normId(li)}|${normId(item)}`;
}
function num(v: unknown): number {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(String(v).replace(/,/g, '').trim());
  return isFinite(n) ? n : 0;
}
function txt(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}
/** Accepts ISO dates, Excel serial numbers and dd.mm.yyyy. Returns yyyy-mm-dd or the text as given. */
function normDate(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    const d = new Date(Math.round((v - 25569) * 86400000));
    return d.toISOString().slice(0, 10);
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return s;
}

/** ISO week id of a yyyy-mm-dd date, e.g. "2026-W42". */
export function weekId(date: string | null): string | null {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const d = new Date(date + 'T00:00:00Z');
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3); // Thursday of this week decides the ISO year
  const year = d.getUTCFullYear();
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const week = 1 + Math.round(((d.getTime() - jan4.getTime()) / 86400000 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}
const thisWeek = () => weekId(new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10))!; // Sri Lanka time

/**
 * Brings an older database up to date the first time a Worker instance runs:
 * adds plan.week, fills it from the dates, and moves dashboard edits to week-scoped keys ("2026-W42#SO|LI|Item").
 */
/** A new, empty database (MAS Kreeda the first time): every table and index as the up-to-date MAS Active database has them (schema v34). */
const BASE_SCHEMA = [
  'CREATE TABLE IF NOT EXISTS activity ( id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, username TEXT NOT NULL, action TEXT NOT NULL, detail TEXT )',
  'CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS dispatch ( ident TEXT PRIMARY KEY, week TEXT NOT NULL, item TEXT NOT NULL, qty REAL NOT NULL, raw_qty REAL, factor REAL, pallet TEXT, location TEXT, lot TEXT, order_no TEXT, uom TEXT, client_so TEXT, file_name TEXT, sheet_name TEXT, uploaded_by TEXT, uploaded_at TEXT, first_at TEXT)',
  'CREATE TABLE IF NOT EXISTS dispatch_assign (id INTEGER PRIMARY KEY AUTOINCREMENT, week TEXT NOT NULL, item TEXT NOT NULL, line TEXT NOT NULL, qty REAL NOT NULL, by_user TEXT, at TEXT)',
  'CREATE TABLE IF NOT EXISTS follow_close (ref TEXT PRIMARY KEY, note TEXT, by_user TEXT, at TEXT)',
  `CREATE TABLE IF NOT EXISTS korber (pallet TEXT NOT NULL, item TEXT, lot TEXT, qty REAL, uom TEXT, invoice TEXT, location TEXT, supplier_hu TEXT, status TEXT, raw TEXT, po TEXT, pcore TEXT, rid TEXT NOT NULL DEFAULT '', pick_id TEXT NOT NULL DEFAULT '0', wh TEXT, fifo TEXT)`,
  'CREATE TABLE IF NOT EXISTS line_status ( key TEXT PRIMARY KEY, status TEXT, comment TEXT, vehicle TEXT, qi_note TEXT, updated_by TEXT, updated_at TEXT , hold TEXT, hold_by TEXT, hold_at TEXT)',
  'CREATE TABLE IF NOT EXISTS pick_reject (id INTEGER PRIMARY KEY AUTOINCREMENT, pick_id INTEGER, req_id INTEGER, day TEXT, week TEXT, line TEXT, so TEXT, li TEXT, item TEXT, pallet TEXT, qty REAL, roll_qty REAL, lot TEXT, insp_lot TEXT, batch TEXT, shade TEXT, reason TEXT, by_user TEXT, at TEXT, korber TEXT, replaced_by TEXT, replaced_qty REAL, replaced_pick INTEGER, replaced_user TEXT, replaced_at TEXT)',
  `CREATE TABLE IF NOT EXISTS pick_req (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, seq INTEGER NOT NULL, pick_no TEXT, week TEXT, line TEXT, so TEXT, li TEXT, item TEXT, plant TEXT, need REAL, qty REAL, rolls INTEGER, by_user TEXT, at TEXT, cancelled_at TEXT, cancelled_by TEXT, match TEXT, kind TEXT DEFAULT 'normal', closed INTEGER DEFAULT 0, short REAL, auto INTEGER DEFAULT 0)`,
  'CREATE TABLE IF NOT EXISTS pick_round (rid TEXT PRIMARY KEY, day TEXT NOT NULL, plant TEXT, round INTEGER NOT NULL, created_by TEXT, created_at TEXT, note TEXT)',
  // v195 (API 131): the JOB ID of a Pick, Pick all matched runs, the UR of the first run, balances completed by hand
  'CREATE TABLE IF NOT EXISTS pick_job (rid TEXT PRIMARY KEY, job_id TEXT, by_user TEXT, at TEXT)',
  // schema 47 (v232): Email auto — mails with plans / reports sent in by the Gmail script, their files, the Packing List made
  'CREATE TABLE IF NOT EXISTS inbox_mail (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, msg_id TEXT UNIQUE, thread_id TEXT, from_addr TEXT, subject TEXT, status TEXT NOT NULL DEFAULT \'new\', rid TEXT, note TEXT, pl_token TEXT, reply_at TEXT, by_user TEXT, upd_at TEXT, opts TEXT)',
  'CREATE TABLE IF NOT EXISTS inbox_file (id INTEGER PRIMARY KEY AUTOINCREMENT, mail_id INTEGER NOT NULL, name TEXT, mime TEXT, size INTEGER, parts INTEGER NOT NULL, kind TEXT)',
  'CREATE TABLE IF NOT EXISTS inbox_part (file_id INTEGER NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (file_id, n))',
  'CREATE TABLE IF NOT EXISTS send_conf (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, by_user TEXT, plant TEXT NOT NULL, day TEXT NOT NULL, title TEXT, note TEXT)',
  'CREATE TABLE IF NOT EXISTS send_file (id INTEGER PRIMARY KEY AUTOINCREMENT, conf_id INTEGER NOT NULL, name TEXT NOT NULL, mime TEXT, size INTEGER, parts INTEGER NOT NULL DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS send_part (file_id INTEGER NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (file_id, n))',
  'CREATE TABLE IF NOT EXISTS learn_event (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, by_user TEXT, week TEXT, line TEXT, kind TEXT, fv INTEGER, left_qty REAL, chosen TEXT, cands TEXT)',
  'CREATE INDEX IF NOT EXISTS idx_send_conf_day ON send_conf (day, plant)',
  // schema 46 (v226): notifications (a plan uploaded from the MAS Plan Portal) and how far each user has read
  'CREATE TABLE IF NOT EXISTS notify (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, by_user TEXT, kind TEXT NOT NULL, title TEXT NOT NULL, detail TEXT, rid TEXT)',
  'CREATE TABLE IF NOT EXISTS notify_read (username TEXT PRIMARY KEY, last_id INTEGER NOT NULL DEFAULT 0, at TEXT)',
  'CREATE TABLE IF NOT EXISTS pick_run (rid TEXT NOT NULL, n INTEGER NOT NULL, started_at TEXT NOT NULL, by_user TEXT, PRIMARY KEY (rid, n))',
  `CREATE TABLE IF NOT EXISTS ur_base (rid TEXT NOT NULL, key TEXT NOT NULL, date TEXT NOT NULL DEFAULT '', qty REAL, ur REAL, qi REAL, block REAL, at TEXT, PRIMARY KEY (rid, key, date))`,
  `CREATE TABLE IF NOT EXISTS bal_close (rid TEXT NOT NULL, key TEXT NOT NULL, date TEXT NOT NULL DEFAULT '', plant TEXT, cat TEXT NOT NULL, qty REAL NOT NULL, by_user TEXT, at TEXT, PRIMARY KEY (rid, key, date))`,
  // v199 (API 136): the system's unique Pick ID of every Pick (kept when a Pick is deleted or the data is cleared: never given twice)
  'CREATE TABLE IF NOT EXISTS pick_uid (rid TEXT PRIMARY KEY, uid TEXT NOT NULL UNIQUE, n INTEGER NOT NULL, created_at TEXT)',
  // v196 (API 132): pallets picked outside the system (a Korber file of picked pallets) and the keys of the data API
  'CREATE TABLE IF NOT EXISTS pallet_used (id INTEGER PRIMARY KEY AUTOINCREMENT, batch TEXT NOT NULL, pallet TEXT NOT NULL, item TEXT, lot TEXT, qty REAL NOT NULL, file_name TEXT, by_user TEXT, at TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS pallet_used_pallet ON pallet_used(pallet)',
  'CREATE INDEX IF NOT EXISTS pallet_used_batch ON pallet_used(batch)',
  'CREATE TABLE IF NOT EXISTS api_key (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, prefix TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, created_by TEXT, created_at TEXT, last_used_at TEXT, uses INTEGER DEFAULT 0, revoked_at TEXT)',
  'CREATE TABLE IF NOT EXISTS picks (id INTEGER PRIMARY KEY AUTOINCREMENT, req_id INTEGER NOT NULL, day TEXT, week TEXT, line TEXT, so TEXT, li TEXT, item TEXT, pallet TEXT NOT NULL, qty REAL NOT NULL, roll_qty REAL, partial INTEGER DEFAULT 0, shade TEXT, lot TEXT, insp_lot TEXT, batch TEXT, note TEXT, by_user TEXT, at TEXT, cancelled_at TEXT, cancelled_by TEXT, korber TEXT, tn TEXT, hand INTEGER)',
  `CREATE TABLE IF NOT EXISTS plan ( key TEXT NOT NULL, so TEXT NOT NULL, li TEXT NOT NULL, item TEXT NOT NULL, date TEXT, qty REAL NOT NULL DEFAULT 0, plant TEXT, remarks TEXT, row_no INTEGER NOT NULL , week TEXT, src_user TEXT, src_at TEXT, owner TEXT, plan_type TEXT DEFAULT 'week', follow_of TEXT, plan_date TEXT)`,
  'CREATE TABLE IF NOT EXISTS plan_day (day TEXT PRIMARY KEY, created_by TEXT, created_at TEXT)',
  'CREATE TABLE IF NOT EXISTS plant_info (code TEXT PRIMARY KEY, name TEXT, responsible TEXT, target TEXT, sort INTEGER DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS plant_received (week TEXT NOT NULL, code TEXT NOT NULL, received TEXT, by_user TEXT, at TEXT, PRIMARY KEY (week, code))',
  `CREATE TABLE IF NOT EXISTS stock ( src TEXT NOT NULL CHECK (src IN ('zmmbe','kfc','pfc','plant')), key TEXT NOT NULL, plant TEXT, sloc TEXT, so_plant TEXT, so TEXT, li TEXT, material TEXT, batch TEXT, style TEXT, ur REAL DEFAULT 0, qi REAL DEFAULT 0, block REAL DEFAULT 0, assigned REAL DEFAULT 0, total REAL DEFAULT 0 , rid TEXT NOT NULL DEFAULT '', plant_link TEXT, descr TEXT)`,
  'CREATE TABLE IF NOT EXISTS stock_release (week TEXT NOT NULL, key TEXT NOT NULL, qi REAL DEFAULT 0, block REAL DEFAULT 0, by_user TEXT, at TEXT, PRIMARY KEY (week, key))',
  `CREATE TABLE IF NOT EXISTS stock_sent (src TEXT, key TEXT, plant TEXT, sloc TEXT, so_plant TEXT, so TEXT, li TEXT, material TEXT, batch TEXT, style TEXT, ur REAL, qi REAL, block REAL, assigned REAL, total REAL, plant_link TEXT, rid TEXT NOT NULL DEFAULT '', descr TEXT)`,
  'CREATE TABLE IF NOT EXISTS trr ( key TEXT NOT NULL, tn TEXT, tn_date TEXT, created_by TEXT, so TEXT, li TEXT, material TEXT, from_plant TEXT, from_sloc TEXT, to_plant TEXT, to_sloc TEXT, qty REAL DEFAULT 0, reason TEXT )',
  'CREATE TABLE IF NOT EXISTS upload_file (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, mime TEXT, size INTEGER, sha TEXT, srcs TEXT, rid TEXT, uploaded_by TEXT, uploaded_at TEXT, parts INTEGER, complete INTEGER DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS upload_file_part (file_id INTEGER NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (file_id, n))',
  `CREATE TABLE IF NOT EXISTS uploads ( id INTEGER PRIMARY KEY AUTOINCREMENT, src TEXT NOT NULL, file_name TEXT, sheet_name TEXT, row_count INTEGER NOT NULL, uploaded_by TEXT NOT NULL, uploaded_at TEXT NOT NULL , mode TEXT, rid TEXT NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS zcoment (lot TEXT NOT NULL, material TEXT, batch TEXT, vendor_batch TEXT, roll_qty REAL, roll_no TEXT, barcode TEXT, shade TEXT, sys_roll TEXT, accept TEXT, description TEXT, rid TEXT NOT NULL DEFAULT '', tn TEXT)`,
  `CREATE TABLE IF NOT EXISTS zinr (lot TEXT NOT NULL, plant TEXT, sloc TEXT, batch TEXT, material TEXT, qty REAL, uom TEXT, so TEXT, li TEXT, vendor_batch TEXT, invoice TEXT, created TEXT, style TEXT, po TEXT, rid TEXT NOT NULL DEFAULT '', mat_doc TEXT)`,
  `CREATE TABLE IF NOT EXISTS zroll_doc (barcode TEXT NOT NULL, material TEXT, batch TEXT, vendor_batch TEXT, mat_doc TEXT, vendor_roll TEXT, roll_no TEXT, shade TEXT, rid TEXT NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS zroll (barcode TEXT NOT NULL, bin TEXT, material TEXT, batch TEXT, qty REAL, uom TEXT, sloc TEXT, plant TEXT, so TEXT, li TEXT, status TEXT, raw TEXT, rid TEXT NOT NULL DEFAULT '', pcore TEXT, tn TEXT)`,
  `CREATE TABLE IF NOT EXISTS ztrr (tn TEXT, tn_date TEXT, to_so TEXT, to_li TEXT, material TEXT, to_plant TEXT, from_so TEXT, from_li TEXT, batch TEXT, qty REAL, approved REAL, tqty REAL, status TEXT, raw TEXT, rid TEXT NOT NULL DEFAULT '', rep TEXT)`,
  'CREATE INDEX IF NOT EXISTS dispatch_week_item ON dispatch(week, item)',
  'CREATE INDEX IF NOT EXISTS korber_item_lot ON korber(item, lot)',
  'CREATE INDEX IF NOT EXISTS korber_pallet ON korber(pallet)',
  'CREATE INDEX IF NOT EXISTS korber_pcore ON korber(pcore)',
  'CREATE INDEX IF NOT EXISTS korber_rid ON korber(rid, pallet)',
  'CREATE INDEX IF NOT EXISTS korber_rid_core ON korber(rid, pcore)',
  'CREATE INDEX IF NOT EXISTS korber_rid_item ON korber(rid, item, lot)',
  'CREATE INDEX IF NOT EXISTS pick_reject_pallet ON pick_reject(pallet)',
  'CREATE INDEX IF NOT EXISTS pick_req_day ON pick_req(day)',
  'CREATE INDEX IF NOT EXISTS pick_req_user_day ON pick_req(by_user, day)',
  'CREATE INDEX IF NOT EXISTS pick_round_day ON pick_round(day, plant, round)',
  'CREATE INDEX IF NOT EXISTS picks_pallet ON picks(pallet)',
  'CREATE INDEX IF NOT EXISTS picks_req ON picks(req_id)',
  'CREATE INDEX IF NOT EXISTS picks_week_line ON picks(week, line)',
  'CREATE INDEX IF NOT EXISTS plan_follow ON plan(follow_of)',
  'CREATE INDEX IF NOT EXISTS plan_key ON plan(key)',
  'CREATE INDEX IF NOT EXISTS plan_owner_week ON plan(owner, week)',
  'CREATE INDEX IF NOT EXISTS plan_type_week ON plan(plan_type, week, owner)',
  'CREATE INDEX IF NOT EXISTS plan_week ON plan(week, key)',
  'CREATE INDEX IF NOT EXISTS stock_key ON stock(key)',
  'CREATE INDEX IF NOT EXISTS stock_rid ON stock(rid, src, key)',
  'CREATE INDEX IF NOT EXISTS stock_sent_key ON stock_sent(key)',
  'CREATE INDEX IF NOT EXISTS stock_src_key ON stock(src, key)',
  'CREATE INDEX IF NOT EXISTS trr_key ON trr(key)',
  'CREATE INDEX IF NOT EXISTS upload_file_at ON upload_file(complete, uploaded_at)',
  'CREATE INDEX IF NOT EXISTS uploads_rid ON uploads(rid, src)',
  'CREATE INDEX IF NOT EXISTS zcoment_barcode ON zcoment(barcode)',
  'CREATE INDEX IF NOT EXISTS zcoment_lot ON zcoment(lot)',
  'CREATE INDEX IF NOT EXISTS zcoment_rid ON zcoment(rid, lot)',
  'CREATE INDEX IF NOT EXISTS zcoment_rid_bc ON zcoment(rid, barcode)',
  'CREATE INDEX IF NOT EXISTS zinr_key ON zinr(so, li, material, batch)',
  'CREATE INDEX IF NOT EXISTS zinr_rid ON zinr(rid, so, li, material)',
  'CREATE INDEX IF NOT EXISTS zinr_rid_lot ON zinr(rid, lot)',
  'CREATE INDEX IF NOT EXISTS zroll_barcode ON zroll(barcode)',
  'CREATE INDEX IF NOT EXISTS zroll_batch ON zroll(batch)',
  'CREATE INDEX IF NOT EXISTS zroll_pcore ON zroll(pcore)',
  'CREATE INDEX IF NOT EXISTS ztrr_key ON ztrr(to_so, to_li, material)',  'CREATE INDEX IF NOT EXISTS zinr_mat_batch ON zinr(material, batch, rid)',
  'CREATE INDEX IF NOT EXISTS zinr_mat_vb ON zinr(material, upper(vendor_batch), rid)',
  'CREATE INDEX IF NOT EXISTS zinr_sol_rid ON zinr(so, li, material, rid)',
  'CREATE INDEX IF NOT EXISTS zcoment_bc_rid ON zcoment(barcode, rid)',
  'CREATE INDEX IF NOT EXISTS zcoment_lot_rid ON zcoment(lot, rid)',
  'CREATE INDEX IF NOT EXISTS zcoment_mat_vb ON zcoment(material, upper(vendor_batch), rid)',
  'CREATE INDEX IF NOT EXISTS zroll_bc_rid ON zroll(barcode, rid)',
  'CREATE INDEX IF NOT EXISTS zroll_batch_rid ON zroll(batch, rid)',
  'CREATE INDEX IF NOT EXISTS zroll_pcore_rid ON zroll(pcore, rid)',
  'CREATE INDEX IF NOT EXISTS korber_pallet_rid ON korber(pallet, rid)',
  'CREATE INDEX IF NOT EXISTS korber_item_rid ON korber(item, rid)',
  'CREATE INDEX IF NOT EXISTS stock_mat_batch ON stock(src, material, batch, rid)',
  'CREATE INDEX IF NOT EXISTS zinr_rid_mat ON zinr(rid, material, batch)',
  'CREATE INDEX IF NOT EXISTS zroll_rid_bc ON zroll(rid, barcode)',
  'CREATE INDEX IF NOT EXISTS zroll_rid_batch ON zroll(rid, batch)',
  'CREATE INDEX IF NOT EXISTS zroll_tn ON zroll(tn, rid)',
  'CREATE INDEX IF NOT EXISTS zinr_lot_rid ON zinr(lot, rid)',
  'CREATE INDEX IF NOT EXISTS picks_tn ON picks(tn)',
  'CREATE INDEX IF NOT EXISTS ztrr_tn ON ztrr(tn, rid)',
  'CREATE INDEX IF NOT EXISTS zcoment_tn ON zcoment(tn, rid)',
  'CREATE INDEX IF NOT EXISTS stock_sent_rid ON stock_sent(rid, key)',
  'CREATE INDEX IF NOT EXISTS zinr_doc ON zinr(mat_doc)',
  'CREATE INDEX IF NOT EXISTS zinr_doc_rid ON zinr(mat_doc, rid)',
  'CREATE INDEX IF NOT EXISTS zroll_doc_rid_doc ON zroll_doc(rid, mat_doc)',
  'CREATE INDEX IF NOT EXISTS zroll_doc_doc ON zroll_doc(mat_doc)',
  'CREATE INDEX IF NOT EXISTS zroll_doc_rid ON zroll_doc(rid)',
];
/** per system (each has its own database) */
const schemaDone = new Set<string>();
const SCHEMA_V = '53';
async function ensureSchema(env: Env) {
  const dk = env.DIV || 'active';
  if (schemaDone.has(dk) || !env.DB) return;
  // the users table (main database) gets each user's systems: Active, Kreeda or both
  try { await udb(env).prepare('CREATE TABLE IF NOT EXISTS users (username TEXT PRIMARY KEY, pass_hash TEXT NOT NULL, salt TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT, plant TEXT)').run(); } catch { /* there */ }
  try { await udb(env).prepare("ALTER TABLE users ADD COLUMN divs TEXT DEFAULT 'active'").run(); } catch { /* already there */ }
  // v228 (API 146): who may sign in on the MAS Plan Portal (given in the main system → Settings → Users & roles; Admin always)
  try { await udb(env).prepare('ALTER TABLE users ADD COLUMN portal INTEGER DEFAULT 0').run(); } catch { /* already there */ }
  // a new database: made as it is now in one go (no step-by-step upgrade needed)
  if (!(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'plan'").first())) {
    await env.DB.batch([...BASE_SCHEMA.map((q) => env.DB.prepare(q)), env.DB.prepare("INSERT INTO config (k, v) VALUES ('schema_v', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(SCHEMA_V)]);
    schemaDone.add(dk); return;
  }
  try {
    if ((await env.DB.prepare("SELECT v FROM config WHERE k = 'schema_v'").first<{ v: string }>())?.v === SCHEMA_V) { schemaDone.add(dk); return; }
  } catch { /* no config table yet */ }
  try { await env.DB.prepare('ALTER TABLE plan ADD COLUMN week TEXT').run(); } catch { /* already there */ }
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS plan_week ON plan(week, key)').run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS dispatch (
    ident TEXT PRIMARY KEY, week TEXT NOT NULL, item TEXT NOT NULL, qty REAL NOT NULL, raw_qty REAL, factor REAL,
    pallet TEXT, location TEXT, lot TEXT, order_no TEXT, uom TEXT, client_so TEXT,
    file_name TEXT, sheet_name TEXT, uploaded_by TEXT, uploaded_at TEXT)`).run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS dispatch_week_item ON dispatch(week, item)').run();
  await env.DB.batch([
    // plant code → display name, responsible person and target time for the summary
    env.DB.prepare('CREATE TABLE IF NOT EXISTS plant_info (code TEXT PRIMARY KEY, name TEXT, responsible TEXT, target TEXT, sort INTEGER DEFAULT 0)'),
    // QI / Block stock released to UR by hand (until the next ZMMBE shows it)
    env.DB.prepare('CREATE TABLE IF NOT EXISTS stock_release (week TEXT NOT NULL, key TEXT NOT NULL, qi REAL DEFAULT 0, block REAL DEFAULT 0, by_user TEXT, at TEXT, PRIMARY KEY (week, key))'),
    // dispatch QTY that did not match by item, assigned by hand to a plan line
    // received time per plant per week, typed on the dashboard (otherwise the plan upload time is used)
    env.DB.prepare('CREATE TABLE IF NOT EXISTS plant_received (week TEXT NOT NULL, code TEXT NOT NULL, received TEXT, by_user TEXT, at TEXT, PRIMARY KEY (week, code))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS dispatch_assign (id INTEGER PRIMARY KEY AUTOINCREMENT, week TEXT NOT NULL, item TEXT NOT NULL, line TEXT NOT NULL, qty REAL NOT NULL, by_user TEXT, at TEXT)'),
  ]);
  for (const sql of ['ALTER TABLE uploads ADD COLUMN mode TEXT', 'ALTER TABLE dispatch ADD COLUMN first_at TEXT', 'ALTER TABLE plan ADD COLUMN src_user TEXT', 'ALTER TABLE plan ADD COLUMN src_at TEXT', 'ALTER TABLE users ADD COLUMN plant TEXT']) {
    try { await env.DB.prepare(sql).run(); } catch { /* already there */ }
  }
  await env.DB.prepare('UPDATE dispatch SET first_at = uploaded_at WHERE first_at IS NULL').run();
  const missing = await env.DB.prepare('SELECT DISTINCT date FROM plan WHERE week IS NULL').all<{ date: string | null }>();
  if (missing.results.length) {
    const stmts = missing.results.map((r) => r.date === null
      ? env.DB.prepare('UPDATE plan SET week = ? WHERE week IS NULL AND date IS NULL').bind(thisWeek())
      : env.DB.prepare('UPDATE plan SET week = ? WHERE week IS NULL AND date = ?').bind(weekId(r.date) || thisWeek(), r.date));
    await env.DB.batch(stmts);
  }
  await env.DB.prepare(`UPDATE line_status SET key = (SELECT p.week FROM plan p WHERE p.key = line_status.key LIMIT 1) || '#' || key
    WHERE instr(key, '#') = 0 AND EXISTS (SELECT 1 FROM plan p WHERE p.key = line_status.key)
    AND NOT EXISTS (SELECT 1 FROM line_status l2 WHERE l2.key = (SELECT p.week FROM plan p WHERE p.key = line_status.key LIMIT 1) || '#' || line_status.key)`).run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL)').run();
  await env.DB.batch(PICK_SCHEMA.map((q) => env.DB.prepare(q)));
  try { await env.DB.prepare('ALTER TABLE pick_req ADD COLUMN match TEXT').run(); } catch { /* already there */ }
  // PO: ZINR Purchasing Document = Korber Po Number
  for (const sql of ['ALTER TABLE zinr ADD COLUMN po TEXT', 'ALTER TABLE korber ADD COLUMN po TEXT']) { try { await env.DB.prepare(sql).run(); } catch { /* already there */ } }
  // per-user plans: owner = who uploaded / added the line (edits by others do not change it); pick type and "closed short"
  for (const sql of ['ALTER TABLE plan ADD COLUMN owner TEXT', "ALTER TABLE pick_req ADD COLUMN kind TEXT DEFAULT 'normal'", 'ALTER TABLE pick_req ADD COLUMN closed INTEGER DEFAULT 0', 'ALTER TABLE pick_req ADD COLUMN short REAL']) {
    try { await env.DB.prepare(sql).run(); } catch { /* already there */ }
  }
  await env.DB.batch([
    // the first admin (users live in the main database: a MAS Kreeda database has no users table)
    env.DB.prepare(`UPDATE plan SET owner = COALESCE(src_user, ${env.MAIN && env.MAIN !== env.DB ? "'admin'" : "(SELECT username FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1)"}, 'admin') WHERE owner IS NULL`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS plan_owner_week ON plan(owner, week)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS pick_req_user_day ON pick_req(by_user, day)'),
    // cancelled picks are deleted now: drop the ones kept before
    env.DB.prepare('DELETE FROM picks WHERE cancelled_at IS NOT NULL OR req_id IN (SELECT id FROM pick_req WHERE cancelled_at IS NOT NULL)'),
    env.DB.prepare('DELETE FROM pick_req WHERE cancelled_at IS NOT NULL'),
    env.DB.prepare("DELETE FROM config WHERE k IN ('c_counts', 'c_pick_counts', 'c_weeks') OR k LIKE 'c_weeks:%'"),
  ]);
  // week plans and day plans are separate plans (dashboards, uploads, status)
  try { await env.DB.prepare("ALTER TABLE plan ADD COLUMN plan_type TEXT DEFAULT 'week'").run(); } catch { /* already there */ }
  await env.DB.batch([
    env.DB.prepare("UPDATE plan SET plan_type = 'week' WHERE plan_type IS NULL"),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS plan_type_week ON plan(plan_type, week, owner)'),
    env.DB.prepare("DELETE FROM config WHERE k IN ('c_counts', 'c_pick_counts', 'c_weeks') OR k LIKE 'c_weeks:%'"),
  ]);
  // the Head role: the users table of older installs only allows admin / editor / viewer — rebuilt with the same rows
  const usersSql = (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").first<{ sql: string }>())?.sql || '';
  if (/CHECK\s*\(\s*role\s+IN/i.test(usersSql) && !/'head'/.test(usersSql)) {
    try { await env.DB.prepare('ALTER TABLE users ADD COLUMN plant TEXT').run(); } catch { /* already there */ }
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS users_v2 (username TEXT PRIMARY KEY, pass_hash TEXT NOT NULL, salt TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin','head','editor','viewer')), created_at TEXT NOT NULL, plant TEXT, divs TEXT DEFAULT 'active')`),
      env.DB.prepare('INSERT OR REPLACE INTO users_v2 (username, pass_hash, salt, role, created_at, plant, divs) SELECT username, pass_hash, salt, role, created_at, plant, divs FROM users'),
      env.DB.prepare('DROP TABLE users'),
      env.DB.prepare('ALTER TABLE users_v2 RENAME TO users'),
    ]);
  }
  // the number inside a pallet / barcode (CP000008089565 = COMPCP000008089565 = RCP000008089565A = CP8089565-TL06)
  try { await env.DB.prepare('ALTER TABLE korber ADD COLUMN pcore TEXT').run(); } catch { /* already there */ }
  const noCore = (await env.DB.prepare('SELECT pallet FROM korber WHERE pcore IS NULL').all<{ pallet: string }>()).results;
  const cores = noCore.map((r) => ({ p: r.pallet, c: palletCore(r.pallet) })).filter((x) => x.c);
  for (let i = 0; i < cores.length; i += 2000) {
    await env.DB.prepare(`UPDATE korber SET pcore = (SELECT json_extract(value, '$.c') FROM json_each(?1) WHERE json_extract(value, '$.p') = korber.pallet)
      WHERE pallet IN (SELECT json_extract(value, '$.p') FROM json_each(?1))`).bind(JSON.stringify(cores.slice(i, i + 2000))).run();
  }
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS korber_pcore ON korber(pcore)').run();
  // v19: a week plan line's status is per date ("<week>#key@<date>"); the old shared "<week>#key" is copied to each of its lines
  await env.DB.prepare(`INSERT OR IGNORE INTO line_status (key, status, comment, vehicle, qi_note, updated_by, updated_at)
    SELECT DISTINCT p.week || '#' || p.key || '@' || COALESCE(p.date, ''), ls.status, ls.comment, ls.vehicle, ls.qi_note, ls.updated_by, ls.updated_at
    FROM plan p JOIN line_status ls ON ls.key = p.week || '#' || p.key WHERE COALESCE(p.plan_type, 'week') = 'week'`).run();
  // v20: a day plan comes in rounds per plant — Pick 1, Pick 2 … The round is the plan's period ("week" column):
  // "<day>~<plant>~<n>". Older day plans become Pick 1 of their plant; their picks and statuses move with them.
  const RID = `p.date || '~' || COALESCE(NULLIF(upper(trim(p.plant)), ''), '-') || '~1'`;
  const OLD = "p.plan_type = 'day' AND instr(p.week, '~') = 0";
  await env.DB.batch([
    ...['picks', 'pick_req'].map((t) => env.DB.prepare(`UPDATE ${t} SET week = (SELECT ${RID} FROM plan p WHERE ${OLD} AND p.week = ${t}.week AND p.key || '|' || COALESCE(p.date, '') = ${t}.line LIMIT 1)
      WHERE EXISTS (SELECT 1 FROM plan p WHERE ${OLD} AND p.week = ${t}.week AND p.key || '|' || COALESCE(p.date, '') = ${t}.line)
        AND NOT EXISTS (SELECT 1 FROM plan w WHERE COALESCE(w.plan_type, 'week') = 'week' AND w.week = ${t}.week AND w.key || '|' || COALESCE(w.date, '') = ${t}.line)`)),
    env.DB.prepare(`INSERT OR IGNORE INTO line_status (key, status, comment, vehicle, qi_note, updated_by, updated_at)
      SELECT ${RID} || '#' || p.key, ls.status, ls.comment, ls.vehicle, ls.qi_note, ls.updated_by, ls.updated_at
      FROM plan p JOIN line_status ls ON ls.key = p.date || '#' || p.key WHERE ${OLD}`),
    env.DB.prepare(`UPDATE plan SET week = date || '~' || COALESCE(NULLIF(upper(trim(plant)), ''), '-') || '~1' WHERE plan_type = 'day' AND instr(week, '~') = 0 AND date IS NOT NULL`),
    env.DB.prepare("DELETE FROM config WHERE k IN ('c_counts', 'c_pick_counts', 'c_weeks') OR k LIKE 'c_weeks:%'"),
  ]);
  // v21: Pick Hold — a line on hold is not picked until the hold is released (reason, who, when)
  for (const c of ['hold TEXT', 'hold_by TEXT', 'hold_at TEXT']) { try { await env.DB.prepare(`ALTER TABLE line_status ADD COLUMN ${c}`).run(); } catch { /* already there */ } }
  // v22: a day is created, then its Picks; every Pick has its own reports (ZMMBE, ZINR, ZCOMENT VIEW, Korber) — rid = the Pick.
  // Rows uploaded before (rid '') are the shared reports, used by a Pick that has none of its own. The pick history stays one master.
  for (const t of ['stock', 'zinr', 'zcoment', 'korber', 'uploads']) { try { await env.DB.prepare(`ALTER TABLE ${t} ADD COLUMN rid TEXT NOT NULL DEFAULT ''`).run(); } catch { /* already there */ } }
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS plan_day (day TEXT PRIMARY KEY, created_by TEXT, created_at TEXT)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS pick_round (rid TEXT PRIMARY KEY, day TEXT NOT NULL, plant TEXT, round INTEGER NOT NULL, created_by TEXT, created_at TEXT, note TEXT)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS pick_round_day ON pick_round(day, plant, round)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS stock_rid ON stock(rid, src, key)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS zinr_rid ON zinr(rid, so, li, material)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS zinr_rid_lot ON zinr(rid, lot)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS zcoment_rid ON zcoment(rid, lot)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS zcoment_rid_bc ON zcoment(rid, barcode)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS korber_rid ON korber(rid, pallet)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS korber_rid_item ON korber(rid, item, lot)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS korber_rid_core ON korber(rid, pcore)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS uploads_rid ON uploads(rid, src)'),
    // the days and Picks that already have a plan
    env.DB.prepare(`INSERT OR IGNORE INTO pick_round (rid, day, plant, round, created_by, created_at)
      SELECT week, MIN(date), NULLIF(substr(week, 12, instr(substr(week, 12), '~') - 1), '-'), CAST(substr(week, 12 + instr(substr(week, 12), '~')) AS INTEGER), MIN(src_user), MIN(src_at)
      FROM plan WHERE plan_type = 'day' AND instr(week, '~') > 0 GROUP BY week`),
    env.DB.prepare("INSERT OR IGNORE INTO plan_day (day, created_by, created_at) SELECT DISTINCT day, created_by, created_at FROM pick_round"),
  ]);
  // v33: Korber Fifo Date (yyyy-mm-dd) — rolls chosen by hand are listed oldest first; the rolls uploaded before get it from their raw row
  try { await env.DB.prepare('ALTER TABLE korber ADD COLUMN fifo TEXT').run(); } catch { /* already there */ }
  try {
    const kh = (await env.DB.prepare("SELECT v FROM config WHERE k = 'korber_header'").first<{ v: string }>())?.v;
    const fi = kh ? (JSON.parse(kh) as unknown[]).findIndex((h) => String(h ?? '').trim().toLowerCase().replace(/\s+/g, ' ') === 'fifo date') : -1;
    if (fi >= 0) {
      const v = `trim(CAST(json_extract(raw, '$[${fi}]') AS TEXT))`;
      await env.DB.prepare(`UPDATE korber SET fifo = CASE
          WHEN ${v} GLOB '[0-9][0-9]/[0-9][0-9]/[0-9][0-9][0-9][0-9]*' THEN substr(${v}, 7, 4) || '-' || substr(${v}, 4, 2) || '-' || substr(${v}, 1, 2)
          WHEN ${v} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' THEN substr(${v}, 1, 10)
          WHEN ${v} GLOB '[0-9][0-9][0-9][0-9][0-9]*' AND CAST(${v} AS REAL) BETWEEN 20000 AND 80000 THEN date(julianday('1899-12-30') + CAST(${v} AS REAL))
          ELSE NULL END
        WHERE fifo IS NULL AND json_valid(raw) AND json_type(raw) = 'array'`).run();
      // 01/01/1900 = no date in Korber
      await env.DB.prepare("UPDATE korber SET fifo = NULL WHERE fifo < '2000'").run();
    }
  } catch { /* no Korber yet */ }
  // v32: Korber Wh Id (Settings → blocked Wh Id + Location Id); the rolls uploaded before get it from their raw row
  try { await env.DB.prepare('ALTER TABLE korber ADD COLUMN wh TEXT').run(); } catch { /* already there */ }
  try {
    const kh = (await env.DB.prepare("SELECT v FROM config WHERE k = 'korber_header'").first<{ v: string }>())?.v;
    const wi = kh ? (JSON.parse(kh) as unknown[]).findIndex((h) => String(h ?? '').trim().toLowerCase().replace(/\s+/g, ' ') === 'wh id') : -1;
    if (wi >= 0) await env.DB.prepare(`UPDATE korber SET wh = upper(trim(CAST(json_extract(raw, '$[${wi}]') AS TEXT))) WHERE wh IS NULL AND json_valid(raw) AND json_type(raw) = 'array'`).run();
  } catch { /* no Korber yet */ }
  // v30: SAP ZMM_TRR (transfer requests) per Pick — the plan report's TRANSFER NOTE; the plan file's own DATE of a Pick's line
  try { await env.DB.prepare('ALTER TABLE plan ADD COLUMN plan_date TEXT').run(); } catch { /* already there */ }
  // "Already sent": the ZMMBE rows at the plant storage locations, per Pick (stock's own src list cannot hold them)
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS stock_sent (src TEXT, key TEXT, plant TEXT, sloc TEXT, so_plant TEXT, so TEXT, li TEXT, material TEXT, batch TEXT, style TEXT,
      ur REAL, qi REAL, block REAL, assigned REAL, total REAL, plant_link TEXT, rid TEXT NOT NULL DEFAULT '')`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS stock_sent_key ON stock_sent(key)'),
  ]);
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS ztrr (tn TEXT, tn_date TEXT, to_so TEXT, to_li TEXT, material TEXT, to_plant TEXT, from_so TEXT, from_li TEXT,
      batch TEXT, qty REAL, approved REAL, tqty REAL, status TEXT, raw TEXT, rid TEXT NOT NULL DEFAULT '', rep TEXT)`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS ztrr_key ON ztrr(to_so, to_li, material)'),
  ]);
  // v29: a pick saved by "Pick all matched" (auto = 1)
  try { await env.DB.prepare('ALTER TABLE pick_req ADD COLUMN auto INTEGER DEFAULT 0').run(); } catch { /* already there */ }
  // v28: ZROLLMGT roll number core (CP000008064260 = COMPCP000008064260 …) to find its Korber pallet; Status (UR) is checked
  try { await env.DB.prepare('ALTER TABLE zroll ADD COLUMN pcore TEXT').run(); } catch { /* already there */ }
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS zroll_pcore ON zroll(pcore)').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS zroll_batch ON zroll(batch)').run();
  // v27: UR never holds QI stock: UR = Total − QI − Block − Assigned (the rows saved before counted QI as UR)
  await env.DB.batch([
    env.DB.prepare('UPDATE stock SET ur = MAX(0, ROUND(total - COALESCE(qi, 0) - COALESCE(block, 0) - COALESCE(assigned, 0), 3)) WHERE COALESCE(qi, 0) > 0 AND total IS NOT NULL AND ur > MAX(0, ROUND(total - COALESCE(qi, 0) - COALESCE(block, 0) - COALESCE(assigned, 0), 3))'),
    env.DB.prepare("DELETE FROM config WHERE k IN ('c_counts', 'c_pick_counts', 'c_weeks') OR k LIKE 'c_weeks:%' OR k LIKE 'c_counts:%' OR k LIKE 'c_pick_counts:%'"),
  ]);
  // v26: SAP ZROLLMGT (roll management): a roll is picked only when its Barcode Number is there at StorageBin EXPO-FIX
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS zroll (barcode TEXT NOT NULL, bin TEXT, material TEXT, batch TEXT, qty REAL, uom TEXT, sloc TEXT, plant TEXT,
      so TEXT, li TEXT, status TEXT, raw TEXT, rid TEXT NOT NULL DEFAULT '')`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS zroll_barcode ON zroll(barcode)'),
  ]);
  // v25: balance follow-up — a line picked short is followed until its balance is picked (a line added for it: follow_of = the
  // original line, "week|key|date"); a balance closed by hand
  try { await env.DB.prepare('ALTER TABLE plan ADD COLUMN follow_of TEXT').run(); } catch { /* already there */ }
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS follow_close (ref TEXT PRIMARY KEY, note TEXT, by_user TEXT, at TEXT)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS plan_follow ON plan(follow_of)'),
  ]);
  // v24: the ZMMBE row's plant (Settings → ZMMBE plants: Plant + SO Plant → plant)
  try { await env.DB.prepare('ALTER TABLE stock ADD COLUMN plant_link TEXT').run(); } catch { /* already there */ }
  // v23: Korber Pick Id (0 = pickable); rejected rolls (a picked roll taken back for a problem, and its replacement)
  try { await env.DB.prepare("ALTER TABLE korber ADD COLUMN pick_id TEXT NOT NULL DEFAULT '0'").run(); } catch { /* already there */ }
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS pick_reject (id INTEGER PRIMARY KEY AUTOINCREMENT, pick_id INTEGER, req_id INTEGER, day TEXT, week TEXT, line TEXT, so TEXT, li TEXT, item TEXT,
      pallet TEXT, qty REAL, roll_qty REAL, lot TEXT, insp_lot TEXT, batch TEXT, shade TEXT, reason TEXT, by_user TEXT, at TEXT, korber TEXT,
      replaced_by TEXT, replaced_qty REAL, replaced_pick INTEGER, replaced_user TEXT, replaced_at TEXT)`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS pick_reject_pallet ON pick_reject(pallet)'),
  ]);
  // v34: the uploaded Excel files as they were (base64 in parts) — downloaded again exactly the same
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS upload_file (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, mime TEXT, size INTEGER, sha TEXT,
      srcs TEXT, rid TEXT, uploaded_by TEXT, uploaded_at TEXT, parts INTEGER, complete INTEGER DEFAULT 0)`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS upload_file_at ON upload_file(complete, uploaded_at)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS upload_file_part (file_id INTEGER NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (file_id, n))'),
  ]);
  // v35 (v142): indexes on the columns the pick matching looks up by (Material + Batch, Vendor Batch, Barcode, Lot, Pallet,
  // Item) with the Pick (rid) last — a lookup reads only the rows it needs, not a whole report table of every Pick
  await env.DB.batch([
    env.DB.prepare('CREATE INDEX IF NOT EXISTS zinr_mat_batch ON zinr(material, batch, rid)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS zinr_mat_vb ON zinr(material, upper(vendor_batch), rid)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS zinr_sol_rid ON zinr(so, li, material, rid)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS zcoment_bc_rid ON zcoment(barcode, rid)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS zcoment_lot_rid ON zcoment(lot, rid)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS zcoment_mat_vb ON zcoment(material, upper(vendor_batch), rid)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS zroll_bc_rid ON zroll(barcode, rid)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS zroll_batch_rid ON zroll(batch, rid)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS zroll_pcore_rid ON zroll(pcore, rid)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS korber_pallet_rid ON korber(pallet, rid)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS korber_item_rid ON korber(item, rid)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS stock_mat_batch ON stock(src, material, batch, rid)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS zinr_rid_mat ON zinr(rid, material, batch)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS zroll_rid_bc ON zroll(rid, barcode)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS zroll_rid_batch ON zroll(rid, batch)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS stock_sent_rid ON stock_sent(rid, key)'),
  ]);
  // v36 (v143): the ZMMBE Material Description (INTERLINING / FUSIBLE: picked from Korber without ZINR, ZCOMENT VIEW, ZROLLMGT)
  for (const t of ['stock', 'stock_sent']) { try { await env.DB.prepare(`ALTER TABLE ${t} ADD COLUMN descr TEXT`).run(); } catch { /* already there */ } }
  // v37 (v154): ZINR by lot (which Materials list a roll through its ZCOMENT VIEW lot — for the kept results)
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS zinr_lot_rid ON zinr(lot, rid)').run(); } catch { /* */ }
  // v38 (v162) + v39 (v163: zcoment.tn — v163 added it under v38, so a database already at v38 missed it): TRANSFER NOTE — the ZROLLMGT comment's "TN#<Transfer Request Number>" of each roll (|1768292|…), and a
  // pick's TRANSFER NOTE (JSON: the ZMM_TRR / ZROLLMGT details for the packing list)
  for (const sql of ['ALTER TABLE zroll ADD COLUMN tn TEXT', 'ALTER TABLE picks ADD COLUMN tn TEXT', 'ALTER TABLE zcoment ADD COLUMN tn TEXT']) { try { await env.DB.prepare(sql).run(); } catch { /* already there */ } }
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS zroll_tn ON zroll(tn, rid)').run(); } catch { /* */ }
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS picks_tn ON picks(tn)').run(); } catch { /* */ }
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS ztrr_tn ON ztrr(tn, rid)').run(); } catch { /* */ }
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS zcoment_tn ON zcoment(tn, rid)').run(); } catch { /* */ }
  try {
    // the ZROLLMGT rows already uploaded: their TN# from the comments kept in raw
    // (in pages by rowid: all of them in one read can go over D1's 32 MiB)
    const upd: D1PreparedStatement[] = [];
    for (let after = -1; ;) {
    const old = (await env.DB.prepare("SELECT rowid id, raw FROM zroll WHERE tn IS NULL AND raw LIKE '%TN#%' AND rowid > ? ORDER BY rowid LIMIT 2500").bind(after).all<{ id: number; raw: string }>()).results;
    for (const r of old) { let o: Record<string, unknown> = {}; try { o = JSON.parse(r.raw); } catch { /* */ } const t = tnTags(Object.keys(o), Object.values(o)); if (t) upd.push(env.DB.prepare('UPDATE zroll SET tn = ? WHERE rowid = ?').bind(t, r.id)); }
    if (old.length < 2500) break;
    after = old[old.length - 1].id;
    }
    for (let i = 0; i < upd.length; i += 50) await env.DB.batch(upd.slice(i, i + 50));
  } catch { /* */ }
  // v40 (v173): ZMM_TRR From SO Report No — its TRANSFER NOTE rolls are the ZROLLMGT rows with that QM Comment 1
  try { await env.DB.prepare('ALTER TABLE ztrr ADD COLUMN rep TEXT').run(); } catch { /* already there */ }
  // v41 (v189): ZINSR Material Document and every ZROLLMGT row's Mat. Doc — a roll's inspection lot without ZCMNTVIEW
  try { await env.DB.prepare('ALTER TABLE zinr ADD COLUMN mat_doc TEXT').run(); } catch { /* already there */ }
  for (const q of ["CREATE TABLE IF NOT EXISTS zroll_doc (barcode TEXT NOT NULL, material TEXT, batch TEXT, vendor_batch TEXT, mat_doc TEXT, vendor_roll TEXT, roll_no TEXT, shade TEXT, rid TEXT NOT NULL DEFAULT '')",
    'CREATE INDEX IF NOT EXISTS zinr_doc ON zinr(mat_doc)', 'CREATE INDEX IF NOT EXISTS zroll_doc_doc ON zroll_doc(mat_doc)', 'CREATE INDEX IF NOT EXISTS zroll_doc_rid ON zroll_doc(rid)',
    'CREATE INDEX IF NOT EXISTS zinr_doc_rid ON zinr(mat_doc, rid)', 'CREATE INDEX IF NOT EXISTS zroll_doc_rid_doc ON zroll_doc(rid, mat_doc)']) {
    try { await env.DB.prepare(q).run(); } catch { /* already there */ }
  }
  // schema 45: Pick IDs
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS pick_uid (rid TEXT PRIMARY KEY, uid TEXT NOT NULL UNIQUE, n INTEGER NOT NULL, created_at TEXT)'),
  ]);
  // schema 44: pallets picked outside the system, data API keys
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS pallet_used (id INTEGER PRIMARY KEY AUTOINCREMENT, batch TEXT NOT NULL, pallet TEXT NOT NULL, item TEXT, lot TEXT, qty REAL NOT NULL, file_name TEXT, by_user TEXT, at TEXT NOT NULL)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS pallet_used_pallet ON pallet_used(pallet)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS pallet_used_batch ON pallet_used(batch)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS api_key (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, prefix TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, created_by TEXT, created_at TEXT, last_used_at TEXT, uses INTEGER DEFAULT 0, revoked_at TEXT)'),
  ]);
  // schema 43: JOB ID, Pick all matched runs, first UR, balances completed by hand
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS pick_job (rid TEXT PRIMARY KEY, job_id TEXT, by_user TEXT, at TEXT)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS inbox_mail (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, msg_id TEXT UNIQUE, thread_id TEXT, from_addr TEXT, subject TEXT, status TEXT NOT NULL DEFAULT \'new\', rid TEXT, note TEXT, pl_token TEXT, reply_at TEXT, by_user TEXT, upd_at TEXT)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS inbox_file (id INTEGER PRIMARY KEY AUTOINCREMENT, mail_id INTEGER NOT NULL, name TEXT, mime TEXT, size INTEGER, parts INTEGER NOT NULL, kind TEXT)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS inbox_part (file_id INTEGER NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (file_id, n))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS notify (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, by_user TEXT, kind TEXT NOT NULL, title TEXT NOT NULL, detail TEXT, rid TEXT)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS notify_read (username TEXT PRIMARY KEY, last_id INTEGER NOT NULL DEFAULT 0, at TEXT)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS pick_run (rid TEXT NOT NULL, n INTEGER NOT NULL, started_at TEXT NOT NULL, by_user TEXT, PRIMARY KEY (rid, n))'),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS ur_base (rid TEXT NOT NULL, key TEXT NOT NULL, date TEXT NOT NULL DEFAULT '', qty REAL, ur REAL, qi REAL, block REAL, at TEXT, PRIMARY KEY (rid, key, date))`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS bal_close (rid TEXT NOT NULL, key TEXT NOT NULL, date TEXT NOT NULL DEFAULT '', plant TEXT, cat TEXT NOT NULL, qty REAL NOT NULL, by_user TEXT, at TEXT, PRIMARY KEY (rid, key, date))`),
  ]);
  // schema 53 (v281): ZMM_TRR To SO Report No ("TN#1768021") — with From SO Report No it finds the TN's rolls in RE Comment 1
  try { await env.DB.prepare('ALTER TABLE ztrr ADD COLUMN to_rep TEXT').run(); } catch { /* already there */ }
  // schema 52 (v256): OpenRouter taken out (v255) — its settings and a saved key are removed
  await env.DB.prepare("DELETE FROM config WHERE k IN ('ai_provider', 'ai_or_model', 'ai_or_private', 'c_ai_or_key')").run();
  // schema 51 (v254): a Korber roll chosen by hand (a Swatch Cutting Roll on the Packing List)
  try { await env.DB.prepare('ALTER TABLE picks ADD COLUMN hand INTEGER').run(); } catch { /* already there */ }
  // schema 50 (v252): Pick learning — every manual pick with the rolls the pick window offered (to learn how people choose)
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS learn_event (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, by_user TEXT, week TEXT, line TEXT, kind TEXT, fv INTEGER, left_qty REAL, chosen TEXT, cands TEXT)').run();
  // schema 49 (v248): Sending Confirmation — the mail confirming what goes to a plant on a day, kept with its files
  await env.DB.batch([env.DB.prepare('CREATE TABLE IF NOT EXISTS send_conf (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, by_user TEXT, plant TEXT NOT NULL, day TEXT NOT NULL, title TEXT, note TEXT)'), env.DB.prepare('CREATE TABLE IF NOT EXISTS send_file (id INTEGER PRIMARY KEY AUTOINCREMENT, conf_id INTEGER NOT NULL, name TEXT NOT NULL, mime TEXT, size INTEGER, parts INTEGER NOT NULL DEFAULT 0)'), env.DB.prepare('CREATE TABLE IF NOT EXISTS send_part (file_id INTEGER NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (file_id, n))'), env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_send_conf_day ON send_conf (day, plant)')]);
  // schema 48 (v235): Email auto — the mail's choices (system, plant, day, Normal / Offsite, cut roll tally) and its questions
  try { await env.DB.prepare('ALTER TABLE inbox_mail ADD COLUMN opts TEXT').run(); } catch { /* already there */ }
  await env.DB.prepare("INSERT INTO config (k, v) VALUES ('schema_v', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(SCHEMA_V).run();
  schemaDone.add(dk);
}

/** A day plan round (Pick 1, 2 … of a plant on a day) is kept as the plan's period: "<day>~<plant>~<n>". */
/**
 * Which upload of each report a Pick reads: its own (rid = the Pick) when it has one, else the shared one (rid '', the
 * reports uploaded before Picks had their own, or for a Pick still without that report). Week plans read the shared ones.
 */
type ReportTable = 'stock' | 'zinr' | 'zcoment' | 'korber' | 'zroll' | 'ztrr' | 'stock_sent';
type Scope = Record<ReportTable, string>;
const SHARED: Scope = { stock: '', zinr: '', zcoment: '', korber: '', zroll: '', ztrr: '', stock_sent: '' };
/** a scope of its own reports: a Pick (day plan round), a week plan (2026-W43) or one plant of a week plan (2026-W43@ASIALLINE) */
const scopeRid = (x: unknown) => (parseRound(x) || /^\d{4}-W\d{2}(@[A-Z0-9][A-Z0-9._&-]*)?$/i.test(String(x ?? '')) ? String(x) : '');
/** the reports a plan line reads: a week plan line → its week + plant (each plant of a week has its own reports); a Pick → the Pick */
const weekPlantRid = (week: unknown, plant: unknown) => {
  const w = String(week ?? ''), p = String(plant ?? '').trim().toUpperCase().replace(/\s+/g, '');
  return /^\d{4}-W\d{2}$/.test(w) && p ? `${w}@${p}` : w;
};
/**
 * v158: one Korber Inventory for every Pick ("All Picks", rid 'ALL'): uploaded once, read by every Pick (and the shared view)
 * for 24 hours from its upload — unless a Pick has its own Korber uploaded after it. After 24 hours it expires: its rows are
 * deleted and the Picks go back to their own (or the shared) Korber. Checked at most once a minute per system.
 */
const ALL_RID = 'ALL';
const KORBER_TTL = 24 * 3600e3;
const allKorber = new Map<string, { at: string | null; checked: number }>();
async function allKorberAt(env: Env): Promise<string | null> {
  const dk = env.DIV || 'active';
  const c = allKorber.get(dk);
  if (c && Date.now() - c.checked < 30e3) return c.at && Date.now() - Date.parse(c.at) < KORBER_TTL ? c.at : null;
  let at: string | null = null;
  try { at = (await env.DB.prepare("SELECT MAX(uploaded_at) at FROM uploads WHERE rid = 'ALL' AND src = 'korber'").first<{ at: string | null }>())?.at ?? null; } catch { /* */ }
  allKorber.set(dk, { at, checked: Date.now() });
  if (at && Date.now() - Date.parse(at) >= KORBER_TTL) {
    // expired: its rows go (the Picks read their own / the shared Korber again) — every kept result is worked out again
    try {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM korber WHERE rid = 'ALL'"),
        env.DB.prepare("DELETE FROM uploads WHERE rid = 'ALL' AND src = 'korber'"),
        env.DB.prepare("DELETE FROM upload_file_part WHERE file_id IN (SELECT id FROM upload_file WHERE rid = 'ALL')"),
        env.DB.prepare("DELETE FROM upload_file WHERE rid = 'ALL'"),
        env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), 'system', 'upload', `Korber Inventory for all Picks expired (uploaded ${at}) — removed`),
      ]);
      allKorber.set(dk, { at: null, checked: Date.now() });
      await broadcast(env, { type: 'data', src: 'korber', by: 'system', rows: 0 });
    } catch { /* tried again later */ }
    return null;
  }
  return at;
}
async function scopeOf(env: Env, rid: unknown): Promise<Scope> {
  const allAt = await allKorberAt(env);
  if (!scopeRid(rid)) return allAt ? { ...SHARED, korber: ALL_RID } : SHARED;
  const ups = (await env.DB.prepare('SELECT src, MAX(uploaded_at) at FROM uploads WHERE rid = ? GROUP BY src').bind(String(rid)).all<{ src: string; at: string }>()).results;
  const own = new Set(ups.map((x) => x.src));
  const r = String(rid);
  // v194: the rows worked out from this Pick's ZROLLMGT / ZINSR (Mat. Doc) are this Pick's ZCOMENT rows
  if (!own.has('zcoment') && (own.has('zroll') || own.has('zinr')) && (await env.DB.prepare("SELECT 1 FROM zcoment WHERE rid = ? AND accept = 'ZROLLMGT' LIMIT 1").bind(r).first())) own.add('zcoment');
  // the Korber: the Pick's own when it was uploaded after the All-Picks one, else the All-Picks one (while it lives)
  const ownK = ups.find((x) => x.src === 'korber')?.at ?? null;
  const korber = allAt && (!ownK || allAt >= ownK) ? ALL_RID : ownK ? r : '';
  return { stock: own.has('zmmbe') ? r : '', stock_sent: own.has('zmmbe') ? r : '', zinr: own.has('zinr') ? r : '', zcoment: own.has('zcoment') ? r : '', korber, zroll: own.has('zroll') ? r : '', ztrr: own.has('ztrr') ? r : '' };
}
const SQL_WORDS = new Set(['WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CROSS', 'NATURAL', 'ON', 'USING', 'ORDER', 'GROUP', 'LIMIT', 'UNION', 'HAVING', 'WINDOW', 'EXCEPT', 'INTERSECT', 'AS', 'SET', 'VALUES']);
/** A read of korber / zinr / zcoment / stock → only the rows of the scope's upload (writes are not touched). */
function scopeSql(sql: string, sc: Scope) {
  if (!/^\s*(SELECT|WITH)\b/i.test(sql)) return sql;
  const exact = sql.includes('/*exact*/');
  return sql.replace(/\b(FROM|JOIN)\s+(korber|zinr|zcoment|zroll|ztrr|stock_sent|stock)\b(\s+(?:AS\s+)?([A-Za-z_]\w*))?/gi, (_m, kw: string, t: string, aliasPart?: string, alias?: string) => {
    const tb = t.toLowerCase() as ReportTable;
    // +rid: a filter only — the joins keep using the selective indexes (item / lot / SO / pallet). An index lookup on rid
    // (nearly every row has the same rid) makes SQLite cross whole tables: 100 s instead of 1 ms.
    // v142: a query marked /*exact*/ looks the Pick up by its rid index too (rid-first indexes made for it) — it reads only
    // this Pick's rows; the others keep +rid (a filter only)
    const sub = `(SELECT * FROM ${tb} WHERE ${exact ? '' : '+'}rid = '${sc[tb].replace(/'/g, "''")}')`;
    if (alias && !SQL_WORDS.has(alias.toUpperCase())) return `${kw} ${sub} ${alias}`;
    return `${kw} ${sub} AS ${tb}${aliasPart ?? ''}`;
  });
}
/** The same Env, its reads of the four report tables limited to a Pick's reports. */
function scopedEnv(env: Env, sc: Scope): Env {
  const db = env.DB;
  const DB = new Proxy(db, { get(target, prop) {
    if (prop === 'prepare') return (sql: string) => target.prepare(scopeSql(sql, sc));
    const v = Reflect.get(target, prop);
    return typeof v === 'function' ? v.bind(target) : v;
  } });
  return { ...env, DB } as Env;
}
async function envFor(env: Env, rid: unknown) { return scopedEnv(env, await scopeOf(env, rid)); }

/** "W47" for a week, "2026-10-20 C064 Pick 2" for a day plan round */
const periodLabel = (w: unknown) => { const r = parseRound(w); return r ? `${r.day} ${r.plant ?? ''} Pick ${r.round}`.replace(/\s+/g, ' ') : /W\d{2}$/.test(String(w)) ? 'W' + String(w).slice(-2) : String(w ?? ''); };
const roundId = (day: string, plant: string | null | undefined, n: number) => `${day}~${(plant || '').trim().toUpperCase() || '-'}~${n}`;
function parseRound(w: unknown): { day: string; plant: string | null; round: number } | null {
  const m = /^(\d{4}-\d{2}-\d{2})~([^~]*)~(\d+)$/.exec(String(w ?? ''));
  return m ? { day: m[1], plant: m[2] === '-' ? null : m[2], round: Number(m[3]) } : null;
}

function corsHeaders(env: Env, req: Request): Record<string, string> {
  const origin = req.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean);
  const allow = allowed.includes('*') ? '*' : allowed.includes(origin) ? origin : allowed[0] || '';
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Div,X-API-Key',
    'Access-Control-Max-Age': '86400',
    // v126: the website reads the data meter of each answer (rows read / written, queries) for the live data counter
    'Access-Control-Expose-Headers': 'x-d1-rows-read,x-d1-rows-written,x-d1-queries',
    Vary: 'Origin',
  };
}
class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

async function requireUser(env: Env, req: Request, min: Role = 'viewer'): Promise<Session> {
  const h = req.headers.get('Authorization') || '';
  const s = await verifyToken(env, h.startsWith('Bearer ') ? h.slice(7) : null);
  if (!s) throw new HttpError(401, 'Please sign in again.');
  const rank: Record<Role, number> = { viewer: 0, editor: 1, head: 2, admin: 3 };
  if (rank[s.role] < rank[min]) throw new HttpError(403, `This needs ${min} access.`);
  return s;
}
const portalCache = new Map<string, { ok: boolean; at: number }>();
async function portalOk(env: Env, u: string): Promise<boolean> {
  const c = portalCache.get(u);
  if (c && Date.now() - c.at < 60e3) return c.ok;
  let ok = false;
  try { ok = Number((await udb(env).prepare('SELECT portal FROM users WHERE username = ?').bind(u).first<{ portal: number }>())?.portal ?? 0) === 1; } catch { ok = false; }
  portalCache.set(u, { ok, at: Date.now() });
  return ok;
}

async function broadcast(env: Env, msg: Record<string, unknown>) {
  // every change bumps "rev": open dashboards ask /api/changes (one row) and reload only when it moved
  // and drops the cached results the change affects: the week list (plan lines, their status) and the row counts (uploads)
  const src = String(msg.src ?? '');
  const drop = msg.type === 'status' || src === 'pick' ? ['c_weeks'] : ['plan', 'clear', 'zmmbe', 'kfc', 'pfc', 'plant', 'trr'].includes(src) ? ['c_weeks', 'c_counts', 'c_pick_counts']
    : ['zinr', 'zcoment', 'korber', 'zroll', 'ztrr'].includes(src) ? ['c_pick_counts'] : [];
  // v142: the kept pick candidates (cand_cache) — a pick changes only the lines of its Material(s) ("mrev:<item>"); every other
  // change (an upload, the plan, the settings …) all of them ("drev")
  let items = src === 'pick' && Array.isArray(msg.items) ? Array.from(new Set((msg.items as unknown[]).map((x) => normId(x)).filter(Boolean))) : null;
  // v147: the Korber item of each picked roll too (a roll can be picked for a line of another Material)
  if (items && Array.isArray(msg.pallets) && msg.pallets.length) {
    try {
      const ks = (await env.DB.prepare('SELECT DISTINCT item FROM korber WHERE pallet IN (SELECT value FROM json_each(?))').bind(JSON.stringify((msg.pallets as unknown[]).map((x) => up(x)))).all<{ item: string }>()).results;
      // and the Material of the ZINR lots whose ZCOMENT VIEW barcode is that roll (a line may list it through its Shade Report)
      const zs = (await env.DB.prepare('SELECT DISTINCT z.material item FROM zinr z WHERE z.lot IN (SELECT c.lot FROM zcoment c WHERE c.barcode IN (SELECT value FROM json_each(?)))').bind(JSON.stringify((msg.pallets as unknown[]).map((x) => up(x)))).all<{ item: string }>()).results;
      items = Array.from(new Set([...items, ...ks.map((x) => normId(x.item)), ...zs.map((x) => normId(x.item))].filter(Boolean)));
    } catch { items = null; } // not known: every kept result is worked out again
  } else if (items && !Array.isArray(msg.pallets)) items = null; // v147: no rolls named → every kept result goes (safe)
  // v147: a line status / hold, dispatch or a QI / Block release is not read by the kept results (pick candidates, Korber on
  // the shelf, report counts): only "rev" moves (open pages reload)
  const keepKept = msg.type === 'status' || src === 'dispatch' || src === 'release';
  const stamp = now();
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO config (k, v) VALUES ('rev', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(stamp),
      ...(keepKept ? [] : items && items.length
        ? items.map((it) => env.DB.prepare("INSERT INTO config (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind('c_mrev:' + it, stamp))
        : [env.DB.prepare("INSERT INTO config (k, v) VALUES ('c_drev', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(stamp)]),
      ...drop.map((d) => env.DB.prepare("DELETE FROM config WHERE k = ?1 OR k LIKE ?1 || ':%'").bind(d)),
    ]);
  } catch { /* config table is created on first sign-in */ }
  if (!env.HUB) return; // realtime hub not bound: clients check /api/changes when someone uses the page
  const stub = env.HUB.get(env.HUB.idFromName(hubName(env)));
  await stub.fetch('https://hub/broadcast', { method: 'POST', body: JSON.stringify({ ...msg, at: now() }) });
}
async function logActivity(env: Env, user: string, action: string, detail: string) {
  await env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), user, action, detail).run();
}

// ---------------------------------------------------------------- row mapping (uploads)

type Row = Record<string, unknown>;
/** Raised whenever the website needs a newer Worker. 5 = dispatch + letter SOs (E101697207). */
const API_VERSION = 188; // 10 = D1 with refresh-on-activity (/api/changes)

function mapPlan(rows: Row[], fallbackWeek: string) {
  const out: Row[] = [];
  rows.forEach((r, i) => {
    const so = normId(r.so), li = normId(r.li), item = normId(r.item);
    if (!so || !li || !item || !/^[A-Za-z]{0,4}\d/.test(so)) return;
    out.push({
      key: lineKey(so, li, item), so, li, item, date: normDate(r.date), week: weekId(normDate(r.date)) || fallbackWeek, qty: num(r.qty),
      plant: txt(r.plant), remarks: txt(r.remarks), row_no: i + 1,
      // optional columns carried from an existing pull plan sheet
      _status: txt(r.status), _comment: txt(r.comment), _qi_note: txt(r.qi_note), _vehicle: txt(r.vehicle),
    });
  });
  return out;
}
/** Identity of one stock row (one batch of one SO line in one storage location). */
const stockId = (r: Row) => [r.plant, r.sloc, r.so, r.li, r.material, r.batch].map((v) => String(v ?? '')).join('|');
function mapStock(src: string, rows: Row[]) {
  const out: Row[] = [];
  const seen = new Map<string, number>();
  for (const r of rows) {
    const so = normId(r.so), li = normId(r.li), mat = normId(r.material);
    if (!so || !li || !mat) continue; // SAP subtotal lines have no SO
    const qi = num(r.qi), block = num(r.block), assigned = num(r.assigned);
    const hasTotal = !(r.total === undefined || r.total === null || r.total === '');
    // UR = Total stock − SO QI stock − SO Blocked stock − Assigned Qty (Total = SO UR + SO QI + SO Blocked): QI and Block are
    // never UR (the SAP "Sales order UR Stock" column is not used when Total is there)
    // no Total column: SAP's "Sales order UR Stock" still holds the Assigned Qty — taken off, it is never picked
    const ur = hasTotal ? Math.max(0, Math.round((num(r.total) - qi - block - assigned) * 1000) / 1000) : Math.max(0, Math.round((num(r.ur) - assigned) * 1000) / 1000);
    out.push({
      src, key: lineKey(so, li, mat), plant: txt(r.plant), sloc: txt(normId(r.sloc)), so_plant: txt(r.so_plant), so, li,
      material: mat, batch: txt(normId(r.batch)), style: txt(r.style), descr: txt(r.descr), ur, qi, block, assigned,
      total: hasTotal ? num(r.total) : ur + qi + block,
    });
    // a fully identical row twice in the file (e.g. the same export pasted twice) counts once
    const o = out[out.length - 1];
    const id = [stockId(o), o.so_plant, o.style, o.ur, o.qi, o.block, o.assigned, o.total].map((v) => String(v ?? '')).join('|');
    if (seen.has(id)) out.pop(); else seen.set(id, out.length - 1);
  }
  return out;
}
function mapTrr(rows: Row[]) {
  const out: Row[] = [];
  for (const r of rows) {
    const so = normId(r.so), li = normId(r.li), mat = normId(r.material);
    if (!so || !li || !mat) continue;
    out.push({
      key: lineKey(so, li, mat), tn: txt(normId(r.tn)), tn_date: normDate(r.tn_date), created_by: txt(r.created_by), so, li, material: mat,
      from_plant: txt(r.from_plant), from_sloc: txt(normId(r.from_sloc)), to_plant: txt(r.to_plant), to_sloc: txt(normId(r.to_sloc)),
      qty: num(r.qty), reason: txt(r.reason),
    });
  }
  return out;
}

/** Insert rows with one bound JSON parameter per chunk (D1 allows only 100 bound values per statement). */
function jsonInsert(env: Env, table: string, cols: string[], rows: Row[], chunk = 400): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [];
  const select = cols.map((c) => `json_extract(value, '$.${c}')`).join(', ');
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk).map((r) => Object.fromEntries(cols.map((c) => [c, r[c] ?? null])));
    const js = JSON.stringify(part);
    stmts.push(sized(env.DB.prepare(`INSERT INTO ${table} (${cols.join(', ')}) SELECT ${select} FROM json_each(?)`).bind(js), js.length));
  }
  return stmts;
}

/**
 * v172: D1 takes at most 32 MiB of arguments (and of results) in one call. A statement made here carries its size; a list of
 * statements over BATCH_MAX goes in several batches, in the same order (a small list stays one all-or-nothing batch).
 */
const stmtSize = new WeakMap<D1PreparedStatement, number>();
function sized(st: D1PreparedStatement, chars: number) { stmtSize.set(st, chars); return st; }
const BATCH_MAX = 12 * 1024 * 1024; // characters (a non-ASCII character can be 2–3 bytes: well under 32 MiB)
async function batchSized(env: Env, stmts: D1PreparedStatement[]) {
  const sz = (x: D1PreparedStatement) => stmtSize.get(x) ?? 2048;
  if (!stmts.length) return;
  if (stmts.reduce((t, x) => t + sz(x), 0) <= BATCH_MAX) { await env.DB.batch(stmts); return; }
  let cur: D1PreparedStatement[] = [], n = 0;
  for (const x of stmts) {
    if (cur.length && n + sz(x) > BATCH_MAX) { await env.DB.batch(cur); cur = []; n = 0; }
    cur.push(x); n += sz(x);
  }
  if (cur.length) await env.DB.batch(cur);
}
/** a 53-bit string hash (cyrb53) — two seeds together stand for a row's values without keeping the whole row in memory */
function h53(str: string, seed = 0) {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) { const ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/**
 * Replaces the rows of a table (within `where`) by `rows`, writing only what changed:
 * rows that are already there unchanged are kept, the rest are deleted by rowid and the new ones inserted.
 * D1 counts every written row (and index entry), and a report uploaded again is mostly the same rows.
 */
async function diffReplace(env: Env, table: string, cols: string[], rows: Row[], where: string, binds: unknown[], chunk = 400) {
  const sig = (r: Row) => { const t = cols.map((c) => { const v = r[c]; return v === null || v === undefined ? '' : String(v); }).join('\u0001'); return `${h53(t, 1)}:${h53(t, 7)}:${t.length}`; };
  // v172: what is there now, read in pages by rowid (one read of a big report went over D1's 32 MiB)
  const bySig = new Map<string, number[]>();
  const page = cols.includes('raw') ? 2500 : 10000;
  for (let after = -1; ;) {
    const have = (await env.DB.prepare(`SELECT rowid AS _rid, ${cols.join(', ')} FROM ${table} WHERE (${where}) AND rowid > ? ORDER BY rowid LIMIT ${page}`).bind(...binds, after).all<Row>()).results;
    for (const h of have) { const k = sig(h); const l = bySig.get(k); if (l) l.push(Number(h._rid)); else bySig.set(k, [Number(h._rid)]); }
    if (have.length < page) break;
    after = Number(have[have.length - 1]._rid);
  }
  const add: Row[] = [];
  for (const r of rows) { const l = bySig.get(sig(r)); if (l && l.length) l.pop(); else add.push(r); }
  const del = Array.from(bySig.values()).flat();
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < del.length; i += 2000) { const js = JSON.stringify(del.slice(i, i + 2000)); stmts.push(sized(env.DB.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT value FROM json_each(?))`).bind(js), js.length)); }
  stmts.push(...jsonInsert(env, table, cols, add, chunk));
  return { stmts, added: add.length, removed: del.length, unchanged: rows.length - add.length };
}

/** A plan line is the same line when week, SO, LI, Item and date all match. */
const lineId = (r: Row) => `${r.week}|${r.key}|${r.date ?? ''}`;
const cleanPlant = (v: unknown) => { const t = txt(v); return t && !/^#/.test(t) ? t.toUpperCase() : null; };
type PlanMode = 'merge' | 'replace-plant' | 'replace-week' | 'replace-day' | 'replace-round';

async function userPlant(env: Env, u: string) {
  return (await udb(env).prepare('SELECT plant FROM users WHERE username = ?').bind(u).first<{ plant: string | null }>())?.plant || null;
}

async function handleUpload(env: Env, req: Request) {
  const s = await requireUser(env, req, 'editor');
  const body = (await req.json()) as { src: Src; fileName?: string; sheetName?: string; rows: Row[]; week?: string; forceWeek?: boolean; mode?: PlanMode | 'add'; plant?: string; dryRun?: boolean; planType?: string; owner?: string;
    /** a day plan round: the day, and Pick 1, 2 … of the plant (`plant`) on that day */
    day?: string; round?: number;
    /** the Pick (round id "<day>~<plant>~<n>") the report belongs to; none = the shared reports */
    rid?: string };
  // a Pick's upload: the plan and every report go to that Pick
  const pickRid = scopeRid(body.rid) || null;
  if (pickRid && parseRound(pickRid)) {
    const pr = parseRound(pickRid)!;
    if (body.src === 'plan') { body.planType = 'day'; body.day = pr.day; body.plant = pr.plant ?? '-'; body.round = pr.round; }
  }
  let stockDups = 0;
  let plantOut = 0;
  // ZMMBE rows whose Plant + SO Plant is not in Settings → ZMMBE plants (left out)
  let notInSetup: { plant: string; soPlant: string; rows: number; ur: number }[] = [];
  let setupOut = 0;
  let stockDiff: { added: number; removed: number; unchanged: number } | null = null;
  let derived: { kfc: number; pfc: number; plant: number | null; plantKept?: number } | null = null;
  if (!ALL_SRCS.includes(body.src)) throw new HttpError(400, 'Unknown report type.');
  if (!Array.isArray(body.rows)) throw new HttpError(400, 'No rows in the upload.');

  if ((body.src === 'kfc' || body.src === 'pfc') && (await getSettings(env)).deriveFromZmmbe) {
    throw new HttpError(400, `${SRC_LABEL[body.src]} is built from the ZMMBE upload now — upload the ZMMBE report instead.`);
  }
  const stmts: D1PreparedStatement[] = [];
  let mapped: Row[];
  let weeks: string[] = [];
  // whose plan: your own; Admin / Head can upload a plan for a user
  let owner = s.u;
  if (body.src === 'plan' && body.owner && body.owner.trim().toLowerCase() !== s.u) {
    if (!isBoss(s)) throw new HttpError(403, 'Only Admin or Head can upload a plan for another user.');
    const o = body.owner.trim().toLowerCase();
    if (!(await udb(env).prepare('SELECT 1 FROM users WHERE username = ?').bind(o).first())) throw new HttpError(400, `There is no user "${o}".`);
    owner = o;
  }
  const planType = body.planType === 'day' ? 'day' : 'week';
  let planSummary: Record<string, unknown> | null = null;
  if (body.src === 'plan') {
    const chosen = body.week && /^\d{4}-W\d{2}$/.test(body.week) ? body.week : null;
    if (body.forceWeek && !chosen) throw new HttpError(400, 'Pick a week (like 2026-W43) or use "Auto from dates".');
    mapped = mapPlan(body.rows, chosen || thisWeek());
    if (body.forceWeek && chosen) for (const r of mapped) r.week = chosen; // the person chose the week: every line goes there
    // a day plan round: every line goes to that day, that plant and that Pick No; uploading it again replaces the round
    const rDay = planType === 'day' ? normDate(body.day) : null;
    let rid: string | null = null;
    if (planType === 'day' && body.day !== undefined) {
      const n = Math.floor(Number(body.round));
      if (!rDay) throw new HttpError(400, 'Choose the day of this plan.');
      if (!(n >= 1 && n <= 50)) throw new HttpError(400, 'Choose the Pick No (1, 2, 3 …) of this plan.');
      const pl = cleanPlant(body.plant);
      if (!pl) throw new HttpError(400, 'Choose the plant of this plan.');
      rid = roundId(rDay, pl, n);
      // the file's own DATE is kept (plan_date: the plan report's DATE); the line belongs to the Pick's day
      for (const r of mapped) { r.plan_date = r.date ?? null; r.date = rDay; r.week = rid; r.plant = pl; }
      // the day and the Pick exist from now on (also when created by this upload)
      stmts.push(env.DB.prepare('INSERT OR IGNORE INTO plan_day (day, created_by, created_at) VALUES (?,?,?)').bind(rDay, s.u, now()),
        env.DB.prepare('INSERT OR IGNORE INTO pick_round (rid, day, plant, round, created_by, created_at) VALUES (?,?,?,?,?,?)').bind(rid, rDay, pl, n, s.u, now()));
    }
    const mode: PlanMode = rid ? (body.mode === 'merge' ? 'merge' : 'replace-round')
      : body.mode === 'replace-week' || body.mode === 'replace-plant' || body.mode === 'replace-day' ? body.mode : 'merge';
    // day plan: the days in the file are replaced, the other days of the week stay
    const days = Array.from(new Set(mapped.map((r) => String(r.date ?? '')).filter(Boolean)));
    if (mode === 'replace-day' && !days.length) throw new HttpError(400, 'A day plan needs a date on its lines.');
    const plant = cleanPlant(body.plant) || (mode === 'replace-plant' ? null : await userPlant(env, s.u));
    if (mode === 'replace-plant' && !plant) throw new HttpError(400, 'Choose the plant whose lines this file replaces.');
    if (planType === 'day' && mapped.some((r) => !r.date)) throw new HttpError(400, 'A day plan needs a date on every line.');
    for (const r of mapped) { r.plant = rid ? r.plant : cleanPlant(r.plant) || plant; r.src_user = s.u; r.src_at = now(); r.owner = owner; r.plan_type = planType; }
    // the same SO / LI / Item Code more than once in one file: one line, its QTYs added together (it is picked against the UR
    // as one) — listed so the person can check
    const byId = new Map<string, Row>();
    const dupQty: { so: unknown; li: unknown; item: unknown; date: unknown; was: number; now: number }[] = [];
    for (const r of mapped) {
      const had = byId.get(lineId(r));
      if (had) {
        const was = Number(had.qty);
        had.qty = r3(was + Number(r.qty || 0));
        const rm = [had.remarks, r.remarks].map((x) => String(x ?? '').trim()).filter(Boolean);
        had.remarks = Array.from(new Set(rm)).join(' · ') || null;
        dupQty.push({ so: r.so, li: r.li, item: r.item, date: r.date, was, now: Number(had.qty) });
      } else byId.set(lineId(r), { ...r });
    }
    const inFileDups = mapped.length - byId.size;
    mapped = Array.from(byId.values());
    weeks = Array.from(new Set(mapped.map((r) => String(r.week)))).sort();

    // what is already there for these weeks
    // a user's plan is their own: only their lines are compared, replaced or removed
    const existing = (await env.DB.prepare(`SELECT week, key, date, plant, qty, remarks FROM plan WHERE week IN (SELECT value FROM json_each(?1)) AND owner = ?2 AND plan_type = ?3`).bind(JSON.stringify(weeks), owner, planType).all<Row>()).results;
    const existingIds = new Set(existing.map(lineId));
    const exBy = new Map(existing.map((r) => [lineId(r), r]));
    const incomingIds = new Set(mapped.map(lineId));
    // a line already there: changed only when its QTY, plant or remarks differ (an unchanged line is not written again)
    const isChanged = (r: Row) => { const e = exBy.get(lineId(r))!; return Math.abs(Number(e.qty) - Number(r.qty)) > 0.0005 || cleanPlant(e.plant) !== cleanPlant(r.plant) || String(e.remarks ?? '') !== String(r.remarks ?? ''); };
    const inBoth = mapped.filter((r) => existingIds.has(lineId(r)));
    const updated = inBoth.filter(isChanged).length;
    const same = inBoth.length - updated;
    const added = mapped.length - inBoth.length;
    const removedRows = existing.filter((r) => !incomingIds.has(lineId(r)) && (mode === 'replace-week' || mode === 'replace-round' || (mode === 'replace-plant' && cleanPlant(r.plant) === plant) || (mode === 'replace-day' && days.includes(String(r.date ?? '')))));
    const kept = existing.length - updated - removedRows.length; // includes the unchanged lines of the file
    // merge (Update): only the new and the changed lines are written
    if (mode === 'merge') mapped = mapped.filter((r) => !existingIds.has(lineId(r)) || isChanged(r));
    const rinfo = rid ? parseRound(rid) : null;
    const preview = { mode, plant: rinfo?.plant ?? plant, weeks, days: rid ? [rDay] : days.sort(), owner, planType, ...(rinfo ? { round: rinfo.round, rid } : {}), added, updated, same, removed: removedRows.length, kept, inFileDups, dupQty: dupQty.slice(0, 30), dupQtyCount: dupQty.length, lines: mapped.length };
    if (body.dryRun) return json({ ok: true, dryRun: true, ...preview });

    const ids = JSON.stringify(mapped.map(lineId));
    if (mode === 'replace-day') stmts.push(env.DB.prepare('DELETE FROM plan WHERE week IN (SELECT value FROM json_each(?1)) AND date IN (SELECT value FROM json_each(?2)) AND owner = ?3 AND plan_type = ?4').bind(JSON.stringify(weeks), JSON.stringify(days), owner, planType));
    if (mode === 'replace-round') stmts.push(env.DB.prepare('DELETE FROM plan WHERE week = ?1 AND owner = ?2 AND plan_type = ?3').bind(rid, owner, planType));
    if (mode === 'replace-week') stmts.push(env.DB.prepare('DELETE FROM plan WHERE week IN (SELECT value FROM json_each(?1)) AND owner = ?2 AND plan_type = ?3').bind(JSON.stringify(weeks), owner, planType));
    if (mode === 'replace-plant') stmts.push(env.DB.prepare('DELETE FROM plan WHERE week IN (SELECT value FROM json_each(?1)) AND upper(COALESCE(plant, \'\')) = ?2 AND owner = ?3 AND plan_type = ?4').bind(JSON.stringify(weeks), plant, owner, planType));
    // merge (and the replace modes): a line of this user's plan that is already there is replaced, never duplicated
    stmts.push(env.DB.prepare(`DELETE FROM plan WHERE owner = ?2 AND plan_type = ?3 AND week || '|' || key || '|' || COALESCE(date, '') IN (SELECT value FROM json_each(?1))`).bind(ids, owner, planType));
    stmts.push(...jsonInsert(env, 'plan', ['key', 'so', 'li', 'item', 'date', 'week', 'qty', 'plant', 'remarks', 'row_no', 'src_user', 'src_at', 'owner', 'plan_type', 'plan_date'], mapped.map((r) => ({ ...r, plan_date: r.plan_date ?? null }))));
    planSummary = preview;
    // Status/comment columns that came with the file seed the dashboard, without overwriting edits made on it.
    const seed = mapped.filter((r) => r._status || r._comment || r._qi_note || r._vehicle)
      .map((r) => ({ key: statusKey({ plan_type: planType, week: r.week, date: r.date, key: r.key }), status: r._status, comment: r._comment, vehicle: r._vehicle, qi_note: r._qi_note, updated_by: s.u, updated_at: now() }));
    for (let i = 0; i < seed.length; i += 400) {
      stmts.push(env.DB.prepare(
        `INSERT OR IGNORE INTO line_status (key, status, comment, vehicle, qi_note, updated_by, updated_at)
         SELECT json_extract(value,'$.key'), json_extract(value,'$.status'), json_extract(value,'$.comment'), json_extract(value,'$.vehicle'),
                json_extract(value,'$.qi_note'), json_extract(value,'$.updated_by'), json_extract(value,'$.updated_at') FROM json_each(?)`,
      ).bind(JSON.stringify(seed.slice(i, i + 400))));
    }
  } else if (body.src === 'trr') {
    mapped = mapTrr(body.rows);
    stmts.push(env.DB.prepare('DELETE FROM trr'));
    stmts.push(...jsonInsert(env, 'trr', ['key', 'tn', 'tn_date', 'created_by', 'so', 'li', 'material', 'from_plant', 'from_sloc', 'to_plant', 'to_sloc', 'qty', 'reason'], mapped));
  } else {
    mapped = mapStock(body.src, body.rows);
    stockDups = body.rows.filter((r) => normId(r.so) && normId(r.li) && normId(r.material)).length - mapped.length;
    const cols = ['rid', 'src', 'key', 'plant', 'sloc', 'so_plant', 'so', 'li', 'material', 'batch', 'style', 'descr', 'ur', 'qi', 'block', 'assigned', 'total', 'plant_link'];
    const srid = pickRid ?? '';
    // "add": another part of the same report replaces only the rows this file has, the rest stay; otherwise the whole report is replaced.
    // Either way only changed rows are written.
    const write = async (src: string, rows: Row[]) => {
      // a Pick's report replaces only that Pick's rows (the shared report and other Picks stay)
      const rowsIn = rows.map((r) => ({ ...r, src, rid: srid }));
      const tbl = src === 'sent' ? 'stock_sent' : 'stock';
      return body.mode === 'add'
        ? diffReplace(env, tbl, cols, rowsIn, `src = ? AND rid = ? AND COALESCE(plant,'') || '|' || COALESCE(sloc,'') || '|' || so || '|' || li || '|' || material || '|' || COALESCE(batch,'') IN (SELECT value FROM json_each(?))`, [src, srid, JSON.stringify(rows.map(stockId))])
        : diffReplace(env, tbl, cols, rowsIn, 'src = ? AND rid = ?', [src, srid]);
    };
    const rules = await getSettings(env);
    // Settings → ZMMBE plants: only the Plant + SO Plant pairs set up count (each linked to its plant); the others are left out
    // and listed so they can be added. No pairs set up: every row counts.
    if (rules.zmmbePlants.length && ['zmmbe', 'kfc', 'pfc'].includes(body.src)) {
      const plantLoc = new Set(rules.plantSlocs.map(up));
      const keep: Row[] = [];
      const miss = new Map<string, { plant: string; soPlant: string; rows: number; ur: number }>();
      // a Pick's ZMMBE: only the SO Plants of the Pick's plant (Settings → Plants & target times) — any ZMMBE Plant
      const pCode = pickRid ? await pickPlantCode(env, pickRid) : '';
      const use = pickSoPairs(rules.zmmbePlants, pCode);
      for (const r of mapped) {
        const pr = pairOf(use.pairs, r.plant, r.so_plant, pCode);
        if (pr) { r.plant_link = pr.link || null; keep.push(r); continue; }
        if (plantLoc.has(up(r.sloc))) { keep.push(r); continue; } // a plant-location row: left out by its own rule below
        const k = up(r.so_plant); // left out by its SO Plant (any ZMMBE Plant)
        const m = miss.get(k) || { plant: '*', soPlant: up(r.so_plant), rows: 0, ur: 0 };
        m.rows++; m.ur = r3(m.ur + Number(r.ur || 0)); miss.set(k, m);
      }
      notInSetup = Array.from(miss.values()).sort((a, b) => b.ur - a.ur);
      setupOut = mapped.length - keep.length;
      // kept so Settings → ZMMBE plants can offer them (they are not in the stock table)
      try {
        const old = JSON.parse(String((await env.DB.prepare("SELECT v FROM config WHERE k = 'zmmbe_left_out'").first<{ v: string }>())?.v ?? '[]')) as { plant: string; soPlant: string; rows: number; ur: number; at: string }[];
        const at = now();
        const merged = [...notInSetup.map((m) => ({ ...m, at })), ...old.filter((o) => !notInSetup.some((m) => m.soPlant === o.soPlant))].slice(0, 100);
        await env.DB.prepare("INSERT INTO config (k, v) VALUES ('zmmbe_left_out', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(merged)).run();
      } catch { /* only a hint */ }
      mapped = keep;
      if (!mapped.length) throw new HttpError(400, `No row of this ZMMBE has an SO Plant set up${use.own ? ` for ${pCode}` : ''} in Settings → ZMMBE plants (it has ${notInSetup.map((m) => m.soPlant || '–').join(', ')}). Add them there first.`);
    }
    if (body.src === 'zmmbe' && rules.deriveFromZmmbe) {
      // one ZMMBE gives the other reports, like the Pull Plan workbook: PFC = the PFC storage locations (41, COMF),
      // KFC = every other ZMMBE row, PLANT = plant storage locations (40, 70, 75) if the export has them (they are not ZMMBE stock)
      const loc = (r: Row) => up(r.sloc);
      const plantSet = new Set(rules.plantSlocs.map(up)), pfcSet = new Set(rules.pfcSlocs.map(up));
      const plantRows = mapped.filter((r) => plantSet.has(loc(r)));
      const zRows = mapped.filter((r) => !plantSet.has(loc(r)));
      const pfcRows = zRows.filter((r) => pfcSet.has(loc(r)));
      const kfcRows = zRows.filter((r) => !pfcSet.has(loc(r)));
      const dz = await write('zmmbe', zRows), dk = await write('kfc', kfcRows), dp = await write('pfc', pfcRows);
      // PLANT comes from ZMMBE only while no PLANT report of its own was uploaded: a few plant-location rows in a ZMMBE
      // must never replace the full PLANT report (they are still kept out of ZMMBE / KFC / PFC)
      const lastPlant = await env.DB.prepare("SELECT file_name FROM uploads WHERE src = 'plant' ORDER BY id DESC LIMIT 1").first<{ file_name: string | null }>();
      const ownPlant = !!lastPlant && !/\(from ZMMBE\)$/.test(String(lastPlant.file_name ?? ''));
      const dpl = plantRows.length && !ownPlant ? await write('plant', plantRows) : null;
      // "Already sent": the ZMMBE rows at the plant storage locations (the stock is in the plant already) — the plan report
      const dsent = await write('sent', plantRows);
      stmts.push(...dz.stmts, ...dk.stmts, ...dp.stmts, ...(dpl ? dpl.stmts : []), ...dsent.stmts);
      stockDiff = dz;
      // plant: the plant-location rows kept out of ZMMBE / KFC / PFC (shown as "left out", not as skipped)
      derived = { kfc: kfcRows.length, pfc: pfcRows.length, plant: plantRows.length, ...(plantRows.length && !dpl ? { plantKept: plantRows.length } : {}) };
      plantOut = plantRows.length;
      const from = `${body.fileName || 'ZMMBE'} (from ZMMBE)`;
      for (const [src, n] of [['kfc', kfcRows.length], ['pfc', pfcRows.length], ...(dpl ? [['plant', plantRows.length]] : [])] as [string, number][]) {
        stmts.push(env.DB.prepare('INSERT INTO uploads (src, file_name, sheet_name, row_count, uploaded_by, uploaded_at, mode, rid) VALUES (?,?,?,?,?,?,?,?)')
          .bind(src, from, body.sheetName || null, n, s.u, now(), body.mode === 'add' ? 'add' : null, srid));
      }
      mapped = zRows.length ? zRows : mapped;
    } else if (body.src === 'zmmbe') {
      // the plant storage locations (40, 70, 75) are ALRADY SEND (stock in the plant already) — never warehouse UR to pick
      const plantSet = new Set(rules.plantSlocs.map(up));
      const plantRows = mapped.filter((r) => plantSet.has(up(r.sloc)));
      const zRows = mapped.filter((r) => !plantSet.has(up(r.sloc)));
      const d = await write('zmmbe', zRows), dsent = await write('sent', plantRows);
      stmts.push(...d.stmts, ...dsent.stmts);
      stockDiff = d;
      plantOut = plantRows.length;
      mapped = zRows.length ? zRows : mapped;
    } else {
      const d = await write(body.src, mapped);
      stmts.push(...d.stmts);
      stockDiff = d;
    }
  }
  if (mapped.length === 0) throw new HttpError(400, `No usable rows found for ${SRC_LABEL[body.src]}. Check the column mapping (SO, LI and Item/Material are required).`);

  // the upload belongs to its Pick (plan and ZMMBE of a Pick; the shared reports have rid '')
  const upRid = body.src === 'plan' ? (weeks.find((w) => parseRound(w)) ?? '') : body.src === 'trr' ? '' : (pickRid ?? '');
  stmts.push(env.DB.prepare('INSERT INTO uploads (src, file_name, sheet_name, row_count, uploaded_by, uploaded_at, mode, rid) VALUES (?,?,?,?,?,?,?,?)')
    .bind(body.src, body.fileName || null, body.sheetName || null, mapped.length, s.u, now(), body.src !== 'plan' && body.mode === 'add' ? 'add' : null, upRid));
  stmts.push(env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)')
    .bind(now(), s.u, 'upload', `${SRC_LABEL[body.src]}${body.mode === 'add' && body.src !== 'plan' ? ' (added to current)' : ''}${weeks.length ? ' ' + weeks.map((w) => periodLabel(w)).join(', ') : ''}${planSummary?.plant && !weeks.some((w) => parseRound(w)) ? ' · ' + planSummary.plant : ''}: ${planSummary ? `${planSummary.added} new, ${planSummary.updated} updated${planSummary.removed ? `, ${planSummary.removed} removed` : ''}` : mapped.length + ' rows'}${body.fileName ? ' from ' + body.fileName : ''}`));
  await batchSized(env, stmts); // all or nothing (a very big report: in parts of < 32 MiB, in order)

  await broadcast(env, { type: 'data', src: body.src, by: s.u, rows: mapped.length, weeks });
  return json({ ok: true, src: body.src, accepted: mapped.length, skipped: Math.max(0, body.rows.length - mapped.length - plantOut - setupOut - (Number(planSummary?.inFileDups) || 0) - stockDups), stockDups, ...(notInSetup.length ? { notInSetup, setupOut } : {}), mode: body.src === 'plan' ? undefined : body.mode === 'add' ? 'add' : 'replace', weeks, changes: stockDiff ? { added: stockDiff.added, removed: stockDiff.removed, unchanged: stockDiff.unchanged } : undefined, derived: derived ?? undefined, ...(planSummary || {}) });
}

// ---------------------------------------------------------------- the pull plan calculation

/**
 * Mirrors the Excel Pull Plan sheet:
 *   UR/QI/Block/Assigned  = SUMIF(ZMMBE)       Variance = QTY − Assigned
 *   KFC UR/QI/Block       = SUMIF(ZMMBE KFC)   PFC UR/QI/Block = SUMIF(ZMMBE PFC)
 *   Plant                 = SUMIF(PLANT, Total)
 *   Plant / St Location   = from ZMMBE (all distinct values, not only the first)
 *   TN QTY / TN number    = SUMIF / lookup on TRR
 */
/**
 * The line_status key of a plan line: a day plan line is "<day>#SO|LI|Item"; a week plan line is
 * "<week>#SO|LI|Item@<date>", so the same SO / LI / Item on two days of one week keeps its own status.
 */
const SK = (a: string) => `(CASE WHEN ${a}.plan_type = 'day' AND instr(${a}.week, '~') > 0 THEN ${a}.week || '#' || ${a}.key WHEN ${a}.plan_type = 'day' THEN ${a}.date || '#' || ${a}.key ELSE ${a}.week || '#' || ${a}.key || '@' || COALESCE(${a}.date, '') END)`;
const statusKey = (r: { plan_type?: unknown; week?: unknown; date?: unknown; key?: unknown }) =>
  r.plan_type === 'day' ? (parseRound(r.week) ? `${r.week}#${r.key}` : `${r.date}#${r.key}`) : `${r.week}#${r.key}@${r.date ?? ''}`;

const PULL_PLAN_SQL = `
WITH s AS (
  SELECT key,
    SUM(CASE WHEN src='zmmbe' THEN ur END)       AS ur,
    SUM(CASE WHEN src='zmmbe' THEN qi END)       AS qi,
    SUM(CASE WHEN src='zmmbe' THEN block END)    AS block,
    SUM(CASE WHEN src='zmmbe' THEN assigned END) AS assigned,
    SUM(CASE WHEN src='kfc' THEN ur END)    AS kfc_ur,
    SUM(CASE WHEN src='kfc' THEN qi END)    AS kfc_qi,
    SUM(CASE WHEN src='kfc' THEN block END) AS kfc_block,
    SUM(CASE WHEN src='pfc' THEN ur END)    AS pfc_ur,
    SUM(CASE WHEN src='pfc' THEN qi END)    AS pfc_qi,
    SUM(CASE WHEN src='pfc' THEN block END) AS pfc_block,
    SUM(CASE WHEN src='plant' THEN total END) AS plant_qty,
    GROUP_CONCAT(DISTINCT CASE WHEN src='zmmbe' THEN plant END) AS stock_plant,
    GROUP_CONCAT(DISTINCT CASE WHEN src='zmmbe' THEN sloc END)  AS stock_sloc,
    GROUP_CONCAT(DISTINCT CASE WHEN src='zmmbe' THEN plant_link END) AS stock_link,
    GROUP_CONCAT(DISTINCT CASE WHEN src='plant' THEN plant END) AS at_plant
  FROM stock WHERE key IN (SELECT key FROM plan WHERE (?1 IS NULL OR week = ?1) AND (?5 IS NULL OR date = ?5)) GROUP BY key
),
t AS (SELECT key, SUM(qty) AS tn_qty, GROUP_CONCAT(DISTINCT tn) AS tn_number FROM trr WHERE key IN (SELECT key FROM plan WHERE (?1 IS NULL OR week = ?1) AND (?5 IS NULL OR date = ?5)) GROUP BY key),
d AS (SELECT week, key, COUNT(*) AS dup FROM plan WHERE (?1 IS NULL OR week = ?1) AND (?3 IS NULL OR owner = ?3) AND plan_type = ?4 AND (?5 IS NULL OR date = ?5) GROUP BY week, key)
SELECT p.rowid AS id, p.row_no, p.key, p.week, p.owner, p.plan_type, p.src_user, p.src_at, p.so, p.li, p.item, p.date, p.qty, p.plant, p.remarks,
  COALESCE(s.ur,0) AS ur, COALESCE(s.qi,0) AS qi, COALESCE(s.block,0) AS block, COALESCE(s.assigned,0) AS assigned,
  p.qty - COALESCE(s.assigned,0) AS variance,
  COALESCE(s.kfc_ur,0) AS kfc_ur, COALESCE(s.kfc_qi,0) AS kfc_qi, COALESCE(s.kfc_block,0) AS kfc_block,
  COALESCE(s.pfc_ur,0) AS pfc_ur, COALESCE(s.pfc_qi,0) AS pfc_qi, COALESCE(s.pfc_block,0) AS pfc_block,
  COALESCE(s.plant_qty,0) AS plant_qty, s.stock_plant, s.stock_sloc, s.stock_link, s.at_plant,
  COALESCE(t.tn_qty,0) AS tn_qty, t.tn_number, d.dup,
  CASE WHEN ?2 IS NOT NULL AND EXISTS (
    SELECT 1 FROM plan pp LEFT JOIN line_status pls ON pls.key = ${SK('pp')}
    WHERE pp.week = ?2 AND pp.key = p.key AND (?3 IS NULL OR pp.owner = ?3) AND pp.plan_type = ?4 AND lower(COALESCE(pls.status, '')) NOT LIKE '%done%'
  ) THEN 1 ELSE 0 END AS carried,
  ls.status, ls.comment, ls.vehicle, ls.qi_note, ls.updated_by, ls.updated_at, ls.hold, ls.hold_by, ls.hold_at
FROM plan p
LEFT JOIN s  ON s.key = p.key
LEFT JOIN t  ON t.key = p.key
LEFT JOIN d  ON d.key = p.key AND d.week = p.week
LEFT JOIN line_status ls ON ls.key = ${SK('p')}
WHERE (?1 IS NULL OR p.week = ?1) AND (?3 IS NULL OR p.owner = ?3) AND p.plan_type = ?4 AND (?5 IS NULL OR p.date = ?5)
ORDER BY p.date, p.week, p.row_no`;

/** A plan line is done when its status is Done, or its picks cover the QTY, or a pick closed it short (as on the dashboard). */
const PK_JOIN = `LEFT JOIN (SELECT pp.week, pp.line, SUM(pp.qty) q, MAX(COALESCE(rq.closed, 0)) closed FROM picks pp LEFT JOIN pick_req rq ON rq.id = pp.req_id
  WHERE pp.cancelled_at IS NULL GROUP BY pp.week, pp.line) pk ON pk.week = p.week AND pk.line = p.key || '|' || COALESCE(p.date, '')`;
const DONE_SUM = `SUM(CASE WHEN lower(COALESCE(ls.status, '')) LIKE '%done%' OR COALESCE(pk.closed, 0) = 1 OR COALESCE(pk.q, 0) >= p.qty - 0.0005 THEN 1 ELSE 0 END)`;

const WEEKS_SQL = `
SELECT p.week, COUNT(*) AS lines, MIN(p.date) AS start, MAX(p.date) AS end, SUM(p.qty) AS qty,
  ${DONE_SUM} AS done
FROM plan p LEFT JOIN line_status ls ON ls.key = ${SK('p')} ${PK_JOIN}
WHERE (?1 IS NULL OR p.owner = ?1) AND p.plan_type = ?2
GROUP BY p.week ORDER BY p.week DESC`;

/** Day plans: one entry per day (newest first) with how many lines are done. */
const DAYS_SQL = `
SELECT p.date AS day, p.week, COUNT(*) AS lines, SUM(p.qty) AS qty,
  ${DONE_SUM} AS done
FROM plan p LEFT JOIN line_status ls ON ls.key = ${SK('p')} ${PK_JOIN}
WHERE (?1 IS NULL OR p.owner = ?1) AND p.plan_type = 'day' AND p.date IS NOT NULL
GROUP BY p.date ORDER BY p.date DESC LIMIT 90`;

/** System settings (admin): pick rules. */
interface Settings {
  fullRollPct: number; defaultPickKind: 'normal' | 'offsite'; allowOffsite: boolean; allowNormalShort: boolean; allowNormalFull: boolean;
  /** build ZMMBE KFC / PFC (and PLANT, if present) from the ZMMBE upload by storage location */
  deriveFromZmmbe: boolean; pfcSlocs: string[]; plantSlocs: string[];
  /** time setup: SO/LI lines handled per hour (W/H), minutes after the target time before a plan counts as late, default target time */
  soliPerHour: number; lateGraceMin: number; defaultTarget: string;
  /** ZMMBE Plant + SO Plant pairs that count (each linked to a plant of Settings → Plants); none = every row counts */
  zmmbePlants: { plant: string; soPlant: string; link: string }[];
  /** ZROLLMGT check: only rolls whose Barcode Number is in ZROLLMGT at this StorageBin, a ZCOMENT VIEW Barcode Number and the Korber Pallet */
  rollGate: boolean; pickBin: string; /** v128: use ZROLLMGT Available Quantity (off: Korber's physical QTY counts; the other ZROLLMGT checks stay) */ zrollAvail?: boolean; /** only: rolls in pickBin only · except: any bin but those in pickBinExcept */ pickBinMode?: 'only' | 'except'; pickBinExcept?: string;
  /** ZMMBE batch → ZROLLMGT System Batch rolls only when ZINSR has the SO + LI + Material + Batch too */
  zrollNeedsZinsr: boolean;
  /** Korber Wh Id + Location Id no Pick may take a roll from (wh '' = any Wh Id; a location ending in * = every location starting so) */
  blockLocs: { wh: string; loc: string; note?: string }[];
  /** v170: manual pick blocked for a while (Pick all matched still works); until = ISO time it ends by itself (null = until turned off) */
  manualBlock?: { on: boolean; until: string | null; msg: string; boss: boolean; by?: string; at?: string };
  /** v224 (API 143): the monthly Sri Lanka theme of the website, for everyone (look only) */
  seasonTheme?: boolean;
  /** v226 (API 145): 'auto' = the theme of the month; or one month's theme kept all year (pongal … christmas) */
  seasonPick?: string;
  /** v231 (API 149): keep only the last 30 days — older Picks, reports, picks and logs are deleted once a day (Admin turns it on) */
  historyKeep?: boolean;
}
/** v170: why a manual pick is not allowed now (null = allowed). boss: Admin / Head may still pick by hand when the block says so */
function manualBlockWhy(rules: Settings, s: Session): string | null {
  const m = rules.manualBlock;
  if (!m || !m.on) return null;
  if (m.until && Date.now() >= Date.parse(m.until)) return null;
  if (m.boss && isBoss(s)) return null;
  return `Manual pick is blocked for now${m.until ? ` (until ${(() => { try { return new Date(m.until).toLocaleString('en-GB', { timeZone: 'Asia/Colombo', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }); } catch { return m.until.slice(0, 16).replace('T', ' ') + ' UTC'; } })()})` : ''}${m.msg ? ` — ${m.msg}` : ''}. Use Pick all matched, or ask the Admin.`;
}
const DEFAULT_SETTINGS: Settings = { fullRollPct: 10, defaultPickKind: 'normal', allowOffsite: true, allowNormalShort: true, allowNormalFull: true,
  deriveFromZmmbe: true, pfcSlocs: ['41', 'COMF'], plantSlocs: ['40', '70', '75'], soliPerHour: 12, lateGraceMin: 0, defaultTarget: '', zmmbePlants: [], rollGate: true, zrollAvail: false, pickBin: 'EXPO-FIX', pickBinMode: 'only', pickBinExcept: 'FIXED', zrollNeedsZinsr: true, blockLocs: [] };
const slocList = (v: unknown, def: string[]) => Array.isArray(v) || typeof v === 'string'
  ? Array.from(new Set((Array.isArray(v) ? v : String(v).split(/[,\s]+/)).map((x) => normId(String(x).trim()).toUpperCase()).filter(Boolean))).slice(0, 30) : def;
/** ZMMBE Plant + SO Plant pairs: upper case, no blanks, each pair once ("*" = any SO Plant) */
function plantPairs(v: unknown): Settings['zmmbePlants'] {
  const out: Settings['zmmbePlants'] = [];
  for (const x of Array.isArray(v) ? v : []) {
    // v122: the ZMMBE Plant is not set up (any Plant of the uploaded ZMMBE): "*"; one SO Plant may be under several plants
    const plant = '*', soPlant = String((x as Row)?.soPlant ?? '').trim().toUpperCase() || '*';
    const link = String((x as Row)?.link ?? '').trim().toUpperCase();
    if (out.some((o) => o.link === link && o.soPlant === soPlant)) continue;
    out.push({ plant, soPlant, link });
  }
  return out.slice(0, 200);
}
/** a Korber Fifo Date → yyyy-mm-dd: dd/mm/yyyy (with or without a time), d/m/yyyy, yyyy-mm-dd or an Excel date number */
function fifoIso(v: unknown): string | null {
  const d = fifoIso0(v);
  return d && d >= '2000' ? d : null; // 01/01/1900 = no date in Korber
}
function fifoIso0(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000).toISOString().slice(0, 10);
  const t = String(v).trim();
  let m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/.exec(t);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  if (/^\d{5}(\.\d+)?$/.test(t)) return fifoIso0(Number(t));
  return null;
}
/** Settings → blocked Korber locations: upper case, no blanks, each pair once */
const locKey = (v: unknown) => String(v ?? '').trim().toUpperCase().replace(/\s+/g, '');
function blockLocList(v: unknown): Settings['blockLocs'] {
  const out: Settings['blockLocs'] = [];
  for (const x of Array.isArray(v) ? v : []) {
    const wh = locKey((x as Row)?.wh), loc = locKey((x as Row)?.loc), note = String((x as Row)?.note ?? '').trim().slice(0, 80);
    if (!loc || out.some((o) => o.wh === wh && o.loc === loc)) continue;
    out.push({ wh, loc, ...(note ? { note } : {}) });
  }
  return out.slice(0, 500);
}
/** why a Korber roll may not be picked because of its Wh Id + Location Id (Settings), null = it may */
function locBlocker(st: Settings) {
  const rules = st.blockLocs || [];
  return (k: Row | null | undefined): string | null => {
    if (!k || !rules.length) return null;
    const loc = locKey(k.location), wh = locKey(k.wh);
    if (!loc) return null;
    const hit = rules.find((r) => (!r.wh || r.wh === wh) && (r.loc.endsWith('*') ? loc.startsWith(r.loc.slice(0, -1)) : r.loc === loc));
    return hit ? `Korber Location ${k.location}${wh ? ` (Wh ${wh})` : ''} is blocked in Settings${hit.note ? ` — ${hit.note}` : ''}` : null;
  };
}
/** the setup pair a ZMMBE row belongs to (exact SO Plant first, then "*"); null = not in the setup */
// v122: a ZMMBE row counts by its SO Plant only (any ZMMBE Plant). `pairs` are the SO Plants that count — for a Pick, those of
// its plant (pickSoPairs); the link is the Pick's plant when it is one of them, else the plant of that code, else the first
const pairOf = (pairs: Settings['zmmbePlants'], _plant: unknown, soPlant: unknown, prefer = '') => {
  const s0 = String(soPlant ?? '').trim().toUpperCase();
  const hit = pairs.filter((x) => x.soPlant === s0);
  const any = hit.length ? hit : pairs.filter((x) => x.soPlant === '*');
  if (!any.length) return null;
  return any.find((x) => prefer && x.link === prefer) ?? any.find((x) => x.link === s0) ?? any[0];
};
/** the plant code (Settings → Plants & target times, by code or Name) of a Pick's plant */
async function pickPlantCode(env: Env, rid: string): Promise<string> {
  const rp = parseRound(rid)?.plant ?? '';
  if (!rp) return '';
  const sq = (v: unknown) => String(v ?? '').replace(/\s+/g, '').toUpperCase();
  const hit = (await env.DB.prepare('SELECT code, name FROM plant_info').all<Row>()).results.find((x) => sq(x.code) === sq(rp) || sq(x.name) === sq(rp));
  return hit ? sq(hit.code) : '';
}
/** Settings → ZMMBE plants for a Pick: the SO Plants set up for the Pick's plant only; none set up for it (or no Pick) = all */
function pickSoPairs(pairs: Settings['zmmbePlants'], code: string) {
  const own = code ? pairs.filter((x) => x.link === code) : [];
  return { pairs: own.length ? own : pairs, own: own.length > 0 };
}
async function getSettings(env: Env): Promise<Settings> {
  try {
    const v = (await env.DB.prepare("SELECT v FROM config WHERE k = 'settings'").first<{ v: string }>())?.v;
    return { ...DEFAULT_SETTINGS, ...(v ? JSON.parse(v) : {}) };
  } catch { return DEFAULT_SETTINGS; }
}

/**
 * Whose plan / picks a request shows. Editors: always their own. Admins and viewers: everyone, or the user chosen
 * with ?user=. The public dashboard (not signed in): everyone, or ?user=.  null = everyone.
 */
/**
 * v223 (API 142): the Remark report — the day plan lines of a date range (plan date) with a plan Remark (or all remarks), each
 * with what was picked (Pick all matched = auto, the rest = manual: Needs manual, Import Packing List), the picked rolls, and the
 * picked-pallets uploads (pallets picked outside the system) of those items in that range. Read only.
 * GET /api/remark-report?from=YYYY-MM-DD&to=YYYY-MM-DD[&remark=…]   (remark '-' = lines with no remark)
 */
async function handleRemarkReport(env: Env, req: Request) {
  if (req.method !== 'GET') throw new HttpError(405, 'GET only');
  const { owner } = await viewScope(env, req);
  const q = new URL(req.url).searchParams;
  const from = normDate(q.get('from') || ''), to = normDate(q.get('to') || '');
  if (!from || !to) throw new HttpError(400, 'Give the date range: from=YYYY-MM-DD&to=YYYY-MM-DD');
  if (to < from) throw new HttpError(400, 'The end date is before the start date.');
  if ((Date.parse(to) - Date.parse(from)) / 864e5 > 186) throw new HttpError(400, 'Six months at most per report.');
  const remark = (q.get('remark') ?? '').trim();
  const rmOf = (v: unknown) => String(v ?? '').trim();
  const all = (await env.DB.prepare(`SELECT p.week, p.key, p.so, p.li, p.item, p.date, p.qty, p.plant, p.remarks FROM plan p
      WHERE p.plan_type = 'day' AND p.date >= ?1 AND p.date <= ?2 AND (?3 IS NULL OR p.owner = ?3) ORDER BY p.date, p.week, p.row_no`).bind(from, to, owner).all<Row>()).results;
  // the remarks of the range (for the chooser)
  const rc = new Map<string, { lines: number; qty: number }>();
  for (const l of all) { const k = rmOf(l.remarks) || '-'; const x = rc.get(k) || { lines: 0, qty: 0 }; x.lines++; x.qty = r3(x.qty + (Number(l.qty) || 0)); rc.set(k, x); }
  const remarks = Array.from(rc.entries()).map(([k, v]) => ({ remark: k, ...v })).sort((a, b) => (a.remark === '-' ? 1 : b.remark === '-' ? -1 : a.remark.localeCompare(b.remark)));
  const lines = !remark ? all : all.filter((l) => (remark === '-' ? !rmOf(l.remarks) : rmOf(l.remarks).toUpperCase() === remark.toUpperCase()));
  const weeks = Array.from(new Set(lines.map((l) => String(l.week))));
  // the picks of those lines (their Picks), auto / manual
  const picks: Row[] = [];
  for (let i = 0; i < weeks.length; i += 50) {
    picks.push(...(await env.DB.prepare(`SELECT k.week, k.line, k.so, k.li, k.item, k.pallet, k.qty, k.roll_qty, k.batch, k.lot, k.insp_lot, k.by_user, k.at, k.note, COALESCE(r.auto, 0) auto, r.kind, r.pick_no
        FROM picks k LEFT JOIN pick_req r ON r.id = k.req_id WHERE k.cancelled_at IS NULL AND k.week IN (SELECT value FROM json_each(?)) ORDER BY k.at`).bind(JSON.stringify(weeks.slice(i, i + 50))).all<Row>()).results);
  }
  const want = new Set(lines.map((l) => `${l.week}|${l.key}|${l.date ?? ''}`));
  const mine = picks.filter((k) => want.has(`${k.week}|${k.line}`));
  const agg = new Map<string, { auto: number; manual: number; rolls: number }>();
  for (const k of mine) { const id = `${k.week}|${k.line}`; const a = agg.get(id) || { auto: 0, manual: 0, rolls: 0 }; if (Number(k.auto)) a.auto = r3(a.auto + Number(k.qty)); else a.manual = r3(a.manual + Number(k.qty)); a.rolls++; agg.set(id, a); }
  const uids = await ensureUids(env, weeks);
  const out = lines.map((l) => {
    const a = agg.get(`${l.week}|${l.key}|${l.date ?? ''}`) || { auto: 0, manual: 0, rolls: 0 };
    const picked = r3(a.auto + a.manual), qty = Number(l.qty) || 0;
    return { pick: l.week, pick_uid: uids.get(String(l.week)) ?? null, date: l.date, plant: l.plant, remarks: rmOf(l.remarks) || null, so: l.so, li: l.li, item: l.item, key: l.key, qty, auto: a.auto, manual: a.manual, picked, rolls: a.rolls, balance: r3(Math.max(0, qty - picked)) };
  });
  // pallets picked outside the system (picked-pallets / Packing List uploads) of the report's items, uploaded in the range
  const items = Array.from(new Set(lines.map((l) => normId(l.item))));
  const used = items.length ? (await env.DB.prepare(`SELECT pallet, item, lot, qty, file_name, by_user, at FROM pallet_used WHERE substr(at, 1, 10) >= ?1 AND substr(at, 1, 10) <= ?2 ORDER BY at`).bind(from, to).all<Row>()).results
    .filter((u) => { const it = normId(u.item); return items.some((x) => it === x || it.endsWith('-' + x)); }) : [];
  return json({ from, to, remark: remark || null, remarks, lines: out, picks: mine.map((k) => ({ ...k, auto: Number(k.auto) ? 1 : 0, pick_uid: uids.get(String(k.week)) ?? null })), used });
}

async function viewScope(env: Env, req: Request): Promise<{ owner: string | null; s: Session | null }> {
  const h = req.headers.get('Authorization') || '';
  const s = await verifyToken(env, h.startsWith('Bearer ') ? h.slice(7) : null);
  const asked = (new URL(req.url).searchParams.get('user') || '').trim().toLowerCase();
  // every page needs a signed-in user (no guest view)
  if (!s) throw new HttpError(401, 'Please sign in.');
  // v229 (API 147): a User signed in on the MAS Plan Portal sees every plan (read only: the Portal dashboard, Plant summary,
  // Remark report); in the main system a User still sees only their own plan
  if (s.role === 'editor' && s.app !== 'portal') return { owner: s.u, s };
  return { owner: asked && asked !== '*' ? asked : null, s };
}

/**
 * Results that read whole tables are kept in config and worked out again only after a change that affects them
 * (see broadcast): the week list (whole plan) and the row counts (whole stock table).
 */
async function cached<T>(env: Env, k: string, make: () => Promise<T>): Promise<T> {
  const hit = await env.DB.prepare('SELECT v FROM config WHERE k = ?').bind(k).first<{ v: string }>();
  if (hit) { try { return JSON.parse(hit.v) as T; } catch { /* rebuild */ } }
  const v = await make();
  await env.DB.prepare('INSERT INTO config (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, JSON.stringify(v)).run();
  return v;
}

/**
 * Backup / Restore (admin). Done table by table in pages, so a big database never has to fit in one request:
 *   GET  /api/backup                         → the tables and their row counts
 *   GET  /api/backup/rows?table=&after=&limit= → { cols, rows (arrays), last } by rowid
 *   POST /api/restore/begin {tables}          → empties those tables (the backup replaces them)
 *   POST /api/restore/rows {table, cols, rows} → adds rows (columns the table no longer has are left out)
 *   POST /api/restore/end {file}              → caches cleared, every open page reloads
 * Never in a backup: the users and their passwords, the login key and the database link (config).
 */
// the original Excel files are not in a backup (they are big; the reports' data is)
const BACKUP_SKIP = new Set(['users', 'api_key', 'presence', 'user_profile', 'user_wall', 'chat_msg', 'chat_read', 'call_room', 'call_member', 'call_sig', 'live_day', 'cand_cache', 'sqlite_sequence', '_cf_METADATA', '_cf_KV', 'upload_file', 'upload_file_part', 'inbox_mail', 'inbox_file', 'inbox_part', 'send_conf', 'send_file', 'send_part']);
const CONFIG_SECRET = "k IN ('jwt_secret', 'database_url', 'schema_v', 'rev', 'unlock_pw', 'maint', 'maint_pw', 'inbox_key') OR k LIKE 'c\\_%' ESCAPE '\\'";
async function backupTables(env: Env) {
  const t = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name").all<{ name: string }>()).results;
  return t.map((x) => x.name).filter((n) => !BACKUP_SKIP.has(n) && /^[a-z_][a-z0-9_]*$/i.test(n));
}
async function tableCols(env: Env, table: string) {
  return (await env.DB.prepare(`SELECT name FROM pragma_table_info(?)`).bind(table).all<{ name: string }>()).results.map((c) => c.name);
}
async function handleBackup(env: Env, req: Request, p: string) {
  const s = await requireUser(env, req, 'admin');
  const url = new URL(req.url);
  const tables = await backupTables(env);
  const cfgWhere = (t: string) => (t === 'config' ? ` WHERE NOT (${CONFIG_SECRET})` : '');
  if (p === '/api/backup' && req.method === 'GET') {
    const counts: { name: string; rows: number }[] = [];
    for (const t of tables) counts.push({ name: t, rows: Number((await env.DB.prepare(`SELECT COUNT(*) n FROM ${t}${cfgWhere(t)}`).first<{ n: number }>())?.n ?? 0) });
    return json({ app: 'mas-weekly-plan-tracker', api: API_VERSION, schema: SCHEMA_V, at: now(), by: s.u, div: env.DIV || 'active', tables: counts });
  }
  if (p === '/api/backup/rows' && req.method === 'GET') {
    const t = url.searchParams.get('table') || '';
    if (!tables.includes(t)) throw new HttpError(400, 'Unknown table.');
    const after = Math.max(0, Number(url.searchParams.get('after')) || 0);
    const limit = Math.min(5000, Math.max(100, Number(url.searchParams.get('limit')) || 2000));
    const cols = await tableCols(env, t);
    const rows = (await env.DB.prepare(`SELECT rowid AS _rid, * FROM ${t} WHERE rowid > ?1${t === 'config' ? ` AND NOT (${CONFIG_SECRET})` : ''} ORDER BY rowid LIMIT ?2`).bind(after, limit).all<Row>()).results;
    return json({ table: t, cols, rows: rows.map((r) => cols.map((c) => r[c] ?? null)), last: rows.length ? Number(rows[rows.length - 1]._rid) : after, done: rows.length < limit });
  }
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
  const b = (await req.json()) as { tables?: string[]; table?: string; cols?: string[]; rows?: unknown[][]; file?: string };
  if (p === '/api/restore/begin') {
    const list = (b.tables || []).filter((t) => tables.includes(t));
    if (!list.length) throw new HttpError(400, 'The file has no tables of this system. Is it a MAS Weekly Plan Tracker backup?');
    await env.DB.batch(list.map((t) => env.DB.prepare(`DELETE FROM ${t}${cfgWhere(t)}`)));
    await logActivity(env, s.u, 'restore', `Restore started: ${list.length} tables emptied (${list.join(', ')})`);
    return json({ ok: true, tables: list });
  }
  if (p === '/api/restore/rows') {
    const t = String(b.table || '');
    if (!tables.includes(t)) throw new HttpError(400, `Unknown table ${t}.`);
    const have = new Set(await tableCols(env, t));
    const cols = (b.cols || []).map(String);
    const keep = cols.map((c, i) => [c, i] as const).filter(([c]) => have.has(c) && /^[a-z_][a-z0-9_]*$/i.test(c));
    if (!keep.length) throw new HttpError(400, `No columns of ${t} in the file.`);
    let rows = (b.rows || []).map((r) => Object.fromEntries(keep.map(([c, i]) => [c, (r as unknown[])[i] ?? null])) as Row);
    if (t === 'config') rows = rows.filter((r) => !/^(jwt_secret|database_url|schema_v|rev|unlock_pw|maint|maint_pw)$|^c_/.test(String(r.k ?? '')));
    // INSERT OR REPLACE: a row sent twice (a retried page) or a config key the system wrote meanwhile is not an error
    const names = keep.map(([c]) => c);
    const sel = names.map((c) => `json_extract(value, '$.${c}')`).join(', ');
    const chunk = t === 'korber' ? 150 : 400;
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < rows.length; i += chunk) stmts.push(env.DB.prepare(`INSERT OR REPLACE INTO ${t} (${names.join(', ')}) SELECT ${sel} FROM json_each(?)`).bind(JSON.stringify(rows.slice(i, i + chunk))));
    for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));
    return json({ ok: true, table: t, rows: rows.length });
  }
  if (p === '/api/restore/end') {
    await env.DB.prepare("DELETE FROM config WHERE k LIKE 'c\\_%' ESCAPE '\\'").run();
    await logActivity(env, s.u, 'restore', `Restored from backup ${String(b.file || '').slice(0, 120)}`);
    await broadcast(env, { type: 'data', src: 'clear', by: s.u, rows: 0, weeks: [] });
    return json({ ok: true });
  }
  throw new HttpError(404, 'Not found.');
}

/** Every report of a Pick: its own upload, or the shared one it reads instead; rows = the rows it reads. */
async function reportStatus(env: Env, rid: string) {
  // v147: kept until an upload / clear / plan change (the row counts read whole reports)
  return revCached(env, 'rstat|' + (env.DIV || 'active') + '|' + rid, [], () => reportStatus0(env, rid));
}
async function reportStatus0(env: Env, rid: string) {
  const sc = await scopeOf(env, rid);
  const last = async (src: string, r: string) => (await env.DB.prepare('SELECT src, file_name, row_count, uploaded_by, uploaded_at, rid FROM uploads WHERE src = ? AND rid = ? ORDER BY id DESC LIMIT 1').bind(src, r).first<Row>()) ?? null;
  const out: { src: string; own: Row | null; shared: Row | null; rows: number; uses: 'own' | 'shared' | 'none' | 'all'; missing?: string[]; all?: Row | null }[] = [];
  for (const src of ['plan', 'zmmbe', 'zinr', 'zcoment', 'korber', 'zroll', 'ztrr']) {
    const own = rid ? await last(src, rid) : null;
    const shared = src === 'plan' ? null : await last(src, '');
    const table = src === 'zmmbe' ? 'stock' : src;
    const scope = src === 'plan' ? rid : src === 'zmmbe' ? sc.stock : sc[src as ReportTable];
    const rows = src === 'plan'
      ? Number((/^\d{4}-W\d{2}@/.test(rid)
        ? await env.DB.prepare("SELECT COUNT(*) n FROM plan WHERE week = ? AND upper(replace(trim(COALESCE(plant, '')), ' ', '')) = ?").bind(rid.split('@')[0], up(rid.split('@')[1])).first<{ n: number }>()
        : await env.DB.prepare('SELECT COUNT(*) n FROM plan WHERE week = ?').bind(rid).first<{ n: number }>())?.n ?? 0)
      : Number((await env.DB.prepare(`SELECT COUNT(*) n FROM ${table} WHERE rid = ?${src === 'zmmbe' ? " AND src = 'zmmbe'" : ''}`).bind(scope).first<{ n: number }>())?.n ?? 0);
    // a Pick's own Korber keeps only its plan's items: items added to the plan after it was uploaded have no rolls in it
    let missing: string[] | undefined;
    if (src === 'korber' && own && rid) {
      missing = (await env.DB.prepare(`SELECT DISTINCT p.item FROM plan p WHERE p.week = ?1 AND NOT EXISTS (SELECT 1 FROM korber k WHERE k.rid = ?1 AND k.item = p.item) LIMIT 20`).bind(rid).all<{ item: string }>()).results.map((x) => String(x.item));
    }
    // v158: the Korber Inventory for all Picks (24 h): which one this Pick reads
    if (src === 'korber') {
      const all = sc.korber === ALL_RID || !rid ? await last('korber', ALL_RID) : await last('korber', ALL_RID);
      const live = all && Date.now() - Date.parse(String(all.uploaded_at)) < KORBER_TTL ? { ...all, expires: new Date(Date.parse(String(all.uploaded_at)) + KORBER_TTL).toISOString() } : null;
      out.push({ src, own, shared, rows, all: live, uses: sc.korber === ALL_RID ? 'all' : own ? 'own' : shared && rows ? 'shared' : 'none', ...(missing?.length ? { missing } : {}) } as typeof out[number]);
      continue;
    }
    out.push({ src, own, shared, rows, uses: own ? 'own' : shared && rows ? 'shared' : 'none', ...(missing?.length ? { missing } : {}) });
  }
  return out;
}

/** GET /api/rounds?day=yyyy-mm-dd[&plant=] — the day plan rounds (Pick 1, 2 …) already uploaded for that day, per plant. */
/**
 * Balance follow-up (master, every day / Pick / user): a plan line where less than its QTY was picked is followed until the
 * balance is picked. "Add to Pick" puts the balance into a Pick as a line of its own (follow_of = the original line); its picks
 * count for the original. Closed by hand (with a note) or done when the balance is 0.
 *   GET  /api/follow?state=open|closed|all
 *   POST /api/follow {action: 'add', ref, rid} · {action: 'close', ref, note} · {action: 'reopen', ref}
 */
async function handleFollow(env: Env, req: Request) {
  const sp = new URL(req.url).searchParams;
  // GET /api/follow?check=<rid>: can the open balances be picked from that Pick's reports (ZMMBE UR, ZINSR, ZCOMENT, Korber, ZROLLMGT)?
  if (req.method === 'GET' && parseRound(sp.get('check'))) {
    await requireUser(env, req);
    const rid = String(sp.get('check'));
    let items: { ref: string; bal: number }[] = [];
    try { items = (JSON.parse(sp.get('items') || '[]') as { ref: string; bal: number }[]).filter((x) => x && typeof x.ref === 'string').slice(0, 60); } catch { throw new HttpError(400, 'Bad list.'); }
    const sc = await scopeOf(env, rid);
    const senv = scopedEnv(env, sc);
    // the ZMMBE UR is as of its upload: what was picked for the SO line since then is no longer UR
    const zLatest = (await env.DB.prepare("SELECT MAX(uploaded_at) at FROM uploads WHERE src = 'zmmbe' AND rid = ?").bind(sc.stock).first<{ at: string | null }>())?.at ?? '';
    const zAt = await zBaseAt(env, rid, zLatest);
    const out: Row[] = [];
    for (const { ref: r0, bal: bal0 } of items) {
      const [wk, so, li, item, date] = r0.split('|');
      const orig = await env.DB.prepare('SELECT * FROM plan WHERE week = ? AND key = ? AND COALESCE(date, \'\') = ? AND follow_of IS NULL').bind(wk, `${so}|${li}|${item}`, date ?? '').first<Row>();
      if (!orig) continue;
      const bal = Number(bal0) || 0;
      try {
        // the balance as a line of that Pick (no picks of its own yet): what to pick = the balance, at most the UR
        const c = await pickCandidates(senv, rid, String(orig.key), `~follow~${r0}`, { so: orig.so, li: orig.li, item: orig.item, qty: bal > 0 ? bal : orig.qty, plant: orig.plant, date: parseRound(rid)!.day });
        const avail = r3(Number(c.matchedAvail) + Number(c.nbAvail));
        // v256: this Pick's picks since the ZMMBE of its first run; other Picks' picks since the latest ZMMBE upload
        const since = zAt ? Number((await env.DB.prepare("SELECT COALESCE(SUM(qty), 0) q FROM picks WHERE cancelled_at IS NULL AND line LIKE ?1 || '|%' AND ((week = ?3 AND at > ?2) OR (COALESCE(week, '') <> ?3 AND at > ?4))").bind(String(orig.key), zAt, rid, zLatest || zAt).first<{ q: number }>())?.q ?? 0) : 0;
        const urLeft = Math.max(0, r3(Number(c.ur) - since));
        c.need = r3(Math.min(bal > 0 ? bal : Number(orig.qty), urLeft));
        const rolls = c.rolls.filter((x) => x.available > 1e-9 && (!x.pool || x.suggested)).length + (c.nobarcode || []).filter((m) => !m.done).length;
        const can = r3(Math.min(Number(c.need), avail));
        const why = !c.stock.length ? 'Not in this Pick\'s ZMMBE' : urLeft <= 1e-9 ? (since > 0 ? 'No UR left (picked since the ZMMBE upload)' : 'No UR in ZMMBE') : !c.lots.length ? 'No ZINSR lot' : avail <= 1e-9 ? (c.blocked?.length ? `No roll — ${c.blocked.length} not pickable (ZROLLMGT)` : 'No Korber roll') : null;
        out.push({ ref: r0, ur: urLeft, picked_since: r3(since), need: c.need, avail, can, rolls, blocked: c.blocked?.length ?? 0, status: why ? 'none' : can >= (bal || Number(orig.qty)) - 0.0005 ? 'ok' : 'part', why });
      } catch (e) { out.push({ ref: r0, status: 'none', why: e instanceof Error ? e.message : 'Check failed' }); }
    }
    return json({ rid, check: out });
  }
  const ref = (r: Row) => `${r.week}|${r.key}|${r.date ?? ''}`;
  // picks per plan line (week + line); follow-up lines and their picks per original line
  const followData = async () => {
    const picks = (await env.DB.prepare(`SELECT week, line, SUM(qty) q, COUNT(DISTINCT pallet) n, MAX(at) last, MAX(day) day FROM picks WHERE cancelled_at IS NULL GROUP BY week, line`).all<Row>()).results;
    const pk = new Map(picks.map((x) => [`${x.week}|${x.line}`, x]));
    const kids = (await env.DB.prepare('SELECT week, key, date, qty, follow_of FROM plan WHERE follow_of IS NOT NULL').all<Row>()).results;
    return { pk, kids };
  };
  if (req.method === 'GET') {
    await requireUser(env, req);
    const state = sp.get('state') || 'open';
    const { pk, kids } = await followData();
    // the original lines that were picked (picked short); follow-up lines themselves are counted under their original
    const lines = (await env.DB.prepare(`SELECT p.week, p.key, p.date, p.so, p.li, p.item, p.qty, p.plant, p.owner, p.plan_type, ls.status
      FROM plan p LEFT JOIN line_status ls ON ls.key = ${SK('p')} WHERE p.follow_of IS NULL`).all<Row>()).results;
    const closed = new Map((await env.DB.prepare('SELECT * FROM follow_close').all<Row>()).results.map((x) => [String(x.ref), x]));
    const shortClosed = new Set((await env.DB.prepare('SELECT week, line FROM pick_req WHERE cancelled_at IS NULL AND closed = 1').all<Row>()).results.map((x) => `${x.week}|${x.line}`));
    const out: Row[] = [];
    for (const l of lines) {
      const own = pk.get(`${ref(l).split('|')[0]}|${l.key}|${l.date ?? ''}`);
      if (!own) continue; // never picked: not "sent less" yet
      const r = ref(l);
      const mine = kids.filter((k) => k.follow_of === r);
      const kidPicked = mine.reduce((t, k) => t + Number(pk.get(`${k.week}|${k.key}|${k.date ?? ''}`)?.q ?? 0), 0);
      const picked = r3(Number(own.q) + kidPicked);
      const balance = r3(Number(l.qty) - picked);
      if (balance <= 0.0005) continue;
      const cl = closed.get(r);
      const isClosed = !!cl || /\bdone\b/i.test(String(l.status ?? ''));
      if (state === 'open' && isClosed) continue;
      if (state === 'closed' && !isClosed) continue;
      const last = [own, ...mine.map((k) => pk.get(`${k.week}|${k.key}|${k.date ?? ''}`)).filter(Boolean)].map((x) => String((x as Row).last)).sort().pop();
      out.push({ ref: r, week: l.week, plan: periodLabel(l.week), date: l.date, so: l.so, li: l.li, item: l.item, plant: l.plant, owner: l.owner, qty: l.qty, picked, balance,
        first_picked: own.day, closed_short: shortClosed.has(`${l.week}|${l.key}|${l.date ?? ''}`), last_at: last, rolls: Number(own.n), in_picks: mine.map((k) => ({ plan: periodLabel(k.week), week: k.week, qty: k.qty, picked: r3(Number(pk.get(`${k.week}|${k.key}|${k.date ?? ''}`)?.q ?? 0)) })),
        closed: isClosed, closed_note: cl ? cl.note : /\bdone\b/i.test(String(l.status ?? '')) ? 'Completed by hand' : null, closed_by: cl?.by_user ?? null, closed_at: cl?.at ?? null });
    }
    out.sort((a, b) => String(b.last_at).localeCompare(String(a.last_at)));
    return json({ follow: out });
  }
  const s = await requireUser(env, req, 'editor');
  const b = (await req.json()) as { action?: string; ref?: string; rid?: string; note?: string };
  const r0 = String(b.ref || '');
  const [wk, so, li, item, date] = r0.split('|');
  const orig = await env.DB.prepare('SELECT * FROM plan WHERE week = ? AND key = ? AND COALESCE(date, \'\') = ? AND follow_of IS NULL').bind(wk, `${so}|${li}|${item}`, date ?? '').first<Row>();
  if (!orig) throw new HttpError(404, 'That plan line is no longer there.');
  if (b.action === 'close' || b.action === 'reopen') {
    await env.DB.batch([
      b.action === 'close' ? env.DB.prepare('INSERT OR REPLACE INTO follow_close (ref, note, by_user, at) VALUES (?,?,?,?)').bind(r0, txt(b.note) || 'Closed', s.u, now()) : env.DB.prepare('DELETE FROM follow_close WHERE ref = ?').bind(r0),
      env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'follow', `${b.action === 'close' ? 'Closed' : 'Reopened'} the balance of ${orig.so} / ${orig.li} / ${orig.item} (${periodLabel(wk)})${b.note ? ' — ' + b.note : ''}`),
    ]);
    await broadcast(env, { type: 'data', src: 'plan', by: s.u, rows: 0 });
    return json({ ok: true });
  }
  if (b.action !== 'add') throw new HttpError(400, 'Unknown action.');
  const rnd = parseRound(b.rid);
  if (!rnd) throw new HttpError(400, 'Choose the Pick to add the balance to.');
  // the open balance now
  const { pk, kids } = await followData();
  const own = Number(pk.get(`${wk}|${orig.key}|${orig.date ?? ''}`)?.q ?? 0);
  const kidPicked = kids.filter((k) => k.follow_of === r0).reduce((t, k) => t + Number(pk.get(`${k.week}|${k.key}|${k.date ?? ''}`)?.q ?? 0), 0);
  // what is already planned for it in other Picks and not picked yet
  // (a follow-up line that was picked already does not hold any more balance: what it left is the balance again)
  const kidOpen = kids.filter((k) => k.follow_of === r0 && !pk.get(`${k.week}|${k.key}|${k.date ?? ''}`)).reduce((t, k) => t + Number(k.qty), 0);
  const bal = r3(Number(orig.qty) - own - kidPicked - kidOpen);
  if (bal <= 0.0005) throw new HttpError(409, kidOpen > 0 ? 'The balance is already in another Pick (not picked yet).' : 'There is no balance left.');
  const rid = String(b.rid);
  if (await env.DB.prepare('SELECT 1 FROM plan WHERE week = ? AND key = ?').bind(rid, orig.key).first()) throw new HttpError(409, `${orig.so} / ${orig.li} / ${orig.item} is already in ${periodLabel(rid)}.`);
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO plan_day (day, created_by, created_at) VALUES (?,?,?)').bind(rnd.day, s.u, now()),
    env.DB.prepare('INSERT OR IGNORE INTO pick_round (rid, day, plant, round, created_by, created_at) VALUES (?,?,?,?,?,?)').bind(rid, rnd.day, rnd.plant, rnd.round, s.u, now()),
    env.DB.prepare(`INSERT INTO plan (key, so, li, item, date, week, qty, plant, remarks, row_no, src_user, src_at, owner, plan_type, follow_of)
      VALUES (?,?,?,?,?,?,?,?,?, (SELECT COALESCE(MAX(row_no), 0) + 1 FROM plan WHERE week = ?), ?, ?, ?, 'day', ?)`)
      .bind(orig.key, orig.so, orig.li, orig.item, rnd.day, rid, bal, rnd.plant || orig.plant, `Balance of ${periodLabel(wk)} (${orig.qty} − picked ${r3(own + kidPicked)})`, rid, s.u, now(), orig.owner ?? s.u, r0),
    env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'follow', `Balance ${bal} of ${orig.so} / ${orig.li} / ${orig.item} (${periodLabel(wk)}) added to ${periodLabel(rid)}`),
    env.DB.prepare("DELETE FROM config WHERE k IN ('c_counts', 'c_weeks') OR k LIKE 'c_weeks:%'"),
  ]);
  await broadcast(env, { type: 'data', src: 'plan', by: s.u, rows: 1 });
  return json({ ok: true, qty: bal, rid });
}

/**
 * GET /api/zroll?rid=&q=&state=all|ok|bin|nozc|nokorber&limit= — the Pick's ZROLLMGT (else the shared one), each roll with the
 * pick checks: StorageBin = EXPO-FIX (settings), Barcode Number in ZCOMENT VIEW, Korber Pallet (Pick Id 0), picked so far.
 */
/**
 * GET /api/plan-report?rid= — the Pick's plan report ("ASIALLINE-23"), every column worked out from its reports:
 *   AVAILABLE      = SO UR stock (Total − SO QI − SO Blocked) of the line in ZMMBE, every storage location
 *   ALRADY SEND    = the same at the plant storage locations (Settings → Locations: 40, 70, 75 — the stock is in the plant)
 *   Pending        = QTY − ALRADY SEND
 *   POSIBAL PENDING = Pending, when it is more than 0 and the warehouse has UR of it (AVAILABLE − ALRADY SEND > 0)
 *   QI / BLOCK     = SO QI / SO Blocked stock (every storage location)
 *   TRANSFER NOTE  = ZMM_TRR Transfer Request Number of To Sales Order + Item + Material
 */
/**
 * v164: TN-UR of plan lines — the same rule as the pick: the ZMMBE UR (not at the plant storage locations, the Pick plant's SO
 * Plants) of each TRANSFER NOTE batch, at most the TN QTY of that batch. The TNs: ZMM_TRR (To SO + Item + Material, Transfer
 * Quantity), else the ZINSR lot of the line whose ZCOMENT VIEW comment has TN# (Insp. Lot Quantity). senv = the reports' scope.
 */
async function tnUrOf(env: Env, senv: Env, rid: string, keys: string[]): Promise<Map<string, { tnUr: number; tns: string[] }>> {
  const out = new Map<string, { tnUr: number; tns: string[] }>();
  if (!keys.length) return out;
  const want = new Set(keys);
  const tk = (v: unknown) => String(v ?? '').trim().replace(/^0+(?=\d)/, '');
  // key → tn|batch → QTY
  const units = new Map<string, Map<string, number>>();
  const addU = (key: string, tn: string, bt: string, q: number) => { const m = units.get(key) ?? new Map<string, number>(); m.set(`${tn}|${bt}`, r3((m.get(`${tn}|${bt}`) ?? 0) + q)); units.set(key, m); };
  for (const t of (await senv.DB.prepare('SELECT to_so, to_li, material, tn, batch, qty, approved, tqty FROM ztrr').all<Row>()).results) {
    const key = lineKey(t.to_so, t.to_li, t.material);
    if (!want.has(key)) continue;
    addU(key, tk(t.tn), normId(t.batch), r3(Number(t.tqty) > 0 ? Number(t.tqty) : Number(t.approved) > 0 ? Number(t.approved) : Number(t.qty) || 0));
  }
  const inTrr = new Set(Array.from(units).flatMap(([key, m]) => Array.from(m.keys()).map((u) => `${key}|${u.split('|')[0]}`)));
  // no ZMM_TRR row: the TN of the ZINSR lot (ZCOMENT VIEW comment)
  let fromZ: Row[] = [];
  try { fromZ = (await senv.DB.prepare("SELECT DISTINCT c.lot, c.tn, z.so, z.li, z.material, z.batch, z.qty FROM zcoment c JOIN zinr z ON z.lot = c.lot WHERE c.tn >= '|'").all<Row>()).results; } catch { /* no zcoment.tn yet */ }
  const seenZ = new Set<string>();
  for (const z of fromZ) {
    const key = lineKey(z.so, z.li, z.material);
    if (!want.has(key)) continue;
    for (const t of String(z.tn).split('|').filter(Boolean)) {
      if (seenZ.has(`${z.lot}|${t}`)) continue; seenZ.add(`${z.lot}|${t}`);
      if (inTrr.has(`${key}|${t}`)) continue; // in ZMM_TRR: its Transfer Quantity
      addU(key, t, normId(z.batch), Number(z.qty) || 0);
    }
  }
  if (!units.size) return out;
  const st0 = await getSettings(env);
  const plantLocs = new Set((st0.plantSlocs || []).map((x) => up(normId(x))));
  const pCode = (st0.zmmbePlants || []).length ? await pickPlantCode(env, rid) : '';
  const own = pickSoPairs(st0.zmmbePlants || [], pCode);
  const soOk = own.own ? new Set(own.pairs.map((x) => x.soPlant)) : null;
  const stock = (await senv.DB.prepare("SELECT key, sloc, so_plant, batch, ur FROM stock WHERE src = 'zmmbe' AND key IN (SELECT value FROM json_each(?))").bind(JSON.stringify(Array.from(units.keys()))).all<Row>()).results
    .filter((x) => !plantLocs.has(up(normId(x.sloc))) && (!soOk || soOk.has('*') || soOk.has(up(x.so_plant))));
  for (const [key, m] of units) {
    const byB = new Map<string, number>();
    for (const [u, q] of m) { const bt = u.split('|')[1]; byB.set(bt, r3((byB.get(bt) ?? 0) + q)); }
    let tnUr = 0;
    for (const [bt, q] of byB) tnUr = r3(tnUr + Math.min(q, r3(stock.filter((x) => x.key === key && normId(x.batch) === bt).reduce((t, x) => t + Math.max(0, Number(x.ur) || 0), 0))));
    out.set(key, { tnUr, tns: Array.from(new Set(Array.from(m.keys()).map((u) => u.split('|')[0]))) });
  }
  return out;
}

/**
 * v179: Plan_Format check — POST {keys: ["SO|LI|Item", …]} → every pick ever sent for those SO / LI / Items (not cancelled), roll by
 * roll, with its Pick (day, Pick No, plan, Normal / Offsite), the Korber roll (Lot Number, Supplier Hu, Location) and SAP details
 * (batch, ZINSR lot, Vendor Batch), and what was picked of each in all.
 */
async function handlePlanCheck(env: Env, req: Request) {
  await requireUser(env, req);
  const b = (await req.json()) as { keys?: string[] };
  const keys = Array.from(new Set((b.keys || []).map((k) => String(k).split('|').map((x) => normId(x)).join('|')).filter((k) => k.split('|').every(Boolean)))).slice(0, 5000);
  if (!keys.length) throw new HttpError(400, 'No SO / LI / Item Code in the file.');
  let header: string[] = [];
  try { header = JSON.parse(String((await env.DB.prepare("SELECT v FROM config WHERE k = 'korber_header'").first<{ v: string }>())?.v ?? '[]')); } catch { /* no header */ }
  const hi = (...names: string[]) => header.findIndex((h) => names.includes(String(h ?? '').trim().toLowerCase()));
  const iLoc = hi('location id'), iHu = hi('supplier hu'), iPo = hi('po number'), iAsn = hi('asn number'), iLot = hi('lot number');
  const rows: Row[] = [];
  for (let i = 0; i < keys.length; i += 400) {
    const J = JSON.stringify(keys.slice(i, i + 400));
    rows.push(...(await env.DB.prepare(`SELECT p.id, p.req_id, p.so, p.li, p.item, p.pallet, p.qty, p.roll_qty, p.partial, p.shade, p.lot, p.insp_lot, p.batch, p.note, p.by_user, p.at, p.day, p.korber, p.tn,
        r.day AS req_day, r.pick_no, r.seq, r.week, r.plant, r.kind, r.closed, r.short, r.auto, r.match
      FROM picks p JOIN pick_req r ON r.id = p.req_id
      WHERE p.cancelled_at IS NULL AND r.cancelled_at IS NULL AND p.so || '|' || p.li || '|' || p.item IN (SELECT value FROM json_each(?))
      ORDER BY p.so, p.li, p.item, r.day, p.id`).bind(J).all<Row>()).results);
  }
  // the Vendor Batch of each pick's ZINSR lot (kept with the pick), its SAP batch split
  const vbOf = new Map<number, Map<string, string>>(), allocOf = new Map<number, Row[]>();
  for (const r of rows) {
    if (vbOf.has(Number(r.req_id))) continue;
    let m: Row = {}; try { m = JSON.parse(String(r.match ?? '{}')); } catch { /* */ }
    const vb = new Map<string, string>();
    for (const z of [...((m.zinr as Row[]) || []), ...((m.lots as Row[]) || [])]) if (z.lot && z.vendor_batch) vb.set(String(z.lot).replace(/^0+/, ''), String(z.vendor_batch));
    vbOf.set(Number(r.req_id), vb); allocOf.set(Number(r.req_id), (m.alloc as Row[]) || []);
  }
  const out = rows.map((r) => {
    let raw: unknown[] = []; try { raw = JSON.parse(String(r.korber ?? '[]')); } catch { /* */ }
    const kv = (i: number) => (i >= 0 && Array.isArray(raw) ? (raw[i] ?? null) : null);
    const lots = String(r.insp_lot ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const vbm = vbOf.get(Number(r.req_id)) ?? new Map();
    const al = (allocOf.get(Number(r.req_id)) ?? []).filter((a) => up(a.pallet) === up(r.pallet));
    let tn: string | null = null; try { tn = r.tn ? String((JSON.parse(String(r.tn)) as Row).tn ?? '') || null : null; } catch { /* */ }
    return { so: r.so, li: r.li, item: r.item, day: r.req_day ?? r.day, pick_no: r.pick_no ?? null, seq: r.seq, plan: r.week ? periodLabel(r.week) : null, plant: r.plant ?? null,
      kind: r.kind || 'normal', auto: Number(r.auto) ? 1 : 0, pallet: r.pallet, qty: Number(r.qty), roll_qty: r.roll_qty === null ? null : Number(r.roll_qty), cut: Number(r.partial) ? 1 : 0,
      lot: (kv(iLot) as string | null) ?? r.lot ?? null, hu: kv(iHu), location: kv(iLoc), po: kv(iPo), asn: kv(iAsn), shade: r.shade ?? null,
      batch: al.length ? al.map((a) => `${normId(a.batch)}${al.length > 1 ? ` (${r3(Number(a.qty))})` : ''}`).join(', ') : String(r.batch ?? ''),
      insp_lot: lots.join(', '), vendor_batch: Array.from(new Set(lots.map((l) => vbm.get(l.replace(/^0+/, ''))).filter(Boolean))).join(', ') || null,
      tn, closed: Number(r.closed) ? Number(r.short) || 0 : null, by: r.by_user, at: r.at, note: r.note ?? null };
  });
  // v180: the rolls SAP inspected for each SO line — ZINSR lots of the SO / LI / Item → their ZCMNTVIEW rolls → Barcode Number = the Korber
  // Pallet (or the same roll with a prefix) → was that pallet picked (for this SO line, or for another one)?
  const lotRows: Row[] = [];
  for (let i = 0; i < keys.length; i += 400) {
    lotRows.push(...(await env.DB.prepare(`SELECT DISTINCT so, li, material, lot, batch, vendor_batch, qty FROM zinr WHERE so || '|' || li || '|' || material IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(keys.slice(i, i + 400))).all<Row>()).results);
  }
  const lotKey = new Map<string, Row>();
  for (const l of lotRows) if (!lotKey.has(String(l.lot) + '|' + `${l.so}|${l.li}|${l.material}`)) lotKey.set(String(l.lot) + '|' + `${l.so}|${l.li}|${l.material}`, l);
  const lots = Array.from(new Set(lotRows.map((l) => String(l.lot))));
  const zc: Row[] = [];
  for (let i = 0; i < lots.length; i += 400) {
    zc.push(...(await env.DB.prepare('SELECT DISTINCT lot, batch, vendor_batch, roll_no, barcode, roll_qty, shade FROM zcoment WHERE lot IN (SELECT value FROM json_each(?))').bind(JSON.stringify(lots.slice(i, i + 400))).all<Row>()).results);
  }
  const bcs = Array.from(new Set(zc.map((z) => up(z.barcode)).filter(Boolean)));
  const cores = Array.from(new Set(bcs.map((b0) => palletCore(b0)).filter(Boolean))) as string[];
  const kRows: Row[] = [];
  for (let i = 0; i < bcs.length; i += 400) kRows.push(...(await env.DB.prepare('SELECT pallet, pcore, item, lot, qty, location, supplier_hu FROM korber WHERE pallet IN (SELECT value FROM json_each(?))').bind(JSON.stringify(bcs.slice(i, i + 400))).all<Row>()).results);
  for (let i = 0; i < cores.length; i += 400) kRows.push(...(await env.DB.prepare('SELECT pallet, pcore, item, lot, qty, location, supplier_hu FROM korber WHERE pcore IN (SELECT value FROM json_each(?))').bind(JSON.stringify(cores.slice(i, i + 400))).all<Row>()).results);
  // the picks of those pallets (any SO line), and of the barcodes themselves
  const pals = Array.from(new Set([...bcs, ...kRows.map((k) => up(k.pallet))]));
  const pk: Row[] = [];
  for (let i = 0; i < pals.length; i += 400) {
    pk.push(...(await env.DB.prepare(`SELECT p.pallet, p.so, p.li, p.item, p.qty, r.day, r.pick_no, r.seq, r.week, r.kind FROM picks p JOIN pick_req r ON r.id = p.req_id
      WHERE p.cancelled_at IS NULL AND r.cancelled_at IS NULL AND upper(p.pallet) IN (SELECT value FROM json_each(?)) ORDER BY r.day, p.id`).bind(JSON.stringify(pals.slice(i, i + 400))).all<Row>()).results);
  }
  const pkBy = new Map<string, Row[]>(); for (const x of pk) { const k0 = up(x.pallet); pkBy.set(k0, [...(pkBy.get(k0) ?? []), x]); }
  const rolls: Row[] = [];
  const seenR = new Set<string>();
  for (const [lk, l] of lotKey) {
    const key = `${l.so}|${l.li}|${l.material}`;
    for (const z of zc.filter((x) => String(x.lot) === String(l.lot))) {
      const bc = up(z.barcode);
      const id = `${key}|${l.lot}|${bc || up(z.roll_no)}`;
      if (seenR.has(id)) continue; seenR.add(id);
      const pc = bc ? palletCore(bc) : null;
      // the Korber roll: the Barcode Number, else the same roll with a prefix of the same item
      const k = bc ? kRows.find((x) => up(x.pallet) === bc) ?? (pc ? kRows.find((x) => x.pcore === pc && normId(x.item) === normId(l.material)) : undefined) : undefined;
      const pallet = k ? up(k.pallet) : bc || null;
      const ps = pallet ? [...(pkBy.get(pallet) ?? []), ...(bc && bc !== pallet ? pkBy.get(bc) ?? [] : [])] : [];
      const mine = ps.filter((x) => `${normId(x.so)}|${normId(x.li)}|${normId(x.item)}` === key);
      const other = ps.filter((x) => !mine.includes(x));
      const status = !bc ? 'No barcode' : mine.length ? 'Picked' : other.length ? 'Picked for another SO' : k ? 'Not picked' : 'Not in Korber';
      rolls.push({ key, so: l.so, li: l.li, item: l.material, lot: l.lot, batch: normId(z.batch ?? l.batch), vendor_batch: z.vendor_batch ?? l.vendor_batch ?? null, roll_no: z.roll_no ?? null, barcode: bc || null,
        roll_qty: z.roll_qty === null ? null : Number(z.roll_qty), shade: z.shade ?? null, pallet: k ? up(k.pallet) : null, korber_qty: k ? Number(k.qty) : null, korber_lot: k?.lot ?? null, location: k?.location ?? null,
        picked: r3(mine.reduce((t, x) => t + Number(x.qty), 0)), other: r3(other.reduce((t, x) => t + Number(x.qty), 0)),
        picks: ps.map((x) => ({ so: x.so, li: x.li, qty: Number(x.qty), day: x.day, pick: x.pick_no || (x.week ? periodLabel(x.week) : null), kind: x.kind || 'normal' })), status });
    }
    void lk;
  }
  return json({ keys: keys.length, picks: out, rolls, lots: lotRows.length });
}

/**
 * v181: why can (or can't) these lines be picked — POST {lines: [{so, li, item, qty}]} (at most 8 a call). Each line is worked out by the
 * same roll matching as Pick & Dispatch, with the reports of its own Pick when the line is in a plan (else the shared reports), and
 * comes back in short: the QTY that "Pick all matched" can take, the rolls that need a tick, the rolls that are not pickable and why,
 * the ZINSR lots and the ZMMBE stock by St Location / batch. The website explains it (Sinhala and English).
 */
async function handlePlanDiagnose(env: Env, req: Request) {
  await requireUser(env, req);
  const b = (await req.json()) as { lines?: { so: unknown; li: unknown; item: unknown; qty?: unknown }[] };
  const ls = (b.lines || []).slice(0, 8);
  const out: Row[] = [];
  for (const l0 of ls) {
    const so = normId(l0.so), li = normId(l0.li), item = normId(l0.item), key = lineKey(so, li, item);
    const r0: Row = { key, so, li, item, qty: num(l0.qty) };
    try {
      // the line in a plan of the system (the latest), else checked with the shared reports
      const pl = await env.DB.prepare("SELECT week, key, date, plant, qty FROM plan WHERE key = ? ORDER BY COALESCE(date, '') DESC, rowid DESC LIMIT 1").bind(key).first<Row>();
      const week = pl ? String(pl.week) : 'DIAG';
      const date = pl ? String(pl.date ?? '') : '';
      const line: Row = pl ? { so, li, item, qty: pl.qty, plant: pl.plant, date: pl.date } : { so, li, item, qty: r0.qty, plant: null, date: null };
      const lrid = pl ? weekPlantRid(week, pl.plant) : '';
      const senv = await envFor(env, lrid);
      const c = await pickCandidates(senv, week, key, date, line, lrid) as unknown as Row;
      const rolls = (c.rolls as Row[]) || [];
      const need = r3(Math.max(0, Number(c.need) - Number(c.picked)));
      const auto = r3(Math.min(need, rolls.filter((x) => !x.needsConfirm && !x.pool).reduce((t, x) => t + Number(x.available || 0), 0)));
      const pool = r3(rolls.filter((x) => !x.needsConfirm && x.pool).reduce((t, x) => t + Number(x.available || 0), 0));
      const confirm = rolls.filter((x) => x.needsConfirm);
      const bl = new Map<string, { n: number; qty: number }>();
      for (const x of (c.blocked as Row[]) || []) {
        const w = String(x.why ?? '').replace(/^Barcode \S+ is not in Korber Inventory.*$/, 'Barcode not in Korber Inventory').replace(/^ZROLLMGT StorageBin .*/, 'ZROLLMGT StorageBin not allowed').replace(/^ZROLLMGT Status .*/, 'ZROLLMGT Status not UR')
          .replace(/^ZINSR has no SO .*/, 'ZINSR has no SO / LI / batch').replace(/^Korber Pick Id .*/, 'Korber Pick Id not 0 (WMS pick)').replace(/^TRANSFER NOTE (\S+): /, 'TN: ');
        const e = bl.get(w) ?? { n: 0, qty: 0 }; e.n++; e.qty = r3(e.qty + (Number(x.qty) || 0)); bl.set(w, e);
      }
      const st = (await senv.DB.prepare("SELECT sloc, batch, ur, qi, block FROM stock WHERE src = 'zmmbe' AND key = ? UNION ALL SELECT sloc, batch, ur, qi, block FROM stock_sent WHERE src = 'sent' AND key = ?").bind(key, key).all<Row>()).results;
      const byLoc = new Map<string, Row>();
      for (const x of st) { const k = `${normId(x.sloc)}|${normId(x.batch)}`; const e = byLoc.get(k) ?? { sloc: normId(x.sloc), batch: normId(x.batch), ur: 0, qi: 0, block: 0 }; e.ur = r3(Number(e.ur) + (Number(x.ur) || 0)); e.qi = r3(Number(e.qi) + (Number(x.qi) || 0)); e.block = r3(Number(e.block) + (Number(x.block) || 0)); byLoc.set(k, e); }
      const st1 = await getSettings(env);
      const zl = (await senv.DB.prepare('SELECT DISTINCT lot, batch, vendor_batch, qty, sloc FROM zinr WHERE so = ? AND li = ? AND material = ?').bind(so, li, item).all<Row>()).results;
      out.push({ ...r0, found: pl ? { week, plan: periodLabel(week), date: pl.date ?? null } : null, need, picked: r3(Number(c.picked) || 0), planQty: Number(c.planQty ?? line.qty) || 0, ur: Number(c.ur) || 0, sent: Number(c.sent) || 0,
        auto, pool, confirmN: confirm.length, confirmQty: r3(confirm.reduce((t, x) => t + Number(x.available || 0), 0)), confirmWhy: Array.from(new Set(confirm.flatMap((x) => (x.warnings as string[]) || []).map((w) => String(w).replace(/[\d.,]+/g, '#')))).slice(0, 3),
        rolls: rolls.length, manualN: ((c.manual as Row[]) || []).length, nobarcodeN: ((c.nobarcode as Row[]) || []).length, trim: !!c.trim,
        blocked: Array.from(bl, ([why, e]) => ({ why, n: e.n, qty: e.qty })).sort((a, b2) => b2.n - a.n),
        lots: zl.map((z) => ({ lot: z.lot, batch: normId(z.batch), vendor_batch: z.vendor_batch, qty: Number(z.qty) || 0, sloc: normId(z.sloc) })),
        stock: Array.from(byLoc.values()), plantLocs: st1.plantSlocs || [], tn: ((c.tn as Row[]) || []).map((t) => ({ tn: t.tn, qty: t.qty, picked: t.picked, ok: t.ok, why: t.why })),
        steps: ((c.steps as string[]) || []).slice(0, 14) });
    } catch (e) { out.push({ ...r0, error: e instanceof Error ? e.message : 'could not be checked' }); }
  }
  return json({ lines: out });
}

async function handlePlanReport(env: Env, req: Request) {
  await requireUser(env, req);
  // v177: kept until the data changes (an upload / plan / settings change, or a pick of one of its Materials) — the dashboard asks
  // for every Pick of the day at once, and working them all out together overloaded D1
  const sp = new URL(req.url).searchParams;
  return json(await revCached(env, `prep|${sp.get('rid') || ''}|${String(sp.get('plant') || '').trim().toUpperCase()}`, [], () => planReportOf(env, req)));
}
async function planReportOf(env: Env, req: Request) {
  const sp0 = new URL(req.url).searchParams;
  const rid = String(sp0.get('rid') || '');
  // a Pick (day plan round) or a week plan (2026-W43, optionally one plant of it)
  const isWeek = /^\d{4}-W\d{2}$/.test(rid);
  const wPlant = isWeek ? String(sp0.get('plant') || '').trim().toUpperCase() : '';
  const rnd = isWeek ? null : parseRound(rid);
  if (!rnd && !isWeek) throw new HttpError(400, 'Choose a Pick or a week.');
  const lines = (await env.DB.prepare(`SELECT key, so, li, item, date, COALESCE(plan_date, date) AS plan_date, qty, row_no, plant, remarks FROM plan WHERE week = ?1
    ${isWeek ? "AND plan_type = 'week' AND (?2 = '' OR upper(COALESCE(plant, '')) = ?2)" : ''} ORDER BY ${isWeek ? 'date, ' : ''}row_no`).bind(...(isWeek ? [rid, wPlant] : [rid])).all<Row>()).results;
  const plantCode = rnd ? rnd.plant : wPlant || (new Set(lines.map((l) => up(l.plant))).size === 1 ? up(lines[0]?.plant) : '');
  const pi = plantCode ? await env.DB.prepare('SELECT name FROM plant_info WHERE upper(code) = ?').bind(plantCode.toUpperCase()).first<{ name: string | null }>() : null;
  const plantName = (pi?.name || plantCode || '').toUpperCase().replace(/\s+/g, '');
  const name = rnd ? `${plantName || 'PLAN'}-${rnd.day.slice(8, 10)}` : `${plantName ? plantName + '-' : 'WEEK-'}${rid.slice(5)}`;
  const firstDay = rnd ? rnd.day : lines.map((l) => String(l.date ?? '')).filter(Boolean).sort()[0] ?? '';
  const SO_UR = "COALESCE(total - COALESCE(qi, 0) - COALESCE(block, 0), ur)";
  // each scope of reports: a Pick's own; a week plan: each plant's own (2026-W43@ASIALLINE), else the shared ones
  const ridOf = (l: Row) => (isWeek ? weekPlantRid(rid, l.plant) : rid);
  type Sc = { st: Map<string, Row>; tn: Map<string, Row>; pk: Map<string, Row>; hasSent: boolean; zm: boolean; tu: Map<string, { tnUr: number; tns: string[] }> };
  const scs = new Map<string, Sc>();
  for (const sr of Array.from(new Set(lines.map(ridOf)))) {
    const senv = await envFor(env, sr);
    const keys = JSON.stringify(Array.from(new Set(lines.filter((l) => ridOf(l) === sr).map((l) => String(l.key)))));
    const st = new Map((await senv.DB.prepare(`SELECT key, ROUND(SUM(${SO_UR}), 3) avail, ROUND(SUM(CASE WHEN src = 'sent' THEN ${SO_UR} ELSE 0 END), 3) sent,
        ROUND(SUM(COALESCE(qi, 0)), 3) qi, ROUND(SUM(COALESCE(block, 0)), 3) block, ROUND(SUM(CASE WHEN src = 'zmmbe' THEN ur ELSE 0 END), 3) wh_ur,
        ROUND(SUM(CASE WHEN src = 'sent' THEN COALESCE(qi, 0) ELSE 0 END), 3) qi_sent, ROUND(SUM(CASE WHEN src = 'sent' THEN COALESCE(block, 0) ELSE 0 END), 3) block_sent,
        ROUND(SUM(CASE WHEN src = 'zmmbe' THEN COALESCE(assigned, 0) ELSE 0 END), 3) assigned
      FROM (SELECT src, key, total, qi, block, ur, assigned FROM stock WHERE src = 'zmmbe' UNION ALL SELECT src, key, total, qi, block, ur, assigned FROM stock_sent) WHERE key IN (SELECT value FROM json_each(?)) GROUP BY key`).bind(keys).all<Row>()).results.map((x) => [String(x.key), x]));
    const tn = new Map<string, Row>();
    for (const x of (await senv.DB.prepare(`SELECT to_so, to_li, material, GROUP_CONCAT(DISTINCT tn) tn, ROUND(SUM(qty), 3) tn_qty, ROUND(SUM(tqty), 3) tn_tqty, GROUP_CONCAT(DISTINCT status) tn_status FROM ztrr GROUP BY to_so, to_li, material`).all<Row>()).results)
      tn.set(`${x.to_so}|${x.to_li}|${x.material}`, x);
    // picks after the latest ZMMBE upload are not in its ALRADY SEND yet (the same rule as the pick's "to pick")
    const zAt = await zBaseAt(env, sr, (await env.DB.prepare("SELECT MAX(uploaded_at) at FROM uploads WHERE src = 'zmmbe' AND rid IN (?1, '') ORDER BY (rid = ?1) DESC").bind(sr).first<{ at: string | null }>())?.at ?? '');
    const pk = new Map((await env.DB.prepare('SELECT line, ROUND(SUM(qty), 3) q, ROUND(SUM(CASE WHEN at > ?2 THEN qty ELSE 0 END), 3) qa, COUNT(DISTINCT pallet) n FROM picks WHERE week = ?1 AND cancelled_at IS NULL GROUP BY line').bind(rid, zAt).all<Row>()).results.map((x) => [String(x.line), x]));
    const tu = await tnUrOf(env, senv, sr, JSON.parse(keys) as string[]);
    scs.set(sr, { tu, st, tn, pk, hasSent: !!(await senv.DB.prepare('SELECT /*exact*/ 1 FROM stock_sent LIMIT 1').first()), zm: !!(await senv.DB.prepare("SELECT /*exact*/ 1 FROM stock WHERE src = 'zmmbe' LIMIT 1").first()) });
  }
  const scList = Array.from(scs.values());
  const hasSent = scList.some((x) => x.hasSent), zm = scList.some((x) => x.zm), hasTrr = scList.some((x) => x.tn.size > 0 || x.tu.size > 0);
  const rows = lines.map((l) => {
    const S = scs.get(ridOf(l))!;
    const x = S.st.get(String(l.key)), t = S.tn.get(String(l.key)), p0 = S.pk.get(`${l.key}|${l.date ?? ''}`), u0 = S.tu.get(String(l.key));
    const avail = Number(x?.avail ?? 0), sent = Number(x?.sent ?? 0), qty = Number(l.qty);
    const pending = r3(qty - sent);
    // POSIBAL PENDING: the warehouse has free UR for it — UR = Total − QI − Block − Assigned (an Assigned Qty is not free to send)
    const possible = pending > 1e-4 && avail - sent > 1e-4 && Number(x?.wh_ur ?? 0) > 1e-4 ? pending : null;
    // the balance still to pick: the plan QTY − what this line picked (ALRADY SEND / POSIBAL PENDING do not lower it)
    const pq = p0 ? Number(p0.q) : 0;
    const left = Math.max(0, r3(qty - pq));
    return { left, unic: `${l.so}${l.li}${l.item}A`, so: l.so, li: l.li, item: l.item, date: l.plan_date, pick_date: l.date, qty, avail: r3(avail), sent: r3(sent), pending, possible,
      qi: r3(Number(x?.qi ?? 0)), block: r3(Number(x?.block ?? 0)), qi_sent: r3(Number(x?.qi_sent ?? 0)), block_sent: r3(Number(x?.block_sent ?? 0)), tn: t?.tn ?? (u0?.tns.length ? u0.tns.join(',') : null), tn_qty: t ? Number(t.tn_qty) : null, tn_status: t?.tn_status ?? null, tn_ur: u0 ? u0.tnUr : 0,
      wh: r3(avail - sent), wh_ur: r3(Number(x?.wh_ur ?? 0)), assigned: r3(Number(x?.assigned ?? 0)), picked: p0 ? Number(p0.q) : 0, rolls: p0 ? Number(p0.n) : 0, key: l.key, plant: l.plant, remarks: l.remarks };
  });
  const sum = (f: (r: typeof rows[number]) => number) => r3(rows.reduce((t0, r) => t0 + f(r), 0));
  const weekPlants = isWeek ? (await env.DB.prepare("SELECT DISTINCT upper(COALESCE(plant, '')) p FROM plan WHERE week = ? AND plan_type = 'week' ORDER BY 1").bind(rid).all<{ p: string }>()).results.map((x) => x.p).filter(Boolean) : [];
  return ({ rid, name, day: firstDay, plant: plantCode || null, week: isWeek, plants: weekPlants, hasZmmbe: zm, hasSent, hasTrr, rows,
    totals: { lines: rows.length, qty: sum((r) => r.qty), avail: sum((r) => r.avail), sent: sum((r) => r.sent), pending: sum((r) => Math.max(0, r.pending)), possible: sum((r) => r.possible ?? 0),
      possibleLines: rows.filter((r) => r.possible).length, qi: sum((r) => r.qi), block: sum((r) => r.block), tnLines: rows.filter((r) => r.tn).length, tnUr: sum((r) => r.tn_ur), picked: sum((r) => r.picked) } } as Record<string, unknown>);
}

async function handleZroll(env: Env, req: Request) {
  await requireUser(env, req);
  const sp = new URL(req.url).searchParams;
  const rid = scopeRid(sp.get('rid'));
  const senv = await envFor(env, rid);
  const st = await getSettings(env);
  const rule = binRule(st), bin = rule.label;
  // ?1: the bin (only one) or the bins that are not picked from (JSON)
  const binArg = rule.mode === 'only' ? rule.only : JSON.stringify(rule.ex);
  const binSql = rule.mode === 'only' ? "replace(upper(COALESCE(z.bin, '')), ' ', '') = ?1" : "replace(upper(COALESCE(z.bin, '')), ' ', '') NOT IN (SELECT value FROM json_each(?1))";
  const q = up(sp.get('q')).trim();
  const state = sp.get('state') || 'all';
  const limit = Math.max(1, Math.min(2000, Number(sp.get('limit')) || 500));
  const hasStatus = !!(await senv.DB.prepare("SELECT /*exact*/ 1 FROM zroll WHERE COALESCE(status, '') <> '' LIMIT 1").first());
  const K = "(k.pallet = z.barcode OR (z.pcore IS NOT NULL AND k.pcore = z.pcore))";
  const cte = `WITH x AS (SELECT z.barcode, z.bin, z.material, z.batch, z.qty, z.uom, z.sloc, z.plant, z.so, z.li, z.status,
      ${binSql} AS bin_at,
      (?4 = 0 OR replace(replace(upper(COALESCE(z.status, '')), ' ', ''), '-', '') IN ('UR', 'UNRESTRICTED', 'UNRESTRICTEDUSE', 'UNRESTRICTEDSTOCK', 'UNREST')) AS st_ok,
      (SELECT s.so || ' / ' || s.li FROM stock s WHERE s.src = 'zmmbe' AND s.batch = z.batch AND s.ur > 0 LIMIT 1) AS zm_line,
      (SELECT c.lot FROM zcoment c WHERE c.barcode = z.barcode LIMIT 1) AS zc_lot,
      (SELECT c.batch FROM zcoment c WHERE c.barcode = z.barcode LIMIT 1) AS zc_batch,
      (SELECT c.shade FROM zcoment c WHERE c.barcode = z.barcode LIMIT 1) AS zc_shade,
      (SELECT k.pallet FROM korber k WHERE ${K} LIMIT 1) AS k_pallet,
      (SELECT k.qty FROM korber k WHERE ${K} LIMIT 1) AS k_qty,
      (SELECT k.item FROM korber k WHERE ${K} LIMIT 1) AS k_item,
      (SELECT COALESCE(NULLIF(k.pick_id, ''), '0') FROM korber k WHERE ${K} LIMIT 1) AS k_pick,
      (SELECT ROUND(SUM(p.qty), 3) FROM picks p WHERE p.pallet = z.barcode AND p.cancelled_at IS NULL) AS picked,
      EXISTS (SELECT 1 FROM pick_reject r WHERE r.pallet = z.barcode) AS rejected
    FROM zroll z WHERE (?2 = '' OR z.barcode LIKE '%' || ?2 || '%' OR z.material LIKE '%' || ?2 || '%' OR z.batch LIKE '%' || ?2 || '%' OR upper(COALESCE(z.bin, '')) LIKE '%' || ?2 || '%' OR upper(COALESCE(z.status, '')) LIKE '%' || ?2 || '%')),
    y AS (SELECT *, (bin_at AND st_ok) AS bin_ok FROM x)`;
  const sum = await senv.DB.prepare(`${cte} SELECT COUNT(*) n, SUM(bin_at) bin, SUM(st_ok) st, SUM(zm_line IS NOT NULL) zm, SUM(zc_lot IS NOT NULL) zc, SUM(k_qty IS NOT NULL) korber,
      SUM(bin_ok AND k_qty IS NOT NULL AND k_pick = '0' AND NOT rejected) ok,
      SUM(bin_ok AND k_qty IS NOT NULL AND k_pick = '0' AND NOT rejected AND COALESCE(picked, 0) < k_qty - 0.0005) open FROM y`).bind(binArg, q, 0, hasStatus ? 1 : 0).first<Row>();
  const where = state === 'ok' ? "bin_ok AND k_qty IS NOT NULL AND k_pick = '0' AND NOT rejected" : state === 'bin' ? 'NOT bin_at' : state === 'status' ? 'NOT st_ok'
    : state === 'nozm' ? 'zm_line IS NULL' : state === 'nozc' ? 'zc_lot IS NULL' : state === 'nokorber' ? 'k_qty IS NULL' : '1';
  const rows = (await senv.DB.prepare(`${cte} SELECT * FROM y WHERE ${where} ORDER BY bin_ok DESC, barcode LIMIT ?3`).bind(binArg, q, limit, hasStatus ? 1 : 0).all<Row>()).results;
  const upl = await env.DB.prepare("SELECT file_name, row_count, uploaded_by, uploaded_at, rid FROM uploads WHERE src = 'zroll' AND rid IN (?1, '') ORDER BY (rid = ?1) DESC, id DESC LIMIT 1").bind(rid).first<Row>();
  return json({ rid, bin, hasStatus, gate: st.rollGate !== false, upload: upl ?? null, summary: sum, rows });
}

/**
 * v284 (API 188) — the store map on the Dashboard: the ZROLLMGT rolls of the plan in view, by StorageBin.
 *   GET /api/storemap?rids=a,b          → {bins:[{bin,n,qty,mats,tn,nonur,ok}], picked:[{bin,n,qty}], rule, at}
 *   GET /api/storemap?rids=a,b&bin=C-18 → {bin, rolls:[{barcode,material,batch,qty,uom,status,tn,picked}]}
 * Read only. A roll in two of the Picks is counted once (by barcode). The rolls by bin are kept per Pick until a new
 * ZROLLMGT is uploaded for it, so opening the Dashboard again reads only the uploads row and the picks of the plan.
 */
const smapCache = new Map<string, { at: string; rolls: Row[] }>();
const binKey = (v: unknown) => up(v).replace(/\s+/g, '');
async function handleStoreMap(env: Env, req: Request) {
  await requireUser(env, req);
  const sp = new URL(req.url).searchParams;
  const rids = Array.from(new Set(String(sp.get('rids') || '').split(',').map((x) => scopeRid(x.trim())).filter(Boolean))).slice(0, 8);
  if (!rids.length) rids.push('');
  const one = binKey(sp.get('bin'));
  const isUr = (st: unknown) => { const v = up(st).replace(/[\s-]+/g, ''); return !v || ['UR', 'UNRESTRICTED', 'UNRESTRICTEDUSE', 'UNRESTRICTEDSTOCK', 'UNREST'].includes(v); };
  const rule = binRule(await getSettings(env));
  const rolls = new Map<string, Row>();
  let at = '';
  for (const rid of rids) {
    const senv = await envFor(env, rid);
    if (one) {
      const zr = (await senv.DB.prepare("SELECT barcode, bin, material, batch, qty, uom, status, tn FROM zroll WHERE replace(upper(COALESCE(bin, '')), ' ', '') = ? ORDER BY barcode LIMIT 400").bind(one).all<Row>()).results;
      for (const z of zr) if (!rolls.has(String(z.barcode))) rolls.set(String(z.barcode), z);
      continue;
    }
    const zAt = (await env.DB.prepare("SELECT MAX(uploaded_at) at FROM uploads WHERE src = 'zroll' AND rid IN (?1, '')").bind(rid).first<{ at: string | null }>())?.at ?? '';
    if (zAt > at) at = zAt;
    const key = `${env.DIV || 'active'}|${rid}`;
    let c = smapCache.get(key);
    if (!c || c.at !== zAt) {
      c = { at: zAt, rolls: (await senv.DB.prepare('SELECT barcode, bin, material, qty, status, tn FROM zroll').all<Row>()).results };
      smapCache.set(key, c);
      if (smapCache.size > 40) smapCache.delete(smapCache.keys().next().value as string);
    }
    for (const z of c.rolls) if (!rolls.has(String(z.barcode))) rolls.set(String(z.barcode), z);
  }
  // the rolls this plan picked (saved picks of these Picks)
  const pk = new Map<string, number>();
  if (rids[0]) for (const x of (await env.DB.prepare('SELECT pallet, ROUND(SUM(qty), 3) q FROM picks WHERE week IN (SELECT value FROM json_each(?)) AND cancelled_at IS NULL GROUP BY pallet').bind(JSON.stringify(rids)).all<{ pallet: string; q: number }>()).results) pk.set(up(x.pallet), Number(x.q) || 0);
  if (one) {
    const list = Array.from(rolls.values()).map((z) => ({ barcode: z.barcode, material: z.material, batch: z.batch, qty: Number(z.qty) || 0, uom: z.uom ?? null, status: z.status ?? null, tn: z.tn && String(z.tn).replace(/^\||\|$/g, '') || null, picked: pk.get(up(z.barcode)) ?? 0 }));
    return json({ bin: one, ok: rule.ok(one), rolls: list });
  }
  const bins = new Map<string, { bin: string; n: number; qty: number; mats: Set<string>; tn: number; nonur: number }>();
  const picked = new Map<string, { bin: string; n: number; qty: number }>();
  for (const z of rolls.values()) {
    const b = binKey(z.bin) || '(NO BIN)';
    let o = bins.get(b);
    if (!o) bins.set(b, o = { bin: b, n: 0, qty: 0, mats: new Set(), tn: 0, nonur: 0 });
    o.n++; o.qty += Number(z.qty) || 0; o.mats.add(String(z.material ?? ''));
    if (z.tn && String(z.tn).replace(/\|/g, '')) o.tn++;
    if (!isUr(z.status)) o.nonur++;
    const q = pk.get(up(z.barcode));
    if (q !== undefined) { let p0 = picked.get(b); if (!p0) picked.set(b, p0 = { bin: b, n: 0, qty: 0 }); p0.n++; p0.qty += q; }
  }
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  return json({
    at, rule: { mode: rule.mode, label: rule.label },
    bins: Array.from(bins.values()).map((o) => ({ bin: o.bin, n: o.n, qty: r3(o.qty), mats: o.mats.size, tn: o.tn, nonur: o.nonur, ok: rule.ok(o.bin) })),
    picked: Array.from(picked.values()).map((o) => ({ ...o, qty: r3(o.qty) })).sort((a, b) => b.n - a.n),
  });
}

/**
 * v195 (API 131) — picking a Pick's balance again after new reports, and completing balances by hand:
 *   GET  /api/repick?rids=a,b      → {jobs, runs, base, close} of those Picks (plans)
 *   POST /api/repick {action:'run', rid, base:[{key,date,qty,ur,qi,block}]}
 *        Pick all matched starts: the first run of a Pick keeps each line's UR / QI / Block as the "first UR"; a later run is a
 *        new "balance pick" only when a report was uploaded since the last run began (otherwise the same run goes on)
 *   POST /api/repick {action:'close', rid, cat, lines:[{key,date,qty,plant}]}   the balance of these lines completed as
 *        Block / QI / Dispatched / Shortage (the balance is added to that category and becomes 0)
 *   POST /api/repick {action:'reopen', rid, lines:[{key,date}]}                 undo
 * Nothing here changes a pick or the matching: the picks of a run are the picks saved after it began.
 */
const BAL_CATS = ['block', 'qi', 'dispatched', 'shortage'];
/**
 * v196 (API 132): a Korber file of pallets picked OUTSIDE this system (only those pallets; Actual Qty = the QTY taken).
 * Each row counts as a pick of that pallet (palletPicksMany), so the system does not pick that QTY again — every Pick,
 * every day. An upload is one batch: it can be removed (undo) and the QTY is free again.
 *   POST   /api/used {fileName, rows:[{pallet,item,lot,qty}]}  → {batch, pallets, qty, over, unknown}
 *   GET    /api/used                                           → the uploads (batches); ?batch= its rows
 *   DELETE /api/used?batch=                                    → undo
 */
async function handleUsed(env: Env, req: Request) {
  const url = new URL(req.url);
  if (req.method === 'GET') {
    await requireUser(env, req);
    const b = url.searchParams.get('batch');
    if (b) return json({ rows: (await env.DB.prepare('SELECT pallet, item, lot, qty FROM pallet_used WHERE batch = ? ORDER BY id').bind(b).all<Row>()).results });
    return json({ batches: (await env.DB.prepare('SELECT batch, MAX(file_name) file_name, MAX(by_user) by_user, MAX(at) at, COUNT(*) n, ROUND(SUM(qty), 3) qty FROM pallet_used GROUP BY batch ORDER BY MAX(at) DESC LIMIT 200').all<Row>()).results });
  }
  const s = await requireUser(env, req, 'editor');
  if (req.method === 'DELETE') {
    const b = url.searchParams.get('batch') || '';
    const n = await env.DB.prepare('SELECT COUNT(*) n, ROUND(SUM(qty), 3) q, MAX(file_name) f FROM pallet_used WHERE batch = ?').bind(b).first<Row>();
    if (!Number(n?.n)) throw new HttpError(404, 'That upload is not there any more.');
    await env.DB.batch([
      env.DB.prepare('DELETE FROM pallet_used WHERE batch = ?').bind(b),
      env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'picked-pallets', `Removed ${n?.f ?? ''}: ${n?.n} pallet${Number(n?.n) === 1 ? '' : 's'}, ${n?.q} QTY free again`),
    ]);
    await broadcast(env, { type: 'data', src: 'used', by: s.u, rows: Number(n?.n) });
    return json({ ok: true, removed: Number(n?.n), qty: Number(n?.q) });
  }
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
  const b = (await req.json()) as { fileName?: string; rows?: { pallet?: unknown; item?: unknown; lot?: unknown; qty?: unknown }[]; check?: boolean; pickIds?: string[] };
  if (b.check) {
    // v218: before a Packing List is saved — per pallet what the system already has (live system picks, earlier picked-pallets
    // uploads, the Korber QTY) and which of the PL's Pick IDs are this system's Picks (their picks are counted already)
    const pals = Array.from(new Set((b.rows || []).map((r) => up(r.pallet)).filter(Boolean))).slice(0, 20000);
    const info: Record<string, { sys: number; used: number; korber: number | null; sysQ: number[]; usedQ: number[] }> = {};
    for (const pl of pals) info[pl] = { sys: 0, used: 0, korber: null, sysQ: [], usedQ: [] };
    for (let i = 0; i < pals.length; i += 400) {
      const j = JSON.stringify(pals.slice(i, i + 400));
      for (const x of (await env.DB.prepare('SELECT upper(pallet) p, qty q FROM picks WHERE cancelled_at IS NULL AND upper(pallet) IN (SELECT value FROM json_each(?))').bind(j).all<Row>()).results) { const o = info[String(x.p)]; if (o) { o.sys = r3(o.sys + (Number(x.q) || 0)); o.sysQ.push(r3(Number(x.q) || 0)); } }
      for (const x of (await env.DB.prepare('SELECT upper(pallet) p, qty q FROM pallet_used WHERE upper(pallet) IN (SELECT value FROM json_each(?))').bind(j).all<Row>()).results) { const o = info[String(x.p)]; if (o) { o.used = r3(o.used + (Number(x.q) || 0)); o.usedQ.push(r3(Number(x.q) || 0)); } }
      for (const x of (await env.DB.prepare('SELECT upper(pallet) p, MAX(qty) q FROM korber WHERE upper(pallet) IN (SELECT value FROM json_each(?)) GROUP BY upper(pallet)').bind(j).all<Row>()).results) if (info[String(x.p)]) info[String(x.p)].korber = Number(x.q) || 0;
    }
    const ids = Array.from(new Set((b.pickIds || []).map((x) => String(x ?? '').trim().toUpperCase()).filter(Boolean))).slice(0, 200);
    const known = ids.length ? (await env.DB.prepare('SELECT uid, rid FROM pick_uid WHERE uid IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)).all<Row>()).results.map((x) => ({ uid: String(x.uid), rid: String(x.rid) })) : [];
    return json({ ok: true, pallets: info, picks: known });
  }
  const rows0 = (b.rows || []).map((r) => ({ pallet: up(r.pallet), item: normId(r.item), lot: String(r.lot ?? '').trim(), qty: r3(Number(String(r.qty ?? '').replace(/,/g, '')) || 0) })).filter((r) => r.pallet && r.qty > 0);
  if (!rows0.length) throw new HttpError(400, 'No pallet with an Actual Qty above 0 in the file.');
  // v219: never a duplicate — a pallet row with the same QTY the system already has for that pallet (an earlier picked-pallets
  // row, a system pick, or all the pallet's system picks together), or a second same row in this file, is not saved
  const have = new Map<string, number[]>();
  {
    const pals0 = Array.from(new Set(rows0.map((r) => r.pallet)));
    const sysSum = new Map<string, number>();
    for (let i = 0; i < pals0.length; i += 400) {
      const j = JSON.stringify(pals0.slice(i, i + 400));
      for (const x of (await env.DB.prepare('SELECT upper(pallet) p, qty q FROM picks WHERE cancelled_at IS NULL AND upper(pallet) IN (SELECT value FROM json_each(?))').bind(j).all<Row>()).results) { const k = String(x.p), q = r3(Number(x.q) || 0); have.set(k, [...(have.get(k) ?? []), q]); sysSum.set(k, r3((sysSum.get(k) ?? 0) + q)); }
      for (const x of (await env.DB.prepare('SELECT upper(pallet) p, qty q FROM pallet_used WHERE upper(pallet) IN (SELECT value FROM json_each(?))').bind(j).all<Row>()).results) { const k = String(x.p); have.set(k, [...(have.get(k) ?? []), r3(Number(x.q) || 0)]); }
    }
    for (const [k, q] of Array.from(sysSum.entries())) have.set(k, [...(have.get(k) ?? []), q]);
  }
  const rows: typeof rows0 = [];
  let dup = 0;
  for (const r of rows0) {
    const hs = have.get(r.pallet) ?? [];
    if (hs.some((q) => Math.abs(q - r.qty) <= 0.0005)) { dup++; continue; }
    hs.push(r.qty); have.set(r.pallet, hs); rows.push(r);
  }
  if (!rows.length) throw new HttpError(409, `Nothing new: all ${dup} pallet row${dup === 1 ? '' : 's'} are already in the system (the same pallet and QTY) — not saved again.`);
  if (rows.length > 20000) throw new HttpError(400, 'Too many rows (20 000 at most).');
  // what each pallet has now (before this upload): QTY over it is still saved, and reported
  const ppm = await palletPicksMany(env, Array.from(new Set(rows.map((r) => r.pallet))));
  const kq = new Map<string, number>();
  const pals = Array.from(new Set(rows.map((r) => r.pallet)));
  for (let i = 0; i < pals.length; i += 400) for (const k of (await env.DB.prepare('SELECT pallet, MAX(qty) q FROM korber WHERE pallet IN (SELECT value FROM json_each(?)) GROUP BY pallet').bind(JSON.stringify(pals.slice(i, i + 400))).all<Row>()).results) kq.set(up(k.pallet), Number(k.q) || 0);
  let over = 0, unknown = 0;
  const sum = new Map<string, number>();
  for (const r of rows) sum.set(r.pallet, r3((sum.get(r.pallet) ?? 0) + r.qty));
  for (const [pl, q] of Array.from(sum.entries())) {
    const h = ppm.get(pl);
    const have = h && h.picks.length ? Math.max(0, r3((h.base ?? h.full ?? 0) - h.before)) : kq.get(pl);
    if (have === undefined) unknown++; else if (q > have + 0.0005) over++;
  }
  const at = now(), batch = 'U' + Date.now().toString(36), fn = String(b.fileName || 'Korber picked pallets').slice(0, 120);
  const stmts = rows.map((r) => env.DB.prepare('INSERT INTO pallet_used (batch, pallet, item, lot, qty, file_name, by_user, at) VALUES (?,?,?,?,?,?,?,?)').bind(batch, r.pallet, r.item || null, r.lot || null, r.qty, fn, s.u, at));
  const qty = r3(rows.reduce((t, r) => t + r.qty, 0));
  stmts.push(env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(at, s.u, 'picked-pallets', `${fn}: ${sum.size} pallet${sum.size === 1 ? '' : 's'}, ${qty} QTY saved as picked (not picked again)`));
  for (let i = 0; i < stmts.length; i += 90) await env.DB.batch(stmts.slice(i, i + 90));
  await broadcast(env, { type: 'data', src: 'used', by: s.u, rows: rows.length });
  return json({ ok: true, batch, pallets: sum.size, rows: rows.length, qty, over, unknown, dup });
}

/**
 * v196 (API 132): the data API — read-only, with an API key the Admin makes in Settings (shown once, kept only as a hash,
 * revoked any time). Users / passwords / keys are never in it.
 *   GET /api/ext/v1                    → what there is
 *   GET /api/ext/v1/plan   ?type=day&day=YYYY-MM-DD[&round=<Pick>]  |  ?type=week&week=YYYY-Www   — plan lines + status
 *   GET /api/ext/v1/picks  ?day=YYYY-MM-DD | ?from=&to= (pick days, 62 at most) [&pick=<Pick>] [&cancelled=1]  — picked rolls
 *   &format=csv for CSV (default JSON) · &div=kreeda for MAS Kreeda · the key: header X-API-Key (or Authorization: Bearer, or &key=)
 */
const sha256hex = async (t: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(t)))).map((b) => b.toString(16).padStart(2, '0')).join('');
async function handleApiKeys(env: Env, req: Request) {
  const s = await requireUser(env, req, 'admin');
  const db = env.MAIN ?? env.DB;
  if (req.method === 'GET') return json({ keys: (await db.prepare('SELECT id, name, prefix, created_by, created_at, last_used_at, uses, revoked_at FROM api_key ORDER BY id DESC').all<Row>()).results });
  if (req.method === 'POST') {
    const b = (await req.json()) as { name?: string };
    const name = String(b.name ?? '').trim().slice(0, 60);
    if (!name) throw new HttpError(400, 'Give the key a name (who / what uses it).');
    const rnd = b64url(crypto.getRandomValues(new Uint8Array(24)).buffer as ArrayBuffer).replace(/[^A-Za-z0-9]/g, '');
    const prefix = rnd.slice(0, 8), key = `mas_${prefix}_${rnd.slice(8)}`;
    await db.batch([
      db.prepare('INSERT INTO api_key (name, prefix, hash, created_by, created_at) VALUES (?,?,?,?,?)').bind(name, prefix, await sha256hex(key), s.u, now()),
      db.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'api-key', `Made data API key "${name}" (mas_${prefix}_…)`),
    ]);
    return json({ ok: true, name, key, prefix });
  }
  if (req.method === 'DELETE') {
    const id = Number(new URL(req.url).searchParams.get('id'));
    const k = await db.prepare('SELECT name, prefix FROM api_key WHERE id = ? AND revoked_at IS NULL').bind(id).first<Row>();
    if (!k) throw new HttpError(404, 'No such key (or revoked already).');
    await db.batch([
      db.prepare('UPDATE api_key SET revoked_at = ? WHERE id = ?').bind(now(), id),
      db.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'api-key', `Revoked data API key "${k.name}" (mas_${k.prefix}_…)`),
    ]);
    return json({ ok: true });
  }
  throw new HttpError(405, 'Method not allowed.');
}
const csvOf = (head: string[], rows: Row[]) => {
  const q = (v: unknown) => { if (v === null || v === undefined) return ''; const t = String(v); return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  return [head.join(','), ...rows.map((r) => head.map((h) => q(r[h])).join(','))].join('\r\n');
};
const PLAN_FIELDS = ['pick', 'pick_uid', 'job_id', 'plan_type', 'date', 'plant', 'so', 'li', 'item', 'qty', 'ur', 'qi', 'block', 'kfc_ur', 'pfc_ur', 'picked', 'picked_rolls', 'dispatched', 'balance', 'status', 'remarks', 'comment', 'vehicle', 'tn_number', 'tn_qty', 'updated_by', 'updated_at', 'last_pick_at'];
const PICK_FIELDS = ['pick_id', 'pick_req', 'pick_no', 'pick', 'pick_uid', 'job_id', 'pick_day', 'at', 'by_user', 'kind', 'so', 'li', 'item', 'pallet', 'lot', 'insp_lot', 'batch', 'shade', 'qty', 'roll_qty', 'partial', 'tn', 'cancelled_at'];
async function handleExt(env: Env, req: Request, p: string) {
  if (req.method !== 'GET') throw new HttpError(405, 'The data API is read-only (GET).');
  const url = new URL(req.url), sp = url.searchParams;
  const h = req.headers.get('Authorization') || '';
  const key = (req.headers.get('X-API-Key') || (h.startsWith('Bearer mas_') ? h.slice(7) : '') || sp.get('key') || '').trim();
  if (!/^mas_[A-Za-z0-9]{8}_[A-Za-z0-9]{10,}$/.test(key)) throw new HttpError(401, 'API key needed: header X-API-Key (Settings → Data API).');
  const db = env.MAIN ?? env.DB;
  const k = await db.prepare('SELECT id, name FROM api_key WHERE hash = ? AND revoked_at IS NULL').bind(await sha256hex(key)).first<{ id: number; name: string }>();
  if (!k) throw new HttpError(401, 'This API key is not valid (or was revoked).');
  try { await db.prepare('UPDATE api_key SET last_used_at = ?, uses = COALESCE(uses, 0) + 1 WHERE id = ?').bind(now(), k.id).run(); } catch { /* only a count */ }
  const csv = (sp.get('format') || '').toLowerCase() === 'csv';
  const out = (name: string, head: string[], rows: Row[], meta: Record<string, unknown>) => csv
    ? new Response(csvOf(head, rows), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `inline; filename="${name}.csv"`, 'Cache-Control': 'no-store' } })
    : json({ ok: true, ...meta, count: rows.length, fields: head, rows: rows.map((r) => Object.fromEntries(head.map((f) => [f, r[f] ?? null]))) });
  const jobs = async (rids: string[]) => new Map((rids.length ? (await env.DB.prepare('SELECT rid, job_id FROM pick_job WHERE rid IN (SELECT value FROM json_each(?))').bind(JSON.stringify(Array.from(new Set(rids)))).all<Row>()).results : []).map((j) => [String(j.rid), String(j.job_id)]));
  const what = p.replace(/^\/api\/ext\/v1\/?/, '');
  if (!what) return json({ ok: true, api: 'MAS shade tracker data API', version: API_VERSION, key: k.name, system: env.DIV ?? 'active',
    endpoints: { plan: '/api/ext/v1/plan?type=day&day=YYYY-MM-DD[&round=<Pick id>]  or  ?type=week&week=YYYY-Www', picks: '/api/ext/v1/picks?day=YYYY-MM-DD  or  ?from=YYYY-MM-DD&to=YYYY-MM-DD [&pick=<Pick id>] [&cancelled=1]' },
    options: { format: 'csv (default json)', div: 'kreeda (default active)', key: 'header X-API-Key: <key>' } });
  if (what === 'plan') {
    // the plan lines as the website shows them: the pull plan, read as a read-only user for this one request
    const type = sp.get('type') === 'week' ? 'week' : 'day';
    const q = new URLSearchParams({ type });
    for (const x of ['day', 'week', 'round']) { const v = sp.get(x); if (v) q.set(x, v); }
    const tok = await signToken(env, { u: `api:${k.name}`, role: 'viewer', exp: Date.now() + 120e3 });
    const r = await handlePullPlan(env, new Request(`${url.origin}/api/pullplan?${q}`, { headers: { Authorization: `Bearer ${tok}` } }));
    const d = (await r.json()) as { rows?: Row[]; day?: string | null; week?: string | null; type?: string };
    const rows0 = d.rows ?? [];
    const jm = await jobs(rows0.map((x) => String(x.week)));
    const um = await ensureUids(env, rows0.map((x) => String(x.week)));
    const rows = rows0.map((x) => ({ ...x, pick: x.week, pick_uid: um.get(String(x.week)) ?? null, job_id: jm.get(String(x.week)) ?? null, plan_type: type }) as Row);
    return out(`plan_${type === 'day' ? d.day ?? sp.get('day') ?? '' : d.week ?? sp.get('week') ?? ''}`, PLAN_FIELDS, rows, { type, day: d.day ?? null, week: d.week ?? null });
  }
  if (what === 'picks') {
    const day = sp.get('day'), from = sp.get('from') || day, to = sp.get('to') || day, pick = sp.get('pick');
    if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw new HttpError(400, 'Give ?day=YYYY-MM-DD or ?from=YYYY-MM-DD&to=YYYY-MM-DD (pick days).');
    if ((Date.parse(to) - Date.parse(from)) / 864e5 > 62) throw new HttpError(400, '62 days at most per call.');
    const rows0 = (await env.DB.prepare(`SELECT p.id pick_id, p.req_id pick_req, r.pick_no, p.week pick, p.day pick_day, p.at, p.by_user, r.kind, p.so, p.li, p.item, p.pallet, p.lot, p.insp_lot, p.batch, p.shade, p.qty, p.roll_qty, p.partial, p.tn, p.cancelled_at
      FROM picks p LEFT JOIN pick_req r ON r.id = p.req_id WHERE p.day BETWEEN ?1 AND ?2 AND (?3 IS NULL OR p.week = ?3) AND (?4 = 1 OR p.cancelled_at IS NULL) ORDER BY p.id LIMIT 50001`).bind(from, to, pick, sp.get('cancelled') === '1' ? 1 : 0).all<Row>()).results;
    if (rows0.length > 50000) throw new HttpError(400, 'More than 50 000 rows: ask for fewer days.');
    const jm = await jobs(rows0.map((x) => String(x.pick)));
    const um = await ensureUids(env, rows0.map((x) => String(x.pick)));
    return out(`picks_${from}${to !== from ? '_' + to : ''}`, PICK_FIELDS, rows0.map((x) => ({ ...x, pick_uid: um.get(String(x.pick)) ?? null, job_id: jm.get(String(x.pick)) ?? null }) as Row), { from, to, pick: pick ?? null });
  }
  throw new HttpError(404, 'Unknown data API path — GET /api/ext/v1 lists them.');
}

/**
 * v197 (API 133): the ZMMBE time the "picked since then" counts from. Normally the latest ZMMBE upload: picks before it are
 * taken as already out of its UR. But once a Pick's first Pick all matched has run (its first UR), a ZMMBE uploaded again
 * that day (QI / Block released) still has the rolls picked since the first one in its UR — SAP moves them only when they
 * go to the plant. So for that Pick the count starts at the ZMMBE that was current when its first run began: released
 * QI / Block can be picked, a roll already picked is not counted as UR a second time.
 */
const zBaseMemo = new Map<string, { v: string; t: number }>();
async function zBaseAt<T extends string | null | undefined>(env: Env, rid: string | null | undefined, zAt: T): Promise<T | string> {
  if (!rid || !zAt) return zAt;
  // the same Pick and ZMMBE time always give the same answer: kept a minute (Pick all matched asks for every line)
  const mk = `${env.DIV ?? ''}|${rid}|${zAt}`, m = zBaseMemo.get(mk);
  if (m && Date.now() - m.t < 60e3) return m.v;
  const v = await zBaseAt0(env, rid, zAt);
  if (zBaseMemo.size > 500) zBaseMemo.clear();
  zBaseMemo.set(mk, { v: String(v), t: Date.now() });
  return v;
}
async function zBaseAt0<T extends string | null | undefined>(env: Env, rid: string, zAt: T): Promise<T | string> {
  try {
    const r1 = await env.DB.prepare('SELECT started_at FROM pick_run WHERE rid = ? AND n = 1').bind(rid).first<{ started_at: string }>();
    if (!r1 || String(r1.started_at) >= String(zAt)) return zAt;
    // the Pick's own ZMMBE when it has one (as the rest of the system reads it), else the shared one
    const own = await env.DB.prepare("SELECT 1 FROM uploads WHERE src = 'zmmbe' AND rid = ? LIMIT 1").bind(rid).first();
    const z0 = (await env.DB.prepare("SELECT MAX(uploaded_at) at FROM uploads WHERE src = 'zmmbe' AND rid = ?1 AND uploaded_at <= ?2").bind(own ? rid : '', r1.started_at).first<{ at: string | null }>())?.at;
    return z0 && z0 < String(zAt) ? z0 : zAt;
  } catch { return zAt; }
}

/**
 * v199 (API 136): the system's unique Pick ID — PK-YYMMDD-NNNN (the date it was given, a number that only goes up in this
 * system). Given when a Pick is made; a Pick made before this gets its ID the first time it is asked for. Never reused.
 */
async function ensureUids(env: Env, rids: string[]): Promise<Map<string, string>> {
  const ids = Array.from(new Set(rids.filter(Boolean)));
  const out = new Map<string, string>();
  if (!ids.length) return out;
  for (let i = 0; i < ids.length; i += 400) for (const r of (await env.DB.prepare('SELECT rid, uid FROM pick_uid WHERE rid IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids.slice(i, i + 400))).all<{ rid: string; uid: string }>()).results) out.set(r.rid, r.uid);
  const miss = ids.filter((r) => !out.has(r)).sort();
  for (const rid of miss) {
    for (let tries = 0; tries < 5; tries++) {
      const n = Number((await env.DB.prepare('SELECT COALESCE(MAX(n), 0) n FROM pick_uid').first<{ n: number }>())?.n ?? 0) + 1;
      const d = now().slice(2, 10).replace(/-/g, '');
      const uid = `PK-${d}-${String(n).padStart(4, '0')}`;
      const r = await env.DB.prepare('INSERT OR IGNORE INTO pick_uid (rid, uid, n, created_at) VALUES (?,?,?,?)').bind(rid, uid, n, now()).run();
      const got = await env.DB.prepare('SELECT uid FROM pick_uid WHERE rid = ?').bind(rid).first<{ uid: string }>();
      if (got) { out.set(rid, got.uid); break; }
      if (!r.meta?.changes) continue; // another device took that number: try the next
    }
  }
  return out;
}

async function handleRepick(env: Env, req: Request) {
  if (req.method === 'GET') {
    await requireUser(env, req);
    const rids = String(new URL(req.url).searchParams.get('rids') || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 80);
    if (!rids.length) return json({ jobs: [], runs: [], base: [], close: [], uids: [], uploads: [] });
    const ids = JSON.stringify(rids);
    const [jobs, runs, base, close] = await Promise.all([
      env.DB.prepare('SELECT rid, job_id, by_user, at FROM pick_job WHERE rid IN (SELECT value FROM json_each(?))').bind(ids).all<Row>(),
      env.DB.prepare('SELECT rid, n, started_at, by_user FROM pick_run WHERE rid IN (SELECT value FROM json_each(?)) ORDER BY rid, n').bind(ids).all<Row>(),
      env.DB.prepare('SELECT rid, key, date, qty, ur, qi, block, at FROM ur_base WHERE rid IN (SELECT value FROM json_each(?))').bind(ids).all<Row>(),
      env.DB.prepare('SELECT rid, key, date, plant, cat, qty, by_user, at FROM bal_close WHERE rid IN (SELECT value FROM json_each(?))').bind(ids).all<Row>(),
    ]);
    // v199: the Pick IDs and the reports uploaded for these Picks (and the shared ones) — the plan's data flow
    const uids = await ensureUids(env, rids);
    const uploads = (await env.DB.prepare("SELECT src, file_name, row_count, uploaded_by, uploaded_at, rid, mode FROM uploads WHERE rid IN (SELECT value FROM json_each(?)) OR rid = '' ORDER BY uploaded_at DESC LIMIT 300").bind(ids).all<Row>()).results;
    return json({ jobs: jobs.results, runs: runs.results, base: base.results, close: close.results, uids: Array.from(uids.entries()).map(([rid, uid]) => ({ rid, uid })), uploads });
  }
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
  const s = await requireUser(env, req, 'editor');
  const b = (await req.json()) as { action?: string; rid?: string; cat?: string; auto?: boolean; base?: { key: string; date?: string | null; qty?: number; ur?: number; qi?: number; block?: number }[]; lines?: { key: string; date?: string | null; qty?: number; plant?: string | null }[] };
  const rid = String(b.rid || '');
  if (!rid) throw new HttpError(400, 'Unknown Pick.');
  const num = (v: unknown) => (Number.isFinite(Number(v)) ? r3(Number(v)) : 0);
  if (b.action === 'run') {
    const last = await env.DB.prepare('SELECT n, started_at FROM pick_run WHERE rid = ? ORDER BY n DESC LIMIT 1').bind(rid).first<{ n: number; started_at: string }>();
    // v199: Auto balance pick — only after the 1st pick, and only when a SAP report (ZMMBE) came in since the last run
    if (b.auto && !last) return json({ ok: true, n: 0, first: false, newRun: false, why: 'no 1st pick yet' });
    if (!last) {
      const at = now();
      const base = (b.base || []).filter((x) => x && typeof x.key === 'string').slice(0, 3000);
      const stmts = [env.DB.prepare('INSERT OR IGNORE INTO pick_run (rid, n, started_at, by_user) VALUES (?,?,?,?)').bind(rid, 1, at, s.u)];
      for (const x of base) stmts.push(env.DB.prepare('INSERT OR IGNORE INTO ur_base (rid, key, date, qty, ur, qi, block, at) VALUES (?,?,?,?,?,?,?,?)').bind(rid, x.key, x.date ?? '', num(x.qty), num(x.ur), num(x.qi), num(x.block), at));
      for (let i = 0; i < stmts.length; i += 90) await env.DB.batch(stmts.slice(i, i + 90));
      return json({ ok: true, n: 1, first: true, newRun: true, base: base.length });
    }
    // a report uploaded (for this Pick, or shared) since the last run began: the balance pick is a new run
    // a line that came into the Pick after its first run: its first UR is as at the first run it is in (lines with one are kept)
    {
      const at = now();
      const add = (b.base || []).filter((x) => x && typeof x.key === 'string').slice(0, 3000).map((x) => env.DB.prepare('INSERT OR IGNORE INTO ur_base (rid, key, date, qty, ur, qi, block, at) VALUES (?,?,?,?,?,?,?,?)').bind(rid, x.key, x.date ?? '', num(x.qty), num(x.ur), num(x.qi), num(x.block), at));
      for (let i = 0; i < add.length; i += 90) await env.DB.batch(add.slice(i, i + 90));
    }
    const up = await env.DB.prepare(`SELECT COUNT(*) n FROM uploads WHERE rid IN (?1, '') AND uploaded_at > ?2${b.auto ? " AND src = 'zmmbe'" : ''}`).bind(rid, last.started_at).first<{ n: number }>();
    if (!Number(up?.n)) return json({ ok: true, n: last.n, first: last.n === 1, newRun: false });
    const n = Number(last.n) + 1;
    const [ins] = await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO pick_run (rid, n, started_at, by_user) VALUES (?,?,?,?)').bind(rid, n, now(), s.u),
    ]);
    // two devices at once: only the one whose run was saved runs it
    if (!ins.meta?.changes) return json({ ok: true, n, first: false, newRun: false, why: 'another device started it' });
    await env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'pick', `${periodLabel(rid)}: balance pick ${n - 1} started${b.auto ? ' by Auto balance pick' : ''} (new reports since the last run)`).run();
    return json({ ok: true, n, first: false, newRun: true, auto: !!b.auto });
  }
  if (b.action === 'close' || b.action === 'reopen') {
    const lines = (b.lines || []).filter((x) => x && typeof x.key === 'string').slice(0, 3000);
    if (!lines.length) throw new HttpError(400, 'No line with a balance.');
    const cat = String(b.cat || '').toLowerCase();
    if (b.action === 'close' && !BAL_CATS.includes(cat)) throw new HttpError(400, 'Choose Block, QI, Dispatched or Shortage.');
    const at = now();
    const stmts = lines.map((x) => b.action === 'close'
      ? env.DB.prepare('INSERT OR REPLACE INTO bal_close (rid, key, date, plant, cat, qty, by_user, at) VALUES (?,?,?,?,?,?,?,?)').bind(rid, x.key, x.date ?? '', x.plant ?? null, cat, num(x.qty), s.u, at)
      : env.DB.prepare('DELETE FROM bal_close WHERE rid = ? AND key = ? AND date = ?').bind(rid, x.key, x.date ?? ''));
    const total = r3(lines.reduce((t0, x) => t0 + num(x.qty), 0));
    stmts.push(env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(at, s.u, 'balance',
      b.action === 'close' ? `${periodLabel(rid)}: balance ${total} of ${lines.length} line${lines.length === 1 ? '' : 's'} completed as ${cat}` : `${periodLabel(rid)}: completed balance of ${lines.length} line${lines.length === 1 ? '' : 's'} reopened`));
    for (let i = 0; i < stmts.length; i += 90) await env.DB.batch(stmts.slice(i, i + 90));
    await broadcast(env, { type: 'data', src: 'plan', by: s.u, rows: 0 });
    return json({ ok: true, lines: lines.length, qty: total });
  }
  throw new HttpError(400, 'Unknown action.');
}

/**
 * v226 (API 145): notifications for the main system — a plan uploaded from the MAS Plan Portal.
 *  POST /api/notify {kind: 'portal-plan', rid, lines, qty, uid, job, received, file} (Editor) — kept and sent live (type "notify")
 *  GET  /api/notify — the last 40 and how many the user has not read
 *  POST /api/notify/read {id} — read up to this one
 */
async function handleNotify(env: Env, req: Request, path: string) {
  if (path === '/api/notify/read' && req.method === 'POST') {
    const s = await requireUser(env, req);
    const b = (await req.json().catch(() => ({}))) as Row;
    const id = Math.max(0, Math.floor(Number(b.id) || 0));
    await env.DB.prepare('INSERT INTO notify_read (username, last_id, at) VALUES (?1, ?2, ?3) ON CONFLICT(username) DO UPDATE SET last_id = MAX(last_id, excluded.last_id), at = excluded.at').bind(s.u, id, now()).run();
    return json({ ok: true });
  }
  if (req.method === 'POST') {
    const s = await requireUser(env, req, 'editor');
    const b = (await req.json().catch(() => ({}))) as Row;
    if (b.kind !== 'portal-plan') throw new HttpError(400, 'Unknown notification.');
    const rid = String(b.rid || '');
    if (!parseRound(rid)) throw new HttpError(400, 'Unknown Pick.');
    // only for a plan that is really there (no empty or made-up notices)
    const have = await env.DB.prepare('SELECT COUNT(*) n, ROUND(SUM(qty), 3) q FROM plan WHERE week = ?').bind(rid).first<{ n: number; q: number }>();
    if (!have || !Number(have.n)) throw new HttpError(409, 'This Pick has no plan lines.');
    const clip = (x: unknown, n: number) => String(x ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
    const uid = clip(b.uid, 40), job = clip(b.job, 60), recv = clip(b.received, 20), file = clip(b.file, 120);
    const title = `${s.u} uploaded a plan from the MAS Plan Portal`;
    const detail = [periodLabel(rid), uid && `Pick ID ${uid}`, job && `JOB ${job}`, `${Number(have.n)} lines · QTY ${Number(have.q ?? 0)}`, recv && `received ${recv}`, file].filter(Boolean).join(' · ');
    const at = now();
    const r = await env.DB.prepare('INSERT INTO notify (at, by_user, kind, title, detail, rid) VALUES (?,?,?,?,?,?)').bind(at, s.u, 'portal-plan', title, detail, rid).run();
    const id = Number(r.meta.last_row_id || 0);
    await env.DB.prepare('DELETE FROM notify WHERE id <= ?').bind(id - 500).run();
    if (env.HUB) {
      try { await env.HUB.get(env.HUB.idFromName(hubName(env))).fetch('https://hub/broadcast', { method: 'POST', body: JSON.stringify({ type: 'notify', id, kind: 'portal-plan', title, detail, rid, by: s.u, at }) }); }
      catch { /* the bell reads them again */ }
    }
    return json({ ok: true, id });
  }
  const s = await requireUser(env, req);
  const items = (await env.DB.prepare('SELECT id, at, by_user, kind, title, detail, rid FROM notify ORDER BY id DESC LIMIT 40').all<Row>()).results;
  const last = Number((await env.DB.prepare('SELECT last_id FROM notify_read WHERE username = ?').bind(s.u).first<{ last_id: number }>())?.last_id ?? 0);
  const unread = Number((await env.DB.prepare('SELECT COUNT(*) n FROM notify WHERE id > ?').bind(last).first<{ n: number }>())?.n ?? 0);
  return json({ items, last, unread });
}

async function handleRounds(env: Env, req: Request) {
  const sp = new URL(req.url).searchParams;
  // POST {day, plant}: a new Pick of that plant on that day (the next Pick No)
  if (req.method === 'POST') {
    const s = await requireUser(env, req, 'editor');
    const b = (await req.json()) as { day?: string; plant?: string; job_id?: string };
    const day = normDate(b.day);
    if (!day) throw new HttpError(400, 'Choose the day.');
    const job = (txt(b.job_id) ?? '').slice(0, 60);
    const plant = cleanPlant(b.plant);
    if (!plant) throw new HttpError(400, 'Choose the plant of the Pick.');
    const max = Number((await env.DB.prepare(`SELECT MAX(n) m FROM (SELECT round n FROM pick_round WHERE day = ?1 AND upper(COALESCE(plant, '')) = ?2
      UNION ALL SELECT CAST(substr(week, 12 + instr(substr(week, 12), '~')) AS INTEGER) FROM plan WHERE plan_type = 'day' AND date = ?1 AND upper(COALESCE(plant, '')) = ?2 AND instr(week, '~') > 0)`).bind(day, plant).first<{ m: number | null }>())?.m ?? 0);
    const n = max + 1, rid = roundId(day, plant, n);
    await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO plan_day (day, created_by, created_at) VALUES (?,?,?)').bind(day, s.u, now()),
      env.DB.prepare('INSERT OR IGNORE INTO pick_round (rid, day, plant, round, created_by, created_at) VALUES (?,?,?,?,?,?)').bind(rid, day, plant, n, s.u, now()),
      env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'pick-round', `Created ${periodLabel(rid)}${job ? ` · JOB ID ${job}` : ''}`),
      ...(job ? [env.DB.prepare('INSERT OR REPLACE INTO pick_job (rid, job_id, by_user, at) VALUES (?,?,?,?)').bind(rid, job, s.u, now())] : []),
    ]);
    await broadcast(env, { type: 'data', src: 'plan', by: s.u, rows: 0 });
    const uid = (await ensureUids(env, [rid])).get(rid) ?? null;
    return json({ ok: true, rid, day, plant, round: n, job_id: job || null, pick_uid: uid });
  }
  // PATCH {rid, job_id}: the JOB ID of a Pick (added or changed later; empty removes it)
  if (req.method === 'PATCH') {
    const s = await requireUser(env, req, 'editor');
    const b = (await req.json()) as { rid?: string; job_id?: string };
    const rid = String(b.rid || '');
    if (!rid) throw new HttpError(400, 'Unknown Pick.');
    const job = (txt(b.job_id) ?? '').slice(0, 60);
    await env.DB.batch([
      job ? env.DB.prepare('INSERT OR REPLACE INTO pick_job (rid, job_id, by_user, at) VALUES (?,?,?,?)').bind(rid, job, s.u, now()) : env.DB.prepare('DELETE FROM pick_job WHERE rid = ?').bind(rid),
      env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'pick-round', `${periodLabel(rid)}: JOB ID ${job || 'removed'}`),
    ]);
    await broadcast(env, { type: 'data', src: 'plan', by: s.u, rows: 0 });
    return json({ ok: true, rid, job_id: job || null });
  }
  // DELETE ?rid= (Admin / Head): a Pick with its plan and its own reports; not when picks were saved for it
  if (req.method === 'DELETE') {
    const s = await requireUser(env, req, 'editor');
    const rid = String(sp.get('rid') || '');
    if (!parseRound(rid)) throw new HttpError(400, 'Unknown Pick.');
    // a Pick made from a Packing List: the user who imported it may delete it (with its history) too
    if (!isBoss(s)) {
      const mine = await env.DB.prepare(`SELECT
        (SELECT created_by FROM pick_round WHERE rid = ?1) by_,
        (SELECT COUNT(*) FROM plan WHERE week = ?1) n,
        (SELECT COUNT(*) FROM plan WHERE week = ?1 AND remarks LIKE 'Imported from Packing List%') imp,
        (SELECT COUNT(*) FROM pick_req WHERE week = ?1 AND by_user <> ?2) other`).bind(rid, s.u).first<Row>();
      const own = mine && mine.by_ === s.u && Number(mine.n) > 0 && Number(mine.imp) === Number(mine.n) && Number(mine.other) === 0;
      if (!own) throw new HttpError(403, 'Only Admin or Head can delete a Pick (a Pick imported from a Packing List: also the user who imported it).');
    }
    const n = Number((await env.DB.prepare('SELECT COUNT(*) n FROM pick_req WHERE week = ? AND cancelled_at IS NULL').bind(rid).first<{ n: number }>())?.n ?? 0);
    // ?history=1: the Pick's pick history goes too (its picks, packing lists, rejected rolls, balance follow-up) — Admin / Head
    const withHistory = sp.get('history') === '1';
    if (n && !withHistory) throw new HttpError(409, `${periodLabel(rid)} has ${n} saved pick${n === 1 ? '' : 's'} — cancel them in the pick history first, or delete the Pick with its history.`);
    const rolls = withHistory ? Number((await env.DB.prepare('SELECT COUNT(*) n FROM picks WHERE week = ?').bind(rid).first<{ n: number }>())?.n ?? 0) : 0;
    await env.DB.batch([
      ...(withHistory ? [
        env.DB.prepare('DELETE FROM picks WHERE week = ?').bind(rid),
        env.DB.prepare('DELETE FROM pick_req WHERE week = ?').bind(rid),
        env.DB.prepare('DELETE FROM pick_reject WHERE week = ?').bind(rid),
        env.DB.prepare("DELETE FROM follow_close WHERE ref LIKE ? || '|%'").bind(rid),
        // balance lines of this Pick's lines in other Picks: they stay as lines of their own
        env.DB.prepare("UPDATE plan SET follow_of = NULL WHERE follow_of LIKE ? || '|%'").bind(rid),
      ] : []),
      ...['stock', 'stock_sent', 'zinr', 'zcoment', 'korber', 'zroll', 'zroll_doc', 'ztrr', 'uploads'].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE rid = ?`).bind(rid)),
      env.DB.prepare("DELETE FROM line_status WHERE key LIKE ? || '#%'").bind(rid),
      env.DB.prepare('DELETE FROM plan WHERE week = ?').bind(rid),
      env.DB.prepare('DELETE FROM pick_round WHERE rid = ?').bind(rid),
      ...['pick_job', 'pick_run', 'ur_base', 'bal_close'].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE rid = ?`).bind(rid)),
      env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'pick-round', `Deleted ${periodLabel(rid)} with its plan and reports${withHistory ? ` and its pick history (${n} pick${n === 1 ? '' : 's'}, ${rolls} roll${rolls === 1 ? '' : 's'})` : ''}`),
      env.DB.prepare("DELETE FROM config WHERE k IN ('c_counts', 'c_pick_counts', 'c_weeks') OR k LIKE 'c_weeks:%'"),
    ]);
    await broadcast(env, { type: 'data', src: 'plan', by: s.u, rows: 0 });
    if (withHistory) await broadcast(env, { type: 'data', src: 'pick', by: s.u, rows: 0 });
    return json({ ok: true, picks: n, rolls });
  }
  // GET ?day=yyyy-mm-dd[&plant=]: the Picks of the day — created ones (no plan yet too) and the ones with a plan; which reports each has
  const { owner } = await viewScope(env, req);
  const day = normDate(sp.get('day'));
  if (!day) throw new HttpError(400, 'Choose a day.');
  const plant = cleanPlant(sp.get('plant'));
  const made = (await env.DB.prepare('SELECT rid AS id, plant, round, created_by, created_at FROM pick_round WHERE day = ?').bind(day).all<Row>()).results;
  const withPlan = (await env.DB.prepare(`SELECT week AS id, MAX(plant) AS plant, COUNT(*) AS lines, ROUND(SUM(qty), 3) AS qty, MAX(src_at) AS src_at, MAX(src_user) AS src_user,
    MIN(CASE WHEN remarks LIKE 'Imported from Packing List%' THEN 1 ELSE 0 END) AS imported
    FROM plan WHERE plan_type = 'day' AND date = ?1 AND (?2 IS NULL OR owner = ?2) AND instr(week, '~') > 0 GROUP BY week`).bind(day, owner).all<Row>()).results;
  const own = (await env.DB.prepare("SELECT rid, group_concat(DISTINCT src) srcs FROM uploads WHERE rid LIKE ? || '~%' GROUP BY rid").bind(day).all<{ rid: string; srcs: string }>()).results;
  const ownOf = new Map(own.map((o) => [o.rid, String(o.srcs || '').split(',').filter(Boolean)]));
  const byId = new Map<string, Row>();
  for (const r of made) byId.set(String(r.id), { ...r, lines: 0, qty: 0 });
  for (const r of withPlan) byId.set(String(r.id), { ...(byId.get(String(r.id)) || {}), ...r });
  const rows = Array.from(byId.values()).map((r) => ({ ...r, round: parseRound(r.id)?.round ?? 1, plant: r.plant ?? parseRound(r.id)?.plant ?? null, reports: ownOf.get(String(r.id)) ?? [] }) as Row & { round: number })
    .filter((r) => !plant || String(r.plant ?? '').toUpperCase() === plant)
    .sort((a, b) => String(a.plant ?? '').localeCompare(String(b.plant ?? '')) || a.round - b.round);
  const next = plant ? Math.max(0, ...rows.map((r) => r.round)) + 1 : 1;
  const jobs = new Map((await env.DB.prepare("SELECT rid, job_id FROM pick_job WHERE rid LIKE ? || '~%'").bind(day).all<{ rid: string; job_id: string }>()).results.map((j) => [j.rid, j.job_id]));
  const uidm = await ensureUids(env, rows.map((r) => String(r.id)));
  return json({ day, plant, rounds: rows.map((r) => ({ ...r, job_id: jobs.get(String(r.id)) ?? null, pick_uid: uidm.get(String(r.id)) ?? null })), next });
}

/** GET /api/days — the days (created, or with a plan), newest first; POST {day} creates one. */
async function handleDays(env: Env, req: Request) {
  if (req.method === 'POST') {
    const s = await requireUser(env, req, 'editor');
    const b = (await req.json()) as { day?: string };
    const day = normDate(b.day);
    if (!day) throw new HttpError(400, 'Choose the day (yyyy-mm-dd).');
    await env.DB.prepare('INSERT OR IGNORE INTO plan_day (day, created_by, created_at) VALUES (?,?,?)').bind(day, s.u, now()).run();
    await broadcast(env, { type: 'data', src: 'plan', by: s.u, rows: 0 });
    return json({ ok: true, day });
  }
  const days = (await env.DB.prepare(`SELECT d.day, (SELECT COUNT(*) FROM pick_round r WHERE r.day = d.day) AS picks, (SELECT COUNT(*) FROM plan p WHERE p.plan_type = 'day' AND p.date = d.day) AS lines
    FROM (SELECT day FROM plan_day UNION SELECT DISTINCT date FROM plan WHERE plan_type = 'day' AND date IS NOT NULL) d ORDER BY d.day DESC LIMIT 120`).all<Row>()).results;
  return json({ days });
}

async function handlePullPlan(env: Env, req: Request) {
  const { owner } = await viewScope(env, req);
  const sp = new URL(req.url).searchParams;
  // ?type=week (default) or ?type=day: week plans and day plans have their own dashboards
  const ptype = sp.get('type') === 'day' ? 'day' : 'week';
  const weeks = await cached(env, `c_weeks:${owner ?? '*'}:${ptype}`, async () => (await env.DB.prepare(WEEKS_SQL).bind(owner, ptype).all<{ week: string }>()).results);
  let days: Row[] = [];
  let day: string | null = null;
  let week: string | null;
  let prevWeek: string | null = null;
  let rounds: (Row & { round: number })[] = [];
  if (ptype === 'day') {
    days = await cached(env, `c_weeks:${owner ?? '*'}:days`, async () => (await env.DB.prepare(DAYS_SQL).bind(owner).all<Row>()).results);
    const askedDay = sp.get('day');
    const dRow = (askedDay && days.find((d) => d.day === askedDay)) || days.find((d) => String(d.day) <= colomboDay()) || days[days.length - 1];
    day = dRow ? String(dRow.day) : null;
    // the rounds of the day (Pick 1, 2 … per plant); ?round=<id> shows one of them, none = the whole day
    if (day) rounds = (await env.DB.prepare(`SELECT p.week AS id, MAX(p.plant) AS plant, COUNT(*) AS lines, SUM(p.qty) AS qty, MAX(p.src_at) AS src_at, MAX(p.src_user) AS src_user,
        ${DONE_SUM} AS done
      FROM plan p LEFT JOIN line_status ls ON ls.key = ${SK('p')} ${PK_JOIN} WHERE p.plan_type = 'day' AND p.date = ?1 AND (?2 IS NULL OR p.owner = ?2) GROUP BY p.week`).bind(day, owner).all<Row>()).results
      .map((r) => ({ ...r, round: parseRound(r.id)?.round ?? 1 }) as Row & { round: number }).sort((a, b) => String(a.plant ?? '').localeCompare(String(b.plant ?? '')) || a.round - b.round);
    const askedRound = sp.get('round');
    week = askedRound && rounds.some((r) => r.id === askedRound) ? askedRound : null;
  } else {
    const asked = sp.get('week');
    week = asked && weeks.some((w) => w.week === asked) ? asked : weeks[0]?.week ?? null; // default: most recent week
    prevWeek = weeks[weeks.findIndex((w) => w.week === week) + 1]?.week ?? null; // the week before it (weeks are newest first)
  }
  // a day plan: every Pick reads its own reports (ZMMBE, ZINR, ZCOMENT VIEW, Korber; else the shared ones), so the lines are
  // worked out Pick by Pick; a week plan reads the shared reports
  const periods = ptype === 'day' ? (week ? [week] : rounds.map((r) => String(r.id))) : week ? [week] : [];
  // a week plan: each plant reads its own reports (uploaded to that week + plant), else the shared ones; ?plant= shows one plant
  const pnorm = (v: unknown) => String(v ?? '').trim().toUpperCase().replace(/\s+/g, '');
  const wPlant = ptype === 'week' ? pnorm(sp.get('plant')) : '';
  const weekPlants = ptype === 'week' && week ? (await env.DB.prepare("SELECT DISTINCT upper(replace(trim(COALESCE(plant, '')), ' ', '')) p FROM plan WHERE week = ? AND plan_type = 'week' AND (?2 IS NULL OR owner = ?2) ORDER BY 1").bind(week, owner).all<{ p: string }>()).results.map((x) => x.p) : [];
  const groups: { period: string | null; sc: Scope; env: Env; zAt?: string; zPk?: string; plant?: string }[] = [];
  const pers: { per: string | null; plant?: string }[] = ptype === 'day' ? periods.map((per) => ({ per })) : (wPlant ? [wPlant] : weekPlants.length ? weekPlants : ['']).map((plant) => ({ per: week, plant }));
  for (const { per, plant } of pers) {
    const sc = await scopeOf(env, plant !== undefined ? weekPlantRid(per, plant) : per); // a Pick's or a week plant's own reports (else the shared ones)
    // stock "as of": the latest FULL ZMMBE upload of that scope (a part file added to it does not refresh the other rows)
    const zAt = (await env.DB.prepare("SELECT MAX(uploaded_at) at FROM uploads WHERE src = 'zmmbe' AND rid = ? AND COALESCE(mode, '') <> 'add'").bind(sc.stock).first<{ at: string | null }>())?.at ?? undefined;
    // v197: what was picked counts from the ZMMBE of the Pick's first run (a ZMMBE uploaded again still holds those rolls)
    groups.push({ period: per, sc, env: scopedEnv(env, sc), zAt, zPk: await zBaseAt(env, per, zAt), plant });
  }
  // the latest upload of each report this view reads: a Pick's own (else the shared one); the whole day / a week: the shared ones
  // (the whole day, all its Picks: the Pick with the latest ZMMBE — not the old shared uploads)
  const latestG = [...groups].sort((a, b) => String(b.zAt ?? '').localeCompare(String(a.zAt ?? '')))[0];
  const vsc = week && groups.length === 1 ? groups[0]?.sc ?? SHARED : ptype === 'day' && latestG ? latestG.sc : SHARED;
  const uploads = await env.DB.prepare(`SELECT u.src, u.file_name, u.sheet_name, u.row_count, u.uploaded_by, u.uploaded_at, u.rid FROM uploads u
                    JOIN (SELECT src, MAX(id) id FROM uploads WHERE (src IN ('zmmbe', 'kfc', 'pfc', 'plant') AND rid = ?1) OR (src = 'zinr' AND rid = ?2) OR (src = 'zcoment' AND rid = ?3)
                      OR (src = 'korber' AND rid = ?4) OR (src = 'plan' AND rid IN (?5, '')) OR (src NOT IN ('zmmbe', 'kfc', 'pfc', 'plant', 'zinr', 'zcoment', 'korber', 'plan') AND rid = '') GROUP BY src) m ON m.id = u.id`)
    .bind(vsc.stock, vsc.zinr, vsc.zcoment, vsc.korber, ptype === 'day' && week ? week : ptype === 'day' && latestG ? String(latestG.period ?? '') : '').all();
  const counts = { results: await cached(env, 'c_counts', async () => (await env.DB.prepare(`SELECT 'plan' src, COUNT(*) n FROM plan UNION ALL SELECT src, COUNT(*) FROM stock GROUP BY src UNION ALL SELECT 'trr', COUNT(*) FROM trr`).all()).results) };
  const plan: Row[] = [];
  for (const g of groups) {
    // v154: the plan lines with their stock and pick totals, kept until the next change anywhere ("rev"): every open page
    // reloading after the same change reads them once
    let rs = await revKeep(env, `pp|${hashStr(JSON.stringify([g.sc, g.period, prevWeek, owner, ptype, day]))}`, async () => (await g.env.DB.prepare(PULL_PLAN_SQL).bind(g.period, prevWeek, owner, ptype, ptype === 'day' ? day ?? '~none~' : day).all<Row>()).results);
    if (g.plant !== undefined) rs = rs.filter((r) => pnorm(r.plant) === g.plant);
    for (const r of rs) r._zat = g.zAt ?? null;
    // Korber: what is on the shelf for each line — rolls of its ZINR lots (Item + Lot Number = Vendor Batch, same invoice) or
    // its Shade Report barcodes, less what was picked from them (all Picks). "Ready to pull" needs this too (null = no Korber).
    try {
      const keys = Array.from(new Set(rs.map((r) => String(r.key))));
      if (keys.length && (await g.env.DB.prepare('SELECT /*exact*/ 1 FROM korber LIMIT 1').first())) {
        // v147: kept per plan line until a pick of its Material (or of the Korber item of one of its rolls) or any other change
        // v161: the same query with the Pick's report rids looked up in the (column, rid) indexes (a Pick reads only its own
        // rows of ZINR / Korber / ZCOMENT, not every Pick's rows of that item); the older form when an index is missing
        const KAV_FAST = `WITH lk AS (SELECT DISTINCT value AS key, substr(value, 1, instr(value, '|') - 1) AS so,
            substr(substr(value, instr(value, '|') + 1), 1, instr(substr(value, instr(value, '|') + 1), '|') - 1) AS li,
            substr(substr(value, instr(value, '|') + 1), instr(substr(value, instr(value, '|') + 1), '|') + 1) AS item FROM json_each(?1)),
          zl AS (SELECT lk.key, lk.item, z.lot, upper(z.vendor_batch) vb, upper(z.invoice) inv FROM lk JOIN zinr z INDEXED BY zinr_sol_rid ON z.so = lk.so AND z.li = lk.li AND z.material = lk.item AND z.rid = ?2),
          kp AS (SELECT zl.key, k.pallet, k.qty, k.item kit FROM zl JOIN korber k INDEXED BY korber_item_rid ON k.item = zl.item AND k.rid = ?3 AND upper(k.lot) = zl.vb AND (zl.inv IS NULL OR k.invoice IS NULL OR upper(k.invoice) = zl.inv)
            UNION SELECT zl.key, k.pallet, k.qty, k.item kit FROM zl JOIN zcoment c INDEXED BY zcoment_lot_rid ON c.lot = zl.lot AND c.rid = ?4 JOIN korber k INDEXED BY korber_pallet_rid ON k.pallet = c.barcode AND k.rid = ?3),
          pk AS (SELECT pallet, SUM(qty) q, MAX(roll_qty) base FROM picks WHERE cancelled_at IS NULL AND pallet IN (SELECT pallet FROM kp) GROUP BY pallet)
          SELECT kp.key, ROUND(SUM(MAX(0, COALESCE(pk.base, kp.qty) - COALESCE(pk.q, 0))), 3) AS avail,
            SUM(CASE WHEN COALESCE(pk.base, kp.qty) - COALESCE(pk.q, 0) > 0.0005 THEN 1 ELSE 0 END) AS rolls, GROUP_CONCAT(DISTINCT kp.kit) its
          FROM kp LEFT JOIN pk ON pk.pallet = kp.pallet GROUP BY kp.key`;
        const kavSlow = async (sub: string[]) => (await g.env.DB.prepare(`WITH lk AS (SELECT DISTINCT value AS key, substr(value, 1, instr(value, '|') - 1) AS so,
            substr(substr(value, instr(value, '|') + 1), 1, instr(substr(value, instr(value, '|') + 1), '|') - 1) AS li,
            substr(substr(value, instr(value, '|') + 1), instr(substr(value, instr(value, '|') + 1), '|') + 1) AS item FROM json_each(?1)),
          zl AS (SELECT lk.key, lk.item, z.lot, upper(z.vendor_batch) vb, upper(z.invoice) inv FROM lk JOIN zinr z ON z.so = lk.so AND z.li = lk.li AND z.material = lk.item),
          kp AS (SELECT zl.key, k.pallet, k.qty, k.item kit FROM zl JOIN korber k ON k.item = zl.item AND upper(k.lot) = zl.vb AND (zl.inv IS NULL OR k.invoice IS NULL OR upper(k.invoice) = zl.inv)
            UNION SELECT zl.key, k.pallet, k.qty, k.item kit FROM zl JOIN zcoment c ON c.lot = zl.lot JOIN korber k ON k.pallet = c.barcode),
          pk AS (SELECT pallet, SUM(qty) q, MAX(roll_qty) base FROM picks WHERE cancelled_at IS NULL AND pallet IN (SELECT pallet FROM kp) GROUP BY pallet)
          SELECT kp.key, ROUND(SUM(MAX(0, COALESCE(pk.base, kp.qty) - COALESCE(pk.q, 0))), 3) AS avail,
            SUM(CASE WHEN COALESCE(pk.base, kp.qty) - COALESCE(pk.q, 0) > 0.0005 THEN 1 ELSE 0 END) AS rolls, GROUP_CONCAT(DISTINCT kp.kit) its
          FROM kp LEFT JOIN pk ON pk.pallet = kp.pallet GROUP BY kp.key`).bind(JSON.stringify(sub)).all<{ key: string; avail: number; rolls: number; its: string | null }>()).results;
        const kr = await kavCached(env, `kav|${hashStr(JSON.stringify(g.sc))}|${hashStr(keys.join(','))}`, keys, async (sub) => {
          try { return (await env.DB.prepare(KAV_FAST).bind(JSON.stringify(sub), g.sc.zinr, g.sc.korber, g.sc.zcoment).all<{ key: string; avail: number; rolls: number; its: string | null }>()).results; }
          catch { return kavSlow(sub); }
        });
        const by = new Map(kr.map((x) => [x.key, x]));
        for (const r of rs) { const x = by.get(String(r.key)); r.korber_avail = x ? Number(x.avail) : 0; r.korber_rolls = x ? Number(x.rolls) : 0; }
      }
    } catch { /* pick tables not there yet */ }
    plan.push(...rs);
  }
  const zAt = groups.length === 1 ? groups[0].zAt : undefined;
  // QI / Block released to UR by hand: counts until a newer ZMMBE upload of the line's Pick (which then shows the stock as UR itself)
  const rels = periods.length ? (await env.DB.prepare('SELECT key, qi, block, by_user, at FROM stock_release WHERE week IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(periods)).all<Row>()).results : [];
  const releases: Row[] = [];
  for (const rl of rels) {
    const zr = (plan.find((r) => r.key === rl.key)?._zat as string | null | undefined) ?? zAt;
    const active = !zr || String(rl.at) > zr;
    releases.push({ ...rl, active });
    if (!active) continue;
    for (const r of plan) if (r.key === rl.key) {
      const q = Math.min(Number(rl.qi), Number(r.qi)), b = Math.min(Number(rl.block), Number(r.block));
      r.ur = Math.round((Number(r.ur) + q + b) * 1000) / 1000; r.qi = Number(r.qi) - q; r.block = Number(r.block) - b; r.released = q + b;
      r.variance = Number(r.qty) - Number(r.assigned);
    }
  }
  const assignAll = (await env.DB.prepare('SELECT id, week, item, line, qty, by_user, at FROM dispatch_assign').all<Assign>()).results;
  const assignOf = (w: string | null) => assignAll.filter((a) => a.week === w);
  const plants = (await env.DB.prepare('SELECT code, name, responsible, target, sort FROM plant_info ORDER BY sort, code').all<Row>()).results;
  // received times typed for the week, and for each day of it (day plans)
  const received = ptype === 'day'
    ? (periods.length ? (await env.DB.prepare('SELECT week AS period, code, received FROM plant_received WHERE week IN (SELECT value FROM json_each(?1)) OR week = ?2').bind(JSON.stringify(periods), day).all<Row>()).results : [])
    : week ? (await env.DB.prepare('SELECT week AS period, code, received FROM plant_received WHERE week = ?1 OR week IN (SELECT DISTINCT date FROM plan WHERE week = ?1)').bind(week).all<Row>()).results : [];
  // dispatch, all weeks at once: [week, item] totals
  // qty_after = dispatch first uploaded after the latest ZMMBE: that stock is still in ZMMBE's UR, so it comes off UR here.
  // Dispatch before that ZMMBE is already gone from its UR and is not taken off again.
  // The dispatch file upload is retired: what is picked is what is dispatched (see applyPicks below)
  const dispAll: { week: string; item: string; qty: number; qty_after: number; n: number }[] = [];
  const dispOf = (w: string | null) => dispAll.filter((d) => d.week === w);
  void assignOf;
  const dispatch = allocateDispatch(plan, dispOf(week), [], zAt) as ReturnType<typeof allocateDispatch> & { planLines?: number; elsewhere?: Record<string, string[]> };
  dispatch.planLines = plan.length;
  // for items not in this week's plan: which other weeks have them (helps spot a wrong week or a plan that needs uploading again)
  if (dispatch.unmatched.length) {
    const found = (await env.DB.prepare('SELECT DISTINCT week, item FROM plan WHERE item IN (SELECT value FROM json_each(?1)) AND (?2 IS NULL OR owner = ?2) ORDER BY week DESC')
      .bind(JSON.stringify(dispatch.unmatched.map((i) => normId(i.item))), owner).all<{ week: string; item: string }>()).results;
    dispatch.elsewhere = {};
    for (const f of found) (dispatch.elsewhere[f.item] ||= []).push(f.week);
  }
  // picked QTY per plan line, all weeks (cancelled picks do not count). picked_after = picked after the latest full ZMMBE,
  // still inside ZMMBE's UR, so it comes off UR here; earlier picks are already out of that ZMMBE.
  // qty_after: picked after the ZMMBE the line reads (each Pick has its own) — still inside that ZMMBE's UR, so it comes off UR
  type PickAgg = { week: string; line: string; qty: number; qty_after: number; rolls: number; closed: number; last_at: string | null; reqs: number; auto_qty?: number };
  const pickBy = new Map<string, PickAgg[]>();
  const picksAt = async (z: string | null | undefined) => {
    const k = z ?? '';
    if (!pickBy.has(k)) {
      let rs: PickAgg[] = [];
      try {
        rs = (await env.DB.prepare(`SELECT p.week, p.line, SUM(p.qty) qty, SUM(CASE WHEN ?1 IS NULL OR p.at > ?1 THEN p.qty ELSE 0 END) qty_after, COUNT(DISTINCT p.pallet) rolls,
          MAX(COALESCE(r.closed, 0)) closed, MAX(p.at) last_at, COUNT(DISTINCT p.req_id) reqs, SUM(CASE WHEN COALESCE(r.auto, 0) = 1 THEN p.qty ELSE 0 END) auto_qty FROM picks p LEFT JOIN pick_req r ON r.id = p.req_id WHERE p.cancelled_at IS NULL GROUP BY p.week, p.line`).bind(z ?? null).all<PickAgg>()).results;
      } catch { /* pick tables not created yet */ }
      pickBy.set(k, rs);
    }
    return pickBy.get(k)!;
  };
  const pickAll = await picksAt(zAt);
  const picksOf = (w: string | null) => pickAll.filter((x) => x.week === w);
  // UR is stock of the SO / LI / Item, not of one plan line: every pick after the ZMMBE takes from it —
  // also picks of its other lines (another Pick, another day). The full picked QTY counts (a full roll over the plan is gone too).
  for (const g of ptype === 'day' ? groups : [{ period: week, zAt, zPk: await zBaseAt(env, week, zAt) } as { period: string | null; zAt?: string; zPk?: string }]) {
    const pa = await picksAt(g.zPk ?? g.zAt);
    const rs = ptype === 'day' ? plan.filter((r) => r.week === g.period) : plan;
    applyPicks(rs, pa.filter((x) => x.week === g.period));
    const takenAfter = new Map<string, number>();
    // v256: this Pick's own picks count from the ZMMBE of its first run (zPk); the picks of OTHER Picks count from the latest
    // ZMMBE upload (zAt) — that ZMMBE already shows what they took out (SAP moved it to the plant), so it is not taken off twice
    const paOther = g.zPk && g.zAt && g.zPk !== g.zAt ? await picksAt(g.zAt) : pa;
    for (const x of [...pa.filter((y) => y.week === g.period), ...paOther.filter((y) => y.week !== g.period)]) { const k = String(x.line).slice(0, String(x.line).lastIndexOf('|')); takenAfter.set(k, r3((takenAfter.get(k) ?? 0) + Number(x.qty_after))); }
    for (const r of rs) {
      const t = takenAfter.get(String(r.key)) ?? 0;
      r.ur_take_key = t;
      r.ur_left = Math.max(0, r3(Number(r.ur ?? 0) - t));
    }
  }
  for (const r of plan) delete r._zat;
  dispatch.total = r3(plan.reduce((t, x) => t + Number(x.dispatched || 0), 0));
  // other weeks with picks: work out which of their lines are complete, so the week list and "carried over" agree with the dashboard
  // (a week plan only: a day plan's Picks are listed with their own counts, and every Pick ever would make this grow each day)
  const otherWeeks = ptype === 'day' ? [] : Array.from(new Set(pickAll.map((d) => d.week))).filter((w) => w !== week && weeks.some((x) => x.week === w));
  const complete = new Map<string, Row[]>(); // week → plan rows after allocation
  complete.set(String(week), plan);
  if (otherWeeks.length) {
    const light = (await env.DB.prepare(`SELECT p.row_no, p.key, p.week, p.item, p.date, p.qty, 0 AS ur, ls.status FROM plan p
      LEFT JOIN line_status ls ON ls.key = ${SK('p')} WHERE p.week IN (SELECT value FROM json_each(?1)) AND (?2 IS NULL OR p.owner = ?2) AND p.plan_type = ?3`).bind(JSON.stringify(otherWeeks), owner, ptype).all<Row>()).results;
    for (const w of otherWeeks) { const r = light.filter((x) => x.week === w); allocateDispatch(r, [], []); applyPicks(r, picksOf(w)); complete.set(w, r); }
  }
  const isDoneRow = (r: Row) => /done/i.test(String(r.status ?? '')) || (Number(r.dispatched) > 0 && Number(r.balance) <= 1e-9);
  for (const w of weeks as Row[]) {
    const r = complete.get(String(w.week));
    if (r) { w.done = r.filter(isDoneRow).length; w.dispatched = Math.round(r.reduce((t, x) => t + Number(x.dispatched || 0), 0) * 1000) / 1000; }
  }
  // a line is only "carried over" if last week's line is still open after its dispatch too
  const prevRows = prevWeek ? complete.get(prevWeek) : undefined;
  if (prevRows) {
    const stillOpen = new Set(prevRows.filter((r) => !isDoneRow(r)).map((r) => String(r.key)));
    for (const r of plan) if (r.carried && !stillOpen.has(String(r.key))) r.carried = 0;
  }
  let rev: string | null = null;
  try { rev = (await env.DB.prepare("SELECT v FROM config WHERE k = 'rev'").first<{ v: string }>())?.v ?? null; } catch { /* none yet */ }
  const st = await getSettings(env);
  // the rolls picked for the lines on screen (Packing List roll count and cut rolls on the dashboard)
  let pickRolls: Row[] = [];
  try { if (periods.length) pickRolls = (await env.DB.prepare('SELECT week, line, pallet, ROUND(SUM(qty), 3) qty, MAX(roll_qty) roll_qty FROM picks WHERE cancelled_at IS NULL AND week IN (SELECT value FROM json_each(?1)) GROUP BY week, line, pallet').bind(JSON.stringify(periods)).all<Row>()).results; } catch { /* no picks yet */ }
  return json({ type: ptype, day, days, rounds, week, prevWeek, owner, weeks, rev, time: { soliPerHour: st.soliPerHour, lateGraceMin: st.lateGraceMin, defaultTarget: st.defaultTarget }, rows: plan, pickRolls, weekPlants, weekPlant: wPlant || null, dispatch, stockAt: zAt ?? null, releases, plants, received, uploads: uploads.results, counts: counts.results, generatedAt: now() });
}

/**
 * Dispatched quantity per item is taken off that item's plan lines, earliest date first
 * (then plan order). Each line gets: dispatched, balance (QTY − dispatched) and ur_left (UR − dispatched).
 * Whatever is left after every line of the item is full is reported as over-dispatched.
 */
/** Picked QTY counts as dispatched on its plan line; picks after the latest ZMMBE also come off UR left. */
function applyPicks(plan: Row[], picks: { week?: string; line: string; qty: number; qty_after: number; rolls: number; closed?: number; last_at?: string | null; reqs?: number; auto_qty?: number }[]) {
  // a pick belongs to its plan line: the period (week / day round) and SO / LI / Item / date
  const byLine = new Map(picks.map((x) => [`${x.week ?? ''}\u0001${x.line}`, x]));
  for (const r of plan) {
    const x = byLine.get(`${r.week ?? ''}\u0001${r.key}|${r.date ?? ''}`);
    r.picked = x ? r3(Number(x.qty)) : 0;
    r.picked_rolls = x ? Number(x.rolls) : 0;
    r.last_pick_at = x?.last_at ?? null;
    r.pick_reqs = x ? Number(x.reqs ?? 0) : 0;
    // picked by "Pick all matched"
    r.auto_picked = x ? r3(Number(x.auto_qty ?? 0)) : 0;
    if (!x) continue;
    const take = Math.min(Number(x.qty), Math.max(0, Number(r.qty) - Number(r.dispatched || 0)));
    r.dispatched = r3(Number(r.dispatched || 0) + take);
    r.balance = Math.max(0, r3(Number(r.qty) - Number(r.dispatched)));
    // a Normal pick that sent a little less on purpose closes the line: the short QTY is not picked later
    if (x.closed && Number(r.balance) > 0) { r.closed_short = r.balance; r.balance = 0; }
    r.ur_take = r3(Number(r.ur_take || 0) + Math.min(take, Number(x.qty_after)));
    r.ur_left = Math.max(0, r3(Number(r.ur ?? 0) - Number(r.ur_take)));
  }
}

/** dispatch_assign.item for "UR left added to Dispatched" (no dispatch file row behind it) */
const UR_LEFT = '#UR';
interface Assign { id: number; week: string; item: string; line: string; qty: number; by_user?: string; at?: string; applied?: number }
function allocateDispatch(plan: Row[], disp: { item: string; qty: number; qty_after?: number; n: number }[], assigns: Assign[] = [], stockAt?: string) {
  const byItem = new Map<string, Row[]>();
  for (const r of plan) {
    r.dispatched = 0; r.balance = Number(r.qty); r.ur_left = Number(r.ur); r.ur_take = 0;
    const k = normId(r.item);
    if (!byItem.has(k)) byItem.set(k, []);
    byItem.get(k)!.push(r);
  }
  const items: { item: string; dispatched: number; allocated: number; over: number; assigned: number; planQty: number; lines: number; complete: number; pallets: number }[] = [];
  for (const d of disp) {
    const lines = (byItem.get(normId(d.item)) || []).slice()
      .sort((a, b) => String(a.date ?? '9999').localeCompare(String(b.date ?? '9999')) || Number(a.row_no) - Number(b.row_no));
    let left = Number(d.qty);
    // the part already out of the latest ZMMBE is used first; only the rest comes off UR
    let before = Math.max(0, Number(d.qty) - Number(d.qty_after ?? d.qty));
    for (const r of lines) {
      if (left <= 1e-9) break;
      const take = Math.min(left, Number(r.qty));
      const takeBefore = Math.min(take, before);
      before -= takeBefore;
      r.dispatched = Math.round(take * 1000) / 1000;
      r.balance = Math.max(0, Math.round((Number(r.qty) - take) * 1000) / 1000);
      r.ur_take = Math.round((take - takeBefore) * 1000) / 1000;
      r.ur_left = Math.max(0, Math.round((Number(r.ur) - Number(r.ur_take)) * 1000) / 1000);
      left -= take;
    }
    const planQty = lines.reduce((s, r) => s + Number(r.qty), 0);
    items.push({
      item: d.item, dispatched: Number(d.qty), allocated: Number(d.qty) - Math.max(0, left), over: Math.max(0, Math.round(left * 1000) / 1000), assigned: 0,
      planQty, lines: lines.length, complete: lines.filter((r) => Number(r.balance) <= 1e-9).length, pallets: d.n,
    });
  }
  // QTY left over (item not in the plan, or more than planned) can be assigned by hand to any plan line
  const byLine = new Map(plan.map((r) => [`${r.key}|${r.date ?? ''}`, r]));
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  for (const a of assigns.slice().sort((x, y) => x.id - y.id)) {
    const r = byLine.get(a.line);
    a.applied = 0;
    if (!r) continue;
    if (a.item === UR_LEFT) { // the line's UR left, marked as dispatched by hand
      const take = Math.min(Number(a.qty), Number(r.balance));
      if (take <= 1e-9) continue;
      r.dispatched = r3(Number(r.dispatched) + take);
      r.balance = Math.max(0, r3(Number(r.qty) - Number(r.dispatched)));
      if (!stockAt || String(a.at) > stockAt) r.ur_take = r3(Number(r.ur_take) + take);
      r.ur_left = Math.max(0, r3(Number(r.ur) - Number(r.ur_take)));
      r.ur_dispatched = r3(Number(r.ur_dispatched || 0) + take);
      a.applied = r3(take);
      continue;
    }
    const it = items.find((i) => normId(i.item) === normId(a.item));
    if (!it) continue;
    const take = Math.min(Number(a.qty), it.over, Number(r.balance));
    if (take <= 1e-9) continue;
    r.dispatched = r3(Number(r.dispatched) + take);
    r.balance = Math.max(0, r3(Number(r.qty) - Number(r.dispatched)));
    if (!stockAt || String(a.at) > stockAt) r.ur_take = r3(Number(r.ur_take) + take);
    r.ur_left = Math.max(0, r3(Number(r.ur) - Number(r.ur_take)));
    r.assigned_from = a.item;
    it.over = r3(it.over - take); it.assigned = r3(it.assigned + take); it.allocated = r3(it.allocated + take);
    a.applied = r3(take);
  }
  items.sort((a, b) => a.item.localeCompare(b.item));
  const total = items.reduce((s, i) => s + i.dispatched, 0);
  return { total, items, unmatched: items.filter((i) => i.lines === 0 && i.over > 1e-9), leftover: items.filter((i) => i.over > 1e-9), assigns };
}

// ---------------------------------------------------------------- plants, releases, dispatch assignment

/** POST {week, code, received} sets the received time of a plant's plan for a week ("" clears it). */
async function handleReceived(env: Env, req: Request) {
  const s = await requireUser(env, req, 'editor');
  const b = (await req.json()) as { week?: string; code?: string; received?: string | null };
  const code = String(b.code || '').trim().toUpperCase();
  // period: a week (2026-W47) or, for a day plan, the day (2026-11-17)
  if (!b.week || !code || !(/^(\d{4}-W\d{2}|\d{4}-\d{2}-\d{2})$/.test(b.week) || parseRound(b.week))) throw new HttpError(400, 'Choose the week or day and plant.');
  const v = String(b.received ?? '').trim();
  if (!v) await env.DB.prepare('DELETE FROM plant_received WHERE week = ? AND code = ?').bind(b.week, code).run();
  else await env.DB.prepare('INSERT OR REPLACE INTO plant_received (week, code, received, by_user, at) VALUES (?,?,?,?,?)').bind(b.week, code, v.slice(0, 20), s.u, now()).run();
  await broadcast(env, { type: 'data', src: 'plants', by: s.u, rows: 0, weeks: [b.week] });
  return json({ ok: true });
}

async function handlePlants(env: Env, req: Request) {
  if (req.method === 'GET') return json({ plants: (await env.DB.prepare('SELECT code, name, responsible, target, sort FROM plant_info ORDER BY sort, code').all()).results });
  // plants and their target times are system settings: admin only
  const s = await requireUser(env, req, 'admin');
  const b = (await req.json()) as { plants?: { code: string; name?: string; responsible?: string; target?: string; sort?: number }[]; remove?: string[] };
  const stmts: D1PreparedStatement[] = [];
  for (const p of b.plants || []) {
    const code = String(p.code || '').trim().toUpperCase();
    if (!code) continue;
    stmts.push(env.DB.prepare('INSERT OR REPLACE INTO plant_info (code, name, responsible, target, sort) VALUES (?,?,?,?,?)')
      .bind(code, txt(p.name), txt(p.responsible), txt(p.target), Number(p.sort) || 0));
  }
  for (const c of b.remove || []) stmts.push(env.DB.prepare('DELETE FROM plant_info WHERE code = ?').bind(String(c).toUpperCase()));
  if (!stmts.length) throw new HttpError(400, 'Nothing to save.');
  stmts.push(env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'plants', `Plant settings saved (${(b.plants || []).length})`));
  await env.DB.batch(stmts);
  await broadcast(env, { type: 'data', src: 'plants', by: s.u, rows: 0 });
  return json({ ok: true });
}

/** POST {week, lines:[{key, qi, block}]} releases QI / Block to UR; DELETE ?week=&key= undoes it (no key = the whole week). */
async function handleRelease(env: Env, req: Request) {
  const s = await requireUser(env, req, 'editor');
  const url = new URL(req.url);
  if (req.method === 'DELETE') {
    const week = url.searchParams.get('week'), key = url.searchParams.get('key');
    if (!week) throw new HttpError(400, 'Choose a week.');
    await env.DB.prepare(`DELETE FROM stock_release WHERE week = ?${key ? ' AND key = ?' : ''}`).bind(...(key ? [week, key] : [week])).run();
    await broadcast(env, { type: 'data', src: 'release', by: s.u, rows: 0, weeks: [week] });
    return json({ ok: true });
  }
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
  const b = (await req.json()) as { week?: string; lines?: { key: string; qi?: number; block?: number }[] };
  if (!b.week || !Array.isArray(b.lines) || !b.lines.length) throw new HttpError(400, 'Choose the lines to release.');
  const at = now();
  const stmts = b.lines.filter((l) => l.key && (num(l.qi) > 0 || num(l.block) > 0)).map((l) =>
    env.DB.prepare('INSERT OR REPLACE INTO stock_release (week, key, qi, block, by_user, at) VALUES (?,?,?,?,?,?)').bind(b.week, l.key, Math.max(0, num(l.qi)), Math.max(0, num(l.block)), s.u, at));
  if (!stmts.length) throw new HttpError(400, 'Nothing to release: those lines have no QI or Block stock.');
  const qty = b.lines.reduce((t, l) => t + Math.max(0, num(l.qi)) + Math.max(0, num(l.block)), 0);
  stmts.push(env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(at, s.u, 'release', `Released ${Math.round(qty * 1000) / 1000} QI/Block to UR on ${stmts.length} line(s), ${b.week}`));
  await env.DB.batch(stmts);
  await broadcast(env, { type: 'data', src: 'release', by: s.u, rows: stmts.length - 1, weeks: [b.week] });
  return json({ ok: true, lines: stmts.length - 1, qty });
}

/** POST {week, item, key, date, qty} assigns left-over dispatch of an item to a plan line; DELETE /api/dispatch/assign/:id removes it. */
async function handleAssign(env: Env, req: Request, id: string) {
  const s = await requireUser(env, req, 'editor');
  if (req.method === 'DELETE') {
    const row = await env.DB.prepare('SELECT week FROM dispatch_assign WHERE id = ?').bind(Number(id)).first<{ week: string }>();
    if (!row) throw new HttpError(404, 'That assignment is already gone.');
    await env.DB.prepare('DELETE FROM dispatch_assign WHERE id = ?').bind(Number(id)).run();
    await broadcast(env, { type: 'data', src: 'dispatch', by: s.u, rows: 0, weeks: [row.week] });
    return json({ ok: true });
  }
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
  const b = (await req.json()) as { week?: string; item?: string; key?: string; date?: string | null; qty?: number; lines?: { key: string; date: string | null; qty: number }[] };
  if (b.item === UR_LEFT && Array.isArray(b.lines)) {
    if (!b.week || !b.lines.length) throw new HttpError(400, 'Choose the lines.');
    const list = b.lines.filter((l) => l.key && num(l.qty) > 0);
    const at = now();
    const stmts = list.map((l) => env.DB.prepare('INSERT INTO dispatch_assign (week, item, line, qty, by_user, at) VALUES (?,?,?,?,?,?)').bind(b.week, UR_LEFT, `${l.key}|${l.date ?? ''}`, num(l.qty), s.u, at));
    if (!stmts.length) throw new HttpError(400, 'Those lines have no UR left to add.');
    const qty = list.reduce((t, l) => t + num(l.qty), 0);
    stmts.push(env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(at, s.u, 'dispatch', `UR left added to Dispatched: ${Math.round(qty * 1000) / 1000} on ${list.length} line(s), ${b.week}`));
    for (let i = 0; i < stmts.length; i += 90) await env.DB.batch(stmts.slice(i, i + 90));
    await broadcast(env, { type: 'data', src: 'dispatch', by: s.u, rows: list.length, weeks: [b.week] });
    return json({ ok: true, lines: list.length, qty });
  }
  const qty = num(b.qty);
  if (!b.week || !b.item || !b.key || !(qty > 0)) throw new HttpError(400, 'Choose the dispatch item, a plan line and a QTY above 0.');
  const line = await env.DB.prepare('SELECT so, li, item FROM plan WHERE week = ? AND key = ? AND COALESCE(date, \'\') = ?').bind(b.week, b.key, b.date ?? '').first<Row>();
  if (!line) throw new HttpError(404, 'That plan line is not in this week.');
  await env.DB.batch([
    env.DB.prepare('INSERT INTO dispatch_assign (week, item, line, qty, by_user, at) VALUES (?,?,?,?,?,?)').bind(b.week, normId(b.item), `${b.key}|${b.date ?? ''}`, qty, s.u, now()),
    env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'dispatch', `${b.item === UR_LEFT ? 'UR left added to Dispatched:' : 'Assigned'} ${qty}${b.item === UR_LEFT ? '' : ' of dispatch item ' + normId(b.item)} to ${line.so} / ${line.li} / ${line.item} (${b.week})`),
  ]);
  await broadcast(env, { type: 'data', src: 'dispatch', by: s.u, rows: 1, weeks: [b.week] });
  return json({ ok: true });
}

// ---------------------------------------------------------------- clearing the database (admin)

/** What "Clear database" can empty. Users and sign-in keys are never touched. */
const CLEAR_GROUPS: Record<string, { label: string; tables: string[] }> = {
  plan: { label: 'Day plans (days, Picks, plan lines) + dashboard edits', tables: ['plan', 'line_status', 'plant_received', 'stock_release', 'dispatch_assign', 'pick_round', 'plan_day', 'follow_close', 'pick_job', 'bal_close'] },
  stock: { label: 'Stock reports (ZMMBE, KFC, PFC, PLANT, TRR)', tables: ['stock', 'stock_sent', 'trr'] },
  pickdata: { label: 'Pick data (ZINR, ZCOMENT VIEW, Korber, ZROLLMGT, ZMM_TRR)', tables: ['zinr', 'zcoment', 'korber', 'zroll', 'ztrr'] },
  picks: { label: 'Pick history + packing lists', tables: ['picks', 'pick_req', 'pick_run', 'ur_base', 'pallet_used'] },
  dispatch: { label: 'Old dispatch uploads', tables: ['dispatch'] },
  settings: { label: 'Plant settings', tables: ['plant_info'] },
  history: { label: 'Upload history + activity log', tables: ['uploads', 'activity'] },
  files: { label: 'Uploaded Excel files (the originals kept for download)', tables: ['upload_file_part', 'upload_file'] },
};
/**
 * The uploaded Excel files, kept exactly as they were so they can be downloaded again (base64, 1 MB parts):
 *   POST /api/files/start {name, size, mime, sha, srcs, rid, parts} → {id} (the same file again for the same scope: {id, dup})
 *   POST /api/files/part {id, n, data}   POST /api/files/done {id}
 *   GET  /api/files?rid=&src=            → the files, newest first (an editor sees their own)
 *   GET  /api/files/part?id=&n=          → {data}        DELETE /api/files?id=
 * The newest 15 files of each report and scope are kept, and 150 MB in all (the oldest go first; the D1 free plan holds 500 MB).
 */
const FILE_MAX = 40 * 1024 * 1024, FILE_KEEP = 15, FILES_TOTAL = 150 * 1024 * 1024;
async function handleFiles(env: Env, req: Request, p: string) {
  const url = new URL(req.url);
  const fileOf = async (id: unknown) => {
    const f = await env.DB.prepare('SELECT * FROM upload_file WHERE id = ?').bind(Number(id) || 0).first<Row>();
    if (!f) throw new HttpError(404, 'That file is no longer kept.');
    return f;
  };
  if (p === '/api/files' && req.method === 'GET') {
    const s = await requireUser(env, req);
    const rid = url.searchParams.get('rid'), src = url.searchParams.get('src');
    const mine = s.role === 'editor' ? s.u : null;
    const rows = (await env.DB.prepare(`SELECT id, name, mime, size, srcs, rid, uploaded_by, uploaded_at, parts FROM upload_file WHERE complete = 1
        AND (?1 IS NULL OR COALESCE(rid, '') = ?1) AND (?2 IS NULL OR (',' || srcs || ',') LIKE '%,' || ?2 || ',%') AND (?3 IS NULL OR uploaded_by = ?3)
        ORDER BY uploaded_at DESC, id DESC LIMIT 300`).bind(rid === null ? null : rid, src || null, mine).all<Row>()).results;
    const tot = await env.DB.prepare('SELECT COUNT(*) n, COALESCE(SUM(size), 0) size FROM upload_file WHERE complete = 1').first<Row>();
    return json({ files: rows, total: tot, keep: FILE_KEEP, max: FILES_TOTAL });
  }
  if (p === '/api/files/part' && req.method === 'GET') {
    const s = await requireUser(env, req);
    const f = await fileOf(url.searchParams.get('id'));
    if (s.role === 'editor' && f.uploaded_by !== s.u) throw new HttpError(403, 'This file was uploaded by another user.');
    const x = await env.DB.prepare('SELECT data FROM upload_file_part WHERE file_id = ? AND n = ?').bind(f.id, Number(url.searchParams.get('n')) || 0).first<Row>();
    if (!x) throw new HttpError(404, 'A part of this file is missing.');
    return json({ data: x.data });
  }
  if (p === '/api/files' && req.method === 'DELETE') {
    const s = await requireUser(env, req, 'editor');
    const f = await fileOf(url.searchParams.get('id'));
    if (s.role !== 'admin' && f.uploaded_by !== s.u) throw new HttpError(403, 'Only an admin can delete another user\'s file.');
    await env.DB.batch([env.DB.prepare('DELETE FROM upload_file_part WHERE file_id = ?').bind(f.id), env.DB.prepare('DELETE FROM upload_file WHERE id = ?').bind(f.id)]);
    await logActivity(env, s.u, 'file', `Deleted the kept file ${String(f.name).slice(0, 120)}`);
    return json({ ok: true });
  }
  const s = await requireUser(env, req, 'editor');
  const b = (await req.json()) as { id?: number; name?: string; size?: number; mime?: string; sha?: string; srcs?: string[]; rid?: string | null; parts?: number; n?: number; data?: string };
  if (p === '/api/files/start' && req.method === 'POST') {
    const name = String(b.name || '').trim().slice(0, 200), size = Number(b.size) || 0, parts = Number(b.parts) || 0;
    if (!name) throw new HttpError(400, 'No file name.');
    if (!(size > 0) || size > FILE_MAX) throw new HttpError(400, `The file must be 1 byte to ${FILE_MAX / 1024 / 1024} MB.`);
    if (!(parts >= 1) || parts > 80) throw new HttpError(400, 'Wrong number of parts.');
    const srcs = Array.from(new Set((b.srcs || []).map((x) => String(x).trim().toLowerCase()).filter((x) => /^[a-z0-9_-]{1,20}$/.test(x)))).sort().join(',');
    const rid = b.rid ? String(b.rid).slice(0, 60) : null, sha = String(b.sha || '').slice(0, 80) || null;
    // the same file uploaded again (same content, name and scope): kept once, its date and reports updated
    const dup = sha ? await env.DB.prepare("SELECT id, srcs FROM upload_file WHERE complete = 1 AND sha = ? AND name = ? AND COALESCE(rid, '') = COALESCE(?, '') AND uploaded_by = ?").bind(sha, name, rid, s.u).first<Row>() : null;
    if (dup) {
      const all = Array.from(new Set([...String(dup.srcs || '').split(','), ...srcs.split(',')].filter(Boolean))).sort().join(',');
      await env.DB.prepare('UPDATE upload_file SET srcs = ?, uploaded_at = ? WHERE id = ?').bind(all, now(), dup.id).run();
      return json({ id: dup.id, dup: true });
    }
    // parts left by an upload that never finished
    await env.DB.batch([
      env.DB.prepare("DELETE FROM upload_file_part WHERE file_id IN (SELECT id FROM upload_file WHERE complete = 0 AND uploaded_at < ?)").bind(new Date(Date.now() - 3600_000).toISOString()),
      env.DB.prepare("DELETE FROM upload_file WHERE complete = 0 AND uploaded_at < ?").bind(new Date(Date.now() - 3600_000).toISOString()),
    ]);
    const r = await env.DB.prepare('INSERT INTO upload_file (name, mime, size, sha, srcs, rid, uploaded_by, uploaded_at, parts, complete) VALUES (?,?,?,?,?,?,?,?,?,0) RETURNING id')
      .bind(name, String(b.mime || '').slice(0, 120) || null, size, sha, srcs, rid, s.u, now(), parts).first<Row>();
    return json({ id: r?.id });
  }
  const f = await fileOf(b.id);
  if (f.uploaded_by !== s.u) throw new HttpError(403, 'This upload belongs to another user.');
  if (p === '/api/files/part' && req.method === 'POST') {
    const n = Number(b.n), data = String(b.data || '');
    if (Number(f.complete)) throw new HttpError(409, 'This file is already saved.');
    if (!Number.isInteger(n) || n < 0 || n >= Number(f.parts)) throw new HttpError(400, 'Wrong part number.');
    if (!data || data.length > 1_500_000 || !/^[A-Za-z0-9+/=]+$/.test(data)) throw new HttpError(400, 'Wrong part data.');
    await env.DB.prepare('INSERT INTO upload_file_part (file_id, n, data) VALUES (?,?,?) ON CONFLICT(file_id, n) DO UPDATE SET data = excluded.data').bind(f.id, n, data).run();
    return json({ ok: true });
  }
  if (p === '/api/files/done' && req.method === 'POST') {
    const got = await env.DB.prepare('SELECT COUNT(*) n, COALESCE(SUM(length(data)), 0) len, SUM(CASE WHEN substr(data, -2) = \'==\' THEN 2 WHEN substr(data, -1) = \'=\' THEN 1 ELSE 0 END) pad FROM upload_file_part WHERE file_id = ?').bind(f.id).first<Row>();
    const bytes = (Number(got?.len) / 4) * 3 - Number(got?.pad || 0);
    if (Number(got?.n) !== Number(f.parts) || Math.abs(bytes - Number(f.size)) > 0) throw new HttpError(400, `The file did not arrive in full (${got?.n} of ${f.parts} parts) — upload it again.`);
    await env.DB.prepare('UPDATE upload_file SET complete = 1, uploaded_at = ? WHERE id = ?').bind(now(), f.id).run();
    // keep the newest files of each report + scope, and the total under the limit (the oldest go first)
    const old = (await env.DB.prepare(`SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY srcs, COALESCE(rid, '') ORDER BY uploaded_at DESC, id DESC) rn, srcs FROM upload_file WHERE complete = 1 AND srcs <> 'dayend')
        WHERE rn > CASE WHEN srcs IN ('inv-sap', 'inv-pfc', 'inv-korber') THEN 1 ELSE ? END`).bind(FILE_KEEP).all<Row>()).results.map((x) => Number(x.id)); // v171: the inventory files: the latest of each
    const byAge = (await env.DB.prepare("SELECT id, size FROM upload_file WHERE complete = 1 AND srcs <> 'dayend' ORDER BY uploaded_at DESC, id DESC").all<Row>()).results; // v155: Day end reports are kept
    let t = 0; for (const x of byAge) { t += Number(x.size) || 0; if (t > FILES_TOTAL && Number(x.id) !== Number(f.id)) old.push(Number(x.id)); }
    if (old.length) {
      const J = JSON.stringify(Array.from(new Set(old)));
      await env.DB.batch([env.DB.prepare('DELETE FROM upload_file_part WHERE file_id IN (SELECT value FROM json_each(?))').bind(J), env.DB.prepare('DELETE FROM upload_file WHERE id IN (SELECT value FROM json_each(?))').bind(J)]);
    }
    return json({ ok: true, id: f.id, pruned: old.length });
  }
  throw new HttpError(404, 'Not found.');
}

async function handleClearDb(env: Env, req: Request) {
  const s = await requireUser(env, req, 'admin');
  const b = (await req.json()) as { groups?: string[]; confirm?: string };
  const groups = (b.groups || []).filter((g) => CLEAR_GROUPS[g]);
  if (!groups.length) throw new HttpError(400, 'Choose what to clear.');
  if (String(b.confirm || '').trim().toUpperCase() !== 'CLEAR') throw new HttpError(400, 'Type CLEAR to confirm.');
  const counts: Record<string, number> = {};
  const stmts: D1PreparedStatement[] = [];
  for (const g of groups) for (const t of CLEAR_GROUPS[g].tables) {
    try { counts[t] = (await env.DB.prepare(`SELECT COUNT(*) n FROM ${t}`).first<{ n: number }>())?.n ?? 0; stmts.push(env.DB.prepare(`DELETE FROM ${t}`)); } catch { /* table not created */ }
  }
  if (groups.includes('pickdata')) stmts.push(env.DB.prepare("DELETE FROM config WHERE k = 'korber_header'"));
  stmts.push(env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'clear',
    `Database cleared: ${groups.map((g) => CLEAR_GROUPS[g].label).join('; ')} (${Object.entries(counts).map(([t, n]) => `${t} ${n}`).join(', ')})`));
  await env.DB.batch(stmts);
  await broadcast(env, { type: 'data', src: 'clear', by: s.u, rows: 0 });
  return json({ ok: true, cleared: counts });
}

// ---------------------------------------------------------------- picking: ZINR, ZCOMENT VIEW, Korber inventory

const PICK_SCHEMA = [
  // SAP ZINR: inspection lots (one per batch per SO line)
  `CREATE TABLE IF NOT EXISTS zinr (lot TEXT NOT NULL, plant TEXT, sloc TEXT, batch TEXT, material TEXT, qty REAL, uom TEXT, so TEXT, li TEXT,
     vendor_batch TEXT, invoice TEXT, created TEXT, style TEXT, po TEXT)`,
  'CREATE INDEX IF NOT EXISTS zinr_key ON zinr(so, li, material, batch)',
  // SAP ZCOMENT VIEW, Shade Report rows only: one row per roll of an inspection lot
  `CREATE TABLE IF NOT EXISTS zcoment (lot TEXT NOT NULL, material TEXT, batch TEXT, vendor_batch TEXT, roll_qty REAL, roll_no TEXT, barcode TEXT,
     shade TEXT, sys_roll TEXT, accept TEXT, description TEXT)`,
  'CREATE INDEX IF NOT EXISTS zcoment_lot ON zcoment(lot)',
  'CREATE INDEX IF NOT EXISTS zcoment_barcode ON zcoment(barcode)',
  // Korber inventory (only rolls of items in the plan); raw = the full row as uploaded, for the Korber-format download
  `CREATE TABLE IF NOT EXISTS korber (pallet TEXT NOT NULL, item TEXT, lot TEXT, qty REAL, uom TEXT, invoice TEXT, location TEXT, supplier_hu TEXT,
     status TEXT, raw TEXT, po TEXT, pcore TEXT)`,
  'CREATE INDEX IF NOT EXISTS korber_pallet ON korber(pallet)',

  'CREATE INDEX IF NOT EXISTS korber_item_lot ON korber(item, lot)',
  // one pick request = one "1st / 2nd / 3rd" sheet of the day's packing list
  `CREATE TABLE IF NOT EXISTS pick_req (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, seq INTEGER NOT NULL, pick_no TEXT, week TEXT, line TEXT,
     so TEXT, li TEXT, item TEXT, plant TEXT, need REAL, qty REAL, rolls INTEGER, by_user TEXT, at TEXT, cancelled_at TEXT, cancelled_by TEXT, match TEXT)`,
  'CREATE INDEX IF NOT EXISTS pick_req_day ON pick_req(day)',
  // every roll picked; a roll is never picked twice, a partial pick leaves its balance pickable
  `CREATE TABLE IF NOT EXISTS picks (id INTEGER PRIMARY KEY AUTOINCREMENT, req_id INTEGER NOT NULL, day TEXT, week TEXT, line TEXT, so TEXT, li TEXT, item TEXT,
     pallet TEXT NOT NULL, qty REAL NOT NULL, roll_qty REAL, partial INTEGER DEFAULT 0, shade TEXT, lot TEXT, insp_lot TEXT, batch TEXT, note TEXT,
     by_user TEXT, at TEXT, cancelled_at TEXT, cancelled_by TEXT, korber TEXT, tn TEXT)`,
  'CREATE INDEX IF NOT EXISTS picks_pallet ON picks(pallet)',
  'CREATE INDEX IF NOT EXISTS picks_week_line ON picks(week, line)',
  'CREATE INDEX IF NOT EXISTS picks_req ON picks(req_id)',
];

const hnorm = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
/** v162: the ZROLLMGT comment columns that carry a TRANSFER NOTE ("12354/TN#1768292") */
const TN_COMMENTS = ['qmcomment1', 'qmcomment2', 'recomment1', 'qmcomment3', 'recomment3', 'recomment2', 'reinspectioncomment1', 'reinspectioncomment2', 'reinspectioncomment3'];
/**
 * v162: where each TRANSFER NOTE goes (SO / Line Item): ZMM_TRR To Sales Order + Item, else (no ZMM_TRR row) the ZINSR lot of
 * the transfer whose ZCOMENT VIEW comment has the TN#
 */
async function tnDest(env: Env, tns: string[]): Promise<Map<string, { so: string; li: string }[]>> {
  const out = new Map<string, { so: string; li: string }[]>();
  const k = (v: unknown) => String(v ?? '').trim().replace(/^0+(?=\d)/, '');
  const add = (t: unknown, so: unknown, li: unknown) => { const x = { so: normId(so), li: normId(li) }; const a = out.get(k(t)) ?? []; if (!a.some((y) => y.so === x.so && y.li === x.li)) a.push(x); out.set(k(t), a); };
  if (!tns.length) return out;
  for (const t of (await env.DB.prepare('SELECT tn, to_so, to_li FROM ztrr WHERE tn IN (SELECT value FROM json_each(?))').bind(JSON.stringify(tns)).all<Row>()).results) add(t.tn, t.to_so, t.to_li);
  for (const t of tns.filter((x) => !out.has(k(x)))) {
    let ls: string[] = [];
    try { ls = (await env.DB.prepare("SELECT DISTINCT lot FROM zcoment WHERE tn >= '|' AND instr(tn, ?) > 0").bind(`|${k(t)}|`).all<Row>()).results.map((x) => String(x.lot)); } catch { /* no zcoment.tn yet */ }
    if (ls.length) for (const z of (await env.DB.prepare('SELECT DISTINCT so, li FROM zinr WHERE lot IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ls)).all<Row>()).results) add(t, z.so, z.li);
  }
  return out;
}
/** the Transfer Request Numbers in a ZROLLMGT row's comment columns → "|1768292|" (null = none) */
/**
 * v173: a ZMM_TRR row's TRANSFER NOTE rolls — ZROLLMGT rows of the same Material and System Batch (= ZMM_TRR Batch) whose QM Comment 1
 * is the ZMM_TRR From SO Report No. Brackets ( ) / [ ] and spaces do not count, and SAP cuts From SO Report No at 18 characters
 * ("74503(*260703013A1" for "74503(*260703013A1)"): a cut one (an unclosed bracket, or 18+ characters) matches the comment it begins.
 */
const repKey = (v: unknown) => String(v ?? '').toUpperCase().replace(/[\s()[\]{}]/g, '');
function repMatch(rep: unknown, qm: unknown): boolean {
  const a = repKey(rep), b = repKey(qm);
  if (!a || !b) return false;
  if (a === b) return true;
  const t = String(rep ?? '').trim();
  const open = (t.match(/[([{]/g) || []).length > (t.match(/[)\]}]/g) || []).length;
  return (open || t.length >= 18) && b.startsWith(a);
}
/** v281: the Vendor Batch inside a From SO Report No: "72226(260928810B)" → 260928810B, "67179(*260612046B)" → 260612046B */
function repVb(rep: unknown): string {
  const m = /[([{]\s*\*?\s*([A-Za-z0-9-]+)/.exec(String(rep ?? ''));
  return m ? m[1].toUpperCase() : '';
}
/** the same Vendor Batch — SAP cuts the From SO Report No at 18 characters, so a cut one only has to begin the same */
function vbSame(want: string, vb: unknown, rep: string): boolean {
  const a = want.toUpperCase(), b = String(vb ?? '').trim().toUpperCase();
  if (!a || !b || a === b) return true;
  const t = rep.trim(); const cut = t.length >= 18 || (t.match(/[([{]/g) || []).length > (t.match(/[)\]}]/g) || []).length;
  return cut && (b.startsWith(a) || a.startsWith(b));
}
function tnTags(header: unknown[], row: unknown[]): string | null {
  const out = new Set<string>();
  header.forEach((h, i) => {
    if (!TN_COMMENTS.includes(hnorm(h))) return;
    for (const m of String(row[i] ?? '').toUpperCase().matchAll(/TN\s*#\s*(\d{4,})/g)) out.add(m[1].replace(/^0+(?=\d)/, ''));
  });
  return out.size ? `|${Array.from(out).join('|')}|` : null;
}
/** Column positions by header name (first match wins: Korber repeats some names at the end). */
function headerIndex(header: unknown[], names: Record<string, string[]>) {
  const h = header.map(hnorm);
  const out: Record<string, number> = {};
  for (const [field, aliases] of Object.entries(names)) out[field] = aliases.map((a) => h.indexOf(hnorm(a))).find((i) => i >= 0) ?? -1;
  return out;
}
const PICK_COLS: Record<'zinr' | 'zcoment' | 'korber' | 'zroll' | 'ztrr', Record<string, string[]>> = {
  // SAP ZMM_TRR (transfer requests): its first "Sales Document Item" is the To SO's item
  ztrr: {
    tn: ['Transfer Request Number', 'TN Number', 'TN No', 'Transfer Note'], tn_date: ['Date in Format YYYYMMSS in 8 Characters', 'Date'], to_so: ['To Sales Order'], to_li: ['Sales Document Item'],
    material: ['Material'], to_plant: ['To Plant'], from_so: ['From Sales Order'], batch: ['Batch'], qty: ['Order Quantity'], approved: ['Inspection Approve Qty'], tqty: ['Transfer Quantity'], status: ['Status'], rep: ['From SO Report No'], to_rep: ['To SO Report No'],
  },
  // SAP ZROLLMGT (roll management): where each roll (Barcode Number) is
  zroll: {
    barcode: ['Barcode Number', 'Barcode No', 'Barcode No.', 'Barcode', 'Roll Barcode', 'Roll Barcode Number', 'HU Number', 'Handling Unit'], bin: ['StorageBin', 'Storage Bin', 'Bin', 'Bin Location', 'Storage Bin Location'],
    material: ['Material', 'Material Number', 'Item Code'], batch: ['System Batch', 'System Batch No', 'System Batch Number', 'Sys Batch', 'SAP Batch', 'SAP Batch No', 'Batch No', 'Batch Number', 'Batch'], qty: ['Available Quantity', 'Available Qty', 'Quantity', 'Qty', 'Roll Qty', 'Roll Quantity', 'Length'], uom: ['UoM', 'Unit', 'Base UoM', 'Base Unit of Measure'],
    sloc: ['Storage Location', 'Sloc', 'St Location', 'SLoc'], plant: ['Plant'], so: ['Sales Order', 'SO', 'Sales Document'], li: ['Line Item', 'LI', 'SO Item', 'Item'], status: ['Status', 'Roll Status', 'Stock Status', 'Stock Type', 'Stock Category', 'Stock Cat.'],
    // v189: the roll's inspection lot without ZCMNTVIEW: Mat. Doc = ZINSR Material Document (+ Material, System Batch, Vendor Batch)
    vendor_batch: ['Vendor Batch'], mat_doc: ['Mat. Doc', 'Mat. Doc.', 'Material Document', 'Material Doc.'], vendor_roll: ['Vendor Roll', 'Vendor Roll No'], roll_no: ['Roll No', 'Roll No.'], shade: ['Shade Grp', 'Shade Group', 'Shade'],
  },
  zinr: {
    lot: ['Inspection Lot'], plant: ['Plant'], sloc: ['Storage Location'], batch: ['Batch'], material: ['Material'], qty: ['Insp. Lot Quantity', 'Inspection Lot Quantity'],
    uom: ['Base UoM'], so: ['Sales Order'], li: ['Line Item'], vendor_batch: ['Vendor Batch'], invoice: ['Vendor Invoice No'], created: ['Lot Creation Date'], style: ['Customer Style'],
    po: ['Purchasing Document', 'Purchasing Doc.', 'Purchase Order', 'PO Number'], mat_doc: ['Material Document', 'Material Doc.', 'Mat. Doc'],
  },
  zcoment: {
    // two layouts: the detail export (Inspection lot, Material, System Batch, Report Name, Roll qty.) and the roll view
    // (Inspection #, Batch, Roll No.; no Material — it comes from ZINR — and no Roll qty — Korber's Actual Qty is the QTY)
    lot: ['Inspection lot', 'Inspection #', 'Inspection No', 'Inspection Lot No'], material: ['Material', 'Material #'], batch: ['System Batch', 'Batch'], report: ['Report Name'],
    vendor_batch: ['Vendor Batch'], roll_qty: ['Roll qty.', 'Roll qty'], roll_no: ['Vendor Roll No'], barcode: ['Barcode Number'], shade: ['Shade'],
    sys_roll: ['System Roll No.', 'Roll No.'], accept: ['Accept/Reject'], description: ['Material Description'],
  },
  korber: {
    pallet: ['Pallet'], item: ['Item Number'], display: ['Display Item Number'], lot: ['Lot Number'], qty: ['Actual Qty'], uom: ['Uom'], invoice: ['Invoice Number'], location: ['Location Id'],
    supplier_hu: ['Supplier Hu'], status: ['Status'], po: ['Po Number'], pick_id: ['Pick Id'], wh: ['Wh Id', 'Warehouse Id', 'Wh'], fifo: ['Fifo Date', 'FIFO Date', 'Fifo'],
  },
};
const REQUIRED: Record<string, string[]> = { ztrr: ['tn', 'to_so', 'to_li', 'material'], zroll: ['barcode', 'bin'], zinr: ['lot', 'batch', 'material', 'qty', 'so', 'li'], zcoment: ['lot', 'roll_no', 'shade'], korber: ['pallet', 'item', 'lot', 'qty'] };
const PICK_LABEL: Record<string, string> = { ztrr: 'ZMM_TRR', zroll: 'ZROLLMGT', zinr: 'ZINR', zcoment: 'ZCOMENT VIEW', korber: 'Korber inventory' };
const up = (v: unknown) => String(v ?? '').trim().toUpperCase();
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const colomboDay = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

/**
 * v129: a roll and where its QTY can go on another SO line (the cut roll balance tally, and a pick whose batch lot is full):
 * same Material and LI, UR in ZMMBE of the roll's System Batch, SO Plant = the Pick plant's code (Settings → Plants &
 * target times), a ZINSR lot with the roll's Vendor Batch (= Korber Lot Number) and room in it.
 */
async function tallyInfo(env: Env, pallet: string, src: Row, used: Map<string, number> = new Map(), E: Env = env) {
  const st0 = await getSettings(E);
  const plantLocs = new Set((st0.plantSlocs || []).map((x) => up(normId(x))));
  const lrid = weekPlantRid(String(src.week), src.plant);
  const kenv = await envFor(E, lrid);
  const k = await kenv.DB.prepare('SELECT * FROM korber WHERE pallet = ?').bind(up(pallet)).first<Row>();
  const pp = await palletPicks(E, pallet, kenv);
  // what the roll really has: the Korber QTY, at most its ZROLLMGT Available
  const zr = await kenv.DB.prepare('SELECT qty, batch, rid FROM zroll WHERE barcode = ? ORDER BY COALESCE(qty, 0) DESC').bind(up(pallet)).first<Row>();
  const base0 = pp.base ?? Number(k?.qty ?? 0);
  let balance = Math.max(0, r3(base0 - pp.before));
  // ZROLLMGT Available is as of its upload: only what was picked from the roll after that upload comes off it
  if (zr && zr.qty !== null && Number.isFinite(Number(zr.qty)) && st0.zrollAvail === true) {
    const zAt = (await E.DB.prepare("SELECT MAX(uploaded_at) at FROM uploads WHERE src = 'zroll' AND rid = ?").bind(String(zr.rid ?? '')).first<{ at: string | null }>())?.at ?? '';
    const afterZ = Number((await E.DB.prepare('SELECT COALESCE(SUM(qty), 0) q FROM picks WHERE upper(pallet) = ? AND cancelled_at IS NULL AND at > ?').bind(up(pallet), zAt).first<{ q: number }>())?.q ?? 0);
    balance = Math.max(0, Math.min(balance, r3(Number(zr.qty) - afterZ)));
  }
  const base = base0;
  const vb = up(k?.lot);
  const targets: Row[] = [];
  // the SO Plant a balance may go to: the Plant code (Settings → Plants & target times) of the Pick's plant — by its
  // code or its Name; only an SO line with that SO Plant in ZMMBE takes it
  const sq = (v: unknown) => up(String(v ?? '').replace(/\s+/g, ''));
  const pickPlant = sq(parseRound(src.week)?.plant ?? src.plant);
  const pinfo = pickPlant ? (await E.DB.prepare('SELECT code, name FROM plant_info').all<Row>()).results.find((x) => sq(x.code) === pickPlant || sq(x.name) === pickPlant) : undefined;
  const srcPlants = new Set<string>(pinfo ? [sq(pinfo.code)] : []);
  // v145: an INTERLINING / FUSIBLE item (ZMMBE Material Description) — its balance goes to another SO line without the
  // ZINSR lot / Vendor Batch and ZROLLMGT System Batch checks (as its picks): same Material, LI, SO Plant and UR
  const trim = k && balance > 1e-9 && srcPlants.size ? !!(await trimItem(kenv, normId(src.item), (await kenv.DB.prepare("SELECT descr FROM stock WHERE src = 'zmmbe' AND material = ? LIMIT 50").bind(normId(src.item)).all<Row>()).results)) : false;
  if (k && (vb || trim) && balance > 1e-9 && srcPlants.size) {
    // ZMMBE: same Material and LI number, UR in the warehouse (not the plant storage locations) — the cut roll's own SO
    // line first (its UR left after the cut takes the balance), then another SO
    const st = (await kenv.DB.prepare("SELECT key, so, li, material, batch, sloc, so_plant, ur, total, qi, block, assigned, plant FROM stock WHERE src = 'zmmbe' AND material = ? AND li = ? AND ur > 0")
      .bind(normId(src.item), normId(src.li)).all<Row>()).results.filter((x) => !plantLocs.has(up(normId(x.sloc))))
      // only an SO of the same SO Plant as the cut roll's SO line (ZMMBE SO Plant; else the Pick's plant)
      .filter((x) => srcPlants.has(sq(x.so_plant)));
    const zLatest = (await E.DB.prepare("SELECT MAX(uploaded_at) at FROM uploads WHERE src = 'zmmbe' AND rid IN (?1, '') ORDER BY (rid = ?1) DESC").bind(lrid).first<{ at: string | null }>())?.at ?? '';
    const zAt = await zBaseAt(E, lrid, zLatest);
    // the SO lines the roll was cut for (in the plan): their own UR takes the balance first
    const ownLines = new Set([`${normId(src.so)}|${normId(src.li)}`, ...pp.picks.map((x) => `${normId(x.so)}|${normId(x.li)}`)]);
    for (const key of Array.from(new Set(st.map((x) => String(x.key))))) {
      const rows = st.filter((x) => String(x.key) === key);
      const [so, li, item] = key.split('|');
      // ZINSR: a lot of that SO line with the roll's Vendor Batch
      const lots = trim ? [] : (await kenv.DB.prepare('SELECT lot, batch, vendor_batch, qty, invoice, po, so, li, material FROM zinr WHERE so = ? AND li = ? AND material = ? AND upper(vendor_batch) = ?').bind(so, li, item, vb).all<Row>()).results;
      if (!lots.length && !trim) continue;
      // what that SO line already took: since the ZMMBE upload (not in its UR yet), and from these lots
      // what that SO line took since the ZMMBE upload (not out of its UR yet), by SAP batch: a roll counts on its
      // ZROLLMGT batch, a tallied balance on the batch it was tallied to
      // v256: this Pick's picks since the ZMMBE of its first run; other Picks' picks since the latest ZMMBE upload
      const took = (await E.DB.prepare("SELECT pallet, qty, batch, note FROM picks WHERE substr(line, 1, length(?1) + 1) = ?1 || '|' AND cancelled_at IS NULL AND ((week = ?3 AND at > ?2) OR (COALESCE(week, '') <> ?3 AND at > ?4))").bind(key, zAt, lrid, zLatest || zAt).all<Row>()).results;
      const after = r3(took.reduce((t, x) => t + Number(x.qty || 0), 0));
      const usedB = new Map<string, number>();
      for (const x of took) {
        const zb = String(x.note ?? '').startsWith('Cut roll balance tallied') ? null : (await kenv.DB.prepare('SELECT batch FROM zroll WHERE barcode = ? ORDER BY COALESCE(qty, 0) DESC').bind(up(x.pallet)).first<Row>())?.batch;
        const b0 = normId(String(zb ?? String(x.batch ?? '').split(',')[0]));
        usedB.set(b0, r3((usedB.get(b0) ?? 0) + Number(x.qty || 0)));
      }
      const lotIds = lots.map((l) => String(l.lot));
      const fromLots = r3(Number((await E.DB.prepare("SELECT COALESCE(SUM(qty), 0) q FROM picks WHERE substr(line, 1, length(?1) + 1) = ?1 || '|' AND cancelled_at IS NULL AND EXISTS (SELECT 1 FROM json_each('[\"' || replace(COALESCE(insp_lot, ''), ',', '\",\"') || '\"]') j WHERE j.value IN (SELECT value FROM json_each(?2)))").bind(key, JSON.stringify(lotIds)).first<{ q: number }>())?.q ?? 0));
      const urAll = Math.max(0, r3(rows.reduce((t, x) => t + Number(x.ur || 0), 0) - after));
      const lotRoom = Math.max(0, r3(lots.reduce((t, l) => t + Number(l.qty || 0), 0) - fromLots));
      // the SAP line: a batch of the SO line with UR left — the ZINSR lot's batch first, then the most UR left
      const lotB = new Set(lots.map((l) => normId(l.batch)));
      const byB = new Map<string, { row: Row; ur: number }>();
      for (const x of rows) { const b0 = normId(x.batch); const e = byB.get(b0); if (e) e.ur = r3(e.ur + Number(x.ur || 0)); else byB.set(b0, { row: x, ur: Number(x.ur || 0) }); }
      // and never more from a batch than ZINSR's Insp. Lot Quantity of it for this SO line (less what the line took from it)
      const lotQ = trim ? new Map<string, number>() : await batchLotQty(kenv, so, li, item), takenB = trim ? new Map<string, number>() : await batchTaken(E, so, li, item);
      // the roll is stock of its ZROLLMGT System Batch: its balance goes only to that SAP batch (never another batch)
      const sysB = trim ? '' : normId(zr?.batch ?? '');
      const free = [...byB.entries()].map(([b0, e]) => ({ b0, row: e.row, free: Math.max(0, r3(Math.min(e.ur - (usedB.get(b0) ?? 0), trim ? Infinity : (lotQ.get(b0) ?? 0) - (takenB.get(b0) ?? 0)))) })).filter((e) => e.free > 1e-9)
        .filter((e) => (sysB ? e.b0 === sysB : true))
        .sort((a, b) => Number(lotB.has(b.b0)) - Number(lotB.has(a.b0)) || b.free - a.free);
      const pickB = free[0];
      if (!pickB) continue;
      const urFree = r3(Math.min(urAll, pickB.free));
      // the lot room: the vendor-batch lots of the chosen batch only (a lot of another batch does not give to this one)
      const lotsB = lots.filter((l) => normId(l.batch) === pickB.b0);
      const lotRoomB = lotsB.length ? Math.max(0, r3(lotsB.reduce((t, l) => t + Number(l.qty || 0), 0) - fromLots)) : lotRoom;
      const can = trim ? urFree : r3(Math.min(urFree, lotRoom, lotRoomB));
      if (!(can > 1e-9)) continue;
      const bRow = pickB.row;
      targets.push({ key, so, li, item, same: ownLines.has(`${normId(so)}|${normId(li)}`), plant: bRow.so_plant ?? bRow.plant ?? null, batch: bRow.batch, sloc: bRow.sloc, sameBatch: lotB.has(normId(bRow.batch)), ur: r3(rows.reduce((t, x) => t + Number(x.ur || 0), 0)), ur_free: urFree, lot_room: trim ? urFree : r3(Math.min(lotRoom, lotRoomB)), can, trim: trim || undefined,
        lots: lots.map((l) => ({ lot: String(l.lot), batch: l.batch, vendor_batch: l.vendor_batch, qty: Number(l.qty) })), zmmbe: rows });
    }
    // a suggested split of the balance: the roll's own batch first, then the most room
    const rollBatch = normId(String(zr?.batch ?? String(src.batch ?? '').split(',')[0]));
    targets.sort((a, b) => Number(!!b.same) - Number(!!a.same) || Number(normId(b.batch) === rollBatch) - Number(normId(a.batch) === rollBatch) || Number(b.can) - Number(a.can));
    let left = balance;
    // (what the rolls before this one were given counts: the UR of the SO line and the room of its lots are shared)
    for (const t of targets) {
      const uk = 'u' + t.key + '|' + normId(t.batch), lk = 'l' + t.key + '|' + vb;
      const q = r3(Math.max(0, Math.min(left, Number(t.can) - Math.max(used.get(uk) ?? 0, used.get(lk) ?? 0), Number(t.ur_free) - (used.get(uk) ?? 0), Number(t.lot_room) - (used.get(lk) ?? 0))));
      const take = q > 1e-9 ? q : 0; t.take = take; left = r3(left - take);
      if (take) { used.set(uk, r3((used.get(uk) ?? 0) + take)); used.set(lk, r3((used.get(lk) ?? 0) + take)); }
    }
  }
  return { k, kenv, lrid, balance, base, full: pp.full ?? base, korberLow: pp.korberLow, vb, targets, plants: Array.from(srcPlants), pickPlant, plantSet: !!pinfo, trim };
}

/**
 * Saves a roll's QTY as a pick of another SO line (tallyInfo target t): its own pick request with the SAP line of the target's
 * batch. src = the pick the roll was picked / cut for (id, day, week, line, so, li, pick_no). Taken back when the roll would
 * then be over its QTY (another user at the same moment).
 */
async function saveTallyPick(env: Env, user: string, src: Row, pallet: string, t: Row, qty: number, info: Awaited<ReturnType<typeof tallyInfo>>, noteIn?: string) {
  if (!info.k) throw new HttpError(404, `Pallet ${pallet} is not in the Korber Inventory of this Pick.`);
  const key = String(t.key);
  const [tso, tli, titem] = key.split('|');
  const day = String(src.day), at = now();
  // The SO line's own plan line when it is picked in this Pick already, else the plan date of the cut roll's line.
  const known = await env.DB.prepare("SELECT line FROM pick_req WHERE week = ? AND line LIKE ? AND cancelled_at IS NULL ORDER BY id LIMIT 1").bind(src.week, key + '|%').first<{ line: string }>();
  const lineId = known?.line || `${key}|${String(src.line ?? '').split('|')[3] ?? day}`;
  const seq = ((await env.DB.prepare('SELECT MAX(seq) n FROM pick_req WHERE day = ? AND by_user = ?').bind(day, user).first<{ n: number | null }>())?.n ?? 0) + 1;
  const match = JSON.stringify({ zmmbe: (t.zmmbe as Row[]).map((z) => ({ batch: z.batch, sloc: z.sloc, ur: z.ur, plant: z.plant, so_plant: z.so_plant })), zinr: t.lots, lots: t.lots, alloc: [{ pallet, batch: t.batch, qty }], tally: { from: src.id ?? null, pallet, so: src.so, li: src.li } });
  const kk = { pallet: info.k.pallet, item: info.k.item, lot: info.k.lot, supplier_hu: info.k.supplier_hu }, tl = (t.lots as Row[]).map((l) => String(l.lot));
  const shade = (await zrollShades(info.kenv, [pallet])).get(pallet) ?? (await zcomentShade(info.kenv, kk, tl)) ?? (await zcomentShade(env, kk, tl));
  const note = noteIn ?? `Cut roll balance tallied — roll ${pallet} cut for ${src.so} / ${src.li}; ${qty} to ${t.same ? 'the same SO line ' : ''}${normId(tso)} / ${normId(tli)} (${info.trim ? `${info.trim === true ? 'INTERLINING / FUSIBLE' : info.trim} — no ZINSR check, batch ${t.batch}` : `ZINSR lot ${(t.lots as Row[]).map((l) => l.lot).join(', ')}, Vendor Batch ${info.vb}`}) by ${user}`;
  const pick = { day, week: src.week, line: lineId, so: normId(tso), li: normId(tli), item: normId(titem), pallet, qty, roll_qty: info.full, partial: 1, shade, lot: info.k.lot, insp_lot: (t.lots as Row[]).map((l) => l.lot).join(','), batch: t.batch, note, by_user: user, at, korber: info.k.raw ?? null };
  let reqId = 0;
  for (let attempt = 0; ; attempt++) {
    let next = Number((await env.DB.prepare('SELECT COALESCE(MAX(id), 0) + 1 n FROM pick_req').first<{ n: number }>())?.n ?? 1);
    try { next = Math.max(next, Number((await env.DB.prepare("SELECT seq + 1 n FROM sqlite_sequence WHERE name = 'pick_req'").first<{ n: number }>())?.n ?? 0)); } catch { /* not readable */ }
    reqId = next + attempt;
    try {
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO pick_req (id, day, seq, pick_no, week, line, so, li, item, plant, need, qty, rolls, by_user, at, match, kind, closed, short, auto) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .bind(reqId, day, seq, src.pick_no ?? null, src.week, lineId, normId(tso), normId(tli), normId(titem), t.plant ?? null, qty, qty, 1, user, at, match, 'normal', 0, 0, 0),
        ...jsonInsert(env, 'picks', ['req_id', 'day', 'week', 'line', 'so', 'li', 'item', 'pallet', 'qty', 'roll_qty', 'partial', 'shade', 'lot', 'insp_lot', 'batch', 'note', 'by_user', 'at', 'korber'], [{ ...pick, req_id: reqId }], 100),
        env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(at, user, 'pick', note),
      ]);
      break;
    } catch (e) { if (attempt < 4 && /UNIQUE|PRIMARY KEY|constraint/i.test(String((e as Error)?.message ?? e))) continue; throw e; }
  }
  // a roll is never picked over its QTY (another user at the same moment)
  const pp = await palletPicks(env, pallet);
  if (pp.before > info.base + 1e-6) {
    await env.DB.batch([env.DB.prepare('DELETE FROM picks WHERE req_id = ?').bind(reqId), env.DB.prepare('DELETE FROM pick_req WHERE id = ?').bind(reqId)]);
    throw new HttpError(409, `Pallet ${pallet} was picked meanwhile — nothing was saved; refresh and try again.`);
  }
  return reqId;
}

async function handlePick(env: Env, req: Request, p: string) {
  const url = new URL(req.url);
  const part = p.split('/')[3] || '';

  // items worth keeping from a Korber file: everything in the plan (all weeks) and in the shade reports
  if (part === 'keys' && req.method === 'GET') {
    await requireUser(env, req, 'editor');
    // a Pick's Korber: only the items of that Pick's plan (a Korber file per Pick stays small); no plan yet / shared: every plan item
    const krid = url.searchParams.get('rid');
    if (krid && scopeRid(krid)) {
      const wp = /^(\d{4}-W\d{2})@(.+)$/.exec(krid);
      const own = (wp ? await env.DB.prepare("SELECT DISTINCT item FROM plan WHERE week = ? AND upper(replace(trim(COALESCE(plant, '')), ' ', '')) = ?").bind(wp[1], up(wp[2])).all<Row>()
        : await env.DB.prepare('SELECT DISTINCT item FROM plan WHERE week = ?').bind(krid).all<Row>()).results;
      if (own.length) return json({ items: Array.from(new Set(own.map((r) => normId(r.item)))).filter(Boolean), rid: krid });
    }
    const [a, b] = await env.DB.batch([env.DB.prepare('SELECT DISTINCT item FROM plan'), env.DB.prepare('SELECT DISTINCT material item FROM zcoment')]);
    return json({ items: Array.from(new Set([...a.results, ...b.results].map((r) => normId((r as Row).item)))).filter(Boolean) });
  }

  // what is loaded
  // GET /api/pick/status?rid= — each report of a Pick: its own upload (rows, file, who, when) or the shared one it falls back to
  // v152: Korber ↔ SAP tally of a Pick — for each Material of the plan: SAP UR (ZMMBE) by batch, the rolls SAP has in
  // ZROLLMGT and the rolls on the shelf in Korber, matched roll by roll; what differs and why. Counts only, nothing is changed.
  // v155 Day end: GET ?day → its Picks with their report rows (and whether the day was ended); POST {day, rids, summary} (Admin /
  // Head) → the Picks' report uploads (ZMMBE, KFC/PFC, ZINR, ZCOMENT VIEW, Korber, ZROLLMGT, ZMM_TRR) and their kept original
  // files are deleted. The plan, the picks, the pick history and the shared reports stay; the Day end report (saved first) stays.
  if (part === 'dayend') {
    const s = await requireUser(env, req);
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS day_end (day TEXT PRIMARY KEY, by_user TEXT, at TEXT, rids TEXT, summary TEXT, deleted TEXT)').run();
    const TABLES = ['stock', 'stock_sent', 'zinr', 'zcoment', 'korber', 'zroll', 'ztrr'];
    if (req.method === 'GET') {
      const day = String(url.searchParams.get('day') || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new HttpError(400, 'Choose a day.');
      const done = await env.DB.prepare('SELECT * FROM day_end WHERE day = ?').bind(day).first<Row>();
      if (url.searchParams.get('brief')) return json({ day, done: done ? { day: done.day, by_user: done.by_user, at: done.at, rids: JSON.parse(String(done.rids || '[]')) } : null });
      const rids = Array.from(new Set([
        ...(await env.DB.prepare('SELECT rid FROM pick_round WHERE day = ?').bind(day).all<Row>()).results.map((x) => String(x.rid)),
        ...(await env.DB.prepare("SELECT DISTINCT week FROM plan WHERE plan_type = 'day' AND substr(week, 1, 10) = ?").bind(day).all<Row>()).results.map((x) => String(x.week)),
      ].filter((r) => !!parseRound(r)))).sort();
      const out: Row[] = [];
      for (const rid of rids) {
        const n: Record<string, number> = {};
        for (const t of TABLES) n[t] = Number((await env.DB.prepare(`SELECT COUNT(*) n FROM ${t} WHERE rid = ?`).bind(rid).first<{ n: number }>())?.n ?? 0);
        const files = (await env.DB.prepare("SELECT COUNT(*) n, COALESCE(SUM(size), 0) size FROM upload_file WHERE rid = ? AND srcs <> 'dayend'").bind(rid).first<Row>());
        out.push({ rid, rows: n, total: Object.values(n).reduce((a, b) => a + b, 0), files: Number(files?.n ?? 0), fileSize: Number(files?.size ?? 0) });
      }
      return json({ day, done: done ? { ...done, summary: JSON.parse(String(done.summary || '{}')), deleted: JSON.parse(String(done.deleted || '{}')), rids: JSON.parse(String(done.rids || '[]')) } : null, picks: out });
    }
    if (req.method === 'POST') {
      if (!isBoss(s)) throw new HttpError(403, 'Only Admin or Head can end the day.');
      const b = (await req.json()) as { day?: string; rids?: string[]; summary?: Row };
      const day = String(b.day || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new HttpError(400, 'Choose a day.');
      const rids = Array.from(new Set((b.rids || []).map(String))).filter((r) => { const pr = parseRound(r); return !!pr && pr.day === day; });
      if (!rids.length) throw new HttpError(400, 'No Pick of this day was chosen.');
      // the Day end report must be saved in the system first
      const rep0 = await env.DB.prepare("SELECT id FROM upload_file WHERE complete = 1 AND srcs = 'dayend' AND rid = ? ORDER BY id DESC LIMIT 1").bind(day).first<Row>();
      if (!rep0) throw new HttpError(409, 'The Day end report is not saved yet — nothing was deleted.');
      const deleted: Record<string, number> = {};
      for (const rid of rids) for (const t of TABLES) {
        const r = await env.DB.prepare(`DELETE FROM ${t} WHERE rid = ?`).bind(rid).run();
        deleted[t] = (deleted[t] ?? 0) + Number(r.meta?.changes ?? 0);
      }
      // v194: the Mat. Doc rows of those Picks' ZROLLMGT go with them
      for (const rid of rids) await env.DB.prepare('DELETE FROM zroll_doc WHERE rid = ?').bind(rid).run();
      const J = JSON.stringify(rids);
      const fr = await env.DB.batch([
        env.DB.prepare("DELETE FROM upload_file_part WHERE file_id IN (SELECT id FROM upload_file WHERE rid IN (SELECT value FROM json_each(?)) AND srcs <> 'dayend')").bind(J),
        env.DB.prepare("DELETE FROM upload_file WHERE rid IN (SELECT value FROM json_each(?)) AND srcs <> 'dayend'").bind(J),
        env.DB.prepare('DELETE FROM cand_cache'),
      ]);
      deleted.files = Number(fr[1].meta?.changes ?? 0);
      await env.DB.prepare('INSERT INTO day_end (day, by_user, at, rids, summary, deleted) VALUES (?,?,?,?,?,?) ON CONFLICT(day) DO UPDATE SET by_user = excluded.by_user, at = excluded.at, rids = excluded.rids, summary = excluded.summary, deleted = excluded.deleted')
        .bind(day, s.u, now(), J, JSON.stringify(b.summary ?? {}), JSON.stringify(deleted)).run();
      await logActivity(env, s.u, 'dayend', `Day end ${day}: ${rids.length} Pick(s) — ${Object.entries(deleted).map(([k, v]) => `${k} ${v}`).join(', ')}`);
      await broadcast(env, { type: 'data', src: 'clear', by: s.u, rows: 0, weeks: rids });
      return json({ ok: true, day, rids, deleted });
    }
  }

  if (part === 'recon' && req.method === 'GET') {
    await requireUser(env, req);
    const rid = scopeRid(url.searchParams.get('rid'));
    if (!rid) throw new HttpError(400, 'Choose a Pick first.');
    const out = await revCached(env, 'recon|' + rid, [], () => reconOf(env, rid));
    return json(out);
  }

  if (part === 'status' && req.method === 'GET') {
    const rid = scopeRid(url.searchParams.get('rid'));
    const reports = await reportStatus(env, rid);
    // the older shape (counts / uploads of the reports this Pick reads) for the Pick data card
    const counts = reports.filter((r) => r.src !== 'plan').map((r) => ({ src: r.src, n: r.rows }));
    const uploads = reports.map((r) => r.own ?? r.shared).filter(Boolean);
    return json({ rid, reports, counts, uploads });
  }

  // POST {src, header, rows: arrays, fileName, total}: replaces that report
  if (part === 'upload' && req.method === 'POST') {
    const s = await requireUser(env, req, 'editor');
    const b = (await req.json()) as { src: 'zinr' | 'zcoment' | 'korber' | 'zroll' | 'ztrr'; header: unknown[]; rows: unknown[][]; fileName?: string; total?: number; rid?: string };
    if (!PICK_COLS[b.src]) throw new HttpError(400, 'Unknown report.');
    // the Pick this report belongs to ('' = the shared report; v158: 'ALL' = the Korber Inventory for every Pick, 24 hours)
    if (b.rid === ALL_RID && b.src !== 'korber') throw new HttpError(400, 'Only the Korber Inventory can be uploaded for all Picks.');
    const rid = b.rid === ALL_RID ? ALL_RID : scopeRid(b.rid);
    if (rid && parseRound(rid)) { const pr = parseRound(rid)!; await env.DB.batch([env.DB.prepare('INSERT OR IGNORE INTO plan_day (day, created_by, created_at) VALUES (?,?,?)').bind(pr.day, s.u, now()),
      env.DB.prepare('INSERT OR IGNORE INTO pick_round (rid, day, plant, round, created_by, created_at) VALUES (?,?,?,?,?,?)').bind(rid, pr.day, pr.plant, pr.round, s.u, now())]); }
    if (!Array.isArray(b.header) || !Array.isArray(b.rows)) throw new HttpError(400, 'No rows in the upload.');
    const ix = headerIndex(b.header, PICK_COLS[b.src]);
    const missing = REQUIRED[b.src].filter((f) => ix[f] < 0);
    if (missing.length) throw new HttpError(400, `${PICK_LABEL[b.src]}: these columns are missing — ${missing.map((f) => PICK_COLS[b.src][f][0]).join(', ')}.`);
    const g = (r: unknown[], f: string) => (ix[f] >= 0 ? r[ix[f]] : null);
    let rows: Row[] = [];
    let skipped = 0;
    const docRows: Row[] = [];
    if (b.src === 'zinr') {
      for (const r of b.rows) {
        const lot = normId(g(r, 'lot'));
        if (!lot) { skipped++; continue; }
        rows.push({ lot, plant: txt(g(r, 'plant')), sloc: txt(normId(g(r, 'sloc'))), batch: normId(g(r, 'batch')), material: normId(g(r, 'material')), qty: num(g(r, 'qty')),
          uom: txt(g(r, 'uom')), so: normId(g(r, 'so')), li: normId(g(r, 'li')), vendor_batch: txt(g(r, 'vendor_batch')), invoice: txt(up(g(r, 'invoice'))), created: normDate(g(r, 'created')), style: txt(g(r, 'style')), po: txt(up(g(r, 'po'))), mat_doc: normId(g(r, 'mat_doc')) || null });
      }
    } else if (b.src === 'ztrr') {
      // the second "Sales Document Item" (the From SO's) is next to From Sales Order
      const hn0 = b.header.map(hnorm);
      const fromLi = hn0.findIndex((h, i) => h === 'salesdocumentitem' && i > ix.from_so && ix.from_so >= 0);
      for (const r of b.rows) {
        const tn = txt(g(r, 'tn')), toSo = normId(g(r, 'to_so'));
        if (!tn || !toSo) { skipped++; continue; }
        rows.push({ tn, tn_date: normDate(g(r, 'tn_date')), to_so: toSo, to_li: normId(g(r, 'to_li')), material: korberItem(null, g(r, 'material')), to_plant: txt(g(r, 'to_plant')),
          from_so: normId(g(r, 'from_so')) || null, from_li: fromLi >= 0 ? normId(r[fromLi]) || null : null, batch: normId(g(r, 'batch')) || null,
          qty: num(g(r, 'qty')), approved: num(g(r, 'approved')), tqty: num(g(r, 'tqty')), status: txt(up(g(r, 'status'))), raw: null, rep: txt(g(r, 'rep')) || null, to_rep: txt(g(r, 'to_rep')) || null });
      }
    } else if (b.src === 'zroll') {
      // one row per roll (Barcode Number). SAP lists a roll moved to another plant / batch twice: the old row has Available
      // Quantity 0 — the row with the most Available Quantity (then Status UR) is the live one
      const seen = new Map<string, Row>();
      const seenBin = new Map<string, Row>();
      // v215: a roll SAP splits over two System Batches (a part of the roll in each): each batch's row with an Available
      // Quantity is kept — a SO line of one batch picks only that batch's part of the roll
      const seenBat = new Map<string, Row>();
      const better = (a: Row, c: Row) => (Number(c.qty ?? 0) > Number(a.qty ?? 0) + 1e-9) || (Math.abs(Number(c.qty ?? 0) - Number(a.qty ?? 0)) <= 1e-9 && up(c.status) === 'UR' && up(a.status) !== 'UR');
      for (const r of b.rows) {
        const barcode = up(g(r, 'barcode'));
        if (!barcode) { skipped++; continue; }
        // v189: every row (a moved roll's old row too) — its Mat. Doc finds the roll's ZINSR inspection lot
        const md = normId(g(r, 'mat_doc'));
        if (md) docRows.push({ barcode, material: normId(g(r, 'material')) || null, batch: normId(g(r, 'batch')) || null, vendor_batch: txt(g(r, 'vendor_batch')), mat_doc: md,
          vendor_roll: txt(up(g(r, 'vendor_roll'))), roll_no: txt(g(r, 'roll_no')), shade: txt(g(r, 'shade')), rid });
        const prev = seen.get(barcode);
        const cand: Row = { barcode, pcore: palletCore(barcode), bin: txt(up(g(r, 'bin'))), material: korberItem(null, g(r, 'material')) || null, batch: normId(g(r, 'batch')) || null, qty: ix.qty >= 0 ? num(g(r, 'qty')) : null,
          uom: txt(g(r, 'uom')), sloc: txt(normId(g(r, 'sloc'))), plant: txt(g(r, 'plant')), so: normId(g(r, 'so')) || null, li: normId(g(r, 'li')) || null, status: txt(g(r, 'status')),
          raw: JSON.stringify(Object.fromEntries(b.header.map((h, i) => [String(h ?? ''), r[i] ?? null]).filter(([h, v]) => h && v !== null && v !== ''))), tn: tnTags(b.header, r) };
        if (prev) skipped++;
        if (!prev || better(prev, cand)) seen.set(barcode, cand);
        // v130: the same roll in more than one StorageBin (a part in FIXED, the rest in another bin): each bin's row with an
        // Available Quantity is kept too — the part in an allowed bin is what can be picked
        if (cand.batch && Number(cand.qty ?? 0) > 1e-9) {
          const kt = `${barcode}#${cand.batch}#${cand.bin ?? ''}`;
          const pt = seenBat.get(kt);
          if (!pt || better(pt, cand)) seenBat.set(kt, cand);
        }
        if (cand.bin && Number(cand.qty ?? 0) > 1e-9) {
          const kb = `${barcode}#${cand.bin}`;
          const pb = seenBin.get(kb);
          if (!pb || better(pb, cand)) seenBin.set(kb, cand);
        }
      }
      // the best row of each roll, plus its rows in other bins (with an Available Quantity)
      const extra: Row[] = [];
      for (const [kb, r0] of seenBin) {
        const best = seen.get(kb.split('#')[0]);
        if (!best || best === r0 || up(best.bin) === up(r0.bin)) continue;
        if (Array.from(seenBin.entries()).filter(([k2]) => k2.split('#')[0] === r0.barcode).length < 2 && Number(best.qty ?? 0) > 1e-9) continue;
        extra.push(r0); skipped = Math.max(0, skipped - 1);
      }
      // v215: the other System Batches of a split roll (rows with an Available Quantity)
      const kept = new Set<Row>([...Array.from(seen.values()), ...extra]);
      for (const r0 of seenBat.values()) {
        if (kept.has(r0)) continue;
        const best = seen.get(String(r0.barcode));
        if (!best || normId(best.batch) === normId(r0.batch)) continue;
        if (Array.from(kept).some((k0) => k0.barcode === r0.barcode && normId(k0.batch) === normId(r0.batch) && up(k0.bin) === up(r0.bin))) continue;
        kept.add(r0); extra.push(r0); skipped = Math.max(0, skipped - 1);
      }
      rows = [...Array.from(seen.values()), ...extra];
    } else if (b.src === 'zcoment') {
      for (const r of b.rows) {
        // only the Shade Report rows: one per roll
        if (ix.report >= 0 && hnorm(g(r, 'report')) !== 'shadereport') { skipped++; continue; }
        const lot = normId(g(r, 'lot'));
        if (!lot) { skipped++; continue; }
        rows.push({ lot, material: normId(g(r, 'material')), batch: normId(g(r, 'batch')), vendor_batch: txt(g(r, 'vendor_batch')), roll_qty: num(g(r, 'roll_qty')),
          roll_no: txt(up(g(r, 'roll_no'))), barcode: txt(up(g(r, 'barcode'))), shade: txt(g(r, 'shade')), sys_roll: txt(g(r, 'sys_roll')), accept: txt(g(r, 'accept')), description: txt(g(r, 'description')), tn: tnTags(b.header, r) });
      }
    } else {
      const seen = new Map<string, Row>();
      for (const r of b.rows) {
        const pallet = up(g(r, 'pallet'));
        if (!pallet) { skipped++; continue; }
        seen.set(pallet, { pallet, item: korberItem(g(r, 'display'), g(r, 'item')), lot: txt(g(r, 'lot')), qty: num(g(r, 'qty')), uom: txt(g(r, 'uom')), invoice: txt(up(g(r, 'invoice'))),
          location: txt(g(r, 'location')), supplier_hu: txt(up(g(r, 'supplier_hu'))), status: txt(g(r, 'status')), po: txt(up(g(r, 'po'))), pcore: palletCore(pallet), raw: JSON.stringify(r),
          // Korber's own Pick Id: a roll is pickable only while it is 0 (another number = already on a WMS pick)
          pick_id: ix.pick_id >= 0 ? (normId(g(r, 'pick_id')) || '0') : '0', wh: txt(up(g(r, 'wh'))), fifo: fifoIso(g(r, 'fifo')) });
      }
      rows = Array.from(seen.values());
    }
    if (!rows.length) throw new HttpError(400, `${PICK_LABEL[b.src]}: no usable rows${b.src === 'zcoment' ? ' (only "Shade Report" rows are kept)' : ''}.`);
    // the roll view has no Material: take the inspection lot's from ZINR now (unchanged rows stay unchanged on the next upload)
    if (b.src === 'zcoment' && rows.some((r) => !r.material)) {
      // the Pick's own ZINR first, then the shared one
      const mat = new Map((await env.DB.prepare("SELECT lot, material FROM zinr WHERE rid IN (?1, '') ORDER BY (rid = ?1)").bind(rid).all<{ lot: string; material: string }>()).results.map((z) => [String(z.lot), z.material]));
      for (const r of rows) if (!r.material) r.material = mat.get(String(r.lot)) ?? '';
    }
    for (const r of rows) r.rid = rid;
    const cols = Object.keys(rows[0]);
    // a Pick's report replaces only that Pick's rows; the shared report and the other Picks stay
    const d = await diffReplace(env, b.src, cols, rows, 'rid = ?', [rid], b.src === 'korber' ? 150 : 400);
    const stmts: D1PreparedStatement[] = [...d.stmts];
    if (b.src === 'korber') poIxBy.delete(env.DIV || 'active');
    // ZCOMENT rows without Material (the roll view): the inspection lot's material from ZINR — after a ZINR upload too
    if (b.src === 'zcoment' || b.src === 'zinr') stmts.push(env.DB.prepare("UPDATE zcoment SET material = COALESCE((SELECT z.material FROM zinr z WHERE z.lot = zcoment.lot AND z.rid = zcoment.rid LIMIT 1), (SELECT z.material FROM zinr z WHERE z.lot = zcoment.lot AND z.rid = '' LIMIT 1)) WHERE COALESCE(material, '') = '' AND EXISTS (SELECT 1 FROM zinr z WHERE z.lot = zcoment.lot AND z.rid IN (zcoment.rid, ''))"));
    if (b.src === 'zroll') {
      stmts.push(env.DB.prepare('DELETE FROM zroll_doc WHERE rid = ?').bind(rid));
      if (docRows.length) stmts.push(...jsonInsert(env, 'zroll_doc', ['barcode', 'material', 'batch', 'vendor_batch', 'mat_doc', 'vendor_roll', 'roll_no', 'shade', 'rid'], docRows, 1000));
    }
    if (b.src === 'korber') stmts.push(env.DB.prepare("INSERT INTO config (k, v) VALUES ('korber_header', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(b.header)));
    stmts.push(env.DB.prepare('INSERT INTO uploads (src, file_name, sheet_name, row_count, uploaded_by, uploaded_at, rid) VALUES (?,?,?,?,?,?,?)').bind(b.src, b.fileName || null, null, rows.length, s.u, now(), rid));
    stmts.push(env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'upload',
      `${PICK_LABEL[b.src]}${rid ? ' · ' + periodLabel(rid) : ''}: ${rows.length} rows${b.total && b.total > rows.length ? ` (of ${b.total} in the file)` : ''}${b.fileName ? ' from ' + b.fileName : ''}`));
    await batchSized(env, stmts);
    if (rid === ALL_RID) allKorber.delete(env.DIV || 'active');
    // v189: the rolls ZCMNTVIEW does not list get their inspection lot from ZROLLMGT Mat. Doc = ZINSR Material Document
    let derived: number | null = null;
    if (b.src === 'zroll' || b.src === 'zinr' || b.src === 'zcoment') {
      // this Pick (or the shared rows); a shared ZROLLMGT / ZINSR also feeds the last week's Picks that have only the other one
      const rids = [rid];
      if (!rid && b.src !== 'zcoment') {
        const since = new Date(Date.now() - 7 * 86400000).toISOString();
        rids.push(...(await env.DB.prepare("SELECT DISTINCT rid FROM uploads WHERE rid <> '' AND src IN ('zinr', 'zroll') AND uploaded_at > ? LIMIT 40").bind(since).all<Row>()).results.map((x) => String(x.rid)));
      }
      for (const r0 of Array.from(new Set(rids))) {
        const n = await deriveZcoment(env, r0).catch((e) => { console.log('deriveZcoment', r0, String(e)); return null; });
        if (r0 === rid) derived = n;
      }
    }
    await broadcast(env, { type: 'data', src: b.src, by: s.u, rows: rows.length });
    // v185: the new Korber Inventory against the pick history, pallet by pallet
    const check = b.src === 'korber' ? await korberUploadCheck(env, rows).catch(() => undefined) : undefined;
    // v193: say so when the file has no Material Document / Mat. Doc column — then no roll gets its inspection lot from ZROLLMGT
    const docWarn = b.src === 'zinr' && rows.length && !rows.some((r) => r.mat_doc) ? 'ZINSR has no Material Document column — rolls cannot get their inspection lot from ZROLLMGT Mat. Doc'
      : b.src === 'zroll' && rows.length && !docRows.length ? 'ZROLLMGT has no Mat. Doc column — rolls cannot get their inspection lot (upload ZCMNTVIEW, or a ZROLLMGT with Mat. Doc)' : '';
    return json({ ok: true, rows: rows.length, skipped, rid, ...(derived !== null ? { derived } : {}), ...(docWarn ? { docWarn } : {}), ...(rid === ALL_RID ? { expires: new Date(Date.now() + KORBER_TTL).toISOString() } : {}), ...(check ? { check } : {}) });
  }

  // the rolls that can be picked for one plan line, with every check of the chain
  if (part === 'candidates' && req.method === 'GET') {
    await requireUser(env, req, 'editor');
    const week = url.searchParams.get('week') || '', key = url.searchParams.get('key') || '', date = url.searchParams.get('date') || '';
    const line = await env.DB.prepare('SELECT so, li, item, qty, plant, date FROM plan WHERE week = ? AND key = ? AND COALESCE(date, \'\') = ?').bind(week, key, date).first<Row>();
    if (!line) throw new HttpError(404, 'That plan line is not in this week.');
    // the Pick's own ZMMBE / ZINR / ZCOMENT VIEW / Korber (else the shared ones); the pick history is shared by all
    const lrid = weekPlantRid(week, line.plant);
    const senv0 = await envFor(env, lrid);
    // ?slow=1: without the read-ahead and the kept answer (to compare)
    if (url.searchParams.get('slow')) return json(await pickCandidates(senv0, week, key, date, line, lrid));
    return json(await candCached(env, `${week}|${key}|${date}|${lrid}`, async () => pickCandidates(await fastEnv(senv0, normId(line.item), lrid, true), week, key, date, line, lrid)));
  }

  // v133: the SO line's batch is complete (its ZINSR Insp. Lot Quantity used up) — the other SO lines that can take the rolls
  // of that batch: from ZMMBE the same Item and LI, SO Plant = the Pick plant's code (Settings → Plants & target times), UR in
  // the roll's System Batch, a ZINSR lot with the roll's Vendor Batch (= Korber Lot Number) and room — with their rolls.
  //   GET  /api/pick/alt?week&key&date → { complete: [batch…], lines: [{ so, li, item, so_plant, batch, ur_free, lot_room, rolls }] }
  //   POST /api/pick/alt { week, key, date, pallet, so, li, item, qty } → picks that roll for that other SO line
  if (part === 'alt') {
    const s = await requireUser(env, req, 'editor');
    if (req.method === 'POST') { const why = manualBlockWhy(await getSettings(env), s); if (why) throw new HttpError(423, why); }
    const q0 = req.method === 'GET' ? Object.fromEntries(url.searchParams) as Record<string, string> : (await req.json()) as Record<string, string>;
    const week = String(q0.week || ''), key = String(q0.key || ''), date = String(q0.date || '');
    const line = await env.DB.prepare('SELECT so, li, item, qty, plant, date FROM plan WHERE week = ? AND key = ? AND COALESCE(date, \'\') = ?').bind(week, key, date).first<Row>();
    if (!line) throw new HttpError(404, 'That plan line is not in this Pick.');
    const lrid = weekPlantRid(week, line.plant);
    const senv = await envFor(env, lrid);
    const lineId = `${key}|${date}`;
    const day = colomboDay();
    const src: Row = { id: null, day, week, plant: line.plant, line: lineId, so: line.so, li: line.li, item: line.item, pick_no: null };
    const lotQ = await batchLotQty(senv, line.so, line.li, line.item);
    const taken = await batchTaken(env, line.so, line.li, line.item);
    const complete = Array.from(lotQ.entries()).filter(([bt, q]) => q - (taken.get(bt) ?? 0) <= 0.0005).map(([bt, q]) => ({ batch: bt, lot_qty: q, taken: r3(taken.get(bt) ?? 0) }));
    const doneB = new Set(complete.map((x) => x.batch));
    const gate = await makeGate(senv);
    if (req.method === 'GET') {
      if (!doneB.size) return json({ complete, lines: [] });
      const cand = await candCached(env, `${week}|${key}|${date}|${lrid}`, async () => pickCandidates(await fastEnv(senv, normId(line.item), lrid), week, key, date, line, lrid));
      // the rolls of the complete batches (by their ZROLLMGT System Batch, else their ZINSR batches) still on the shelf
      const rolls: { r: Candidate; b: string }[] = [];
      for (const r of cand.rolls as Candidate[]) {
        if (!(Number(r.available) > 1e-9)) continue;
        const zb = gate.loaded ? normId(await gate.batchOf(r.pallet)) : '';
        const b = zb || (r.batches || []).map((x) => normId(x)).find((x) => doneB.has(x)) || '';
        if (doneB.has(b)) rolls.push({ r, b });
      }
      const lines = new Map<string, Row>();
      const room = new Map<string, number>();
      const memo = await fastEnv(env, ''); // the same reads once (as the tally does)
      let plants: string[] = [];
      for (const { r, b } of rolls) {
        const info = await tallyInfo(env, r.pallet, { ...src, batch: b }, new Map(), memo);
        plants = info.plants;
        if (!info.k) continue;
        let left = Math.min(Number(r.available), info.balance);
        for (const t of info.targets) {
          if (left <= 1e-9) break;
          if (String(t.key) === key) continue;
          const tk = String(t.key);
          if (!room.has(tk)) room.set(tk, Number(t.can));
          const q = r3(Math.min(left, room.get(tk)!));
          if (!(q > 1e-9)) continue;
          room.set(tk, r3(room.get(tk)! - q)); left = r3(left - q);
          const [tso, tli, titem] = tk.split('|');
          const e = lines.get(tk) ?? { key: tk, so: tso, li: tli, item: titem, so_plant: t.plant ?? null, batch: t.batch, ur_free: t.ur_free, lot_room: t.lot_room, can: t.can, lots: (t.lots as Row[]).map((l) => l.lot), rolls: [] as Row[] };
          if (!lines.has(tk)) lines.set(tk, e);
          (e.rolls as Row[]).push({ pallet: r.pallet, qty: q, available: r.available, lot: r.lot, location: r.location, shade: r.shade, fifo: r.fifo ?? null, cut: q < Number(r.available) - 1e-6 });
        }
      }
      const out = Array.from(lines.values()).map((e) => ({ ...e, total: r3((e.rolls as Row[]).reduce((t, x) => t + Number(x.qty), 0)) }));
      if (!plants.length) plants = (await tallyInfo(env, '', src)).plants;
      return json({ complete, lines: out, plant: plants });
    }
    if (req.method === 'POST') {
      const pallet = up(q0.pallet), tkey = `${normId(q0.so)}|${normId(q0.li)}|${normId(q0.item)}`, qty = r3(Number(q0.qty) || 0);
      if (!pallet || !(qty > 0)) throw new HttpError(400, 'Choose the roll and the QTY.');
      if (tkey === key) throw new HttpError(400, 'That is this SO line — pick it in the pick window.');
      const zb = gate.loaded ? normId(await gate.batchOf(pallet)) : '';
      const info = await tallyInfo(env, pallet, { ...src, batch: zb });
      if (!info.k) throw new HttpError(404, `Pallet ${pallet} is not in this Pick's Korber Inventory.`);
      if (String(info.k.pick_id ?? '0') !== '0' && String(info.k.pick_id ?? '') !== '') throw new HttpError(409, `Pallet ${pallet} is on Korber Pick Id ${info.k.pick_id}.`);
      { const why = await gate.check(pallet, null, false); if (why) throw new HttpError(409, `Pallet ${pallet} cannot be picked — ${why}.`); }
      { const lw = gate.locWhy(info.k); if (lw) throw new HttpError(409, `Pallet ${pallet} cannot be picked — ${lw}.`); }
      const rj = await env.DB.prepare('SELECT reason FROM pick_reject WHERE pallet = ? LIMIT 1').bind(pallet).first<Row>();
      if (rj) throw new HttpError(409, `Pallet ${pallet} was rejected — it is not picked again.`);
      const t = info.targets.find((x) => String(x.key) === tkey);
      if (!t) throw new HttpError(409, `${q0.so} / ${q0.li} cannot take this roll: it needs SO Plant ${info.plants.join(', ') || '(no Plant code in Settings → Plants & target times)'}, UR in ZMMBE for the roll's batch and a ZINSR lot with Vendor Batch ${info.vb}.`);
      if (qty > info.balance + 0.0005) throw new HttpError(409, `Pallet ${pallet} has only ${info.balance} left.`);
      if (qty > Number(t.can) + 0.0005) throw new HttpError(409, `${q0.so} / ${q0.li} can take ${t.can} (UR free ${t.ur_free}, ZINSR lot room ${t.lot_room}).`);
      const note = `Batch complete — ${line.so} / ${line.li} has used its ZINSR lot of batch ${t.batch}: roll ${pallet} ${qty} picked for ${normId(q0.so)} / ${normId(q0.li)} (same Item and LI, SO Plant ${t.plant ?? '–'}, ZINSR lot ${(t.lots as Row[]).map((l) => l.lot).join(', ')}, Vendor Batch ${info.vb}) by ${s.u}`;
      const id = await saveTallyPick(env, s.u, src, pallet, t, qty, info, note);
      await broadcast(env, { type: 'data', src: 'pick', by: s.u, rows: 1, weeks: [week], items: [line.item, q0.item], pallets: [pallet] });
      return json({ ok: true, id, pallet, so: normId(q0.so), li: normId(q0.li), qty });
    }
    throw new HttpError(405, 'Method not allowed.');
  }

  // Korber rolls to choose by hand: same item first; search by pallet, lot or supplier HU; with what is left of each
  // GET /api/pick/locs — Settings → blocked Korber locations: the Wh Ids in Korber and how many rolls each rule holds back
  if (part === 'locs' && req.method === 'GET') {
    await requireUser(env, req);
    const whs = (await env.DB.prepare("SELECT COALESCE(wh, '') wh, COUNT(DISTINCT pallet) n FROM korber GROUP BY 1 ORDER BY 2 DESC LIMIT 50").all<Row>()).results;
    const st = await getSettings(env);
    const rules: Row[] = [];
    for (const r of st.blockLocs || []) {
      const like = r.loc.endsWith('*') ? r.loc.slice(0, -1).replace(/[%_]/g, '') + '%' : r.loc;
      const n = Number((await env.DB.prepare(`SELECT COUNT(DISTINCT pallet) n FROM korber WHERE upper(replace(trim(location), ' ', '')) ${r.loc.endsWith('*') ? 'LIKE' : '='} ?1 AND (?2 = '' OR upper(trim(COALESCE(wh, ''))) = ?2)`).bind(like, r.wh).first<{ n: number }>())?.n ?? 0);
      rules.push({ ...r, n });
    }
    return json({ whs, rules });
  }
  // ---- cut roll balance tally: the balance a cut roll leaves on the shelf goes to another SO line of the same Material and LI
  // (any SO in ZMMBE with UR) whose ZINSR lot has the roll's Vendor Batch (= Korber Lot Number) — saved as a pick of that SO line
  //   GET  /api/pick/tally?day=&ids=<pick request ids>  → the cut rolls of those picks, each with the SO lines its balance can go to
  //   POST /api/pick/tally {pallet, so, li, item, qty, from} → saves the tally pick (from = the cut roll's pick request id)
  if (part === 'tally') {
    const s = await requireUser(env, req, 'editor');
    const plantLocs = new Set(((await getSettings(env)).plantSlocs || []).map((x) => up(normId(x))));
    /** a cut roll: its balance and where it can go */
    // E: the database to read (a GET reads through a per-request read cache: the same read once)
    const rollInfo = (pallet: string, src: Row, used: Map<string, number> = new Map(), E: Env = env) => tallyInfo(env, pallet, src, used, E);
    if (req.method === 'GET') {
      const ids = (url.searchParams.get('ids') || '').split(',').map((x) => Number(x)).filter((x) => x > 0);
      const day = url.searchParams.get('day') || '';
      const reqs = ids.length
        ? (await env.DB.prepare('SELECT * FROM pick_req WHERE id IN (SELECT value FROM json_each(?)) AND cancelled_at IS NULL').bind(JSON.stringify(ids)).all<Row>()).results
        : (await env.DB.prepare('SELECT * FROM pick_req WHERE day = ? AND cancelled_at IS NULL').bind(day).all<Row>()).results;
      const out: Row[] = [];
      const seen = new Set<string>();
      const used = new Map<string, number>();
      const memo = url.searchParams.get('slow') ? env : await fastEnv(env, ''); // ?slow=1: without the read cache (to compare)
      for (const r of reqs) {
        for (const p of (await env.DB.prepare('SELECT pallet, qty, batch, lot FROM picks WHERE req_id = ? AND cancelled_at IS NULL').bind(r.id).all<Row>()).results) {
          const pal = up(p.pallet);
          if (seen.has(pal)) continue;
          seen.add(pal);
          const info = await rollInfo(pal, { ...r, batch: p.batch }, used, memo);
          if (!(info.balance > 1e-9)) continue;
          out.push({ pallet: pal, from: r.id, so: r.so, li: r.li, item: r.item, week: r.week, so_plant: info.plants.join(', ') || null, plant_missing: info.plantSet ? null : (info.pickPlant || '–'), roll_qty: info.base, balance: info.balance, lot: info.k?.lot ?? p.lot, location: info.k?.location ?? null,
            targets: info.targets.map((t) => ({ ...t, zmmbe: undefined })) });
        }
      }
      return json({ rolls: out });
    }
    if (req.method === 'POST') {
      const b = (await req.json()) as { pallet?: string; so?: string; li?: string; item?: string; qty?: number; from?: number };
      const src = await env.DB.prepare('SELECT * FROM pick_req WHERE id = ? AND cancelled_at IS NULL').bind(Number(b.from) || 0).first<Row>();
      if (!src) throw new HttpError(404, 'The pick of this cut roll is no longer there (cancelled?).');
      const sp0 = await env.DB.prepare('SELECT batch FROM picks WHERE req_id = ? AND pallet = ? AND cancelled_at IS NULL').bind(src.id, up(b.pallet)).first<Row>();
      if (!sp0) throw new HttpError(404, `Pallet ${b.pallet} is not in that pick.`);
      const info = await rollInfo(up(b.pallet), { ...src, batch: sp0.batch });
      const key = `${normId(b.so)}|${normId(b.li)}|${normId(b.item)}`;
      const t = info.targets.find((x) => x.key === key);
      const qty = r3(Number(b.qty) || 0);
      if (!info.k) throw new HttpError(404, `Pallet ${b.pallet} is not in the Korber Inventory of this Pick.`);
      if (!t) throw new HttpError(409, `${b.so} / ${b.li} cannot take this roll: it needs SO Plant ${info.plants.join(', ') || `(no Plant code in Settings → Plants & target times for ${info.pickPlant || 'the Pick'})`}, UR in ZMMBE (Material ${b.item}, LI ${b.li}) and a ZINSR lot with Vendor Batch ${info.vb}.`);
      if (!(qty > 0)) throw new HttpError(400, 'Enter the QTY.');
      if (qty > info.balance + 0.0005) throw new HttpError(409, `Pallet ${b.pallet} has only ${info.balance} left.`);
      if (qty > Number(t.can) + 0.0005) throw new HttpError(409, `${b.so} / ${b.li} can take ${t.can} (UR free ${t.ur_free}, ZINSR lot ${t.lot_room}).`);
      if (String(info.k.pick_id ?? '0') !== '0' && String(info.k.pick_id ?? '') !== '') throw new HttpError(409, `Pallet ${b.pallet} is on Korber Pick Id ${info.k.pick_id}.`);
      const reqId = await saveTallyPick(env, s.u, src, up(b.pallet), t, qty, info);
      await broadcast(env, { type: 'data', src: 'pick', by: s.u, rows: 1, weeks: [String(src.week)], items: [b.item, src.item], pallets: [b.pallet] });
      return json({ ok: true, id: reqId, qty, so: normId(b.so), li: normId(b.li) });
    }
    throw new HttpError(405, 'Method not allowed.');
  }

  // ---- a Packing List file back into the system: its rolls become picks of the Pick's plan lines ----
  // POST /api/pick/import { week, fileName, dry, pieces: [{ pallet, so, li, item, batch, qty, shade?, insp_lot? }] }
  //   dry: only checks — each SO line (in this Pick's plan?), each roll (in Korber? already picked?) — nothing is saved.
  //   A roll already picked for the same SO line with the same QTY is skipped (the same file twice adds nothing).
  if (part === 'import' && req.method === 'POST') {
    const s = await requireUser(env, req, 'editor');
    const b = (await req.json()) as { addPlan?: boolean; week?: string; newPick?: { day?: string; plant?: string }; fileName?: string; dry?: boolean; pieces?: { pallet?: string; so?: string; li?: string | number; item?: string | number; batch?: string | number; qty?: number; shade?: string; insp_lot?: string }[] };
    let week = String(b.week || '');
    // newPick: the Packing List becomes a Pick of its own (the next Pick No of that plant on that day), its SO lines its plan
    const np0 = b.newPick ? { day: normDate(b.newPick.day), plant: cleanPlant(b.newPick.plant) } : null;
    if (np0 && (!np0.day || !np0.plant)) throw new HttpError(400, 'Choose the day and the plant of the new Pick.');
    const np = np0 ? { day: String(np0.day), plant: String(np0.plant) } : null;
    if (np) week = `${np.day}~${np.plant}~0`;
    if (!week) throw new HttpError(400, 'Choose the Pick to put the Packing List in.');
    const pieces = (b.pieces || []).map((x) => ({ pallet: up(x.pallet), so: normId(x.so), li: normId(x.li), item: normId(x.item), batch: normId(x.batch), qty: r3(Number(x.qty) || 0), shade: String(x.shade ?? '').trim() || null, insp_lot: String(x.insp_lot ?? '').trim() || null }))
      .filter((x) => x.pallet && x.so && x.li && x.item && x.qty > 0);
    if (!pieces.length) throw new HttpError(400, 'No roll with an SO line and a QTY was found in the file.');
    if (pieces.length > 2000) throw new HttpError(400, 'Too many rolls in one file (2000 at most).');
    const file = String(b.fileName || 'Packing List').slice(0, 120);
    const byKey = new Map<string, typeof pieces>();
    for (const x of pieces) { const k = `${x.so}|${x.li}|${x.item}`; const a = byKey.get(k); if (a) a.push(x); else byKey.set(k, [x]); }
    const day = colomboDay(), at = now();
    const lines: Row[] = [];
    const korberUse = new Map<string, number>();
    const planQ = (ps: { qty: number }[]) => r3(ps.reduce((t, x) => t + x.qty, 0));
    // the checks read through a per-request read cache (the same roll / SO line read once); the plan and the saving below use the database
    const R = await fastEnv(env, '');
    for (const [key, ps] of byKey) {
      let plan = np ? { so: ps[0].so, li: ps[0].li, item: ps[0].item, qty: planQ(ps), plant: np.plant, date: np.day } as Row
        : await env.DB.prepare("SELECT so, li, item, qty, plant, date FROM plan WHERE week = ? AND key = ? ORDER BY COALESCE(date, '') LIMIT 1").bind(week, key).first<Row>();
      // addPlan (the next part of a Pick made from this Packing List): its SO lines join that Pick's plan
      const rr = parseRound(week);
      if (!plan && b.addPlan && rr && !b.dry) {
        const nRow = Number((await env.DB.prepare('SELECT COALESCE(MAX(row_no), 0) n FROM plan WHERE week = ?').bind(week).first<{ n: number }>())?.n ?? 0) + 1;
        plan = { so: ps[0].so, li: ps[0].li, item: ps[0].item, qty: planQ(ps), plant: rr.plant, date: rr.day } as Row;
        await env.DB.batch(jsonInsert(env, 'plan', ['key', 'so', 'li', 'item', 'date', 'week', 'qty', 'plant', 'remarks', 'row_no', 'src_user', 'src_at', 'owner', 'plan_type', 'plan_date'],
          [{ key, so: plan.so, li: plan.li, item: plan.item, date: rr.day, week, qty: plan.qty, plant: rr.plant, remarks: `Imported from Packing List ${file}`, row_no: nRow, src_user: s.u, src_at: at, owner: s.u, plan_type: 'day', plan_date: null }]));
      }
      // an SO line that is not in the plan (a cut roll balance tallied to another SO): saved too, as an extra line of the Pick
      const ln: Row = { key, so: ps[0].so, li: ps[0].li, item: ps[0].item, qty: r3(ps.reduce((t, x) => t + x.qty, 0)), rolls: ps.length, ok: true, why: plan ? null : 'not in this Pick\'s plan — saved as an extra line', extra: !plan, planQty: plan ? Number(plan.qty) : null, date: plan?.date ?? parseRound(week)?.day ?? null, items: [] as Row[] };
      lines.push(ln);
      const senv = await envFor(R, weekPlantRid(week, plan?.plant ?? null));
      const lineId = `${key}|${plan?.date ?? ''}`;
      for (const x of ps) {
        // the Pick's Korber (its own or the shared one); else the roll as last uploaded to any Pick (a new Pick has none of its own)
        const k = (await senv.DB.prepare('SELECT * FROM korber WHERE pallet = ?').bind(x.pallet).first<Row>())
          ?? (await R.DB.prepare('SELECT * FROM korber WHERE pallet = ? ORDER BY rowid DESC LIMIT 1').bind(x.pallet).first<Row>());
        const dup = await R.DB.prepare('SELECT id FROM picks WHERE pallet = ? AND line = ? AND week = ? AND cancelled_at IS NULL AND abs(qty - ?) < 0.0005 LIMIT 1').bind(x.pallet, lineId, week, x.qty).first<Row>();
        const pp = await palletPicks(R, x.pallet);
        const base = pp.base ?? (k ? Number(k.qty) : null);
        // the roll picked in another Pick: it moves here (its picks there are taken off when this is saved) — the user's own
        // picks, or anyone's for Admin / Head
        const others = dup ? [] : (await R.DB.prepare('SELECT p.id, p.req_id, p.week, p.so, p.li, p.qty, p.by_user, q.day req_day FROM picks p JOIN pick_req q ON q.id = p.req_id WHERE p.pallet = ? AND p.week <> ? AND p.cancelled_at IS NULL').bind(x.pallet, week).all<Row>()).results;
        const notMine = others.filter((o) => !isBoss(s) && o.by_user !== s.u);
        const moving = notMine.length ? [] : others;
        const used = r3(pp.before - moving.reduce((t, o) => t + Number(o.qty), 0) + (korberUse.get(x.pallet) ?? 0));
        const warn: string[] = [];
        if (!k) warn.push('not in this Pick\'s Korber Inventory');
        else if (String(k.pick_id ?? '0') !== '0' && String(k.pick_id ?? '') !== '') warn.push(`Korber Pick Id ${k.pick_id}`);
        if (!dup && base !== null && used + x.qty > base + 0.0005) warn.push(`more than the roll: ${r3(used + x.qty)} of ${base} picked`);
        if (k && normId(k.item) && normId(k.item) !== x.item) warn.push(`Korber item ${normId(k.item)}`);
        const skip = dup ? 'already in the system' : notMine.length ? `picked in ${Array.from(new Set(notMine.map((o) => periodLabel(o.week)))).join(', ')} by ${Array.from(new Set(notMine.map((o) => o.by_user))).join(', ')} — only Admin / Head can move it here` : null;
        if (!skip) korberUse.set(x.pallet, r3((korberUse.get(x.pallet) ?? 0) + x.qty));
        (ln.items as Row[]).push({ ...x, skip, warn, k, base, move: moving.map((o) => ({ id: o.id, req_id: o.req_id, week: o.week, plan: periodLabel(o.week), so: o.so, li: o.li, qty: o.qty, by: o.by_user, day: o.req_day })) });
      }
      // more from a batch than ZINSR's Insp. Lot Quantity of it (a check: the file is what was sent)
      {
        let lotQ = await batchLotQty(senv, ln.so, ln.li, ln.item);
        if (!lotQ.size) lotQ = await batchLotQty(R, ln.so, ln.li, ln.item);
        if (lotQ.size) {
          const taken = await batchTaken(R, ln.so, ln.li, ln.item);
          const moved = new Map<string, number>();
          for (const x of ln.items as Row[]) for (const o of (x.move as Row[]) || []) if (normId(o.so) === normId(ln.so) && normId(o.li) === normId(ln.li)) moved.set(normId(x.batch), r3((moved.get(normId(x.batch)) ?? 0) + Number(o.qty)));
          const add = new Map<string, number>();
          for (const x of (ln.items as Row[]).filter((y) => !y.skip)) add.set(normId(x.batch), r3((add.get(normId(x.batch)) ?? 0) + Number(x.qty)));
          for (const [bt, q] of add) {
            const cap = lotQ.get(bt);
            const tot = r3((taken.get(bt) ?? 0) - (moved.get(bt) ?? 0) + q);
            const msg = cap === undefined ? `batch ${bt} has no ZINSR lot for this SO line` : tot > cap + 0.0005 ? `batch ${bt}: ${tot} of ZINSR Insp. Lot Quantity ${cap} (${r3(tot - cap)} over)` : '';
            if (msg) for (const x of (ln.items as Row[]).filter((y) => !y.skip && normId(y.batch) === bt)) (x.warn as string[]).push(msg);
          }
        }
      }
    }
    const out = lines.map((l) => ({ ...l, items: (l.items as Row[]).map(({ k: _k, ...r }) => { void _k; return r; }) }));
    if (b.dry) return json({ dry: true, lines: out });
    // the rolls that move here: their picks in the other Picks are taken off first (a pick left with no roll goes)
    {
      const mv = new Map<number, Row>();
      for (const l of lines) for (const x of l.items as Row[]) if (!x.skip) for (const o of (x.move as Row[]) || []) mv.set(Number(o.id), o);
      if (mv.size) {
        const at0 = now();
        const reqs = Array.from(new Set(Array.from(mv.values()).map((o) => Number(o.req_id))));
        const who = Array.from(new Map(Array.from(mv.values()).map((o) => [`${o.day}|${o.by}`, o])).values());
        const stmts: D1PreparedStatement[] = [env.DB.prepare('DELETE FROM picks WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(Array.from(mv.keys())))];
        for (const r of reqs) stmts.push(
          env.DB.prepare('UPDATE pick_req SET qty = (SELECT COALESCE(SUM(qty), 0) FROM picks WHERE req_id = ?1), rolls = (SELECT COUNT(*) FROM picks WHERE req_id = ?1) WHERE id = ?1').bind(r),
          env.DB.prepare('DELETE FROM pick_req WHERE id = ? AND NOT EXISTS (SELECT 1 FROM picks WHERE req_id = pick_req.id)').bind(r));
        for (const w of who) stmts.push(env.DB.prepare(`UPDATE pick_req SET seq = (SELECT COUNT(*) FROM pick_req x WHERE x.day = pick_req.day AND x.by_user = pick_req.by_user AND x.id <= pick_req.id) WHERE day = ?1 AND by_user = ?2`).bind(w.day, w.by));
        stmts.push(env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(at0, s.u, 'pick',
          `Packing List ${file}: ${mv.size} roll pick(s) moved here from ${Array.from(new Set(Array.from(mv.values()).map((o) => o.plan))).join(', ')} (${Array.from(new Set(Array.from(mv.values()).map((o) => `${o.so} / ${o.li}`))).slice(0, 20).join(', ')})`));
        await env.DB.batch(stmts);
        for (const w of Array.from(new Set(Array.from(mv.values()).map((o) => String(o.week))))) await broadcast(env, { type: 'data', src: 'pick', by: s.u, rows: 0, weeks: [w] });
      }
    }
    if (np) {
      // the new Pick and its plan: one line per SO line of the file (QTY = what the file has for it)
      const max = Number((await env.DB.prepare(`SELECT MAX(n) m FROM (SELECT round n FROM pick_round WHERE day = ?1 AND upper(COALESCE(plant, '')) = ?2
        UNION ALL SELECT CAST(substr(week, 12 + instr(substr(week, 12), '~')) AS INTEGER) FROM plan WHERE plan_type = 'day' AND date = ?1 AND upper(COALESCE(plant, '')) = ?2 AND instr(week, '~') > 0)`).bind(np.day, np.plant).first<{ m: number | null }>())?.m ?? 0);
      week = roundId(np.day, np.plant, max + 1);
      const planRows = lines.map((l, i) => ({ key: l.key, so: l.so, li: l.li, item: l.item, date: np.day, week, qty: l.qty, plant: np.plant, remarks: `Imported from Packing List ${file}`, row_no: i + 1, src_user: s.u, src_at: at, owner: s.u, plan_type: 'day', plan_date: null }));
      await env.DB.batch([
        env.DB.prepare('INSERT OR IGNORE INTO plan_day (day, created_by, created_at) VALUES (?,?,?)').bind(np.day, s.u, at),
        env.DB.prepare('INSERT OR IGNORE INTO pick_round (rid, day, plant, round, created_by, created_at) VALUES (?,?,?,?,?,?)').bind(week, np.day, np.plant, max + 1, s.u, at),
        ...jsonInsert(env, 'plan', ['key', 'so', 'li', 'item', 'date', 'week', 'qty', 'plant', 'remarks', 'row_no', 'src_user', 'src_at', 'owner', 'plan_type', 'plan_date'], planRows),
        env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(at, s.u, 'pick-round', `Created ${periodLabel(week)} from Packing List ${file}`),
      ]);
    }
    // save: one pick per SO line (its new rolls), as a hand pick of this Pick
    let saved = 0, rollsSaved = 0;
    const seq0 = ((await env.DB.prepare('SELECT MAX(seq) n FROM pick_req WHERE day = ? AND by_user = ?').bind(day, s.u).first<{ n: number | null }>())?.n ?? 0);
    for (const l of lines) {
      if (!l.ok) continue;
      const all = (l.items as Row[]).filter((x) => !x.skip);
      if (!all.length) continue;
      // one pick per SO line and SAP batch (a roll's pieces of two batches stay two SAP lines); a roll twice in one: together
      const byB = new Map<string, Row[]>();
      for (const x of all) {
        const g = byB.get(String(x.batch)) ?? []; if (!byB.has(String(x.batch))) byB.set(String(x.batch), g);
        const same = g.find((y) => y.pallet === x.pallet);
        if (same) { same.qty = r3(Number(same.qty) + Number(x.qty)); same.warn = Array.from(new Set([...(same.warn as string[]), ...(x.warn as string[])])); } else g.push({ ...x });
      }
      for (const items of byB.values()) {
      const key = String(l.key); const lineId = `${key}|${np ? np.day : (l.date ?? '')}`;
      const plan = await env.DB.prepare('SELECT plant FROM plan WHERE week = ? AND key = ? LIMIT 1').bind(week, key).first<Row>();
      const senv = await envFor(env, weekPlantRid(week, plan?.plant ?? null));
      let zm = (await senv.DB.prepare("SELECT batch, sloc, ur, plant, so_plant FROM stock WHERE src = 'zmmbe' AND key = ?").bind(key).all<Row>()).results;
      if (!zm.length) { const r0 = await env.DB.prepare("SELECT rid FROM stock WHERE src = 'zmmbe' AND key = ? ORDER BY rowid DESC LIMIT 1").bind(key).first<Row>(); if (r0) zm = (await env.DB.prepare("SELECT batch, sloc, ur, plant, so_plant FROM stock WHERE src = 'zmmbe' AND key = ? AND rid = ?").bind(key, r0.rid).all<Row>()).results; }
      const rows: Row[] = [];
      for (const x of items) {
        const k = x.k as Row | null;
        let lots = x.insp_lot ? [String(x.insp_lot)] : [];
        if (!lots.length) {
          let zl = (await senv.DB.prepare('SELECT lot, vendor_batch FROM zinr WHERE so = ? AND li = ? AND material = ? AND batch = ? ORDER BY lot').bind(x.so, x.li, x.item, x.batch).all<Row>()).results;
          if (!zl.length) zl = (await env.DB.prepare('SELECT DISTINCT lot, vendor_batch FROM zinr WHERE so = ? AND li = ? AND material = ? AND batch = ? ORDER BY lot').bind(x.so, x.li, x.item, x.batch).all<Row>()).results;
          const same = zl.filter((z) => k && up(z.vendor_batch) === up(k.lot));
          lots = (same.length ? same : zl).map((z) => String(z.lot));
        }
        const shade = x.shade ?? (k ? (await zcomentShade(senv, { pallet: k.pallet, item: k.item, lot: k.lot, supplier_hu: k.supplier_hu }, lots)) ?? (await zcomentShade(env, { pallet: k.pallet, item: k.item, lot: k.lot, supplier_hu: k.supplier_hu }, lots)) : null);
        const base = Number(x.base ?? 0) || Number(x.qty);
        rows.push({ day, week, line: lineId, so: x.so, li: x.li, item: x.item, pallet: x.pallet, qty: x.qty, roll_qty: base, partial: Number(x.qty) < base - 0.0005 ? 1 : 0, shade, lot: k?.lot ?? null, insp_lot: lots.join(',') || null, batch: x.batch || null,
          note: [`Imported from Packing List ${file} by ${s.u}`, ...(((x.move as Row[]) || []).length ? [`moved here from ${Array.from(new Set((x.move as Row[]).map((o) => `${o.plan} (${o.so} / ${o.li})`))).join(', ')}`] : []), ...((x.warn as string[]).length ? [`Check: ${(x.warn as string[]).join('; ')}`] : [])].join(' · '), by_user: s.u, at, korber: k?.raw ?? null });
      }
      const qty = r3(rows.reduce((t, x) => t + Number(x.qty), 0));
      const match = JSON.stringify({ zmmbe: zm, alloc: rows.map((x) => ({ pallet: x.pallet, batch: x.batch, qty: x.qty })), imported: { file, by: s.u, at } });
      const note = `Packing List ${file} imported: ${l.so} / ${l.li} / ${l.item} — ${rows.length} roll${rows.length === 1 ? '' : 's'}, ${qty}`;
      for (let attempt = 0; ; attempt++) {
        let next = Number((await env.DB.prepare('SELECT COALESCE(MAX(id), 0) + 1 n FROM pick_req').first<{ n: number }>())?.n ?? 1);
        try { next = Math.max(next, Number((await env.DB.prepare("SELECT seq + 1 n FROM sqlite_sequence WHERE name = 'pick_req'").first<{ n: number }>())?.n ?? 0)); } catch { /* not readable */ }
        const reqId = next + attempt;
        try {
          await env.DB.batch([
            env.DB.prepare(`INSERT INTO pick_req (id, day, seq, pick_no, week, line, so, li, item, plant, need, qty, rolls, by_user, at, match, kind, closed, short, auto) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
              .bind(reqId, day, seq0 + saved + 1, null, week, lineId, l.so, l.li, l.item, plan?.plant ?? null, qty, qty, rows.length, s.u, at, match, 'normal', 0, 0, 0),
            ...jsonInsert(env, 'picks', ['req_id', 'day', 'week', 'line', 'so', 'li', 'item', 'pallet', 'qty', 'roll_qty', 'partial', 'shade', 'lot', 'insp_lot', 'batch', 'note', 'by_user', 'at', 'korber'], rows.map((x) => ({ ...x, req_id: reqId })), 100),
            env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(at, s.u, 'pick', note),
          ]);
          break;
        } catch (e) { if (attempt < 4 && /UNIQUE|PRIMARY KEY|constraint/i.test(String((e as Error)?.message ?? e))) continue; throw e; }
      }
      saved++; rollsSaved += rows.length;
      }
    }
    if (np) await broadcast(env, { type: 'data', src: 'plan', by: s.u, rows: lines.length });
    if (saved) await broadcast(env, { type: 'data', src: 'pick', by: s.u, rows: rollsSaved, weeks: [week] });
    return json({ ok: true, picks: saved, rolls: rollsSaved, lines: out, week, label: periodLabel(week) });
  }

  if (part === 'korber' && req.method === 'GET') {
    await requireUser(env, req, 'editor');
    const item = normId(url.searchParams.get('item')), qs = up(url.searchParams.get('q'));
    const kenv = await envFor(env, url.searchParams.get('rid'));
    const rows = qs
      ? (await kenv.DB.prepare('SELECT pallet, item, lot, qty, uom, invoice, location, wh, fifo, supplier_hu, status, pick_id FROM korber WHERE pallet = ? OR (item = ? AND (upper(lot) LIKE ? OR supplier_hu LIKE ? OR pallet LIKE ? OR upper(invoice) LIKE ?)) LIMIT 80')
        .bind(qs, item, `%${qs}%`, `%${qs}%`, `%${qs}%`, `%${qs}%`).all<Row>()).results
      : (await kenv.DB.prepare('SELECT pallet, item, lot, qty, uom, invoice, location, wh, fifo, supplier_hu, status, pick_id FROM korber WHERE item = ? ORDER BY fifo IS NULL, fifo, lot, supplier_hu LIMIT 200').bind(item).all<Row>()).results;
    const rej = new Map((await env.DB.prepare('SELECT pallet, reason FROM pick_reject').all<{ pallet: string; reason: string }>()).results.map((x) => [up(x.pallet), x.reason]));
    const gate = await makeGate(kenv);
    // v144: an INTERLINING / FUSIBLE item — no ZINR, ZCOMENT VIEW or ZROLLMGT check here either (as in the pick list)
    const lkey0 = String(url.searchParams.get('key') || '');
    const trimK = !!item && !!(await trimItem(kenv, item, (lkey0.split('|').length === 3
      ? await kenv.DB.prepare("SELECT descr FROM stock WHERE src = 'zmmbe' AND key = ?").bind(lkey0).all<Row>()
      : await kenv.DB.prepare("SELECT descr FROM stock WHERE src = 'zmmbe' AND material = ? LIMIT 50").bind(item).all<Row>()).results));
    const ppm = await palletPicksMany(env, rows.map((r) => r.pallet), kenv);
    const handW = trimK ? new Map<string, string>() : await handWhy(kenv, rows.map((r) => String(r.pallet ?? '')));
    for (const r of rows) {
      const pp = ppm.get(String(r.pallet ?? '')) ?? emptyHist();
      const base = pp.base ?? Number(r.qty);
      r.picked_before = pp.before;
      // not pickable: on a WMS pick (Korber Pick Id ≠ 0) or rejected
      const wms = String(r.pick_id ?? '0') !== '0' && String(r.pick_id ?? '') !== '';
      r.available = wms || rej.has(up(r.pallet)) ? 0 : Math.max(0, r3(base - pp.before));
      if (wms) r.blocked = `Korber Pick Id ${r.pick_id}`;
      { const lw = gate.locWhy(r); if (lw && !r.blocked) { r.blocked = lw; r.available = 0; } }
      if (!trimK && !r.blocked) { const hw = handW.get(up(r.pallet)); if (hw) { r.blocked = hw; r.available = 0; } }
      if (rej.has(up(r.pallet))) r.blocked = `Rejected: ${rej.get(up(r.pallet))}`;
      if (!r.blocked && !trimK) { const why = await gate.check(String(r.pallet), null, false); if (why) { r.blocked = why; r.available = 0; } }
      r.picks = pp.picks;
    }
    // ?key= the SO line: how well each roll fits its SAP data (shown small under the roll, best first)
    const lkey = String(url.searchParams.get('key') || '');
    if (lkey.split('|').length === 3) {
      const fit = await sapFit(kenv, await sapLineCtx(kenv, lkey), rows.map((r) => String(r.pallet)));
      for (const r of rows) r.sap = fit.get(up(r.pallet)) ?? null;
    }
    // ?batches= the SO line's ZMMBE batches with UR: a roll of another batch (ZROLLMGT System Batch / ZCOMENT batch) is not offered
    const lineB = new Set(String(url.searchParams.get('batches') || '').split(',').map((x) => normId(x)).filter(Boolean));
    if (lineB.size && !trimK) for (const r of rows) {
      if (r.blocked) continue;
      const zbs = gate.loaded ? await gate.batchesOf(String(r.pallet)) : [];
      const zcB = (await kenv.DB.prepare('SELECT DISTINCT batch FROM zcoment WHERE barcode = ?').bind(up(r.pallet)).all<Row>()).results.map((z) => normId(z.batch)).filter(Boolean);
      const known = Array.from(new Set([...zbs, ...zcB].filter(Boolean)));
      if (known.length && !known.some((bt) => lineB.has(bt))) { r.blocked = `Batch ${known.join(' / ')} — not this SO line's ZMMBE batch`; r.available = 0; }
    }
    // the same cap as the save: ZROLLMGT Available Quantity (a roll with a Reserved part has less)
    if (gate.on && !trimK) {
      const av = await gate.availOf(rows.filter((r) => !r.blocked).map((r) => String(r.pallet)), lineB.size ? lineB : undefined);
      for (const r of rows) {
        const a = av.get(up(r.pallet));
        if (!r.blocked && a !== undefined && a < Number(r.available) - 1e-6) { r.reserved = r3(Number(r.available) - Math.max(0, a)); r.available = Math.max(0, r3(a)); }
      }
    }
    return json({ rows });
  }

  // POST {week, key, date, pickNo, rolls:[{pallet, qty, confirmed, manual?: {roll_no, barcode, lot, shade, roll_qty}}]}
  if (part === '' && req.method === 'POST') {
    const s = await requireUser(env, req, 'editor');
    const b = (await req.json()) as { week: string; key: string; date: string | null; pickNo?: string; kind?: string; auto?: boolean; overConfirmed?: boolean; closeShort?: boolean; rolls: { pallet: string; qty: number; confirmed?: boolean; manual?: ManualFor; nobarcode?: boolean; /** chosen by the smart suggestion in Pick all matched */ smart?: boolean }[];
      /** manual pick: the user confirmed a roll whose Korber Lot Number is not one of the line's ZINSR lots */ lotConfirmed?: boolean };
    if (!b.week || !b.key || !Array.isArray(b.rolls) || !b.rolls.length) throw new HttpError(400, 'Choose at least one roll.');
    // one pallet once per pick (two entries would each pass the roll's balance and pick it over)
    { const seen = new Set<string>(); for (const x of b.rolls) { const k = up(x.pallet); if (seen.has(k)) throw new HttpError(400, `Pallet ${x.pallet} is twice in this pick — enter its QTY once.`); seen.add(k); } }
    const kind = b.kind === 'offsite' ? 'offsite' : 'normal';
    const rules = await getSettings(env);
    if (kind === 'offsite' && !rules.allowOffsite) throw new HttpError(400, 'Offsite picks are turned off in the settings.');
    // v170: manual pick blocked for now (Settings → Pick rules) — Pick all matched still picks
    if (!b.auto) { const why = manualBlockWhy(rules, s); if (why) throw new HttpError(423, why); }
    const line = await env.DB.prepare('SELECT so, li, item, qty, plant, date, owner FROM plan WHERE week = ?1 AND key = ?2 AND COALESCE(date, \'\') = ?3 ORDER BY (owner = ?4) DESC LIMIT 1').bind(b.week, b.key, b.date ?? '', s.u).first<Row>();
    if (!line) throw new HttpError(404, 'That plan line is not in this week.');
    if (!isBoss(s) && line.owner && line.owner !== s.u) throw new HttpError(403, `That line is in ${line.owner}'s plan.`);
    // Pick Hold: a held line is not picked until the hold is released
    {
      const sk = statusKey({ plan_type: parseRound(b.week) || /^\d{4}-\d{2}-\d{2}$/.test(b.week) ? 'day' : 'week', week: b.week, date: b.date ?? '', key: b.key });
      const h = await env.DB.prepare('SELECT hold, hold_by, hold_at FROM line_status WHERE key = ? AND hold IS NOT NULL').bind(sk).first<Row>();
      if (h) throw new HttpError(409, `This line is on hold (${h.hold}${h.hold_by ? ` — ${h.hold_by}` : ''}). Release the hold first.`);
    }
    const lrid = weekPlantRid(b.week, line.plant);
    const senv = await envFor(env, lrid); // this Pick's reports (a week plan line: its week + plant's)
    const cand = await pickCandidates(await fastEnv(senv, normId(line.item), lrid), b.week, b.key, b.date ?? '', line, lrid);
    const gate = await makeGate(senv);
    const byPallet = new Map(cand.rolls.map((r) => [r.pallet, r]));
    const lineId = `${b.key}|${b.date ?? ''}`;
    const day = colomboDay(), at = now();
    const picks: Row[] = [];
    // a roll chosen for a shade-report roll with no Barcode Number is one of its offered Korber rolls (not a manual pick)
    // the shade-report roll (or lot without Shade Report) it was chosen for: the same Korber roll can be offered for several
    const nbOption = (pallet: string, mf?: ManualFor) => {
      const all = (cand.nobarcode || []) as Row[];
      const mine = mf ? all.filter((m) => String(m.lot) === String(mf.lot ?? '') && String(m.roll_no ?? '') === String(mf.roll_no ?? '')) : [];
      for (const m of [...mine, ...all]) { const o = (m.options as Row[]).find((x) => up(x.pallet) === up(pallet)); if (o) return { m, o }; }
      return null;
    };
    const isManual = (x: { pallet: string; manual?: ManualFor; nobarcode?: boolean }) => !!x.manual && !byPallet.has(up(x.pallet)) && !(x.nobarcode && nbOption(x.pallet, x.manual));
    const manualQty = r3(b.rolls.filter(isManual).reduce((t, x) => t + num(x.qty), 0));
    // a pallet added by hand fills only the shortage of this pick: what the line still needs after the other rolls chosen
    const otherQty = r3(b.rolls.filter((x) => !isManual(x)).reduce((t, x) => t + num(x.qty), 0));
    const room = Math.max(0, r3(Number(cand.need) - Number(cand.picked) - otherQty));
    if (manualQty > 0 && room <= 1e-9) throw new HttpError(400, 'Manual pallet is only for a shortage: the other rolls of this pick already cover the line.');
    if (manualQty > room + 1e-6) throw new HttpError(400, `Manual pallets can fill only the shortage of ${room} (the line still needs ${r3(Number(cand.need) - Number(cand.picked))}, the other rolls give ${otherQty}).`);
    for (const x of b.rolls) {
      let r = byPallet.get(up(x.pallet));
      const nb = !r && x.nobarcode ? nbOption(x.pallet, x.manual) : null;
      if (!r && x.nobarcode && !nb) throw new HttpError(400, `Roll ${x.pallet} is not one of the Korber rolls offered for a roll with no barcode (refresh and try again).`);
      if (!r && x.manual?.free && !nb) {
        // a manual pallet: its batch = the ZROLLMGT System Batch, else its ZCOMENT roll's batch, else the line's ZMMBE batch with the most UR
        const zb = await gate.batchOf(x.pallet);
        const zc = await senv.DB.prepare('SELECT lot, batch, shade FROM zcoment WHERE barcode = ? LIMIT 1').bind(up(x.pallet)).first<Row>();
        const own = [zb, zc?.batch].map((v) => normId(v)).find((v) => v && cand.stock.some((z) => normId(z.batch) === v && Number(z.ur) > 0));
        x.manual = { free: true, lot: (zc?.lot as string) ?? null, batch: own || null, shade: (zc?.shade as string) ?? null };
        if (!(await senv.DB.prepare('SELECT 1 FROM korber WHERE pallet = ?').bind(up(x.pallet)).first())) throw new HttpError(400, `Pallet ${x.pallet} is not in this Pick's Korber Inventory.`);
      }
      if (!r && (x.manual || nb)) {
        r = await manualCandidate(senv, x.pallet, nb ? { ...nb.m, ...(x.manual || {}), barcode: null } as ManualFor : x.manual!, String(line.item));
        // the SAP lines of a roll picked by hand: the line's ZMMBE batches — its own batch when it is one of them, else the
        // batches that still need QTY (most first), so the packing list has SO | LI | Qty | Material | Batch for it
        const lineB = cand.stock.filter((z) => Number(z.ur) > 0).map((z) => normId(z.batch));
        if (r && lineB.length && !(r.batches.length && r.batches.every((bt) => lineB.includes(normId(bt))))) {
          const needB = (cand.batchNeed || []).filter((z) => Number(z.need) > 1e-9).sort((a, c) => Number(c.need) - Number(a.need)).map((z) => normId(z.batch));
          const top = [...cand.stock].filter((z) => Number(z.ur) > 0).sort((a, c) => Number(c.ur) - Number(a.ur)).map((z) => normId(z.batch));
          r.batches = needB.length ? needB : top.slice(0, 1);
        }
      }
      if (r && nb) {
        // chosen by the user from the matching rolls: confirmation is needed only when a field did not match
        const ck = nb.o.checks as Record<string, boolean | null>;
        const miss = [ck.lot === false ? 'Lot' : '', ck.hu === false ? 'Supplier Hu' : '', ck.qty === false && nb.m.noShade ? 'Qty' : ''].filter(Boolean);
        r.warnings = [`${nb.m.noShade ? `Inspection lot ${nb.m.lot} has no Shade Report — Korber roll` : `No Barcode Number in ZCOMENT — roll ${nb.m.roll_no ?? "?"}`} chosen by ${s.u} (matched on ${['lot', 'hu', 'invoice', 'po'].filter((f) => ck[f]).map((f) => ({ lot: 'Lot', hu: 'Supplier Hu', invoice: 'Invoice', po: 'Po' } as Record<string, string>)[f]).join(', ')})`, ...(miss.length ? [`${miss.join(', ')} not the same`] : [])];
        r.needsConfirm = miss.length > 0;
      }
      if (!r) throw new HttpError(400, `Roll ${x.pallet} is not a candidate for this line (refresh and try again).`);
      // a roll chosen by hand (manual / manual pallet / no barcode / invoice + item): its own batch (ZROLLMGT System Batch, else its
      // ZCOMENT barcode's batch) must be one of this SO line's ZMMBE batches with UR — a roll of another batch is never picked
      if (!byPallet.has(r.pallet) && !cand.trim) {
        const lineB = new Set(cand.stock.filter((z) => Number(z.ur) > 0).map((z) => normId(z.batch)));
        const zbs = gate.loaded ? await gate.batchesOf(r.pallet) : [];
        const zcB = (await senv.DB.prepare('SELECT DISTINCT batch FROM zcoment WHERE barcode = ?').bind(up(r.pallet)).all<Row>()).results.map((z) => normId(z.batch)).filter(Boolean);
        const known = Array.from(new Set([...zbs, ...zcB].filter(Boolean)));
        if (lineB.size && known.length && !known.some((bt) => lineB.has(bt)))
          throw new HttpError(409, `Pallet ${r.pallet} is batch ${known.join(' / ')} — not a ZMMBE batch of ${line.so} / ${line.li} (${Array.from(lineB).join(', ')}). A roll of another batch cannot be picked for this SO line.`);
      }
      // a roll chosen by hand: at most its ZROLLMGT Available Quantity too (a Reserved part in SAP is not picked)
      if (!byPallet.has(up(x.pallet)) && gate.on && !cand.trim) { const a = (await gate.availOf([r.pallet], new Set(cand.stock.filter((z) => Number(z.ur) > 0).map((z) => normId(z.batch))))).get(up(r.pallet)); if (a !== undefined && a < r.available - 1e-6) r.available = Math.max(0, r3(a)); }
      // Korber Pick Id must be 0 (another number: the roll is already on a WMS pick); a rejected roll is not picked again
      const kp = await senv.DB.prepare('SELECT pick_id, location, wh FROM korber WHERE pallet = ?').bind(up(r.pallet)).first<Row>();
      if (kp && String(kp.pick_id ?? '0') !== '0' && String(kp.pick_id ?? '') !== '') throw new HttpError(409, `Pallet ${r.pallet} is on Korber Pick Id ${kp.pick_id} — only rolls with Pick Id 0 can be picked.`);
      { const lw = gate.locWhy(kp); if (lw) throw new HttpError(409, `Pallet ${r.pallet} cannot be picked — ${lw}.`); }
      // v254: a roll chosen by hand — never Block / QI, never in StorageBin FIXED
      const hand = !byPallet.has(r.pallet) && !byPallet.has(up(r.pallet)) && !x.smart;
      if (hand && !r.trim && !cand.trim) { const hw = (await handWhy(senv, [r.pallet])).get(up(r.pallet)); if (hw) throw new HttpError(409, `Pallet ${r.pallet} cannot be picked — ${hw}.`); }
      { const bc = (r as Candidate & { barcode?: string | null }).barcode ?? null; const why = r.trim || cand.trim ? null : await gate.check(r.pallet, bc, !!bc && !nb && !x.manual && !r.zroll, !!r.tn);
        if (why) throw new HttpError(409, `Pallet ${r.pallet} cannot be picked — ${why}.`); }
      const rj = await env.DB.prepare('SELECT reason, by_user, day FROM pick_reject WHERE pallet = ? ORDER BY id DESC LIMIT 1').bind(up(r.pallet)).first<Row>();
      if (rj) throw new HttpError(409, `Pallet ${r.pallet} was rejected (${rj.reason ?? '–'} · ${rj.day} · ${rj.by_user}) — it is not picked again.`);
      const q = r3(num(x.qty));
      if (!(q > 0)) throw new HttpError(400, `Enter a QTY for roll ${x.pallet}.`);
      // the same pallet twice in one pick counts together: a pallet's full Actual Qty is never picked twice
      const inThis = r3(picks.filter((p0) => p0.pallet === r!.pallet).reduce((t, p0) => t + Number(p0.qty), 0));
      const left = r3(r.available - inThis);
      if (left <= 1e-9) throw new HttpError(409, `Pallet ${x.pallet} is already picked in full${r.picks.length ? ` — ${r.picks.map(pickText).join('; ')}` : inThis ? ' in this pick' : ''}.`);
      if (q > left + 1e-6) throw new HttpError(409, `Pallet ${x.pallet}: only ${left} left to pick (cut roll balance${r.picks.length ? ` after ${r.picks.map(pickText).join('; ')}` : ''}).`);
      if (r.needsConfirm && !x.confirmed) throw new HttpError(400, `Roll ${x.pallet}: ${r.warnings.join('; ')} — tick "Confirmed" for it.`);
      picks.push({ day, week: b.week, line: lineId, so: line.so, li: line.li, item: line.item, pallet: r.pallet, qty: q, roll_qty: r.base_qty,
        partial: q < left - 1e-6 || r.picked_before > 0 || inThis > 0 || r3(inThis + q) < Number(r.base_qty) - 1e-6 ? 1 : 0, shade: (await zrollShades(senv, [r.pallet])).get(up(r.pallet)) || r.shade || (await zcomentShade(senv, { pallet: r.pallet, item: r.item, lot: r.lot, supplier_hu: r.supplier_hu }, r.insp_lots)) || (await zcomentShade(env, { pallet: r.pallet, item: r.item, lot: r.lot, supplier_hu: r.supplier_hu }, r.insp_lots)), lot: r.lot, insp_lot: r.insp_lots.join(','), batch: r.batches.join(','),
        tn: r.tn ? JSON.stringify(r.tn) : null,
        note: [r.tn ? `TRANSFER NOTE — Transfer Request Number ${r.tn.tn}` : '', x.smart ? `Smart suggestion (auto) — Pick all matched by ${s.u}` : '', nb ? '' : x.manual?.free ? (x.smart ? 'Item roll of the line\'s ZMMBE batch (no ZINSR lot)' : `Manual pallet for a shortage — added by ${s.u}`) : x.manual ? `Manual pick for roll ${x.manual.roll_no || '?'}${x.manual.barcode ? ' (barcode ' + x.manual.barcode + ')' : ''}` : '', r.warnings.length ? `${nb && !r.needsConfirm ? '' : 'Confirmed: '}${r.warnings.join('; ')}` : ''].filter(Boolean).join(' · ') || null,
        by_user: s.u, at, korber: r.raw, hand: hand ? 1 : 0 });
    }
    // rolls whose ZROLLMGT Available is shared by their batch: together never more than the batch's Available
    for (const r of cand.rolls) {
      if (!r.zpool) continue;
      const tot = r3(picks.filter((p0) => r.zpool!.pallets.includes(up(p0.pallet))).reduce((t, p0) => t + Number(p0.qty), 0));
      if (tot > r.zpool.avail + 1e-6) throw new HttpError(409, `The rolls of batch ${r.zpool.batch} have ${r.zpool.avail} ZROLLMGT Available together — this pick takes ${tot} from them.`);
    }
    // v162: a TRANSFER NOTE never gives more than its QTY (less what was picked for it) — its rolls together
    {
      const tnL = new Map(((cand as { tn?: Row[] }).tn || []).map((t) => [`${t.tn}|${normId(t.batch)}`, r3(Number(t.qty) - Number(t.picked))]));
      const byTn = new Map<string, number>();
      const tnBefore = new Map(((cand as { tn?: Row[] }).tn || []).map((t) => [`${t.tn}|${normId(t.batch)}`, r3(Number(t.picked) || 0)]));
      for (const p0 of picks) if (p0.tn) { const j = JSON.parse(String(p0.tn)); const t = `${j.tn}|${normId(j.batch)}`; byTn.set(t, r3((byTn.get(t) ?? 0) + Number(p0.qty))); if (tnBefore.has(t)) { j.before = tnBefore.get(t); p0.tn = JSON.stringify(j); } }
      for (const [t, q] of byTn) { const l0 = tnL.get(t); if (l0 !== undefined && q > l0 + 1e-6) throw new HttpError(409, `TRANSFER NOTE ${t.split('|')[0]} (batch ${t.split('|')[1]}): ${l0} left to pick — this pick takes ${q} from its rolls.`); }
    }
    // v129: the SO line's batch total is complete (ZINSR Insp. Lot Quantity of the roll's batch used up): what the roll has
    // over it goes to another SO line — same Material and LI, the roll's System Batch with UR in ZMMBE, SO Plant = the Pick
    // plant's code, a ZINSR lot with the roll's Vendor Batch (= Korber Lot Number) and room in it — saved as a pick of that
    // SO line (its own SAP line). What no other SO line can take is checked as before (another batch of this line, else stop).
    const moves: { pallet: string; t: Row; qty: number; info: Awaited<ReturnType<typeof tallyInfo>>; why?: string }[] = [];
    // ZINSR Insp. Lot Quantity per batch of this SO line and what it already took: read once for the checks below
    const lotQ0 = await batchLotQty(senv, line.so, line.li, line.item);
    const tk0 = lotQ0.size ? await batchTaken(env, line.so, line.li, line.item) : new Map<string, number>();
    if (kind === 'normal') {
      const lotQ = lotQ0;
      if (lotQ.size) {
        const tk = tk0;
        const usedQ = new Map<string, number>();
        const roomOf = (bt: string) => { const c = lotQ.get(bt); return c === undefined ? Infinity : Math.max(0, r3(c - (tk.get(bt) ?? 0) - (usedQ.get(bt) ?? 0))); };
        const lineBs = new Set((cand.stock || []).filter((z) => Number(z.ur) > 0).map((z) => normId(z.batch)));
        const usedT = new Map<string, number>();
        for (const x of [...picks]) {
          if (x.tn) continue; // a TRANSFER NOTE roll stays with its TN's SO line
          const sysB = gate.loaded ? normId(await gate.batchOf(String(x.pallet), String(x.batch ?? '').split(','))) : '';
          const own = Array.from(new Set([sysB && lineBs.has(sysB) ? sysB : '', ...String(x.batch ?? '').split(',').map((v) => normId(v))].filter(Boolean)));
          let cap = 0;
          for (const bt of own) { const r0 = roomOf(bt); if (r0 === Infinity) { cap = Infinity; break; } cap = r3(cap + r0); }
          const q = Number(x.qty);
          let over = cap === Infinity ? 0 : r3(q - cap);
          // what stays on this SO line takes its batch room
          let keep = r3(q - Math.max(0, over));
          for (const bt of own) { if (keep <= 1e-9) break; const t0 = Math.min(keep, roomOf(bt)); usedQ.set(bt, r3((usedQ.get(bt) ?? 0) + t0)); keep = r3(keep - t0); }
          if (!(over > 1e-9)) continue;
          const info = await tallyInfo(env, String(x.pallet), { week: b.week, plant: line.plant, so: line.so, li: line.li, item: line.item, batch: x.batch, day, line: lineId }, usedT);
          if (!info.k) continue;
          for (const t of info.targets) {
            if (over <= 1e-9) break;
            if (String(t.key) === String(b.key)) continue; // another SO line only
            const used = usedT.get('m' + t.key) ?? 0;
            const g = r3(Math.min(over, Number(t.can) - used));
            if (!(g > 1e-9)) continue;
            usedT.set('m' + t.key, r3(used + g));
            moves.push({ pallet: String(x.pallet), t, qty: g, info });
            over = r3(over - g);
            x.qty = r3(Number(x.qty) - g); x.partial = 1;
          }
          const moved = r3(q - Number(x.qty));
          if (moved > 1e-9) x.note = [x.note, `${moved} of this roll picked for ${moves.filter((m) => m.pallet === String(x.pallet)).map((m) => `${normId(String(m.t.key).split('|')[0])} / ${normId(String(m.t.key).split('|')[1])}`).join(', ')} (batch ${own.join('/')} ZINSR lot QTY of ${line.so} / ${line.li} complete)`].filter(Boolean).join(' · ');
        }
        for (let i = picks.length - 1; i >= 0; i--) if (!(Number(picks[i].qty) > 1e-9)) picks.splice(i, 1);
      }
    }
    // v182: a cut is never less than MIN_CUT (0.5): a roll cut for less than that is cut at 0.5 — what this SO line does not need of
    // it goes to another SO line, as the cut roll balance tally does (same Material and LI, the roll's System Batch with UR, SO Plant,
    // a ZINSR lot with the roll's Vendor Batch and room). No SO line can take it: the cut stays as it is (noted).
    // v183: Normal and Offsite picks alike
    {
      const usedM = new Map<string, number>();
      for (const x of picks) {
        if (x.tn) continue; // a TRANSFER NOTE roll stays with its TN's SO line
        const r = byPallet.get(String(x.pallet));
        const q = Number(x.qty);
        if (!r || !(q > 1e-9) || q >= MIN_CUT - 1e-9) continue;
        const inThis = r3(picks.filter((p0) => p0.pallet === x.pallet).reduce((t, p0) => t + Number(p0.qty), 0)) + r3(moves.filter((m) => m.pallet === String(x.pallet)).reduce((t, m) => t + m.qty, 0));
        const rest = r3(Number(r.available) - inThis);
        if (!(rest > 1e-9)) continue; // the whole roll (not a cut)
        let extra = r3(Math.min(MIN_CUT - q, rest));
        const info = await tallyInfo(env, String(x.pallet), { week: b.week, plant: line.plant, so: line.so, li: line.li, item: line.item, batch: x.batch, day, line: lineId }, new Map());
        if (info.k) for (const t of info.targets) {
          if (extra <= 1e-9) break;
          if (String(t.key) === String(b.key)) continue; // another SO line only
          const used = usedM.get(String(t.key)) ?? 0;
          const g = r3(Math.min(extra, Number(t.can) - used));
          if (!(g > 1e-9)) continue;
          usedM.set(String(t.key), r3(used + g));
          moves.push({ pallet: String(x.pallet), t, qty: g, info, why: 'min' });
          extra = r3(extra - g);
        }
        const given = r3(Math.min(MIN_CUT - q, rest) - extra);
        x.note = [x.note, given > 1e-9
          ? `Cut at ${r3(q + given)} (at least ${MIN_CUT}): ${r3(q)} for ${line.so} / ${line.li}, ${given} to ${moves.filter((m) => m.pallet === String(x.pallet) && m.why === 'min').map((m) => `${normId(String(m.t.key).split('|')[0])} / ${normId(String(m.t.key).split('|')[1])}`).join(', ')}`
          : `Cut of ${r3(q)} is under ${MIN_CUT} — no other SO line can take the rest (same Material and LI, batch, ZINSR lot)`].filter(Boolean).join(' · ');
      }
    }
    const saveMoves = async (src: Row) => {
      const out: { pallet: string; so: string; li: string; qty: number; id: number }[] = [];
      for (const m of moves) {
        const [mso, mli] = String(m.t.key).split('|');
        const note = m.why === 'min' ? `Cut at least ${MIN_CUT} — roll ${m.pallet} cut for ${line.so} / ${line.li} (under ${MIN_CUT}): ${m.qty} to ${normId(mso)} / ${normId(mli)} (same Material and LI, SO Plant ${m.t.plant ?? '–'}, batch ${m.t.batch})` : `Batch lot full — roll ${m.pallet} picked for ${line.so} / ${line.li}: ${m.qty} to ${normId(mso)} / ${normId(mli)} (same Material and LI, SO Plant ${m.t.plant ?? '–'}, batch ${m.t.batch}, ZINSR lot ${(m.t.lots as Row[]).map((l) => l.lot).join(', ')}, Vendor Batch ${m.info.vb}) by ${s.u}`;
        const id = await saveTallyPick(env, s.u, src, m.pallet, m.t, m.qty, m.info, note);
        out.push({ pallet: m.pallet, so: normId(mso), li: normId(mli), qty: m.qty, id });
      }
      return out;
    };
    // the whole roll went to other SO lines: nothing is saved for this line
    if (!picks.length) {
      if (!moves.length) throw new HttpError(400, 'Nothing to pick.');
      const moved = await saveMoves({ id: null, day, week: b.week, line: lineId, so: line.so, li: line.li, pick_no: txt(b.pickNo) });
      await broadcast(env, { type: 'data', src: 'pick', by: s.u, rows: moved.length, weeks: [b.week], items: [line.item], pallets: moves.map((m) => m.pallet) });
      return json({ ok: true, id: null, seq: null, label: 'moved', day, qty: 0, rolls: 0, moved });
    }
    // each user's picks are numbered 1st, 2nd … per day (their own packing list)
    const seq = ((await env.DB.prepare('SELECT MAX(seq) n FROM pick_req WHERE day = ? AND by_user = ?').bind(day, s.u).first<{ n: number | null }>())?.n ?? 0) + 1;
    const total = r3(picks.reduce((t, x) => t + Number(x.qty), 0));
    // Normal: a full roll instead of a cut (a little over), or a little less without a cut (the line is closed short) — confirmed by the user.
    // Offsite: neither — never more than the balance, and a short pick leaves the line open.
    const left = Math.max(0, r3(Number(cand.need) - Number(cand.picked)));
    const lastP = picks[picks.length - 1];
    // ZINSR: a lot (Vendor Batch) gives this SO line at most its Insp. Lot Quantity (less what the line already took from it)
    {
      const lotCap = new Map((cand.lots as Row[]).map((l) => [String(l.lot), { need: Number(l.cap ?? l.need) || 0, vb: up(l.vendor_batch), qty: Number(l.qty) || 0 }]));
      if (lotCap.size) {
        const used = new Map<string, number>();
        for (const p of picks) {
          // a roll SAP lists under several lots of this SO line counts toward any of them: its lots in turn, each up to its QTY
          let ls = Array.from(new Set(String(p.insp_lot ?? '').split(',').map((t) => t.trim()).filter((t) => lotCap.has(t))));
          if (!ls.length) { const kl = up(p.lot); const l0 = Array.from(lotCap).find(([, v]) => v.vb && v.vb === kl)?.[0]; if (l0) { p.insp_lot = l0; ls = [l0]; } }
          // a TRANSFER NOTE roll with no ZINSR lot of this SO line: its TN QTY is checked above
          if (!ls.length && p.tn) continue;
          if (!ls.length) {
            // a manual pick may take it once the user confirms (a warning, kept on the pick); Pick all matched never does
            if (b.lotConfirmed && !b.auto) {
              p.note = [p.note, `Confirmed: Korber Lot Number ${p.lot ?? '–'} is not a ZINSR lot / Vendor Batch of ${line.so} / ${line.li}`].filter(Boolean).join(' · ');
              continue;
            }
            throw new HttpError(409, `Pallet ${p.pallet}: Korber Lot Number ${p.lot ?? '–'} is not a ZINSR lot / Vendor Batch of ${line.so} / ${line.li} — ${b.auto ? 'it cannot be picked for this SO line.' : 'tick “I checked — pick anyway” to pick it.'}`);
          }
          let rest = Number(p.qty);
          for (const l0 of ls) {
            if (rest <= 1e-9) break;
            const room = Math.max(0, r3(lotCap.get(l0)!.need - (used.get(l0) ?? 0)));
            const t = Math.min(rest, room);
            if (t > 0) { used.set(l0, r3((used.get(l0) ?? 0) + t)); rest = r3(rest - t); }
          }
          // more than its lots give: put on its last lot, so the check below names it
          if (rest > 1e-9) { const l0 = ls[ls.length - 1]; used.set(l0, r3((used.get(l0) ?? 0) + rest)); }
        }
        // a full roll sent over the plan (confirmed) may go over its lot by that much only
        const overOk = b.overConfirmed && kind === 'normal' ? Math.max(0, r3(picks.reduce((t, x) => t + Number(x.qty), 0) - left)) : 0;
        for (const [l0, q] of used) {
          const cap = lotCap.get(l0)!;
          if (q > cap.need + overOk + 0.0005) {
            const over = r3(q - cap.need);
            // where the rest of the line is: its other ZINSR lots that still give something (another batch)
            const rest = (cand.lots as Row[]).filter((l) => String(l.lot) !== l0 && Number(l.cap ?? l.need) > 1e-9).map((l) => `lot ${l.lot} (batch ${l.batch}, ${r3(Number(l.cap ?? l.need))})`);
            const what = `Lot ${l0} (Vendor Batch ${cap.vb || '–'}): ZINSR gives ${line.so} / ${line.li} ${cap.qty}${cap.qty - cap.need > 0.0005 ? `, ${r3(cap.qty - cap.need)} already picked` : ''} — this pick takes ${q}, ${over} more than the lot${cap.need > 1e-9 ? ` (cut the roll to ${cap.need})` : ' (the lot is used up)'}${rest.length ? `. The rest of the line is in ${rest.join(', ')} — pick a roll of that batch` : ''}`;
            // a manual pick may go over once the user confirms (kept on the pick); Pick all matched never does
            if (b.lotConfirmed && !b.auto) {
              for (const p of picks) if (String(p.insp_lot ?? '').split(',').map((t) => t.trim()).includes(l0)) p.note = [p.note, `Confirmed: ${over} over ZINSR lot ${l0} (${cap.qty})`].filter(Boolean).join(' · ');
              continue;
            }
            throw new HttpError(400, `${what}.${b.auto ? '' : ' Tick “I checked — pick anyway” to pick it.'}`);
          }
        }
      }
    }
    let closed = 0, short: number | null = null;
    if (total > left + 0.0005) {
      if (kind === 'offsite') throw new HttpError(400, `Offsite pick: ${r3(total - left)} over the plan balance of ${left}. Cut the last roll to the exact QTY.`);
      if (!rules.allowNormalFull) throw new HttpError(400, `Sending a full roll over the plan is turned off in the settings: cut the last roll (${r3(total - left)} over).`);
      if (!b.overConfirmed) throw new HttpError(400, `This pick is ${r3(total - left)} over the plan balance of ${left}. Confirm sending the full roll(s), or cut the last roll.`);
      lastP.note = [lastP.note, `Over plan by ${r3(total - left)} (full roll sent, confirmed by ${s.u})`].filter(Boolean).join(' · ');
    } else if (b.closeShort && total < left - 0.0005) {
      if (kind === 'offsite') throw new HttpError(400, 'Offsite pick: a line cannot be closed short. Pick the exact QTY (the line stays open for the rest).');
      if (!rules.allowNormalShort) throw new HttpError(400, 'Closing a line short is turned off in the settings.');
      closed = 1; short = r3(left - total);
      lastP.note = [lastP.note, `Closed ${short} short of the plan (no cut, confirmed by ${s.u})`].filter(Boolean).join(' · ');
    }
    // the ZMMBE rows and ZINR lots behind the rolls, kept for the packing list
    const usedLots = new Set(picks.flatMap((x) => String(x.insp_lot).split(',')));
    const zinrUsed = (await env.DB.prepare('SELECT * FROM zinr WHERE so = ? AND li = ? AND material = ?').bind(line.so, line.li, line.item).all<Row>()).results.filter((z) => usedLots.has(String(z.lot)));
    // what this pick took from each batch (for the packing list): a roll in two batches gives first to the batch
    // that still needs QTY (the smallest part first), then to its other parts
    const need = new Map((cand.batchNeed || []).map((x) => [String(x.batch), Number(x.need)]));
    const alloc: { pallet: string; batch: string; qty: number }[] = [];
    const lineBatches = new Set((cand.stock || []).filter((z) => Number(z.ur) > 0).map((z) => normId(z.batch)));
    // v127: each SAP batch gives this SO line at most its ZINSR Insp. Lot Quantity — what a roll has over its own batch's lot
    // room is taken from another batch of the line that still has lot room and UR (most room first), never over a lot
    const lotB0 = lotQ0;
    const taken0 = tk0;
    const allocB = new Map<string, number>();
    const roomB = (bt: string) => { const c = lotB0.get(normId(bt)); return c === undefined ? Infinity : Math.max(0, r3(c - (taken0.get(normId(bt)) ?? 0) - (allocB.get(normId(bt)) ?? 0))); };
    const spill: { pallet: string; from: string; to: string; qty: number }[] = [];
    for (const x of picks) {
      const r = byPallet.get(String(x.pallet));
      const parts = (r?.parts?.length ? r.parts : String(x.batch || '').split(',').filter(Boolean).map((bt) => ({ batch: bt, lot: '', qty: Infinity })))
        .map((pt) => ({ ...pt, left: Number(pt.qty) })).sort((p1, p2) => p1.left - p2.left);
      let q = Number(x.qty);
      // the roll's own SAP batch (ZROLLMGT System Batch) takes its QTY first when it is a batch of this SO line — of a roll in two
      // System Batches, the one of its ZINSR lot (the batch of the roll's Lot Number / Vendor Batch)
      const sysB = gate.loaded ? normId(await gate.batchOf(String(x.pallet), (r?.parts || []).filter((p0) => p0.lot).map((p0) => String(p0.batch)))) : '';
      // v175: the SAP line follows the roll's Korber Lot Number (= Vendor Batch): when this SO line's ZINSR lot of the System Batch has
      // another Vendor Batch, and the roll's own ZINSR lot (its Vendor Batch) is of another batch of the line, that batch takes it
      const kLot = up(r?.lot ?? '');
      const sysVb = (cand.lots || []).filter((l) => normId(l.batch) === sysB).map((l) => up(l.vendor_batch)).filter(Boolean);
      const lotPart = (r?.parts || []).some((p0) => p0.lot && normId(p0.batch) !== sysB && lineBatches.has(normId(p0.batch)));
      const sysOff = !!kLot && sysVb.length > 0 && !sysVb.includes(kLot) && lotPart;
      if (sysB && lineBatches.has(sysB) && !sysOff) {
        const pt = parts.find((p0) => normId(p0.batch) === sysB) ?? { batch: sysB, lot: '', qty: Infinity, left: Infinity };
        const t = Math.min(q, pt.left, roomB(pt.batch));
        if (t > 1e-9) {
          const had = alloc.find((y) => y.pallet === x.pallet && normId(y.batch) === sysB);
          if (had) had.qty = r3(had.qty + t); else alloc.push({ pallet: String(x.pallet), batch: pt.batch, qty: r3(t) });
          pt.left -= t; q = r3(q - t); need.set(pt.batch, r3((need.get(pt.batch) ?? 0) - t));
          allocB.set(normId(pt.batch), r3((allocB.get(normId(pt.batch)) ?? 0) + t));
        }
      }
      const give = (pt: { batch: string; left: number }, t0: number) => {
        const t = Math.min(t0, roomB(pt.batch));
        if (t <= 1e-9) return;
        const had = alloc.find((y) => y.pallet === x.pallet && y.batch === pt.batch);
        if (had) had.qty = r3(had.qty + t); else alloc.push({ pallet: String(x.pallet), batch: pt.batch, qty: r3(t) });
        pt.left -= t; q = r3(q - t); need.set(pt.batch, r3((need.get(pt.batch) ?? 0) - t));
        allocB.set(normId(pt.batch), r3((allocB.get(normId(pt.batch)) ?? 0) + t));
      };
      for (const pt of parts) give(pt, Math.min(q, pt.left, Math.max(0, need.get(pt.batch) ?? 0)));
      for (const pt of parts) give(pt, Math.min(q, pt.left));
      // over the roll's own batch lot room: another batch of the SO line with lot room and UR takes the rest
      if (q > 1e-9 && lotB0.size) {
        const own = (!sysOff && sysB) || normId(parts[0]?.batch ?? '');
        // the other batch's UR in ZMMBE (less what this pick already put on it) limits it too
        const urOf = (bt: string) => Math.max(0, r3((cand.stock || []).filter((z) => normId(z.batch) === bt).reduce((t, z) => t + Math.max(0, Number(z.ur) || 0), 0) - (allocB.get(bt) ?? 0)));
        const others = Array.from(lotB0.keys()).filter((bt) => bt !== own && lineBatches.has(bt) && Math.min(roomB(bt), urOf(bt)) > 1e-9).sort((a1, a2) => Math.min(roomB(a2), urOf(a2)) - Math.min(roomB(a1), urOf(a1)));
        for (const bt of others) {
          if (q <= 1e-9) break;
          const t = Math.min(q, roomB(bt), urOf(bt));
          give({ batch: bt, left: Infinity }, t);
          spill.push({ pallet: String(x.pallet), from: own, to: bt, qty: r3(t) });
        }
      }
      if (q > 1e-9 && parts.length) { const pt = { ...parts[0], left: Infinity }; const had = alloc.find((y) => y.pallet === x.pallet && y.batch === pt.batch); if (had) had.qty = r3(had.qty + q); else alloc.push({ pallet: String(x.pallet), batch: pt.batch, qty: r3(q) }); q = 0; }
    }
    for (const sp of spill) {
      const p = picks.find((y) => String(y.pallet) === sp.pallet);
      if (!p) continue;
      p.note = [p.note, `${sp.qty} taken from batch ${sp.to} (batch ${sp.from || '–'} ZINSR lot QTY full)`].filter(Boolean).join(' · ');
      const bs = String(p.batch ?? '').split(',').map((t) => t.trim()).filter(Boolean);
      if (!bs.map(normId).includes(normId(sp.to))) p.batch = [...bs, sp.to].join(',');
    }
    // ZINSR per SAP batch: the SO line never takes more from a batch than its Insp. Lot Quantity (SAP would take the
    // transfer from UR outside the lot)
    {
      const lotB = lotQ0;
      if (lotB.size) {
        const taken = tk0;
        const thisB = new Map<string, number>();
        for (const a of alloc) thisB.set(normId(a.batch), r3((thisB.get(normId(a.batch)) ?? 0) + Number(a.qty)));
        for (const [bt, q] of thisB) {
          const cap = lotB.get(bt); if (cap === undefined) continue;
          const before = taken.get(bt) ?? 0;
          if (before + q > cap + 0.0005) {
            const room = Math.max(0, r3(cap - before));
            const other = Array.from(lotB).filter(([b0, c0]) => b0 !== bt && c0 - (taken.get(b0) ?? 0) > 0.0005).map(([b0, c0]) => `batch ${b0} (${r3(c0 - (taken.get(b0) ?? 0))} left)`);
            throw new HttpError(409, `Batch ${bt} of ${line.so} / ${line.li}: ZINSR Insp. Lot Quantity ${cap}${before > 0.0005 ? `, ${before} already picked` : ''} — this pick takes ${q} from it, ${r3(before + q - cap)} more than the lot${room > 0.0005 ? ` (at most ${room} more)` : ' (the batch is used up)'}. More than the lot would take UR outside it in the SAP transfer.${other.length ? ` The rest is in ${other.join(', ')}.` : ''}`);
          }
        }
      }
    }
    // every ZMMBE row of the line (its storage location decides KFC / PFC on the packing list, not the inspection lot's)
    const match = JSON.stringify({ zmmbe: cand.stock, zinr: zinrUsed, lots: cand.lots.filter((l) => usedLots.has(String(l.lot))), alloc });
    // the last check, right before saving: what is picked of each pallet now (another user may have picked it meanwhile)
    const over = async (exceptReq?: number) => {
      const out: string[] = [];
      for (const pl of Array.from(new Set(picks.map((x) => String(x.pallet))))) {
        const mine = r3(picks.filter((x) => x.pallet === pl).reduce((t, x) => t + Number(x.qty), 0));
        const pp = await palletPicks(env, pl);
        // after saving: only the picks saved before this one count (of two at the same moment the earlier one stays)
        const others = exceptReq ? (await env.DB.prepare('SELECT COALESCE(SUM(qty), 0) q FROM picks WHERE pallet = ? AND cancelled_at IS NULL AND req_id < ?').bind(pl, exceptReq).first<{ q: number }>())!.q : pp.before;
        const base = pp.base ?? Number(picks.find((x) => x.pallet === pl)!.roll_qty);
        if (r3(Number(others) + mine) > base + 1e-6) out.push(`Pallet ${pl}: ${r3(Math.max(0, base - Number(others)))} left, ${mine} asked${pp.picks.some((k) => !exceptReq || k.req < exceptReq) ? ` — picked ${pp.picks.filter((k) => !exceptReq || k.req < exceptReq).map(pickText).join('; ')}` : ''}`);
      }
      return out;
    };
    const pre = await over();
    if (pre.length) throw new HttpError(409, `Picked meanwhile — ${pre.join(' · ')}. Refresh and pick again.`);
    // the pick and its rolls are saved in ONE transaction (all or nothing): a dropped connection never leaves half a pick.
    // Its id is chosen first; another pick taking the same id at the same moment makes the batch fail — then the next id.
    let reqId = 0;
    for (let attempt = 0; ; attempt++) {
      // the next id that was never used (an id of a pick taken back is not given again)
      let next = Number((await env.DB.prepare('SELECT COALESCE(MAX(id), 0) + 1 n FROM pick_req').first<{ n: number }>())?.n ?? 1);
      try { next = Math.max(next, Number((await env.DB.prepare("SELECT seq + 1 n FROM sqlite_sequence WHERE name = 'pick_req'").first<{ n: number }>())?.n ?? 0)); } catch { /* not readable */ }
      reqId = next + attempt;
      for (const x of picks) x.req_id = reqId;
      try {
        await env.DB.batch([
          env.DB.prepare(`INSERT INTO pick_req (id, day, seq, pick_no, week, line, so, li, item, plant, need, qty, rolls, by_user, at, match, kind, closed, short, auto) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .bind(reqId, day, seq, txt(b.pickNo), b.week, lineId, line.so, line.li, line.item, line.plant ?? null, cand.need, total, picks.length, s.u, at, match, kind, closed, short, b.auto ? 1 : 0),
          ...jsonInsert(env, 'picks', ['req_id', 'day', 'week', 'line', 'so', 'li', 'item', 'pallet', 'qty', 'roll_qty', 'partial', 'shade', 'lot', 'insp_lot', 'batch', 'note', 'by_user', 'at', 'korber', 'tn', 'hand'], picks.map((p0) => ({ ...p0, tn: p0.tn ?? null, hand: (p0 as { hand?: number }).hand ?? 0 })), 100),
          // two picks saved at the same moment: the later one is taken back (below), so a pallet is never picked twice
          env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(at, s.u, 'pick',
            `${kind === 'offsite' ? 'Offsite' : 'Normal'} pick ${ordinal(seq)} ${day}: ${line.so} / ${line.li} / ${line.item} — ${picks.length} roll(s), ${total}${short ? ` (closed ${short} short)` : ''}${b.pickNo ? ' · pick no ' + b.pickNo : ''}`),
        ]);
        break;
      } catch (e) {
        if (attempt < 4 && /UNIQUE|PRIMARY KEY|constraint/i.test(String((e as Error)?.message ?? e))) continue;
        throw e;
      }
    }
    const post = await over(reqId);
    if (post.length) {
      await env.DB.batch([env.DB.prepare('DELETE FROM picks WHERE req_id = ?').bind(reqId), env.DB.prepare('DELETE FROM pick_req WHERE id = ?').bind(reqId)]);
      throw new HttpError(409, `Picked by someone else at the same moment — ${post.join(' · ')}. Nothing was saved; refresh and pick again.`);
    }
    let moved: { pallet: string; so: string; li: string; qty: number; id: number }[] = [];
    let movedErr = '';
    if (moves.length) {
      try { moved = await saveMoves({ id: reqId, day, week: b.week, line: lineId, so: line.so, li: line.li, pick_no: txt(b.pickNo) }); }
      catch (e) { movedErr = e instanceof Error ? e.message : 'not saved'; }
    }
    await broadcast(env, { type: 'data', src: 'pick', by: s.u, rows: picks.length + moved.length, weeks: [b.week], items: [line.item], pallets: [...picks.map((p) => p.pallet), ...moves.map((m) => m.pallet)] });
    return json({ ok: true, id: reqId, seq, label: ordinal(seq), day, qty: total, rolls: picks.length, ...(moves.length ? { moved, ...(movedErr ? { movedErr } : {}) } : {}) });
  }

  // GET /api/pick/history?day=yyyy-mm-dd (one day, for the packing list) or ?week= (all picks of a week)
  if (part === 'history' && req.method === 'GET') {
    await requireUser(env, req);
    // the pick history is everyone's: all users by default, ?user= for one user
    const owner = (url.searchParams.get('user') || '').trim().toLowerCase() || null;
    const day = url.searchParams.get('day'), week = url.searchParams.get('week');
    // a day = the picks made that day and every pick of that day's Picks (a Pick picked over two days shows whole)
    const where = (week && !day ? 'week = ?1' : "(day = ?1 OR week GLOB ?1 || '~*')") + ' AND (?2 IS NULL OR by_user = ?2)';
    const arg = day || week || colomboDay();
    const [reqs, rolls, days, hdr] = await env.DB.batch([
      env.DB.prepare(`SELECT * FROM pick_req WHERE ${where} ORDER BY day, by_user, seq`).bind(arg, owner),
      // prior = what was picked from the pallet before this pick (a cut roll's balance picked later is not a new cut) —
      // v198: with what was picked outside the system before it (Korber file of picked pallets)
      env.DB.prepare(`SELECT picks.*, (SELECT COALESCE(SUM(q.qty), 0) FROM picks q WHERE q.pallet = picks.pallet AND q.cancelled_at IS NULL AND q.id < picks.id) + (SELECT COALESCE(SUM(u.qty), 0) FROM pallet_used u WHERE u.pallet = picks.pallet AND u.at < picks.at) prior FROM picks WHERE ${where} ORDER BY req_id, id`).bind(arg, owner),
      env.DB.prepare("SELECT d day, COUNT(*) n, COUNT(*) open FROM (SELECT day d FROM pick_req WHERE ?1 IS NULL OR by_user = ?1 UNION ALL SELECT substr(week, 1, 10) d FROM pick_req WHERE week GLOB '????-??-??~*' AND substr(week, 1, 10) <> day AND (?1 IS NULL OR by_user = ?1)) GROUP BY d ORDER BY d DESC LIMIT 60").bind(owner),
      env.DB.prepare("SELECT v FROM config WHERE k = 'korber_header'"),
    ]);
    const header = (hdr.results[0] as Row | undefined)?.v;
    // KFC / PFC on the packing list = the ZMMBE storage location of the batch: picks saved before every ZMMBE row of the line
    // was kept with the pick get the Pick's ZMMBE rows now
    const envs = new Map<string, Env>();
    const zs = new Map<string, Row[]>();
    for (const r of reqs.results as Row[]) {
      let m: { zmmbe?: Row[] } = {};
      try { m = r.match ? JSON.parse(String(r.match)) : {}; } catch { /* old */ }
      const have = new Set((m.zmmbe || []).map((z) => normId(z.batch)));
      const need = String(((rolls.results as Row[]).filter((x) => x.req_id === r.id).map((x) => x.batch)).join(',')).split(',').map((b) => normId(b)).filter(Boolean);
      if (need.every((b) => have.has(b))) continue;
      const wk = weekPlantRid(r.week, r.plant), key = String(r.line ?? '').split('|').slice(0, 3).join('|');
      const zk = `${wk}#${key}`;
      if (!zs.has(zk)) {
        if (!envs.has(wk)) envs.set(wk, await envFor(env, wk));
        zs.set(zk, (await envs.get(wk)!.DB.prepare("SELECT batch, sloc, ur, plant FROM stock WHERE src = 'zmmbe' AND key = ?").bind(key).all<Row>()).results);
      }
      r.zstock = zs.get(zk);
    }
    // v140: the Shade on the Packing List = ZROLLMGT Shade Grp of the roll (the Pick's ZROLLMGT, else any); without it the
    // shade kept with the pick (ZCOMENT), else ZCOMENT looked up now
    {
      const byWk = new Map<string, string[]>();
      for (const x of rolls.results as Row[]) { const wk = weekPlantRid(x.week, (reqs.results as Row[]).find((r) => r.id === x.req_id)?.plant); const a = byWk.get(wk); if (a) a.push(String(x.pallet)); else byWk.set(wk, [String(x.pallet)]); }
      const zsh = new Map<string, Map<string, { shade: string; qm1: string }>>();
      for (const [wk, pals] of byWk) {
        if (!envs.has(wk)) envs.set(wk, await envFor(env, wk));
        const m1 = await zrollInfo(envs.get(wk)!, pals);
        const rest = pals.filter((p0) => !m1.has(up(p0)));
        if (rest.length && envs.get(wk) !== env) for (const [k0, v0] of await zrollInfo(env, rest)) m1.set(k0, v0);
        zsh.set(wk, m1);
      }
      for (const x of rolls.results as Row[]) {
        const wk = weekPlantRid(x.week, (reqs.results as Row[]).find((r) => r.id === x.req_id)?.plant);
        const z = zsh.get(wk)?.get(up(x.pallet));
        if (z?.shade) x.shade = z.shade;
        // v141: ZROLLMGT QM Comment 1 = the inspection Report Number (on the Packing List of an Offsite pick)
        if (z?.qm1) x.qm1 = z.qm1;
      }
    }
    // a pick saved without a shade (a roll matched straight from ZINR to Korber): the ZCOMENT Shade, for the Packing List.
    // v160: a shade found is kept with the pick (not looked up again on every history read); a roll with none is not
    // looked up again until something changes ("c_drev")
    let drevH = '';
    try { drevH = String((await env.DB.prepare("SELECT v FROM config WHERE k = 'c_drev'").first<{ v: string }>())?.v ?? ''); } catch { /* */ }
    const found: { id: number; shade: string }[] = [];
    for (const x of rolls.results as Row[]) {
      if (x.shade) continue;
      const mk = `${env.DIV || 'active'}|${drevH}|${x.pallet}`;
      if (shadeMiss.has(mk)) continue;
      const wk = weekPlantRid(x.week, (reqs.results as Row[]).find((r) => r.id === x.req_id)?.plant);
      if (!envs.has(wk)) envs.set(wk, await envFor(env, wk));
      const env2 = envs.get(wk)!;
      let kk: { pallet: unknown; item: unknown; lot: unknown; supplier_hu: unknown } = { pallet: x.pallet, item: x.item, lot: x.lot, supplier_hu: null };
      const kr = await env2.DB.prepare('SELECT item, lot, supplier_hu FROM korber WHERE pallet = ?').bind(x.pallet).first<Row>();
      if (kr) kk = { pallet: x.pallet, item: kr.item, lot: kr.lot, supplier_hu: kr.supplier_hu };
      x.shade = (await zcomentShade(env2, kk, String(x.insp_lot ?? '').split(','))) ?? (env2 !== env ? await zcomentShade(env, kk, String(x.insp_lot ?? '').split(',')) : null);
      if (x.shade) found.push({ id: Number(x.id), shade: String(x.shade) });
      else { shadeMiss.add(mk); if (shadeMiss.size > 5000) shadeMiss.clear(); }
    }
    // only picks saved with no shade at all get it (a shade kept already is never changed)
    if (found.length) { try { await env.DB.batch(found.map((f) => env.DB.prepare("UPDATE picks SET shade = ? WHERE id = ? AND COALESCE(shade, '') = ''").bind(f.shade, f.id))); } catch { /* only a speed-up */ } }
    return json({ day, week, owner, requests: reqs.results, picks: rolls.results, days: days.results, korberHeader: header ? JSON.parse(String(header)) : null });
  }

  // DELETE /api/pick/req/:id cancels a whole request; DELETE /api/pick/roll/:id one roll — the rolls become pickable again
  // Reject a picked roll (a problem with it): it leaves the pick and goes to the rejected rolls; the pallet is not picked again.
  // POST /api/pick/reject {pickId, reason} · GET /api/pick/rejects?all=1 · POST /api/pick/replace {rejectId, pallet, qty}
  if (part === 'reject' && req.method === 'POST') {
    const s = await requireUser(env, req, 'editor');
    const b = (await req.json()) as { pickId?: number; reason?: string };
    const reason = txt(b.reason);
    if (!reason) throw new HttpError(400, 'Give the reason the roll is rejected.');
    const r = await env.DB.prepare('SELECT p.*, q.seq, q.by_user AS req_user FROM picks p JOIN pick_req q ON q.id = p.req_id WHERE p.id = ? AND p.cancelled_at IS NULL').bind(Number(b.pickId)).first<Row>();
    if (!r) throw new HttpError(404, 'That roll pick is gone. Refresh.');
    if (!isBoss(s) && r.req_user !== s.u) throw new HttpError(403, `That pick was made by ${r.req_user}.`);
    const at = now();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO pick_reject (pick_id, req_id, day, week, line, so, li, item, pallet, qty, roll_qty, lot, insp_lot, batch, shade, reason, by_user, at, korber)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(r.id, r.req_id, colomboDay(), r.week, r.line, r.so, r.li, r.item, r.pallet, r.qty, r.roll_qty, r.lot, r.insp_lot, r.batch, r.shade, reason, s.u, at, r.korber),
      env.DB.prepare('DELETE FROM picks WHERE id = ?').bind(r.id),
      env.DB.prepare('UPDATE pick_req SET qty = (SELECT COALESCE(SUM(qty), 0) FROM picks WHERE req_id = ?1), rolls = (SELECT COUNT(*) FROM picks WHERE req_id = ?1) WHERE id = ?1').bind(r.req_id),
      env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(at, s.u, 'pick', `Rejected roll ${r.pallet} (${r.qty}) of ${r.so} / ${r.li} / ${r.item} — ${reason}`),
    ]);
    await broadcast(env, { type: 'data', src: 'pick', by: s.u, rows: 1, weeks: [r.week], items: [r.item], pallets: [r.pallet] });
    return json({ ok: true });
  }
  if (part === 'rejects' && req.method === 'GET') {
    await requireUser(env, req);
    const all = url.searchParams.get('all') === '1';
    const rows = (await env.DB.prepare(`SELECT * FROM pick_reject ${all ? '' : 'WHERE replaced_by IS NULL'} ORDER BY id DESC LIMIT 300`).all<Row>()).results;
    for (const x of rows) x.plan = periodLabel(x.week);
    return json({ rejects: rows });
  }
  if (part === 'replace' && req.method === 'POST') {
    const s = await requireUser(env, req, 'editor');
    const b = (await req.json()) as { rejectId?: number; pallet?: string; qty?: number };
    { const why = manualBlockWhy(await getSettings(env), s); if (why) throw new HttpError(423, why); }
    const rj = await env.DB.prepare('SELECT * FROM pick_reject WHERE id = ?').bind(Number(b.rejectId)).first<Row>();
    if (!rj) throw new HttpError(404, 'That rejected roll is gone. Refresh.');
    if (rj.replaced_by) throw new HttpError(409, `Already replaced by ${rj.replaced_by}.`);
    const reqRow = await env.DB.prepare('SELECT * FROM pick_req WHERE id = ?').bind(rj.req_id).first<Row>();
    if (!reqRow) throw new HttpError(404, 'The pick of that roll was cancelled.');
    // a Korber roll of the same Material (Item Number), Pick Id 0, not rejected, not picked in full (master history)
    const senv = await envFor(env, weekPlantRid(rj.week, reqRow.plant));
    const pallet = up(b.pallet);
    const k = await senv.DB.prepare('SELECT * FROM korber WHERE pallet = ?').bind(pallet).first<Row>();
    if (!k) throw new HttpError(404, `Pallet ${pallet} is not in this Pick's Korber Inventory.`);
    if (normId(k.item) !== normId(rj.item)) throw new HttpError(400, `Pallet ${pallet} is item ${k.item}, not ${rj.item}.`);
    if (String(k.pick_id ?? '0') !== '0' && String(k.pick_id ?? '') !== '') throw new HttpError(409, `Pallet ${pallet} is on Korber Pick Id ${k.pick_id}.`);
    { const lw = locBlocker(await getSettings(env))(k); if (lw) throw new HttpError(409, `Pallet ${pallet} cannot be picked — ${lw}.`); }
    if (await env.DB.prepare('SELECT 1 FROM pick_reject WHERE pallet = ?').bind(pallet).first()) throw new HttpError(409, `Pallet ${pallet} was rejected itself.`);
    { const why = await (await makeGate(senv)).check(pallet, null, false); if (why) throw new HttpError(409, `Pallet ${pallet} cannot be picked — ${why}.`); }
    // the replacement must be of the same SO line's batch (the rejected roll's, or a ZMMBE batch of the line with UR)
    {
      const lkey = String(reqRow.line ?? '').split('|').slice(0, 3).join('|');
      const okB = new Set([...String(rj.batch ?? '').split(','), ...(await senv.DB.prepare("SELECT batch FROM stock WHERE src = 'zmmbe' AND key = ? AND ur > 0").bind(lkey).all<Row>()).results.map((z) => String(z.batch ?? ''))].map((x) => normId(x)).filter(Boolean));
      const g2 = await makeGate(senv);
      const zbs = g2.loaded ? await g2.batchesOf(pallet) : [];
      const zcB = (await senv.DB.prepare('SELECT DISTINCT batch FROM zcoment WHERE barcode = ?').bind(pallet).all<Row>()).results.map((z) => normId(z.batch)).filter(Boolean);
      const known = Array.from(new Set([...zbs, ...zcB].filter(Boolean)));
      if (okB.size && known.length && !known.some((bt) => okB.has(bt))) throw new HttpError(409, `Pallet ${pallet} is batch ${known.join(' / ')} — not the batch of ${rj.so} / ${rj.li} (${Array.from(okB).join(', ')}).`);
    }
    const pp = await palletPicks(env, pallet);
    const base = pp.base ?? Number(k.qty);
    const avail = Math.max(0, r3(base - pp.before));
    if (avail <= 1e-9) throw new HttpError(409, `Pallet ${pallet} is already picked in full — ${pp.picks.map(pickText).join('; ')}.`);
    const q = r3(Math.min(Number(b.qty) > 0 ? Number(b.qty) : Number(rj.qty), avail));
    const at = now();
    const shade = await zcomentShade(senv, { pallet, item: k.item, lot: k.lot, supplier_hu: k.supplier_hu }, String(rj.insp_lot ?? '').split(','));
    const row = { req_id: rj.req_id, day: colomboDay(), week: rj.week, line: rj.line, so: rj.so, li: rj.li, item: rj.item, pallet, qty: q, roll_qty: pp.full ?? base,
      partial: q < avail - 1e-6 || pp.before > 0 ? 1 : 0, shade, lot: k.lot, insp_lot: rj.insp_lot, batch: rj.batch,
      note: `Replacement for rejected ${rj.pallet} (${rj.reason}) — assigned by ${s.u}`, by_user: s.u, at, korber: k.raw, hand: 1 };
    { const hw = (await handWhy(senv, [pallet])).get(up(pallet)); if (hw) throw new HttpError(409, `Pallet ${pallet} cannot be picked — ${hw}.`); }
    await env.DB.batch([
      ...jsonInsert(env, 'picks', Object.keys(row), [row as Row]),
      env.DB.prepare('UPDATE pick_req SET qty = (SELECT COALESCE(SUM(qty), 0) FROM picks WHERE req_id = ?1), rolls = (SELECT COUNT(*) FROM picks WHERE req_id = ?1) WHERE id = ?1').bind(rj.req_id),
      env.DB.prepare('UPDATE pick_reject SET replaced_by = ?, replaced_qty = ?, replaced_user = ?, replaced_at = ? WHERE id = ?').bind(pallet, q, s.u, at, rj.id),
      env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(at, s.u, 'pick', `Replaced rejected ${rj.pallet} with ${pallet} (${q}) on ${rj.so} / ${rj.li}`),
    ]);
    // the same last check as a pick: two at the same moment
    const after = await palletPicks(env, pallet);
    if (after.before > (after.base ?? base) + 1e-6) {
      await env.DB.batch([env.DB.prepare('DELETE FROM picks WHERE req_id = ? AND pallet = ? AND at = ?').bind(rj.req_id, pallet, at),
        env.DB.prepare('UPDATE pick_reject SET replaced_by = NULL, replaced_qty = NULL, replaced_user = NULL, replaced_at = NULL WHERE id = ?').bind(rj.id),
        env.DB.prepare('UPDATE pick_req SET qty = (SELECT COALESCE(SUM(qty), 0) FROM picks WHERE req_id = ?1), rolls = (SELECT COUNT(*) FROM picks WHERE req_id = ?1) WHERE id = ?1').bind(rj.req_id)]);
      throw new HttpError(409, `Pallet ${pallet} was picked by someone else at the same moment. Choose another.`);
    }
    await broadcast(env, { type: 'data', src: 'pick', by: s.u, rows: 1, weeks: [rj.week] });
    return json({ ok: true, qty: q });
  }

  // GET /api/pick/search?q= — the whole pick history (all days, all users): any value (pallet, SO, item, lot, batch, pick no, shade, user, plan…)
  if (part === 'search' && req.method === 'GET') {
    await requireUser(env, req);
    const q = (url.searchParams.get('q') || '').trim();
    if (q.length < 2) return json({ rows: [] });
    const like = `%${q.toUpperCase()}%`;
    const rows = (await env.DB.prepare(`SELECT p.id, p.day, p.week, p.so, p.li, p.item, p.pallet, p.qty, p.roll_qty, p.partial, p.shade, p.lot, p.insp_lot, p.batch, p.note, p.by_user, p.at,
        r.seq, r.pick_no, r.kind, json_extract(p.korber, '$') AS k
      FROM picks p JOIN pick_req r ON r.id = p.req_id
      WHERE p.cancelled_at IS NULL AND (upper(p.pallet) LIKE ?1 OR upper(p.so) LIKE ?1 OR upper(p.item) LIKE ?1 OR upper(COALESCE(p.lot, '')) LIKE ?1 OR upper(COALESCE(p.batch, '')) LIKE ?1
        OR upper(COALESCE(p.insp_lot, '')) LIKE ?1 OR upper(COALESCE(r.pick_no, '')) LIKE ?1 OR upper(COALESCE(p.shade, '')) LIKE ?1 OR upper(p.by_user) LIKE ?1 OR upper(p.week) LIKE ?1
        OR p.day LIKE ?1 OR upper(COALESCE(p.note, '')) LIKE ?1 OR upper(COALESCE(p.korber, '')) LIKE ?1)
      ORDER BY p.id DESC LIMIT 300`).bind(like).all<Row>()).results;
    const rejects = (await env.DB.prepare(`SELECT * FROM pick_reject WHERE upper(pallet) LIKE ?1 OR upper(so) LIKE ?1 OR upper(item) LIKE ?1 OR upper(COALESCE(reason, '')) LIKE ?1 OR upper(COALESCE(replaced_by, '')) LIKE ?1 ORDER BY id DESC LIMIT 100`).bind(like).all<Row>()).results;
    for (const x of rows) { x.plan = periodLabel(x.week); delete x.k; }
    for (const x of rejects) x.plan = periodLabel(x.week);
    return json({ rows, rejects });
  }

  // GET /api/pick/cutrolls?rid= — the cut rolls on the shelf: pallets picked in part (master history), their balance, and
  // whether the Pick's Korber still has them
  if (part === 'cutrolls' && req.method === 'GET') {
    await requireUser(env, req);
    const rid = scopeRid(url.searchParams.get('rid'));
    const kenv = await envFor(env, rid);
    const rows = (await env.DB.prepare(`SELECT pallet, MAX(item) item, MAX(roll_qty) base, ROUND(SUM(qty), 3) picked, COUNT(*) picks, MAX(at) last_at, MAX(day) last_day,
        GROUP_CONCAT(DISTINCT so || '/' || li) lines FROM picks WHERE cancelled_at IS NULL GROUP BY pallet HAVING SUM(qty) < MAX(roll_qty) - 0.0005 ORDER BY MAX(at) DESC LIMIT 1000`).all<Row>()).results;
    const out: Row[] = [];
    for (const r of rows) {
      const k = await kenv.DB.prepare('SELECT location, lot, qty, pick_id FROM korber WHERE pallet = ?').bind(r.pallet).first<Row>();
      out.push({ ...r, balance: r3(Number(r.base) - Number(r.picked)), location: k?.location ?? null, lot: k?.lot ?? null, in_korber: !!k, pick_id: k?.pick_id ?? null });
    }
    return json({ rid, rows: out, total: r3(out.reduce((t, x) => t + Number(x.balance), 0)) });
  }

  // A Korber pallet's own history (every pick of it, every day / Pick / user, and its rejects):
  // GET /api/pick/pallet?p=PALLET · DELETE /api/pick/pallet?p=PALLET (Admin / Head) — the pallet is pickable in full again
  if (part === 'pallet') {
    const pal = up(url.searchParams.get('p'));
    if (!pal) throw new HttpError(400, 'Scan or type a Korber pallet.');
    if (req.method === 'GET') {
      await requireUser(env, req);
      const [pk, rj, kb, us] = await env.DB.batch([
        env.DB.prepare(`SELECT p.id, p.req_id, p.day, p.week, p.so, p.li, p.item, p.qty, p.roll_qty, p.partial, p.shade, p.batch, p.note, p.by_user, p.at, q.seq, q.pick_no, q.kind, q.auto
          FROM picks p LEFT JOIN pick_req q ON q.id = p.req_id WHERE p.pallet = ? AND p.cancelled_at IS NULL ORDER BY p.at`).bind(pal),
        env.DB.prepare('SELECT id, day, week, so, li, qty, reason, by_user, at, replaced_by FROM pick_reject WHERE pallet = ? ORDER BY id').bind(pal),
        env.DB.prepare('SELECT pallet, item, lot, qty, location, rid FROM korber WHERE pallet = ? ORDER BY rid DESC LIMIT 1').bind(pal),
        // v196: picked outside the system (Korber file of picked pallets)
        env.DB.prepare('SELECT qty, file_name, by_user, at, batch FROM pallet_used WHERE pallet = ? ORDER BY id').bind(pal),
      ]);
      const used = us.results as Row[];
      const rows: Row[] = (pk.results as Row[]).map((x) => ({ ...x, plan: periodLabel(x.week) }));
      const k = (kb.results as Row[])[0] ?? null;
      const picked = r3(rows.reduce((t, x) => t + Number(x.qty), 0));
      const base = rows.length ? Number(rows[0].roll_qty ?? k?.qty ?? 0) : Number(k?.qty ?? 0);
      // v185: less in the Korber Inventory than the history leaves: the Korber QTY
      const pp = rows.length || used.length ? await palletPicks(env, pal) : null;
      const left = pp && pp.base !== null ? Math.max(0, r3(pp.base - pp.before)) : Math.max(0, r3(base - picked));
      const usedQty = r3(used.reduce((t, x) => t + Number(x.qty || 0), 0));
      return json({ pallet: pal, korber: k, picks: rows, rejects: (rj.results as Row[]).map((x) => ({ ...x, plan: periodLabel(x.week) })), picked, base, left, ...(used.length ? { used, usedQty } : {}), ...(pp?.korberLow ? { korberLow: pp.korberLow, note: lowText(pp.korberLow) } : {}) });
    }
    if (req.method === 'DELETE') {
      const s = await requireUser(env, req, 'editor');
      if (!isBoss(s)) throw new HttpError(403, 'Only Admin or Head can delete a pallet\'s history.');
      const pk = (await env.DB.prepare('SELECT id, req_id, day, by_user, week, qty FROM picks WHERE pallet = ?').bind(pal).all<Row>()).results;
      const nr = Number((await env.DB.prepare('SELECT COUNT(*) n FROM pick_reject WHERE pallet = ?').bind(pal).first<{ n: number }>())?.n ?? 0);
      if (!pk.length && !nr) throw new HttpError(404, `Pallet ${pal} has no pick history.`);
      const reqs = Array.from(new Set(pk.map((x) => Number(x.req_id))));
      const who = Array.from(new Map(pk.map((x) => [`${x.day}|${x.by_user}`, x])).values());
      await env.DB.batch([
        env.DB.prepare('DELETE FROM picks WHERE pallet = ?').bind(pal),
        env.DB.prepare('DELETE FROM pick_reject WHERE pallet = ?').bind(pal),
        // its picks: their QTY / rolls again; a pick with no roll left goes
        ...reqs.map((id) => env.DB.prepare('UPDATE pick_req SET qty = (SELECT COALESCE(SUM(qty), 0) FROM picks WHERE req_id = ?1), rolls = (SELECT COUNT(*) FROM picks WHERE req_id = ?1) WHERE id = ?1').bind(id)),
        ...reqs.map((id) => env.DB.prepare('DELETE FROM pick_req WHERE id = ? AND NOT EXISTS (SELECT 1 FROM picks WHERE req_id = pick_req.id)').bind(id)),
        ...who.map((x) => env.DB.prepare(`UPDATE pick_req SET seq = (SELECT COUNT(*) FROM pick_req y WHERE y.day = pick_req.day AND y.by_user = pick_req.by_user AND y.id <= pick_req.id) WHERE day = ?1 AND by_user = ?2`).bind(x.day, x.by_user)),
        env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'pick', `Deleted the history of pallet ${pal}: ${pk.length} pick${pk.length === 1 ? '' : 's'} (${r3(pk.reduce((t, x) => t + Number(x.qty), 0))})${nr ? `, ${nr} reject${nr === 1 ? '' : 's'}` : ''}`),
      ]);
      await broadcast(env, { type: 'data', src: 'pick', by: s.u, rows: 0, weeks: Array.from(new Set(pk.map((x) => String(x.week)))) });
      return json({ ok: true, picks: pk.length, rejects: nr });
    }
  }

  if ((part === 'req' || part === 'roll') && req.method === 'DELETE') {
    const s = await requireUser(env, req, 'editor');
    const id = Number(p.split('/')[4]);
    if (!Number.isInteger(id)) throw new HttpError(400, 'Unknown pick.');
    const at = now();
    // cancelling removes the pick from the history (the rolls become pickable again); the day's 1st, 2nd … are numbered again
    const renumber = (d: unknown, u: unknown) => env.DB.prepare(`UPDATE pick_req SET seq = (SELECT COUNT(*) FROM pick_req x WHERE x.day = pick_req.day AND x.by_user = pick_req.by_user AND x.id <= pick_req.id)
      WHERE day = ?1 AND by_user = ?2`).bind(d, u);
    const mine = (owner: unknown) => { if (!isBoss(s) && owner !== s.u) throw new HttpError(403, `That pick was made by ${owner}.`); };
    if (part === 'req') {
      const r = await env.DB.prepare('SELECT * FROM pick_req WHERE id = ?').bind(id).first<Row>();
      if (!r) throw new HttpError(404, 'That pick is gone.');
      mine(r.by_user);
      const rpals = (await env.DB.prepare('SELECT DISTINCT pallet FROM picks WHERE req_id = ?').bind(id).all<{ pallet: string }>()).results.map((x) => x.pallet);
      await env.DB.batch([
        env.DB.prepare('DELETE FROM picks WHERE req_id = ?').bind(id),
        env.DB.prepare('DELETE FROM pick_req WHERE id = ?').bind(id),
        renumber(r.day, r.by_user),
        env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(at, s.u, 'pick', `Deleted pick ${ordinal(Number(r.seq))} ${r.day} of ${r.by_user}: ${r.so} / ${r.li} — ${r.rolls} roll(s), ${r.qty}`),
      ]);
      await broadcast(env, { type: 'data', src: 'pick', by: s.u, rows: 0, weeks: [r.week], items: [r.item], pallets: rpals });
    } else {
      const r = await env.DB.prepare('SELECT p.*, q.day AS req_day FROM picks p JOIN pick_req q ON q.id = p.req_id WHERE p.id = ?').bind(id).first<Row>();
      if (!r) throw new HttpError(404, 'That roll pick is gone.');
      mine(r.by_user);
      await env.DB.batch([
        env.DB.prepare('DELETE FROM picks WHERE id = ?').bind(id),
        env.DB.prepare(`UPDATE pick_req SET qty = (SELECT COALESCE(SUM(qty), 0) FROM picks WHERE req_id = ?1), rolls = (SELECT COUNT(*) FROM picks WHERE req_id = ?1) WHERE id = ?1`).bind(r.req_id),
        // the last roll gone: the whole pick goes
        env.DB.prepare('DELETE FROM pick_req WHERE id = ? AND NOT EXISTS (SELECT 1 FROM picks WHERE req_id = pick_req.id)').bind(r.req_id),
        renumber(r.req_day, r.by_user),
        env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(at, s.u, 'pick', `Removed roll ${r.pallet} (${r.qty}) from a pick of ${r.by_user} (${r.so} / ${r.li})`),
      ]);
      await broadcast(env, { type: 'data', src: 'pick', by: s.u, rows: 0, weeks: [r.week], items: [r.item], pallets: [r.pallet] });
    }
    return json({ ok: true });
  }
  throw new HttpError(404, 'Not found.');
}

/** 1 → 1st, 2 → 2nd, 11 → 11th, 23 → 23rd */
const ordinal = (n: number) => { const v = n % 100, sfx = ['th', 'st', 'nd', 'rd']; return n + (sfx[(v - 20) % 10] || sfx[v] || sfx[0]); };

/**
 * The roll number inside a pallet or barcode, so the same roll is found under another pallet name:
 * CP000008089565, COMPCP000008089565, RCP000008089565A, ACP000008089565, CP8089565-TL06 → "8089565".
 */
function palletCore(v: unknown): string | null {
  const s = up(v).replace(/\s+/g, '');
  const m = s.match(/[CH]P(\d{6,})/);
  if (m) return m[1].replace(/^0+/, '') || null;
  const d = s.replace(/\.\d+$/, '').replace(/\D/g, '').replace(/^0+/, '');
  return d.length >= 6 ? d : null;
}
/**
 * The Korber roll for a shade-report Barcode Number, trying as hard as possible:
 * 1. the Pallet itself; 2. a pallet with the same roll number (re-labelled: COMP…, R…, A…, …-TL06), same item.
 * When several pallets carry that number, the one agreeing on Lot, Supplier Hu, Invoice and Po (and still available) wins;
 * a tie between different pallets is not guessed.
 */
async function korberForBarcode(env: Env, sh: Row, lot: Row): Promise<{ k: Row | null; via: string | null; ambiguous: string[]; byHu?: boolean }> {
  const bc = up(sh.barcode);
  const exact = await env.DB.prepare('SELECT * FROM korber WHERE pallet = ?').bind(bc).first<Row>();
  const core = palletCore(bc);
  const same = core ? (await env.DB.prepare('SELECT * FROM korber WHERE pcore = ? LIMIT 12').bind(core).all<Row>()).results : [];
  const list = [...(exact ? [exact] : []), ...same.filter((x) => !exact || x.pallet !== exact.pallet)];
  // not under the barcode (another label, e.g. C000004250668 → HP000001361442): the one Korber roll of the item with
  // Supplier Hu = Vendor Roll No and Lot Number = Vendor Batch (Invoice / Po not different)
  const byHu = async () => {
    if (!sh.roll_no || !sh.vendor_batch) return null;
    const hs = (await env.DB.prepare('SELECT * FROM korber WHERE item = ? AND supplier_hu = ? AND upper(lot) = ? LIMIT 5').bind(normId(sh.material), up(sh.roll_no), up(sh.vendor_batch)).all<Row>()).results;
    const ok: Row[] = [];
    for (const h of hs) {
      if (lot.invoice && h.invoice && up(h.invoice) !== up(lot.invoice)) continue;
      // Item + Lot + Supplier Hu + the same Invoice is the roll even when Korber's Po differs (a pallet labelled with another PO of the invoice)
      if (lot.po) { const kp = await korberPo(env, h); if (kp && !poMatch(kp, lot) && !(lot.invoice && h.invoice && up(h.invoice) === up(lot.invoice))) continue; }
      // a pallet that is the barcode of another shade-report roll belongs to that roll
      if (await env.DB.prepare("SELECT 1 FROM zcoment WHERE barcode = ?1 AND upper(COALESCE(roll_no, '')) <> ?2 LIMIT 1").bind(up(h.pallet), up(sh.roll_no)).first()) continue;
      ok.push(h);
    }
    return ok.length === 1 ? ok[0] : null;
  };
  if (!list.length) { const h = await byHu(); return h ? { k: h, via: String(h.pallet), ambiguous: [], byHu: true } : { k: null, via: null, ambiguous: [] }; }
  const scored: { k: Row; score: number }[] = [];
  for (const k of list) {
    if (normId(k.item) !== normId(sh.material) && k !== exact) continue; // another item with the same number: not this roll
    const ph = (await env.DB.prepare('SELECT COALESCE(SUM(qty), 0) q, MIN(roll_qty) base FROM picks WHERE pallet = ? AND cancelled_at IS NULL').bind(k.pallet).first<{ q: number; base: number | null }>())!;
    const left = Number(ph.base ?? k.qty) - Number(ph.q);
    let score = 0;
    if (k === exact) score += 1;
    if (sh.vendor_batch && up(k.lot) === up(sh.vendor_batch)) score += 20;
    if (sh.roll_no && up(k.supplier_hu) === up(sh.roll_no)) score += 20;
    if (lot.invoice && up(k.invoice) === up(lot.invoice)) score += 10;
    if (lot.po && poMatch(await korberPo(env, k), lot)) score += 10;
    if (left > 1e-9) score += 5;
    if (/avail/i.test(String(k.status ?? ''))) score += 2;
    scored.push({ k, score });
  }
  if (!scored.length) return { k: exact, via: null, ambiguous: [] };
  scored.sort((a, b) => b.score - a.score);
  if (scored.length > 1 && scored[0].score === scored[1].score && scored[0].k !== exact) {
    const h = await byHu();
    if (h) return { k: h, via: String(h.pallet), ambiguous: [], byHu: true };
    return { k: null, via: null, ambiguous: scored.filter((x) => x.score === scored[0].score).map((x) => String(x.k.pallet)) };
  }
  const k = scored[0].k;
  return { k, via: up(k.pallet) === bc ? null : String(k.pallet), ambiguous: [] };
}

/** Korber item: the Display Item Number (1000240167), else the Item Number without the client code (MASKRE-1000240167). */
function korberItem(display: unknown, item: unknown): string {
  const d = normId(display);
  if (d) return d;
  return normId(up(item).replace(/^[A-Z]{2,10}-(?=[A-Z0-9])/, ''));
}

/**
 * The ZCOMENT Shade of a Korber roll: the Shade Report roll whose Barcode Number is the pallet, else the one of the same item
 * with Vendor Batch = Lot Number and Vendor Roll No = Supplier Hu (preferring this line's inspection lots).
 */
/** v140: ZROLLMGT Shade Grp of each roll (its Barcode Number, else the same roll number written another way) */
async function zrollShades(env: Env, pallets: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const [k, v] of await zrollInfo(env, pallets)) if (v.shade) out.set(k, v.shade);
  return out;
}
/** v141: ZROLLMGT Shade Grp and QM Comment 1 (the inspection Report Number) of each roll — by Barcode Number, else roll number */
async function zrollInfo(env: Env, pallets: string[]): Promise<Map<string, { shade: string; qm1: string }>> {
  const out = new Map<string, { shade: string; qm1: string }>();
  const ps = Array.from(new Set(pallets.map(up).filter(Boolean)));
  if (!ps.length) return out;
  const pick = (raw: unknown, re: RegExp) => { try { const o = JSON.parse(String(raw ?? '{}')) as Record<string, unknown>; const key = Object.keys(o).find((x) => re.test(x.trim())); return key ? String(o[key] ?? '').trim() : ''; } catch { return ''; } };
  const infoOf = (raw: unknown) => ({ shade: pick(raw, /^shade\s*(grp|group)?$/i), qm1: pick(raw, /^qm\s*comment\s*1$/i) });
  const has = (v: { shade: string; qm1: string }) => !!(v.shade || v.qm1);
  for (let i = 0; i < ps.length; i += 200) {
    const part = ps.slice(i, i + 200);
    const rows = (await env.DB.prepare('SELECT barcode, raw, qty FROM zroll WHERE barcode IN (SELECT value FROM json_each(?)) ORDER BY COALESCE(qty, 0) DESC').bind(JSON.stringify(part)).all<Row>()).results;
    for (const z of rows) { const v = infoOf(z.raw); if (has(v) && !out.has(up(z.barcode))) out.set(up(z.barcode), v); }
    const left = part.filter((p) => !out.has(p));
    const cores = new Map(left.map((p) => [palletCore(p), p]).filter(([c]) => !!c) as [string, string][]);
    if (cores.size) for (const z of (await env.DB.prepare('SELECT pcore, raw, qty FROM zroll WHERE pcore IN (SELECT value FROM json_each(?)) ORDER BY COALESCE(qty, 0) DESC').bind(JSON.stringify(Array.from(cores.keys()))).all<Row>()).results) {
      const p = cores.get(String(z.pcore)); const v = infoOf(z.raw);
      if (p && has(v) && !out.has(p)) out.set(p, v);
    }
  }
  return out;
}
/** v160: rolls with no shade anywhere, by system + c_drev + pallet (looked up again after any change) */
const shadeMiss = new Set<string>();
async function zcomentShade(env: Env, k: { pallet: unknown; item: unknown; lot: unknown; supplier_hu: unknown }, lots: string[] = []): Promise<string | null> {
  // 1. ZCOMENT VIEW: the roll's Barcode Number = Korber Pallet
  const byBc = await env.DB.prepare("SELECT shade FROM zcoment WHERE barcode = ? AND COALESCE(shade, '') <> '' LIMIT 1").bind(up(k.pallet)).first<{ shade: string }>();
  if (byBc) return byBc.shade;
  // 2. (v139) the same roll with its barcode written another way (CP… / COMPCP… / HP…): the same roll number
  const core = palletCore(k.pallet);
  if (core) {
    // v160: only the rolls of the same Material (its index) — a barcode LIKE '%…' over the whole ZCOMENT VIEW read millions of rows
    const rs = !normId(k.item) ? [] : (await env.DB.prepare("SELECT barcode, lot, shade FROM zcoment WHERE material = ? AND barcode LIKE ? AND COALESCE(shade, '') <> '' LIMIT 20").bind(normId(k.item), '%' + core).all<{ barcode: string; lot: string; shade: string }>()).results.filter((r) => palletCore(r.barcode) === core);
    const mine = rs.find((r) => lots.includes(String(r.lot))) ?? (new Set(rs.map((r) => r.shade)).size === 1 ? rs[0] : undefined);
    if (mine) return mine.shade;
  }
  // 3. Item + Lot Number (= Vendor Batch) + Supplier HU (= Vendor Roll No) — the roll number compared without spaces / leading 0s
  if (k.supplier_hu && k.lot) {
    const hu = (v: unknown) => up(v).replace(/[^A-Z0-9]/g, '').replace(/^0+(?=\d)/, '');
    const rows = (await env.DB.prepare("SELECT lot, shade, roll_no FROM zcoment WHERE material = ?1 AND upper(vendor_batch) = ?2 AND COALESCE(shade, '') <> ''")
      .bind(normId(k.item), up(k.lot)).all<{ lot: string; shade: string; roll_no: string }>()).results.filter((r) => hu(r.roll_no) === hu(k.supplier_hu));
    if (rows.length) {
      const mine = rows.find((r) => lots.includes(String(r.lot)));
      if (mine) return mine.shade;
      if (new Set(rows.map((r) => r.shade)).size === 1) return rows[0].shade; // one answer only
    }
  }
  // 4. (v139) no Shade Report in ZCOMENT for the roll: ZROLLMGT's Shade Grp of the roll
  const zr = (await env.DB.prepare('SELECT raw FROM zroll WHERE barcode = ? OR (pcore IS NOT NULL AND pcore = ?) ORDER BY (barcode = ?) DESC, COALESCE(qty, 0) DESC LIMIT 3').bind(up(k.pallet), core ?? '', up(k.pallet)).all<{ raw: string | null }>()).results;
  for (const z of zr) {
    try { const o = JSON.parse(String(z.raw ?? '{}')) as Record<string, unknown>; const key = Object.keys(o).find((x) => /^shade\s*(grp|group)?$/i.test(x.trim())); const v = key ? String(o[key] ?? '').trim() : ''; if (v) return v; } catch { /* no raw */ }
  }
  return null;
}

/** Korber Po Number (older uploads have it only in the raw row). */
const poIxBy = new Map<string, number>();
const hdrAt = new Map<string, number>(); // v156: the Korber header positions are read again every 5 minutes (a new Korber upload may move columns)
async function korberPo(env: Env, k: Row): Promise<string | null> {
  if (k.po) return String(k.po);
  const dk = env.DIV || 'active';
  if (Date.now() - (hdrAt.get('po|' + dk) ?? 0) > 5 * 60e3) { poIxBy.delete(dk); hdrAt.set('po|' + dk, Date.now()); }
  let poIx = poIxBy.get(dk);
  if (poIx === undefined) {
    const h = (await env.DB.prepare("SELECT v FROM config WHERE k = 'korber_header'").first<{ v: string }>())?.v;
    poIx = h ? (JSON.parse(h) as unknown[]).map(hnorm).indexOf('ponumber') : -1;
    if (h) poIxBy.set(dk, poIx); // v156: no Korber uploaded yet (a new system): asked again next time
  }
  if (poIx < 0 || !k.raw) return null;
  try { const v = (JSON.parse(String(k.raw)) as unknown[])[poIx]; return v === null || v === undefined || v === '' ? null : up(v); } catch { return null; }
}
/** ZINR Purchasing Document (E452921028) = Korber Po Number, which carries the client code in front (MASKRE-E452921028). */
/**
 * One PO in one form: without the client code (MASKRE-), without a split suffix (-A / -B), and SAP's 450xxxxxxx written as
 * E45xxxxxxx (ZINR E452870424 = Korber MASKRE-4502870424).
 */
function poCanon(v: unknown): string {
  let t = up(v).replace(/^[A-Z]{2,10}-(?=[A-Z0-9])/, '').replace(/-[A-Z]$/, '');
  const m = t.match(/^450(\d{7})$/);
  if (m) t = 'E45' + m[1];
  return normId(t);
}
function poMatch(kpo: string | null, lot: Row): boolean {
  const z = up(lot.po);
  if (!z || !kpo) return false;
  const k = up(kpo);
  return k === z || k.endsWith('-' + z) || normId(k) === normId(z) || poCanon(k) === poCanon(z);
}
/**
 * How well a Korber roll fits the SO line by its SAP data (manual selection): the line's ZMMBE batches (UR), its ZINSR lots
 * (Vendor Batch, Vendor Invoice, Purchasing Document), ZCOMENT VIEW (lot, Vendor Roll No, shade) and ZROLLMGT (System Batch,
 * bin, status, SO / LI). Each roll gets a score and the fields that match / do not — shown small under the roll.
 */
type SapFit = { score: number; hits: string[]; miss: string[]; shade?: string | null };
async function sapLineCtx(env: Env, key: string) {
  const [so, li, item] = key.split('|');
  const plantLocs = new Set(((await getSettings(env)).plantSlocs || []).map((x) => up(normId(x))));
  const st = (await env.DB.prepare("SELECT batch, sloc, ur FROM stock WHERE src = 'zmmbe' AND key = ?").bind(key).all<Row>()).results.filter((x) => !plantLocs.has(up(normId(x.sloc))) && Number(x.ur) > 0);
  const batches = new Set(st.map((x) => normId(x.batch)));
  const lots = (await env.DB.prepare('SELECT lot, batch, vendor_batch, invoice, po, qty FROM zinr WHERE so = ? AND li = ? AND material = ?').bind(so, li, item).all<Row>()).results
    .filter((l) => !batches.size || batches.has(normId(l.batch)));
  const lotIds = lots.map((l) => String(l.lot));
  const zvb = lotIds.length ? (await env.DB.prepare('SELECT DISTINCT vendor_batch FROM zcoment WHERE lot IN (SELECT value FROM json_each(?))').bind(JSON.stringify(lotIds)).all<Row>()).results.map((x) => up(x.vendor_batch)) : [];
  return { so: normId(so), li: normId(li), item: normId(item), batches, lots, lotIds: new Set(lotIds),
    vbs: new Set([...lots.map((l) => up(l.vendor_batch)), ...zvb].filter(Boolean)), invs: new Set(lots.map((l) => invRoot(l.invoice)).filter(Boolean)) };
}
async function sapFit(env: Env, ctx: Awaited<ReturnType<typeof sapLineCtx>>, pallets: string[]): Promise<Map<string, SapFit>> {
  const out = new Map<string, SapFit>();
  const ps = Array.from(new Set(pallets.map(up).filter(Boolean)));
  if (!ps.length) return out;
  const J = JSON.stringify(ps);
  const ks = new Map((await env.DB.prepare('SELECT * FROM korber WHERE pallet IN (SELECT value FROM json_each(?))').bind(J).all<Row>()).results.map((k) => [up(k.pallet), k]));
  const zcs = (await env.DB.prepare('SELECT /*exact*/ barcode, lot, batch, vendor_batch, roll_no, shade FROM zcoment WHERE barcode IN (SELECT value FROM json_each(?))').bind(J).all<Row>()).results;
  const zrs = (await env.DB.prepare('SELECT barcode, batch, bin, status, so, li FROM zroll WHERE barcode IN (SELECT value FROM json_each(?))').bind(J).all<Row>()).results;
  const st = await getSettings(env);
  const rule = binRule(st), bin = rule.mode === 'only' ? rule.only : 'Bin';
  for (const p of ps) {
    const k = ks.get(p); if (!k) continue;
    const zc = zcs.filter((z) => up(z.barcode) === p), zr = zrs.filter((z) => up(z.barcode) === p);
    const hits: string[] = [], miss: string[] = []; let score = 0;
    const add = (ok: boolean | null, w: number, hit: string, no: string) => { if (ok === null) return; if (ok) { score += w; hits.push(hit); } else { score -= Math.round(w / 2); miss.push(no); } };
    add(normId(k.item) === ctx.item, 40, 'Item', `Item ${k.item}`);
    const rb = Array.from(new Set([...zr.map((z) => normId(z.batch)), ...zc.map((z) => normId(z.batch))].filter(Boolean)));
    add(rb.length ? rb.some((b) => ctx.batches.has(b)) : null, 30, `Batch ${rb.find((b) => ctx.batches.has(b)) ?? ''}`, `Batch ${rb.join('/')} ≠ ZMMBE`);
    const zl = zc.map((z) => String(z.lot)).find((l) => ctx.lotIds.has(l));
    add(zc.length ? !!zl : null, 25, `ZINSR lot ${zl}`, 'ZCOMENT lot of another SO line');
    add(ctx.vbs.size ? ctx.vbs.has(up(k.lot)) : null, 15, `Vendor Batch ${k.lot}`, `Lot ${k.lot ?? '–'} ≠ Vendor Batch`);
    add(ctx.invs.size && k.invoice ? ctx.invs.has(invRoot(k.invoice)) : null, 10, 'Invoice', `Invoice ${k.invoice}`);
    const kpo = await korberPo(env, k);
    add(ctx.lots.some((l) => l.po) && kpo ? ctx.lots.some((l) => poMatch(kpo, l)) : null, 8, 'Po', `Po ${kpo}`);
    const hu = zc.map((z) => up(z.roll_no)).filter(Boolean);
    add(hu.length && k.supplier_hu ? hu.includes(up(k.supplier_hu)) : null, 6, `HU ${k.supplier_hu}`, `HU ${k.supplier_hu} ≠ roll ${hu[0]}`);
    const zso = zr.find((z) => z.so || z.li);
    add(zso ? (!zso.so || normId(zso.so) === ctx.so) && (!zso.li || normId(zso.li) === ctx.li) : null, 6, 'SO / LI', `ZROLLMGT SO ${zso?.so ?? ''}/${zso?.li ?? ''}`);
    add(zr.length ? zr.some((z) => rule.ok(z.bin)) : null, 4, bin, `Bin ${zr[0]?.bin ?? ''}`);
    out.set(p, { score, hits, miss, shade: (zc.find((z) => z.shade)?.shade as string) ?? null });
  }
  return out;
}
/** For a roll that is not matched: Korber rolls of the same item with the same Lot Number, Supplier Hu, Invoice and Po (any pallet). */
async function suggestKorber(env: Env, sh: Row, lot: Row) {
  if (!sh.roll_no || !sh.vendor_batch) return [];
  const ks = (await env.DB.prepare('SELECT * FROM korber WHERE item = ? AND supplier_hu = ? LIMIT 20').bind(normId(sh.material), up(sh.roll_no)).all<Row>()).results;
  const out: Row[] = [];
  for (const k of ks) {
    if (up(k.lot) !== up(sh.vendor_batch)) continue;
    if (lot.invoice && up(k.invoice) !== up(lot.invoice)) continue;
    if (lot.po && !poMatch(await korberPo(env, k), lot)) continue;
    const pp = await palletPicks(env, k.pallet);
    const base = pp.base ?? Number(k.qty), before = pp.before;
    out.push({ pallet: k.pallet, item: k.item, lot: k.lot, qty: k.qty, uom: k.uom, invoice: k.invoice, location: k.location, supplier_hu: k.supplier_hu, status: k.status,
      picked_before: before, available: Math.max(0, r3(base - before)), picks: pp.picks });
  }
  return out.slice(0, 5);
}

/**
 * A Shade Report roll with no Barcode Number: the Korber rolls of the same item that agree on its other fields —
 * Vendor Batch = Lot Number, Vendor Roll No = Supplier Hu (ZCOMENT), Vendor Invoice No = Invoice Number,
 * Purchasing Document = Po Number (ZINR) — best first. The user chooses the roll; nothing is guessed.
 * Supplier Hu is the roll's own number: when ZCOMENT has a Vendor Roll No it must be the same (Lot only when there is none;
 * a Vendor Batch like "*1-1" is shared by many rolls). Invoice / Po must not differ. A Korber pallet that is the Barcode Number
 * of another ZCOMENT roll belongs to that roll and is never offered. Lot and Qty differences are shown and need a confirm.
 */
async function noBarcodeOptions(env: Env, sh: Row, lot: Row, skip: Set<string>) {
  const vb = up(sh.vendor_batch), hu = up(sh.roll_no);
  if (!vb && !hu) return [];
  // rolls whose Actual Qty is the roll / lot QTY first (a common Lot like "*1-1" has many rolls)
  const ks = (await env.DB.prepare('SELECT * FROM korber WHERE item = ?1 AND ((?2 <> \'\' AND supplier_hu = ?2) OR (?3 <> \'\' AND upper(lot) = ?3)) ORDER BY ABS(qty - ?4) < 0.0005 DESC, ABS(qty - ?4) LIMIT 80')
    .bind(normId(sh.material), hu, vb, Number(sh.roll_qty) || 0).all<Row>()).results;
  const out: Row[] = [];
  for (const k of ks) {
    if (skip.has(String(k.pallet))) continue; // already the matched roll of another shade-report roll
    const kpo = await korberPo(env, k);
    const checks: Record<string, boolean | null> = {
      lot: vb ? up(k.lot) === vb : null,
      hu: hu ? up(k.supplier_hu) === hu : null,
      invoice: lot.invoice && k.invoice ? up(k.invoice) === up(lot.invoice) : null,
      po: lot.po && kpo ? poMatch(kpo, lot) : null,
      qty: Number(sh.roll_qty) > 0 ? Math.abs(Number(k.qty) - Number(sh.roll_qty)) < 0.0005 : null,
    };
    // the roll number decides; without one, the Lot must agree. Invoice / Po never contradict.
    if (hu ? !checks.hu : !checks.lot) continue;
    if (checks.invoice === false) continue;
    // a different Po is allowed only when the roll number, Lot and Invoice all agree (pallet labelled with another PO of the invoice)
    if (checks.po === false && !(checks.hu && checks.lot !== false && checks.invoice === true)) continue;
    // a lot with no Purchasing Document (a transfer lot): a roll whose Po Number is another SO line's PO in ZINR is that line's roll
    if (!lot.po && kpo && !checks.hu) {
      const zpo = up(kpo).replace(/^[A-Z]{2,10}-(?=[A-Z0-9])/, '');
      if (await env.DB.prepare('SELECT 1 FROM zinr WHERE upper(po) IN (?1, ?4) AND NOT (so = ?2 AND li = ?3) LIMIT 1').bind(zpo, lot.so, lot.li, poCanon(zpo)).first()) continue;
    }
    // another shade-report roll has this pallet as its barcode: not this roll
    const core = palletCore(k.pallet);
    if (await env.DB.prepare('SELECT 1 FROM zcoment WHERE (barcode = ?1 OR (?2 IS NOT NULL AND barcode LIKE \'%\' || ?2 || \'%\')) AND NOT (upper(COALESCE(roll_no, \'\')) = ?3 AND ?3 <> \'\') LIMIT 1').bind(up(k.pallet), core, hu).first()) continue;
    const pp = await palletPicks(env, k.pallet);
    const base = pp.base ?? Number(k.qty);
    const before = pp.before;
    // with a roll number: Supplier Hu (and Lot) decide; without one (no Shade Report): Lot and the lot's QTY
    const exact = hu ? !!checks.hu && checks.lot !== false : !!checks.lot && !!checks.qty;
    const score = (checks.lot ? 20 : 0) + (checks.hu ? 20 : 0) + (checks.invoice ? 10 : 0) + (checks.po ? 10 : 0) + (checks.qty ? (hu ? 5 : 30) : 0) + (base - before > 1e-9 ? 3 : 0);
    out.push({ pallet: k.pallet, item: k.item, lot: k.lot, supplier_hu: k.supplier_hu, qty: k.qty, uom: k.uom, location: k.location, status: k.status, invoice: k.invoice,
      picked_before: before, available: Math.max(0, r3(base - before)), checks, exact, score, picks: pp.picks });
  }
  // once one of them was picked for this roll, that pallet is the roll: only it stays (its balance, if it was cut)
  const used = out.filter((o) => Number(o.picked_before) > 0);
  return (used.length ? used : out).sort((a, b) => Number(b.score) - Number(a.score)).slice(0, 12);
}

interface ManualFor { /** a Korber pallet added by hand for a shortage of the pick (not for a ZCOMENT roll) */ free?: boolean; roll_no?: string | null; barcode?: string | null; lot?: string | null; batch?: string | null; vendor_batch?: string | null; shade?: string | null; roll_qty?: number | null; invoice?: string | null; po?: string | null }

/**
 * A pallet's earlier picks (not cancelled): QTY, the roll's QTY when first picked, and the plan each went to
 * (day plan round / week, SO / LI, HJ Pick No, day, who) — a cut roll keeps only its balance, a roll picked in full is gone.
 */
interface PalletPick { day: string; by_user: string; qty: number; plan: string; so: string; li: string; pick_no: string | null; at: string; req: number }
/**
 * Speed only (the same answers): a plan line's candidate rolls read the same Korber / ZROLLMGT / ZCOMENT rows and pick
 * history roll by roll — hundreds of small reads. The rolls of the line's Material are read once up front, and each roll's
 * read is answered from them when the answer is certain (one row); anything else goes to the database as before. A read
 * made twice in one request is read once. Only for reads (GET): the copies handed out are never shared.
 */
/**
 * v154: the report rows a Material's read-ahead takes (Korber / ZROLLMGT / ZCOMENT — not the picks) are kept in this Worker's
 * memory for the next lines of the same Material, until any upload / clear / plan change ("c_drev") or 10 minutes. The
 * picks are always read again. Same answers, fewer reads: a Pick's lines of one Material read the reports once.
 */
type RaBase = { U: Set<string>; kAll: Row[]; zr: Row[]; zc: Row[]; at: number };
const raCache = new Map<string, RaBase>();
/** v154: the picks of the read-ahead rolls, kept for GETs (never for a save) until a pick of the Material or of one of its rolls ("c_mrev:<Material>") */
const ppCache = new Map<string, { rows: Row[]; at: number }>();
async function fastEnv(env: Env, material: string, ck?: string, keepPicks = false): Promise<Env> {
  const db = env.DB;
  const norm = (sql: string) => sql.replace(/\s+/g, ' ').trim();
  const Q_KP = norm('SELECT * FROM korber WHERE pallet = ?');
  const Q_KC = norm('SELECT * FROM korber WHERE pcore = ? AND item = ? LIMIT 1');
  const Q_KF = norm("SELECT pallet, qty FROM korber WHERE pallet = ? AND COALESCE(pick_id, '0') IN ('0', '')");
  const Q_ZR = norm('SELECT barcode, bin, batch, status, material, qty FROM zroll WHERE barcode IN (SELECT value FROM json_each(?))');
  const Q_ZC = norm('SELECT 1 FROM zcoment WHERE barcode IN (SELECT value FROM json_each(?)) LIMIT 1');
  const Q_PP = norm(`SELECT p.day, p.by_user, p.qty, p.roll_qty, p.week, p.so, p.li, p.at, p.req_id, r.pick_no FROM picks p LEFT JOIN pick_req r ON r.id = p.req_id
    WHERE p.pallet = ? AND p.cancelled_at IS NULL ORDER BY p.id`);
  let drev = '', mrev = '';
  if (ck && material) {
    try {
      for (const x of (await db.prepare("SELECT k, v FROM config WHERE k IN ('c_drev', ?)").bind('c_mrev:' + material).all<Row>()).results) { if (x.k === 'c_drev') drev = String(x.v ?? ''); else mrev = String(x.v ?? ''); }
    } catch { /* */ }
  }
  const rk = ck && material ? `${env.DIV || 'active'}|${ck}|${material}|${drev}` : '';
  const pk = rk && keepPicks ? `${rk}|${mrev}` : '';
  const keptP = pk ? ppCache.get(pk) : undefined;
  const freshP = keptP && Date.now() - keptP.at < 10 * 60e3 ? keptP : undefined;
  const kept = rk ? raCache.get(rk) : undefined;
  const fresh = kept && Date.now() - kept.at < 10 * 60e3 ? kept : undefined;
  // the rolls read up front: the Material's Korber pallets and the ZCOMENT barcodes of the Material's inspection lots
  const [u1, u2] = fresh ? [{ results: [] }, { results: [] }] : material ? await db.batch([
    db.prepare('SELECT /*exact*/ DISTINCT pallet b FROM korber WHERE item = ?').bind(material),
    db.prepare('SELECT /*exact*/ DISTINCT c.barcode b FROM zinr z CROSS JOIN zcoment c WHERE c.lot = z.lot AND z.material = ?').bind(material),
  ]) : [{ results: [] }, { results: [] }];
  const U0 = fresh ? fresh.U : new Set([...(u1.results as Row[]), ...(u2.results as Row[])].map((x) => String(x.b ?? '')).filter(Boolean));
  // a very large Material: no read-ahead (every read goes to the database, as before)
  const U = U0.size > 4000 ? new Set<string>() : U0;
  const pals = Array.from(U);
  const J = JSON.stringify(pals);
  const kAll = fresh ? fresh.kAll : pals.length ? (await db.prepare('SELECT /*exact*/ * FROM korber WHERE pallet IN (SELECT value FROM json_each(?))').bind(J).all<Row>()).results : [];
  const byPal = new Map<string, Row[]>();
  for (const k of kAll) { const p = String(k.pallet); const a = byPal.get(p); if (a) a.push(k); else byPal.set(p, [k]); }
  const [zr, zc, pp] = fresh ? [{ results: fresh.zr }, { results: fresh.zc }, freshP ? { results: freshP.rows } : pals.length ? await db.prepare(`SELECT p.pallet _pal, p.day, p.by_user, p.qty, p.roll_qty, p.week, p.so, p.li, p.at, p.req_id, r.pick_no FROM picks p LEFT JOIN pick_req r ON r.id = p.req_id
      WHERE p.pallet IN (SELECT value FROM json_each(?)) AND p.cancelled_at IS NULL ORDER BY p.id`).bind(J).all<Row>() : { results: [] }] : pals.length ? await db.batch([
    db.prepare('SELECT /*exact*/ * FROM zroll WHERE barcode IN (SELECT value FROM json_each(?))').bind(J),
    db.prepare('SELECT /*exact*/ DISTINCT barcode FROM zcoment WHERE barcode IN (SELECT value FROM json_each(?))').bind(J),
    db.prepare(`SELECT p.pallet _pal, p.day, p.by_user, p.qty, p.roll_qty, p.week, p.so, p.li, p.at, p.req_id, r.pick_no FROM picks p LEFT JOIN pick_req r ON r.id = p.req_id
      WHERE p.pallet IN (SELECT value FROM json_each(?)) AND p.cancelled_at IS NULL ORDER BY p.id`).bind(J),
  ]) : [{ results: [] }, { results: [] }, { results: [] }];
  if (rk && !fresh && kAll.length + (zr.results as Row[]).length < 20000) {
    raCache.set(rk, { U: U0, kAll, zr: zr.results as Row[], zc: zc.results as Row[], at: Date.now() });
    // a few Materials at most (memory): the oldest goes
    while (raCache.size > 16) raCache.delete(raCache.keys().next().value as string);
  }
  if (pk && !freshP) {
    ppCache.set(pk, { rows: pp.results as Row[], at: Date.now() });
    while (ppCache.size > 16) ppCache.delete(ppCache.keys().next().value as string);
  }
  const zrBy = new Map<string, Row[]>();
  for (const z of zr.results as Row[]) { const b = String(z.barcode); const a = zrBy.get(b); if (a) a.push(z); else zrBy.set(b, [z]); }
  const zcHas = new Set((zc.results as Row[]).map((z) => String(z.barcode)));
  const ppBy = new Map<string, Row[]>();
  for (const x of pp.results as Row[]) { const p = String(x._pal); const { _pal, ...rest } = x; void _pal; const a = ppBy.get(p); if (a) a.push(rest); else ppBy.set(p, [rest]); }
  const ok = <T>(v: T) => ({ hit: true as const, v });
  const MISS = { hit: false as const, v: undefined };
  /** an answer from the rows read up front, when it is certain */
  const known = (sql: string, args: unknown[], mode: 'first' | 'all'): { hit: boolean; v: unknown } => {
    const a0 = String(args[0] ?? '');
    if (sql === Q_KP && mode === 'first' && args.length === 1 && U.has(a0)) { const r = byPal.get(a0) ?? []; return r.length <= 1 ? ok(r[0] ?? null) : MISS; }
    if (sql === Q_KF && mode === 'first' && args.length === 1 && U.has(a0)) { const r = byPal.get(a0) ?? []; if (r.length > 1) return MISS; const k = r[0]; return ok(k && ['0', ''].includes(String(k.pick_id ?? '0')) ? { pallet: k.pallet, qty: k.qty } : null); }
    if (sql === Q_KC && mode === 'first' && args.length === 2 && U.size > 0 && String(args[1]) === material) { const m = kAll.filter((k) => String(k.pcore ?? '') === a0 && String(k.item ?? '') === material); return m.length <= 1 ? ok(m[0] ?? null) : MISS; }
    if (sql === Q_ZR && mode === 'all' && args.length === 1) {
      let ids: unknown; try { ids = JSON.parse(a0); } catch { return MISS; }
      if (!Array.isArray(ids) || ids.length !== 1 || !U.has(String(ids[0]))) return MISS;
      const r = zrBy.get(String(ids[0])) ?? [];
      return r.length <= 1 ? ok({ results: r.map((z) => ({ barcode: z.barcode, bin: z.bin, batch: z.batch, status: z.status, material: z.material, qty: z.qty })), success: true, meta: {} }) : MISS;
    }
    if (sql === Q_ZC && mode === 'first' && args.length === 1) {
      let ids: unknown; try { ids = JSON.parse(a0); } catch { return MISS; }
      if (!Array.isArray(ids) || !ids.length || !ids.every((x) => U.has(String(x)))) return MISS;
      return ok(ids.some((x) => zcHas.has(String(x))) ? { 1: 1 } : null);
    }
    if (sql === Q_PP && mode === 'all' && args.length === 1 && U.has(a0)) return ok({ results: ppBy.get(a0) ?? [], success: true, meta: {} });
    return MISS;
  };
  const memo = new Map<string, Promise<unknown>>();
  const copy = <T>(v: T): T => (v == null ? v : structuredClone(v));
  const wrapStmt = (sql: string, stm: D1PreparedStatement, args: unknown[]): D1PreparedStatement => new Proxy(stm, { get(t, k) {
    if (k === 'bind') return (...a: unknown[]) => wrapStmt(sql, t.bind(...a), a);
    if ((k === 'first' || k === 'all') && /^\s*(SELECT|WITH)\b/i.test(sql)) {
      return (col?: string) => {
        if (col !== undefined) return (t as unknown as { first: (c: string) => Promise<unknown> }).first(col);
        const kn = known(norm(sql), args, k);
        if (kn.hit) return Promise.resolve(copy(kn.v));
        const key = `${k}\u0001${sql}\u0001${JSON.stringify(args)}`;
        let p = memo.get(key);
        if (!p) { p = (k === 'first' ? t.first() : t.all()); memo.set(key, p); p.catch(() => memo.delete(key)); }
        return p.then(copy);
      };
    }
    const v = Reflect.get(t, k);
    return typeof v === 'function' ? v.bind(t) : v;
  } });
  const DB = new Proxy(db, { get(t, k) {
    if (k === 'prepare') return (sql: string) => wrapStmt(sql, t.prepare(sql), []);
    const v = Reflect.get(t, k);
    return typeof v === 'function' ? v.bind(t) : v;
  } });
  return { ...env, DB } as Env;
}

/**
 * What an SO line has taken from each SAP batch (every pick of it, in any Pick): a pick's QTY goes to the batches it was
 * allocated to (kept with the pick), else to its first batch. An SO line never takes more from a batch than ZINSR gives it
 * for that batch (its Insp. Lot Quantity) — more would make the SAP transfer take UR from elsewhere.
 */
async function batchTaken(env: Env, so: unknown, li: unknown, item: unknown, exceptReq?: number) {
  const rows = (await env.DB.prepare(`SELECT p.pallet, p.qty, p.batch, p.req_id, q.match FROM picks p JOIN pick_req q ON q.id = p.req_id
    WHERE p.so = ? AND p.li = ? AND p.item = ? AND p.cancelled_at IS NULL AND q.cancelled_at IS NULL`).bind(normId(so), normId(li), normId(item)).all<Row>()).results;
  const out = new Map<string, number>();
  const add = (b: unknown, q: number) => { const k = normId(b); if (!k) return; out.set(k, r3((out.get(k) ?? 0) + q)); };
  const allocOf = new Map<number, { pallet: string; batch: string; qty: number }[]>();
  for (const x of rows) {
    if (exceptReq && Number(x.req_id) === exceptReq) continue;
    let al = allocOf.get(Number(x.req_id));
    if (!al) { try { al = ((JSON.parse(String(x.match ?? '{}')) as { alloc?: { pallet: string; batch: string; qty: number }[] }).alloc) || []; } catch { al = []; } allocOf.set(Number(x.req_id), al); }
    const mine = al.filter((a) => up(a.pallet) === up(x.pallet));
    const sum = r3(mine.reduce((t, a) => t + Number(a.qty), 0));
    if (mine.length && Math.abs(sum - Number(x.qty)) <= 0.0005) for (const a of mine) add(a.batch, Number(a.qty));
    else add(String(x.batch ?? '').split(',')[0], Number(x.qty));
  }
  return out;
}
/** ZINSR Insp. Lot Quantity of an SO line per SAP batch (the batches with lots only) */
async function batchLotQty(env: Env, so: unknown, li: unknown, item: unknown) {
  const out = new Map<string, number>();
  const seen = new Set<string>();
  for (const z of (await env.DB.prepare('SELECT lot, batch, qty FROM zinr WHERE so = ? AND li = ? AND material = ?').bind(normId(so), normId(li), normId(item)).all<Row>()).results) {
    if (seen.has(String(z.lot))) continue; seen.add(String(z.lot));
    const k = normId(z.batch); if (!k) continue;
    out.set(k, r3((out.get(k) ?? 0) + Number(z.qty || 0)));
  }
  return out;
}
/**
 * The candidate rolls of a plan line, kept until anything changes: every change (a pick, an upload, a hold, a plan …)
 * moves "rev", and the settings are part of the key — so the same line asked again (another user opening the Pick, the
 * "Needs manual" check) is read back instead of worked out again. Kept 15 minutes at most.
 */
/** v156: the cache table is made once per system (MAS Active / MAS Kreeda each have their own database) */
const candCacheReady = new Set<string>();
/**
 * v147: a result kept until something it reads changes. It depends on
 *   - "c_drev": every change that is not a pick of known Materials (an upload, the plan, the settings, a hold …);
 *   - the settings;
 *   - "c_mrev:<Material>" of each Material it covers: the line's own, and the Korber item of every roll in the result
 *     (found in the result itself) — a pick bumps the line's Material and the Korber item of each picked roll.
 * A pick made while the result was being worked out (its stamp is newer than the start) is never kept. 15 minutes at most.
 */
const ITEM_RE = /"item":"([^"]*)"/g;
/** v182: the smallest piece a roll is cut to (a smaller cut is cut at this, the rest tallied to another SO line) */
const MIN_CUT = 0.5;
/** v177: D1 errors that only mean "busy for a moment" — answered 503 so the website asks again */
const D1_BUSY = /overloaded|queued for too long|too many requests queued|object to be reset|Network connection lost|D1_ERROR: internal error|Please retry/i;
/**
 * v230 (API 148): many users opening the same page at once — the same read is worked out ONCE and every waiting user gets that
 * answer (in-flight sharing), and kept for a short time (RCACHE_MS) while nothing has changed. "wrev" (config) goes up at the end
 * of every request that wrote real data (any table but caches / presence), so the next read after a change is always worked out
 * fresh — the figures are exactly what the same request would give without this. The key: system (Active / Kreeda) + whose data
 * (a User sees only their own plan, everyone else all) + the path and its query.
 */
const RCACHE_GET = new Set(['/api/pullplan', '/api/plan-report', '/api/owners', '/api/days', '/api/rounds', '/api/remark-report', '/api/repick']);
const RCACHE_MS = 20e3;
const RCACHE_MAX = 80;
const rcache = new Map<string, { w: string; at: number; body: string }>();
/** the answers being worked out now (key → when it started) */
const rflight = new Map<string, number>();
/** tables whose writes are not data: kept results, who is online, who read the notices */
const WSKIP = new Set(['cand_cache', 'presence', 'notify_read', 'user_profile', 'user_wall', 'chat_msg', 'chat_read', 'call_room', 'call_member', 'call_sig']);
async function wrevOf(db: D1Database): Promise<string> {
  try { return (await db.prepare("SELECT v FROM config WHERE k = 'wrev'").first<{ v: string }>())?.v ?? '0'; } catch { return '0'; }
}
/** did this request change data (so kept answers must not be used any more)? */
function wroteData(m: Meter, method: string): boolean {
  if (!m.tables) return false;
  for (const t of Array.from(m.tables)) {
    if (WSKIP.has(t)) continue;
    if (t === 'config' && method === 'GET') continue; // a read keeps its worked-out lists in config (c_weeks, c_counts …)
    return true;
  }
  return false;
}
async function bumpWrev(db: D1Database) {
  await db.prepare("INSERT INTO config (k, v) VALUES ('wrev', '1') ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT)").run();
}



/* ---------------------------------------------------------------- v232 (API 150): Email auto
 * A Google Apps Script in the planner's Gmail sends each labelled mail here (POST /api/inbox/mail with the Email auto key);
 * the system's "Email auto" page (open on an office PC) takes each new mail: makes the Pick of the plan's plant and day,
 * uploads the plan and the reports, runs Pick all matched (the same code as the button) and makes the Packing List, which is
 * kept here; the script then replies to the mail with the Packing List (GET /api/inbox/outbox → /api/inbox/pldata → /sent),
 * and a share link (/pl/?t=…) opens it for anyone signed in to the system.
 * The key: Settings → Email auto (Admin); only its SHA-256 is kept (config inbox_key, not in backups).
 */
const INBOX_PART = 700_000; // characters of base64 in one row
async function inboxKeyOk(env: Env, req: Request): Promise<void> {
  const k = (req.headers.get('X-Inbox-Key') || '').trim();
  if (!/^mib_[A-Za-z0-9]{20,}$/.test(k)) throw new HttpError(401, 'Email auto key needed (X-Inbox-Key) — Settings → Email auto.');
  const row = await env.DB.prepare("SELECT v FROM config WHERE k = 'inbox_key'").first<{ v: string }>();
  let h = ''; try { h = row ? (JSON.parse(row.v) as { hash: string }).hash : ''; } catch { h = ''; }
  if (!h || h !== (await sha256hex(k))) throw new HttpError(401, 'This Email auto key is not right (made again or removed in Settings → Email auto).');
}
/** v277: the MAS Mailer program's own key */
async function mailerKeyOk(env: Env, req: Request): Promise<void> {
  const k = (req.headers.get('X-Mailer-Key') || '').trim();
  if (!/^mml_[A-Za-z0-9]{20,}$/.test(k)) throw new HttpError(401, 'MAS Mailer key needed (X-Mailer-Key) — Settings → Email auto → Mail sending.');
  const row = await env.DB.prepare("SELECT v FROM config WHERE k = 'mailer_key'").first<{ v: string }>();
  let h = ''; try { h = row ? (JSON.parse(row.v) as { hash: string }).hash : ''; } catch { h = ''; }
  if (!h || h !== (await sha256hex(k))) throw new HttpError(401, 'This MAS Mailer key is not right (made again or removed in Settings → Email auto).');
}
/** v280: when MAS Mailer sends — 'overflow' (default): only what the Gmail script could not send because its daily limit
 *  is used up; 'first': every Packing List / written mail first (the script is the backup) */
async function mailerMode(env: Env): Promise<'overflow' | 'first'> {
  try { const r = await env.DB.prepare("SELECT v FROM config WHERE k = 'mailer_mode'").first<{ v: string }>(); return r?.v === 'first' ? 'first' : 'overflow'; } catch { return 'overflow'; }
}
/** v277: when the MAS Mailer program last asked for mail (online = in the last 3 minutes) */
async function mailerSeen(env: Env): Promise<{ at: string; host: string; ver: string; sent: number; err: string | null; online: boolean } | null> {
  try {
    const r = await env.DB.prepare("SELECT v FROM config WHERE k = 'mailer_seen'").first<{ v: string }>();
    if (!r) return null;
    const o = JSON.parse(r.v) as { at: string; host: string; ver: string; sent: number; err: string | null };
    return { ...o, online: Date.now() - Date.parse(o.at) < 180e3 };
  } catch { return null; }
}
/** v237: D1 busy for a moment (overloaded / queued) — wait a little and try the same statement again (at most 4 times) */
async function d1Retry<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) { if (i >= 3 || !D1_BUSY.test(e instanceof Error ? e.message : String(e))) throw e; await new Promise((ok) => setTimeout(ok, 400 * 2 ** i + Math.random() * 300)); }
  }
}
async function inboxPut(env: Env, mailId: number, f: { name?: unknown; mime?: unknown; b64?: unknown }, kind: string | null) {
  const b64 = String(f.b64 ?? '').replace(/\s+/g, '');
  if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) throw new HttpError(400, 'A file is empty or not base64.');
  const parts = Math.ceil(b64.length / INBOX_PART);
  const size = Math.floor(b64.length * 3 / 4);
  const r = await env.DB.prepare('INSERT INTO inbox_file (mail_id, name, mime, size, parts, kind) VALUES (?,?,?,?,?,?)').bind(mailId, String(f.name ?? 'file').slice(0, 200), String(f.mime ?? '').slice(0, 120), size, parts, kind).run();
  const fid = Number(r.meta.last_row_id);
  // v237: one part at a time (a batch of four 700 kB rows made D1 "busy"), asked again when D1 is busy for a moment
  for (let i = 0; i < parts; i++) {
    const q = env.DB.prepare('INSERT OR REPLACE INTO inbox_part (file_id, n, data) VALUES (?,?,?)').bind(fid, i, b64.slice(i * INBOX_PART, (i + 1) * INBOX_PART));
    await d1Retry(() => q.run());
  }
  return { id: fid, size, parts };
}
async function inboxB64(env: Env, fileId: number): Promise<string> {
  const rs = (await env.DB.prepare('SELECT data FROM inbox_part WHERE file_id = ? ORDER BY n').bind(fileId).all<{ data: string }>()).results;
  return rs.map((x) => x.data).join('');
}
/** the share link: the website address noted when the Admin made the Email auto key */
let siteSeen = '';
async function siteOf(env: Env, req: Request): Promise<string> {
  const o = req.headers.get('Origin') || '';
  if (o) return o;
  if (siteSeen) return siteSeen;
  try { const row = await env.DB.prepare("SELECT v FROM config WHERE k = 'inbox_key'").first<{ v: string }>(); siteSeen = row ? String((JSON.parse(row.v) as { site?: string }).site ?? '') : ''; } catch { siteSeen = ''; }
  return siteSeen;
}
const plLink = (site: string, t: string) => `${site}/pl/?t=${t}`;
/** v238: the planner team's mail addresses (Settings → Email auto) — only their mails are worked; "@efl.global" = a whole domain */
const emailOf = (v: unknown) => (/<([^>]+)>/.exec(String(v ?? ''))?.[1] ?? String(v ?? '')).trim().toLowerCase();
const cleanFrom = (v: unknown) => Array.from(new Set(String(Array.isArray(v) ? v.join('\n') : v ?? '').split(/[\s,;]+/).map((x) => x.trim().toLowerCase().replace(/^\*@/, '@')).filter((x) => /^[^@\s]*@[a-z0-9.-]+\.[a-z]{2,}$/.test(x)))).slice(0, 200);
async function inboxFrom(env: Env): Promise<string[]> {
  try { const r = await env.DB.prepare("SELECT v FROM config WHERE k = 'inbox_from'").first<{ v: string }>(); return r ? cleanFrom(JSON.parse(r.v)) : []; } catch { return []; }
}
/** v245: mail the Packing Lists made on Pick & Dispatch too (default on) */
async function inboxPlManual(env: Env): Promise<boolean> {
  try { const r = await env.DB.prepare("SELECT v FROM config WHERE k = 'inbox_pl_manual'").first<{ v: string }>(); return r ? r.v !== '0' : true; } catch { return true; }
}
/** v242: where every Packing List made by Email auto is sent too (Settings → Email auto) — full addresses only */
async function inboxPlTo(env: Env): Promise<string[]> {
  try { const r = await env.DB.prepare("SELECT v FROM config WHERE k = 'inbox_pl_to'").first<{ v: string }>(); return r ? cleanFrom(JSON.parse(r.v)).filter((x) => !x.startsWith('@')) : []; } catch { return []; }
}
const fromOk = (list: string[], from: unknown) => { const e = emailOf(from); return !!e && list.some((x) => (x.startsWith('@') ? e.endsWith(x) : e === x)); };
/** v235: Email auto keeps its mails in MAS Active's database (one Gmail script for both systems); a mail's Pick is in the
 *  system the mail chose (opts.div) */
type InboxDiv = 'active' | 'kreeda';
const inboxEnv = (env: Env, d?: string | null): Env => (d === 'kreeda' && env.DB_KREEDA ? { ...env, DB: env.DB_KREEDA, DIV: 'kreeda' } : { ...env, DB: env.MAIN ?? env.DB, DIV: 'active' });
type InboxOpts = {
  /** v259: the Dashboard's Simple plant card of each Pick, as the page worked it out when the Packing List was made */
  cards?: SimpleCard[];
  stage?: 'check' | 'confirm'; div?: InboxDiv; plant?: string | null; day?: string | null; detected?: { div: InboxDiv; plant: string | null };
  plants?: Partial<Record<InboxDiv, { code: string; name: string | null }[]>>; usedOnly?: boolean;
  kind?: 'normal' | 'offsite'; tally?: boolean; allowOffsite?: boolean; kindDefault?: 'normal' | 'offsite';
  ask?: string; err?: string | null; reply?: string | null;
  /** v250: what the AI read in the mail's text (a hint only — the person still confirms) */
  aiHint?: AiHint | null;
  /** v274: what the Gmail script said after sending (script v2 and later; older scripts say nothing) */
  sent?: { at: string; ok: boolean; err?: string; tries?: number; via?: string; waiting?: boolean };
  /** v276: the Gmail script already replied to the thread (only its mail to the saved addresses waits for Gmail's limit) */
  replied?: boolean;
  /** v275: the worker's own sending (Cloudflare Email Service / Microsoft 365) — ok: the Gmail script does not send it again */
  direct?: { at: string; ok: boolean; via?: string; err?: string; pending?: boolean; n?: number };
};
const optsOf = (v: unknown): InboxOpts => { try { return v ? JSON.parse(String(v)) as InboxOpts : {}; } catch { return {}; } };
/** the Pick IDs of a mail's Picks — in the mail's system */
async function inboxPicks(env: Env, rows: Row[]) {
  const out = new Map<number, { rid: string; pick_id: string | null }[]>();
  for (const d of ['active', 'kreeda'] as InboxDiv[]) {
    const mine = rows.filter((m) => (optsOf(m.opts).div ?? 'active') === d && m.rid);
    const rids = Array.from(new Set(mine.flatMap((m) => String(m.rid).split(',').filter(Boolean))));
    if (!rids.length || (d === 'kreeda' && !env.DB_KREEDA)) continue;
    const uids = await ensureUids(inboxEnv(env, d), rids);
    for (const m of mine) out.set(Number(m.id), String(m.rid).split(',').filter(Boolean).map((r) => ({ rid: r, pick_id: uids.get(r) ?? null })));
  }
  return (m: Row) => out.get(Number(m.id)) ?? [];
}
/** v234: the Pick of a Pick ID in a mail subject — in MAS Active or MAS Kreeda (null: none) */
async function inboxRidOf(env: Env, subject: string): Promise<{ rid: string; div: InboxDiv } | null> {
  const m = /\bPK-\d{6}-\d{3,6}\b/i.exec(subject);
  if (!m) return null;
  for (const d of ['active', 'kreeda'] as InboxDiv[]) {
    if (d === 'kreeda' && !env.DB_KREEDA) continue;
    const r = await inboxEnv(env, d).DB.prepare('SELECT rid FROM pick_uid WHERE upper(uid) = ?').bind(m[0].toUpperCase()).first<{ rid: string }>();
    if (r) return { rid: String(r.rid), div: d };
  }
  return null;
}

/** v236: what a mail can ask for — the first line of a reply (or the subject of a new mail) */
const INBOX_MENU = (o: { pick?: boolean; ask?: string | null } = {}) => [
  '',
  '— You can reply with (the first line of your reply; reply all) —',
  ...(o.pick ? [
    '  STATUS                 this Pick: reports, lines, picked, balance',
    '  PLAN                   its plan lines (CSV — opens in Excel)',
    '  REPORT                 its plan report (CSV)',
    '  PICKS                  its picks: pallets, lots, QTY (CSV)',
    '  PL                     its Packing List (Excel)',
    '  DELETE                 delete this Pick',
  ] : [
    '  STATUS PK-261201-0008  a Pick (its Pick ID) — also PLAN / REPORT / PICKS / PL PK-…',
  ]),
  '  DAY 25.11.2026         the Picks of a day (add KREEDA for MAS Kreeda)',
  '  SO 2000368441 LI 10    one SO line: plan, picked, balance',
  '  PLANTS                 the plants of MAS Active and MAS Kreeda',
  '  HELP                   the Email guide (every task)',
  '  EMAIL                  ready mail templates (✉ New mail buttons)',
].join('\n');
const INBOX_GUIDE = [
  'MAS Email auto — Email guide (summary)',
  '',
  '1. NEW PICK — new mail, subject e.g. "PLAN Contourline 25.11.2026", attach the plan + ZMMBE + ZINSR + Korber Inventory + ZROLLMGT',
  '   (ZCOMENT / ZMM_TRR optional) — Excel files or one .zip. One plant per mail.',
  '   → a reply-all asks: MAS Active or MAS Kreeda, and which plant (both lists are in it). Reply OK, or ACTIVE <plant> / KREEDA <plant>.',
  '2. MISSING REPORTS — reply all to the Email auto mail with the files (or a new mail with REPORTS PK-… in the subject).',
  '3. CHANGE THE PLAN — reply all with the new plan: the plan is replaced, a new plan report comes.',
  '4. RUN THE PICK — the plan report mail asks: reply OK (the default), OK NORMAL TALLY, OK NORMAL NO TALLY or OK OFFSITE.',
  '   → Pick all matched runs; a reply-all brings the Packing List and its share link (sign in to open it).',
  '5. DELETE THE PICK — reply DELETE (or a new mail "DELETE PK-…"). Cannot be undone; the Email auto PC must be Admin / Head.',
  '6. MANUAL PICK — subject "MANUAL PICK …", attach the Korber file of only the pallets picked (Actual Qty = QTY taken).',
  '7. PACKING LIST made outside — attach it to any mail: its pallets are saved as picked (never twice).',
  '8. ASK FOR DATA — STATUS, PLAN, REPORT, PICKS, PL (of the thread\'s Pick or a PK-… ID), DAY <date>, SO <so> LI <li>, PLANTS, HELP.',
  '9. TEMPLATES — send EMAIL (subject or first line): ready mails for every task, with ✉ New mail buttons.',
  '',
  'Only mails from the planner team (Settings → Email auto) are worked — no Gmail filter or label needed.',
  'Every reply goes to everyone on the mail. The Email auto page must be open on the office PC. The script runs every 5 minutes.',
  'Real SO / stock data: internal use only.',
].join('\n');
const b64Bytes = (u: Uint8Array) => { let x = ''; for (let i = 0; i < u.length; i += 0x8000) x += String.fromCharCode(...Array.from(u.subarray(i, i + 0x8000))); return btoa(x); };
/** a CSV (Excel opens it; the BOM keeps the text UTF-8) as a mail file */
const csvFile = (name: string, head: string[], rows: Row[]) => ({ name: `${name}.csv`, mime: 'text/csv', b64: b64Bytes(enc.encode('﻿' + csvOf(head, rows))) });
const dateIn = (t: string): string | null => {
  let m = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(t); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /\b(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2,4}))?\b/.exec(t);
  if (!m) return /\bTODAY\b/i.test(t) ? new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10) : null;
  const y = m[3] ? (m[3].length === 2 ? '20' + m[3] : m[3]) : new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 4);
  const d = `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return Number.isNaN(Date.parse(d)) ? null : d;
};
/** v241: every reply as a card that is easy to tell apart — a coloured band (what it is / what to do), the Pick ID, and the
 *  reply options as pills (the plain text goes too) */
/**
 * v252: the plant summary of a Packing List mail — every Pick of that plant on that day (as the planner's "Sending
 * Conformation" mail lists them): Req (1st, 2nd …), Total Qty and Total Rolls picked, JOB ID, Pick ID and the plan's remarks.
 * Read only (the picks, the JOB IDs and the plan as they are).
 */
/* ---------------------------------------------------------------- v259: the Simple plant card in the Packing List mail
 * The page sends the card's figures (the same simpleOf() as Dashboard → Summary → Simple); the mail shows them as an
 * e-mail safe card (tables and inline styles only).
 */
type SimpleCard = {
  rid: string; name: string; uid: string; jobs: string[]; pct: number; chips: { t: string; c: string }[];
  plan: number; lines: number; ur: number; picked: number; rolls: number; disp: number; dispLines: number;
  toSend: number; toSendLines: number; short: number; shortLines: number; qi: number; block: number; hold: number; re: number; reLines: number;
};
function cleanCards(v: unknown): SimpleCard[] {
  if (!Array.isArray(v)) return [];
  const n = (x: unknown) => { const y = Number(x); return Number.isFinite(y) ? Math.round(y * 1000) / 1000 : 0; };
  const t = (x: unknown, m = 120) => String(x ?? '').slice(0, m);
  return v.slice(0, 6).filter((c) => c && typeof c === 'object').map((c0) => {
    const c = c0 as Record<string, unknown>;
    return { rid: t(c.rid, 80), name: t(c.name), uid: t(c.uid, 40), jobs: (Array.isArray(c.jobs) ? c.jobs : []).slice(0, 10).map((j) => t(j, 40)),
      pct: Math.max(0, Math.min(100, Math.round(n(c.pct)))), chips: (Array.isArray(c.chips) ? c.chips : []).slice(0, 8).map((x) => ({ t: t((x as { t?: unknown })?.t, 60), c: t((x as { c?: unknown })?.c, 10) })),
      plan: n(c.plan), lines: n(c.lines), ur: n(c.ur), picked: n(c.picked), rolls: n(c.rolls), disp: n(c.disp), dispLines: n(c.dispLines),
      toSend: n(c.toSend), toSendLines: n(c.toSendLines), short: n(c.short), shortLines: n(c.shortLines), qi: n(c.qi), block: n(c.block), hold: n(c.hold), re: n(c.re), reLines: n(c.reLines) };
  });
}
const cardNum = (x: number, d = 2) => (Math.abs(x) > 0.0005 ? x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '0');
const cardLn = (x: number, w = 'line') => `${x.toLocaleString('en-US')} ${w}${x === 1 ? '' : 's'}`;
function cardsText(cs: SimpleCard[]): string {
  return cs.map((c) => [
    `Plant summary (Simple) — ${c.name}${c.uid ? ` · Pick ID ${c.uid}` : ''}${c.jobs.length ? ` · JOB ${c.jobs.join(', ')}` : ''}: ${c.pct}% sent · ${c.chips.map((x) => x.t).join(' · ')}`,
    `  Plan QTY ${cardNum(c.plan)} (${cardLn(c.lines)}) · UR ready ${cardNum(c.ur)} · Picked ${cardNum(c.picked)} (${cardLn(c.rolls, 'roll')}) · Dispatched ${cardNum(c.disp)} (${cardLn(c.dispLines)} done)`,
    `  To send ${cardNum(c.toSend)} (${cardLn(c.toSendLines)}) · No UR ${cardNum(c.short)} (${cardLn(c.shortLines)}) · On hold ${cardNum(c.hold)} (QI ${cardNum(c.qi)} · Block ${cardNum(c.block)}) · Can re-pick ${cardNum(c.re)} (${cardLn(c.reLines)})`,
  ].join('\n')).join('\n\n');
}
function cardsHtml(cs: SimpleCard[]): string {
  const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const chipC: Record<string, [string, string]> = { ok: ['#e7f8ee', '#137a3b'], run: ['#e8f0fe', '#1a56c4'], idle: ['#f2f4f7', '#555'], bad: ['#fdecec', '#b42318'], warn: ['#fff4e0', '#a15c00'], info: ['#eef4ff', '#3538cd'], done: ['#f0ecfe', '#5b3cc4'] };
  const fig = (label: string, v: string, sub: string, tone = '') => {
    const [bg, fg] = tone === 'hot' ? ['#fff7ed', '#c2410c'] : tone === 'bad' ? ['#fef3f2', '#b42318'] : tone === 'warn' ? ['#fffaeb', '#a15c00'] : tone === 'info' ? ['#eef4ff', '#3538cd'] : ['#f8fafc', '#101828'];
    return `<td style="padding:4px" width="25%"><div style="background:${bg};border:1px solid #e4e7ec;border-radius:8px;padding:8px 10px">`
      + `<div style="font-size:10px;text-transform:uppercase;letter-spacing:.4px;color:#667085">${esc(label)}</div>`
      + `<div style="font-size:17px;font-weight:700;color:${fg};margin:2px 0">${esc(v)}</div><div style="font-size:11px;color:#667085">${esc(sub)}</div></div></td>`;
  };
  return cs.map((c) => {
    const base = Math.max(c.plan, 1e-9), pc = (x: number) => Math.max(0, Math.min(100, (x / base) * 100));
    const dOk = Math.min(c.disp, c.plan), pOnly = Math.max(0, Math.min(c.picked, c.plan) - dOk), urLeft = Math.max(0, Math.min(c.ur, c.plan) - dOk - pOnly), noUr = Math.max(0, c.plan - Math.max(c.ur, dOk + pOnly));
    const segs = ([[dOk, '#12b76a'], [pOnly, '#2e90fa'], [urLeft, '#98a2b3'], [noUr, '#f04438']] as [number, string][]).map(([x, col]) => [Math.round(pc(x) * 10) / 10, col] as [number, string]).filter(([w]) => w > 0.05);
    const bar = segs.length ? `<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;border-radius:4px;overflow:hidden;margin:8px 0 6px"><tr>${segs.map(([w, col]) => `<td width="${w}%" style="background:${col};height:8px;font-size:0;line-height:0">&nbsp;</td>`).join('')}</tr></table>` : '';
    const sub = [c.uid ? `Pick ID ${c.uid}` : '', c.jobs.length ? `JOB ${c.jobs.join(', ')}` : ''].filter(Boolean).join(' · ');
    const chips = c.chips.map((x) => { const [bg, fg] = chipC[x.c] ?? chipC.idle; return `<span style="display:inline-block;background:${bg};color:${fg};border-radius:10px;padding:2px 9px;margin:0 4px 4px 0;font-size:11px;font-weight:600">${esc(x.t)}</span>`; }).join('');
    return `<div style="margin:12px 0 4px;font-weight:700;color:#222">Plant summary (Simple)</div>`
      + `<div style="max-width:640px;border:1px solid #d0d5dd;border-radius:10px;padding:12px 14px;font-family:Segoe UI,Arial,sans-serif;margin-bottom:10px">`
      + `<table width="100%" cellpadding="0" cellspacing="0"><tr><td><div style="font-size:15px;font-weight:700;color:#101828">${esc(c.name)}</div>${sub ? `<div style="font-size:12px;color:#475467;font-family:Consolas,monospace">${esc(sub)}</div>` : ''}</td>`
      + `<td align="right" style="white-space:nowrap"><span style="font-size:20px;font-weight:700;color:#101828">${c.pct}%</span> <span style="font-size:11px;color:#667085">sent</span></td></tr></table>`
      + `<div style="margin-top:6px">${chips}</div>${bar}`
      + `<table width="100%" cellpadding="0" cellspacing="0"><tr>${fig('Plan QTY', cardNum(c.plan), cardLn(c.lines))}${fig('UR ready', cardNum(c.ur), 'Plan UR')}${fig('Picked', cardNum(c.picked), cardLn(c.rolls, 'roll'))}${fig('Dispatched', cardNum(c.disp), `${cardLn(c.dispLines)} done`)}</tr>`
      + `<tr>${fig('To send', cardNum(c.toSend), cardLn(c.toSendLines), c.toSend > 1e-9 ? 'hot' : '')}${fig('No UR', cardNum(c.short), cardLn(c.shortLines), c.short > 1e-9 ? 'bad' : '')}${fig('On hold (QI · Block)', cardNum(c.hold), `QI ${cardNum(c.qi)} · Block ${cardNum(c.block)}`, c.hold > 1e-9 ? 'warn' : '')}${fig('Can re-pick', cardNum(c.re), cardLn(c.reLines), c.re > 1e-9 ? 'info' : '')}</tr></table>`
      + `</div>`;
  }).join('');
}

async function plantSummary(e: Env, rids: string[]): Promise<{ text: string; html: string; jobs: Map<string, string> } | null> {
  const r0 = rids[0] ?? '';
  const [day, plant] = [r0.slice(0, 10), r0.split('~')[1] ?? ''];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !plant) return null;
  let all = (await e.DB.prepare('SELECT rid, round FROM pick_round WHERE day = ? AND UPPER(plant) = UPPER(?) ORDER BY round').bind(day, plant).all<{ rid: string; round: number }>()).results.map((x) => ({ rid: String(x.rid), round: Number(x.round) }));
  for (const r of rids) if (!all.some((x) => x.rid === r)) all.push({ rid: r, round: Number(r.split('~')[2]) || 0 });
  all = all.sort((a, b) => a.round - b.round);
  const ids = JSON.stringify(all.map((x) => x.rid));
  const [pk, jb, rm] = await Promise.all([
    // v259: rolls as on the Packing List — a pallet picked in pieces (a cut, or for two SO lines) counts once
    e.DB.prepare('SELECT week, ROUND(COALESCE(SUM(qty), 0), 3) q, COUNT(DISTINCT pallet) n FROM picks WHERE week IN (SELECT value FROM json_each(?1)) AND cancelled_at IS NULL GROUP BY week').bind(ids).all<Row>(),
    e.DB.prepare('SELECT rid, job_id FROM pick_job WHERE rid IN (SELECT value FROM json_each(?1))').bind(ids).all<Row>(),
    e.DB.prepare("SELECT week, GROUP_CONCAT(DISTINCT TRIM(remarks)) r FROM plan WHERE week IN (SELECT value FROM json_each(?1)) AND TRIM(COALESCE(remarks, '')) <> '' GROUP BY week").bind(ids).all<Row>(),
  ]);
  const uids = await ensureUids(e, all.map((x) => x.rid));
  const jobs = new Map(jb.results.map((x) => [String(x.rid), String(x.job_id)]));
  const ord = (n: number) => (n % 100 >= 11 && n % 100 <= 13 ? `${n}th` : `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`);
  const rows = all.map((x) => {
    const p = pk.results.find((y) => y.week === x.rid);
    const rem = String(rm.results.find((y) => y.week === x.rid)?.r ?? '').split(',').map((t) => t.trim()).filter(Boolean);
    return { rid: x.rid, req: x.round ? ord(x.round) : '–', qty: Number(p?.q ?? 0), rolls: Number(p?.n ?? 0), job: jobs.get(x.rid) ?? '', uid: uids.get(x.rid) ?? '', rem: rem.slice(0, 3).join(', ') + (rem.length > 3 ? '…' : ''), mine: rids.includes(x.rid) };
  }).filter((x) => x.mine || x.rolls > 0);
  if (!rows.length) return null;
  const r3 = (v: number) => Math.round(v * 1000) / 1000;
  const tq = r3(rows.reduce((t, x) => t + x.qty, 0)), tr = rows.reduce((t, x) => t + x.rolls, 0);
  const dd = `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}`;
  const head = ['Req', 'Total Qty', 'Total Rolls', 'JOB ID', 'Pick ID', 'Remarks'];
  const cells = rows.map((x) => [x.req, String(x.qty), String(x.rolls), x.job || '—', x.uid || '—', `${x.rem}${x.mine && rows.length > 1 ? (x.rem ? ' ' : '') + '◀ this Packing List' : ''}`]);
  const tot = ['Total', String(tq), String(tr), '', '', ''];
  const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length), tot[i].length));
  const line = (c: string[]) => '  ' + c.map((v, i) => (i === 1 || i === 2 ? v.padStart(w[i]) : v.padEnd(w[i]))).join('   ').trimEnd();
  const text = [`Plant summary — ${plant} · ${dd}:`, line(head), ...cells.map(line), line(tot)].join('\n');
  const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const td = (v: string, right = false, b = false) => `<td style="border:1px solid #d0d5dd;padding:4px 10px;${right ? 'text-align:right;' : ''}${b ? 'font-weight:700;' : ''}white-space:nowrap">${esc(v)}</td>`;
  const html = `<div style="margin:10px 0 4px;font-weight:700;color:#222">Plant summary — ${esc(plant)} · ${dd}</div>`
    + `<table style="border-collapse:collapse;font-family:Segoe UI,Arial,sans-serif;font-size:13px;margin-bottom:8px">`
    + `<tr style="background:#f2f4f7">${head.map((h, i) => `<th style="border:1px solid #d0d5dd;padding:4px 10px;text-align:${i === 1 || i === 2 ? 'right' : 'left'}">${h}</th>`).join('')}</tr>`
    + rows.map((x, k) => `<tr${x.mine && rows.length > 1 ? ' style="background:#ecfbf1"' : ''}>${td(cells[k][0], false, true)}${td(cells[k][1], true)}${td(cells[k][2], true)}<td style="border:1px solid #d0d5dd;padding:4px 10px;font-family:Consolas,monospace;font-weight:700">${esc(cells[k][3])}</td><td style="border:1px solid #d0d5dd;padding:4px 10px;font-family:Consolas,monospace">${esc(cells[k][4])}</td>${td(cells[k][5])}</tr>`).join('')
    + `<tr style="background:#f2f4f7">${td('Total', false, true)}${td(String(tq), true, true)}${td(String(tr), true, true)}${td('')}${td('')}${td('')}</tr></table>`;
  return { text, html, jobs };
}

function inboxCard(o: { status: string; title?: string | null; div?: string | null; picks: { rid: string; pick_id: string | null }[]; text: string; err?: string | null; link?: string | null; plName?: string | null; files?: string[]; table?: string | null }): string {
  const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const K: Record<string, [string, string, string, string]> = {
    check: ['⚠️', 'ACTION NEEDED — which system and plant?', '#b45309', '#fff7e6'],
    confirm: ['⚠️', 'ACTION NEEDED — run the Pick?', '#b45309', '#fff7e6'],
    done: ['✅', o.plName ? 'PACKING LIST READY' : 'DONE', '#0e7c3a', '#ecfbf1'],
    error: ['⛔', 'COULD NOT FINISH — please check', '#b42318', '#fdecea'],
    deleted: ['🗑️', 'PICK DELETED', '#374151', '#f3f4f6'],
    answer: ['📊', `DATA — ${o.title ?? 'answer'}`, '#6b21a8', '#f6efff'],
  };
  const [icon, label, col, bg] = K[o.status] ?? ['ℹ️', o.status.toUpperCase(), '#1a56db', '#eef4ff'];
  const chip = (t: string, c = '#374151') => `<span style="display:inline-block;margin:0 6px 4px 0;padding:2px 10px;border-radius:999px;border:1px solid ${c}55;color:${c};font-size:12px;font-weight:600;background:#fff">${t}</span>`;
  const chips = [
    o.div ? chip(o.div === 'kreeda' ? 'MAS Kreeda' : 'MAS Active') : '',
    ...o.picks.map((x) => chip(`Pick ID <b style="font-family:Consolas,monospace">${esc(x.pick_id ?? '—')}</b> · ${esc(x.rid.split('~').slice(0, 3).join(' · '))}`, col)),
  ].join('');
  const opt = /^\s{2,}(\S.*?)\s{2,}→\s+(.*)$/;
  const lines = o.text.split('\n');
  let body = ''; let optBox: string[] = [];
  const flush = () => { if (optBox.length) { body += `<table style="border-collapse:collapse;margin:6px 0 10px">${optBox.join('')}</table>`; optBox = []; } };
  for (const ln of lines) {
    const m = opt.exec(ln);
    if (m) {
      const cmd = m[1].trim();
      const c2 = /^DELETE/i.test(cmd) ? '#b42318' : col;
      optBox.push(`<tr><td style="padding:3px 10px 3px 0;vertical-align:top"><span style="display:inline-block;font-family:Consolas,monospace;font-weight:700;font-size:13px;color:${c2};border:1.5px solid ${c2};border-radius:8px;padding:2px 8px;background:#fff">${esc(cmd)}</span></td><td style="padding:5px 0;color:#333;font-size:13px">${esc(m[2])}</td></tr>`);
      continue;
    }
    flush();
    if (!ln.trim()) { body += '<div style="height:6px"></div>'; continue; }
    if (/^\s{2,}/.test(ln)) body += `<div style="font-family:Consolas,monospace;font-size:12.5px;color:#333;white-space:pre-wrap">${esc(ln)}</div>`;
    else if (/^(Reply|Before Pick all matched runs|Please confirm)/i.test(ln)) body += `<div style="font-weight:700;color:${col};margin-top:4px">${esc(ln)}</div>`;
    else if (/^Plants in /.test(ln)) body += `<div style="font-size:12.5px;color:#444"><b>${esc(ln.split(':')[0])}:</b>${esc(ln.slice(ln.indexOf(':') + 1))}</div>`;
    else if (/^[A-Za-z][A-Za-z ()]{1,28}: /.test(ln)) { const i = ln.indexOf(': '); body += `<div style="color:#222"><b>${esc(ln.slice(0, i))}:</b> ${esc(ln.slice(i + 2))}</div>`; }
    else body += `<div style="color:#222">${esc(ln)}</div>`;
  }
  flush();
  return `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#222;max-width:820px">`
    + `<p style="margin:0 0 6px;color:#999;font-size:11px">[MAS Email auto]</p>`
    + `<div style="background:${bg};border:1px solid ${col}44;border-left:6px solid ${col};border-radius:12px;padding:10px 14px;margin-bottom:10px">`
    + `<div style="font-size:17px;font-weight:800;color:${col}">${icon} ${esc(label)}</div>${chips ? `<div style="margin-top:6px">${chips}</div>` : ''}</div>`
    + (o.err ? `<div style="background:#fdecea;border-radius:8px;padding:8px 12px;margin-bottom:8px;color:#b42318"><b>Your reply was not clear:</b> ${esc(o.err)}</div>` : '')
    + (o.files?.length ? `<div style="font-size:12.5px;color:#444;margin-bottom:8px">📎 ${o.files.map(esc).join(' · ')}</div>` : '')
    + `<div style="line-height:1.45">${body}</div>`
    + (o.table ?? '')
    + (o.link ? `<p style="margin:12px 0"><a href="${esc(o.link)}" style="background:${col};color:#fff;text-decoration:none;padding:7px 14px;border-radius:16px;font-weight:600">📦 Open the Packing List in the system</a></p>` : '')
    + `</div>`;
}
type InboxAnswer = { title: string; text: string; files: { name: string; mime: string; b64: string }[]; html?: string };
/** v239: ready mails — each with its subject and first line; "✉ New mail" opens it addressed to the Email auto mailbox */
const INBOX_TEMPLATES_RE = /^\s*(e-?mails?|templates?|mail\s*templates?|email\s*templates?|formats?)\s*[.!]?\s*$/i;
function inboxTemplates(bot: string, pick: string | null): { text: string; html: string; eml: { name: string; mime: string; b64: string }[] } {
  const c = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  const today = `${c.slice(8, 10)}.${c.slice(5, 7)}.${c.slice(0, 4)}`;
  const pk = pick || 'PK-yymmdd-nnnn';
  type T = { g: string; name: string; subject: string; body: string; note: string; reply?: boolean };
  const T: T[] = [
    { g: 'New work', name: 'New Pick (plan + reports)', subject: `PLAN <Plant> ${today}`, body: 'Plan and reports attached.', note: 'Attach the plan + ZMMBE + ZINSR + Korber Inventory + ZROLLMGT (or one .zip). The system asks the system and plant first.' },
    { g: 'New work', name: 'Missing reports for a Pick', subject: `REPORTS ${pk}`, body: 'Reports attached.', note: 'Attach the missing reports.' },
    { g: 'New work', name: 'Manual pick (picked outside the system)', subject: `MANUAL PICK ${today}`, body: 'Korber file of the pallets picked attached.', note: 'Attach the Korber Inventory file of only those pallets (Actual Qty = QTY taken).' },
    { g: 'New work', name: 'Packing List made outside', subject: `PL ${today}`, body: 'Packing List attached.', note: 'Attach the Packing List Excel — its pallets are saved as picked.' },
    { g: 'Run / delete a Pick', name: 'Run the Pick — the default', subject: `OK ${pk}`, body: `OK ${pk}`, note: 'Or reply OK to the plan report mail.' },
    { g: 'Run / delete a Pick', name: 'Run — Normal, cut roll tally', subject: `OK NORMAL TALLY ${pk}`, body: `OK NORMAL TALLY ${pk}`, note: '' },
    { g: 'Run / delete a Pick', name: 'Run — Normal, no tally', subject: `OK NORMAL NO TALLY ${pk}`, body: `OK NORMAL NO TALLY ${pk}`, note: '' },
    { g: 'Run / delete a Pick', name: 'Run — Offsite', subject: `OK OFFSITE ${pk}`, body: `OK OFFSITE ${pk}`, note: 'If Offsite is on in Settings → Pick rules.' },
    { g: 'Run / delete a Pick', name: 'Delete a Pick', subject: `DELETE ${pk}`, body: `DELETE ${pk}`, note: 'Cannot be undone. Only a Pick Email auto made.' },
    { g: 'Ask for data', name: 'Pick status', subject: `STATUS ${pk}`, body: `STATUS ${pk}`, note: '' },
    { g: 'Ask for data', name: 'Plan lines (CSV)', subject: `PLAN ${pk}`, body: `PLAN ${pk}`, note: '' },
    { g: 'Ask for data', name: 'Plan report (CSV)', subject: `REPORT ${pk}`, body: `REPORT ${pk}`, note: '' },
    { g: 'Ask for data', name: 'Picks (CSV)', subject: `PICKS ${pk}`, body: `PICKS ${pk}`, note: '' },
    { g: 'Ask for data', name: 'Packing List', subject: `PL ${pk}`, body: `PL ${pk}`, note: '' },
    { g: 'Ask for data', name: 'Picks of a day — MAS Active', subject: `DAY ${today}`, body: `DAY ${today}`, note: '' },
    { g: 'Ask for data', name: 'Picks of a day — MAS Kreeda', subject: `DAY ${today} KREEDA`, body: `DAY ${today} KREEDA`, note: '' },
    { g: 'Ask for data', name: 'One SO line', subject: 'SO <SO number> LI <LI>', body: 'SO <SO number> LI <LI>', note: '' },
    { g: 'Ask for data', name: 'Plants', subject: 'PLANTS', body: 'PLANTS', note: '' },
    { g: 'Ask for data', name: 'The Email guide', subject: 'HELP', body: 'HELP', note: '' },
    { g: 'Ask for data', name: 'These templates again', subject: 'EMAIL', body: 'EMAIL', note: '' },
    { g: 'Replies to a question (reply all to that mail)', name: 'System / plant as found', subject: '(reply)', body: 'OK', note: 'To the question before the upload.', reply: true },
    { g: 'Replies to a question (reply all to that mail)', name: 'Another plant — MAS Active', subject: '(reply)', body: 'ACTIVE <plant>', note: '', reply: true },
    { g: 'Replies to a question (reply all to that mail)', name: 'A plant of MAS Kreeda', subject: '(reply)', body: 'KREEDA <plant>', note: '', reply: true },
  ];
  const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const mailto = (x: T) => `mailto:${encodeURIComponent(bot).replace(/%40/g, '@')}?subject=${encodeURIComponent(x.subject)}&body=${encodeURIComponent(x.body)}`;
  const groups = Array.from(new Set(T.map((x) => x.g)));
  const text = [
    `Email templates${pick ? ` (filled in for ${pick})` : ' — put the Pick ID in place of PK-yymmdd-nnnn'}`,
    `Send a new mail to ${bot || 'this mailbox'} with the subject below (the first line can be the same), or reply all with it.`,
    ...groups.flatMap((g) => ['', `== ${g} ==`, ...T.filter((x) => x.g === g).map((x) => `  ${x.name}:  ${x.reply ? `reply  ${x.body}` : `subject  ${x.subject}`}${x.note ? `   (${x.note})` : ''}`)]),
  ].join('\n');
  // v241: easier to tell apart — each group has its colour and icon, the command is a big pill, the .eml files are named by group
  const G: Record<string, { icon: string; color: string; bg: string; tag: string }> = {
    'New work': { icon: '📥', color: '#1a56db', bg: '#eef4ff', tag: 'NEW' },
    'Run / delete a Pick': { icon: '▶️', color: '#0e7c3a', bg: '#ecfbf1', tag: 'RUN' },
    'Ask for data': { icon: '📊', color: '#6b21a8', bg: '#f6efff', tag: 'DATA' },
    'Replies to a question (reply all to that mail)': { icon: '↩️', color: '#555', bg: '#f4f4f4', tag: 'REPLY' },
  };
  const tagOf = (x: T) => (x.name.startsWith('Delete') ? 'DELETE' : G[x.g].tag);
  const card = (x: T) => {
    const g = G[x.g]; const del = x.name.startsWith('Delete');
    const col = del ? '#b42318' : g.color;
    const cmd = x.reply ? x.body : x.subject;
    return `<tr><td style="padding:8px 10px;border-top:1px solid #e6e6e6;vertical-align:top;width:46%">`
      + `<div style="font-weight:600;font-size:14px;color:#111">${esc(x.name)}</div>${x.note ? `<div style="color:#666;font-size:12px;margin-top:2px">${esc(x.note)}</div>` : ''}</td>`
      + `<td style="padding:8px 10px;border-top:1px solid #e6e6e6;vertical-align:top"><span style="display:inline-block;font-family:Consolas,monospace;font-weight:700;font-size:13px;color:${col};background:#fff;border:1.5px solid ${col};border-radius:8px;padding:3px 8px">${esc(cmd)}</span></td>`
      + `<td style="padding:8px 10px;border-top:1px solid #e6e6e6;vertical-align:top;white-space:nowrap;text-align:right">${x.reply ? '<span style="color:#777;font-size:12px">reply all to that mail</span>' : `<a href="${esc(mailto(x))}" style="background:${col};color:#fff;text-decoration:none;padding:5px 12px;border-radius:14px;font-size:12px;font-weight:600">✉ New mail</a>`}</td></tr>`;
  };
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#222;max-width:860px">`
    + `<p style="margin:0 0 6px;color:#999;font-size:11px">[MAS Email auto]</p>`
    + `<div style="background:#1f2937;color:#fff;border-radius:12px;padding:12px 16px;margin-bottom:12px"><div style="font-size:18px;font-weight:700">📝 Email templates</div>`
    + `<div style="font-size:13px;opacity:.9;margin-top:4px">${pick ? `Filled in for <b>${esc(pick)}</b>.` : 'Put the Pick ID in place of <b>PK-yymmdd-nnnn</b>.'} Press <b>✉ New mail</b>, or open the attached <b>.eml</b> of the task (Outlook opens it as a new mail). Change the &lt;…&gt; parts, attach files where it says, send.</div></div>`
    + `<p style="margin:0 0 10px;font-size:12px">${groups.map((g) => `<span style="display:inline-block;margin:0 6px 4px 0;padding:2px 10px;border-radius:999px;background:${G[g].bg};color:${G[g].color};font-weight:600">${G[g].icon} ${G[g].tag} · ${esc(g.replace(/ \(.*\)$/, ''))}</span>`).join('')}<span style="display:inline-block;padding:2px 10px;border-radius:999px;background:#fdecea;color:#b42318;font-weight:600">🗑️ DELETE</span></p>`
    + groups.map((g) => `<div style="border:1px solid ${G[g].color}33;border-left:5px solid ${G[g].color};border-radius:10px;background:${G[g].bg};margin:0 0 12px;overflow:hidden">`
      + `<div style="padding:8px 12px;font-size:15px;font-weight:700;color:${G[g].color}">${G[g].icon} ${esc(g)}</div>`
      + `<table style="border-collapse:collapse;width:100%;background:#fff">${T.filter((x) => x.g === g).map(card).join('')}</table></div>`).join('')
    + `<p style="color:#777;font-size:12px;margin-top:6px">Only the planner team's addresses can use these. Real SO / stock data: internal use only.</p></div>`;
  // v240: each ready mail as an .eml file too — Outlook opens it as a new mail (X-Unsent), To and Subject filled in.
  // v241: named "NEW - …", "RUN - …", "DATA - …", "DELETE - …"; the mail shows what it does under the command line
  const enc8 = new TextEncoder();
  const hdr = (v: string) => (/^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${b64Bytes(enc8.encode(v))}?=`);
  const eml = T.filter((x) => !x.reply).map((x) => {
    const tg = tagOf(x); const g = G[x.g]; const col = tg === 'DELETE' ? '#b42318' : g.color;
    const hb = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px">${esc(x.body)}<br><br>`
      + `<div style="border-left:4px solid ${col};background:${g.bg};padding:8px 12px;border-radius:6px;color:#333;font-size:12px">`
      + `<b style="color:${col}">${g.icon} ${tg} · ${esc(x.name)}</b><br>The first line above is what the system reads — keep it.${x.note ? `<br>${esc(x.note)}` : ''}<br>MAS Email auto template</div></div>`;
    const bd = `mas-${Math.random().toString(36).slice(2)}`;
    const raw = [
      ...(bot ? [`To: ${bot}`] : []), `Subject: ${hdr(x.subject)}`, 'X-Unsent: 1', 'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${bd}"`, '',
      `--${bd}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: 8bit', '',
      x.body, '', `(${tg} · ${x.name}${x.note ? ' — ' + x.note : ''})`, '',
      `--${bd}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: 8bit', '',
      hb, '', `--${bd}--`, '',
    ].join('\r\n');
    const nm = x.name.replace(/^Run the Pick — /, '').replace(/^Run — /, '').replace(/^Delete a Pick$/, 'Pick').replace(/[—–]/g, '-').replace(/[^A-Za-z0-9 ()+.,-]+/g, '').replace(/\s+/g, ' ').trim();
    return { name: `${tg} - ${nm}${pick && /PK-/.test(x.subject) ? ` - ${pick}` : ''}.eml`, mime: 'application/octet-stream', b64: b64Bytes(enc8.encode(raw)) };
  });
  return { text, html, eml };
}
/** v250: AI in Email auto — what a planner's mail text says (system, plant, day, pick kind), as a hint the person confirms */
type AiHint = { div: InboxDiv | null; plant: string | null; day: string | null; kind: 'normal' | 'offsite' | null; tally: boolean | null; note: string | null };
const aiToday = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
/** one Workers AI call within the daily limit — null when AI is off, not connected, over the limit or fails (mail work goes on) */
async function aiAsk(env: Env, system: string, user: string, maxTokens = 600, need: 'mail' | 'help' = 'help'): Promise<string | null> {
  if (!env.AI) return null;
  const c = await aiCfg(env);
  if (!c.on || (need === 'mail' && !c.mail)) return null;
  const key = `c_ai_use_${now().slice(0, 10)}`;
  const used = Number((await udb(env).prepare('SELECT v FROM config WHERE k = ?').bind(key).first<{ v: string }>())?.v || 0);
  if (used >= c.daily) return null;
  await udb(env).prepare("INSERT INTO config (k, v) VALUES (?1, '1') ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + 1").bind(key).run();
  try { return aiText(await env.AI.run(AI_MODEL, { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: maxTokens, temperature: 0.1 })) || null; }
  catch { return null; }
}
const aiJson = (t: string | null): Record<string, unknown> | null => { if (!t) return null; const m = /\{[\s\S]*\}/.exec(t); if (!m) return null; try { return JSON.parse(m[0]) as Record<string, unknown>; } catch { return null; } };
const plantRefs = async (env0: Env) => {
  const out: Partial<Record<InboxDiv, { code: string; name: string | null }[]>> = {};
  for (const d of ['active', 'kreeda'] as InboxDiv[]) {
    if (d === 'kreeda' && !env0.DB_KREEDA) continue;
    try { out[d] = (await inboxEnv(env0, d).DB.prepare('SELECT code, name FROM plant_info ORDER BY sort, code').all<{ code: string; name: string | null }>()).results; } catch { /* */ }
  }
  return out;
};
async function aiMailHint(env0: Env, subject: string, body: string, files: string[]): Promise<AiHint | null> {
  if (!(subject + body).trim()) return null;
  const plants = await plantRefs(env0);
  const sys = 'You read a planner\'s e-mail to a warehouse pick system and return ONLY a JSON object, no other text: '
    + '{"system":"active"|"kreeda"|null,"plant":"<plant code from the list>"|null,"date":"YYYY-MM-DD"|null,"kind":"normal"|"offsite"|null,"tally":true|false|null,"note":"<one short English sentence of anything else asked, or null>"}. '
    + 'Use null for anything the mail does not clearly say. The plant must be one of the listed codes (match by name or code; Sinhala or Singlish text too). '
    + '"MAS Kreeda"/"Kreeda" = kreeda, "MAS Active"/"Active" = active. "today"/"ada"/"අද" = the given today, "tomorrow"/"heta"/"හෙට" = the next day. Dates like 25.11.2026 are day.month.year. '
    + '"offsite" pick = kind offsite; "no tally"/"tally epa" = tally false.';
  const user = JSON.stringify({ today: aiToday(), plants, subject: subject.slice(0, 300), body: body.slice(0, 2500), files: files.slice(0, 20) });
  const j = aiJson(await aiAsk(env0, sys, user, 300, 'mail'));
  if (!j) return null;
  const div: InboxDiv | null = j.system === 'kreeda' && plants.kreeda ? 'kreeda' : j.system === 'active' ? 'active' : null;
  const code = String(j.plant ?? '').trim().toUpperCase();
  // the plant must be a real plant (of the system the mail names, else of either — MAS Active first)
  const inDiv = (d: InboxDiv) => (plants[d] || []).some((p) => p.code.toUpperCase() === code);
  const pdiv: InboxDiv | null = !code ? null : div && inDiv(div) ? div : inDiv('active') ? 'active' : inDiv('kreeda') ? 'kreeda' : null;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(j.date ?? '')) && !Number.isNaN(Date.parse(String(j.date))) ? String(j.date) : null;
  const h: AiHint = { div: div ?? pdiv, plant: pdiv ? code : null, day, kind: j.kind === 'offsite' ? 'offsite' : j.kind === 'normal' ? 'normal' : null, tally: j.tally === true ? true : j.tally === false ? false : null, note: j.note ? String(j.note).slice(0, 200) : null };
  return h.div || h.plant || h.day || h.kind || h.tally !== null || h.note ? h : null;
}
const AI_CMDS = ['STATUS', 'PLAN', 'REPORT', 'PICKS', 'PL', 'DAY', 'SO', 'PLANTS', 'HELP', 'EMAIL'];
/** v250: a mail the system did not understand by its keywords → what it asks (a data question → the same answer as the keyword) */
async function aiRoute(env0: Env, text: string, subject: string, th: { uid: string | null; waiting: string | null }): Promise<{ cmd: string; args: string; action: string | null; kind: string | null; tally: boolean | null; plant: string | null; lang: 'si' | 'en' } | null> {
  const plants = await plantRefs(env0);
  const sys = 'You route an e-mail sent to a warehouse pick system (MAS) to ONE of its read-only commands, and return ONLY JSON: '
    + '{"cmd":"STATUS|PLAN|REPORT|PICKS|PL|DAY|SO|PLANTS|HELP|EMAIL|NONE","args":"<arguments>","action":"OK|DELETE|null","kind":"normal|offsite|null","tally":true|false|null,"plant":"<plant code>|null","lang":"si|en"}. '
    + 'Commands: STATUS <PickID> = how a Pick stands (lines, picked, balance, reports); PLAN <PickID> = its plan lines; REPORT <PickID> = its plan report; '
    + 'PICKS <PickID> = picked rolls; PL <PickID> = its Packing List; DAY <dd.mm.yyyy> [KREEDA] = the Picks of a day; SO <so> [LI <li>] = an SO line\'s plans and picks; '
    + 'PLANTS = the plants; HELP = the guide; EMAIL = mail templates. A Pick ID looks like PK-261201-0008; if the mail does not give one, leave it out (the thread\'s Pick is used). '
    + '"today"/"ada"/"අද" = the given today; write dates as dd.mm.yyyy. '
    + 'action: OK only if the mail clearly asks to run / confirm the pick or the upload; DELETE only if it clearly asks to delete / cancel the Pick (these are never done from your answer — the person is asked to confirm). '
    + 'cmd NONE when the mail is not a question to the system (thanks, a note to people, a signature). lang = si if the mail is in Sinhala or Singlish, else en.';
  const user = JSON.stringify({ today: aiToday(), thread_pick_id: th.uid, thread_waits_for: th.waiting, plants, subject: subject.slice(0, 300), mail: text.slice(0, 2500) });
  const j = aiJson(await aiAsk(env0, sys, user, 200, 'mail'));
  if (!j) return null;
  const cmd = String(j.cmd ?? '').toUpperCase();
  const args = String(j.args ?? '').replace(/[^A-Za-z0-9 .\-/:]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  const action = j.action === 'OK' || j.action === 'DELETE' ? String(j.action) : null;
  if (!AI_CMDS.includes(cmd) && !action) return null;
  const code = String(j.plant ?? '').trim().toUpperCase();
  const plant = code && Object.values(plants).some((l) => (l || []).some((p) => p.code.toUpperCase() === code)) ? code : null;
  return { cmd: AI_CMDS.includes(cmd) ? cmd : 'NONE', args, action, kind: j.kind === 'offsite' || j.kind === 'normal' ? String(j.kind) : null, tally: j.tally === true ? true : j.tally === false ? false : null, plant, lang: j.lang === 'si' ? 'si' : 'en' };
}
/** v250: a short summary of the system's answer, in the mail's language — from that answer only */
async function aiSummary(env0: Env, question: string, answer: string, lang: 'si' | 'en'): Promise<string | null> {
  const sys = (lang === 'si'
    ? 'පහත system answer එකේ තියෙන දේවල් විතරක් පාවිච්චි කරලා, ප්‍රශ්නයට සරල සිංහලෙන් (සිංහල අකුරින්) bullet 2–4කින් උත්තර දෙන්න. SO, Pick ID, QTY, rolls, Korber වගේ වචන ඉංග්‍රීසියෙන්ම තියන්න. '
      + 'ගණන් answer එකේ තියෙන විදිහටම ලියන්න; අලුතින් ගණන් හදන්න හෝ ගණනය කරන්න එපා. Answer එකේ නැති දෙයක් නම් "system answer එකේ නැහැ" කියන්න.'
    : 'Answer the question in 2–4 short bullets using ONLY the system answer below. Copy numbers exactly; never compute or invent numbers. If it is not in the answer, say so.');
  return aiAsk(env0, sys, JSON.stringify({ question: question.slice(0, 1500), system_answer: answer.slice(0, 5000) }), 400, 'mail');
}

/** v236: a data question by mail → the answer (null: not a question) */
async function inboxQuery(env0: Env, text: string, th: { rid: string | null; div: InboxDiv; bot?: string }): Promise<InboxAnswer | null> {
  const t = text.trim().replace(/^(re|fw|fwd)\s*:\s*/gi, '').trim();
  // v239: EMAIL — the ready mail templates (filled in with the thread's Pick ID, or the one in the line)
  if (INBOX_TEMPLATES_RE.test(t) || /^\s*(e-?mails?|templates?)\s+PK-\d{6}-\d{3,6}\s*$/i.test(t)) {
    const hit = await inboxRidOf(env0, t);
    const rid = hit?.rid ?? th.rid?.split(',')[0] ?? null; const d = hit?.div ?? th.div;
    const uid = rid ? (await ensureUids(inboxEnv(env0, d), [rid])).get(rid) ?? null : null;
    const tp = inboxTemplates(String(th.bot ?? ''), uid);
    return { title: 'Email templates', text: tp.text + '\n\nEach ready mail is attached as an .eml file too (Outlook opens it as a new mail).', html: tp.html, files: tp.eml };
  }
  const w = (/^[A-Za-z?]+/.exec(t)?.[0] ?? '').toUpperCase();
  const cmd = ({ HELP: 'HELP', GUIDE: 'HELP', MENU: 'HELP', '?': 'HELP', STATUS: 'STATUS', PLAN: 'PLAN', REPORT: 'REPORT', PICKS: 'PICKS', PL: 'PL', DAY: 'DAY', SO: 'SO', PLANTS: 'PLANTS' } as Record<string, string>)[w];
  if (!cmd) return null;
  const up = ` ${t.toUpperCase()} `;
  const divAsked: InboxDiv | null = up.includes(' KREEDA ') ? 'kreeda' : up.includes(' ACTIVE ') ? 'active' : null;
  const SYS = (d: InboxDiv) => (d === 'kreeda' ? 'MAS Kreeda' : 'MAS Active');
  const tok = await signToken(env0, { u: 'email-auto', role: 'viewer', exp: Date.now() + 120e3 } as Session);
  const call = async (d: InboxDiv, path: string, h: (e: Env, r: Request) => Promise<Response>) => {
    const r = await h(inboxEnv(env0, d), new Request(`https://mail${path}`, { headers: { Authorization: `Bearer ${tok}` } }));
    return (await r.json()) as Row;
  };
  if (cmd === 'HELP') return { title: 'Email guide', text: INBOX_GUIDE, files: [] };
  if (cmd === 'PLANTS') {
    const out: string[] = [];
    for (const d of (divAsked ? [divAsked] : ['active', 'kreeda']) as InboxDiv[]) {
      if (d === 'kreeda' && !env0.DB_KREEDA) continue;
      const ps = (await inboxEnv(env0, d).DB.prepare('SELECT code, name FROM plant_info ORDER BY sort, code').all<Row>()).results;
      out.push(`Plants in ${SYS(d)}: ${ps.map((p) => (p.name && String(p.name).toUpperCase().replace(/[^A-Z0-9]/g, '') !== String(p.code) ? `${p.code} (${p.name})` : p.code)).join(', ') || '(none)'}`);
    }
    return { title: 'Plants', text: out.join('\n'), files: [] };
  }
  if (cmd === 'DAY') {
    const day = dateIn(t);
    if (!day) return { title: 'DAY', text: 'Which day? e.g. DAY 25.11.2026 (add KREEDA for MAS Kreeda).', files: [] };
    const d = divAsked ?? th.div;
    const r = await call(d, `/api/rounds?day=${day}`, handleRounds) as { rounds?: Row[] };
    const picked = new Map((await inboxEnv(env0, d).DB.prepare("SELECT week, COUNT(DISTINCT so || '|' || li || '|' || item) n, ROUND(SUM(qty), 3) q, COUNT(DISTINCT pallet) rolls FROM picks WHERE week LIKE ? || '~%' AND cancelled_at IS NULL GROUP BY week").bind(day).all<Row>()).results.map((x) => [String(x.week), x]));
    const rs = r.rounds ?? [];
    const lines = rs.map((x) => { const pk = picked.get(String(x.id)); return `  ${x.pick_uid ?? '—'}  ${x.plant ?? ''} Pick ${x.round} · ${x.lines ?? 0} lines · QTY ${x.qty ?? 0} · picked ${pk ? `${pk.n} lines, ${pk.rolls} rolls, QTY ${pk.q}` : 'nothing yet'} · reports: ${(x.reports as string[] | undefined)?.join(', ') || '—'}`; });
    return { title: `Day ${day}`, text: `${SYS(d)} · ${day} — ${rs.length} Pick${rs.length === 1 ? '' : 's'}\n${lines.join('\n') || '  (no Pick that day)'}\n\nReply STATUS PK-… (or PLAN / PICKS / PL PK-…) for one of them.`, files: [] };
  }
  if (cmd === 'SO') {
    const so = normId(/\bSO\s*[:#]?\s*([A-Z0-9]+)/i.exec(t)?.[1] ?? '');
    const li = normId(/\bLI\s*[:#]?\s*(\d+)/i.exec(t)?.[1] ?? '') || null;
    if (!so) return { title: 'SO', text: 'Which SO? e.g. SO 2000368441 LI 10', files: [] };
    const out: string[] = []; const rows: Row[] = [];
    for (const d of (divAsked ? [divAsked] : ['active', 'kreeda']) as InboxDiv[]) {
      if (d === 'kreeda' && !env0.DB_KREEDA) continue;
      const db = inboxEnv(env0, d).DB;
      const plan = (await db.prepare('SELECT week, date, plant, so, li, item, qty FROM plan WHERE so = ?1 AND (?2 IS NULL OR li = ?2) ORDER BY date DESC, week DESC LIMIT 60').bind(so, li).all<Row>()).results;
      const pk = new Map((await db.prepare('SELECT week, li, item, ROUND(SUM(qty), 3) q, COUNT(DISTINCT pallet) n FROM picks WHERE so = ?1 AND (?2 IS NULL OR li = ?2) AND cancelled_at IS NULL GROUP BY week, li, item').bind(so, li).all<Row>()).results.map((x) => [`${x.week}|${x.li}|${x.item}`, x]));
      const uids = await ensureUids(inboxEnv(env0, d), plan.map((x) => String(x.week)));
      for (const x of plan) {
        const p = pk.get(`${x.week}|${x.li}|${x.item}`);
        const row = { system: SYS(d), pick_id: uids.get(String(x.week)) ?? '', pick: x.week, date: x.date, plant: x.plant, so: x.so, li: x.li, item: x.item, qty: x.qty, picked: p ? p.q : 0, rolls: p ? p.n : 0, balance: Math.max(0, Math.round((Number(x.qty) - Number(p?.q ?? 0)) * 1000) / 1000) };
        rows.push(row as Row);
        out.push(`  ${row.pick_id || row.pick} · ${row.date} · ${row.plant} · LI ${row.li} · item ${row.item} · QTY ${row.qty} · picked ${row.picked} (${row.rolls} rolls) · balance ${row.balance}`);
      }
    }
    return { title: `SO ${so}${li ? ' LI ' + li : ''}`, text: `SO ${so}${li ? ` LI ${li}` : ''} — ${rows.length} plan line${rows.length === 1 ? '' : 's'} (newest first, 60 at most per system)\n${out.join('\n') || '  (not in any plan)'}`, files: rows.length ? [csvFile(`SO_${so}${li ? '_' + li : ''}`, ['system', 'pick_id', 'pick', 'date', 'plant', 'so', 'li', 'item', 'qty', 'picked', 'rolls', 'balance'], rows)] : [] };
  }
  // one Pick: its Pick ID in the text, else the Pick of this mail thread
  const hit = await inboxRidOf(env0, t);
  const rid = hit?.rid ?? th.rid?.split(',')[0] ?? null;
  const d: InboxDiv = hit?.div ?? th.div;
  if (!rid) return { title: cmd, text: `Which Pick? Reply in the thread of its Email auto mail, or give its Pick ID: ${cmd} PK-261201-0008 (DAY <date> lists the Pick IDs of a day).`, files: [] };
  const e = inboxEnv(env0, d);
  const uid = (await ensureUids(e, [rid])).get(rid) ?? '';
  const name = `${uid || rid}`.replace(/[^A-Za-z0-9-]+/g, '_');
  const head = `${SYS(d)} · Pick ID ${uid} · ${rid}`;
  if (cmd === 'STATUS' || cmd === 'PLAN') {
    const pp = await call(d, `/api/pullplan?type=day&day=${rid.slice(0, 10)}&round=${encodeURIComponent(rid)}`, handlePullPlan) as { rows?: Row[] };
    const rows = pp.rows ?? [];
    if (cmd === 'PLAN') {
      return { title: `Plan ${uid}`, text: `${head}\n${rows.length} plan lines — attached (CSV).`, files: rows.length ? [csvFile(`plan_${name}`, ['date', 'plant', 'so', 'li', 'item', 'qty', 'ur', 'qi', 'block', 'picked', 'picked_rolls', 'dispatched', 'balance', 'status', 'remarks'], rows)] : [] };
    }
    const n = (v: unknown) => Number(v ?? 0) || 0;
    const r3x = (v: number) => Math.round(v * 1000) / 1000;
    const qty = r3x(rows.reduce((a, x) => a + n(x.qty), 0)), pq = r3x(rows.reduce((a, x) => a + n(x.picked), 0));
    const bal = r3x(rows.reduce((a, x) => a + (x.balance === undefined || x.balance === null ? n(x.qty) - n(x.picked) : n(x.balance)), 0));
    const pl = rows.filter((x) => n(x.picked) > 0).length;
    const st = await call(d, `/api/pick/status?rid=${encodeURIComponent(rid)}`, (en, rq) => handlePick(en, rq, '/api/pick/status')) as { counts?: { src: string; n: number }[] };
    const rep = (st.counts ?? []).map((c) => `${c.src.toUpperCase()} ${c.n}`).join(' · ');
    const runs = (await e.DB.prepare('SELECT COUNT(*) n, MAX(started_at) at FROM pick_run WHERE rid = ?').bind(rid).first<Row>());
    const kept = await env0.MAIN!.prepare("SELECT f.name FROM inbox_file f JOIN inbox_mail m ON m.id = f.mail_id WHERE f.kind = 'pl' AND (',' || m.rid || ',') LIKE ? ORDER BY f.id DESC LIMIT 1").bind(`%,${rid},%`).first<Row>();
    return { title: `Status ${uid}`, text: [head, `Plan: ${rows.length} lines · QTY ${qty}`, `Picked: ${pl} line${pl === 1 ? '' : 's'} · QTY ${pq} · balance ${bal}`, `Reports (rows): ${rep || '—'}`, `Pick all matched runs: ${runs?.n ?? 0}${runs?.at ? ` (last ${String(runs.at).slice(0, 16).replace('T', ' ')} UTC)` : ''}`, `Packing List by mail: ${kept ? kept.name : 'none yet'}`].join('\n'), files: [] };
  }
  if (cmd === 'REPORT') {
    const r = await call(d, `/api/plan-report?rid=${encodeURIComponent(rid)}`, handlePlanReport) as { rows?: Row[]; name?: string; totals?: Row };
    const rows = (r.rows ?? []).map((x) => ({ UNIC: x.unic, SO: x.so, LI: x.li, 'ITEM CODE': x.item, DATE: x.date, QTY: x.qty, AVALABALE: x.avail, 'ALRADY SEND': x.sent, Pending: x.pending, 'POSIBAL PENDING': x.possible ?? '', QI: x.qi, BLOCK: x.block, 'TRANSFER NOTE': x.tn ?? '#N/A', 'TN-UR': x.tn_ur ?? 0, 'PICKED (system)': x.picked ?? '', 'BALANCE (system)': x.left ?? '', 'ASSIGNED (system)': x.assigned ?? '' }) as Row);
    const tt = r.totals ?? {};
    return { title: `Plan report ${uid}`, text: `${head}\nPlan report ${r.name ?? ''}: ${tt.lines ?? rows.length} lines · QTY ${tt.qty ?? ''} · ${tt.possibleLines ?? 0} possible pending · QI ${tt.qi ?? 0} · Block ${tt.block ?? 0} — attached (CSV).`, files: rows.length ? [csvFile(`${r.name ?? 'plan_report'}_${name}`, Object.keys(rows[0]), rows)] : [] };
  }
  if (cmd === 'PICKS') {
    const rows = (await e.DB.prepare('SELECT p.day pick_day, p.at, p.by_user, r.pick_no, r.kind, p.so, p.li, p.item, p.pallet, p.lot, p.insp_lot, p.batch, p.shade, p.qty, p.roll_qty, p.partial, p.tn, p.note FROM picks p LEFT JOIN pick_req r ON r.id = p.req_id WHERE p.week = ? AND p.cancelled_at IS NULL ORDER BY p.id LIMIT 20000').bind(rid).all<Row>()).results;
    const q = Math.round(rows.reduce((a, x) => a + Number(x.qty || 0), 0) * 1000) / 1000;
    return { title: `Picks ${uid}`, text: `${head}\n${rows.length} picked roll${rows.length === 1 ? '' : 's'} · QTY ${q}${rows.length ? ' — attached (CSV).' : ''}`, files: rows.length ? [csvFile(`picks_${name}`, Object.keys(rows[0]), rows)] : [] };
  }
  if (cmd === 'PL') {
    const f = await env0.MAIN!.prepare("SELECT f.id, f.name, f.mime FROM inbox_file f JOIN inbox_mail m ON m.id = f.mail_id WHERE f.kind = 'pl' AND (',' || m.rid || ',') LIKE ? ORDER BY f.id DESC LIMIT 1").bind(`%,${rid},%`).first<Row>();
    if (!f) return { title: `PL ${uid}`, text: `${head}\nNo Packing List was made by Email auto for this Pick yet — reply OK to the plan report mail, or download it on the Pick & Dispatch page.`, files: [] };
    return { title: `PL ${uid}`, text: `${head}\nThe Packing List made by Email auto: ${f.name} — attached.`, files: [{ name: String(f.name), mime: String(f.mime), b64: await inboxB64(inboxEnv(env0, 'active'), Number(f.id)) }] };
  }
  return null;
}

/** v235: a reply's first line → the choices it makes (null: not a reply to the question — e.g. "Thanks") */
function inboxParse(text: string, st: string, o: InboxOpts): { set: InboxOpts } | { err: string } | null {
  const t = ` ${text.toUpperCase().replace(/[^A-Z0-9\u0D80-\u0DFF]+/g, ' ').trim()} `;
  const sq = (v: string) => v.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const has = (w: string) => t.includes(` ${w} `);
  const yes = /^ (OK|OKAY|YES|CONFIRM|CONFIRMED|RUN|GO|PROCEED|UPLOAD) /.test(t) || /^\s*(ඔව්|හරි)/.test(text);
  const kind = has('OFFSITE') || has('OFF SITE') ? 'offsite' : has('NORMAL') ? 'normal' : null;
  const tally = has('NO TALLY') || has('NOTALLY') || has('WITHOUT TALLY') || has('DONT TALLY') ? false : has('TALLY') ? true : null;
  if (st === 'check') {
    const div: InboxDiv | null = has('KREEDA') ? 'kreeda' : has('ACTIVE') ? 'active' : null;
    const d = div ?? o.detected?.div ?? 'active';
    const list = o.plants?.[d] ?? [];
    const flat = sq(text);
    const hits = list.filter((p) => flat.includes(sq(p.code)) || (p.name && sq(p.name).length > 2 && flat.includes(sq(p.name))));
    // the longest name wins ("ASIALINE" in "ASIALINE2")
    const hit = hits.sort((a, b) => sq(b.code).length - sq(a.code).length)[0];
    if (!yes && !div && !hit && !kind) return null;
    if (d === 'kreeda' && !o.plants?.kreeda) return { err: 'MAS Kreeda is not set up for Email auto (no access, or not bound).' };
    if (o.usedOnly) return { set: { div: d, kind: kind ?? o.kind, tally: tally ?? o.tally } };
    let plant = hit?.code ?? null;
    if (!plant && o.detected?.plant && list.some((p) => p.code === o.detected!.plant)) plant = o.detected.plant;
    if (!plant) return { err: `Which plant of ${d === 'kreeda' ? 'MAS Kreeda' : 'MAS Active'}? Reply with its name, e.g. ${d.toUpperCase()} ${list[0]?.code ?? 'PLANT'}.` };
    return { set: { div: d, plant, kind: kind ?? o.kind, tally: tally ?? o.tally } };
  }
  if (st === 'confirm') {
    if (!yes && !kind) return null;
    const k = kind ?? o.kind ?? o.kindDefault ?? 'normal';
    if (k === 'offsite' && o.allowOffsite === false) return { err: 'Offsite pick is turned off in this system (Settings → Pick rules) — reply OK NORMAL.' };
    return { set: { kind: k, tally: k === 'offsite' ? false : tally ?? o.tally ?? true } };
  }
  return null;
}
const inboxPing = async (env: Env, id: number) => { if (env.HUB) { try { await env.HUB.get(env.HUB.idFromName(hubName(env))).fetch('https://hub/broadcast', { method: 'POST', body: JSON.stringify({ type: 'inbox', id }) }); } catch { /* the page reads again */ } } };

/**
 * v248: Sending Confirmation — the mail (.msg / .eml, with any other file) that confirms what goes to a plant on a day.
 * The main system keeps it with its plant and day (POST); everyone signed in — the MAS Plan Portal too — lists and downloads
 * it (GET); a new one is a notification (the bell) and a live "sending" message, so the portal shows it at once.
 */
const SEND_PART = 700000;
/**
 * v249: AI help (Cloudflare Workers AI) — explains, in Sinhala or English, why a plan line was not picked and what the
 * system's own suggestions are. It only writes words from the facts the system gives it (the line, the reason, the rolls
 * the system suggests): it never picks, never changes a rule, and the person still picks in the pick window, with every check.
 * Off until an Admin turns it on (Settings → AI help) — company data goes to Cloudflare's AI. A daily limit keeps it in the
 * free allowance (10,000 Neurons a day).
 */
const AI_MODEL = '@cf/google/gemma-4-26b-a4b-it';
type AiCfg = { on: boolean; lang: 'si' | 'en'; daily: number; mail: boolean };
async function aiCfg(env: Env): Promise<AiCfg> {
  const rs = (await udb(env).prepare("SELECT k, v FROM config WHERE k IN ('ai_on', 'ai_lang', 'ai_daily', 'ai_mail')").all<{ k: string; v: string }>()).results;
  const g = (k: string) => rs.find((x) => x.k === k)?.v;
  return { on: g('ai_on') === '1', lang: g('ai_lang') === 'en' ? 'en' : 'si', daily: Math.max(1, Math.min(2000, Number(g('ai_daily') || 200) || 200)), mail: g('ai_mail') === '1' };
}
const AI_SYS: Record<'si' | 'en', string> = {
  si: 'ඔබ MAS warehouse එකේ fabric roll pick කරන අයට උදව් කරන සහායකයෙක්. සරල සිංහලෙන් (සිංහල අකුරින්) පැහැදිලි කරන්න. SO, LI, Material, ZMMBE, ZINSR, ZCOMENT, ZROLLMGT, Korber, pallet, roll, lot, batch, shade, UR, QTY වගේ වචන ඉංග්‍රීසියෙන්ම තියන්න. '
    + 'දීලා තියෙන JSON එකේ තියෙන දේවල් විතරක් පාවිච්චි කරන්න — අලුතින් ගණන්, pallet අංක, rules හෝ හේතු හදන්න එපා. ගණන් JSON එකේ තියෙන විදිහටම ලියන්න. '
    + 'Pick එක කළා කියලා කවදාවත් කියන්න එපා: pick කරන්නේ user, system එකේ pick window එකෙන්, checks සියල්ලම එක්ක. '
    + 'කෙටි bullet 3–6ක් ලියන්න: (1) pick නොවුණේ ඇයි, (2) කලින් යවලා තියෙනවද — earlier_picks_of_this_so_li_item / already_sent_zmmbe_plant_locations තියෙනවා නම් Pick ID, දිනය සහ QTY එක්ක කියන්න (Sending Confirmation එකක් තියෙනවා නම් ඒකත්), (3) system එක යෝජනා කරන rolls, (4) pick කරන්න කලින් check කරන්න ඕනේ දේ. Markdown headings එපා.',
  en: 'You help the people who pick fabric rolls in the MAS warehouse. Explain in plain, short English. Use ONLY the facts in the JSON — never invent numbers, pallet IDs, rules or reasons; '
    + 'copy numbers exactly. Never say a pick was made: the user picks in the system\'s pick window, with all its checks. '
    + 'Write 3–6 short bullets: (1) why it was not picked, (2) whether it was sent before — if earlier_picks_of_this_so_li_item or already_sent_zmmbe_plant_locations are given, name the Pick IDs, dates and QTY (and a Sending Confirmation if any), (3) the rolls the system suggests, (4) what to check before picking. No headings.',
};
function aiText(r: unknown): string {
  const x = r as { response?: unknown; result?: { response?: unknown }; choices?: { message?: { content?: unknown } }[]; output_text?: unknown };
  const t = x?.response ?? x?.result?.response ?? x?.choices?.[0]?.message?.content ?? x?.output_text;
  return typeof t === 'string' ? t.replace(/<think>[\s\S]*?<\/think>/g, '').trim() : '';
}
async function handleAi(env: Env, req: Request, p: string) {
  if (p === '/api/ai/settings') {
    if (req.method === 'POST') {
      const s = await requireUser(env, req, 'admin');
      const b = (await req.json().catch(() => ({}))) as { on?: boolean; lang?: string; daily?: number; mail?: boolean };
      const c: AiCfg = { on: !!b.on, lang: b.lang === 'en' ? 'en' : 'si', daily: Math.max(1, Math.min(2000, Math.round(Number(b.daily) || 200))), mail: !!b.mail };
      const up1 = (k: string, v: string) => udb(env).prepare('INSERT INTO config (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, v);
      await udb(env).batch([up1('ai_on', c.on ? '1' : '0'), up1('ai_lang', c.lang), up1('ai_daily', String(c.daily)), up1('ai_mail', c.mail ? '1' : '0'),
        udb(env).prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'settings', `AI help ${c.on ? 'on' : 'off'} · ${c.lang === 'si' ? 'Sinhala' : 'English'} · ${c.daily} a day · Email auto AI ${c.mail ? 'on' : 'off'}`)]);
      return json({ ok: true, ...c, bound: !!env.AI });
    }
    await requireUser(env, req, 'viewer');
    const c = await aiCfg(env);
    const used = await udb(env).prepare('SELECT v FROM config WHERE k = ?').bind(`c_ai_use_${now().slice(0, 10)}`).first<{ v: string }>();
    return json({ ...c, bound: !!env.AI, model: AI_MODEL, used: Number(used?.v || 0) });
  }
  if (p === '/api/ai/explain' && req.method === 'POST') {
    await requireUser(env, req, 'viewer');
    const c = await aiCfg(env);
    if (!c.on) throw new HttpError(403, 'AI help is off. An Admin can turn it on in Settings → AI help.');
    if (!env.AI) throw new HttpError(412, 'Workers AI is not connected to the Worker: Cloudflare → Workers → this Worker → Settings → Bindings → Add → Workers AI, name AI.');
    const b = (await req.json().catch(() => ({}))) as { facts?: unknown; lang?: string };
    const facts = JSON.stringify(b.facts ?? {});
    if (facts.length < 10) throw new HttpError(400, 'Nothing to explain.');
    if (facts.length > 12000) throw new HttpError(413, 'Too much to explain at once.');
    const lang: 'si' | 'en' = b.lang === 'en' ? 'en' : b.lang === 'si' ? 'si' : c.lang;
    // the daily limit (UTC day, as Cloudflare's free allowance)
    const key = `c_ai_use_${now().slice(0, 10)}`;
    const used = Number((await udb(env).prepare('SELECT v FROM config WHERE k = ?').bind(key).first<{ v: string }>())?.v || 0);
    if (used >= c.daily) throw new HttpError(429, `Today's AI limit (${c.daily}) is used — it starts again at 05:30 (Sri Lanka time).`);
    await udb(env).prepare("INSERT INTO config (k, v) VALUES (?1, '1') ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + 1").bind(key).run();
    let text = '';
    try {
      const r = await env.AI.run(AI_MODEL, { messages: [{ role: 'system', content: AI_SYS[lang] }, { role: 'user', content: facts }], max_tokens: 700, temperature: 0.2 });
      text = aiText(r);
    } catch (e) {
      throw new HttpError(502, `Workers AI did not answer: ${e instanceof Error ? e.message.slice(0, 200) : 'error'}`);
    }
    if (!text) throw new HttpError(502, 'Workers AI gave no answer — try again.');
    return json({ text, lang, model: AI_MODEL, used: used + 1, daily: c.daily });
  }
  throw new HttpError(404, 'Not found.');
}

/**
 * v251: an SO line's earlier Picks — the plans of the same SO / LI / Item in other Picks of this system, what was picked
 * for them (and when), and a Sending Confirmation saved for that plant and day. Read only: Pick & Dispatch → Manual pick
 * suggestions shows it ("sent before") and the AI help gets it as facts.
 */
async function handleSoHistory(env: Env, req: Request) {
  await requireUser(env, req, 'viewer');
  const u = new URL(req.url);
  const so = normId(u.searchParams.get('so') ?? ''), li = normId(u.searchParams.get('li') ?? '') || null, item = normId(u.searchParams.get('item') ?? '') || null;
  const except = u.searchParams.get('except') || '';
  if (!so) throw new HttpError(400, 'Which SO?');
  const plan = (await env.DB.prepare('SELECT week, date, plant, li, item, ROUND(SUM(qty), 3) qty FROM plan WHERE so = ?1 AND (?2 IS NULL OR li = ?2) AND (?3 IS NULL OR item = ?3) AND week <> ?4 GROUP BY week, li, item ORDER BY date DESC, week DESC LIMIT 30')
    .bind(so, li, item, except).all<Row>()).results;
  const pk = (await env.DB.prepare('SELECT week, li, item, ROUND(SUM(qty), 3) q, COUNT(DISTINCT pallet) n, MAX(at) last, GROUP_CONCAT(DISTINCT pallet) pallets FROM picks WHERE so = ?1 AND (?2 IS NULL OR li = ?2) AND (?3 IS NULL OR item = ?3) AND cancelled_at IS NULL AND COALESCE(week, \'\') <> ?4 GROUP BY week, li, item')
    .bind(so, li, item, except).all<Row>()).results;
  const pmap = new Map(pk.map((x) => [`${x.week}|${x.li}|${x.item}`, x]));
  const weeks = Array.from(new Set([...plan.map((x) => String(x.week)), ...pk.map((x) => String(x.week ?? ''))].filter(Boolean)));
  const uids = await ensureUids(env, weeks);
  let sends: Row[] = [];
  try {
    const keys = Array.from(new Set(plan.map((x) => `${String(x.plant ?? '').toUpperCase()}|${x.date}`)));
    if (keys.length) sends = (await env.DB.prepare("SELECT id, plant, day, title, at FROM send_conf WHERE (UPPER(plant) || '|' || day) IN (SELECT value FROM json_each(?1)) ORDER BY id DESC LIMIT 30").bind(JSON.stringify(keys)).all<Row>()).results;
  } catch { /* before schema 49 */ }
  const rows = plan.map((x) => {
    const p = pmap.get(`${x.week}|${x.li}|${x.item}`); pmap.delete(`${x.week}|${x.li}|${x.item}`);
    const sc = sends.filter((y) => String(y.plant).toUpperCase() === String(x.plant ?? '').toUpperCase() && y.day === x.date);
    return { pick_id: uids.get(String(x.week)) ?? '', week: x.week, date: x.date, plant: x.plant, li: x.li, item: x.item, plan_qty: Number(x.qty) || 0, picked: p ? Number(p.q) : 0, rolls: p ? Number(p.n) : 0, last: p?.last ?? null,
      pallets: p?.pallets ? String(p.pallets).split(',').slice(0, 8) : [], sending: sc.map((y) => ({ id: y.id, title: y.title, at: y.at })) };
  });
  // picks of a Pick with no plan line of it (a plan replaced later)
  for (const p of pmap.values()) rows.push({ pick_id: uids.get(String(p.week)) ?? '', week: p.week, date: String(p.week ?? '').slice(0, 10), plant: null, li: p.li, item: p.item, plan_qty: 0, picked: Number(p.q), rolls: Number(p.n), last: p.last ?? null, pallets: p.pallets ? String(p.pallets).split(',').slice(0, 8) : [], sending: [] });
  const r3 = (v: number) => Math.round(v * 1000) / 1000;
  return json({ so, li, item, rows, picked: r3(rows.reduce((t, x) => t + x.picked, 0)), rolls: rows.reduce((t, x) => t + x.rolls, 0) });
}

/**
 * v252: Pick learning — the system's own model, learnt from how people pick by hand. Each manual pick in the pick window
 * sends what it offered (each roll's features) and what was chosen; an Admin trains the model in the browser (Settings →
 * Pick learning) and saves its weights here. The model only ranks the rolls the system already offers (a ⭐ in Manual pick
 * suggestions): it never picks and never changes a rule. Nothing leaves the system.
 */
async function handleLearn(env: Env, req: Request, p: string) {
  const u = new URL(req.url);
  if (p === '/api/learn/event' && req.method === 'POST') {
    const s = await requireUser(env, req, 'editor');
    const b = (await req.json().catch(() => ({}))) as { week?: string; key?: string; kind?: string; fv?: number; left?: number; chosen?: unknown; cands?: unknown };
    const chosen = (Array.isArray(b.chosen) ? b.chosen : []).map((x) => String(x).slice(0, 60)).slice(0, 60);
    const cands = (Array.isArray(b.cands) ? b.cands : []).slice(0, 80).map((c) => {
      const x = c as { p?: unknown; t?: unknown; f?: unknown };
      return { p: String(x.p ?? '').slice(0, 60), t: String(x.t ?? '').slice(0, 12), f: (Array.isArray(x.f) ? x.f : []).slice(0, 40).map((v) => Math.round((Number(v) || 0) * 1e4) / 1e4) };
    }).filter((c) => c.p);
    if (!chosen.length || cands.length < 2) return json({ ok: true, skipped: true });
    await env.DB.prepare('INSERT INTO learn_event (at, by_user, week, line, kind, fv, left_qty, chosen, cands) VALUES (?,?,?,?,?,?,?,?,?)')
      .bind(now(), s.u, String(b.week ?? '').slice(0, 60), String(b.key ?? '').slice(0, 120), b.kind === 'offsite' ? 'offsite' : 'normal', Math.round(Number(b.fv) || 1), Number(b.left) || 0, JSON.stringify(chosen), JSON.stringify(cands)).run();
    return json({ ok: true });
  }
  if (p === '/api/learn/events' && req.method === 'GET') {
    await requireUser(env, req, 'admin');
    const fv = Math.round(Number(u.searchParams.get('fv')) || 1);
    const rows = (await env.DB.prepare('SELECT id, at, by_user, kind, left_qty, chosen, cands FROM learn_event WHERE fv = ? ORDER BY id DESC LIMIT 5000').bind(fv).all<Row>()).results;
    return json({ events: rows.reverse().map((r) => ({ ...r, chosen: JSON.parse(String(r.chosen || '[]')), cands: JSON.parse(String(r.cands || '[]')) })) });
  }
  if (p === '/api/learn/model') {
    if (req.method === 'POST') {
      const s = await requireUser(env, req, 'admin');
      const b = (await req.json().catch(() => ({}))) as { model?: unknown; clear?: boolean };
      if (b.clear) { await env.DB.prepare("DELETE FROM config WHERE k = 'learn_model'").run(); return json({ ok: true }); }
      const m = b.model as { fv?: number; w?: unknown; names?: unknown } | undefined;
      if (!m || !Array.isArray(m.w) || m.w.length > 64 || !(m.w as unknown[]).every((v) => Number.isFinite(Number(v)))) throw new HttpError(400, 'Not a model.');
      const body = JSON.stringify({ ...m, by: s.u, at: now() });
      if (body.length > 20000) throw new HttpError(413, 'Model too big.');
      await env.DB.batch([env.DB.prepare("INSERT INTO config (k, v) VALUES ('learn_model', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(body),
        env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'settings', 'Pick learning: saved a trained model')]);
      return json({ ok: true });
    }
    await requireUser(env, req, 'viewer');
    const r = await env.DB.prepare("SELECT v FROM config WHERE k = 'learn_model'").first<{ v: string }>();
    let model: unknown = null; try { model = r ? JSON.parse(r.v) : null; } catch { model = null; }
    const n = await env.DB.prepare('SELECT COUNT(*) n, COUNT(DISTINCT by_user) u FROM learn_event').first<Row>();
    return json({ model, events: Number(n?.n ?? 0), users: Number(n?.u ?? 0) });
  }
  if (p === '/api/learn/report' && req.method === 'GET') {
    await requireUser(env, req, 'admin');
    const from = /^\d{4}-\d{2}-\d{2}$/.test(u.searchParams.get('from') || '') ? u.searchParams.get('from')! : '0000';
    const users = (await env.DB.prepare(`SELECT r.by_user u, SUM(r.auto = 0) manual, SUM(r.auto <> 0) auto, ROUND(SUM(CASE WHEN r.auto = 0 THEN r.qty ELSE 0 END), 3) manual_qty,
        SUM(CASE WHEN r.auto = 0 THEN r.rolls ELSE 0 END) manual_rolls, SUM(r.closed = 1) closed, ROUND(SUM(COALESCE(r.short, 0)), 3) short, SUM(r.kind = 'offsite') offsite, MIN(r.day) first, MAX(r.day) last
      FROM pick_req r WHERE r.cancelled_at IS NULL AND r.day >= ? GROUP BY r.by_user ORDER BY manual DESC`).bind(from).all<Row>()).results;
    const cancelled = (await env.DB.prepare('SELECT by_user u, COUNT(*) n FROM pick_req WHERE cancelled_at IS NOT NULL AND day >= ? GROUP BY by_user').bind(from).all<Row>()).results;
    const ev = (await env.DB.prepare('SELECT by_user u, COUNT(*) n FROM learn_event WHERE substr(at, 1, 10) >= ? GROUP BY by_user').bind(from).all<Row>()).results;
    return json({ users: users.map((x) => ({ ...x, cancelled: Number(cancelled.find((c) => c.u === x.u)?.n ?? 0), events: Number(ev.find((e) => e.u === x.u)?.n ?? 0) })) });
  }
  throw new HttpError(404, 'Not found.');
}

async function handleSending(env: Env, req: Request, p: string) {
  const url = new URL(req.url);
  if (p === '/api/sending/file' && req.method === 'GET') {
    await requireUser(env, req, 'viewer');
    const f = await env.DB.prepare('SELECT id, name, mime FROM send_file WHERE id = ?').bind(Number(url.searchParams.get('id'))).first<{ id: number; name: string; mime: string }>();
    if (!f) throw new HttpError(404, 'No such file.');
    const rs = (await env.DB.prepare('SELECT data FROM send_part WHERE file_id = ? ORDER BY n').bind(f.id).all<{ data: string }>()).results;
    return json({ name: f.name, mime: f.mime || 'application/octet-stream', b64: rs.map((r) => r.data).join('') });
  }
  if (p !== '/api/sending') throw new HttpError(404, 'Not found.');
  if (req.method === 'GET') {
    await requireUser(env, req, 'viewer');
    const from = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('from') || '') ? url.searchParams.get('from')! : '0000';
    const to = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('to') || '') ? url.searchParams.get('to')! : '9999';
    const plant = (url.searchParams.get('plant') || '').trim().toUpperCase();
    const items = (await env.DB.prepare('SELECT id, at, by_user, plant, day, title, note FROM send_conf WHERE day >= ?1 AND day <= ?2 AND (?3 = \'\' OR plant = ?3) ORDER BY day DESC, id DESC LIMIT 200').bind(from, to, plant).all<Row>()).results;
    const ids = items.map((x) => Number(x.id));
    const files = ids.length ? (await env.DB.prepare('SELECT id, conf_id, name, mime, size FROM send_file WHERE conf_id IN (SELECT value FROM json_each(?1)) ORDER BY id').bind(JSON.stringify(ids)).all<Row>()).results : [];
    const latest = await env.DB.prepare('SELECT MAX(id) m FROM send_conf').first<{ m: number | null }>();
    return json({ items: items.map((x) => ({ ...x, files: files.filter((f) => f.conf_id === x.id) })), latest: latest?.m ?? 0 });
  }
  if (req.method === 'POST') {
    const s = await requireUser(env, req, 'editor');
    const b = (await req.json().catch(() => ({}))) as { plant?: string; day?: string; title?: string; note?: string; files?: { name: string; mime?: string; b64: string }[] };
    const plant = String(b.plant ?? '').trim().toUpperCase().slice(0, 40);
    const day = String(b.day ?? '');
    if (!plant) throw new HttpError(400, 'Choose the plant.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new HttpError(400, 'Choose the date.');
    const files = (b.files ?? []).filter((f) => f && f.name && f.b64).slice(0, 10);
    if (!files.length) throw new HttpError(400, 'Attach the mail (.msg / .eml) or its files.');
    for (const f of files) if (f.b64.length > 20_000_000) throw new HttpError(413, `${f.name} is too big (15 MB at most).`);
    const title = String(b.title ?? '').trim().slice(0, 300) || files[0].name;
    const at = now();
    const ins = await d1Retry(() => env.DB.prepare('INSERT INTO send_conf (at, by_user, plant, day, title, note) VALUES (?,?,?,?,?,?)').bind(at, s.u, plant, day, title, String(b.note ?? '').slice(0, 2000)).run());
    const id = Number(ins.meta.last_row_id);
    try {
      for (const f of files) {
        const parts = Math.max(1, Math.ceil(f.b64.length / SEND_PART));
        const size = Math.floor((f.b64.length * 3) / 4) - (f.b64.endsWith('==') ? 2 : f.b64.endsWith('=') ? 1 : 0);
        const fr = await d1Retry(() => env.DB.prepare('INSERT INTO send_file (conf_id, name, mime, size, parts) VALUES (?,?,?,?,?)').bind(id, String(f.name).slice(0, 200), String(f.mime || 'application/octet-stream').slice(0, 100), size, parts).run());
        const fid = Number(fr.meta.last_row_id);
        for (let i = 0; i < parts; i++) {
          const q = env.DB.prepare('INSERT OR REPLACE INTO send_part (file_id, n, data) VALUES (?,?,?)').bind(fid, i, f.b64.slice(i * SEND_PART, (i + 1) * SEND_PART));
          await d1Retry(() => q.run());
        }
      }
    } catch (e) {
      // never half kept: the confirmation goes with its files
      await env.DB.prepare('DELETE FROM send_part WHERE file_id IN (SELECT id FROM send_file WHERE conf_id = ?)').bind(id).run();
      await env.DB.batch([env.DB.prepare('DELETE FROM send_file WHERE conf_id = ?').bind(id), env.DB.prepare('DELETE FROM send_conf WHERE id = ?').bind(id)]);
      throw e;
    }
    // the bell (main system and portal) and a live message
    let pn = plant;
    try { pn = (await env.DB.prepare('SELECT name FROM plant_info WHERE UPPER(code) = ?').bind(plant).first<{ name: string | null }>())?.name || plant; } catch { /* the code */ }
    const ntitle = `Sending Confirmation · ${pn} · ${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}`;
    let nid = 0;
    try { const n = await env.DB.prepare('INSERT INTO notify (at, by_user, kind, title, detail, rid) VALUES (?,?,?,?,?,?)').bind(at, s.u, 'sending', ntitle, title, null).run(); nid = Number(n.meta.last_row_id); } catch { /* the list still has it */ }
    if (env.HUB) {
      try {
        const hub = env.HUB.get(env.HUB.idFromName(hubName(env)));
        if (nid) await hub.fetch('https://hub/broadcast', { method: 'POST', body: JSON.stringify({ type: 'notify', id: nid, kind: 'sending', title: ntitle, detail: title, rid: null, by: s.u, at }) });
        await hub.fetch('https://hub/broadcast', { method: 'POST', body: JSON.stringify({ type: 'sending', id, plant, name: pn, day, title, by: s.u, at }) });
      } catch { /* the pages read again */ }
    }
    await env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(at, s.u, 'sending', `${ntitle} — ${title} (${files.length} file${files.length === 1 ? '' : 's'})`).run().catch(() => {});
    return json({ ok: true, id });
  }
  if (req.method === 'DELETE') {
    const s = await requireUser(env, req, 'editor');
    const id = Number(url.searchParams.get('id'));
    const c = await env.DB.prepare('SELECT plant, day, title FROM send_conf WHERE id = ?').bind(id).first<Row>();
    if (!c) throw new HttpError(404, 'No such confirmation.');
    await env.DB.prepare('DELETE FROM send_part WHERE file_id IN (SELECT id FROM send_file WHERE conf_id = ?)').bind(id).run();
    await env.DB.batch([env.DB.prepare('DELETE FROM send_file WHERE conf_id = ?').bind(id), env.DB.prepare('DELETE FROM send_conf WHERE id = ?').bind(id),
      env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'sending', `Removed Sending Confirmation ${c.plant} · ${c.day} — ${c.title}`)]);
    if (env.HUB) { try { await env.HUB.get(env.HUB.idFromName(hubName(env))).fetch('https://hub/broadcast', { method: 'POST', body: JSON.stringify({ type: 'sending', id, removed: true }) }); } catch { /* */ } }
    return json({ ok: true });
  }
  throw new HttpError(405, 'Method not allowed.');
}

async function handleInbox(env0: Env, req: Request, p: string, ctx?: ExecutionContext) {
  const url = new URL(req.url);
  const env = inboxEnv(env0, 'active');
  // ---- the Gmail script (the Email auto key)
  if (p === '/api/inbox/mail' && req.method === 'POST') {
    await inboxKeyOk(env, req);
    const b = (await req.json().catch(() => ({}))) as { msgId?: string; threadId?: string; from?: string; subject?: string; body?: string; files?: { name: string; mime: string; b64: string }[] };
    // v238: only the planner team (Settings → Email auto)
    if (!fromOk(await inboxFrom(env), b.from)) return json({ ok: false, ignored: true, why: `${emailOf(b.from)} is not in the planner team's addresses (Settings → Email auto).` });
    const msgId = String(b.msgId ?? '').slice(0, 200);
    if (!msgId) throw new HttpError(400, 'msgId needed.');
    const files = (b.files || []).filter((f) => /\.(xlsx|xls|xlsm|csv)$/i.test(String(f.name ?? '')));
    if (!files.length) throw new HttpError(400, 'No Excel / CSV file in this mail.');
    if (files.length > 20) throw new HttpError(400, 'At most 20 files in one mail.');
    const have = await env.DB.prepare('SELECT id, status FROM inbox_mail WHERE msg_id = ?').bind(msgId).first<{ id: number; status: string }>();
    if (have && have.status !== 'loading') return json({ ok: true, id: have.id, dup: true });
    // v237: its files did not all arrive last time (D1 busy) — the mail is taken again in full
    if (have) {
      await env.DB.prepare('DELETE FROM inbox_part WHERE file_id IN (SELECT id FROM inbox_file WHERE mail_id = ?)').bind(have.id).run();
      await env.DB.batch([env.DB.prepare('DELETE FROM inbox_file WHERE mail_id = ?').bind(have.id), env.DB.prepare('DELETE FROM inbox_mail WHERE id = ?').bind(have.id)]);
    }
    // v234: a Pick ID in the subject (PK-yymmdd-nnnn) — the files go to that Pick
    const hit = await inboxRidOf(env0, String(b.subject ?? ''));
    const r = await env.DB.prepare('INSERT INTO inbox_mail (at, msg_id, thread_id, from_addr, subject, status, rid, opts, upd_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .bind(now(), msgId, String(b.threadId ?? '').slice(0, 200) || null, String(b.from ?? '').slice(0, 200), String(b.subject ?? '').slice(0, 300), 'loading', hit?.rid ?? null, hit ? JSON.stringify({ div: hit.div }) : null, now()).run();
    const id = Number(r.meta.last_row_id);
    for (const f of files) await inboxPut(env, id, f, null);
    // v250: the mail's own words (AI, when on for Email auto): system / plant / day / pick kind — a hint, the person confirms
    try {
      const hint = await aiMailHint(env0, String(b.subject ?? ''), String(b.body ?? ''), files.map((f) => String(f.name)));
      if (hint) await d1Retry(() => env.DB.prepare('UPDATE inbox_mail SET opts = ? WHERE id = ?').bind(JSON.stringify({ ...(hit ? { div: hit.div } : {}), aiHint: hint }), id).run());
    } catch { /* the mail goes on without it */ }
    // every file is here: the Email auto page may take it
    await d1Retry(() => env.DB.prepare("UPDATE inbox_mail SET status = 'new' WHERE id = ?").bind(id).run());
    if (env.HUB) { try { await env.HUB.get(env.HUB.idFromName(hubName(env))).fetch('https://hub/broadcast', { method: 'POST', body: JSON.stringify({ type: 'inbox', id }) }); } catch { /* the page reads again */ } }
    return json({ ok: true, id, files: files.length });
  }
  // v238: the planner team's addresses, for the Gmail script (it reads the inbox — no Gmail label / filter needed)
  if (p === '/api/inbox/senders' && req.method === 'GET') {
    await inboxKeyOk(env, req);
    return json({ list: await inboxFrom(env) });
  }
  if (p === '/api/inbox/outbox' && req.method === 'GET') {
    await inboxKeyOk(env, req);
    // v233: 'confirm' = the plan report goes to everyone on the mail (reply all) with the Pick ID; Pick all matched waits for an OK
    const rows = (await env.DB.prepare("SELECT m.id, m.msg_id, m.thread_id, m.subject, m.from_addr, m.status, m.note, m.rid, m.pl_token, m.opts, m.at, m.upd_at FROM inbox_mail m WHERE m.reply_at IS NULL AND m.status IN ('done', 'error', 'check', 'confirm', 'deleted', 'answer', 'mailpl', 'compose') ORDER BY m.id LIMIT 20").all<Row>()).results;
    const ids = rows.map((m) => Number(m.id));
    const files = ids.length ? (await env.DB.prepare("SELECT id, mail_id, name, kind FROM inbox_file WHERE kind IN ('pl', 'rep', 'ans', 'cmp') AND mail_id IN (SELECT value FROM json_each(?1)) ORDER BY id").bind(JSON.stringify(ids)).all<Row>()).results : [];
    const picksOf = await inboxPicks(env0, rows);
    const site = await siteOf(env, req);
    const { sendOf, sumOf } = await inboxSendsOf(env0, env, rows, files, picksOf, site);
    // v275: the worker already sent this one itself (Cloudflare / Microsoft 365) — the script only replies to the thread
    for (const m of rows) if (optsOf(m.opts).direct?.ok) sendOf.delete(Number(m.id));
    // …and one the worker is sending right now waits (a few seconds; at most 3 minutes if that send never came back)
    const busyNow = (m: Row) => { const d = optsOf(m.opts).direct; return !!d?.pending && Date.now() - Date.parse(d.at) < 180e3; };
    for (let i = rows.length - 1; i >= 0; i--) if (busyNow(rows[i])) rows.splice(i, 1);
    // v277: an MAS Mailer PC that is online gets the first 2 minutes on a new Packing List / written mail
    const pc = await mailerSeen(env);
    if (pc?.online && (await mailerMode(env)) === 'first') for (let i = rows.length - 1; i >= 0; i--) {
      const m = rows[i]; const d = optsOf(m.opts).direct;
      if (['mailpl', 'compose', 'done'].includes(String(m.status)) && !d && sendOf.has(Number(m.id)) && Date.now() - Date.parse(String(m.upd_at ?? m.at)) < 120e3) rows.splice(i, 1);
    }
    return json({ mails: rows.map((m) => {
      const kind = m.status === 'confirm' ? 'rep' : m.status === 'done' || m.status === 'mailpl' ? 'pl' : m.status === 'answer' ? 'ans' : m.status === 'compose' ? 'cmp' : '';
      const att = files.filter((f) => f.mail_id === m.id && f.kind === kind).map((f) => ({ id: f.id, name: f.name }));
      const pl = m.status === 'done' ? att.slice(-1) : att;
      const picks = picksOf(m);
      const o = optsOf(m.opts);
      const { opts: _o, ...rest } = m; void _o;
      // v236: every reply ends with the replies the system understands
      const menu = INBOX_MENU({ pick: !!picks.length || (m.status === 'answer' && !!(o as { pickCtx?: boolean }).pickCtx) });
      const own = m.status === 'answer' ? (o as { html?: string }).html ?? null : null;
      const txt = ['check', 'confirm', 'answer'].includes(String(m.status)) ? String(o.ask ?? '') : String(m.note ?? (m.status === 'deleted' ? 'The Pick was deleted.' : ''));
      const html = own ?? inboxCard({ status: String(m.status), title: String(m.note ?? '').split(' — ')[0], div: o.div ?? null, picks, text: txt, err: o.err ?? null, link: m.pl_token && m.status === 'done' ? plLink(site, String(m.pl_token)) : null, plName: m.status === 'done' ? (pl[0]?.name as string | undefined) ?? null : null, files: (m.status === 'check' ? [] : pl).map((f) => String(f.name)), table: m.status === 'done' ? sumOf.get(Number(m.id))?.html ?? null : null });
      return { ...rest, replied: !!o.replied, send: sendOf.get(Number(m.id)) ?? null, ask: ['check', 'confirm', 'answer'].includes(String(m.status)) ? o.ask ?? null : null, html, menu, err: o.err ?? null, div: o.div ?? 'active', att: m.status === 'check' ? [] : pl, pl_id: m.status === 'done' ? pl[0]?.id ?? null : null, pl_name: m.status === 'done' ? pl[0]?.name ?? null : null, picks, link: m.pl_token ? plLink(site, String(m.pl_token)) : null };
    }) });
  }
  // v234: a reply with no file — "OK" (Pick all matched may run) or "DELETE" (the Pick of the thread, or of the Pick ID in the
  // subject when that Pick came from Email auto, is deleted by the Email auto page)
  if (p === '/api/inbox/command' && req.method === 'POST') {
    await inboxKeyOk(env, req);
    const b = (await req.json().catch(() => ({}))) as { cmd?: string; threadId?: string; msgId?: string; from?: string; subject?: string };
    if (!fromOk(await inboxFrom(env), b.from)) return json({ ok: false, ignored: true, why: `${emailOf(b.from)} is not in the planner team's addresses (Settings → Email auto).` });
    const th = String(b.threadId ?? ''), from = String(b.from ?? 'mail').slice(0, 150), msgId = String(b.msgId ?? '').slice(0, 200);
    // v238: a reply is read once — the same message sent in again (the script lost its list) does nothing
    if (msgId) {
      const row = await env.DB.prepare("SELECT v FROM config WHERE k = 'inbox_cmd_seen'").first<{ v: string }>();
      let seenIds: string[] = []; try { seenIds = row ? JSON.parse(row.v) as string[] : []; } catch { seenIds = []; }
      if (seenIds.includes(msgId)) return json({ ok: true, dup: true });
      seenIds.push(msgId);
      await env.DB.prepare("INSERT INTO config (k, v) VALUES ('inbox_cmd_seen', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(seenIds.slice(-1500))).run();
    }
    // v235: a reply to a question — "check" (system / plant before the upload) or "confirm" (Normal / Offsite, tally before the Pick)
    if (b.cmd === 'ok' || b.cmd === 'reply') {
      const text = b.cmd === 'ok' ? 'OK' : String((b as { text?: string }).text ?? '').slice(0, 300);
      const subject = String(b.subject ?? '');
      let m = th ? await env.DB.prepare("SELECT id, status, opts FROM inbox_mail WHERE thread_id = ? AND status IN ('check', 'confirm') ORDER BY id DESC LIMIT 1").bind(th).first<Row>() : null;
      // v239: "OK … PK-…" in a new mail (a template) — the Pick waiting for its OK
      if (!m && /\bPK-\d{6}-\d{3,6}\b/i.test(text)) {
        const hit = await inboxRidOf(env0, text);
        if (hit) m = await env.DB.prepare("SELECT id, status, opts FROM inbox_mail WHERE status = 'confirm' AND (',' || rid || ',') LIKE ? ORDER BY id DESC LIMIT 1").bind(`%,${hit.rid},%`).first<Row>();
      }
      const o = optsOf(m?.opts);
      const r = m ? inboxParse(text, String(m.status), o) : null;
      if (!m || !r) {
        // v236: a data question (STATUS, PLAN, PICKS, PL, DAY, SO, PLANTS, HELP) — the first line, else the subject
        if (!msgId) throw new HttpError(400, 'msgId needed.');
        const have = await env.DB.prepare('SELECT id FROM inbox_mail WHERE msg_id = ?').bind(msgId).first<{ id: number }>();
        if (have) return json({ ok: true, id: have.id, dup: true });
        const tm = th ? await env.DB.prepare("SELECT rid, opts FROM inbox_mail WHERE thread_id = ? AND rid IS NOT NULL AND status NOT IN ('deleted', 'gone', 'delete') ORDER BY id DESC LIMIT 1").bind(th).first<Row>() : null;
        const ctx2 = { rid: tm ? String(tm.rid) : null, div: (optsOf(tm?.opts).div ?? 'active') as InboxDiv, bot: String((b as { to?: string }).to ?? '').slice(0, 200) };
        let a: InboxAnswer | null = null;
        // the subject only of a new mail (a reply's subject is the old mail's: "Re: PLAN …" is not a question)
        try { a = (await inboxQuery(env0, text, ctx2)) ?? (/^\s*(re|fw|fwd|aw|sv)\s*:/i.test(subject) ? null : await inboxQuery(env0, subject, ctx2)); }
        catch (e) { a = { title: 'Error', text: `Could not answer: ${e instanceof Error ? e.message : 'failed'}`, files: [] }; }
        // v250: not a keyword — the AI reads what the mail asks (when on): a data question gets the system's own answer
        // (the same as the keyword) with a short summary in the mail's language; OK / DELETE are never done from it
        let ai: string | null = null;
        if (!a) {
          try {
            const body = String((b as { body?: string }).body ?? '') || text;
            const uid = ctx2.rid ? (await ensureUids(inboxEnv(env0, ctx2.div), [ctx2.rid.split(',')[0]])).get(ctx2.rid.split(',')[0]) ?? null : null;
            const r = await aiRoute(env0, body, subject, { uid, waiting: m ? String(m.status) : null });
            if (r && r.action === 'OK' && !m) {
              a = { title: 'Nothing waits for OK', text: r.lang === 'si' ? 'මේ mail thread එකේ OK එකක් බලාගෙන ඉන්න Pick එකක් නැහැ. Plan report mail එකට (reply all) OK කියලා reply කරන්න, නැත්නම් OK PK-… (Pick ID එක) කියලා අලුත් mail එකක් එවන්න.' : 'Nothing in this mail thread waits for an OK. Reply OK to the plan report mail (reply all), or send a new mail: OK PK-… (the Pick ID).', files: [] };
            } else if (r && r.action) {
              const line = r.action === 'DELETE' ? 'DELETE' : m?.status === 'check' ? ['OK', r.plant].filter(Boolean).join(' ') : ['OK', r.kind?.toUpperCase(), r.kind === 'offsite' ? null : r.tally === false ? 'NO TALLY' : r.tally === true ? 'TALLY' : null].filter(Boolean).join(' ');
              const t = r.lang === 'si'
                ? `ඔයාගේ mail එක මම තේරුම් ගත්තේ: ${line}\n\nමේක system එකෙන් තනියම කරන්නේ නැහැ. කරන්න ඕනේ නම් මේ mail එකට (reply all) පළමු පේළියේ මෙහෙම විතරක් ලියලා එවන්න:\n\n    ${line}${r.action === 'DELETE' ? '\n\n(DELETE එකෙන් Pick එක, ඒකේ plan, reports සහ picks මැකෙනවා — ආපහු ගන්න බැහැ.)' : ''}`
                : `I read your mail as: ${line}\n\nThe system does not do this by itself. To do it, reply (reply all) with only this as the first line:\n\n    ${line}${r.action === 'DELETE' ? '\n\n(DELETE removes the Pick with its plan, reports and picks — it cannot be undone.)' : ''}`;
              a = { title: r.action === 'DELETE' ? 'Delete? — confirm' : 'Run? — confirm', text: t, files: [] };
            } else if (r && r.cmd !== 'NONE') {
              const q = `${r.cmd} ${r.args}`.trim();
              a = await inboxQuery(env0, q, ctx2);
              if (a) {
                ai = await aiSummary(env0, body, a.text, r.lang);
                a = { ...a, title: `${a.title} (AI: ${q})`, text: `${ai ? `🤖 ${r.lang === 'si' ? 'AI සාරාංශය (පහළ system data එකෙන් විතරයි — check කරන්න)' : 'AI summary (from the system data below only — check it)'}:\n${ai}\n\n` : ''}${r.lang === 'si' ? 'ඔයාගේ ප්‍රශ්නය මම ගත්තේ' : 'Your mail was read as'}: ${q}\n\n${a.text}`, html: undefined };
              }
            }
          } catch { a = null; }
        }
        if (!a) return json({ ok: false, why: m ? 'Not a reply to the question.' : 'Nothing waits for a reply in this thread, and it is not a data question.' });
        const ins = await env.DB.prepare('INSERT INTO inbox_mail (at, msg_id, thread_id, from_addr, subject, status, note, opts, upd_at) VALUES (?,?,?,?,?,?,?,?,?)')
          .bind(now(), msgId, th || null, from, subject.slice(0, 300), 'answer', `${a.title} — asked by ${from}`, JSON.stringify({ div: ctx2.div, ask: a.text, html: a.html ?? null, pickCtx: !!ctx2.rid }), now()).run();
        const id = Number(ins.meta.last_row_id);
        for (const f of a.files) await inboxPut(env, id, f, 'ans');
        return json({ ok: true, id, answer: a.title, files: a.files.length });
      }
      if ('err' in r) {
        // the question goes again, with what was wrong
        await env.DB.prepare('UPDATE inbox_mail SET opts = ?, reply_at = NULL, upd_at = ? WHERE id = ?').bind(JSON.stringify({ ...o, err: `${r.err} (your reply: “${text}”)` }), now(), m.id).run();
        return json({ ok: false, why: r.err });
      }
      const next = m.status === 'check' ? 'upload' : 'go';
      const no = { ...o, ...r.set, err: null, reply: text };
      const what = m.status === 'check' ? `${no.div === 'kreeda' ? 'MAS Kreeda' : 'MAS Active'}${no.plant ? ' · ' + no.plant : ''}` : `${no.kind === 'offsite' ? 'Offsite' : 'Normal'}${no.kind === 'offsite' ? '' : no.tally === false ? ' · no cut roll tally' : ' · cut roll tally'}`;
      await env.DB.prepare('UPDATE inbox_mail SET status = ?, opts = ?, note = ?, upd_at = ? WHERE id = ? AND status = ?').bind(next, JSON.stringify(no), `Confirmed by ${from} (mail reply): ${what}`, now(), m.id, m.status).run();
      await inboxPing(env, Number(m.id));
      return json({ ok: true, id: m.id, status: next, opts: no });
    }
    if (b.cmd === 'delete') {
      if (!msgId) throw new HttpError(400, 'msgId needed.');
      const have = await env.DB.prepare('SELECT id FROM inbox_mail WHERE msg_id = ?').bind(msgId).first<{ id: number }>();
      if (have) return json({ ok: true, id: have.id, dup: true });
      // the Pick(s) of the thread (its latest mail with a Pick), else the Pick ID in the subject — a Pick Email auto made
      const tm = th ? await env.DB.prepare("SELECT rid, opts FROM inbox_mail WHERE thread_id = ? AND rid IS NOT NULL AND status NOT IN ('deleted', 'gone', 'delete') ORDER BY id DESC LIMIT 1").bind(th).first<Row>() : null;
      let rid = tm ? String(tm.rid) : null; let div: InboxDiv = optsOf(tm?.opts).div ?? 'active';
      if (!rid) {
        const r = await inboxRidOf(env0, String(b.subject ?? ''));
        if (r && await env.DB.prepare("SELECT 1 FROM inbox_mail WHERE (',' || rid || ',') LIKE ? AND status NOT IN ('deleted', 'gone', 'delete')").bind(`%,${r.rid},%`).first()) { rid = r.rid; div = r.div; }
      }
      const ins = await env.DB.prepare('INSERT INTO inbox_mail (at, msg_id, thread_id, from_addr, subject, status, rid, note, opts, upd_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .bind(now(), msgId, th || null, from, String(b.subject ?? '').slice(0, 300), rid ? 'delete' : 'error', rid, rid ? `Delete asked by ${from}` : 'DELETE: no Pick of Email auto in this thread (or no Pick ID of one in the subject) — nothing deleted.', JSON.stringify({ div }), now()).run();
      const id = Number(ins.meta.last_row_id);
      await inboxPing(env, id);
      return json({ ok: true, id, rid });
    }
    throw new HttpError(400, 'Unknown command.');
  }
  // v233: an OK reply in the mail's thread (the Gmail script) — Pick all matched may run
  if (p === '/api/inbox/confirm' && req.method === 'POST') {
    await inboxKeyOk(env, req);
    const b = (await req.json().catch(() => ({}))) as { threadId?: string; msgId?: string; from?: string };
    const th = String(b.threadId ?? '');
    if (!th) throw new HttpError(400, 'threadId needed.');
    const m = await env.DB.prepare("SELECT id, opts FROM inbox_mail WHERE thread_id = ? AND status = 'confirm' ORDER BY id DESC LIMIT 1").bind(th).first<Row>();
    if (!m) return json({ ok: false });
    const o = optsOf(m.opts); const k = o.kind ?? o.kindDefault ?? 'normal';
    await env.DB.prepare("UPDATE inbox_mail SET status = 'go', opts = ?, note = ?, upd_at = ? WHERE id = ? AND status = 'confirm'").bind(JSON.stringify({ ...o, kind: k, tally: k === 'offsite' ? false : o.tally ?? true }), `Confirmed by ${String(b.from ?? 'mail').slice(0, 150)} (mail reply)`, now(), m.id).run();
    if (env.HUB) { try { await env.HUB.get(env.HUB.idFromName(hubName(env))).fetch('https://hub/broadcast', { method: 'POST', body: JSON.stringify({ type: 'inbox', id: m.id }) }); } catch { /* the page reads again */ } }
    return json({ ok: true, id: m.id });
  }
  if (p === '/api/inbox/pldata' && req.method === 'GET') {
    await inboxKeyOk(env, req);
    const f = await env.DB.prepare("SELECT id, name, mime FROM inbox_file WHERE id = ? AND kind IN ('pl', 'rep', 'ans', 'cmp')").bind(Number(url.searchParams.get('id'))).first<{ id: number; name: string; mime: string }>();
    if (!f) throw new HttpError(404, 'No such file.');
    return json({ name: f.name, mime: f.mime, b64: await inboxB64(env, f.id) });
  }
  if (p === '/api/inbox/sent' && req.method === 'POST') {
    await inboxKeyOk(env, req);
    // v274: the script (v2) says if Gmail really sent it — {id, v: 2, err: '' | 'why'}; an older script sends {id} only
    const b = (await req.json().catch(() => ({}))) as { id?: number; v?: number; err?: unknown; wait?: boolean; replied?: boolean };
    const id = Number(b.id);
    if (Number(b.v) >= 2) {
      const row = await env.DB.prepare('SELECT opts, status FROM inbox_mail WHERE id = ?').bind(id).first<{ opts: string | null; status: string }>();
      const o = optsOf(row?.opts);
      const err = typeof b.err === 'string' ? b.err.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
      // v276: Gmail's daily limit is used up — the mail stays in the queue and goes when the limit resets (the script tries
      // every 5 minutes). Script v3 says so itself (wait); for a v2 script, a Packing List / written mail (nothing was
      // replied to a thread) is kept waiting the same way.
      const quota = /too many times for one day|daily limit/i.test(err);
      const wait = !!b.wait || (quota && ['mailpl', 'compose'].includes(String(row?.status)));
      if (wait) {
        o.sent = { at: now(), ok: false, waiting: true, err: err || 'Gmail daily limit used up', tries: (o.sent?.tries ?? 0) + 1 };
        if (b.replied) o.replied = true;
        await env.DB.prepare('UPDATE inbox_mail SET upd_at = ?, opts = ? WHERE id = ?').bind(now(), JSON.stringify(o), id).run();
      } else {
        o.sent = { at: now(), ok: !err, ...(err ? { err } : {}), tries: (o.sent?.tries ?? 0) + 1 };
        await env.DB.prepare('UPDATE inbox_mail SET reply_at = ?, upd_at = ?, opts = ? WHERE id = ?').bind(now(), now(), JSON.stringify(o), id).run();
      }
    } else await env.DB.prepare('UPDATE inbox_mail SET reply_at = ?, upd_at = ? WHERE id = ?').bind(now(), now(), id).run();
    if (env.HUB) { try { await env.HUB.get(env.HUB.idFromName(hubName(env))).fetch('https://hub/broadcast', { method: 'POST', body: JSON.stringify({ type: 'inbox', id }) }); } catch { /* the page reads again */ } }
    return json({ ok: true });
  }
  // v274: send a Packing List / a written mail again (it did not arrive) — the Gmail script takes it on its next run
  if (p === '/api/inbox/resend' && req.method === 'POST') {
    const s = await requireUser(env, req, 'editor');
    const b = (await req.json().catch(() => ({}))) as { id?: number };
    const id = Number(b.id);
    const row = await env.DB.prepare('SELECT id, status, reply_at, opts, subject, from_addr FROM inbox_mail WHERE id = ?').bind(id).first<Row>();
    if (!row) throw new HttpError(404, 'No such mail.');
    if (String(row.status) === 'compose' && String(row.from_addr) !== s.u && s.role !== 'admin') throw new HttpError(403, 'Only who wrote this mail (or an admin) can send it again.');
    if (!['mailpl', 'compose', 'done'].includes(String(row.status))) throw new HttpError(400, 'Only a Packing List or a written mail can be sent again.');
    if (!row.reply_at) return json({ ok: true, waiting: true });
    if (String(row.status) === 'mailpl' && !(await inboxPlTo(env)).length) throw new HttpError(400, 'No Packing List addresses — add them in Settings → Email auto first.');
    const o = optsOf(row.opts); if (o.sent) o.sent = { ...o.sent, ok: false, err: undefined, waiting: undefined }; delete o.direct; delete o.replied;
    await d1Retry(() => env.DB.batch([
      env.DB.prepare('UPDATE inbox_mail SET reply_at = NULL, upd_at = ?, opts = ? WHERE id = ?').bind(now(), JSON.stringify(o), id),
      env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'email-auto', `Send again: ${String(row.subject ?? '').slice(0, 120)}`),
    ]));
    // v275: straight away from the worker when it can; else the Gmail script on its next run
    const direct = await mailDirect(env0, id, await siteOf(env, req)).catch((e) => ({ ok: false, err: mailErr(e) }));
    return json({ ok: true, direct });
  }
  // ---------------------------------------------------------------- v277 (API 182): MAS Mailer — the office PC program
  // that sends the Packing List mails and the written mails by Gmail SMTP (500 a day, not the script's 100). Its own key
  // (X-Mailer-Key): it can only take a mail to send, read its files and say how it went — never read the inbox.
  if (p === '/api/inbox/mailer/key') {
    const s = await requireUser(env, req, 'admin');
    if (req.method === 'POST') {
      const key = 'mml_' + b64url(crypto.getRandomValues(new Uint8Array(24)).buffer as ArrayBuffer).replace(/[^A-Za-z0-9]/g, '');
      const hash = await sha256hex(key);
      await d1Retry(() => env.DB.batch([
        env.DB.prepare("INSERT INTO config (k, v) VALUES ('mailer_key', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify({ hash, by: s.u, at: now() })),
        env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'email-auto', 'Made the MAS Mailer key (the old one stops working)'),
      ]));
      return json({ ok: true, key, api: new URL(req.url).origin });
    }
    if (req.method === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM config WHERE k IN ('mailer_key', 'mailer_seen')"),
        env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'email-auto', 'Removed the MAS Mailer key'),
      ]);
      return json({ ok: true });
    }
    const k = await env.DB.prepare("SELECT v FROM config WHERE k = 'mailer_key'").first<{ v: string }>();
    let o: { by?: string; at?: string } = {}; try { o = k ? JSON.parse(k.v) : {}; } catch { o = {}; }
    const seen = await mailerSeen(env);
    // recipients the PC sent to in the last 24 hours (Gmail counts the same way, about 500 a day)
    const sum = await env.DB.prepare("SELECT COALESCE(SUM(json_extract(opts, '$.direct.n')), 0) n FROM inbox_mail WHERE json_extract(opts, '$.direct.via') = 'pc' AND json_extract(opts, '$.direct.ok') = 1 AND json_extract(opts, '$.direct.at') > ?").bind(new Date(Date.now() - 86400e3).toISOString()).first<{ n: number }>().catch(() => null);
    return json({ set: !!k, by: o.by ?? null, at: o.at ?? null, mode: await mailerMode(env), seen: seen ? { ...seen, sent: Number(sum?.n ?? seen.sent) } : null });
  }
  if (p === '/api/inbox/mailer/mode' && req.method === 'POST') {
    const s = await requireUser(env, req, 'admin');
    const b = (await req.json().catch(() => ({}))) as { mode?: string };
    const mode = b.mode === 'first' ? 'first' : 'overflow';
    await d1Retry(() => env.DB.batch([
      env.DB.prepare("INSERT INTO config (k, v) VALUES ('mailer_mode', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(mode),
      env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'email-auto', `MAS Mailer sends: ${mode === 'first' ? 'every mail first' : 'only when the Gmail limit is used up'}`),
    ]));
    return json({ ok: true, mode });
  }
  if (p.startsWith('/api/inbox/mailer/')) {
    await mailerKeyOk(env, req);
    const host = String(req.headers.get('X-Mailer-Host') ?? '').replace(/[^\w .@()-]/g, '').slice(0, 60);
    const ver = String(req.headers.get('X-Mailer-Version') ?? '').replace(/[^\w .()-]/g, '').slice(0, 30);
    // the mails waiting to be sent (oldest first): a Packing List / a written mail not sent yet, or the Packing List of an
    // Email auto mail; not one a sender has now, nor one that failed in the last 30 minutes (the Gmail script takes that)
    if (p === '/api/inbox/mailer/queue' && req.method === 'GET') {
      const sentToday = Number(new URL(req.url).searchParams.get('sent') ?? 0) || 0;
      await env.DB.prepare("INSERT INTO config (k, v) VALUES ('mailer_seen', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
        .bind(JSON.stringify({ at: now(), host, ver, sent: sentToday, err: String(new URL(req.url).searchParams.get('err') ?? '').slice(0, 200) || null })).run();
      const overflow = (await mailerMode(env)) === 'overflow';
      // v283: in 'overflow' mode only the waiting ones are read (30 older ones that do not wait never hide them)
      const rows = (await env.DB.prepare(
        `SELECT id, msg_id, thread_id, subject, from_addr, status, note, rid, pl_token, opts, upd_at FROM inbox_mail WHERE reply_at IS NULL AND status IN ('mailpl', 'compose', 'done')${overflow ? " AND (CASE WHEN json_valid(opts) THEN json_extract(opts, '$.sent.waiting') END) = 1" : ''} ORDER BY id LIMIT 30`,
      ).all<Row>()).results;
      const free = rows.filter((m) => {
        const d = optsOf(m.opts).direct;
        // v280: in 'overflow' mode only what the Gmail script left waiting for its daily limit
        if (overflow && !optsOf(m.opts).sent?.waiting) return false;
        if (d?.ok) return false;
        if (d?.pending && Date.now() - Date.parse(d.at) < 180e3) return false;
        if (d && !d.ok && !d.pending && d.err && Date.now() - Date.parse(d.at) < 30 * 60e3) return false;
        return true;
      }).slice(0, 10);
      if (!free.length) return json({ mails: [] });
      const ids = free.map((m) => Number(m.id));
      const files = (await env.DB.prepare(`SELECT id, mail_id, name, kind, mime, size FROM inbox_file WHERE mail_id IN (${ids.map(() => '?').join(',')}) AND kind IN ('pl', 'cmp') ORDER BY id`).bind(...ids).all<Row>()).results;
      const { sendOf } = await inboxSendsOf(env0, env, free, files, await inboxPicks(env0, free), await siteOf(env, req));
      const mails = free.filter((m) => sendOf.get(Number(m.id))?.to.length).map((m) => {
        const snd = sendOf.get(Number(m.id)) as InboxSend;
        const kind = String(m.status) === 'compose' ? 'cmp' : 'pl';
        const fs = files.filter((f) => Number(f.mail_id) === Number(m.id) && f.kind === kind);
        return { id: Number(m.id), ...snd, files: (kind === 'pl' ? fs.slice(-1) : fs).map((f) => ({ id: Number(f.id), name: f.name, mime: f.mime || 'application/octet-stream', size: Number(f.size ?? 0) })) };
      });
      return json({ mails });
    }
    // take one (so the Gmail script and a second PC leave it alone for 3 minutes)
    if (p === '/api/inbox/mailer/claim' && req.method === 'POST') {
      const b = (await req.json().catch(() => ({}))) as { id?: number };
      const id = Number(b.id);
      const m = await env.DB.prepare('SELECT opts, reply_at, status FROM inbox_mail WHERE id = ?').bind(id).first<Row>();
      if (!m || m.reply_at || !['mailpl', 'compose', 'done'].includes(String(m.status))) return json({ ok: false, why: 'gone' });
      const o = optsOf(m.opts); const d = o.direct;
      if (d?.ok || (d?.pending && Date.now() - Date.parse(d.at) < 180e3)) return json({ ok: false, why: 'taken' });
      o.direct = { at: now(), ok: false, pending: true, via: 'pc' };
      await d1Retry(() => env.DB.prepare('UPDATE inbox_mail SET opts = ?, upd_at = ? WHERE id = ?').bind(JSON.stringify(o), now(), id).run());
      return json({ ok: true });
    }
    // a file of a mail it took
    if (p === '/api/inbox/mailer/file' && req.method === 'GET') {
      const fid = Number(new URL(req.url).searchParams.get('id'));
      const f = await env.DB.prepare("SELECT f.id, f.name, f.mime, f.mail_id FROM inbox_file f WHERE f.id = ? AND f.kind IN ('pl', 'cmp')").bind(fid).first<Row>();
      if (!f) throw new HttpError(404, 'No such file.');
      const b64 = await inboxB64(env, fid);
      // v278: raw bytes for the PowerShell MAS Mailer (Windows PowerShell 5.1 cannot read JSON over 2 MB)
      if (new URL(req.url).searchParams.get('raw') === '1') {
        const bin = atob(b64); const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(String(f.name)), 'X-File-Mime': encodeURIComponent(String(f.mime || 'application/octet-stream')), 'Cache-Control': 'no-store' } });
      }
      return json({ name: f.name, mime: f.mime || 'application/octet-stream', b64 });
    }
    // how it went: ok — sent by the PC (the Gmail script does not send it again); not ok — the Gmail script sends it
    if (p === '/api/inbox/mailer/done' && req.method === 'POST') {
      const b = (await req.json().catch(() => ({}))) as { id?: number; ok?: boolean; err?: unknown; n?: number; release?: boolean };
      const id = Number(b.id);
      const m = await env.DB.prepare('SELECT opts, status FROM inbox_mail WHERE id = ?').bind(id).first<Row>();
      if (!m) return json({ ok: false });
      const o = optsOf(m.opts); const at = now();
      if (b.ok) {
        o.direct = { at, ok: true, via: 'pc', n: Math.max(0, Math.min(500, Number(b.n) || 0)) };
        o.sent = { at, ok: true, via: 'pc', tries: (o.sent?.tries ?? 0) + 1 };
        await d1Retry(() => (String(m.status) !== 'done'
          ? env.DB.prepare('UPDATE inbox_mail SET opts = ?, reply_at = ?, upd_at = ? WHERE id = ?').bind(JSON.stringify(o), at, at, id)
          : env.DB.prepare('UPDATE inbox_mail SET opts = ?, upd_at = ? WHERE id = ?').bind(JSON.stringify(o), at, id)).run());
      } else if (b.release) {
        // v278: the PC could not sign in to Gmail / lost the network — the mail is not at fault: back to the queue as it was
        delete o.direct;
        await d1Retry(() => env.DB.prepare('UPDATE inbox_mail SET opts = ?, upd_at = ? WHERE id = ?').bind(JSON.stringify(o), at, id).run());
      } else {
        o.direct = { at, ok: false, via: 'pc', err: `MAS Mailer${host ? ` (${host})` : ''}: ${String(b.err ?? 'failed').replace(/\s+/g, ' ').slice(0, 240)}` };
        await d1Retry(() => env.DB.prepare('UPDATE inbox_mail SET opts = ?, upd_at = ? WHERE id = ?').bind(JSON.stringify(o), at, id).run());
      }
      await inboxPing(env, id);
      return json({ ok: true });
    }
    void ver;
    throw new HttpError(404, 'Not found.');
  }
  // v275: how mail is sent (Admin) — GET: what is set up; POST {via}: the order
  if (p === '/api/inbox/mailvia') {
    const s = await requireUser(env, req, 'admin');
    if (req.method === 'POST') {
      const b = (await req.json().catch(() => ({}))) as { via?: string };
      const via = (['auto', 'cloudflare', 'm365', 'gmail'].includes(String(b.via)) ? String(b.via) : 'auto') as MailVia;
      await d1Retry(() => env.DB.batch([
        env.DB.prepare("INSERT INTO config (k, v) VALUES ('mail_via', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(via),
        env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'email-auto', `Mail sending: ${via}`),
      ]));
    }
    const ready = mailReady(env0);
    const last = (await env.DB.prepare("SELECT json_extract(opts, '$.direct.via') via, json_extract(opts, '$.direct.ok') ok, json_extract(opts, '$.direct.err') err, json_extract(opts, '$.direct.at') at FROM inbox_mail WHERE json_extract(opts, '$.direct.at') IS NOT NULL ORDER BY json_extract(opts, '$.direct.at') DESC LIMIT 1").first<Row>().catch(() => null)) ?? null;
    return json({
      via: await mailViaOf(env),
      cloudflare: { ready: ready.cloudflare, binding: !!env0.EMAIL, from: env0.MAIL_FROM ?? null },
      m365: { ready: ready.m365, sender: env0.MS_SENDER ?? null, missing: (['MS_TENANT_ID', 'MS_CLIENT_ID', 'MS_CLIENT_SECRET', 'MS_SENDER'] as const).filter((k) => !env0[k]) },
      last: last ? { via: last.via ?? null, ok: !!last.ok, err: last.err ?? null, at: last.at } : null,
    });
  }
  // v275: a test mail (Admin) — each way that is set up, so the Admin sees which works
  if (p === '/api/inbox/mailtest' && req.method === 'POST') {
    const s = await requireUser(env, req, 'admin');
    const b = (await req.json().catch(() => ({}))) as { to?: string };
    const to = String(b.to ?? '').trim().toLowerCase();
    if (!/^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[a-z]{2,}$/i.test(to)) throw new HttpError(400, 'Give one e-mail address.');
    const ready = mailReady(env0);
    const m: MailOut = {
      to: [to], subject: 'MAS Automate Pick — test mail', files: [],
      text: `This is a test mail from MAS Automate Pick (Settings → Email auto → Mail sending), sent by ${s.u}.`,
      html: `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px">This is a test mail from <b>MAS Automate Pick</b> (Settings → Email auto → Mail sending), sent by ${escHtml(s.u)}.</div>`,
    };
    const out: { via: string; ok: boolean; err?: string }[] = [];
    for (const [key, fn] of [['cloudflare', viaCloudflare], ['m365', viaM365]] as const) {
      if (!ready[key]) { out.push({ via: key, ok: false, err: 'not set up' }); continue; }
      try { await fn(env0, { ...m, subject: `${m.subject} (${key === 'm365' ? 'Microsoft 365' : 'Cloudflare'})` }); out.push({ via: key, ok: true }); }
      catch (e) { out.push({ via: key, ok: false, err: mailErr(e) }); }
    }
    await env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'email-auto', `Test mail: ${out.map((x) => `${x.via} ${x.ok ? 'ok' : 'failed'}`).join(', ')}`).run();
    return json({ results: out });
  }
  // v238: the planner team's addresses (Admin) — GET / POST {list}
  // v242: the addresses every Packing List goes to (Admin) — GET / POST {list}
  if (p === '/api/inbox/plto') {
    const s = await requireUser(env, req, req.method === 'GET' ? 'viewer' : 'admin');
    if (req.method === 'POST') {
      const b = (await req.json().catch(() => ({}))) as { list?: unknown; manual?: boolean };
      const list = cleanFrom(b.list).filter((x) => !x.startsWith('@')).slice(0, 50);
      await d1Retry(() => env.DB.batch([
        env.DB.prepare("INSERT INTO config (k, v) VALUES ('inbox_pl_to', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(list)),
        env.DB.prepare("INSERT INTO config (k, v) VALUES ('inbox_pl_manual', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(b.manual === false ? '0' : '1'),
        env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'email-auto', `Packing List mail to: ${list.length} address${list.length === 1 ? '' : 'es'}`),
      ]));
      return json({ ok: true, list, manual: b.manual !== false });
    }
    return json({ list: await inboxPlTo(env), manual: await inboxPlManual(env) });
  }
  // v245: a Packing List downloaded on Pick & Dispatch (a manual Pick) → mailed to the same addresses, once per content
  if (p === '/api/inbox/plmail' && req.method === 'POST') {
    const s = await requireUser(env, req, 'editor');
    const b = (await req.json().catch(() => ({}))) as { div?: string; rids?: string[]; name?: string; b64?: string; key?: string; force?: boolean };
    const to = await inboxPlTo(env);
    if (!to.length || (!b.force && !(await inboxPlManual(env)))) return json({ ok: true, off: true });
    const rids = (b.rids ?? []).map(String).filter((r) => /^\d{4}-\d{2}-\d{2}~/.test(r)).slice(0, 20);
    const key = String(b.key ?? '').slice(0, 200);
    if (!rids.length || !b.b64 || !key) throw new HttpError(400, 'Packing List, Picks and key needed.');
    if (!b.force) {
      const had = await env.DB.prepare("SELECT id FROM inbox_mail WHERE status = 'mailpl' AND json_extract(opts, '$.key') = ? LIMIT 1").bind(key).first<{ id: number }>();
      if (had) return json({ ok: true, dup: true, id: had.id, to: to.length });
    }
    const div: InboxDiv = b.div === 'kreeda' ? 'kreeda' : 'active';
    const ins = await env.DB.prepare('INSERT INTO inbox_mail (at, msg_id, thread_id, from_addr, subject, status, rid, note, opts, upd_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .bind(now(), `pl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, null, s.u, `Packing List · ${rids.join(', ')}`, 'loading', rids.join(','), `Packing List made on Pick & Dispatch by ${s.u}`, JSON.stringify({ div, key, manual: true, cards: cleanCards((b as { cards?: unknown }).cards) }), now()).run();
    const id = Number(ins.meta.last_row_id);
    await inboxPut(env, id, { name: String(b.name ?? 'Packing_List.xlsx').slice(0, 150), mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', b64: String(b.b64) }, 'pl');
    await d1Retry(() => env.DB.prepare("UPDATE inbox_mail SET status = 'mailpl' WHERE id = ?").bind(id).run());
    // v275: the worker sends it itself (Cloudflare / Microsoft 365) when set up; else the Gmail script, as before
    const job = mailDirect(env0, id, await siteOf(env, req)).catch((e) => { console.log('mail', id, String(e)); return null; });
    if (ctx) ctx.waitUntil(job); else await job;
    return json({ ok: true, id, to: to.length });
  }
  if (p === '/api/inbox/from') {
    const s = await requireUser(env, req, req.method === 'GET' ? 'viewer' : 'admin');
    if (req.method === 'POST') {
      const b = (await req.json().catch(() => ({}))) as { list?: unknown };
      const list = cleanFrom(b.list);
      await d1Retry(() => env.DB.batch([
        env.DB.prepare("INSERT INTO config (k, v) VALUES ('inbox_from', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(list)),
        env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'email-auto', `Planner team addresses: ${list.length}`),
      ]));
      return json({ ok: true, list });
    }
    return json({ list: await inboxFrom(env) });
  }
  // ---- the key (Admin, main system)
  if (p === '/api/inbox/key') {
    const s = await requireUser(env, req, 'admin');
    if (s.app === 'portal') throw new HttpError(403, 'Set in the main system only.');
    if (req.method === 'POST') {
      const key = 'mib_' + b64url(crypto.getRandomValues(new Uint8Array(24)).buffer as ArrayBuffer).replace(/[^A-Za-z0-9]/g, '');
      const hash = await sha256hex(key);
      await d1Retry(() => env.DB.batch([
        env.DB.prepare("INSERT INTO config (k, v) VALUES ('inbox_key', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify({ hash, by: s.u, at: now(), site: req.headers.get('Origin') || '' })),
        env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'email-auto', 'Made the Email auto key (the old one stops working)'),
      ]));
      siteSeen = '';
      return json({ ok: true, key });
    }
    if (req.method === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM config WHERE k = 'inbox_key'"),
        env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'email-auto', 'Removed the Email auto key'),
      ]);
      return json({ ok: true });
    }
    const row = await env.DB.prepare("SELECT v FROM config WHERE k = 'inbox_key'").first<{ v: string }>();
    let k: { by?: string; at?: string } | null = null; try { k = row ? JSON.parse(row.v) : null; } catch { k = null; }
    return json({ set: !!k, by: k?.by ?? null, at: k?.at ?? null });
  }
  // ---- the share link: anyone signed in to this system
  if (p === '/api/inbox/share' && req.method === 'GET') {
    await requireUser(env, req);
    const t = String(url.searchParams.get('t') ?? '');
    if (!/^[A-Za-z0-9]{16,}$/.test(t)) throw new HttpError(400, 'Not a share link.');
    const m = await env.DB.prepare('SELECT id, subject, rid, at FROM inbox_mail WHERE pl_token = ?').bind(t).first<{ id: number; subject: string; rid: string; at: string }>();
    if (!m) throw new HttpError(404, 'This Packing List is not here any more (older than 30 days, or deleted).');
    const f = await env.DB.prepare("SELECT id, name, mime FROM inbox_file WHERE mail_id = ? AND kind = 'pl' ORDER BY id DESC LIMIT 1").bind(m.id).first<{ id: number; name: string; mime: string }>();
    if (!f) throw new HttpError(404, 'No Packing List yet.');
    return json({ name: f.name, mime: f.mime, subject: m.subject, rid: m.rid, at: m.at, b64: await inboxB64(env, f.id) });
  }
  // ---- the Email auto page (Editor)
  const s = await requireUser(env, req, req.method === 'GET' ? 'viewer' : 'editor');
  if (p === '/api/inbox' && req.method === 'GET') {
    const mails = (await env.DB.prepare("SELECT id, at, thread_id, from_addr, subject, status, rid, note, pl_token, reply_at, by_user, upd_at, opts FROM inbox_mail WHERE msg_id IS NULL OR msg_id NOT LIKE 'cmp-%' ORDER BY id DESC LIMIT 60").all<Row>()).results;
    const ids = mails.map((m) => Number(m.id));
    const files = ids.length ? (await env.DB.prepare('SELECT id, mail_id, name, mime, size, parts, kind FROM inbox_file WHERE mail_id IN (SELECT value FROM json_each(?1)) ORDER BY id').bind(JSON.stringify(ids)).all<Row>()).results : [];
    const key = await env.DB.prepare("SELECT 1 FROM config WHERE k = 'inbox_key'").first();
    const site = await siteOf(env, req);
    const picksOf = await inboxPicks(env0, mails);
    return json({ key: !!key, kreeda: !!env0.DB_KREEDA, mails: mails.map((m) => ({ ...m, opts: optsOf(m.opts), picks: picksOf(m), link: m.pl_token ? plLink(site, String(m.pl_token)) : null, files: files.filter((f) => f.mail_id === m.id) })) });
  }
  if (p === '/api/inbox/file' && req.method === 'GET') {
    const id = Number(url.searchParams.get('id'));
    const f = await env.DB.prepare('SELECT id, name, mime FROM inbox_file WHERE id = ?').bind(id).first<{ id: number; name: string; mime: string }>();
    if (!f) throw new HttpError(404, 'No such file.');
    return json({ name: f.name, mime: f.mime, b64: await inboxB64(env, f.id) });
  }
  // v237: skip every mail not started yet (e.g. old mails a new Gmail filter labelled) — nothing is uploaded or replied for them
  if (p === '/api/inbox/skip-all' && req.method === 'POST') {
    const b = (await req.json().catch(() => ({}))) as { before?: string };
    const before = /^\d{4}-\d{2}-\d{2}/.test(String(b.before ?? '')) ? String(b.before) : '9999';
    const r = await env.DB.prepare("UPDATE inbox_mail SET status = 'skip', note = ?, by_user = ?, upd_at = ?, reply_at = COALESCE(reply_at, ?) WHERE status IN ('new', 'check', 'waiting', 'loading') AND at < ?").bind(`Skipped by ${s.u} (not worked)`, s.u, now(), now(), before).run();
    return json({ ok: true, skipped: Number(r.meta.changes) });
  }
  if (p === '/api/inbox/state' && req.method === 'POST') {
    const b = (await req.json().catch(() => ({}))) as { id?: number; status?: string; rid?: string | null; note?: string; take?: boolean; opts?: InboxOpts };
    const id = Number(b.id);
    const st = String(b.status ?? '');
    if (!['new', 'waiting', 'working', 'check', 'upload', 'confirm', 'go', 'delete', 'deleted', 'gone', 'done', 'error', 'skip'].includes(st)) throw new HttpError(400, 'Unknown state.');
    // "take": only one Email auto page works a mail (another page open on another PC leaves it)
    if (b.take) {
      const r = await env.DB.prepare("UPDATE inbox_mail SET status = 'working', by_user = ?, upd_at = ? WHERE id = ? AND (status IN ('new', 'waiting', 'upload', 'go', 'delete') OR (status = 'working' AND upd_at < ?))").bind(s.u, now(), id, new Date(Date.now() - 15 * 60e3).toISOString()).run();
      return json({ ok: Number(r.meta.changes) > 0 });
    }
    // a new error is replied to again (after Run again)
    // v235: a question (check) is sent again when asked again
    await env.DB.prepare("UPDATE inbox_mail SET status = ?, rid = COALESCE(?, rid), note = ?, by_user = ?, upd_at = ?, opts = COALESCE(?, opts), reply_at = CASE WHEN ? IN ('error', 'check') THEN NULL ELSE reply_at END WHERE id = ?").bind(st, b.rid ?? null, String(b.note ?? '').slice(0, 2000), s.u, now(), b.opts ? JSON.stringify(b.opts).slice(0, 20000) : null, st, id).run();
    return json({ ok: true });
  }
  // v233: the plan report(s) of the Pick(s) — kept with the mail, the Gmail script replies all with them and the Pick ID
  if (p === '/api/inbox/report' && req.method === 'POST') {
    const b = (await req.json().catch(() => ({}))) as { id?: number; rid?: string; note?: string; files?: { name: string; b64: string }[]; opts?: InboxOpts };
    const id = Number(b.id);
    const m = await env.DB.prepare('SELECT id FROM inbox_mail WHERE id = ?').bind(id).first<{ id: number }>();
    if (!m) throw new HttpError(404, 'No such mail.');
    if (!b.files?.length) throw new HttpError(400, 'No plan report.');
    await env.DB.prepare("DELETE FROM inbox_part WHERE file_id IN (SELECT id FROM inbox_file WHERE mail_id = ? AND kind = 'rep')").bind(id).run();
    await env.DB.prepare("DELETE FROM inbox_file WHERE mail_id = ? AND kind = 'rep'").bind(id).run();
    for (const f of b.files.slice(0, 10)) await inboxPut(env, id, { name: f.name, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', b64: f.b64 }, 'rep');
    await env.DB.prepare("UPDATE inbox_mail SET status = 'confirm', rid = COALESCE(?, rid), note = ?, by_user = ?, upd_at = ?, opts = COALESCE(?, opts), reply_at = NULL WHERE id = ?").bind(b.rid ? String(b.rid).slice(0, 400) : null, String(b.note ?? '').slice(0, 2000), s.u, now(), b.opts ? JSON.stringify(b.opts).slice(0, 20000) : null, id).run();
    const rids = String(b.rid ?? '').split(',').filter(Boolean);
    const uids = rids.length ? await ensureUids(inboxEnv(env0, b.opts?.div), rids) : new Map<string, string>();
    return json({ ok: true, picks: rids.map((r) => ({ rid: r, pick_id: uids.get(r) ?? null })) });
  }
  if (p === '/api/inbox/pl' && req.method === 'POST') {
    const b = (await req.json().catch(() => ({}))) as { id?: number; name?: string; b64?: string; note?: string; rid?: string };
    const id = Number(b.id);
    const m = await env.DB.prepare('SELECT id, pl_token FROM inbox_mail WHERE id = ?').bind(id).first<{ id: number; pl_token: string | null }>();
    if (!m) throw new HttpError(404, 'No such mail.');
    await env.DB.prepare("DELETE FROM inbox_part WHERE file_id IN (SELECT id FROM inbox_file WHERE mail_id = ? AND kind = 'pl')").bind(id).run();
    await env.DB.prepare("DELETE FROM inbox_file WHERE mail_id = ? AND kind = 'pl'").bind(id).run();
    await inboxPut(env, id, { name: b.name, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', b64: b.b64 }, 'pl');
    // v259: the Simple plant card(s) the page sent go with the mail
    const cards = cleanCards((b as { cards?: unknown }).cards);
    await env.DB.prepare("UPDATE inbox_mail SET opts = json_set(CASE WHEN json_valid(opts) THEN opts ELSE '{}' END, '$.cards', json(?)) WHERE id = ?").bind(JSON.stringify(cards), id).run();
    const t = m.pl_token || b64url(crypto.getRandomValues(new Uint8Array(18)).buffer as ArrayBuffer).replace(/[^A-Za-z0-9]/g, '');
    await env.DB.prepare("UPDATE inbox_mail SET status = 'done', rid = COALESCE(?, rid), pl_token = ?, note = ?, by_user = ?, upd_at = ?, reply_at = NULL WHERE id = ?").bind(b.rid ? String(b.rid) : null, t, String(b.note ?? '').slice(0, 2000), s.u, now(), id).run();
    const site = await siteOf(env, req);
    // v275: the Packing List to the saved addresses goes from the worker when it can (the Gmail script still replies to the thread)
    const job = mailDirect(env0, id, site).catch((e) => { console.log('mail', id, String(e)); return null; });
    if (ctx) ctx.waitUntil(job); else await job;
    return json({ ok: true, link: plLink(site, t) });
  }
  throw new HttpError(404, 'Unknown Email auto path.');
}

/** v275: the mail(s) each outbox row sends to addresses (a Packing List to the saved addresses, a mail written in the
 *  system) — the same for the Gmail script (outbox) and for the worker's own sending (mailDirect) */
type InboxSend = { to: string[]; subject: string; text: string; html: string };
async function inboxSendsOf(env0: Env, env: Env, rows: Row[], files: Row[], picksOf: Awaited<ReturnType<typeof inboxPicks>>, site: string): Promise<{ sendOf: Map<number, InboxSend>; sumOf: Map<number, { text: string; html: string; jobs: Map<string, string> }> }> {
    // v242: a Packing List made by Email auto also goes to the addresses saved in Settings (a separate mail, with a summary)
  const plTo = await inboxPlTo(env);
  // v252: the plant summary (with the JOB IDs) of each Packing List mail
  const sumOf = new Map<number, { text: string; html: string; jobs: Map<string, string> }>();
  for (const m of rows.filter((x) => (x.status === 'done' || x.status === 'mailpl') && files.some((f) => f.mail_id === x.id && f.kind === 'pl'))) {
    try { const sm = await plantSummary(inboxEnv(env0, optsOf(m.opts).div ?? 'active'), String(m.rid ?? '').split(',').filter(Boolean)); if (sm) sumOf.set(Number(m.id), sm); } catch { /* the mail goes without it */ }
    // v259: then the Dashboard's Simple plant card of the Pick(s)
    const cs = optsOf(m.opts).cards ?? [];
    if (cs.length) { const sm = sumOf.get(Number(m.id)); sumOf.set(Number(m.id), { text: sm ? `${sm.text}\n\n${cardsText(cs)}` : cardsText(cs), html: `${sm?.html ?? ''}${cardsHtml(cs)}`, jobs: sm?.jobs ?? new Map() }); }
  }
  const sendOf = new Map<number, { to: string[]; subject: string; text: string; html: string }>();
  if (plTo.length) {
    for (const m of rows.filter((x) => (x.status === 'done' || x.status === 'mailpl') && files.some((f) => f.mail_id === x.id && f.kind === 'pl'))) {
      const o = optsOf(m.opts); const d: InboxDiv = o.div ?? 'active'; const e = inboxEnv(env0, d);
      const rids = String(m.rid ?? '').split(',').filter(Boolean);
      const pk = picksOf(m);
      const parts: { rid: string; uid: string; lines: number; qty: number; pLines: number; pQty: number; rolls: number }[] = [];
      for (const r of rids) {
        const pl = await e.DB.prepare('SELECT COUNT(*) n, ROUND(COALESCE(SUM(qty), 0), 3) q FROM plan WHERE week = ?').bind(r).first<Row>();
        // v259: rolls as on the Packing List (a pallet picked in pieces counts once)
        const pc = await e.DB.prepare("SELECT COUNT(DISTINCT pallet) n, ROUND(COALESCE(SUM(qty), 0), 3) q, COUNT(DISTINCT so || '|' || li || '|' || item) l FROM picks WHERE week = ? AND cancelled_at IS NULL").bind(r).first<Row>();
        parts.push({ rid: r, uid: pk.find((x) => x.rid === r)?.pick_id ?? '', lines: Number(pl?.n ?? 0), qty: Number(pl?.q ?? 0), pLines: Number(pc?.l ?? 0), pQty: Number(pc?.q ?? 0), rolls: Number(pc?.n ?? 0) });
      }
      const [day, plant] = [rids[0]?.slice(0, 10) ?? '', rids[0]?.split('~')[1] ?? ''];
      const dd = day ? `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}` : '';
      const sys = d === 'kreeda' ? 'MAS Kreeda' : 'MAS Active';
      // v245: a Packing List of Pick & Dispatch (manual) — the kinds its picks were made with
      let kind = o.kind === 'offsite' ? 'Offsite' : `Normal · ${o.tally === false ? 'no cut roll tally' : 'cut roll tally'}`;
      if (m.status === 'mailpl') {
        const ks = new Set<string>();
        for (const r of rids) for (const k of (await e.DB.prepare('SELECT DISTINCT kind FROM pick_req WHERE week = ? AND cancelled_at IS NULL').bind(r).all<Row>()).results) ks.add(String(k.kind ?? 'normal'));
        kind = ks.size ? Array.from(ks).map((k) => (k === 'offsite' ? 'Offsite' : k.charAt(0).toUpperCase() + k.slice(1))).join(' + ') : '—';
      }
      const plf = files.filter((f) => f.mail_id === m.id && f.kind === 'pl').slice(-1)[0];
      const link = m.pl_token ? plLink(site, String(m.pl_token)) : null;
      const r3x = (v: number) => Math.round(v * 1000) / 1000;
      const tot = parts.reduce((a, x) => ({ lines: a.lines + x.lines, qty: r3x(a.qty + x.qty), pLines: a.pLines + x.pLines, pQty: r3x(a.pQty + x.pQty), rolls: a.rolls + x.rolls }), { lines: 0, qty: 0, pLines: 0, pQty: 0, rolls: 0 });
      const text = [
        `Packing List — ${sys} · ${plant} · ${dd}`, '',
        `Pick ID: ${parts.map((x) => `${x.uid} (${x.rid})`).join(', ')}`,
        ...(() => { const j = parts.map((x) => sumOf.get(Number(m.id))?.jobs.get(x.rid)).filter(Boolean); return j.length ? [`JOB ID: ${j.join(', ')}`] : []; })(),
        `Pick: ${kind}`,
        `Plan: ${tot.lines} lines · QTY ${tot.qty}`,
        `Picked: ${tot.pLines} lines · ${tot.rolls} rolls · QTY ${tot.pQty}`,
        `Not picked: ${Math.max(0, tot.lines - tot.pLines)} lines · QTY ${r3x(Math.max(0, tot.qty - tot.pQty))}`,
        `Packing List: ${plf?.name ?? ''} (attached)`,
        ...(link ? [`Open it in the system (sign in): ${link}`] : []),
        '', ...(m.status === 'mailpl' ? [] : [`Run: ${String(m.note ?? '')}`]),
        m.status === 'mailpl' ? `Made on Pick & Dispatch by ${String(m.from_addr ?? '')}` : `Mail: “${String(m.subject ?? '')}” from ${String(m.from_addr ?? '')}`,
        ...(sumOf.get(Number(m.id)) ? ['', sumOf.get(Number(m.id))!.text] : []),
      ].join('\n');
      sendOf.set(Number(m.id), {
        to: plTo, subject: `Packing List · ${plant} · ${dd} · ${parts.map((x) => x.uid).join(', ')} (${sys})`, text,
        html: inboxCard({ status: 'done', div: d, picks: pk, text: (sumOf.get(Number(m.id)) ? text.slice(0, text.indexOf('\n\nPlant summary')) : text).split('\n').slice(2).join('\n'), link, plName: plf ? String(plf.name) : null, files: plf ? [String(plf.name)] : [], table: sumOf.get(Number(m.id))?.html ?? null }),
      });
    }
  }
  // v265: a mail written in the system (Profile → Mail): the script sends it as it is, with its files
  for (const m of rows.filter((x) => x.status === 'compose')) {
    const o = optsOf(m.opts) as { to?: string[]; subject?: string; text?: string; html?: string };
    if (o.to?.length) sendOf.set(Number(m.id), { to: o.to, subject: String(o.subject ?? m.subject ?? ''), text: String(o.text ?? ''), html: String(o.html ?? '') });
  }
  return { sendOf, sumOf };
}

/* ---------------------------------------------------------------- v275 (API 180): mail straight from the worker
 * Cloudflare Email Service (binding EMAIL + MAIL_FROM) and Microsoft 365 (Graph sendMail with an Entra app) send the
 * Packing List mails and the mails written in the system, so the Gmail script's daily limit (100 recipients on a
 * gmail.com account) no longer stops them. Settings → Email auto → Mail sending chooses the order; whatever these could
 * not send stays for the Gmail script, as before. No key is ever in the code: bindings / Secrets only.
 */
type MailOut = InboxSend & { files: { name: string; mime: string; b64: string }[] };
type MailWay = { key: 'cloudflare' | 'm365'; label: string; send: (env: Env, m: MailOut) => Promise<void> };
const mailErr = (e: unknown) => { const c = (e as { code?: unknown })?.code; return `${c ? `${String(c)} ` : ''}${e instanceof Error ? e.message : String(e)}`.replace(/\s+/g, ' ').trim().slice(0, 240); };
const b64Size = (b: string) => Math.floor((b.length * 3) / 4);
function fromOf(v: string): { email: string; name: string } {
  const m = /^\s*"?([^"<]*?)"?\s*<\s*([^>\s]+@[^>\s]+)\s*>\s*$/.exec(v);
  return m ? { email: m[2], name: m[1].trim() || 'MAS Automate Pick' } : { email: v.trim(), name: 'MAS Automate Pick' };
}
async function viaCloudflare(env: Env, m: MailOut) {
  if (!env.EMAIL || !env.MAIL_FROM) throw new Error('not set up (binding EMAIL + MAIL_FROM)');
  const size = m.files.reduce((a, f) => a + f.b64.length, 0) + m.html.length + m.text.length;
  if (size > 5 * 1024 * 1024 - 64 * 1024) throw new Error('too big for Cloudflare (5 MB a mail)');
  await env.EMAIL.send({
    from: fromOf(env.MAIL_FROM), to: m.to, subject: m.subject, text: m.text, ...(m.html ? { html: m.html } : {}),
    ...(m.files.length ? { attachments: m.files.map((f) => ({ content: f.b64, filename: f.name, type: f.mime, disposition: 'attachment' })) } : {}),
  });
}
let msTok: { tok: string; exp: number; key: string } | null = null;
async function msToken(env: Env): Promise<string> {
  const key = `${env.MS_TENANT_ID}|${env.MS_CLIENT_ID}`;
  if (msTok && msTok.key === key && Date.now() < msTok.exp - 120e3) return msTok.tok;
  const r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(String(env.MS_TENANT_ID))}/oauth2/v2.0/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: String(env.MS_CLIENT_ID), client_secret: String(env.MS_CLIENT_SECRET), scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }),
  });
  const j = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!r.ok || !j.access_token) throw new Error(`sign-in failed: ${String(j.error_description ?? j.error ?? r.status).split(/\r?\n/)[0].slice(0, 160)}`);
  msTok = { tok: j.access_token, exp: Date.now() + Number(j.expires_in ?? 3600) * 1000, key };
  return j.access_token;
}
async function viaM365(env: Env, m: MailOut) {
  if (!env.MS_TENANT_ID || !env.MS_CLIENT_ID || !env.MS_CLIENT_SECRET || !env.MS_SENDER) throw new Error('not set up (MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET, MS_SENDER)');
  if (m.files.reduce((a, f) => a + b64Size(f.b64), 0) > 3 * 1024 * 1024) throw new Error('too big for Microsoft 365 (3 MB of files a mail)');
  const tok = await msToken(env);
  const r = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(env.MS_SENDER)}/sendMail`, {
    method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: {
        subject: m.subject, body: m.html ? { contentType: 'HTML', content: m.html } : { contentType: 'Text', content: m.text },
        toRecipients: m.to.map((a) => ({ emailAddress: { address: a } })),
        ...(m.files.length ? { attachments: m.files.map((f) => ({ '@odata.type': '#microsoft.graph.fileAttachment', name: f.name, contentType: f.mime, contentBytes: f.b64 })) } : {}),
      },
      saveToSentItems: true,
    }),
  });
  if (r.status !== 202) {
    const j = (await r.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
    if (r.status === 401) msTok = null;
    throw new Error(`${r.status} ${j.error?.code ?? ''} ${String(j.error?.message ?? '').slice(0, 160)}`);
  }
}
type MailVia = 'auto' | 'cloudflare' | 'm365' | 'gmail';
const mailReady = (env: Env) => ({ cloudflare: !!(env.EMAIL && env.MAIL_FROM), m365: !!(env.MS_TENANT_ID && env.MS_CLIENT_ID && env.MS_CLIENT_SECRET && env.MS_SENDER) });
async function mailViaOf(env: Env): Promise<MailVia> {
  try { const r = await env.DB.prepare("SELECT v FROM config WHERE k = 'mail_via'").first<{ v: string }>(); const v = String(r?.v ?? 'auto'); return (['auto', 'cloudflare', 'm365', 'gmail'].includes(v) ? v : 'auto') as MailVia; } catch { return 'auto'; }
}
async function mailWays(env0: Env, env: Env): Promise<MailWay[]> {
  const via = await mailViaOf(env); const ok = mailReady(env0);
  const all: MailWay[] = [{ key: 'cloudflare', label: 'Cloudflare', send: viaCloudflare }, { key: 'm365', label: 'Microsoft 365', send: viaM365 }];
  const order = via === 'gmail' ? [] : via === 'm365' ? [all[1], all[0]] : all;
  return order.filter((w) => ok[w.key]);
}
/** send one outbox row (a Packing List / a written mail) from the worker; what it could not send stays for the Gmail script */
async function mailDirect(env0: Env, id: number, site: string): Promise<{ ok: boolean; via?: string; err?: string; skipped?: string }> {
  const env = inboxEnv(env0, 'active');
  const ways = await mailWays(env0, env);
  if (!ways.length) return { ok: false, skipped: 'off' };
  const m = await env.DB.prepare('SELECT id, msg_id, thread_id, subject, from_addr, status, note, rid, pl_token, opts FROM inbox_mail WHERE id = ?').bind(id).first<Row>();
  if (!m || !['mailpl', 'compose', 'done'].includes(String(m.status))) return { ok: false, skipped: 'not a mail to send' };
  if (optsOf(m.opts).direct?.ok) return { ok: true, via: optsOf(m.opts).direct?.via, skipped: 'sent already' };
  const files = (await env.DB.prepare("SELECT id, mail_id, name, kind, mime FROM inbox_file WHERE mail_id = ? AND kind IN ('pl', 'cmp') ORDER BY id").bind(id).all<Row>()).results;
  const { sendOf } = await inboxSendsOf(env0, env, [m], files, await inboxPicks(env0, [m]), site);
  const snd = sendOf.get(id);
  if (!snd || !snd.to.length) return { ok: false, skipped: 'nothing to send' };
  const put = async (d: NonNullable<InboxOpts['direct']>, sentNow: boolean) => {
    const cur = await env.DB.prepare('SELECT opts FROM inbox_mail WHERE id = ?').bind(id).first<{ opts: string | null }>();
    const o = optsOf(cur?.opts); o.direct = d;
    if (sentNow) o.sent = { at: d.at, ok: true, via: d.via, tries: (o.sent?.tries ?? 0) + 1 };
    await d1Retry(() => (sentNow && String(m.status) !== 'done'
      ? env.DB.prepare('UPDATE inbox_mail SET opts = ?, reply_at = ?, upd_at = ? WHERE id = ?').bind(JSON.stringify(o), d.at, now(), id)
      : env.DB.prepare('UPDATE inbox_mail SET opts = ?, upd_at = ? WHERE id = ?').bind(JSON.stringify(o), now(), id)).run());
  };
  await put({ at: now(), ok: false, pending: true }, false);
  const kind = String(m.status) === 'compose' ? 'cmp' : 'pl';
  const fs = files.filter((f) => f.kind === kind); const use = kind === 'pl' ? fs.slice(-1) : fs;
  const att: MailOut['files'] = [];
  for (const f of use) att.push({ name: String(f.name), mime: String(f.mime || 'application/octet-stream'), b64: await inboxB64(env, Number(f.id)) });
  const errs: string[] = [];
  for (const w of ways) {
    try {
      await w.send(env0, { ...snd, files: att });
      await put({ at: now(), ok: true, via: w.key }, true);
      await inboxPing(env, id);
      return { ok: true, via: w.key };
    } catch (e) { errs.push(`${w.label}: ${mailErr(e)}`); }
  }
  const err = errs.join(' · ').slice(0, 400);
  console.log('mail', id, err);
  await put({ at: now(), ok: false, err }, false);
  await inboxPing(env, id);
  return { ok: false, err };
}

/* ---------------------------------------------------------------- v231 (API 149): keep the last 30 days only
 * When the Admin turns it on (Settings → Data manage → Keep 30 days), once a day each system (Active / Kreeda) deletes:
 *  - every Pick whose day is before the cut-off (today in Sri Lanka − 30 days) with all of it: its plan lines, its reports
 *    (ZMMBE / KFC / PFC, ZINSR, ZCOMENT, Korber, ZROLLMGT, ZMM_TRR), picks, pick history, rejected rolls, dispatch, Complete
 *    balance, received times, released stock, notices, uploads list and kept files — the same parts "Delete Pick + history" takes;
 *  - week plans whose last plan date is before the cut-off, with their reports;
 *  - logs by their time: activity, notices, picked pallets (outside the system), uploads list, kept files, usage counts;
 *  - a shared report (no Pick) whose last upload is older than 30 days.
 * Never: users, passwords, settings, plants, API keys, the Pick ID numbers. It deletes in small parts (a few thousand rows a time,
 * at most ~20 s a run) after a response, so nobody waits; what is left goes on the next run.
 */
const KEEP_DAYS = 30;
const PURGE_STEP = 4000;
const RID_GLOB = "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]~*";
function purgeCut() {
  const d = new Date(Date.now() - KEEP_DAYS * 86400000);
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  return { day, iso: `${day}T00:00:00.000Z` };
}
/** what goes: [label, table, WHERE (?1 = cut-off day, ?2 = cut-off time)] */
/** only the values the WHERE uses (D1 refuses extra ones) */
const cutBinds = (w: string, cut: { day: string; iso: string }) => (w.includes('?2') ? [cut.day, cut.iso] : w.includes('?1') ? [cut.day] : []);
const RID_OLD = (c: string) => `(${c} GLOB '${RID_GLOB}' AND substr(${c}, 1, 10) < ?1)`;
const PURGE_PARTS: [string, string, string][] = [
  ['Picks', 'pick_round', `day < ?1 OR ${RID_OLD('rid')}`],
  ['Plan lines (day plans)', 'plan', `plan_type = 'day' AND (${RID_OLD('week')} OR (week NOT GLOB '*~*' AND COALESCE(plan_date, date) < ?1))`],
  ['Plan lines (week plans)', 'plan', `plan_type = 'week' AND week IN (SELECT week FROM plan WHERE plan_type = 'week' GROUP BY week HAVING MAX(COALESCE(plan_date, date, '9999')) < ?1)`],
  ['Picked rolls', 'picks', RID_OLD('week')],
  ['Picks (requests)', 'pick_req', RID_OLD('week')],
  ['Rejected rolls', 'pick_reject', RID_OLD('week')],
  ['Dispatch', 'dispatch', RID_OLD('week')],
  ['Dispatch assigned', 'dispatch_assign', RID_OLD('week')],
  ['Received times', 'plant_received', RID_OLD('week')],
  ['Released stock', 'stock_release', RID_OLD('week')],
  ['ZMMBE / KFC / PFC', 'stock', RID_OLD('rid')],
  ['Already sent', 'stock_sent', RID_OLD('rid')],
  ['ZINSR', 'zinr', RID_OLD('rid')],
  ['ZCOMENT VIEW', 'zcoment', RID_OLD('rid')],
  ['Korber Inventory', 'korber', RID_OLD('rid')],
  ['ZROLLMGT', 'zroll', RID_OLD('rid')],
  ['ZROLLMGT documents', 'zroll_doc', RID_OLD('rid')],
  ['ZMM_TRR', 'ztrr', RID_OLD('rid')],
  ['Line status', 'line_status', RID_OLD('key')],
  ['Balance follow-up', 'follow_close', RID_OLD('ref')],
  ['Complete balance', 'bal_close', RID_OLD('rid')],
  ['UR at first pick', 'ur_base', RID_OLD('rid')],
  ['JOB IDs', 'pick_job', RID_OLD('rid')],
  ['Pick runs', 'pick_run', RID_OLD('rid')],
  ['Days', 'plan_day', 'day < ?1'],
  ['Day ends', 'day_end', 'day < ?1'],
  ['Uploads list', 'uploads', `${RID_OLD('rid')} OR (rid IS NULL AND uploaded_at < ?2)`],
  ['Kept files', 'upload_file', `${RID_OLD('rid')} OR (rid IS NULL AND uploaded_at < ?2)`],
  ['Kept file parts', 'upload_file_part', 'file_id NOT IN (SELECT id FROM upload_file)'],
  ['Notifications', 'notify', `${RID_OLD('rid')} OR at < ?2`],
  ['Picked pallets (outside)', 'pallet_used', 'at < ?2'],
  ['Activity log', 'activity', 'at < ?2'],
  ['Email auto mails', 'inbox_mail', 'at < ?2'],
  ['Email auto files', 'inbox_file', 'mail_id NOT IN (SELECT id FROM inbox_mail)'],
  ['Email auto file parts', 'inbox_part', 'file_id NOT IN (SELECT id FROM inbox_file)'],
  ['Sending confirmations', 'send_conf', 'day < ?1'],
  ['Sending confirmation files', 'send_file', 'conf_id NOT IN (SELECT id FROM send_conf)'],
  ['Sending confirmation file parts', 'send_part', 'file_id NOT IN (SELECT id FROM send_file)'],
  ['Pick learning events', 'learn_event', 'at < ?2'],
  ['Usage counts', 'live_day', 'day < ?1'],
  ['Usage counts', 'live_ep', 'day < ?1'],
];
/** shared reports (no Pick): src in uploads → table (and its src column) */
const SHARED_SRC: [string, string, string | null][] = [
  ['zmmbe', 'stock', 'zmmbe'], ['kfc', 'stock', 'kfc'], ['pfc', 'stock', 'pfc'], ['zinr', 'zinr', null], ['zcoment', 'zcoment', null],
  ['korber', 'korber', null], ['zroll', 'zroll', null], ['ztrr', 'ztrr', null], ['trr', 'trr', null],
];
async function sharedOld(env: Env, cutIso: string): Promise<[string, string, string | null][]> {
  const out: [string, string, string | null][] = [];
  for (const [src, t, col] of SHARED_SRC) {
    try {
      const r = await env.DB.prepare('SELECT MAX(uploaded_at) last FROM uploads WHERE src = ? AND rid IS NULL').bind(src).first<{ last: string | null }>();
      if (r?.last && r.last < cutIso) out.push([src, t, col]);
    } catch { /* table not there */ }
  }
  return out;
}
const sharedWhere = (t: string, col: string | null) => (t === 'trr' ? '1 = 1' : `rid IS NULL${col ? ` AND src = '${col}'` : ''}`);

/** what would go now (for the preview) */
async function purgePreview(env: Env) {
  const cut = purgeCut();
  const parts: { label: string; table: string; rows: number }[] = [];
  for (const [label, t, w] of PURGE_PARTS) {
    try {
      const n = Number((await env.DB.prepare(`SELECT COUNT(*) n FROM ${t} WHERE ${w}`).bind(...cutBinds(w, cut)).first<{ n: number }>())?.n ?? 0);
      if (n) parts.push({ label, table: t, rows: n });
    } catch (e) { if (!/no such (table|column)/i.test(String(e))) throw e; /* else: a table this system does not have */ }
  }
  for (const [src, t, col] of await sharedOld(env, cut.iso)) {
    try {
      const n = Number((await env.DB.prepare(`SELECT COUNT(*) n FROM ${t} WHERE ${sharedWhere(t, col)}`).first<{ n: number }>())?.n ?? 0);
      if (n) parts.push({ label: `Shared ${src.toUpperCase()} (last upload over ${KEEP_DAYS} days ago)`, table: t, rows: n });
    } catch { /* not there */ }
  }
  const picks = Number((await env.DB.prepare(`SELECT COUNT(*) n FROM (SELECT rid FROM pick_round WHERE day < ?1 UNION SELECT DISTINCT week FROM plan WHERE plan_type = 'day' AND ${RID_OLD('week')})`).bind(cut.day).first<{ n: number }>())?.n ?? 0);
  return { cut: cut.day, keepDays: KEEP_DAYS, picks, rows: parts.reduce((a, x) => a + x.rows, 0), parts };
}

/** delete what is older than the cut-off, in parts, for at most `budgetMs`; returns the rows deleted and whether all is done */
async function purgeRun(env: Env, by: string, budgetMs = 20e3) {
  const cut = purgeCut();
  const until = Date.now() + budgetMs;
  let rows = 0, done = true;
  const del = async (t: string, w: string, binds: unknown[]) => {
    for (;;) {
      if (Date.now() > until) { done = false; return; }
      const r = await env.DB.prepare(`DELETE FROM ${t} WHERE rowid IN (SELECT rowid FROM ${t} WHERE ${w} LIMIT ${PURGE_STEP})`).bind(...binds).run();
      const n = Number(r.meta.changes ?? 0); rows += n;
      if (n < PURGE_STEP) return;
    }
  };
  // balance lines that point at a Pick going now stay as lines of their own (as "Delete Pick + history" does)
  try { await env.DB.prepare(`UPDATE plan SET follow_of = NULL WHERE follow_of GLOB '${RID_GLOB}' AND substr(follow_of, 1, 10) < ?1`).bind(cut.day).run(); } catch { /* old schema */ }
  // week plans: their reports go with them (rid = the week)
  let weeks: string[] = [];
  try { weeks = (await env.DB.prepare(`SELECT week FROM plan WHERE plan_type = 'week' GROUP BY week HAVING MAX(COALESCE(plan_date, date, '9999')) < ?1`).bind(cut.day).all<{ week: string }>()).results.map((x) => x.week); } catch { /* none */ }
  const WEEK_PARTS: [string, string][] = [['stock', 'rid'], ['stock_sent', 'rid'], ['zinr', 'rid'], ['zcoment', 'rid'], ['korber', 'rid'], ['zroll', 'rid'], ['zroll_doc', 'rid'],
    ['ztrr', 'rid'], ['uploads', 'rid'], ['bal_close', 'rid'], ['ur_base', 'rid'], ['upload_file', 'rid'], ['picks', 'week'], ['pick_req', 'week'], ['pick_reject', 'week'],
    ['dispatch', 'week'], ['dispatch_assign', 'week'], ['plant_received', 'week'], ['stock_release', 'week'], ['notify', 'rid']];
  for (const [t, c] of WEEK_PARTS) {
    if (!weeks.length || !done) break;
    try { await del(t, `${c} IN (SELECT value FROM json_each(?1))`, [JSON.stringify(weeks)]); } catch { /* not there */ }
  }
  for (const [, t, w] of PURGE_PARTS) {
    if (!done) break;
    try { await del(t, w, cutBinds(w, cut)); } catch (e) { if (!/no such (table|column)/i.test(String(e))) throw e; }
  }
  if (done) for (const [, t, col] of await sharedOld(env, cut.iso)) { try { await del(t, sharedWhere(t, col), []); } catch { /* not there */ } }
  if (rows) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM config WHERE k IN ('c_counts', 'c_pick_counts', 'c_weeks') OR k LIKE 'c_weeks:%'"),
      env.DB.prepare('DELETE FROM cand_cache'),
      env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), by, 'history-keep', `Kept the last ${KEEP_DAYS} days: deleted ${rows} rows from before ${cut.day}${done ? '' : ' (the rest goes on the next run)'}`),
    ]);
    rcache.clear();
    await bumpWrev(env.DB);
    await broadcast(env, { type: 'data', src: 'clear', by, rows });
  }
  await env.DB.prepare("INSERT INTO config (k, v) VALUES ('purge_at', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify({ at: now(), cut: cut.day, rows, done, by })).run();
  return { cut: cut.day, rows, done };
}
/** once a day (or again soon when the last run did not finish) — after a response, only when the Admin turned it on */
const purgeSeen = new Map<string, number>();
async function purgeDue(env: Env): Promise<boolean> {
  const div = env.DIV || 'active';
  if (Date.now() - (purgeSeen.get(div) ?? 0) < 10 * 60e3) return false;
  purgeSeen.set(div, Date.now());
  const st = await getSettings(env);
  if (!st.historyKeep) return false;
  const last = await env.DB.prepare("SELECT v FROM config WHERE k = 'purge_at'").first<{ v: string }>();
  try {
    const p = last ? JSON.parse(last.v) as { at: string; done: boolean } : null;
    if (p && Date.now() - new Date(p.at).getTime() < (p.done ? 24 * 3600e3 : 15 * 60e3)) return false;
  } catch { /* run */ }
  return true;
}
async function handleHistoryKeep(env: Env, req: Request) {
  const s = await requireUser(env, req, 'admin');
  if (s.app === 'portal') throw new HttpError(403, 'This is set in the main system only.');
  if (req.method === 'POST') return json({ ok: true, ...(await purgeRun(env, s.u, 25e3)), preview: await purgePreview(env) });
  const last = await env.DB.prepare("SELECT v FROM config WHERE k = 'purge_at'").first<{ v: string }>();
  let lastRun: unknown = null; try { lastRun = last ? JSON.parse(last.v) : null; } catch { /* none */ }
  return json({ on: (await getSettings(env)).historyKeep === true, lastRun, preview: await purgePreview(env) });
}

/** v177: at most HEAVY_MAX of the big dashboard reads at a time in one Worker isolate; the rest wait in line */
const HEAVY_GET = new Set(['/api/pullplan', '/api/plan-report', '/api/status']);
const HEAVY_MAX = 3;
let heavyN = 0;
/** a short wait on this request's own timer */
const nap = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/**
 * v230: waiting for a turn on this request's OWN timer. (Before, a waiting request was woken by a promise of another request —
 * the Workers runtime does not allow that: it saw the waiting request as "hung" and cancelled it, so with many users opening
 * a page at once most of them got an error.) After 15 s a request goes ahead anyway.
 */
async function heavyGate(): Promise<() => void> {
  const until = Date.now() + 15e3;
  while (heavyN >= HEAVY_MAX && Date.now() < until) await nap(25 + Math.random() * 25);
  heavyN++;
  let done = false;
  return () => { if (done) return; done = true; heavyN--; };
}
async function revCached<T>(env: Env, id: string, base: string[], make: () => Promise<T>): Promise<T> {
  try {
    if (!candCacheReady.has(env.DIV || 'active')) { await env.DB.batch([env.DB.prepare('CREATE TABLE IF NOT EXISTS cand_cache (k TEXT PRIMARY KEY, rev TEXT NOT NULL, at TEXT NOT NULL, v TEXT NOT NULL)'), env.DB.prepare('CREATE INDEX IF NOT EXISTS cand_cache_at ON cand_cache(at)')]); candCacheReady.add(env.DIV || 'active'); }
    const [r1, r2] = await env.DB.batch([
      env.DB.prepare("SELECT k, v FROM config WHERE k IN ('c_drev', 'settings')"),
      env.DB.prepare('SELECT rev, at, v FROM cand_cache WHERE k = ?').bind(id),
    ]);
    let drev = '', st = '';
    for (const x of r1.results as Row[]) { if (x.k === 'c_drev') drev = String(x.v ?? ''); else st = String(x.v ?? ''); }
    const head = `${API_VERSION}|${drev}|${st.length}:${hashStr(st)}`;
    const mrevs = async (items: string[]) => {
      const m: Record<string, string> = {};
      if (!items.length) return m;
      for (const x of (await env.DB.prepare("SELECT k, v FROM config WHERE k IN (SELECT 'c_mrev:' || value FROM json_each(?))").bind(JSON.stringify(items)).all<Row>()).results) m[String(x.k).slice(7)] = String(x.v ?? '');
      return m;
    };
    const hit = (r2.results as Row[])[0];
    if (hit && Date.now() - Date.parse(String(hit.at)) < keepMs()) {
      try {
        const tag = JSON.parse(String(hit.rev)) as { h: string; m: Record<string, string> };
        if (tag.h === head) {
          const cur = await mrevs(Object.keys(tag.m));
          if (Object.keys(tag.m).every((k) => (cur[k] ?? '') === tag.m[k])) return JSON.parse(String(hit.v)) as T;
        }
      } catch { /* an older tag: worked out again */ }
    }
    const t0 = now();
    const v = await make();
    try {
      const txt = JSON.stringify(v);
      const deps = new Set(base.map((x) => normId(x)).filter(Boolean));
      for (const m of txt.matchAll(ITEM_RE)) { const it = normId(m[1]); if (it) deps.add(it); }
      const m = await mrevs(Array.from(deps));
      const tag: Record<string, string> = {};
      for (const it of deps) tag[it] = m[it] ?? '';
      // a pick of one of these Materials while it was worked out: not kept (the next ask works it out again)
      if (Object.values(tag).some((x) => x && x > t0) || txt.length > 1_500_000) return v;
      await env.DB.batch([
        // v161: the old entries go now and then (each delete reads the table's index)
        ...(Math.random() < 0.05 ? [env.DB.prepare('DELETE FROM cand_cache WHERE at < ?').bind(new Date(Date.now() - Math.max(keepMs(), 15 * 60e3)).toISOString())] : []),
        env.DB.prepare('INSERT OR REPLACE INTO cand_cache (k, rev, at, v) VALUES (?,?,?,?)').bind(id, JSON.stringify({ h: head, m: tag }), now(), txt),
      ]);
    } catch { /* only a cache */ }
    return v;
  } catch { return make(); }
}
/**
 * v147: the Korber rolls on the shelf of each plan line (Day / Week plan), kept per line: a line is worked out again only
 * when a pick changed its Material or the Korber item of one of its rolls ("c_mrev:<item>"), or anything else changed
 * ("c_drev"). Only the changed lines are read again; a pick made while they were read is not kept.
 */
async function kavCached(env: Env, id: string, keys: string[], run: (sub: string[]) => Promise<{ key: string; avail: number; rolls: number; its: string | null }[]>) {
  type E = { a: number; r: number; d: Record<string, string>; t: number };
  const out = new Map<string, { key: string; avail: number; rolls: number }>();
  let drev = '', entries: Record<string, E> = {}, ok = false;
  try {
    if (!candCacheReady.has(env.DIV || 'active')) { await env.DB.batch([env.DB.prepare('CREATE TABLE IF NOT EXISTS cand_cache (k TEXT PRIMARY KEY, rev TEXT NOT NULL, at TEXT NOT NULL, v TEXT NOT NULL)'), env.DB.prepare('CREATE INDEX IF NOT EXISTS cand_cache_at ON cand_cache(at)')]); candCacheReady.add(env.DIV || 'active'); }
    const [r1, r2] = await env.DB.batch([
      env.DB.prepare("SELECT v FROM config WHERE k = 'c_drev'"),
      env.DB.prepare('SELECT rev, at, v FROM cand_cache WHERE k = ?').bind(id),
    ]);
    drev = String((r1.results as Row[])[0]?.v ?? '');
    const hit = (r2.results as Row[])[0];
    if (hit && hit.rev === `${API_VERSION}|${drev}`) entries = JSON.parse(String(hit.v)) as Record<string, E>;
    for (const k of Object.keys(entries)) if (!(Date.now() - Number(entries[k].t) < keepMs())) delete entries[k]; // each line 15 minutes at most
    ok = true;
  } catch { /* no cache: all worked out */ }
  const itemOf = (k: string) => normId(k.split('|')[2] ?? '');
  const mrevs = async (items: string[]) => {
    const m: Record<string, string> = {};
    if (!ok || !items.length) return m;
    for (const x of (await env.DB.prepare("SELECT k, v FROM config WHERE k IN (SELECT 'c_mrev:' || value FROM json_each(?))").bind(JSON.stringify(items)).all<Row>()).results) m[String(x.k).slice(7)] = String(x.v ?? '');
    return m;
  };
  const kept = keys.filter((k) => entries[k]);
  const cur = await mrevs(Array.from(new Set(kept.flatMap((k) => Object.keys(entries[k].d)))));
  const stale = keys.filter((k) => !entries[k] || Object.entries(entries[k].d).some(([it, v]) => (cur[it] ?? '') !== v));
  for (const k of keys) if (!stale.includes(k)) out.set(k, { key: k, avail: entries[k].a, rolls: entries[k].r });
  if (stale.length) {
    const t0 = now();
    const rows = await run(stale);
    const by = new Map(rows.map((x) => [String(x.key), x]));
    const deps = new Map<string, string[]>();
    for (const k of stale) {
      const x = by.get(k);
      out.set(k, { key: k, avail: x ? Number(x.avail) : 0, rolls: x ? Number(x.rolls) : 0 });
      deps.set(k, Array.from(new Set([itemOf(k), ...String(x?.its ?? '').split(',').map((t) => normId(t))].filter(Boolean))));
    }
    const m = await mrevs(Array.from(new Set(Array.from(deps.values()).flat())));
    for (const k of stale) {
      const d: Record<string, string> = {};
      for (const it of deps.get(k)!) d[it] = m[it] ?? '';
      if (Object.values(d).some((v) => v && v > t0)) { delete entries[k]; continue; } // picked meanwhile: not kept
      entries[k] = { a: out.get(k)!.avail, r: out.get(k)!.rolls, d, t: Date.now() };
    }
    if (ok) {
      const keep: Record<string, E> = {};
      for (const k of keys) if (entries[k]) keep[k] = entries[k];
      try {
        await env.DB.batch([
          // v161: the old entries go now and then (each delete reads the table's index)
        ...(Math.random() < 0.05 ? [env.DB.prepare('DELETE FROM cand_cache WHERE at < ?').bind(new Date(Date.now() - Math.max(keepMs(), 15 * 60e3)).toISOString())] : []),
          env.DB.prepare('INSERT OR REPLACE INTO cand_cache (k, rev, at, v) VALUES (?,?,?,?)').bind(id, `${API_VERSION}|${drev}`, now(), JSON.stringify(keep)),
        ]);
      } catch { /* only a cache */ }
    }
  }
  return Array.from(out.values());
}
/** v154: kept until any change ("rev" moves on every change) — 10 minutes at most */
async function revKeep<T>(env: Env, id: string, make: () => Promise<T>): Promise<T> {
  try {
    if (!candCacheReady.has(env.DIV || 'active')) { await env.DB.batch([env.DB.prepare('CREATE TABLE IF NOT EXISTS cand_cache (k TEXT PRIMARY KEY, rev TEXT NOT NULL, at TEXT NOT NULL, v TEXT NOT NULL)'), env.DB.prepare('CREATE INDEX IF NOT EXISTS cand_cache_at ON cand_cache(at)')]); candCacheReady.add(env.DIV || 'active'); }
    const [r1, r2] = await env.DB.batch([
      env.DB.prepare("SELECT v FROM config WHERE k = 'rev'"),
      env.DB.prepare('SELECT rev, at, v FROM cand_cache WHERE k = ?').bind(id),
    ]);
    const tag = `${API_VERSION}|${String((r1.results as Row[])[0]?.v ?? '')}`;
    const hit = (r2.results as Row[])[0];
    if (hit && hit.rev === tag && Date.now() - Date.parse(String(hit.at)) < 10 * 60e3) return JSON.parse(String(hit.v)) as T;
    const v = await make();
    try {
      const txt = JSON.stringify(v);
      if (txt.length < 1_500_000) await env.DB.prepare('INSERT OR REPLACE INTO cand_cache (k, rev, at, v) VALUES (?,?,?,?)').bind(id, tag, now(), txt).run();
    } catch { /* only a cache */ }
    return v;
  } catch { return make(); }
}
/** The candidate rolls of a plan line (id = week|so|li|item|date|rid), kept until anything they read changes. */
async function candCached<T>(env: Env, id: string, make: () => Promise<T>): Promise<T> {
  return revCached(env, 'cand|' + id, [normId(String(id).split('|')[3] ?? '')], make);
}
function hashStr(t: string) { let h = 2166136261; for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); }
async function palletPicks(env: Env, pallet: unknown, kenv?: Env): Promise<PalletHist> {
  return (await palletPicksMany(env, [pallet], kenv)).get(String(pallet ?? '')) ?? emptyHist();
}
interface PalletHist { picks: PalletPick[]; base: number | null; full: number | null; before: number; korberLow: KorberLow | null }
const emptyHist = (): PalletHist => ({ picks: [], base: null, full: null, before: 0, korberLow: null });
/**
 * The pick history of many pallets in a few queries (v185b: one query per pallet went over the D1 queries a request may make).
 * v185: the Korber Inventory as uploaded — its Actual Qty the same as (or more than) what the history leaves: the history
 * stays; LESS than the history leaves (taken off the roll outside this system): the Korber Actual Qty is used, less what
 * was picked here after that Korber upload (base lowered, so base − before = what the roll really has)
 */
async function palletPicksMany(env: Env, pallets: unknown[], kenv?: Env): Promise<Map<string, PalletHist>> {
  const ids = Array.from(new Set(pallets.map((p) => String(p ?? '')).filter(Boolean)));
  const out = new Map<string, PalletHist>();
  if (!ids.length) return out;
  const byP = new Map<string, Row[]>();
  for (let i = 0; i < ids.length; i += 400) {
    for (const x of (await env.DB.prepare(`SELECT p.pallet, p.day, p.by_user, p.qty, p.roll_qty, p.week, p.so, p.li, p.at, p.req_id, r.pick_no FROM picks p LEFT JOIN pick_req r ON r.id = p.req_id
      WHERE p.pallet IN (SELECT value FROM json_each(?)) AND p.cancelled_at IS NULL ORDER BY p.id`).bind(JSON.stringify(ids.slice(i, i + 400))).all<Row>()).results) {
      const k0 = String(x.pallet); if (!byP.has(k0)) byP.set(k0, []); byP.get(k0)!.push(x);
    }
  }
  // v196: pallets picked outside the system (Korber file of picked pallets): each row counts as a pick of that QTY
  for (let i = 0; i < ids.length; i += 400) {
    for (const x of (await env.DB.prepare(`SELECT pallet, qty, by_user, at, file_name FROM pallet_used WHERE pallet IN (SELECT value FROM json_each(?)) ORDER BY id`).bind(JSON.stringify(ids.slice(i, i + 400))).all<Row>()).results) {
      const k0 = String(x.pallet); if (!byP.has(k0)) byP.set(k0, []);
      byP.get(k0)!.push({ pallet: x.pallet, day: String(x.at ?? '').slice(0, 10), by_user: x.by_user, qty: x.qty, roll_qty: null, week: '', so: '', li: '', at: x.at, req_id: 0, pick_no: null, used: x.file_name ?? 'upload' });
    }
  }
  // the Korber row of each pallet that has a history (the newest upload when there are several)
  const hist = Array.from(new Set(Array.from(byP.keys()).map(up)));
  const kq = new Map<string, { qty: number; upAt: string }>();
  for (let i = 0; i < hist.length; i += 400) {
    for (const k of (await (kenv ?? env).DB.prepare(`SELECT k.pallet, k.qty, (SELECT MAX(u.uploaded_at) FROM uploads u WHERE u.src = 'korber' AND u.rid = k.rid) up_at FROM korber k WHERE k.pallet IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(hist.slice(i, i + 400))).all<Row>()).results) {
      if (k.qty === null || k.qty === undefined || !Number.isFinite(Number(k.qty))) continue;
      const k0 = up(k.pallet), o = kq.get(k0), at = String(k.up_at ?? '');
      if (!o || at > o.upAt) kq.set(k0, { qty: Number(k.qty), upAt: at });
    }
  }
  for (const id of ids) {
    const ph = byP.get(id) ?? [];
    if (!ph.length) { out.set(id, emptyHist()); continue; }
    const picks: PalletPick[] = ph.map((x) => ({ day: String(x.day), by_user: String(x.by_user), qty: Number(x.qty), plan: x.used ? `Picked outside the system (${String(x.used)})` : periodLabel(x.week), so: String(x.so ?? ''), li: String(x.li ?? ''), pick_no: (x.pick_no as string | null) ?? null, at: String(x.at ?? ''), req: Number(x.req_id) }));
    // the roll's full QTY: from its picks; a pallet only picked outside the system: its Korber Actual Qty
    // (no picked-pallets upload on it: exactly as before — the first pick's roll QTY)
    const fr = ph.find((x) => !x.used && x.roll_qty !== null && x.roll_qty !== undefined && Number.isFinite(Number(x.roll_qty)));
    const full = !ph.some((x) => x.used) ? Number(ph[0].roll_qty) : fr ? Number(fr.roll_qty) : kq.has(up(id)) ? kq.get(up(id))!.qty : r3(ph.reduce((t, x) => t + Number(x.qty || 0), 0));
    const before = r3(picks.reduce((t, x) => t + x.qty, 0));
    let base: number | null = full, korberLow: KorberLow | null = null;
    const k = kq.get(up(id));
    if (k && Number.isFinite(full)) {
      const after = k.upAt ? r3(ph.filter((x) => String(x.at ?? '') > k.upAt).reduce((t, x) => t + Number(x.qty || 0), 0)) : 0;
      const kLeft = Math.max(0, r3(k.qty - after));
      const hLeft = Math.max(0, r3(full - before));
      if (kLeft < hLeft - 0.0005) { base = r3(before + kLeft); korberLow = { korber: r3(k.qty), after, history: hLeft, left: kLeft, at: k.upAt || null }; }
    }
    out.set(id, { picks, base, full, before, korberLow });
  }
  return out;
}
/**
 * v185: a Korber Inventory just uploaded, against the pick history (every user, every Pick), pallet by pallet:
 *   same   — Korber Actual Qty = what the history leaves (the WMS took the picks off): nothing changes
 *   notOut — Korber has MORE than the history leaves (the picks are not out of Korber yet): the history stays
 *   low    — Korber has LESS than the history leaves (taken off outside this system): the Korber Actual Qty is used
 */
/**
 * v189: a roll's inspection lot without ZCMNTVIEW — ZROLLMGT Mat. Doc = ZINSR Material Document, with the same Material,
 * System Batch (= ZINSR Batch) and Vendor Batch. Those rolls are added to the ZCOMENT rows (marked "ZROLLMGT") only when
 * ZCMNTVIEW does not list the roll at all: ZCMNTVIEW stays the first word.
 * v194: worked out for ONE Pick (rid) at a time — its own ZROLLMGT / ZINSR, else the shared ones — and saved under that
 * Pick, so the Pick reads them (v189 joined every Pick's rows at once: over D1's CPU limit, and a Pick's own rows were not
 * read). Returns how many roll + lot rows came from ZROLLMGT.
 */
async function deriveZcoment(env: Env, rid: string): Promise<number> {
  const own = rid ? new Set((await env.DB.prepare("SELECT DISTINCT src FROM uploads WHERE rid = ? AND src IN ('zinr', 'zroll')").bind(rid).all<Row>()).results.map((x) => String(x.src))) : new Set(['zinr', 'zroll']);
  const del = env.DB.prepare("DELETE FROM zcoment WHERE rid = ? AND accept = 'ZROLLMGT'").bind(rid);
  // a Pick with neither of its own: it reads the shared ZCOMENT rows (worked out under the shared rid)
  if (rid && !own.size) { await del.run(); return 0; }
  const zr = own.has('zroll') ? rid : '', zi = own.has('zinr') ? rid : '';
  const r = await env.DB.batch([del, env.DB.prepare(`INSERT INTO zcoment (lot, material, batch, vendor_batch, roll_no, barcode, shade, sys_roll, accept, rid)
      SELECT DISTINCT i.lot, i.material, i.batch, i.vendor_batch, d.vendor_roll, d.barcode, d.shade, d.roll_no, 'ZROLLMGT', ?1
      FROM zroll_doc d JOIN zinr i ON i.mat_doc = d.mat_doc AND i.rid = ?3 AND i.material = d.material AND i.batch = d.batch AND UPPER(COALESCE(i.vendor_batch, '')) = UPPER(COALESCE(d.vendor_batch, ''))
      WHERE d.rid = ?2 AND d.mat_doc IS NOT NULL AND NOT EXISTS (SELECT 1 FROM zcoment c WHERE c.barcode = d.barcode AND c.rid = ?1 AND COALESCE(c.accept, '') <> 'ZROLLMGT')`).bind(rid, zr, zi)]);
  return Number(r[1]?.meta?.changes ?? 0);
}
async function korberUploadCheck(env: Env, rows: Row[]) {
  const kBy = new Map(rows.map((r) => [up(r.pallet), r]));
  const hist = (await env.DB.prepare(`SELECT g.pallet, g.q, f.roll_qty base, g.day, g.lines, g.weeks FROM (SELECT p.pallet, SUM(p.qty) q, MIN(p.id) fid, MAX(p.day) day,
    GROUP_CONCAT(DISTINCT p.so || ' / ' || p.li) lines, GROUP_CONCAT(DISTINCT p.week) weeks FROM picks p WHERE p.cancelled_at IS NULL GROUP BY p.pallet) g JOIN picks f ON f.id = g.fid`).all<Row>()).results;
  const out = { pallets: 0, same: 0, notOut: [] as Row[], low: [] as Row[] };
  for (const h of hist) {
    const k = kBy.get(up(h.pallet));
    if (!k || k.qty === null || k.qty === undefined || !Number.isFinite(Number(k.qty))) continue;
    out.pallets++;
    const roll = Number(h.base ?? k.qty), picked = r3(Number(h.q) || 0), left = Math.max(0, r3(roll - picked)), kq = r3(Number(k.qty));
    const row = { pallet: up(h.pallet), item: k.item ?? null, lot: k.lot ?? null, location: k.location ?? null, roll, picked, left, korber: kq, used: Math.min(left, kq), diff: r3(kq - left),
      lines: h.lines ?? null, picks: String(h.weeks ?? '').split(',').filter(Boolean).map(periodLabel).join(', '), day: h.day ?? null };
    if (Math.abs(kq - left) <= 0.0005) out.same++;
    else if (kq < left) out.low.push(row);
    else out.notOut.push(row);
  }
  out.low.sort((a, b) => Number(a.diff) - Number(b.diff));
  out.notOut.sort((a, b) => Number(b.diff) - Number(a.diff));
  return { pallets: out.pallets, same: out.same, lowN: out.low.length, notOutN: out.notOut.length, low: out.low.slice(0, 3000), notOut: out.notOut.slice(0, 3000) };
}
/** v185: the roll has less in the Korber Inventory than its pick history leaves — the Korber QTY is used */
interface KorberLow { korber: number; after: number; history: number; left: number; at: string | null }
const lowText = (l: KorberLow) => `Korber Actual Qty ${l.korber}${l.after ? ` (less ${l.after} picked after the Korber upload)` : ''} is less than the pick history leaves (${l.history}) — ${l.left} used`;
/** "64.46 on 2026-10-20 · 2026-10-20 C051 Pick 1 · E101698226 / 10 · HJ 5501 · admin" */
const pickText = (k: PalletPick) => `${k.qty} on ${k.day} · ${k.plan} · ${k.so} / ${k.li}${k.pick_no ? ` · HJ ${k.pick_no}` : ''} · ${k.by_user}`;

/** A Korber roll chosen by hand for a shade-report roll that had no matching pallet: same checks, always needs "Confirmed". */
async function manualCandidate(env: Env, pallet: string, m: ManualFor, lineItem: string): Promise<Candidate | undefined> {
  const k = await env.DB.prepare('SELECT * FROM korber WHERE pallet = ?').bind(up(pallet)).first<Row>();
  if (!k) return undefined;
  const checks: Record<string, boolean | null> = {
    item: normId(k.item) === normId(lineItem),
    lot: m.vendor_batch ? up(k.lot) === up(m.vendor_batch) : null,
    hu: m.roll_no ? up(k.supplier_hu) === up(m.roll_no) : null,
    qty: m.roll_qty ? Math.abs(Number(k.qty) - Number(m.roll_qty)) < 0.0005 : null,
    invoice: m.invoice ? up(k.invoice) === up(m.invoice) : null,
    po: m.po ? poMatch(await korberPo(env, k), { po: m.po }) : null,
    barcode: m.barcode ? up(k.pallet) === up(m.barcode) || (!!palletCore(m.barcode) && palletCore(k.pallet) === palletCore(m.barcode)) : false,
  };
  const warnings = [`Chosen by hand${m.barcode ? ` (ZCOMENT barcode ${m.barcode})` : ''}`];
  if (!checks.item) warnings.push(`Item ${k.item} ≠ ${lineItem}`);
  if (checks.lot === false) warnings.push(`Lot ${k.lot} ≠ vendor batch ${m.vendor_batch}`);
  if (checks.hu === false) warnings.push(`Supplier HU ${k.supplier_hu} ≠ roll ${m.roll_no}`);
  // QTY: Korber's Actual Qty is used; a different ZCOMENT Roll qty is not a warning
  if (checks.invoice === false) warnings.push(`Invoice ${k.invoice} ≠ ZINR ${m.invoice}`);
  if (checks.po === false) warnings.push(`Po Number ${(await korberPo(env, k)) ?? '–'} ≠ ZINR ${m.po}`);
  const pp = await palletPicks(env, k.pallet);
  const base = pp.base ?? Number(k.qty);
  const before = pp.before;
  if (pp.korberLow) warnings.push(lowText(pp.korberLow));
  return {
    pallet: String(k.pallet), item: String(k.item), lot: k.lot as string | null, supplier_hu: k.supplier_hu as string | null, location: k.location as string | null, uom: k.uom as string | null,
    invoice: k.invoice as string | null, fifo: (k.fifo as string | null) ?? null, actual_qty: Number(k.qty), base_qty: pp.full ?? base, picked_before: before, available: Math.max(0, r3(base - before)), roll_qty: Number(m.roll_qty ?? k.qty),
    shade: m.shade ?? null, insp_lots: m.lot ? [String(m.lot)] : [], batches: m.batch ? [String(m.batch)] : [], checks, warnings, needsConfirm: true, raw: k.raw as string | null,
    picks: pp.picks,
  };
}

interface Candidate {
  /** v162: a TRANSFER NOTE roll (ZMM_TRR → ZROLLMGT comment TN#) — its details go with the pick (packing list) */
  tn?: Row; tnCap?: number;
  pallet: string; item: string; lot: string | null; supplier_hu: string | null; location: string | null; uom: string | null; invoice: string | null;
  /** Korber Fifo Date (yyyy-mm-dd): rolls chosen by hand are listed oldest first */
  fifo?: string | null;
  actual_qty: number; base_qty: number; picked_before: number; available: number; roll_qty: number; shade: string | null;
  insp_lots: string[]; batches: string[]; checks: Record<string, boolean | null>; warnings: string[]; needsConfirm: boolean; raw: string | null;
  picks: PalletPick[];
  /** matched straight from ZINR to Korber: Item + Lot Number = Vendor Batch + Invoice + Po (no ZCOMENT barcode) */
  direct?: boolean;
  /** in ZROLLMGT under the line's ZMMBE batch (System Batch) at the bin: Barcode Number = Korber Pallet */
  zroll?: boolean;
  /** ZROLLMGT Available Quantity when less than Korber's (reserved in SAP) */
  zrollAvail?: number;
  /** its ZROLLMGT Available is shared with the other rolls of its batch (each has a little in SAP) */
  zpool?: { batch: string; avail: number; pallets: string[] };
  /** v143: an INTERLINING / FUSIBLE item's Korber roll — matched without ZINR / ZCOMENT VIEW / ZROLLMGT */
  trim?: boolean;
  /** the ZCOMENT barcode is not a Korber pallet: found by Supplier Hu = Vendor Roll No (+ Lot, Invoice, Po) */
  byHu?: boolean;
  /** this lot's ZCOMENT row had no barcode: taken from the same roll's row under another inspection lot */
  borrowed?: boolean;
  /** the rest of the roll stays with this SO Plant (other SO lines on the roll have the same SO Plant, or none): no need to cut */
  sameSoPlant?: { plant: string; lines: string[] };
  /** that PO / invoice / lot is shared by several SO lines: the user ticks the rolls (the system does not) */
  pool?: number;
  /** of a shared lot: one of the rolls whose Actual Qty adds up to the lot's QTY (proposed, the user ticks) */
  suggested?: boolean;
  /** the barcode was found under another pallet label (e.g. COMPCP… for CP…) */
  via?: string | null; barcode?: string | null;
  /** the roll's QTY is split over batches in ZCOMENT and adds up to Korber's Actual Qty — or ZCOMENT differs and Korber's is used */
  qtyNote?: string | null; korberQty?: boolean;
  /** how much of the roll is in each batch of this line (ZCOMENT roll qty per inspection lot) */
  parts?: { batch: string; lot: string; qty: number }[];
}

/** "H26698956-P10_B" and "H26698956-P10" are the same invoice (a suffix after "_" is a part of it); a client prefix is left out */
const invRoot = (v: unknown) => up(v).replace(/^[A-Z]{2,10}-(?=[A-Z0-9]{3,}-)/, '').replace(/(_[A-Z0-9]+)+$/, '');
/** the Korber rolls that can be picked: Pick Id 0 (another Pick Id = already on a WMS pick) */
const PICKABLE = "COALESCE(pick_id, '0') IN ('0', '')";

/**
 * The ZROLLMGT check (Settings → Pick rules, on by default): a roll is picked only when its Barcode Number
 *   – is in ZROLLMGT at StorageBin EXPO-FIX (the bin in the settings),
 *   – is a ZCOMENT VIEW Barcode Number, and
 *   – is the Korber Pallet.
 * `env` is the Pick's scoped env (its own ZROLLMGT / ZCOMENT, else the shared ones). check() → null = pickable, else why not.
 */
/** The ZROLLMGT StorageBin rule (Settings → Pick rules): only one bin, or any bin except some (e.g. FIXED) */
function binRule(st: Settings) {
  const sq = (v: unknown) => up(v).replace(/\s+/g, '');
  const mode: 'only' | 'except' = st.pickBinMode === 'except' ? 'except' : 'only';
  const only = sq(st.pickBin || 'EXPO-FIX');
  const ex = Array.from(new Set(String(st.pickBinExcept ?? 'FIXED').split(/[,;\s]+/).map(sq).filter(Boolean)));
  // v282: a TRANSFER NOTE roll has no StorageBin rule — it is picked from whatever bin it is in (tn = true)
  const ok = (b: unknown, tn = false) => tn || (mode === 'only' ? sq(b) === only : !ex.includes(sq(b)));
  const label = mode === 'only' ? only : `any bin except ${ex.join(', ') || '–'}`;
  const why = (b: unknown, _tn = false) => (mode === 'only' ? `ZROLLMGT StorageBin ${b || '–'} — must be ${only}` : `ZROLLMGT StorageBin ${b || '–'} — not picked from (${ex.join(', ')})`);
  return { mode, only, ex, ok, label, why };
}
/**
 * v254: a Korber roll chosen by hand (No Barcode / Manual / + Manual pallet / a replacement) is never a Block or QI roll and
 * never in StorageBin FIXED — whatever the bin rule and the ZROLLMGT check in Settings. Its ZROLLMGT rows (by barcode, else the
 * same roll number) decide; a roll ZROLLMGT does not have is left to the usual checks. Returns why each pallet cannot be chosen.
 */
const HAND_BAD_STATUS = /^(BL|BLK|BLOCK|BLOCKED|QI|Q|QM|QUAL|QUALITY|INSP|INSPECTION)/;
async function handWhy(env: Env, pallets: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const ps = Array.from(new Set(pallets.map(up).filter(Boolean)));
  if (!ps.length) return out;
  let zr: Row[] = [];
  try {
    zr = (await env.DB.prepare('SELECT barcode, bin, status, pcore FROM zroll WHERE barcode IN (SELECT value FROM json_each(?1)) OR pcore IN (SELECT value FROM json_each(?2))')
      .bind(JSON.stringify(ps), JSON.stringify(Array.from(new Set(ps.map(palletCore).filter(Boolean))))).all<Row>()).results;
  } catch { return out; }
  const sq = (v: unknown) => up(v).replace(/[^A-Z0-9]/g, '');
  const rowWhy = (z: Row) => {
    const st = sq(z.status);
    if (st && HAND_BAD_STATUS.test(st)) return `ZROLLMGT Status ${z.status} (Block / QI)`;
    if (sq(z.bin) === 'FIXED') return 'ZROLLMGT StorageBin FIXED';
    return null;
  };
  for (const p of ps) {
    const own = zr.filter((z) => up(z.barcode) === p);
    const rows = own.length ? own : zr.filter((z) => z.pcore && z.pcore === palletCore(p));
    if (!rows.length || rows.some((z) => !rowWhy(z))) continue;
    out.set(p, `chosen by hand: ${Array.from(new Set(rows.map(rowWhy))).join(' · ')} — a roll chosen by hand cannot be Block / QI or in FIXED`);
  }
  return out;
}

async function makeGate(env: Env) {
  const st = await getSettings(env);
  const rule = binRule(st);
  const bin = rule.label;
  const on = st.rollGate !== false;
  // v128: ZROLLMGT Available Quantity is not checked (Korber is the physical stock) unless Settings turns it on
  const useAvail = on && st.zrollAvail === true;
  const loaded = on ? !!(await env.DB.prepare('SELECT /*exact*/ 1 FROM zroll LIMIT 1').first()) : true;
  // ZROLLMGT Status: when the report has it, a roll is picked only at Status UR (unrestricted)
  const hasStatus = on && loaded ? !!(await env.DB.prepare("SELECT /*exact*/ 1 FROM zroll WHERE COALESCE(status, '') <> '' LIMIT 1").first()) : false;
  const statusOk = (v: unknown) => ['UR', 'UNRESTRICTED', 'UNRESTRICTEDUSE', 'UNRESTRICTEDSTOCK', 'UNREST'].includes(up(v).replace(/[^A-Z]/g, ''));
  /** why one ZROLLMGT row is not pickable (null = it is): StorageBin, Status */
  const rowWhy = (z: Row, tn = false): string | null => {
    if (!rule.ok(z.bin, tn)) return rule.why(z.bin, tn);
    if (hasStatus && !statusOk(z.status)) return `ZROLLMGT Status ${z.status || '–'} — must be UR`;
    if (useAvail && z.qty !== null && z.qty !== undefined && Number(z.qty) <= 1e-9) return 'ZROLLMGT Available Quantity 0';
    return null;
  };
  /** the ZROLLMGT rows of a roll: its Barcode Number, else the same roll number (CP… / COMPCP…) */
  const rowsOf = async (ids: string[]) => {
    const zr = (await env.DB.prepare('SELECT barcode, bin, batch, status, material, qty FROM zroll WHERE barcode IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)).all<Row>()).results;
    if (zr.length) return zr;
    const cores = Array.from(new Set(ids.map(palletCore).filter(Boolean)));
    return cores.length ? (await env.DB.prepare('SELECT barcode, bin, batch, status, material, qty FROM zroll WHERE pcore IN (SELECT value FROM json_each(?))').bind(JSON.stringify(cores)).all<Row>()).results : [];
  };
  // zc = the roll came by its ZCOMENT VIEW Barcode Number (that barcode must be a ZCOMENT one); a roll with no ZCOMENT barcode
  // (matched on invoice / lot / supplier HU) needs only its Korber Pallet in ZROLLMGT at the bin
  const check = async (pallet: string, barcode?: string | null, zc = true, tn = false): Promise<string | null> => {
    if (!on) return null;
    if (!loaded) return 'No ZROLLMGT uploaded for this Pick';
    const idl = Array.from(new Set([up(barcode), up(pallet)].filter(Boolean)));
    const ids = JSON.stringify(idl);
    const zr = await rowsOf(idl);
    if (!zr.length) return 'Not in ZROLLMGT';
    if (!zr.some((z) => !rowWhy(z, tn))) return Array.from(new Set(zr.map((z) => rowWhy(z, tn)))).join(' · ');
    if (zc && !(await env.DB.prepare('SELECT 1 FROM zcoment WHERE barcode IN (SELECT value FROM json_each(?)) LIMIT 1').bind(ids).first())) return 'Not a ZCOMENT VIEW Barcode Number';
    return null;
  };
  /** of these Korber pallets, the ones in ZROLLMGT at the bin (all of them when the check is off) */
  const atBin = async (pallets: string[], batches?: Set<string>): Promise<Set<string>> => {
    const ps = Array.from(new Set(pallets.map(up).filter(Boolean)));
    if (!on) return new Set(ps);
    if (!loaded || !ps.length) return new Set();
    const out = new Set<string>();
    // and, when ZROLLMGT has the roll's System Batch, it must be one of the line's ZMMBE batches
    const fine = (z: Row) => !rowWhy(z) && (!batches?.size || !z.batch || batches.has(normId(z.batch)));
    const zr = (await env.DB.prepare('SELECT /*exact*/ barcode, bin, batch, status, qty FROM zroll WHERE barcode IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ps)).all<Row>()).results;
    for (const z of zr) if (fine(z)) out.add(up(z.barcode));
    // a Korber pallet whose ZROLLMGT barcode is written another way (same roll number)
    const rest = ps.filter((x) => !zr.some((z) => up(z.barcode) === x));
    const cores = new Map(rest.map((x) => [palletCore(x), x]).filter(([c0]) => !!c0) as [string, string][]);
    if (cores.size) for (const z of (await env.DB.prepare('SELECT barcode, bin, batch, status, pcore, qty FROM zroll WHERE pcore IN (SELECT value FROM json_each(?))').bind(JSON.stringify(Array.from(cores.keys()))).all<Row>()).results) if (fine(z)) out.add(cores.get(String(z.pcore))!);
    return out;
  };
  /** the roll's ZROLLMGT System Batch (null: not there / no batch) */
  /** ZROLLMGT Available Quantity of each pallet (only where ZROLLMGT has a quantity): a roll with a Reserved part has less */
  // v130: a roll in several StorageBins (a part in FIXED, the rest in an allowed bin): only the Available Quantity of its rows
  // in the allowed bins can be picked — counted always (also when the Available Quantity check is off)
  const splitNote = new Map<string, string>();
  // v215: lineB = the SO line's ZMMBE batches — a roll SAP splits over several System Batches gives the line only the part
  // in the line's batches (never the whole roll for one batch)
  const availOf = async (pallets: string[], lineB?: Set<string>, tnP?: Set<string>) => {
    const out = new Map<string, number>();
    if (!on || !loaded || !pallets.length) return out;
    const all = (await env.DB.prepare('SELECT barcode, qty, rid, bin, status, batch FROM zroll WHERE barcode IN (SELECT value FROM json_each(?)) AND qty IS NOT NULL').bind(JSON.stringify(Array.from(new Set(pallets.map(up))))).all<Row>()).results;
    const byB = new Map<string, Row[]>();
    for (const z of all) { const k = up(z.barcode); const a = byB.get(k); if (a) a.push(z); else byB.set(k, [z]); }
    const okRow = (z: Row, tn = false) => rule.ok(z.bin, tn) && (!hasStatus || statusOk(z.status));
    const zs: Row[] = [];
    const multiB = new Map<string, Set<string>>();
    for (const [k, rs] of byB) {
      const tn = !!tnP?.has(k); // v282: a TRANSFER NOTE roll has no StorageBin rule
      let good = rs.filter((z) => okRow(z, tn));
      const bad = rs.filter((z) => !rule.ok(z.bin, tn) && Number(z.qty ?? 0) > 1e-9);
      const split = good.length > 0 && bad.length > 0;
      // v215: the roll is in several System Batches and some are not this line's: only its rows of the line's batches
      const bats = new Set(rs.filter((z) => Number(z.qty ?? 0) > 1e-9).map((z) => normId(z.batch)).filter(Boolean));
      const multi = !!lineB?.size && bats.size > 1 && Array.from(bats).some((bt) => !lineB.has(bt));
      let other: Row[] = [];
      if (multi) { other = good.filter((z) => !lineB!.has(normId(z.batch)) && Number(z.qty ?? 0) > 1e-9); good = good.filter((z) => lineB!.has(normId(z.batch))); multiB.set(k, lineB!); }
      if (!useAvail && !split && !multi) continue;
      const q = r3(good.reduce((t, z) => t + Number(z.qty ?? 0), 0));
      const notes: string[] = [];
      if (multi) notes.push(`ZROLLMGT: the roll is in ${bats.size} System Batches — ${q} of batch ${Array.from(new Set(good.map((z) => normId(z.batch)))).join(', ') || '–'} is for this SO line (${other.map((z) => `${r3(Number(z.qty))} batch ${normId(z.batch)}`).join(', ')} is not)`);
      if (split) notes.push(`ZROLLMGT: ${q} in ${Array.from(new Set(good.map((z) => z.bin || '–'))).join(', ')} can be picked — ${r3(bad.reduce((t, z) => t + Number(z.qty ?? 0), 0))} is in ${Array.from(new Set(bad.map((z) => z.bin || '–'))).join(', ')}`);
      if (notes.length) splitNote.set(k, notes.join(' · '));
      zs.push({ barcode: k, qty: q, rid: rs[0].rid });
    }
    if (!zs.length) return out;
    // the Available Quantity is as of the ZROLLMGT upload: what was picked from the roll since then is taken off
    // (SAP does not show it yet), so a roll with a Reserved part is never picked over what SAP has available
    const zAt = (await env.DB.prepare("SELECT MAX(uploaded_at) at FROM uploads WHERE src = 'zroll' AND rid = ?").bind(String(zs[0].rid ?? '')).first<{ at: string | null }>())?.at ?? '';
    const after = new Map<string, number>();
    for (const x of (await env.DB.prepare('SELECT upper(pallet) p, batch b, SUM(qty) q FROM picks WHERE cancelled_at IS NULL AND at > ? AND upper(pallet) IN (SELECT value FROM json_each(?)) GROUP BY upper(pallet), batch')
      .bind(zAt, JSON.stringify(zs.map((z) => up(z.barcode)))).all<{ p: string; b: string | null; q: number }>()).results) {
      // a split roll: only the picks of the line's batches (a pick with no batch counts too) come off that part
      const lb = multiB.get(x.p);
      const bs = String(x.b ?? '').split(',').map((t) => normId(t)).filter(Boolean);
      if (lb && bs.length && !bs.some((t) => lb.has(t))) continue;
      after.set(x.p, r3((after.get(x.p) ?? 0) + (Number(x.q) || 0)));
    }
    for (const z of zs) out.set(up(z.barcode), Math.max(0, r3(Number(z.qty) - (after.get(up(z.barcode)) ?? 0))));
    return out;
  };
  /** ZROLLMGT Available Quantity per System Batch over the given pallets, less what was picked from them since the upload */
  const poolOf = async (pallets: string[], lineB?: Set<string>) => {
    const out = new Map<string, { avail: number; pallets: string[] }>();
    if (!useAvail || !loaded || !pallets.length) return out;
    // a roll with a Reserved Quantity in SAP keeps its own Available (the reserved part is not picked): not shared
    const reserved = (raw: unknown) => { try { const o = JSON.parse(String(raw ?? '{}')) as Record<string, unknown>; const k = Object.keys(o).find((x) => /^reserved\s*(quantity|qty)?$/i.test(x.trim())); return k ? Number(o[k]) || 0 : 0; } catch { return 0; } };
    const zs = (await env.DB.prepare('SELECT barcode, qty, batch, rid, raw FROM zroll WHERE barcode IN (SELECT value FROM json_each(?)) AND qty IS NOT NULL').bind(JSON.stringify(Array.from(new Set(pallets.map(up))))).all<Row>()).results
      .filter((z) => !(reserved(z.raw) > 1e-9))
      // v215: only the line's batches (a split roll's part in another batch is not this line's)
      .filter((z) => !lineB?.size || !z.batch || lineB.has(normId(z.batch)));
    if (!zs.length) return out;
    const zAt = (await env.DB.prepare("SELECT MAX(uploaded_at) at FROM uploads WHERE src = 'zroll' AND rid = ?").bind(String(zs[0].rid ?? '')).first<{ at: string | null }>())?.at ?? '';
    const after = new Map((await env.DB.prepare('SELECT upper(pallet) p, SUM(qty) q FROM picks WHERE cancelled_at IS NULL AND at > ? AND upper(pallet) IN (SELECT value FROM json_each(?)) GROUP BY upper(pallet)')
      .bind(zAt, JSON.stringify(zs.map((z) => up(z.barcode)))).all<{ p: string; q: number }>()).results.map((x) => [x.p, Number(x.q) || 0]));
    for (const z of zs) {
      const b = normId(z.batch); if (!b) continue;
      const e = out.get(b) ?? { avail: 0, pallets: [] }; if (!out.has(b)) out.set(b, e);
      e.avail = r3(e.avail + Number(z.qty) - (after.get(up(z.barcode)) ?? 0)); e.pallets.push(up(z.barcode));
    }
    for (const e of out.values()) e.avail = Math.max(0, e.avail);
    return out;
  };
  // v175: a roll SAP lists in two System Batches (part of it in each): `prefer` (the batches of its ZINSR lot) picks the right one
  const batchOf = async (pallet: string, prefer?: string[]) => {
    if (!loaded) return null;
    const bs = (await rowsOf([up(pallet)])).sort((a, c) => Number(c.qty ?? 0) - Number(a.qty ?? 0)).map((z) => z.batch as string | null).filter(Boolean) as string[];
    const pf = new Set((prefer || []).map((b0) => normId(b0)).filter(Boolean));
    return (pf.size ? bs.find((b0) => pf.has(normId(b0))) : undefined) ?? bs[0] ?? null;
  };
  /** v215: every System Batch of the roll in ZROLLMGT (a roll SAP splits over batches has more than one) */
  const batchesOf = async (pallet: string) => {
    if (!loaded) return [] as string[];
    const zr = await rowsOf([up(pallet)]);
    const live = zr.filter((z) => Number(z.qty ?? 0) > 1e-9);
    return Array.from(new Set((live.length ? live : zr).map((z) => normId(z.batch)).filter(Boolean)));
  };
  const rowOk = (z: Row) => !on || !rowWhy(z);
  const locWhy = locBlocker(st);
  return { on, bin, loaded, hasStatus, useAvail, splitNote, check, atBin, rowOk, rowWhy, batchOf, batchesOf, availOf, poolOf, locWhy };
}

/**
 * The match chain for one plan line (the rules agreed with the warehouse):
 *  1. ZMMBE — SO + Material (= Plan Item Code) + LI: UR = Total stock − SO QI stock − SO Blocked stock − Assigned Qty, per batch.
 *     What to pick = the plan QTY, but never more than the UR (QTY > UR → the UR; QTY < UR → the QTY).
 *     ALRADY SEND / POSIBAL PENDING do not lower it (report columns only).
 *  2. ZINSR — Sales Order + Material + Line Item + Batch (the ZMMBE batches): the inspection lots and how much of each.
 *  3. ZCOMENT VIEW — Inspection # = the lot: its rolls (Vendor Batch, Vendor Roll No, Barcode Number).
 *  4. Korber (Pick Id 0 only; the master pick history: a pallet is never picked twice, only a cut roll's balance):
 *     a. Barcode Number = Pallet → selected by the system.
 *     b. No barcode (or not in Korber): Invoice Number = Vendor Invoice No (…_B is the same invoice) and Item Number = Material
 *        must agree; Lot Number = Vendor Batch must agree too — when no roll has it, the rolls of the invoice's other lots are
 *        offered ("pick by Lot Number"). Po Number = Purchasing Document and Supplier Hu = Vendor Roll No: when both agree
 *        (one roll) it is selected; otherwise the matching rolls are suggested, best first.
 *     c. A lot with no rolls in ZCOMENT: the rolls of its invoice + item + Lot Number (+ Po); when other SO lines share that
 *        Lot Number the system suggests the rolls whose Actual Qty adds up to the lot's QTY (the user ticks them).
 */
/**
 * v143: INTERLINING / FUSIBLE — when the ZMMBE Material Description of the line (else the Korber Description of the item) has
 * one of these words, the item is picked from Korber without the ZINR / ZCOMENT VIEW / ZROLLMGT checks. The word found, else ''.
 */
const TRIM_WORDS = /(INTERLINING|FUSIBLE)/i; // also inside "100_PO_INTERLINING_MX800"
const trimHdr = new Map<string, number>();
async function trimItem(env: Env, item: string, stock: Row[]): Promise<string> {
  const z = stock.map((x) => String(x.descr ?? '')).find((d) => TRIM_WORDS.test(d));
  if (z) return up(TRIM_WORDS.exec(z)![1]);
  if (stock.some((x) => String(x.descr ?? '').trim())) return ''; // the ZMMBE has a description and it is not one of these
  // an older ZMMBE upload (no description kept): the Korber Description of the item
  const dk = env.DIV || 'active';
  if (Date.now() - (hdrAt.get('tr|' + dk) ?? 0) > 5 * 60e3) { trimHdr.delete(dk); hdrAt.set('tr|' + dk, Date.now()); }
  let ix = trimHdr.get(dk);
  if (ix === undefined) {
    const h = (await env.DB.prepare("SELECT v FROM config WHERE k = 'korber_header'").first<{ v: string }>())?.v;
    ix = h ? (JSON.parse(h) as unknown[]).map(hnorm).findIndex((x) => x === 'description' || x === 'itemdescription') : -1;
    if (h) trimHdr.set(dk, ix); // v156: no Korber uploaded yet: asked again next time
  }
  if (ix < 0) return '';
  const k = await env.DB.prepare('SELECT /*exact*/ raw FROM korber WHERE item = ? LIMIT 1').bind(item).first<{ raw: string | null }>();
  try { const d = String((JSON.parse(String(k?.raw ?? '[]')) as unknown[])[ix] ?? ''); const m = TRIM_WORDS.exec(d); return m ? up(m[1]) : ''; } catch { return ''; }
}
async function pickCandidates(env: Env, week: string, key: string, date: string, line: Row, srid: string = week) {
  const steps: string[] = [];
  const lineId = `${key}|${date}`;
  // the warehouse stock of the line (ZMMBE): plant storage locations (40, 70, 75) are ALRADY SEND, not UR to pick;
  // UR = Total − SO QI − SO Blocked − Assigned (an Assigned Qty is never picked)
  const st0 = await getSettings(env);
  const plantLocs = new Set((st0.plantSlocs || []).map((x) => up(normId(x))));
  // v122: only the SO Plants set up for the Pick's plant (Settings → ZMMBE plants, by its Plants & target times code) give
  // stock — whatever the ZMMBE Plant; nothing set up for that plant = every SO Plant (as before)
  const pCode = (st0.zmmbePlants || []).length ? await pickPlantCode(env, week) : '';
  const own = pickSoPairs(st0.zmmbePlants || [], pCode);
  const soOk = own.own ? new Set(own.pairs.map((x) => x.soPlant)) : null;
  const stockRaw = (await env.DB.prepare("SELECT plant, sloc, so_plant, so, li, material, batch, style, descr, ur, qi, block, assigned, total FROM stock WHERE src = 'zmmbe' AND key = ? ORDER BY batch").bind(key).all<Row>()).results;
  const stockAll = stockRaw.filter((x) => !plantLocs.has(up(normId(x.sloc))));
  // v143: INTERLINING / FUSIBLE in the ZMMBE Material Description (else in the Korber Description of the item): no ZINR,
  // ZCOMENT VIEW or ZROLLMGT check — the Korber rolls of the item are matched straight (Pick Id 0, location, rejected, UR)
  const trims = await trimItem(env, normId(line.item), stockRaw);
  const stock = soOk && !soOk.has('*') ? stockAll.filter((x) => soOk.has(up(x.so_plant))) : stockAll;
  if (stock.length < stockAll.length) steps.push(`${stockAll.length - stock.length} ZMMBE row(s) of SO Plant ${Array.from(new Set(stockAll.filter((x) => !stock.includes(x)).map((x) => up(x.so_plant) || '–'))).join(', ')} left out — not an SO Plant of ${pCode} in Settings → ZMMBE plants.`);
  const pickedLine = Number((await env.DB.prepare('SELECT COALESCE(SUM(qty), 0) q FROM picks WHERE week = ? AND line = ? AND cancelled_at IS NULL').bind(week, lineId).first<{ q: number }>())?.q ?? 0);
  const urTotal = r3(stock.reduce((t, x) => t + Math.max(0, Number(x.ur) || 0), 0));
  const planQty = r3(Number(line.qty));
  // the same SO / LI / Item on other lines of this plan (a week plan has it on several days): what they picked since the ZMMBE
  // upload is not in its UR yet — taken off this line's UR, so the UR is never picked twice
  // (the same ZMMBE time for both counts below — read once)
  const zAtL = await zBaseAt(env, week, (await env.DB.prepare("SELECT MAX(uploaded_at) at FROM uploads WHERE src = 'zmmbe' AND rid IN (?1, '') ORDER BY (rid = ?1) DESC").bind(srid).first<{ at: string | null }>())?.at ?? null);
  const zAt0 = zAtL ?? '';
  const otherAfter = r3(Number((await env.DB.prepare("SELECT COALESCE(SUM(qty), 0) q FROM picks WHERE week = ?1 AND substr(line, 1, length(?2) + 1) = ?2 || '|' AND line <> ?3 AND cancelled_at IS NULL AND at > ?4").bind(week, key, lineId, zAt0).first<{ q: number }>())?.q ?? 0));
  const urFree = Math.max(0, r3(urTotal - otherAfter));
  if (otherAfter > 1e-9) steps.push(`${otherAfter} of this SO / LI / Item was picked for its other plan line(s) since the ZMMBE upload: UR ${urTotal} − ${otherAfter} = ${urFree} for this line.`);
  // 1. what to pick: the plan QTY itself (less what this line already picked), at most the warehouse UR.
  // ALRADY SEND / POSIBAL PENDING are report columns only — they do not lower the QTY to pick.
  // The UR: picks saved before the ZMMBE upload are already out of it; picks after it are not yet (taken off here).
  // v197: a ZMMBE uploaded again after the Pick's first run still holds the rolls picked since the first one (zBaseAt — zAtL above)
  const afterL = zAtL ? Number((await env.DB.prepare('SELECT COALESCE(SUM(qty), 0) q FROM picks WHERE week = ? AND line = ? AND cancelled_at IS NULL AND at > ?').bind(week, lineId, zAtL).first<{ q: number }>())?.q ?? 0) : pickedLine;
  const leftL = Math.max(0, r3(Math.min(planQty - pickedLine, urFree - afterL)));
  let need = r3(pickedLine + leftL);
  // ALRADY SEND (ZMMBE at the plant storage locations) is shown for information
  let sentQ: number | null = null;
  if (await env.DB.prepare("SELECT /*exact*/ 1 FROM stock_sent LIMIT 1").first()) {
    sentQ = r3(Number((await env.DB.prepare("SELECT SUM(COALESCE(total - COALESCE(qi, 0) - COALESCE(block, 0), ur)) q FROM stock_sent WHERE key = ?").bind(key).first<{ q: number | null }>())?.q ?? 0));
    if (sentQ > 1e-9) steps.push(`ALRADY SEND ${sentQ} (ZMMBE at the plant storage locations) — for information: the plan QTY ${planQty} is picked, at most the warehouse UR.`);
  }
  if (!stock.length) steps.push('ZMMBE has no row for this SO / Material / LI — nothing can be picked.');
  else if (planQty - pickedLine > urFree - afterL + 1e-9) steps.push(`Plan QTY ${planQty} is more than the UR ${urTotal} (Total − SO QI − SO Blocked − Assigned): only the UR can be picked.`);
  // the plan QTY taken batch by batch (UR order: the bigger batch first), then lot by lot (2. ZINSR)
  const rejected = new Set((await env.DB.prepare('SELECT DISTINCT pallet FROM pick_reject').all<{ pallet: string }>()).results.map((x) => up(x.pallet)));
  const gate = await makeGate(env);
  const needZinsr = (await getSettings(env)).zrollNeedsZinsr !== false;
  if (trims) steps.push(`${trims}: ZINR, ZCOMENT VIEW and ZROLLMGT are not checked — the Korber rolls of item ${line.item} are matched straight (Pick Id 0, not rejected, location not blocked), up to the UR.`);
  if (gate.on && !gate.loaded && !trims) steps.push(`No ZROLLMGT uploaded for this Pick — upload it (Data tab or the Pick card): only rolls at StorageBin ${gate.bin} can be picked.`);
  // the ZMMBE batches of this line that have UR: a ZCOMENT VIEW roll of another batch is not picked
  const urBatches = new Set(stock.filter((x) => Number(x.ur) > 0).map((x) => normId(x.batch)));
  // v162: TRANSFER NOTE — the ZMM_TRR transfer requests to this SO + Line Item + Material. Its batch's UR (ZMMBE) is the
  // TN-UR: picked first (the TN rolls: ZROLLMGT comment "TN#<number>"), the rest of the UR as before. No TN = no change.
  const tnKey = (v: unknown) => String(v ?? '').trim().replace(/^0+(?=\d)/, '');
  // one Transfer Request Number can have several ZMM_TRR rows (batches / vendor batches): one TN unit per TN + batch, its QTY the
  // rows' Transfer Quantity together
  const trRows: Row[] = [];
  if (!trims) for (const t of (await env.DB.prepare('SELECT * FROM ztrr WHERE to_so = ? AND to_li = ? AND material = ?').bind(normId(line.so), normId(line.li), normId(line.item)).all<Row>()).results) {
    const k0 = `${tnKey(t.tn)}|${normId(t.batch)}`;
    const q0 = r3(Number(t.tqty) > 0 ? Number(t.tqty) : Number(t.approved) > 0 ? Number(t.approved) : Number(t.qty) || 0);
    const u = trRows.find((x) => x.k === k0);
    const rp = txt(t.rep);
    if (u && rp && !(u.reps as string[]).includes(rp)) (u.reps as string[]).push(rp);
    // v281: the From + To SO Report No of each ZMM_TRR row ("72226(260928810B)" + "TN#1768021")
    const trp = txt(t.to_rep);
    if (u && rp && trp && !(u.pairs as { from: string; to: string }[]).some((x) => x.from === rp && x.to === trp)) (u.pairs as { from: string; to: string }[]).push({ from: rp, to: trp });
    if (u) { u.tqty = r3(Number(u.tqty) + q0); u.n = Number(u.n) + 1; if (t.status && !String(u.status ?? '').split(', ').includes(String(t.status))) u.status = [u.status, t.status].filter(Boolean).join(', '); if (t.from_so && !String(u.from_so ?? '').split(', ').includes(String(t.from_so))) u.from_so = [u.from_so, t.from_so].filter(Boolean).join(', '); }
    else trRows.push({ tn: tnKey(t.tn), tn_date: t.tn_date ?? null, from_so: t.from_so ?? null, from_li: t.from_li ?? null, to_plant: t.to_plant ?? null, status: t.status ?? null, batch: normId(t.batch) || null, tqty: q0, approved: 0, qty: 0, k: k0, n: 1, reps: rp ? [rp] : [], pairs: rp && trp ? [{ from: rp, to: trp }] : [] });
  }
  const tnBatches = new Set(trRows.map((t) => normId(t.batch)).filter(Boolean));
  const tnPicked = new Map<string, number>();
  const tnQtyOf = (t: Row) => r3(Number(t.tqty) > 0 ? Number(t.tqty) : Number(t.approved) > 0 ? Number(t.approved) : Number(t.qty) || 0);
  const urOfBatch = (bt: string) => r3(stock.filter((x) => normId(x.batch) === bt).reduce((t, x) => t + Math.max(0, Number(x.ur) || 0), 0));
  /** what the TRANSFER NOTEs of a batch still give this line: their QTY less what was picked for them, at most the batch's UR */
  const tnLeftOf = (bt: string) => Math.min(urOfBatch(bt), r3(trRows.filter((t) => normId(t.batch) === bt).reduce((q, t) => q + Math.max(0, r3(tnQtyOf(t) - (tnPicked.get(String(t.k)) ?? 0))), 0)));
  let tnUr = 0;
  let tnNoLot = 0;
  const tnNoLotB = new Map<string, number>();
  const blocked: Row[] = [];
  let batchSkip = 0;
  const lots: Row[] = [];
  let left = Math.max(0, r3(need - pickedLine));
  const lotsByBatch: { st: Row; z: Row[] }[] = [];
  for (const st of trims ? [] : [...stock].sort((a, b) => Number(b.ur) - Number(a.ur))) {
    if (!(Number(st.ur) > 0)) continue;
    const z = (await env.DB.prepare('SELECT * FROM zinr WHERE so = ? AND li = ? AND material = ? AND batch = ? ORDER BY lot').bind(st.so, st.li, st.material, st.batch).all<Row>()).results;
    if (!z.length) steps.push(`Batch ${st.batch}: not in ZINSR for this SO / LI / Material.`);
    lotsByBatch.push({ st, z });
  }
  // v162: no ZMM_TRR row for it — the TRANSFER NOTE from SAP's own inspection lot of the transfer: a ZINSR lot of this SO line
  // whose ZCOMENT VIEW rows carry "TN#<number>" (Re-inspection / QM Comment) — QTY = that lot's Insp. Lot Quantity
  if (!trims) {
    const lotRows = lotsByBatch.flatMap((x) => x.z);
    const ids = Array.from(new Set(lotRows.map((l) => String(l.lot))));
    if (ids.length) {
      let zt: Row[] = [];
      try { zt = (await env.DB.prepare('SELECT DISTINCT lot, tn FROM zcoment WHERE lot IN (SELECT value FROM json_each(?)) AND tn IS NOT NULL').bind(JSON.stringify(ids)).all<Row>()).results; } catch { /* no zcoment.tn yet */ }
      // a TN already in ZMM_TRR is taken from there (its Transfer Quantity); else each TN + batch: its lots' Insp. Lot Quantity
      const have = new Set(trRows.map((t) => String(t.tn)));
      const byTn = new Map<string, Set<string>>();
      for (const z of zt) for (const t of String(z.tn).split('|').filter(Boolean)) { if (have.has(t)) continue; if (!byTn.has(t)) byTn.set(t, new Set()); byTn.get(t)!.add(String(z.lot)); }
      for (const [t, ls] of byTn) {
        const lr = lotRows.filter((l) => ls.has(String(l.lot)));
        for (const bt of Array.from(new Set(lr.map((l) => normId(l.batch))))) {
          const lb = lr.filter((l) => normId(l.batch) === bt);
          trRows.push({ tn: t, tn_date: null, from_so: null, from_li: null, to_plant: null, batch: bt || null, qty: 0, approved: 0, tqty: r3(lb.reduce((q, l) => q + (Number(l.qty) || 0), 0)), status: null, src: 'zcoment', lots: lb.map((l) => l.lot).join(', '), k: `${t}|${bt}`, n: lb.length });
          if (bt) tnBatches.add(bt);
        }
      }
      if (byTn.size) steps.push(`TRANSFER NOTE not in ZMM_TRR — taken from ZINSR lot + ZCOMENT VIEW comment (QTY = Insp. Lot Quantity): ${Array.from(byTn).map(([t, ls]) => `TN ${t} (lot ${Array.from(ls).join(', ')})`).join(', ')}.`);
    }
  }
  // the TRANSFER NOTE batch first (its UR is the TN-UR), then the bigger UR first as before
  if (tnBatches.size) lotsByBatch.sort((a, b) => Number(tnBatches.has(normId(b.st.batch))) - Number(tnBatches.has(normId(a.st.batch))));
  if (trRows.length) {
    for (const p of (await env.DB.prepare("SELECT json_extract(tn, '$.tn') t, json_extract(tn, '$.batch') b, SUM(qty) q FROM picks WHERE tn >= '{' AND so = ? AND li = ? AND item = ? AND cancelled_at IS NULL GROUP BY 1, 2").bind(line.so, line.li, line.item).all<Row>()).results) { const k0 = `${tnKey(p.t)}|${normId(p.b)}`; tnPicked.set(k0, r3((tnPicked.get(k0) ?? 0) + Number(p.q))); }
    tnUr = r3(Array.from(tnBatches).reduce((q, bt) => q + Math.min(urOfBatch(bt), r3(trRows.filter((t) => normId(t.batch) === bt).reduce((x, t) => x + tnQtyOf(t), 0))), 0));
  }
  // what ZINSR has for this Sales Order: its Line Items (only this one is taken) and this Line Item's batches and lots
  {
    const all = (await env.DB.prepare('SELECT li, batch, lot FROM zinr WHERE so = ? AND material = ?').bind(normId(line.so), normId(line.item)).all<Row>()).results;
    const lis = Array.from(new Set(all.map((x) => String(x.li)))).sort((a, b) => Number(a) - Number(b));
    const mine = all.filter((x) => normId(x.li) === normId(line.li));
    const ub = new Set(stock.filter((x) => Number(x.ur) > 0).map((x) => normId(x.batch)));
    const byB = new Map<string, string[]>(); for (const x of mine) byB.set(String(x.batch), [...(byB.get(String(x.batch)) || []), String(x.lot)]);
    if (all.length) steps.push(`ZINSR — SO ${line.so}: Line Item${lis.length === 1 ? '' : 's'} ${lis.join(', ')}; LI ${line.li} only: ${Array.from(byB).map(([b0, ls]) => `batch ${b0}${ub.has(normId(b0)) ? '' : ' (no UR in ZMMBE — not taken)'} → lot${ls.length === 1 ? '' : 's'} ${ls.join(', ')}`).join(' · ') || 'no lot'}.`);
  }
  // every ZINSR lot of this SO + Line Item + Material (its batches with UR)
  const lineLots = new Set(lotsByBatch.flatMap((x) => x.z.map((l) => String(l.lot))));
  // a lot gives this SO line at most its ZINSR Insp. Lot Quantity: what this line already picked from it comes off
  const pickedLot = new Map<string, number>();
  for (const p of (await env.DB.prepare('SELECT insp_lot, qty FROM picks WHERE week = ? AND line = ? AND cancelled_at IS NULL').bind(week, lineId).all<Row>()).results) {
    const l0 = String(p.insp_lot ?? '').split(',').map((x) => x.trim()).find((x) => lineLots.has(x));
    if (l0) pickedLot.set(l0, r3((pickedLot.get(l0) ?? 0) + Number(p.qty)));
  }
  for (const { st, z } of lotsByBatch) {
    let batchLeft = Math.min(left, Number(st.ur));
    // a TRANSFER NOTE batch with no ZINSR lot of this SO line: the TN QTY (at most its UR) is still picked — from the TN rolls
    if (!z.length && tnBatches.has(normId(st.batch))) { const bt = normId(st.batch); const t = r3(Math.max(0, Math.min(batchLeft, tnLeftOf(bt) - (tnNoLotB.get(bt) ?? 0)))); tnNoLotB.set(bt, r3((tnNoLotB.get(bt) ?? 0) + t)); tnNoLot = r3(tnNoLot + t); left = r3(left - t); continue; }
    for (const x of z) {
      if (lots.some((l) => l.lot === x.lot)) continue;
      const cap = Math.max(0, r3((Number(x.qty) || 0) - (pickedLot.get(String(x.lot)) ?? 0)));
      const take = r3(Math.max(0, Math.min(batchLeft, cap)));
      lots.push({ ...x, zmmbe_ur: st.ur, zmmbe_sloc: st.sloc, lot_need: take, lot_picked: pickedLot.get(String(x.lot)) ?? 0, qty_ok: true });
      batchLeft = r3(batchLeft - take); left = r3(left - take);
    }
  }
  // ZINSR lots of this SO line cover less than the QTY to pick: only what the lots have is picked (a Vendor Batch never gives more)
  if (lots.length && left > 1e-9) {
    const lotsSum = r3(lots.reduce((t, l) => t + Number(l.lot_need), 0));
    steps.push(`ZINSR lots of this SO / LI give ${lotsSum} more (${lots.map((l) => `lot ${l.lot} · ${l.vendor_batch ?? '–'}: ${l.qty}${Number(l.lot_picked) ? ` − ${l.lot_picked} picked` : ''}`).join(', ')})${tnNoLot > 1e-9 ? ` + TRANSFER NOTE ${tnNoLot}` : ''} — ${left} of the QTY to pick has no ZINSR lot and is not picked.`);
    need = r3(pickedLine + lotsSum + tnNoLot);
  }
  const rolls = new Map<string, Candidate>();
  const lotInfo: Row[] = [];
  const manual: Row[] = [];
  const nobarcode: Row[] = [];
  const korberBase = async (k: Row, lot: Row, extra: Partial<Candidate>): Promise<Candidate> => ({
    pallet: String(k.pallet), item: String(k.item), lot: k.lot as string | null, supplier_hu: k.supplier_hu as string | null, location: k.location as string | null, uom: k.uom as string | null,
    invoice: k.invoice as string | null, fifo: (k.fifo as string | null) ?? null, actual_qty: Number(k.qty), base_qty: Number(k.qty), picked_before: 0, available: Number(k.qty), roll_qty: Number(k.qty),
    shade: null, insp_lots: [String(lot.lot)], batches: [String(lot.batch)], checks: {}, warnings: [], needsConfirm: false, raw: k.raw as string | null, picks: [],
    parts: [{ batch: String(lot.batch), lot: String(lot.lot), qty: Number(k.qty) }], ...extra,
  });
  const addRoll = (c: Candidate, lot: Row) => {
    const prev = rolls.get(c.pallet);
    if (prev) {
      if (!prev.insp_lots.includes(String(lot.lot))) prev.insp_lots.push(String(lot.lot));
      if (!prev.batches.includes(String(lot.batch))) prev.batches.push(String(lot.batch));
      // v216: the same roll in another inspection lot of THIS SO line (SAP splits a roll over the line's PO items: 41.666 + 2.465
      // of one 45 roll) — the roll serves each of those lots, so the line can take the QTY of all of them from it
      if (prev.parts?.length && c.parts?.length && !prev.parts.some((p0) => String(p0.lot) === String(lot.lot))) prev.parts.push(...c.parts.filter((p0) => String(p0.lot) === String(lot.lot)));
      return;
    }
    rolls.set(c.pallet, c);
  };
  // pallets that are the Barcode Number of a ZCOMENT roll belong to that roll
  const ownedBy = async (pallet: string) => (await env.DB.prepare('SELECT lot, roll_no FROM zcoment WHERE barcode = ? LIMIT 1').bind(up(pallet)).first<Row>()) ?? null;
  let notPickable = 0, rejectedSkip = 0;
  // v162: TRANSFER NOTE rolls first — ZMM_TRR Transfer Request Number → the ZROLLMGT roll whose QM / RE comment has
  // "TN#<number>" (StorageBin / Status rules as always) → its Barcode Number = Korber Pallet (or the same roll with a prefix,
  // XLLFHP… for HP…) with Item = Material, Lot Number = Vendor Batch, Supplier Hu = Vendor Roll → QTY = ZROLLMGT Available
  // Quantity (at most the TN QTY): the rest of a cut roll stays as its balance
  const tnInfo: Row[] = [];
  const tnSeen = new Set<string>();
  for (const tr of trRows) {
    const tnNo = String(tr.tn).replace(/^0+(?=\d)/, ''), bt = normId(tr.batch), tq = tnQtyOf(tr), done = tnPicked.get(String(tr.k)) ?? 0;
    const urB = bt ? urOfBatch(bt) : 0;
    const info: Row = { tn: tnNo, date: tr.tn_date ?? null, from_so: tr.from_so ?? null, from_li: tr.from_li ?? null, batch: bt || null, qty: tq, picked: r3(done), status: tr.status ?? null, ur: urB, rolls: 0, ok: 0, why: null };
    tnInfo.push(info);
    if (!(urB > 1e-9)) { info.why = `No UR in ZMMBE for batch ${bt || '–'} of this SO line`; steps.push(`TRANSFER NOTE ${tnNo} (batch ${bt || '–'}, QTY ${tq}): no UR of the batch in ZMMBE for ${line.so} / ${line.li} — not picked.`); continue; }
    if (tq - done <= 1e-9) { info.why = 'Picked in full'; steps.push(`TRANSFER NOTE ${tnNo}: ${tq} picked already.`); continue; }
    // v173: the ZROLLMGT rows of the TN — Material = Material, System Batch = Batch, QM Comment 1 = From SO Report No (ZMM_TRR);
    // and, as before, a roll whose comment has TN#<number>
    const reps = (tr.reps as string[] | undefined) ?? [];
    const qmOf = (z: Row) => { try { const o = JSON.parse(String(z.raw ?? '{}')) as Record<string, unknown>; for (const [h, v] of Object.entries(o)) if (hnorm(h) === 'qmcomment1') return v; } catch { /* */ } return null; };
    const byRep = reps.length && bt ? (await env.DB.prepare('SELECT barcode, bin, batch, status, material, qty, pcore, plant, raw FROM zroll WHERE batch = ?').bind(bt).all<Row>()).results
      .filter((z) => (!z.material || normId(z.material) === normId(line.item)) && reps.some((rp) => repMatch(rp, qmOf(z)))) : [];
    // v281: ZMM_TRR has both report numbers — the TN's rolls are the ZROLLMGT rows of the Material + System Batch whose
    // RE Comment 1 has the To SO Report No (TN#1768021) AND the From SO Report No (72226(260928810B)): "72226(260928810B)TN#1768021".
    // Brackets / spaces do not count. Only these (another TN#1768021 roll of another vendor batch is not this TN row's).
    const pairs = (tr.pairs as { from: string; to: string }[] | undefined) ?? [];
    const reOf = (z: Row) => { try { const o = JSON.parse(String(z.raw ?? '{}')) as Record<string, unknown>; for (const [h, v] of Object.entries(o)) if (hnorm(h) === 'recomment1') return v; } catch { /* */ } return null; };
    const pairOf = (z: Row) => { const re = repKey(reOf(z)); return re ? pairs.find((x) => re.includes(repKey(x.to)) && re.includes(repKey(x.from))) ?? null : null; };
    const strict = pairs.length > 0;
    const byRe = strict && bt ? (await env.DB.prepare('SELECT barcode, bin, batch, status, material, qty, pcore, plant, raw FROM zroll WHERE batch = ?').bind(bt).all<Row>()).results
      .filter((z) => (!z.material || normId(z.material) === normId(line.item)) && !!pairOf(z)) : [];
    const byTag = strict ? [] : (await env.DB.prepare("SELECT barcode, bin, batch, status, material, qty, pcore, plant, raw FROM zroll WHERE tn >= '|' AND instr(tn, ?) > 0").bind(`|${tnNo}|`).all<Row>()).results;
    const zr: Row[] = [];
    for (const z of (strict ? byRe : [...byRep, ...byTag])) if (!zr.some((y) => up(y.barcode) === up(z.barcode) && up(y.bin) === up(z.bin))) zr.push(z);
    info.rolls = zr.length; info.rep = reps.join(', ') || null;
    if (!zr.length && strict) { info.why = `No ZROLLMGT roll of Material ${line.item} / System Batch ${bt || '–'} whose RE Comment 1 has ${pairs.map((x) => `${x.from} + ${x.to}`).join(' / ')}`; steps.push(`TRANSFER NOTE ${tnNo}: ${info.why}.`); continue; }
    if (!zr.length) { info.why = reps.length ? `No ZROLLMGT roll of Material ${line.item} / System Batch ${bt || '–'} with QM Comment 1 ${reps.join(' / ')}` : `No ZROLLMGT roll with TN#${tnNo} in its comments`; steps.push(`TRANSFER NOTE ${tnNo}: ${info.why}${gate.loaded ? '' : ' (no ZROLLMGT uploaded for this Pick)'}.`); continue; }
    const why0: string[] = [];
    for (const z of zr) {
      let o: Record<string, unknown> = {}; try { o = JSON.parse(String(z.raw ?? '{}')); } catch { /* */ }
      const rv = (...names: string[]) => { for (const [h, v] of Object.entries(o)) if (names.includes(hnorm(h))) return v; return null; };
      const bc = up(z.barcode), vb = txt(rv('vendorbatch')), vr = txt(up(rv('vendorroll', 'vendorrollno'))), zq = r3(Number(z.qty) || 0);
      const blk = (why: string, k?: Row | null) => { why0.push(why); tnSeen.add(bc); if (k) tnSeen.add(up(k.pallet)); blocked.push({ lot: `TN ${tnNo}`, batch: z.batch ?? bt, roll_no: vr, barcode: bc, shade: txt(rv('shadegrp', 'shade')), pallet: k ? k.pallet : null, qty: zq || null, why: `TRANSFER NOTE ${tnNo}: ${why}` }); };
      if (z.material && normId(z.material) !== normId(line.item)) { blk(`ZROLLMGT Material ${z.material} ≠ ${line.item}`); continue; }
      if (bt && z.batch && normId(z.batch) !== bt) {
        // the same TN's other batch: that TN unit takes it
        if (trRows.some((u) => String(u.tn) === tnNo && normId(u.batch) === normId(z.batch))) { info.rolls = Math.max(0, Number(info.rolls) - 1); continue; }
        blk(`ZROLLMGT System Batch ${z.batch} ≠ TN batch ${bt}`); continue;
      }
      // v281: the Vendor Batch in the From SO Report No ("72226(260928810B)" → 260928810B) = the roll's ZROLLMGT Vendor Batch
      if (strict) {
        const pr = pairOf(z); const want = pr ? repVb(pr.from) : '';
        if (want && vb && !vbSame(want, vb, pr!.from)) { blk(`ZROLLMGT Vendor Batch ${vb} ≠ ${want} (From SO Report No ${pr!.from})`); continue; }
      }
      const rw = gate.on ? gate.rowWhy(z, true) : null;
      if (rw) { blk(rw); continue; }
      if (!(zq > 1e-9)) { blk('ZROLLMGT Available Quantity 0'); continue; }
      // the Korber roll: the Barcode Number, else the same roll number with a prefix (XLLFHP… / COMPCP…) of the same item —
      // of several, the one with Lot Number = Vendor Batch and Supplier Hu = Vendor Roll
      // Korber Lot Number = Vendor Batch (MAS Active) — or = Vendor Roll (MAS Kreeda's Korber); Supplier Hu = Vendor Roll when Korber has it
      const tnLotOk = (x: Row) => !vb || up(x.lot) === up(vb) || (!!vr && up(x.lot) === vr);
      const tnHuOk = (x: Row) => !vr || !x.supplier_hu || up(x.supplier_hu) === vr || (!!vb && up(x.supplier_hu) === up(vb));
      let k = await env.DB.prepare('SELECT * FROM korber WHERE pallet = ?').bind(bc).first<Row>();
      if (!k && z.pcore) {
        const ks = (await env.DB.prepare('SELECT * FROM korber WHERE pcore = ? AND item = ?').bind(z.pcore, normId(line.item)).all<Row>()).results;
        k = ks.length === 1 ? ks[0] : ks.find((x) => tnLotOk(x) && tnHuOk(x)) ?? null;
        if (!k && ks.length > 1) { blk(`${ks.length} Korber pallets carry roll ${bc} (${ks.map((x) => x.pallet).join(', ')}) — none with Lot ${vb ?? '–'} / Supplier Hu ${vr ?? '–'}`); continue; }
      }
      // v173: no pallet = Barcode Number — the Korber roll with Item Number = Material, Lot Number = Vendor Batch, Supplier Hu = Vendor
      // Roll and Invoice Number = Del. Note Num (all four)
      const dn = txt(up(rv('delnotenum', 'deliverynotenum', 'delnote')));
      let by4 = false;
      if (!k && vb && vr && dn) {
        const ks = (await env.DB.prepare('SELECT * FROM korber WHERE item = ?').bind(normId(line.item)).all<Row>()).results
          .filter((x) => tnLotOk(x) && up(x.supplier_hu) === vr && up(x.invoice) === dn && !rolls.has(up(x.pallet)) && !tnSeen.has(up(x.pallet)));
        if (ks.length) { k = ks[0]; by4 = true; }
      }
      if (!k) { blk(`Barcode ${bc} is not in Korber Inventory${vb && vr && dn ? ` (nor a roll with Item ${line.item}, Lot ${vb}, Supplier Hu ${vr}, Invoice ${dn})` : ''}`); continue; }
      const kp = up(k.pallet);
      if (rejected.has(kp)) { rejectedSkip++; blk('rejected roll', k); continue; }
      if (String(k.pick_id ?? '0') !== '0' && String(k.pick_id ?? '') !== '') { notPickable++; blk(`Korber Pick Id ${k.pick_id} (on a WMS pick)`, k); continue; }
      const checks = { item: normId(k.item) === normId(line.item), lot: vb || vr ? tnLotOk(k) : null, hu: vr && k.supplier_hu ? tnHuOk(k) : null, inv: dn && k.invoice ? up(k.invoice) === dn : null, tn: true, bin: true };
      const warns = [checks.item ? '' : `Korber Item ${k.item} ≠ ${line.item}`, checks.lot === false ? `Korber Lot Number ${k.lot ?? '–'} ≠ ZROLLMGT Vendor Batch ${vb ?? '–'} / Vendor Roll ${vr ?? '–'}` : '', checks.hu === false ? `Korber Supplier Hu ${k.supplier_hu ?? '–'} ≠ ZROLLMGT Vendor Roll ${vr}` : '',
        checks.inv === false ? `Korber Invoice Number ${k.invoice ?? '–'} ≠ ZROLLMGT Del. Note Num ${dn}` : ''].filter(Boolean);
      // its ZINSR lots: this SO line's lots of the TN batch (the Vendor Batch's first) — the lot checks of a pick apply to them
      const myL = lots.filter((l) => normId(l.batch) === bt);
      const lsel = myL.filter((l) => up(l.vendor_batch) === up(vb));
      const lot0: Row = (lsel[0] ?? myL[0]) ?? { lot: '', batch: bt };
      const tnRow: Row = { tn: tnNo, date: tr.tn_date ?? null, from_so: tr.from_so ?? null, from_li: tr.from_li ?? null, to_plant: tr.to_plant ?? null, batch: bt || null, qty: tq, status: tr.status ?? null,
        barcode: bc, vendor_batch: vb, vendor_roll: vr, zavail: zq, bin: z.bin ?? null, zplant: z.plant ?? null, shade: txt(rv('shadegrp')), roll_no: txt(rv('rollno')), orig: Number(rv('originalrollqty')) || null,
        rep: reps.join(', ') || null, qm1: txt(qmOf(z)), dn, by4: by4 || undefined };
      const c = await korberBase(k, lot0, { shade: txt(rv('shadegrp')) ?? null, barcode: bc, via: kp !== bc ? kp : null, zroll: true, suggested: true, checks, warnings: warns, needsConfirm: warns.length > 0,
        insp_lots: (lsel.length ? lsel : myL).map((l) => String(l.lot)), batches: [bt || String(lot0.batch)], parts: [{ batch: bt || String(lot0.batch), lot: String(lot0.lot ?? ''), qty: Number(k.qty) }],
        qtyNote: `TRANSFER NOTE ${tnNo} (ZMM_TRR ${tr.from_so ?? '–'} → ${line.so} / ${line.li}, QTY ${tq}) · ZROLLMGT ${bc} ${strict ? `RE Comment 1 ${txt(reOf(z)) ?? '–'}${vb ? ` · Vendor Batch ${vb} ✓` : ''}` : byRep.some((y) => up(y.barcode) === bc) ? `QM Comment 1 ${txt(qmOf(z)) ?? '–'}` : `comment TN#${tnNo}`} · StorageBin ${z.bin ?? '–'} · Available ${zq} = the QTY${kp !== bc ? ` · Korber pallet ${kp}${by4 ? ' (Item, Lot, Supplier Hu and Invoice match)' : ''}` : ''}` });
      c.tn = tnRow; c.tnCap = Math.max(0, r3(Math.min(zq, tq - done)));
      if (!c.insp_lots.length) c.insp_lots = [];
      rolls.set(kp, c); tnSeen.add(bc); tnSeen.add(kp);
      info.ok = Number(info.ok) + 1;
    }
    if (!Number(info.ok)) info.why = Array.from(new Set(why0)).join(' · ') || 'no roll';
    steps.push(`TRANSFER NOTE ${tnNo} (from ${tr.from_so ?? '–'}, batch ${bt}, QTY ${tq}${done ? `, ${done} picked` : ''}; TN-UR ${Math.min(urB, tq)}): ${zr.length} ZROLLMGT roll${zr.length === 1 ? '' : 's'}${strict ? ` with RE Comment 1 ${pairs.map((x) => `${x.from}${x.to}`).join(' / ')}` : reps.length ? ` with QM Comment 1 ${reps.join(' / ')}` : ` with TN#${tnNo}`}${Number(info.ok) ? ` — ${info.ok} matched to Korber (picked first)` : ''}${why0.length ? ` · not pickable: ${Array.from(new Set(why0)).join(' · ')}` : ''}.`);
  }
  for (const lot of lots) {
    const rows0 = (await env.DB.prepare('SELECT * FROM zcoment WHERE lot = ? ORDER BY sys_roll, roll_no').bind(lot.lot).all<Row>()).results;
    lotInfo.push({ lot: lot.lot, batch: lot.batch, qty: lot.qty, need: lot.lot_need, picked: lot.lot_picked, cap: Math.max(0, r3((Number(lot.qty) || 0) - (Number(lot.lot_picked) || 0))), ur: lot.zmmbe_ur, qty_ok: true, invoice: lot.invoice, po: lot.po, vendor_batch: lot.vendor_batch, sloc: lot.sloc, rolls: rows0.length, roll_sum: 0, noShade: !rows0.length });
    // the Korber rolls of this lot's invoice + item (must), Pick Id 0
    const base0 = (await env.DB.prepare(`SELECT /*exact*/ * FROM korber WHERE item = ? AND ${PICKABLE}`).bind(normId(lot.material)).all<Row>()).results.filter((k) => !lot.invoice || invRoot(k.invoice) === invRoot(lot.invoice));
    // ZROLLMGT check: a roll without a ZCOMENT barcode is picked only when its Korber Pallet is in ZROLLMGT at the bin
    const okBin = await gate.atBin(base0.map((k) => String(k.pallet)), urBatches);
    const base = base0.filter((k) => okBin.has(up(k.pallet)));
    const offBin = base0.length - base.length;
    const usable = (k: Row) => { if (rejected.has(up(k.pallet))) { rejectedSkip++; return false; } return true; };
    if (!rows0.length) {
      // 4c. no rolls in ZCOMENT: the rolls of the invoice + item + Lot Number (= Vendor Batch), Po preferred
      const vb = up(lot.vendor_batch);
      const byLot = base.filter((k) => up(k.lot) === vb && usable(k));
      const owned: Row[] = [];
      for (const k of byLot) if (await ownedBy(String(k.pallet))) owned.push(k);
      const free = byLot.filter((k) => !owned.includes(k));
      // the separate category: Korber rolls of the same Invoice + Item (Po first) with another Lot Number — not the barcode of a
      // ZCOMENT roll — that the user may tick for this lot (several), each confirmed ("I checked") as its Lot Number differs
      {
        const inv: Row[] = [];
        const zcOf = new Map<string, string>();
        for (const k of base) {
          if (up(k.lot) === vb || !usable(k)) continue;
          // the barcode of a ZCOMENT roll: only when that roll is in a ZINSR lot of this same SO + Line Item (another lot of it);
          // a roll of another SO / Line Item's lot is that line's roll, even with the same batch
          const own = (await env.DB.prepare('SELECT lot, batch FROM zcoment WHERE barcode = ?').bind(up(k.pallet)).all<Row>()).results;
          if (own.length && !own.some((o) => lineLots.has(String(o.lot)) && urBatches.has(normId(o.batch)))) continue;
          if (own.length) zcOf.set(up(k.pallet), own.map((o) => o.lot).join(', '));
          inv.push(k);
        }
        if (inv.length) {
          const opts = await nbOptions(env, inv, lot, null, 80);
          for (const o of opts) if (zcOf.has(up(o.pallet))) o.zcLots = zcOf.get(up(o.pallet));
          nobarcode.push({ lot: lot.lot, batch: lot.batch, material: lot.material, vendor_batch: lot.vendor_batch, roll_no: null, barcode: null, roll_qty: lot.lot_need, shade: null, invoice: lot.invoice, po: lot.po, noShade: true, invChoice: true,
            options: opts });
          steps.push(`Inspection lot ${lot.lot}: ${inv.length} Korber roll${inv.length === 1 ? '' : 's'} of invoice ${lot.invoice ?? '–'} + item${lot.po ? ' (Po first)' : ''} with another Lot Number — under “Invoice + Item match”: tick the ones to pick.`);
        }
      }
      if (!free.length) {
        // Lot Number not found: offered by Lot Number (the invoice's other lots of the item)
        const other = base.filter((k) => up(k.lot) !== vb && usable(k));
        steps.push(`Inspection lot ${lot.lot}: no Korber roll with Lot Number ${lot.vendor_batch ?? '–'} on invoice ${lot.invoice ?? '–'}${gate.on && offBin ? ` in ZROLLMGT at ${gate.bin} (${offBin} roll${offBin === 1 ? '' : 's'} of the invoice + item are not)` : ''}${other.length ? ' — choose the rolls under “Invoice + Item match”' : ''}.`);
        if (!other.length) manual.push({ lot: lot.lot, batch: lot.batch, material: lot.material, vendor_batch: lot.vendor_batch, roll_no: null, barcode: null, roll_qty: lot.lot_need, shade: null, invoice: lot.invoice, po: lot.po,
          reason: `No Korber roll of item ${lot.material} on invoice ${lot.invoice ?? '–'} (Pick Id 0${gate.on ? `, in ZROLLMGT at ${gate.bin}` : ''})`, suggest: [] });
        continue;
      }
      // other SO lines whose inspection lots have the same Lot Number on the same invoice: the rolls are shared — suggested, not selected
      const sharers = (await env.DB.prepare('SELECT DISTINCT so, li FROM zinr WHERE material = ?1 AND upper(vendor_batch) = ?2 AND NOT (so = ?3 AND li = ?4)').bind(normId(lot.material), vb, normId(line.so), normId(line.li)).all<Row>()).results
        .filter(() => true);
      const cands: Candidate[] = [];
      for (const k of free) {
        const po = lot.po ? poMatch(await korberPo(env, k), lot) : null;
        cands.push(await korberBase(k, lot, { direct: true, checks: { item: true, invoice: lot.invoice ? true : null, lot: true, po, hu: null },
          ...(sharers.length ? { pool: sharers.length + 1 } : {}),
          warnings: po === false ? [`Po Number ${(await korberPo(env, k)) ?? '–'} ≠ ZINSR ${lot.po}`] : [], needsConfirm: po === false,
          qtyNote: `ZINSR → Korber: invoice ${lot.invoice ?? '–'} · item · Lot ${lot.vendor_batch}${po ? ' · Po' : ''} (no rolls in ZCOMENT VIEW)` }));
      }
      // Po first, then the rolls whose Actual Qty adds up to this lot's QTY
      cands.sort((a, b) => Number(b.checks.po === true) - Number(a.checks.po === true));
      if (sharers.length) {
        // the shared Lot Number's rolls are split over all its inspection lots (lot by lot, each the rolls adding up to its QTY),
        // so every SO line gets its own suggestion and two lines are not offered the same rolls
        // (only the lots of SO lines that still have UR in ZMMBE: a line already issued needs no rolls)
        const lotsOfVb = (await env.DB.prepare(`SELECT z.lot, z.qty, z.so, z.li FROM zinr z WHERE z.material = ?1 AND upper(z.vendor_batch) = ?2
          AND EXISTS (SELECT 1 FROM stock s WHERE s.src = 'zmmbe' AND s.so = z.so AND s.li = z.li AND s.material = z.material AND s.batch = z.batch AND s.ur > 0) ORDER BY z.lot`).bind(normId(lot.material), vb).all<Row>()).results;
        const avail = new Map<string, number>();
        const ppm = await palletPicksMany(env, cands.map((c) => c.pallet));
        for (const c of cands) { const pp = ppm.get(String(c.pallet ?? '')) ?? emptyHist(); avail.set(c.pallet, Math.max(0, r3((pp.base ?? c.actual_qty) - pp.before))); }
        let pool0 = cands.filter((c) => c.checks.po !== false && (avail.get(c.pallet) ?? 0) > 1e-9).map((c) => ({ id: c.pallet, q: avail.get(c.pallet)! }));
        let pickSet = new Set<string>();
        for (const l0 of lotsOfVb) {
          const isMine = String(l0.lot) === String(lot.lot);
          // every line splits the same way: each lot by its own Insp. Lot Quantity
          const set = subsetToQty(pool0, Number(l0.qty));
          if (isMine) { pickSet = set; break; }
          pool0 = pool0.filter((x) => !set.has(x.id));
        }
        for (const c of cands) if (pickSet.has(c.pallet)) c.suggested = true;
        steps.push(`Inspection lot ${lot.lot}: Lot Number ${lot.vendor_batch} is shared with ${sharers.length} other SO line${sharers.length === 1 ? '' : 's'} (${sharers.slice(0, 4).map((x) => `${x.so}/${x.li}`).join(', ')}) and ZCOMENT VIEW has no rolls for it — ${pickSet.size} roll${pickSet.size === 1 ? '' : 's'} adding up to ${lot.lot_need} are suggested: tick them (or others).`);
      }
      for (const c of cands) addRoll(c, lot);
      continue;
    }
    for (const sh of rows0) {
      if (!sh.material) sh.material = lot.material;
      const shade = sh.shade as string | null;
      // ZMMBE batch rule: only the rolls of the line's ZMMBE batches (with UR)
      if (sh.batch && urBatches.size && !urBatches.has(normId(sh.batch))) { batchSkip++; continue; }
      const block = (why: string, k?: Row | null) => blocked.push({ lot: lot.lot, batch: sh.batch || lot.batch, roll_no: sh.roll_no ?? null, barcode: sh.barcode ?? null, shade,
        pallet: k ? k.pallet : null, qty: k ? Number(k.qty) : (Number(sh.roll_qty) || null), why });
      // 4a. Barcode Number = Pallet: selected
      let k: Row | null = null;
      if (sh.barcode) {
        k = (await env.DB.prepare('SELECT * FROM korber WHERE pallet = ?').bind(up(sh.barcode)).first<Row>())
          ?? (palletCore(sh.barcode) ? (await env.DB.prepare('SELECT * FROM korber WHERE pcore = ? AND item = ? LIMIT 1').bind(palletCore(sh.barcode), normId(lot.material)).first<Row>()) : null);
        if (k && usable(k)) {
          if (String(k.pick_id ?? '0') !== '0' && String(k.pick_id ?? '') !== '') { notPickable++; continue; }
          const why = await gate.check(String(k.pallet), sh.barcode as string);
          const itemOk = normId(k.item) === normId(lot.material);
          const checks = { item: itemOk, lot: up(k.lot) === up(sh.vendor_batch || lot.vendor_batch), hu: sh.roll_no ? up(k.supplier_hu) === up(sh.roll_no) : null, invoice: lot.invoice && k.invoice ? invRoot(k.invoice) === invRoot(lot.invoice) : null };
          if (why) { block(why, k); continue; }
          // the roll's ZROLLMGT System Batch must be a ZMMBE batch of the line
          const zbs = await gate.batchesOf(String(k.pallet));
          if (zbs.length && urBatches.size && !zbs.some((b0) => urBatches.has(b0))) { block(`ZROLLMGT System Batch ${zbs.join(' / ')} is not this line's ZMMBE batch (${Array.from(urBatches).join(', ')})`, k); continue; }
          const kb = await korberBase(k, lot, { shade, barcode: sh.barcode as string, via: up(k.pallet) === up(sh.barcode) ? null : String(k.pallet), checks,
            warnings: itemOk ? [] : [`Item ${k.item} ≠ ${lot.material}`], needsConfirm: !itemOk });
          addRoll(kb, lot);
          continue;
        }
      }
      // ZROLLMGT check: a ZCOMENT barcode must be the Korber Pallet; a roll with no barcode is matched below (its Korber roll must be in ZROLLMGT at the bin)
      if (gate.on && sh.barcode) { if (!k) block(`Barcode ${sh.barcode} is not in Korber Inventory`); continue; }
      // 4b. no barcode / not in Korber: invoice + item (must), Lot Number (must, else by Lot Number), Po and Supplier Hu (preferred)
      const vb = up(sh.vendor_batch || lot.vendor_batch), hu = up(sh.roll_no);
      const others: Row[] = [];
      for (const k of base) {
        if (!usable(k) || rolls.has(String(k.pallet))) continue;
        const o = await ownedBy(String(k.pallet));
        if (o && !(String(o.lot) === String(sh.lot) && up(o.roll_no) === hu)) continue; // another roll's barcode
        others.push(k);
      }
      const byLot = others.filter((k) => up(k.lot) === vb);
      const pool = byLot.length ? byLot : others;
      const opts = await nbOptions(env, pool, lot, sh);
      const ck = (o: Row) => o.checks as Record<string, boolean | null>;
      const perfect = opts.filter((o) => ck(o).lot && ck(o).hu && ck(o).po !== false && Number(o.available) > 1e-9);
      if (perfect.length === 1) {
        const k = pool.find((x) => up(x.pallet) === up(perfect[0].pallet))!;
        addRoll(await korberBase(k, lot, { shade, byHu: true, barcode: (sh.barcode as string) || null, checks: perfect[0].checks as Record<string, boolean | null>,
          qtyNote: `${sh.barcode ? `Barcode ${sh.barcode} is not in Korber — ` : 'No Barcode Number — '}matched on Invoice, Item, Lot ${k.lot}, Supplier Hu ${k.supplier_hu}${ck(perfect[0]).po ? ', Po' : ''}` }), lot);
        continue;
      }
      if (opts.length) nobarcode.push({ lot: lot.lot, batch: lot.batch, material: lot.material, vendor_batch: sh.vendor_batch, roll_no: sh.roll_no, barcode: null, roll_qty: sh.roll_qty, shade, invoice: lot.invoice, po: lot.po,
        ...(sh.barcode ? { zcBarcode: sh.barcode } : {}), ...(byLot.length ? {} : { lotChoice: true }), options: opts, done: opts.every((o) => Number(o.picked_before) > 0 && Number(o.available) <= 1e-9) });
      else manual.push({ lot: lot.lot, batch: lot.batch, material: lot.material, vendor_batch: sh.vendor_batch, roll_no: sh.roll_no, barcode: sh.barcode ?? null, roll_qty: sh.roll_qty, shade, invoice: lot.invoice, po: lot.po,
        reason: `No Korber roll of item ${lot.material} on invoice ${lot.invoice ?? '–'}${sh.barcode ? ` (barcode ${sh.barcode} is not in Korber)` : ''}${gate.on ? ` in ZROLLMGT at ${gate.bin}` : ''}`, suggest: [] });
    }
  }
  // v143: INTERLINING / FUSIBLE — the Korber rolls of the item (FIFO first), the line's ZMMBE batches with UR as their SAP lines
  if (trims) {
    const bts = [...stock].filter((x) => Number(x.ur) > 0).sort((a, b) => Number(b.ur) - Number(a.ur)).map((x) => String(x.batch));
    if (bts.length) {
      const ks = (await env.DB.prepare(`SELECT /*exact*/ * FROM korber WHERE item = ? AND ${PICKABLE} ORDER BY fifo IS NULL, fifo, lot, supplier_hu`).bind(normId(line.item)).all<Row>()).results;
      for (const k of ks) {
        if (rejected.has(up(k.pallet))) { rejectedSkip++; continue; }
        const c = await korberBase(k, { lot: '', batch: bts[0] }, { insp_lots: [], batches: bts, parts: undefined, checks: {}, warnings: [], needsConfirm: false,
          qtyNote: `${trims} — no ZINR / ZCOMENT VIEW / ZROLLMGT check` });
        (c as Candidate).trim = true;
        rolls.set(c.pallet, c);
      }
      steps.push(`${ks.length} Korber roll${ks.length === 1 ? '' : 's'} of item ${line.item} (Pick Id 0)${ks.length ? '' : ' — none in this Pick\'s Korber Inventory'}.`);
    }
  }
  // 4z. ZMMBE batch → ZROLLMGT System Batch (same Material, StorageBin at the bin, Status UR) → its Barcode Number = Korber Pallet
  // (Pick Id 0): the rolls of the batch straight from SAP's roll management (also a batch with no ZINSR lot / no ZCOMENT barcode)
  if (gate.loaded && !trims) {
    const seenBlock = new Set(blocked.map((b0) => up(b0.barcode || b0.pallet)));
    const mat = normId(line.item);
    for (const st of stock.filter((x) => Number(x.ur) > 0)) {
      const bt = normId(st.batch);
      const zr0 = (await env.DB.prepare('SELECT /*exact*/ barcode, bin, batch, status, material, qty, pcore, so, li, tn, raw FROM zroll WHERE batch = ?').bind(bt).all<Row>()).results;
      // the same Material (a ZROLLMGT row without Material counts; the Korber item is checked below)
      const zr = zr0.filter((z) => !z.material || normId(z.material) === mat || normId(z.material) === normId(st.material));
      if (!zr.length) { steps.push(`Batch ${st.batch}: ZROLLMGT has no roll with System Batch ${bt}${zr0.length ? ` of material ${mat} (${zr0.length} of another material)` : ''}.`); continue; }
      // ZINSR must agree too: Sales Order + Line Item + Material + Batch = the plan line's SO / LI / Item and this batch
      const zi = lotsByBatch.find((x) => normId(x.st.batch) === bt)?.z ?? [];
      if (!zi.length && !needZinsr) {
        // Settings → Pick rules: ZINSR not required for this path — the batch's rolls are this line's when no other SO line has the batch
        zi.push({ lot: '', batch: bt, material: st.material, so: line.so, li: line.li } as Row);
      }
      if (!zi.length) {
        steps.push(`Batch ${st.batch}: ZINSR has no Sales Order ${line.so} + Line Item ${line.li} + Material ${mat} + Batch ${bt} — its ${zr.length} ZROLLMGT roll${zr.length === 1 ? ' is' : 's are'} not taken.`);
        for (const z of zr) {
          const pal = up(z.barcode);
          if (rolls.has(pal) || seenBlock.has(pal)) continue;
          seenBlock.add(pal);
          blocked.push({ lot: '–', batch: st.batch, roll_no: null, barcode: pal, shade: null, pallet: pal, qty: Number(z.qty) || null, why: `ZINSR has no SO ${line.so} / LI ${line.li} / Material ${mat} / Batch ${bt}` });
        }
        continue;
      }
      const lot0: Row = lots.find((l) => normId(l.batch) === bt) ?? { ...zi[0], lot_need: 0 };
      // exactly this SO + LI: the ZINSR lots of this Sales Order + Line Item + Material + Batch (one SO has several Line Items,
      // one Line Item several batches, one batch several lots — and the same batch can be in other SO lines too)
      const myLots = new Set(zi.map((l) => String(l.lot)).filter(Boolean));
      // other SO lines with this batch: in ZINSR, or with UR of it in ZMMBE
      const sharers = (await env.DB.prepare(`SELECT /*exact*/ so, li FROM zinr WHERE material = ?1 AND batch = ?2 AND NOT (so = ?3 AND li = ?4)
        UNION SELECT so, li FROM stock WHERE src = 'zmmbe' AND material = ?1 AND batch = ?2 AND ur > 0 AND NOT (so = ?3 AND li = ?4)`).bind(mat, bt, normId(line.so), normId(line.li)).all<Row>()).results;
      let added = 0, known = 0, off = 0, noK = 0, other = 0, otherLine = 0, shared = 0, tnOther = 0, otherVb = 0;
      // v174: the Vendor Batches of this SO line's ZINSR lots of the batch — a roll of the System Batch with another Vendor Batch is
      // another SO line's roll (one batch holds several vendor batches / lots, each lot its own SO line)
      const lineVb = new Map<string, Row>();
      for (const l of zi) if (l.lot && txt(l.vendor_batch)) lineVb.set(up(l.vendor_batch), l);
      const zrawOf = (z: Row, ...names: string[]) => { try { for (const [h, v] of Object.entries(JSON.parse(String(z.raw ?? '{}')) as Record<string, unknown>)) if (names.includes(hnorm(h))) return txt(up(v)); } catch { /* */ } return null; };
      for (const z of zr) {
        const pal = up(z.barcode);
        const zvb = zrawOf(z, 'vendorbatch'), zvr = zrawOf(z, 'vendorroll', 'vendorrollno');
        if (lineVb.size && zvb && !lineVb.has(zvb)) { otherVb++; continue; }
        // ZROLLMGT with its own Sales Order / Line Item: must be this line's
        if ((z.so && normId(z.so) !== normId(line.so)) || (z.li && normId(z.li) !== normId(line.li))) { otherLine++; continue; }
        // v162: a TRANSFER NOTE roll (ZROLLMGT comment TN#) of a ZMM_TRR transfer to another SO line is that line's roll
        if (z.tn && !tnSeen.has(pal)) {
          const tns = String(z.tn).split('|').filter(Boolean);
          const to = Array.from((await tnDest(env, tns)).values()).flat();
          if (to.length && !to.some((t) => t.so === normId(line.so) && t.li === normId(line.li))) { otherLine++; tnOther++; continue; }
        }
        // its Korber pallet: the Barcode Number, else the same roll number (CP… / COMPCP…) of the same item
        let k = await env.DB.prepare('SELECT * FROM korber WHERE pallet = ?').bind(pal).first<Row>();
        if (!k && z.pcore) k = await env.DB.prepare('SELECT * FROM korber WHERE pcore = ? AND item = ? LIMIT 1').bind(z.pcore, mat).first<Row>();
        const kp = k ? up(k.pallet) : pal;
        if (rolls.has(kp)) { rolls.get(kp)!.zroll = true; known++; continue; }
        const why = gate.on ? gate.rowWhy(z) : null;
        if (why) {
          off++;
          if (!seenBlock.has(kp)) { seenBlock.add(kp); blocked.push({ lot: lot0.lot || '–', batch: st.batch, roll_no: null, barcode: pal, shade: null, pallet: k ? kp : null, qty: k ? Number(k.qty) : Number(z.qty) || null, why }); }
          continue;
        }
        if (!k) { noK++; continue; }
        if (normId(k.item) !== mat) { other++; continue; }
        if (rejected.has(kp)) { rejectedSkip++; continue; }
        if (String(k.pick_id ?? '0') !== '0' && String(k.pick_id ?? '') !== '') { notPickable++; continue; }
        // the roll's ZCOMENT lots: when it has some, one must be a ZINSR lot of this SO + LI + batch (else it is another line's roll)
        const zcl = (await env.DB.prepare('SELECT shade, lot FROM zcoment WHERE barcode IN (?, ?)').bind(pal, kp).all<Row>()).results;
        const mine = zcl.find((x) => myLots.has(String(x.lot)));
        if (zcl.length && !mine) { otherLine++; continue; }
        const sh = mine ?? zcl[0] ?? null;
        const lv = zvb ? lineVb.get(zvb) : undefined;
        const l1 = sh?.lot ? { ...lot0, lot: sh.lot } : lv ? { ...lot0, lot: lv.lot, vendor_batch: lv.vendor_batch, invoice: lv.invoice ?? lot0.invoice } : lot0;
        // Korber Lot Number = the roll's Vendor Batch (MAS Kreeda's Korber: = Vendor Roll)
        const lotOk = zvb && k.lot ? up(k.lot) === zvb || (!!zvr && up(k.lot) === zvr) : null;
        // no ZCOMENT lot to tell which SO line the roll is for, and the batch is in other SO lines too: offered, not selected
        const pool = !mine && sharers.length ? sharers.length + 1 : undefined;
        if (pool) shared++;
        addRoll(await korberBase(k, l1, { shade: (sh?.shade as string) ?? null, zroll: true, via: kp !== pal ? kp : null, ...(pool ? { pool } : {}),
          checks: { item: true, batch: true, bin: true, lot: lotOk, hu: null, invoice: lot0.invoice && k.invoice ? invRoot(k.invoice) === invRoot(lot0.invoice) : null },
          ...(lotOk === false ? { warnings: [`Korber Lot Number ${k.lot ?? '–'} ≠ ZROLLMGT Vendor Batch ${zvb}`], needsConfirm: true } : {}),
          qtyNote: `ZMMBE batch ${st.batch}${myLots.size ? ` = ZINSR SO ${line.so} / LI ${line.li} / Material / Batch (ZINSR lot ${Array.from(myLots).join(', ')})` : ' (ZINSR not required — Settings)'} = ZROLLMGT System Batch → Barcode ${pal}${kp !== pal ? ` (Korber pallet ${kp})` : ''} = Korber Pallet${gate.on ? ` · StorageBin ${gate.bin}${gate.hasStatus ? ' · Status UR' : ''}` : ''}` }), l1);
        added++;
      }
      steps.push(`Batch ${st.batch}: ZROLLMGT has ${zr.length} roll${zr.length === 1 ? '' : 's'} with this System Batch${added ? ` — ${added} matched straight to Korber` : ''}${known ? `, ${known} already matched` : ''}${otherLine ? `, ${otherLine} belong to another SO / Line Item (ZCOMENT lot / ZROLLMGT SO${tnOther ? ` / TRANSFER NOTE of another SO line: ${tnOther}` : ''})` : ''}${off ? `, ${off} not pickable (bin / status)` : ''}${noK ? `, ${noK} not in this Pick's Korber` : ''}${other ? `, ${other} another item in Korber` : ''}${otherVb ? `, ${otherVb} of another Vendor Batch (this SO line's ZINSR lots: ${Array.from(lineVb.keys()).join(', ')}) — another SO line's rolls` : ''}.${shared ? ` ${shared} roll${shared === 1 ? ' has' : 's have'} no ZCOMENT lot and batch ${bt} is in ${sharers.length} other SO line${sharers.length === 1 ? '' : 's'} (${sharers.slice(0, 4).map((x) => `${x.so}/${x.li}`).join(', ')}) — tick them yourself.` : ''}`);
    }
  } else if (gate.on) steps.push('ZMMBE batch → ZROLLMGT System Batch: no ZROLLMGT uploaded for this Pick.');
  // the Invoice + Item category offers only rolls not matched already (a matched roll is ticked in Matched rolls)
  for (let i = nobarcode.length - 1; i >= 0; i--) {
    const m = nobarcode[i];
    if (!m.invChoice) continue;
    m.options = (m.options as Row[]).filter((o) => !rolls.has(up(o.pallet)));
    if (!(m.options as Row[]).length) nobarcode.splice(i, 1);
  }
  if (batchSkip) steps.push(`${batchSkip} ZCOMENT VIEW roll${batchSkip === 1 ? '' : 's'} of a batch that is not this line's ZMMBE batch with UR (${Array.from(urBatches).join(', ')}) — left out.`);
  if (blocked.length) {
    const why = new Map<string, number>();
    for (const b0 of blocked) { const w = String(b0.why).replace(/^Barcode \S+ is not in Korber Inventory$/, 'Barcode not in Korber Inventory').replace(/^ZROLLMGT StorageBin .*/, `ZROLLMGT StorageBin not ${gate.bin}`).replace(/^ZROLLMGT System Batch .*/, 'ZROLLMGT System Batch not the ZMMBE batch').replace(/^ZROLLMGT Status .*/, 'ZROLLMGT Status not UR').replace(/^ZINSR has no SO .*/, 'ZINSR SO / LI / Material / Batch not matched'); why.set(w, (why.get(w) || 0) + 1); }
    steps.push(`${blocked.length} roll${blocked.length === 1 ? '' : 's'} not pickable (ZROLLMGT check): ${Array.from(why).map(([w, n]) => `${n} × ${w}`).join(' · ')}.`);
  }
  if (notPickable) steps.push(`${notPickable} roll${notPickable === 1 ? ' is' : 's are'} already on a Korber (WMS) pick — Pick Id not 0 — and left out.`);
  if (rejectedSkip) steps.push(`${rejectedSkip} rejected roll${rejectedSkip === 1 ? ' is' : 's are'} left out.`);
  const nLot = nobarcode.filter((m) => m.lotChoice).length, nNb = nobarcode.filter((m) => !m.invChoice).length - nLot;
  if (nNb) steps.push(`${nNb} roll${nNb === 1 ? '' : 's'} without a Korber barcode: choose the Korber roll under “No Barcode — choose the roll” (Invoice, Item and Lot agree; Po / Supplier Hu matches first).`);
  if (nLot) steps.push(`${nLot} roll${nLot === 1 ? '' : 's'} / lot${nLot === 1 ? '' : 's'} whose Lot Number is not in Korber: choose a roll of the invoice's other lots (Pick by Lot Number).`);
  // the master pick history: a pallet picked in full is gone, a cut roll keeps its balance
  const ppAll = await palletPicksMany(env, Array.from(rolls.values()).map((r) => r.pallet));
  for (const r of rolls.values()) {
    const pp = ppAll.get(String(r.pallet ?? '')) ?? emptyHist();
    if (!pp.picks.length) continue;
    r.base_qty = pp.full ?? r.actual_qty;
    r.picked_before = pp.before;
    r.available = Math.max(0, r3((pp.base ?? r.actual_qty) - r.picked_before));
    r.picks = pp.picks;
    if (pp.korberLow) r.qtyNote = [r.qtyNote, lowText(pp.korberLow)].filter(Boolean).join(' · ');
  }
  // The same physical roll in the inspection lots of several SO lines (SAP lists a shared batch's rolls in each SO line's
  // lot): it is not this line's alone. Such rolls are offered, not selected — and split over the SO lines the same way for
  // every line (SO / LI order, each SO line its lots' QTY), so two lines are not given the same rolls.
  for (const bt of trims ? [] : urBatches) {
    const lotsAll = (await env.DB.prepare(`SELECT /*exact*/ z.lot, z.qty, z.so, z.li FROM zinr z WHERE z.material = ?1 AND z.batch = ?2
      AND EXISTS (SELECT 1 FROM stock s WHERE s.src = 'zmmbe' AND s.so = z.so AND s.li = z.li AND s.material = z.material AND s.batch = z.batch AND s.ur > 0) ORDER BY +z.so, z.li, z.lot`).bind(normId(line.item), bt).all<Row>()).results;
    const sol = (x: Row) => `${normId(x.so)}/${normId(x.li)}`;
    const me = `${normId(line.so)}/${normId(line.li)}`;
    if (new Set(lotsAll.map(sol)).size < 2) continue;
    // each barcode → the SO lines whose lots have it (and the lots that list it)
    const owners = new Map<string, Set<string>>();
    const lotBcs = new Map<string, string[]>();
    const byBc = new Map<string, string[]>();
    for (const l0 of lotsAll) {
      const bcs = (await env.DB.prepare('SELECT barcode FROM zcoment WHERE lot = ? AND barcode IS NOT NULL').bind(l0.lot).all<Row>()).results.map((z) => up(z.barcode));
      lotBcs.set(String(l0.lot), bcs);
      for (const b0 of bcs) {
        if (!owners.has(b0)) owners.set(b0, new Set()); owners.get(b0)!.add(sol(l0));
        if (!byBc.has(b0)) byBc.set(b0, []); if (!byBc.get(b0)!.includes(String(l0.lot))) byBc.get(b0)!.push(String(l0.lot));
      }
    }
    const sharedKey = (r: Candidate) => [up(r.pallet), up(r.barcode ?? '')].find((x) => x && (owners.get(x)?.size ?? 0) > 1);
    const mineShared = Array.from(rolls.values()).filter((r) => !r.tn && r.batches.some((x) => normId(x) === bt) && !!sharedKey(r));
    if (!mineShared.length) continue;
    // v184: split LOT GROUP by lot group — the lots that list the same rolls (one Vendor Batch split over SO lines) — not over
    // every SO line of the batch: each SO line its lots' QTY (less what it picked and its own rolls) from the shared rolls left
    const parent = new Map<string, string>(Array.from(lotBcs.keys()).map((l) => [l, l]));
    const find = (x: string): string => { let y = x; while (parent.get(y) !== y) y = parent.get(y)!; parent.set(x, y); return y; };
    for (const ls of byBc.values()) for (let i = 1; i < ls.length; i++) { const r0 = find(ls[0]), r1 = find(ls[i]); if (r0 !== r1) parent.set(r1, r0); }
    const groups = new Map<string, Candidate[]>();
    for (const r of mineShared) { const g = find(byBc.get(sharedKey(r)!)![0]); if (!groups.has(g)) groups.set(g, []); groups.get(g)!.push(r); }
    for (const [g, mineRolls] of groups) {
      const gLots = lotsAll.filter((l) => find(String(l.lot)) === g);
      const gBcs = Array.from(new Set(gLots.flatMap((l) => lotBcs.get(String(l.lot)) || []))).sort();
      // the Korber roll of each barcode and the QTY it has left
      // v185b: a few queries for the whole group (one per roll went over the D1 queries a request may make)
      const left = new Map<string, { pallet: string; a: number }>();
      const gks: Row[] = [];
      for (let i0 = 0; i0 < gBcs.length; i0 += 400) gks.push(...(await env.DB.prepare(`SELECT pallet, qty FROM korber WHERE pallet IN (SELECT value FROM json_each(?)) AND ${PICKABLE}`).bind(JSON.stringify(gBcs.slice(i0, i0 + 400))).all<Row>()).results);
      const okBin = await gate.atBin(gks.map((k) => up(k.pallet)));
      const gpp = await palletPicksMany(env, gks.map((k) => k.pallet));
      for (const k of gks) {
        const b0 = up(k.pallet);
        if (left.has(b0) || rejected.has(b0) || !okBin.has(b0)) continue;
        const pp = gpp.get(String(k.pallet)) ?? emptyHist();
        const a = Math.max(0, r3((pp.base ?? Number(k.qty)) - pp.before));
        if (a > 1e-9) left.set(b0, { pallet: b0, a });
      }
      // each SO line of the group: its lots' QTY, what it picked from the group's rolls, its own (not shared) rolls
      const lines = new Map<string, { qty: number; picked: number; own: number }>();
      for (const l0 of gLots) { const e = lines.get(sol(l0)) ?? { qty: 0, picked: 0, own: 0 }; e.qty = r3(e.qty + Number(l0.qty || 0)); lines.set(sol(l0), e); }
      const gPals = Array.from(new Set([...gBcs, ...Array.from(left.values()).map((x) => x.pallet)]));
      for (const p0 of (await env.DB.prepare('SELECT so, li, SUM(qty) q FROM picks WHERE cancelled_at IS NULL AND pallet IN (SELECT value FROM json_each(?)) GROUP BY so, li').bind(JSON.stringify(gPals)).all<Row>()).results) {
        const e = lines.get(sol(p0)); if (e) e.picked = r3(e.picked + Number(p0.q || 0));
      }
      for (const b0 of gBcs) { const o = owners.get(b0); const x = left.get(b0); if (x && o && o.size === 1) { const e = lines.get(Array.from(o)[0]); if (e) e.own = r3(e.own + x.a); } }
      const needs = new Map(Array.from(lines).map(([k0, e]) => [k0, Math.max(0, r3(e.qty - e.picked - e.own))] as [string, number]));
      const lineKeys = Array.from(lines.keys()).sort();
      const free0 = gBcs.filter((b0) => (owners.get(b0)?.size ?? 0) > 1 && left.has(b0)).map((b0) => ({ id: left.get(b0)!.pallet, q: left.get(b0)!.a, own: owners.get(b0)! }));
      const total = r3(free0.reduce((t, x) => t + x.q, 0));
      const sumNeed = r3(Array.from(needs.values()).reduce((t, x) => t + x, 0));
      // the same rolls are in every lot of the group and they cover every SO line: this line's share can be picked (a cut
      // leaves the balance for the others) — else the rolls are only offered and the user ticks them
      const safe = free0.length > 0 && free0.every((x) => lineKeys.every((k0) => x.own.has(k0))) && total >= sumNeed - 1e-6 && (needs.get(me) ?? 0) > 1e-9;
      let free = free0.map((x) => ({ ...x })), mineSet = new Set<string>();
      for (const sl of lineKeys) {
        const n = needs.get(sl) ?? 0;
        if (!(n > 1e-9)) continue;
        const cand = free.filter((x) => x.own.has(sl));
        const set = subsetToQty(cand.map(({ id, q }) => ({ id, q })), n);
        if (sl === me) { mineSet = set; break; }
        // what the set gives over the line's QTY stays on one of its rolls (the cut roll's balance) for the next lines
        const took = cand.filter((x) => set.has(x.id)).sort((x, y) => x.q - y.q);
        const over = r3(took.reduce((t, x) => t + x.q, 0) - n);
        free = free.filter((x) => !set.has(x.id));
        if (over > 1e-6 && took.length) { const c0 = took.find((x) => x.q > over + 1e-9) ?? took[took.length - 1]; free.push({ ...c0, q: over }); }
      }
      const nLines = lines.size;
      const lotList = gLots.map((l) => `${sol(l)} lot ${l.lot} ${r3(Number(l.qty || 0))}`).slice(0, 4).join(', ') + (gLots.length > 4 ? '…' : '');
      for (const r of mineRolls) {
        const sug = mineSet.has(up(r.pallet));
        if (safe && sug) {
          r.pool = undefined; r.suggested = true;
          r.qtyNote = [r.qtyNote, `This roll is in the inspection lots of ${nLines} SO lines (${lotList}) — the shared rolls (${total}) cover every line (${sumNeed}): picked for this line, a cut leaves the balance for the others`].filter(Boolean).join(' · ');
        } else {
          r.pool = nLines; r.suggested = sug;
          r.qtyNote = [r.qtyNote, `This roll is in the inspection lots of ${nLines} SO lines (${lotList}) — ${sug ? 'suggested for this line' : 'suggested for another line'}`].filter(Boolean).join(' · ')
            + (sug && !safe ? ` (the shared rolls ${total} do not cover every line ${sumNeed}, or not every lot lists them: tick by hand)` : '');
        }
      }
      steps.push(`Batch ${bt}: ${mineRolls.length} roll${mineRolls.length === 1 ? ' is' : 's are'} in the inspection lots of ${nLines} SO lines (${lotList}) — shared rolls ${total}, the lines need ${sumNeed} (this line ${needs.get(me) ?? 0}): ${mineSet.size} ${safe ? 'picked for this line (a cut leaves the balance for the others)' : 'suggested for this line: tick them with “Select suggested”'}.`);
    }
  }
  // Settings → blocked Korber Wh Id + Location Id: those rolls are not picked by any Pick (shown under "Not pickable")
  {
    const pals = [...Array.from(rolls.keys()), ...nobarcode.flatMap((m) => (m.options as Row[]).map((o) => String(o.pallet)))];
    const locs = pals.length ? new Map((await env.DB.prepare('SELECT pallet, location, wh FROM korber WHERE pallet IN (SELECT value FROM json_each(?))').bind(JSON.stringify(Array.from(new Set(pals.map(up))))).all<Row>()).results.map((k) => [up(k.pallet), k])) : new Map<string, Row>();
    for (const [p0, r] of Array.from(rolls.entries())) {
      const why = gate.locWhy(locs.get(up(p0)));
      if (why) { rolls.delete(p0); blocked.push({ lot: r.lot ?? '–', batch: (r.batches || [])[0] ?? null, roll_no: (r as Candidate & { roll_no?: string | null }).roll_no ?? null, barcode: r.barcode ?? null, shade: r.shade ?? null, pallet: r.pallet, qty: Number(r.actual_qty) || null, why }); }
    }
    for (const m of nobarcode) m.options = (m.options as Row[]).filter((o) => !gate.locWhy(locs.get(up(o.pallet))));
    for (let i = nobarcode.length - 1; i >= 0; i--) if (!(nobarcode[i].options as Row[]).length) nobarcode.splice(i, 1);
  }
  // v162: a TRANSFER NOTE roll of another SO line (its ZROLLMGT comment has TN# of a ZMM_TRR transfer to that line) is that
  // line's roll — not matched or offered here (found by Lot Number / invoice, it would take the other line's TN QTY)
  if (!trims && gate.loaded) {
    const pals = Array.from(new Set([...Array.from(rolls.values()).filter((r) => !r.tn).map((r) => up(r.pallet)), ...nobarcode.flatMap((m) => (m.options as Row[]).map((o) => up(o.pallet)))]));
    if (pals.length) {
      const cores = Array.from(new Set(pals.map((x) => palletCore(x)).filter(Boolean))) as string[];
      const zt = [...(await env.DB.prepare('SELECT barcode, pcore, tn FROM zroll WHERE barcode IN (SELECT value FROM json_each(?)) AND tn IS NOT NULL').bind(JSON.stringify(pals)).all<Row>()).results,
        ...(cores.length ? (await env.DB.prepare('SELECT barcode, pcore, tn FROM zroll WHERE pcore IN (SELECT value FROM json_each(?)) AND tn IS NOT NULL').bind(JSON.stringify(cores)).all<Row>()).results : [])];
      if (zt.length) {
        const mine = new Set(trRows.map((t) => String(t.tn)));
        const tns = Array.from(new Set(zt.flatMap((z) => String(z.tn).split('|').filter(Boolean))));
        const to = await tnDest(env, tns);
        const otherOf = (pal: string) => {
          const pc = palletCore(pal);
          const zs = zt.filter((z) => up(z.barcode) === pal || (pc && String(z.pcore ?? '') === pc));
          const ts = Array.from(new Set(zs.flatMap((z) => String(z.tn).split('|').filter(Boolean))));
          if (!ts.length || ts.some((t) => mine.has(t))) return null;
          const dest = ts.flatMap((t) => (to.get(t) ?? []).map((x) => ({ t, so: x.so, li: x.li })));
          if (!dest.length || dest.some((d) => d.so === normId(line.so) && d.li === normId(line.li))) return null;
          return dest[0];
        };
        let nOther = 0;
        for (const [p0, r] of Array.from(rolls.entries())) {
          if (r.tn) continue;
          const d = otherOf(up(p0)); if (!d) continue;
          rolls.delete(p0); nOther++;
          blocked.push({ lot: (r.insp_lots || [])[0] ?? '–', batch: (r.batches || [])[0] ?? null, roll_no: r.supplier_hu ?? null, barcode: r.barcode ?? null, shade: r.shade ?? null, pallet: r.pallet, qty: Number(r.actual_qty) || null, why: `TRANSFER NOTE ${d.t} roll of ${d.so} / ${d.li} — not this SO line's` });
        }
        for (const m of nobarcode) m.options = (m.options as Row[]).filter((o) => !otherOf(up(o.pallet)));
        for (let i = nobarcode.length - 1; i >= 0; i--) if (!(nobarcode[i].options as Row[]).length) nobarcode.splice(i, 1);
        if (nOther) steps.push(`${nOther} roll${nOther === 1 ? ' is' : 's are'} a TRANSFER NOTE roll of another SO line (ZROLLMGT comment TN#) — left out.`);
      }
    }
  }
  // SAP fit of every roll that can be chosen by hand (matched rolls and the no-barcode / invoice + item options)
  {
    const ctx = await sapLineCtx(env, key);
    const fit = await sapFit(env, ctx, [...Array.from(rolls.keys()), ...nobarcode.flatMap((m) => (m.options as Row[]).map((o) => String(o.pallet)))]);
    for (const r of rolls.values()) (r as Candidate & { sap?: SapFit }).sap = fit.get(up(r.pallet));
    for (const m of nobarcode) for (const o of m.options as Row[]) o.sap = fit.get(up(o.pallet));
  }
  // ZROLLMGT Available Quantity: a roll with a Reserved part in SAP is picked only up to what SAP has available
  if (gate.on && !trims) {
    const av = await gate.availOf(Array.from(rolls.keys()), urBatches, new Set(Array.from(rolls.entries()).filter(([, c]) => !!c.tn).map(([k]) => up(k))));
    const limited: Candidate[] = [];
    for (const r of rolls.values()) {
      const a = av.get(up(r.pallet));
      if (a !== undefined && a < r.available - 1e-6) limited.push(r);
    }
    // several rolls of one batch each with a small ZROLLMGT Available (SAP spread the batch's UR over its rolls): their
    // Available counts together, so the QTY is cut from as few rolls as possible — never a little from each roll
    const pools = limited.length > 1 ? await gate.poolOf(limited.map((r) => r.pallet), urBatches) : new Map<string, { avail: number; pallets: string[] }>();
    for (const r of limited) {
      const a = av.get(up(r.pallet))!;
      const pool = Array.from(pools.entries()).find(([, e]) => e.pallets.includes(up(r.pallet)) && e.pallets.length > 1);
      if (pool && pool[1].avail > a + 1e-6) {
        const shared = Math.min(r.available, pool[1].avail);
        r.available = Math.max(0, r3(shared)); r.zrollAvail = r3(pool[1].avail); r.zpool = { batch: pool[0], avail: r3(pool[1].avail), pallets: pool[1].pallets };
        r.qtyNote = [r.qtyNote, `ZROLLMGT Available ${r3(a)} on this roll — the ${pool[1].pallets.length} rolls of batch ${pool[0]} have ${r3(pool[1].avail)} together: cut from one roll`].filter(Boolean).join(' · ');
      } else { r.available = Math.max(0, r3(a)); r.zrollAvail = r3(a); r.qtyNote = [r.qtyNote, gate.splitNote.get(up(r.pallet)) ?? `ZROLLMGT Available Quantity ${r3(a)} (less than Korber ${r.actual_qty} — reserved in SAP)`].filter(Boolean).join(' · '); }
    }
  }
  // v162: a TRANSFER NOTE roll gives at most its ZROLLMGT Available Quantity and what its TN still needs
  for (const r of rolls.values()) if (r.tnCap !== undefined && r.available > r.tnCap + 1e-9) {
    r.qtyNote = [r.qtyNote, `TRANSFER NOTE QTY ${r.tnCap} of the ${r3(r.available)} on the roll — the rest stays as the cut roll balance`].filter(Boolean).join(' · ');
    r.available = r.tnCap;
  }
  // the normal path's own note on a TRANSFER NOTE roll (the TN line says it already)
  for (let i = blocked.length - 1; i >= 0; i--) {
    const b0 = blocked[i];
    if (String(b0.why).startsWith('TRANSFER NOTE')) continue;
    const ids = [up(b0.barcode), up(b0.pallet)].filter(Boolean);
    if (ids.some((x) => tnSeen.has(x)) && (blocked.some((x) => String(x.why).startsWith('TRANSFER NOTE') && ids.some((y) => [up(x.barcode), up(x.pallet)].includes(y))) || ids.some((x) => rolls.has(x)))) blocked.splice(i, 1);
  }
  const list = Array.from(rolls.values()).sort((a, b) => Number(b.available > 0) - Number(a.available > 0) || Number(!!b.tn) - Number(!!a.tn) || Number(!!b.suggested) - Number(!!a.suggested) || String(a.lot).localeCompare(String(b.lot)) || String(a.supplier_hu).localeCompare(String(b.supplier_hu), undefined, { numeric: true }));
  const matchedAvail = r3(list.filter((r) => !r.pool || r.suggested).reduce((t, r) => t + r.available, 0));
  const nbAvail = r3(nobarcode.filter((m) => !m.done && !m.invChoice).reduce((t, m) => {
    const best = Math.max(0, ...(m.options as Row[]).map((o) => Number(o.available)));
    return t + (Number(m.roll_qty) > 0 ? Math.min(best, Number(m.roll_qty)) : best);
  }, 0));
  const shortfall = Math.max(0, r3(need - pickedLine - matchedAvail - nbAvail));
  if (manual.length && shortfall > 0) steps.push(`The matched rolls leave ${shortfall}: pick it by hand under "Manual pick".`);
  // what is still needed from each batch (for splitting the picked QTY over the batches)
  const byBatch = new Map<string, { batch: string; lots: string[]; ur: number; picked: number; need: number }>();
  for (const l of lotInfo) {
    const b = byBatch.get(String(l.batch)) || { batch: String(l.batch), lots: [], ur: 0, picked: 0, need: 0 };
    b.lots.push(String(l.lot)); b.ur = r3(b.ur + Number(l.need ?? l.qty)); byBatch.set(b.batch, b);
  }
  // INTERLINING / FUSIBLE: no ZINSR lots — each ZMMBE batch with UR takes up to its UR
  if (trims) for (const x of stock) if (Number(x.ur) > 0) { const b = byBatch.get(String(x.batch)) || { batch: String(x.batch), lots: [], ur: 0, picked: 0, need: 0 }; b.ur = r3(b.ur + Number(x.ur)); byBatch.set(b.batch, b); }
  // TRANSFER NOTE batch with no ZINSR lot: its TN QTY
  for (const [bt, q] of tnNoLotB) if (q > 1e-9) { const b = byBatch.get(bt) || { batch: bt, lots: [], ur: 0, picked: 0, need: 0 }; b.ur = r3(b.ur + q); byBatch.set(b.batch, b); }
  const done = (await env.DB.prepare('SELECT pallet, qty, batch FROM picks WHERE week = ? AND line = ? AND cancelled_at IS NULL').bind(week, lineId).all<{ pallet: string; qty: number; batch: string | null }>()).results;
  for (const d of done) {
    let q = Number(d.qty);
    for (const b0 of String(d.batch ?? '').split(',').filter(Boolean)) { const b = byBatch.get(b0); if (!b || q <= 0) continue; b.picked = r3(b.picked + q); q = 0; }
    if (q > 1e-9) { const b = [...byBatch.values()].sort((a, c) => c.ur - a.ur)[0]; if (b) b.picked = r3(b.picked + q); }
  }
  // batch need = its share of the line's pick QTY (taken lot by lot above, already less this line's earlier picks)
  const batchNeed = [...byBatch.values()].map((b) => ({ ...b, need: Math.max(0, b.ur) }));
  // v254: the Korber rolls offered to choose by hand — a Block / QI roll or one in StorageBin FIXED is shown, not choosable
  if (!trims) {
    const offered = [...manual.flatMap((m) => ((m as { suggest?: Row[] }).suggest || [])), ...nobarcode.flatMap((m) => ((m as { options?: Row[] }).options || []))] as Row[];
    const hw = await handWhy(env, offered.map((o) => String(o.pallet ?? '')));
    for (const o of offered) { const w = hw.get(up(o.pallet)); if (w && !o.blocked) o.blocked = w; }
  }
  return { trim: trims ? true : undefined, ...(trRows.length ? { tn: tnInfo, tnUr, urNormal: r3(Math.max(0, urTotal - tnUr)) } : {}), line: { ...line, key, week, date }, need, planQty, sent: sentQ, ur: urTotal, picked: r3(pickedLine), stock, lots: lotInfo, rolls: list, manual, nobarcode, matchedAvail, nbAvail, shortfall, batchNeed, steps, blocked, gate: { on: gate.on, bin: gate.bin, loaded: gate.loaded } };
}

/** Korber rolls offered for one roll / lot (best first): checks against the lot (Invoice, Lot, Po) and the roll (Supplier Hu = Vendor Roll No). */
async function nbOptions(env: Env, ks: Row[], lot: Row, sh: Row | null, limit = 30) {
  const vb = up(sh?.vendor_batch || lot.vendor_batch), hu = up(sh?.roll_no);
  const out: Row[] = [];
  const ppm = await palletPicksMany(env, ks.map((k) => k.pallet));
  for (const k of ks) {
    const kpo = await korberPo(env, k);
    const checks: Record<string, boolean | null> = {
      invoice: lot.invoice ? invRoot(k.invoice) === invRoot(lot.invoice) : null, item: true,
      lot: vb ? up(k.lot) === vb : null, po: lot.po && kpo ? poMatch(kpo, lot) : null, hu: hu ? up(k.supplier_hu) === hu : null,
      qty: Number(sh?.roll_qty) > 0 ? Math.abs(Number(k.qty) - Number(sh!.roll_qty)) < 0.0005 : null,
    };
    const pp = ppm.get(String(k.pallet ?? '')) ?? emptyHist();
    const base = pp.base ?? Number(k.qty), before = pp.before;
    const score = (checks.lot ? 40 : 0) + (checks.hu ? 30 : 0) + (checks.po ? 20 : 0) + (checks.qty ? 5 : 0) + (base - before > 1e-9 ? 3 : 0);
    out.push({ pallet: k.pallet, item: k.item, lot: k.lot, supplier_hu: k.supplier_hu, qty: k.qty, uom: k.uom, invoice: k.invoice, location: k.location, status: k.status, fifo: k.fifo ?? null,
      picked_before: before, available: Math.max(0, r3(base - before)), checks, exact: !!(checks.lot && checks.hu), score, picks: pp.picks });
  }
  const used = out.filter((o) => Number(o.picked_before) > 0 && Number(o.available) > 1e-9);
  return (used.length && sh ? used : out).sort((a, b) => Number(b.score) - Number(a.score) || Number(b.available) - Number(a.available)).slice(0, limit);
}

/** The rolls whose QTY adds up closest to `target` without going far over (rolls in the order given: Po first). */
function subsetToQty(items: { id: string; q: number }[], target: number): Set<string> {
  const pick = new Set<string>();
  if (!(target > 0) || !items.length) return pick;
  // small sets: the exact best (closest at or just above the target); larger: biggest first, then the one that fills the gap
  if (items.length <= 12) {
    let best: { m: number; d: number } = { m: 0, d: Infinity };
    for (let m = 1; m < 1 << items.length; m++) {
      let q = 0; for (let i = 0; i < items.length; i++) if (m & (1 << i)) q += items[i].q;
      const d = q >= target - 1e-6 ? q - target : (target - q) * 3; // short counts more than over
      if (d < best.d - 1e-9) best = { m, d };
    }
    items.forEach((x, i) => { if (best.m & (1 << i)) pick.add(x.id); });
    return pick;
  }
  let q = 0;
  for (const x of [...items].sort((a, b) => b.q - a.q)) { if (q >= target - 1e-6) break; if (q + x.q <= target + 1e-6 || q + x.q - target < target - q) { pick.add(x.id); q += x.q; } }
  return pick;
}

// ---------------------------------------------------------------- dispatch uploads

async function handleDispatch(env: Env, req: Request) {
  const url = new URL(req.url);
  if (req.method === 'GET') {
    const week = url.searchParams.get('week');
    if (!week) throw new HttpError(400, 'Choose a week.');
    const [rows, ups] = await env.DB.batch([
      env.DB.prepare('SELECT item, qty, raw_qty, factor, pallet, location, lot, order_no, uom, file_name, uploaded_by, uploaded_at FROM dispatch WHERE week = ? ORDER BY item, order_no, pallet').bind(week),
      env.DB.prepare("SELECT at, username, detail FROM activity WHERE action = 'dispatch' ORDER BY id DESC LIMIT 15"),
    ]);
    return json({ week, rows: rows.results, history: ups.results });
  }
  const s = await requireUser(env, req, 'editor');
  if (req.method === 'DELETE') {
    const week = url.searchParams.get('week');
    if (!week || !/^\d{4}-W\d{2}$/.test(week)) throw new HttpError(400, 'Week must look like 2026-W42.');
    await env.DB.batch([
      env.DB.prepare('DELETE FROM dispatch WHERE week = ?').bind(week),
      env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'dispatch', `Cleared dispatch for ${week}`),
    ]);
    await broadcast(env, { type: 'data', src: 'dispatch', by: s.u, rows: 0, weeks: [week] });
    return json({ ok: true });
  }
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
  const b = (await req.json()) as { week?: string; rows: Row[]; divide?: number; toYards?: boolean; mode?: 'merge' | 'replace-week'; fileName?: string; sheetName?: string; dryRun?: boolean };
  if (!b.week || !/^\d{4}-W\d{2}$/.test(b.week)) throw new HttpError(400, 'Choose the week this dispatch belongs to.');
  if (!Array.isArray(b.rows)) throw new HttpError(400, 'No rows in the upload.');
  const divide = b.divide === 1000 ? 1000 : 1;
  const factor = (1 / divide) * (b.toYards ? 1 / 0.9144 : 1); // metres → yards
  const mapped = new Map<string, Row>();
  let skipped = 0;
  b.rows.forEach((r, i) => {
    const item = normId(r.item);
    const raw = num(r.qty);
    if (!item || !/^[A-Za-z]{0,4}\d/.test(item) || !(raw > 0)) { skipped++; return; }
    const pallet = txt(r.pallet), order = txt(r.order_no), loc = txt(r.location), lot = txt(r.lot);
    // the same pallet of the same item on the same order is one dispatch line, however often it is uploaded
    const ident = `${b.week}|${item}|${pallet ?? ''}|${order ?? ''}|${loc ?? ''}|${lot ?? ''}` + (pallet || order || loc ? '' : `|row${i}`);
    mapped.set(ident, {
      ident, week: b.week, item, raw_qty: raw, factor, qty: Math.round(raw * factor * 1000) / 1000, pallet, location: loc, lot, order_no: order,
      uom: txt(r.uom), client_so: txt(r.so), file_name: b.fileName || null, sheet_name: b.sheetName || null, uploaded_by: s.u, uploaded_at: now(),
    });
  });
  const list = Array.from(mapped.values());
  if (!list.length) throw new HttpError(400, 'No usable rows: each row needs an item number and an Actual Qty above 0.');
  const firstSeen = new Map((await env.DB.prepare('SELECT ident, COALESCE(first_at, uploaded_at) first_at FROM dispatch WHERE week = ?').bind(b.week).all<{ ident: string; first_at: string }>()).results.map((r) => [r.ident, r.first_at]));
  const existing = new Set(firstSeen.keys());
  // when a pallet was first uploaded decides whether a later ZMMBE already shows it gone, so re-uploads keep that time
  for (const r of list) r.first_at = firstSeen.get(String(r.ident)) || r.uploaded_at;
  const updated = list.filter((r) => existing.has(String(r.ident))).length;
  const removed = b.mode === 'replace-week' ? Array.from(existing).filter((x) => !mapped.has(x)).length : 0;
  // which items have plan lines in that week
  const planItems = new Set((await env.DB.prepare('SELECT DISTINCT item FROM plan WHERE week = ?').bind(b.week).all<{ item: string }>()).results.map((r) => normId(r.item)));
  const items = Array.from(new Set(list.map((r) => String(r.item))));
  const preview = {
    week: b.week, lines: list.length, added: list.length - updated, updated, removed, skipped, inFileDups: b.rows.length - skipped - list.length,
    totalQty: Math.round(list.reduce((t, r) => t + Number(r.qty), 0) * 1000) / 1000, items: items.length,
    matched: items.filter((i) => planItems.has(i)).length, unmatched: items.filter((i) => !planItems.has(i)),
  };
  if (b.dryRun) return json({ ok: true, dryRun: true, ...preview });
  const stmts: D1PreparedStatement[] = [];
  if (b.mode === 'replace-week') stmts.push(env.DB.prepare('DELETE FROM dispatch WHERE week = ?').bind(b.week));
  const cols = ['ident', 'week', 'item', 'qty', 'raw_qty', 'factor', 'pallet', 'location', 'lot', 'order_no', 'uom', 'client_so', 'file_name', 'sheet_name', 'uploaded_by', 'uploaded_at', 'first_at'];
  const sel = cols.map((c) => `json_extract(value, '$.${c}')`).join(', ');
  for (let i = 0; i < list.length; i += 300) {
    stmts.push(env.DB.prepare(`INSERT OR REPLACE INTO dispatch (${cols.join(', ')}) SELECT ${sel} FROM json_each(?)`).bind(JSON.stringify(list.slice(i, i + 300))));
  }
  stmts.push(env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'dispatch',
    `Dispatch W${b.week.slice(-2)}: ${preview.added} new, ${preview.updated} updated${removed ? `, ${removed} removed` : ''} · ${preview.totalQty} QTY${divide === 1000 ? ' (÷1000)' : ''}${b.toYards ? ' m→yd' : ''}${b.fileName ? ' from ' + b.fileName : ''}`));
  await env.DB.batch(stmts);
  await broadcast(env, { type: 'data', src: 'dispatch', by: s.u, rows: list.length, weeks: [b.week] });
  return json({ ok: true, ...preview });
}

async function handleStatus(env: Env, req: Request) {
  const s = await requireUser(env, req, 'editor');
  const b = (await req.json()) as { key: string; week?: string; date?: string | null; status?: string | null; comment?: string | null; vehicle?: string | null; qi_note?: string | null; hold?: string | null };
  if (!b.key) throw new HttpError(400, 'Missing line key.');
  // the plan the status belongs to: a week (2026-W47) or, for a day plan, the day (2026-11-17)
  const week = b.week && (/^(\d{4}-W\d{2}|\d{4}-\d{2}-\d{2})$/.test(b.week) || parseRound(b.week)) ? b.week
    : (await env.DB.prepare('SELECT MAX(week) w FROM plan WHERE key = ?').bind(b.key).first<{ w: string | null }>())?.w || thisWeek();
  const rnd = parseRound(week);
  const isDay = /^\d{4}-\d{2}-\d{2}$/.test(week) || !!rnd;
  // a week plan line is one date of the week ("date" in the body); without it (an older page) every line of that SO / LI / Item in the week
  let sKeys = [`${week}#${b.key}`];
  if (!isDay) {
    sKeys = 'date' in b ? [`${week}#${b.key}@${normDate(b.date) ?? ''}`]
      : (await env.DB.prepare("SELECT DISTINCT COALESCE(date, '') d FROM plan WHERE week = ? AND key = ? AND COALESCE(plan_type, 'week') = 'week'").bind(week, b.key).all<{ d: string }>()).results.map((r) => `${week}#${b.key}@${r.d}`);
    if (!sKeys.length) sKeys = [`${week}#${b.key}@`];
  }
  const fields = (['status', 'comment', 'vehicle', 'qi_note', 'hold'] as const).filter((f) => f in b);
  // Pick Hold: the reason (blank / null = released); who and when are kept with it
  if ('hold' in b && b.hold !== null && b.hold !== undefined && !String(b.hold).trim()) b.hold = 'On hold';
  if (!fields.length) throw new HttpError(400, 'Nothing to change.');
  const cur = await env.DB.prepare('SELECT status, comment, vehicle, qi_note, hold, hold_by, hold_at FROM line_status WHERE key = ?').bind(sKeys[0]).first<Row>();
  const next: Row = { status: null, comment: null, vehicle: null, qi_note: null, hold: null, hold_by: null, hold_at: null, ...(cur || {}) };
  for (const f of fields) next[f] = txt(b[f]);
  if ('hold' in b) { next.hold_by = next.hold ? s.u : null; next.hold_at = next.hold ? now() : null; }
  const date = rnd ? rnd.day : isDay ? week : 'date' in b ? normDate(b.date) : undefined;
  await env.DB.batch([
    ...sKeys.map((k) => env.DB.prepare(`INSERT INTO line_status (key, status, comment, vehicle, qi_note, updated_by, updated_at, hold, hold_by, hold_at) VALUES (?,?,?,?,?,?,?,?,?,?)
                    ON CONFLICT(key) DO UPDATE SET status=excluded.status, comment=excluded.comment, vehicle=excluded.vehicle,
                    qi_note=excluded.qi_note, updated_by=excluded.updated_by, updated_at=excluded.updated_at, hold=excluded.hold, hold_by=excluded.hold_by, hold_at=excluded.hold_at`)
      .bind(k, next.status, next.comment, next.vehicle, next.qi_note, s.u, now(), next.hold, next.hold_by, next.hold_at)),
    env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)')
      .bind(now(), s.u, 'edit', `${rnd ? `${rnd.day} ${rnd.plant ?? ''} Pick ${rnd.round}` : week.includes('W') ? 'W' + week.slice(-2) : week} ${b.key.replace(/\|/g, ' / ')}${!isDay && date ? ' ' + date : ''}: ${fields.map((f) => `${f} → ${next[f] ?? '(blank)'}`).join(', ')}`),
  ]);
  // period = the week or the day; date = the line's date (undefined: every line of the key in that week)
  const line = { key: b.key, period: week, ...(date !== undefined ? { date } : {}), status: next.status, comment: next.comment, vehicle: next.vehicle, qi_note: next.qi_note, hold: next.hold, hold_by: next.hold_by, hold_at: next.hold_at, updated_by: s.u, updated_at: now() };
  await broadcast(env, { type: 'status', line, by: s.u });
  return json({ ok: true, line });
}

/** Edit, add or delete one plan line (editors). */
async function handlePlanLine(env: Env, req: Request, idPart: string) {
  const s = await requireUser(env, req, 'editor');
  if (req.method === 'POST') {
    const b = (await req.json()) as Row;
    const so = normId(b.so), li = normId(b.li), item = normId(b.item);
    let date = normDate(b.date);
    { const r0 = b.planType === 'day' ? parseRound(b.week) : null; if (r0) date = r0.day; } // a round's lines are on its day
    if (!/^[A-Za-z]{0,4}\d/.test(so) || !li || !item) throw new HttpError(400, 'SO (e.g. 1001234567 or E101697207), LI and Item Code are required.');
    if (!(num(b.qty) > 0)) throw new HttpError(400, 'QTY must be more than 0.');
    const planType = b.planType === 'day' ? 'day' : 'week';
    // a day plan line goes to a round (Pick No of a plant): the round on screen, or Pick 1 of its plant on its day
    const rnd = planType === 'day' ? parseRound(b.week) : null;
    const week = rnd ? String(b.week) : planType === 'day' && date ? roundId(date, cleanPlant(b.plant) || (await userPlant(env, s.u)), 1)
      : typeof b.week === 'string' && /^\d{4}-W\d{2}$/.test(b.week) ? b.week : weekId(date) || thisWeek();
    const key = lineKey(so, li, item);
    if (planType === 'day' && !date) throw new HttpError(400, 'A day plan line needs a date.');
    const dupe = await env.DB.prepare('SELECT rowid FROM plan WHERE week = ? AND key = ? AND COALESCE(date, \'\') = ? AND owner = ? AND plan_type = ?').bind(week, key, date ?? '', s.u, planType).first();
    if (dupe) throw new HttpError(409, 'That line (same SO, LI, Item and date) is already in this week. Edit it instead.');
    const r = await env.DB.prepare(`INSERT INTO plan (key, so, li, item, date, week, qty, plant, remarks, row_no, src_user, src_at, owner, plan_type)
      VALUES (?,?,?,?,?,?,?,?,?, (SELECT COALESCE(MAX(row_no), 0) + 1 FROM plan WHERE week = ?), ?, ?, ?, ?)`)
      .bind(key, so, li, item, date, week, num(b.qty), cleanPlant(b.plant) || (await userPlant(env, s.u)), txt(b.remarks), week, s.u, now(), s.u, planType).run();
    await logActivity(env, s.u, 'line', `Added ${periodLabel(week)} ${so} / ${li} / ${item}: ${num(b.qty)}`);
    await broadcast(env, { type: 'data', src: 'plan', by: s.u, rows: 1, weeks: [week] });
    return json({ ok: true, id: r.meta.last_row_id, week });
  }
  const id = Number(idPart);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Unknown line.');
  const cur = await env.DB.prepare('SELECT rowid AS id, * FROM plan WHERE rowid = ?').bind(id).first<Row>();
  if (!cur) throw new HttpError(404, 'That line is no longer in the plan. Refresh the page.');
  if (!isBoss(s) && cur.owner && cur.owner !== s.u) throw new HttpError(403, `That line is in ${cur.owner}'s plan.`);
  const label = `${periodLabel(cur.week)} ${cur.so} / ${cur.li} / ${cur.item}`;
  if (req.method === 'DELETE') {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM plan WHERE rowid = ?').bind(id),
      env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'line', `Deleted ${label}`),
    ]);
    await broadcast(env, { type: 'data', src: 'plan', by: s.u, rows: 1, weeks: [cur.week] });
    return json({ ok: true });
  }
  if (req.method === 'PATCH') {
    const b = (await req.json()) as Row;
    const next = {
      qty: 'qty' in b ? num(b.qty) : Number(cur.qty),
      date: 'date' in b ? normDate(b.date) : (cur.date as string | null),
      plant: 'plant' in b ? cleanPlant(b.plant) : (cur.plant as string | null),
      remarks: 'remarks' in b ? txt(b.remarks) : (cur.remarks as string | null),
    };
    if (!(next.qty > 0)) throw new HttpError(400, 'QTY must be more than 0.');
    if ((next.date ?? '') !== (cur.date ?? '')) {
      const clash = await env.DB.prepare('SELECT rowid FROM plan WHERE week = ? AND key = ? AND COALESCE(date, \'\') = ? AND rowid <> ? AND owner IS ?').bind(cur.week, cur.key, next.date ?? '', id, cur.owner ?? null).first();
      if (clash) throw new HttpError(409, 'Another line with the same SO, LI, Item and that date already exists in this week.');
    }
    const changes = (['qty', 'date', 'plant', 'remarks'] as const).filter((f) => String(next[f] ?? '') !== String(cur[f] ?? '')).map((f) => `${f} ${cur[f] ?? '–'} → ${next[f] ?? '–'}`);
    if (!changes.length) return json({ ok: true, unchanged: true });
    // a new date: the line's status and its picks move with it (they are kept per date)
    const moved: D1PreparedStatement[] = [];
    if ((next.date ?? '') !== (cur.date ?? '')) {
      const oldK = statusKey(cur), newK = statusKey({ ...cur, date: next.date });
      moved.push(
        env.DB.prepare('INSERT OR REPLACE INTO line_status (key, status, comment, vehicle, qi_note, updated_by, updated_at) SELECT ?2, status, comment, vehicle, qi_note, updated_by, updated_at FROM line_status WHERE key = ?1').bind(oldK, newK),
        env.DB.prepare('DELETE FROM line_status WHERE key = ?').bind(oldK),
        env.DB.prepare('UPDATE picks SET line = ?3 WHERE week = ?1 AND line = ?2').bind(cur.week, `${cur.key}|${cur.date ?? ''}`, `${cur.key}|${next.date ?? ''}`),
        env.DB.prepare('UPDATE pick_req SET line = ?3 WHERE week = ?1 AND line = ?2').bind(cur.week, `${cur.key}|${cur.date ?? ''}`, `${cur.key}|${next.date ?? ''}`),
      );
    }
    await env.DB.batch([
      env.DB.prepare('UPDATE plan SET qty = ?, date = ?, plant = ?, remarks = ?, src_user = ?, src_at = ? WHERE rowid = ?').bind(next.qty, next.date, next.plant, next.remarks, s.u, now(), id),
      ...moved,
      env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'line', `Edited ${label}: ${changes.join(', ')}`),
    ]);
    await broadcast(env, { type: 'data', src: 'plan', by: s.u, rows: 1, weeks: [cur.week] });
    return json({ ok: true });
  }
  throw new HttpError(405, 'Method not allowed.');
}

// ---------------------------------------------------------------- auth & users

// ---------------------------------------------------------------- v167: maintenance shutdown
/**
 * The Admin shuts the system down for maintenance (Settings → Maintenance): both systems (MAS Active and MAS Kreeda) answer
 * every request with 423 "under maintenance" — except the Admin, and anyone who signs in with the maintenance password of
 * this shutdown. Kept in the main database's config (maint / maint_pw — never in a backup), read at most every 10 s.
 */
interface Maint { on: boolean; id: string; by: string; at: string; msg: string; until?: string | null }
const maintCache: { at: number; v: Maint | null } = { at: 0, v: null };
async function maintOf(db: D1Database, fresh = false): Promise<Maint | null> {
  if (!fresh && Date.now() - maintCache.at < 10e3) return maintCache.v;
  let v: Maint | null = null;
  try { const r = await db.prepare("SELECT v FROM config WHERE k = 'maint'").first<{ v: string }>(); v = r ? (JSON.parse(r.v) as Maint) : null; } catch { v = null; }
  maintCache.at = Date.now(); maintCache.v = v && v.on ? v : null;
  return maintCache.v;
}
const maintPublic = (m: Maint | null) => (m ? { on: true, msg: m.msg, at: m.at, by: m.by, until: m.until ?? null } : { on: false });
async function handleMaint(env: Env, req: Request) {
  const db = udb(env);
  if (req.method === 'GET') return json(maintPublic(await maintOf(db, true)));
  const s = await requireUser(env, req, 'admin');
  const b = (await req.json().catch(() => ({}))) as { on?: boolean; msg?: string; password?: string; until?: string | null };
  if (b.on) {
    const pw = String(b.password ?? '');
    if (pw.length < 4) throw new HttpError(400, 'Set a maintenance password (4 or more characters) — users sign in with it while the system is down.');
    const h = await hashPassword(pw);
    const m: Maint = { on: true, id: b64url(crypto.getRandomValues(new Uint8Array(9))), by: s.u, at: now(), msg: String(b.msg ?? '').trim().slice(0, 300) || 'Back soon — a system update is in progress.', until: b.until ? String(b.until).slice(0, 40) : null };
    await db.batch([
      db.prepare("INSERT INTO config (k, v) VALUES ('maint_pw', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(h)),
      db.prepare("INSERT INTO config (k, v) VALUES ('maint', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(m)),
    ]);
  } else {
    await db.prepare("INSERT INTO config (k, v) VALUES ('maint', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify({ on: false, id: '', by: s.u, at: now(), msg: '' })).run();
    await db.prepare("DELETE FROM config WHERE k = 'maint_pw'").run();
  }
  maintCache.at = 0;
  const m = await maintOf(db, true);
  try { await broadcast(env, { type: 'status', src: 'maint', on: !!m }); } catch { /* the others see it on their next request */ }
  return json(maintPublic(m));
}


/* ================================================================================================ v265 · people
 * Profile (name, job title, photo, password), wallpaper, who is online, chat (Everyone room + 1:1) and mail written in the
 * system. All kept in the main (users) database, so MAS Active and MAS Kreeda share them. Never in a backup (BACKUP_SKIP),
 * never "data" for the kept answers (WSKIP). A chat message wakes the other tabs through the realtime hub of both systems
 * (only who wrote to whom — the text is read with a sign-in); the mail goes out through the Gmail script of Email auto
 * (outbox, status 'compose'), from the Gmail account that runs it.
 */
const SOC_IMG = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const WALLS = ['grid', 'aurora', 'nebula', 'circuit', 'ocean', 'sunset', 'plain', 'img'];
let socReady = false;
async function socSchema(env: Env) {
  if (socReady) return;
  const U = udb(env);
  await U.batch([
    U.prepare('CREATE TABLE IF NOT EXISTS user_profile (username TEXT PRIMARY KEY, display TEXT, title TEXT, avatar TEXT, wall TEXT, wall_dim REAL, wall_at TEXT, upd_at TEXT)'),
    U.prepare('CREATE TABLE IF NOT EXISTS user_wall (username TEXT PRIMARY KEY, img TEXT NOT NULL, at TEXT NOT NULL)'),
    U.prepare('CREATE TABLE IF NOT EXISTS chat_msg (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, from_u TEXT NOT NULL, to_u TEXT NOT NULL, body TEXT NOT NULL)'),
    U.prepare('CREATE INDEX IF NOT EXISTS chat_to ON chat_msg(to_u, id)'),
    U.prepare('CREATE INDEX IF NOT EXISTS chat_from ON chat_msg(from_u, id)'),
    U.prepare('CREATE TABLE IF NOT EXISTS chat_read (username TEXT NOT NULL, peer TEXT NOT NULL, last_id INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (username, peer))'),
    U.prepare('CREATE TABLE IF NOT EXISTS presence (tab TEXT PRIMARY KEY, username TEXT NOT NULL, div TEXT, at INTEGER NOT NULL)'),
  ]);
  socReady = true;
}
/** wake the open tabs of both systems (chat is shared) */
async function socPush(env: Env, msg: Record<string, unknown>) {
  if (!env.HUB) return;
  for (const name of ['main', 'kreeda']) {
    try { await env.HUB.get(env.HUB.idFromName(name)).fetch('https://hub/broadcast', { method: 'POST', body: JSON.stringify({ ...msg, at: now() }) }); } catch { /* the other tabs ask again */ }
  }
}
const escHtml = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function handleSocial(env: Env, req: Request, p: string, url: URL): Promise<Response> {
  const s = await requireUser(env, req);
  if (s.app === 'portal') throw new HttpError(403, 'Profiles, chat and mail are in the main system only.');
  await socSchema(env);
  const U = udb(env);
  const me = s.u;
  const body = async <T>() => (req.method === 'GET' ? {} : ((await req.json().catch(() => ({}))) as T)) as T;

  // ---- my profile
  if (p === '/api/profile' && req.method === 'GET') {
    const r = await U.prepare('SELECT display, title, avatar, wall, wall_dim, wall_at FROM user_profile WHERE username = ?').bind(me).first<Row>();
    return json({ profile: { username: me, role: s.role, display: r?.display ?? null, title: r?.title ?? null, avatar: r?.avatar ?? null, wall: r?.wall ?? 'grid', wallDim: r?.wall_dim ?? 0.55, wallAt: r?.wall_at ?? null } });
  }
  if (p === '/api/profile' && req.method === 'POST') {
    const b = await body<{ display?: string | null; title?: string | null; avatar?: string | null; wall?: string; wallDim?: number; wallImg?: string | null }>();
    const cur = await U.prepare('SELECT display, title, avatar, wall, wall_dim, wall_at FROM user_profile WHERE username = ?').bind(me).first<Row>();
    // v267: only text is taken (an object would have been saved as "[object Object]")
    const clean = (v: unknown, n: number) => (typeof v !== 'string' ? null : v.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n) || null);
    const display = b.display !== undefined ? clean(b.display, 60) : (cur?.display as string | null) ?? null;
    const title = b.title !== undefined ? clean(b.title, 80) : (cur?.title as string | null) ?? null;
    let avatar = (cur?.avatar as string | null) ?? null;
    if (b.avatar !== undefined) {
      if (b.avatar === null || b.avatar === '') avatar = null;
      else { if (!SOC_IMG.test(b.avatar) || b.avatar.length > 220_000) throw new HttpError(400, 'The photo must be a PNG, JPEG or WebP image under 160 KB (the page makes it small for you).'); avatar = b.avatar; }
    }
    let wall = (cur?.wall as string | null) ?? 'grid';
    let wallAt = (cur?.wall_at as string | null) ?? null;
    if (b.wallImg !== undefined && b.wallImg !== null) {
      if (!SOC_IMG.test(b.wallImg) || b.wallImg.length > 1_400_000) throw new HttpError(400, 'The wallpaper must be a PNG, JPEG or WebP image under 1 MB (the page makes it smaller for you).');
      wallAt = now();
      await U.prepare('INSERT INTO user_wall (username, img, at) VALUES (?,?,?) ON CONFLICT(username) DO UPDATE SET img = excluded.img, at = excluded.at').bind(me, b.wallImg, wallAt).run();
      wall = 'img';
    }
    if (b.wall !== undefined) {
      if (!WALLS.includes(String(b.wall))) throw new HttpError(400, 'Unknown wallpaper.');
      if (b.wall === 'img' && !(await U.prepare('SELECT 1 FROM user_wall WHERE username = ?').bind(me).first())) throw new HttpError(400, 'Choose a picture for the wallpaper first.');
      wall = String(b.wall);
    }
    const dim = b.wallDim !== undefined ? Math.max(0, Math.min(0.9, Number(b.wallDim) || 0)) : Number(cur?.wall_dim ?? 0.55);
    await U.prepare(`INSERT INTO user_profile (username, display, title, avatar, wall, wall_dim, wall_at, upd_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(username) DO UPDATE SET display = excluded.display, title = excluded.title, avatar = excluded.avatar, wall = excluded.wall, wall_dim = excluded.wall_dim, wall_at = excluded.wall_at, upd_at = excluded.upd_at`)
      .bind(me, display, title, avatar, wall, dim, wallAt, now()).run();
    if (b.avatar !== undefined || b.display !== undefined) await socPush(env, { type: 'people', by: me });
    return json({ ok: true, profile: { username: me, role: s.role, display, title, avatar, wall, wallDim: dim, wallAt } });
  }
  if (p === '/api/profile/wall' && req.method === 'GET') {
    const r = await U.prepare('SELECT img, at FROM user_wall WHERE username = ?').bind(me).first<{ img: string; at: string }>();
    return json({ img: r?.img ?? null, at: r?.at ?? null });
  }
  if (p === '/api/profile/password' && req.method === 'POST') {
    const b = await body<{ current?: string; next?: string }>();
    const u = await U.prepare('SELECT pass_hash, salt FROM users WHERE username = ?').bind(me).first<{ pass_hash: string; salt: string }>();
    if (!u) throw new HttpError(404, 'No such user.');
    if (!b.current || !safeEqual((await hashPassword(b.current, u.salt)).hash, u.pass_hash)) throw new HttpError(400, 'The current password is not right.');
    const nx = String(b.next ?? '');
    if (nx.length < 6) throw new HttpError(400, 'The new password must be at least 6 characters.');
    if (nx.length > 128) throw new HttpError(400, 'The new password is too long.');
    if (nx === b.current) throw new HttpError(400, 'The new password is the same as the current one.');
    const h = await hashPassword(nx);
    await U.prepare('UPDATE users SET pass_hash = ?, salt = ? WHERE username = ?').bind(h.hash, h.salt, me).run();
    try { await logActivity({ ...env, DB: U }, me, 'password', 'Changed own password'); } catch { /* no activity table yet */ }
    return json({ ok: true });
  }

  // ---- everyone: name, photo, online now
  if (p === '/api/people' && req.method === 'GET') {
    const nowMs = Date.now();
    const rows = (await U.prepare(`SELECT u.username, u.role, p.display, p.title, p.avatar,
        (SELECT MAX(at) FROM presence x WHERE x.username = u.username) seen
      FROM users u LEFT JOIN user_profile p ON p.username = u.username ORDER BY u.username`).all<Row>()).results;
    return json({ me, people: rows.map((r) => ({ username: r.username, role: r.role, display: r.display ?? null, title: r.title ?? null, avatar: r.avatar ?? null,
      online: r.seen ? nowMs - Number(r.seen) < 150000 : false, seen: r.seen ? new Date(Number(r.seen)).toISOString() : null })) });
  }

  // ---- chat: '*' = the Everyone room, else a username (1:1)
  const peerOk = async (peer: string) => {
    if (peer === '*') return true;
    if (peer === me) throw new HttpError(400, 'Choose someone else to chat with.');
    if (!(await U.prepare('SELECT 1 FROM users WHERE username = ?').bind(peer).first())) throw new HttpError(404, 'No such user.');
    return true;
  };
  if (p === '/api/chat' && req.method === 'GET') {
    const peer = String(url.searchParams.get('with') ?? '*').toLowerCase().slice(0, 40);
    await peerOk(peer);
    const after = Math.max(0, Number(url.searchParams.get('after') ?? 0) || 0);
    const q = peer === '*'
      ? U.prepare("SELECT id, at, from_u, to_u, body FROM chat_msg WHERE to_u = '*' AND id > ? ORDER BY id DESC LIMIT 120").bind(after)
      : U.prepare('SELECT id, at, from_u, to_u, body FROM chat_msg WHERE ((from_u = ?1 AND to_u = ?2) OR (from_u = ?2 AND to_u = ?1)) AND id > ?3 ORDER BY id DESC LIMIT 120').bind(me, peer, after);
    const msgs = (await q.all<Row>()).results.reverse();
    const last = msgs.length ? Number(msgs[msgs.length - 1].id) : 0;
    if (last) await U.prepare('INSERT INTO chat_read (username, peer, last_id) VALUES (?,?,?) ON CONFLICT(username, peer) DO UPDATE SET last_id = MAX(last_id, excluded.last_id)').bind(me, peer, last).run();
    // when the other one last read this chat (✓✓ on my messages)
    const seen = peer === '*' ? 0 : Number((await U.prepare('SELECT last_id FROM chat_read WHERE username = ? AND peer = ?').bind(peer, me).first<{ last_id: number }>())?.last_id ?? 0);
    return json({ peer, msgs: msgs.map((m) => ({ id: m.id, at: m.at, from: m.from_u, to: m.to_u, body: m.body })), seen });
  }
  if (p === '/api/chat' && req.method === 'POST') {
    const b = await body<{ to?: string; body?: string }>();
    const peer = String(b.to ?? '').toLowerCase().slice(0, 40);
    await peerOk(peer);
    const text = (typeof b.body === 'string' ? b.body : '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, 2000);
    if (!text) throw new HttpError(400, 'Type a message.');
    // a little brake: at most 30 messages a minute from one user
    const recent = Number((await U.prepare('SELECT COUNT(*) n FROM chat_msg WHERE from_u = ? AND at > ?').bind(me, new Date(Date.now() - 60e3).toISOString()).first<{ n: number }>())?.n ?? 0);
    if (recent >= 30) throw new HttpError(429, 'Too many messages in a minute — wait a moment.');
    const r = await U.prepare('INSERT INTO chat_msg (at, from_u, to_u, body) VALUES (?,?,?,?)').bind(now(), me, peer, text).run();
    const id = Number(r.meta.last_row_id);
    await U.prepare('INSERT INTO chat_read (username, peer, last_id) VALUES (?,?,?) ON CONFLICT(username, peer) DO UPDATE SET last_id = MAX(last_id, excluded.last_id)').bind(me, peer, id).run();
    if (Math.random() < 0.02) await U.prepare('DELETE FROM chat_msg WHERE at < ?').bind(new Date(Date.now() - 180 * 86400e3).toISOString()).run(); // 6 months kept
    await socPush(env, { type: 'chat', id, from: me, to: peer });
    return json({ ok: true, msg: { id, at: now(), from: me, to: peer, body: text } });
  }
  if (p === '/api/chat/unread' && req.method === 'GET') {
    const rows = (await U.prepare(`SELECT CASE WHEN m.to_u = '*' THEN '*' ELSE m.from_u END peer, COUNT(*) n, MAX(m.id) last
      FROM chat_msg m LEFT JOIN chat_read r ON r.username = ?1 AND r.peer = (CASE WHEN m.to_u = '*' THEN '*' ELSE m.from_u END)
      WHERE (m.to_u = ?1 OR m.to_u = '*') AND m.from_u <> ?1 AND m.id > COALESCE(r.last_id, 0) GROUP BY 1`).bind(me).all<Row>()).results;
    const by: Record<string, number> = {};
    for (const r of rows) by[String(r.peer)] = Number(r.n);
    // the last message of each chat I am in (the list shows it)
    const lastRows = (await U.prepare(`SELECT peer, MAX(id) id FROM (SELECT CASE WHEN to_u = '*' THEN '*' WHEN from_u = ?1 THEN to_u ELSE from_u END peer, id
      FROM chat_msg WHERE to_u = '*' OR from_u = ?1 OR to_u = ?1) GROUP BY peer`).bind(me).all<Row>()).results;
    const ids = lastRows.map((r) => Number(r.id));
    const lastMsgs = ids.length ? (await U.prepare('SELECT id, at, from_u, body FROM chat_msg WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)).all<Row>()).results : [];
    const last: Record<string, { at: string; from: string; body: string }> = {};
    for (const r of lastRows) { const m = lastMsgs.find((x) => Number(x.id) === Number(r.id)); if (m) last[String(r.peer)] = { at: String(m.at), from: String(m.from_u), body: String(m.body).slice(0, 80) }; }
    return json({ total: Object.values(by).reduce((a, n) => a + n, 0), by, last });
  }

  // ---- mail written in the system (sent by the Gmail script of Email auto)
  if (p === '/api/mail/send' && req.method === 'POST') {
    if (s.role === 'viewer') throw new HttpError(403, 'Sending mail needs editor access.');
    const b = await body<{ to?: string[] | string; subject?: string; body?: string; files?: { name?: string; mime?: string; b64?: string }[] }>();
    const to = Array.from(new Set((Array.isArray(b.to) ? b.to : String(b.to ?? '').split(/[,;\s]+/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean)));
    if (!to.length) throw new HttpError(400, 'Add at least one address.');
    if (to.length > 20) throw new HttpError(400, 'At most 20 addresses in one mail.');
    const bad = to.filter((x) => !/^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[a-z]{2,}$/i.test(x));
    if (bad.length) throw new HttpError(400, `Not an e-mail address: ${bad.join(', ')}`);
    const subject = (typeof b.subject === 'string' ? b.subject : '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
    if (!subject) throw new HttpError(400, 'Write a subject.');
    const text = (typeof b.body === 'string' ? b.body : '').replace(/\r\n?/g, '\n').slice(0, 20000);
    if (!text.trim()) throw new HttpError(400, 'Write the message.');
    const files = (Array.isArray(b.files) ? b.files : []).filter((f) => f && typeof f.b64 === 'string' && f.b64.length > 0).slice(0, 5);
    const total = files.reduce((a, f) => a + String(f.b64 ?? '').length, 0);
    if (total > 10_000_000) throw new HttpError(400, 'The files are too big — at most about 7 MB in all.');
    const prof = await U.prepare('SELECT display, title FROM user_profile WHERE username = ?').bind(me).first<Row>();
    const who = `${prof?.display ? `${prof.display} (${me})` : me}${prof?.title ? ` · ${prof.title}` : ''}`;
    const sent = (await U.prepare("SELECT COUNT(*) n FROM inbox_mail WHERE status = 'compose' AND from_addr = ? AND at > ?").bind(me, new Date(Date.now() - 3600e3).toISOString()).first<{ n: number }>())?.n ?? 0;
    if (Number(sent) >= 30) throw new HttpError(429, 'At most 30 mails an hour from one user.');
    const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#1f2933;line-height:1.55">${escHtml(text).replace(/\n/g, '<br>')}</div>`
      + `<div style="margin-top:18px;padding-top:10px;border-top:1px solid #e4e7ec;font-family:Segoe UI,Arial,sans-serif;font-size:12px;color:#667085">Sent from MAS Automate Pick by ${escHtml(who)}</div>`;
    const opts = { compose: true, to, subject, text: `${text}\n\n— Sent from MAS Automate Pick by ${who}`, html, by: me };
    const M = { ...env, DB: U };
    const ins = await U.prepare('INSERT INTO inbox_mail (at, msg_id, thread_id, from_addr, subject, status, note, opts, upd_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .bind(now(), `cmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, null, me, subject, 'loading', `Mail to ${to.join(', ')}`, JSON.stringify(opts), now()).run();
    const id = Number(ins.meta.last_row_id);
    for (const f of files) await inboxPut(M, id, { name: String(f.name ?? 'file').slice(0, 150), mime: f.mime, b64: f.b64 }, 'cmp');
    await d1Retry(() => U.prepare("UPDATE inbox_mail SET status = 'compose' WHERE id = ?").bind(id).run());
    try { await logActivity(M, me, 'mail', `Mail “${subject}” to ${to.join(', ')}${files.length ? ` · ${files.length} file(s)` : ''}`); } catch { /* no activity table */ }
    // v275: straight from the worker when it can (Cloudflare / Microsoft 365); else the Gmail script, as before
    const direct = await mailDirect(env, id, '').catch((e) => ({ ok: false, err: mailErr(e) }));
    return json({ ok: true, id, direct });
  }
  if (p === '/api/mail/sent' && req.method === 'GET') {
    const all = s.role === 'admin' && url.searchParams.get('all') === '1';
    const rows = (await (all
      ? U.prepare("SELECT id, at, from_addr, subject, reply_at, opts FROM inbox_mail WHERE status IN ('compose', 'loading') AND msg_id LIKE 'cmp-%' ORDER BY id DESC LIMIT 60")
      : U.prepare("SELECT id, at, from_addr, subject, reply_at, opts FROM inbox_mail WHERE status IN ('compose', 'loading') AND msg_id LIKE 'cmp-%' AND from_addr = ? ORDER BY id DESC LIMIT 60").bind(me)).all<Row>()).results;
    const ids = rows.map((r) => Number(r.id));
    const fs = ids.length ? (await U.prepare("SELECT mail_id, name, size FROM inbox_file WHERE kind = 'cmp' AND mail_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).all<Row>()).results : [];
    const script = (await U.prepare("SELECT MAX(reply_at) at FROM inbox_mail WHERE reply_at IS NOT NULL").first<{ at: string | null }>())?.at ?? null;
    return json({ script, mails: rows.map((r) => { let o: { to?: string[]; text?: string; sent?: { ok: boolean; err?: string; waiting?: boolean }; direct?: { ok: boolean; via?: string; err?: string } } = {}; try { o = JSON.parse(String(r.opts ?? '{}')); } catch { o = {}; }
      const sendErr = r.reply_at && o.sent && !o.sent.ok && o.sent.err ? String(o.sent.err) : null; // v274: Gmail could not send it
      const via = r.reply_at && !sendErr ? (o.direct?.ok ? String(o.direct.via ?? '') : 'gmail') : null; // v275
      const directErr = !r.reply_at && o.direct && !o.direct.ok && o.direct.err ? String(o.direct.err) : null;
      return { id: r.id, at: r.at, by: r.from_addr, subject: r.subject, to: o.to ?? [], text: String(o.text ?? '').split('\n\n— Sent from MAS')[0].slice(0, 400), sentAt: sendErr ? null : r.reply_at ?? null, sendErr, via, directErr, waiting: !r.reply_at && !!o.sent?.waiting, files: fs.filter((f) => f.mail_id === r.id).map((f) => ({ name: f.name, size: f.size })) }; }) });
  }
  throw new HttpError(404, 'Not found.');
}


/* ================================================================================================ v266 · calls
 * Voice calls, 1:1 and group (up to 4), as WebRTC between the browsers (the voice goes straight from one PC to the other,
 * encrypted; through Cloudflare's TURN relay when a firewall is in the way). The worker only rings and passes the
 * connection notes (offer / answer / ICE) between the tabs: kept in call_sig for a few minutes, the realtime hub says
 * "look now". Each tab has its own id, so a user with two tabs open answers in one and the other stops ringing.
 * Rules: the one who joins later calls the ones already in (no two offers cross). A ring stops after 45 s (missed — a
 * note goes in the chat); a member not heard from for 30 s has left; the room ends when nobody is in it.
 */
const CALL_MAX = 4, RING_MS = 45000, GONE_MS = 30000;
let callReady = false;
async function callSchema(env: Env) {
  if (callReady) return;
  await socSchema(env);
  const U = udb(env);
  await U.batch([
    U.prepare('CREATE TABLE IF NOT EXISTS call_room (id TEXT PRIMARY KEY, at TEXT NOT NULL, by_u TEXT NOT NULL, ended_at TEXT)'),
    U.prepare("CREATE TABLE IF NOT EXISTS call_member (room TEXT NOT NULL, username TEXT NOT NULL, tab TEXT, state TEXT NOT NULL, at INTEGER NOT NULL, seen INTEGER NOT NULL, PRIMARY KEY (room, username))"),
    U.prepare('CREATE INDEX IF NOT EXISTS call_member_u ON call_member(username, state)'),
    U.prepare('CREATE TABLE IF NOT EXISTS call_sig (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, from_u TEXT NOT NULL, from_tab TEXT NOT NULL, to_u TEXT NOT NULL, to_tab TEXT, kind TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL)'),
    U.prepare('CREATE INDEX IF NOT EXISTS call_sig_to ON call_sig(to_u, id)'),
  ]);
  callReady = true;
}
/** STUN always; TURN when the key is set (short-lived, per user; kept 1 h in this isolate) */
const iceCache = new Map<string, { at: number; ice: unknown[] }>();
/** v273: why the relay is off — shown in the call panel so an admin can fix it (never the key or token itself) */
type TurnWhy = 'not-set' | 'id-missing' | 'token-missing' | 'token-wrong' | 'key-id-wrong' | 'cf-error';
let turnFail: { at: number; why: TurnWhy } | null = null;
async function iceFor(env: Env, user: string): Promise<{ iceServers: unknown[]; turn: boolean; why?: TurnWhy }> {
  const stun = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
  const id = String(env.TURN_KEY_ID ?? '').trim(), tok = String(env.TURN_KEY_TOKEN ?? '').trim();
  if (!id || !tok) return { iceServers: stun, turn: false, why: !id && !tok ? 'not-set' : !id ? 'id-missing' : 'token-missing' };
  const c = iceCache.get(user);
  if (c && Date.now() - c.at < 3600e3) return { iceServers: c.ice, turn: true };
  if (turnFail && Date.now() - turnFail.at < 60e3) return { iceServers: stun, turn: false, why: turnFail.why }; // don't ask Cloudflare again for a minute
  let why: TurnWhy = 'cf-error';
  try {
    const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(id)}/credentials/generate-ice-servers`, {
      method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ttl: 4 * 3600, customIdentifier: user.slice(0, 40) }),
    });
    if (!r.ok) { why = r.status === 401 || r.status === 403 ? 'token-wrong' : r.status === 404 || r.status === 400 ? 'key-id-wrong' : 'cf-error'; throw new Error(String(r.status)); }
    const j = (await r.json()) as { iceServers?: unknown[] | unknown };
    // browsers time out on port 53 — leave those urls out
    const list = (Array.isArray(j.iceServers) ? j.iceServers : j.iceServers ? [j.iceServers] : []).map((x) => {
      const o = x as { urls?: string | string[] }; const urls = (Array.isArray(o.urls) ? o.urls : o.urls ? [o.urls] : []).filter((u) => !/:53(\?|$)/.test(u));
      return { ...o, urls };
    }).filter((x) => x.urls.length);
    if (!list.length) throw new Error('empty');
    iceCache.set(user, { at: Date.now(), ice: list }); turnFail = null;
    return { iceServers: list, turn: true };
  } catch (e) { console.log('turn', why, String(e).slice(0, 60)); turnFail = { at: Date.now(), why }; return { iceServers: stun, turn: false, why }; }
}
async function callPush(env: Env, to: string[], room: string, what: string) { if (to.length) await socPush(env, { type: 'call', to, room, what }); }

async function handleCall(env: Env, req: Request, p: string, url: URL): Promise<Response> {
  const s = await requireUser(env, req);
  if (s.app === 'portal') throw new HttpError(403, 'Calls are in the main system only.');
  await callSchema(env);
  const U = udb(env);
  const me = s.u;
  const nowMs = Date.now();
  const b = req.method === 'GET' ? {} as Record<string, unknown> : ((await req.json().catch(() => ({}))) as Record<string, unknown>);
  const tab = String((b.tab ?? url.searchParams.get('tab') ?? '')).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  if (!tab && p !== '/api/call/ice') throw new HttpError(400, 'Missing tab.');
  const roomId = String(b.room ?? url.searchParams.get('room') ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);

  const membersOf = async (room: string) => (await U.prepare('SELECT username, tab, state, at, seen FROM call_member WHERE room = ?').bind(room).all<Row>()).results;
  /** members gone quiet → left, rings too old → missed; the room ends with nobody in it. Returns the members still there */
  const tidy = async (room: string) => {
    const ms = await membersOf(room);
    const left: string[] = [];
    for (const m of ms) {
      if (m.state === 'in' && nowMs - Number(m.seen) > GONE_MS) { m.state = 'left'; left.push(String(m.username)); await U.prepare("UPDATE call_member SET state = 'left' WHERE room = ? AND username = ?").bind(room, m.username).run(); }
      if (m.state === 'ringing' && nowMs - Number(m.at) > RING_MS) { m.state = 'missed'; await U.prepare("UPDATE call_member SET state = 'missed' WHERE room = ? AND username = ?").bind(room, m.username).run(); }
    }
    const inN = ms.filter((m) => m.state === 'in').length;
    const ringN = ms.filter((m) => m.state === 'ringing').length;
    // nobody in, or one person alone with nobody still ringing: the call is over
    if (inN === 0 || (inN === 1 && ringN === 0)) {
      const r = await U.prepare('UPDATE call_room SET ended_at = ? WHERE id = ? AND ended_at IS NULL').bind(now(), room).run();
      if (r.meta.changes) {
        // the ones rung who never came get a "missed call" note in the chat (unless someone did answer)
        const room0 = await U.prepare('SELECT by_u FROM call_room WHERE id = ?').bind(room).first<{ by_u: string }>();
        const answered = ms.some((m) => m.username !== room0?.by_u && (m.state === 'in' || m.state === 'left'));
        if (room0 && !answered) for (const m of ms.filter((x) => x.username !== room0.by_u && (x.state === 'missed' || x.state === 'ringing')))
          await U.prepare('INSERT INTO chat_msg (at, from_u, to_u, body) VALUES (?,?,?,?)').bind(now(), room0.by_u, m.username, '📞 Missed voice call').run();
        await U.prepare("UPDATE call_member SET state = 'left' WHERE room = ? AND state IN ('in', 'ringing')").bind(room).run();
        await callPush(env, ms.map((m) => String(m.username)), room, 'end');
      }
    }
    if (left.length) await callPush(env, ms.map((m) => String(m.username)), room, 'members');
    return ms;
  };
  const view = async (room: string) => {
    const r = await U.prepare('SELECT id, at, by_u, ended_at FROM call_room WHERE id = ?').bind(room).first<Row>();
    if (!r) return null;
    const ms = await membersOf(room);
    return { id: r.id, at: r.at, by: r.by_u, ended: !!r.ended_at, members: ms.map((m) => ({ username: m.username, tab: m.tab ?? null, state: m.state })) };
  };
  const mine = async (room: string) => {
    const m = await U.prepare('SELECT state, tab FROM call_member WHERE room = ? AND username = ?').bind(room, me).first<{ state: string; tab: string | null }>();
    if (!m) throw new HttpError(404, 'You are not in this call.');
    return m;
  };

  if (p === '/api/call/ice' && req.method === 'GET') return json(await iceFor(env, me));

  if (p === '/api/call/start' && req.method === 'POST') {
    const to = Array.from(new Set((Array.isArray(b.to) ? b.to : [b.to]).map((x) => String(x ?? '').toLowerCase().trim()).filter((x) => x && x !== me))).slice(0, CALL_MAX - 1);
    if (!to.length) throw new HttpError(400, 'Choose who to call.');
    for (const u of to) if (!(await U.prepare('SELECT 1 FROM users WHERE username = ?').bind(u).first())) throw new HttpError(404, `No such user: ${u}`);
    // already in a call? leave it first
    const busy = await U.prepare("SELECT m.room FROM call_member m JOIN call_room r ON r.id = m.room WHERE m.username = ? AND m.state = 'in' AND r.ended_at IS NULL AND m.seen > ?").bind(me, nowMs - GONE_MS).first<{ room: string }>();
    if (busy) throw new HttpError(409, 'You are already in a call — hang up first.');
    const id = `c${nowMs.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    await U.batch([
      U.prepare('INSERT INTO call_room (id, at, by_u) VALUES (?,?,?)').bind(id, now(), me),
      U.prepare("INSERT INTO call_member (room, username, tab, state, at, seen) VALUES (?,?,?,?,?,?)").bind(id, me, tab, 'in', nowMs, nowMs),
      ...to.map((u) => U.prepare("INSERT INTO call_member (room, username, tab, state, at, seen) VALUES (?,?,?,?,?,?)").bind(id, u, null, 'ringing', nowMs, nowMs)),
    ]);
    await callPush(env, to, id, 'ring');
    if (Math.random() < 0.05) await U.batch([U.prepare('DELETE FROM call_sig WHERE at < ?').bind(nowMs - 600e3), U.prepare('DELETE FROM call_member WHERE room IN (SELECT id FROM call_room WHERE ended_at IS NOT NULL AND at < ?)').bind(new Date(nowMs - 7 * 86400e3).toISOString()), U.prepare('DELETE FROM call_room WHERE ended_at IS NOT NULL AND at < ?').bind(new Date(nowMs - 7 * 86400e3).toISOString())]);
    return json({ ok: true, call: await view(id) });
  }
  if (p === '/api/call/invite' && req.method === 'POST') {
    const m = await mine(roomId); if (m.state !== 'in') throw new HttpError(409, 'Join the call first.');
    const ms = await tidy(roomId);
    const active = ms.filter((x) => x.state === 'in' || x.state === 'ringing');
    const to = Array.from(new Set((Array.isArray(b.to) ? b.to : [b.to]).map((x) => String(x ?? '').toLowerCase().trim()).filter((x) => x && x !== me && !active.some((a) => a.username === x))));
    if (active.length + to.length > CALL_MAX) throw new HttpError(400, `A call has at most ${CALL_MAX} people.`);
    for (const u of to) {
      if (!(await U.prepare('SELECT 1 FROM users WHERE username = ?').bind(u).first())) throw new HttpError(404, `No such user: ${u}`);
      await U.prepare("INSERT INTO call_member (room, username, tab, state, at, seen) VALUES (?,?,?,?,?,?) ON CONFLICT(room, username) DO UPDATE SET state = 'ringing', tab = NULL, at = excluded.at, seen = excluded.seen").bind(roomId, u, null, 'ringing', nowMs, nowMs).run();
    }
    await callPush(env, to, roomId, 'ring');
    await callPush(env, ms.map((x) => String(x.username)), roomId, 'members');
    return json({ ok: true, call: await view(roomId) });
  }
  if (p === '/api/call/join' && req.method === 'POST') {
    const room = await U.prepare('SELECT ended_at FROM call_room WHERE id = ?').bind(roomId).first<{ ended_at: string | null }>();
    if (!room || room.ended_at) throw new HttpError(410, 'That call has ended.');
    const m = await mine(roomId);
    if (m.state === 'in' && m.tab && m.tab !== tab) throw new HttpError(409, 'You are in this call on another tab.');
    const busy = await U.prepare("SELECT m.room FROM call_member m JOIN call_room r ON r.id = m.room WHERE m.username = ? AND m.state = 'in' AND m.room <> ? AND r.ended_at IS NULL AND m.seen > ?").bind(me, roomId, nowMs - GONE_MS).first();
    if (busy) throw new HttpError(409, 'You are in another call — hang up first.');
    await U.prepare("UPDATE call_member SET state = 'in', tab = ?, seen = ? WHERE room = ? AND username = ?").bind(tab, nowMs, roomId, me).run();
    const ms = await membersOf(roomId);
    await callPush(env, ms.map((x) => String(x.username)), roomId, 'members');
    return json({ ok: true, call: await view(roomId) });
  }
  if ((p === '/api/call/leave' || p === '/api/call/decline') && req.method === 'POST') {
    const m = await U.prepare('SELECT state, tab FROM call_member WHERE room = ? AND username = ?').bind(roomId, me).first<{ state: string; tab: string | null }>();
    if (!m) return json({ ok: true });
    if (p === '/api/call/leave' && m.state === 'in' && m.tab && m.tab !== tab) return json({ ok: true }); // the call is on my other tab
    await U.prepare('UPDATE call_member SET state = ? WHERE room = ? AND username = ?').bind(p === '/api/call/decline' ? 'declined' : 'left', roomId, me).run();
    await U.prepare("INSERT INTO call_sig (room, from_u, from_tab, to_u, to_tab, kind, body, at) SELECT ?, ?, ?, username, tab, 'bye', '{}', ? FROM call_member WHERE room = ? AND state = 'in' AND username <> ?").bind(roomId, me, tab, nowMs, roomId, me).run();
    const ms = await membersOf(roomId);
    await callPush(env, ms.map((x) => String(x.username)), roomId, 'members');
    await tidy(roomId);
    return json({ ok: true });
  }
  if (p === '/api/call/signal' && req.method === 'POST') {
    const to = String(b.to ?? '').toLowerCase(); const toTab = String(b.toTab ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    const kind = String(b.kind ?? '');
    if (!['offer', 'answer', 'ice', 'screen'].includes(kind)) throw new HttpError(400, 'Unknown signal.'); // v269: 'screen' = sharing on / off
    const body = JSON.stringify(b.body ?? null);
    if (body.length > 20000) throw new HttpError(400, 'Signal too large.');
    const m = await mine(roomId); if (m.state !== 'in') throw new HttpError(409, 'Join the call first.');
    const peer = await U.prepare("SELECT state FROM call_member WHERE room = ? AND username = ?").bind(roomId, to).first<{ state: string }>();
    if (!peer) throw new HttpError(404, 'Not in this call.');
    await U.prepare('INSERT INTO call_sig (room, from_u, from_tab, to_u, to_tab, kind, body, at) VALUES (?,?,?,?,?,?,?,?)').bind(roomId, me, tab, to, toTab || null, kind, body, nowMs).run();
    await callPush(env, [to], roomId, 'sig');
    return json({ ok: true });
  }
  if (p === '/api/call/state' && req.method === 'GET') {
    const since = Math.max(0, Number(url.searchParams.get('since') ?? 0) || 0);
    // my rooms that are still on: rings for me, and the call I am in on this tab
    const rows = (await U.prepare("SELECT m.room, m.state, m.tab FROM call_member m JOIN call_room r ON r.id = m.room WHERE m.username = ? AND m.state IN ('in', 'ringing') AND r.ended_at IS NULL").bind(me).all<Row>()).results;
    const rings: unknown[] = []; let call: unknown = null; let elsewhere = false;
    for (const r of rows) {
      const room = String(r.room);
      if (r.state === 'in' && r.tab === tab) await U.prepare('UPDATE call_member SET seen = ? WHERE room = ? AND username = ?').bind(nowMs, room, me).run();
      const ms = await tidy(room);
      const meNow = ms.find((x) => x.username === me);
      const v = await view(room);
      if (!v || v.ended) continue;
      if (meNow?.state === 'ringing') rings.push(v);
      else if (meNow?.state === 'in') { if (meNow.tab === tab) call = v; else elsewhere = true; }
    }
    const sigs = (await U.prepare('SELECT id, room, from_u, from_tab, kind, body FROM call_sig WHERE to_u = ? AND (to_tab IS NULL OR to_tab = ?) AND id > ? AND at > ? ORDER BY id LIMIT 200').bind(me, tab, since, nowMs - 120e3).all<Row>()).results;
    const last = Number((await U.prepare('SELECT MAX(id) n FROM call_sig').first<{ n: number | null }>())?.n ?? 0);
    return json({ rings, call, elsewhere, last, sigs: sigs.map((x) => ({ id: x.id, room: x.room, from: x.from_u, fromTab: x.from_tab, kind: x.kind, body: (() => { try { return JSON.parse(String(x.body)); } catch { return null; } })() })) });
  }
  throw new HttpError(404, 'Not found.');
}

async function handleLogin(env: Env, req: Request) {
  const { username, password, maint_pw, app } = (await req.json()) as { username?: string; password?: string; maint_pw?: string; app?: string };
  const u = (username || '').trim().toLowerCase();
  if (!u || !password) throw new HttpError(400, 'Enter a username and password.');
  let user = await udb(env).prepare('SELECT * FROM users WHERE username = ?').bind(u).first<{ username: string; pass_hash: string; salt: string; role: Role }>();

  // First run: no users yet → this sign-in creates the first admin.
  // If ADMIN_USER / ADMIN_PASSWORD secrets are set, only those details are accepted; otherwise any username/password (6+ chars).
  if (!user) {
    const anyUser = await udb(env).prepare('SELECT COUNT(*) n FROM users').first<{ n: number }>();
    const noUsers = (anyUser?.n ?? 0) === 0;
    const fromSecrets = !!(env.ADMIN_USER && env.ADMIN_PASSWORD);
    if (noUsers && !fromSecrets && password.length < 6) throw new HttpError(400, 'First sign-in creates the admin account: use a password of at least 6 characters.');
    if (noUsers && !fromSecrets && !/^[a-z0-9._-]{2,32}$/.test(u)) throw new HttpError(400, 'Username: 2–32 letters, numbers, dot, dash or underscore.');
    if (noUsers && (fromSecrets ? u === env.ADMIN_USER!.toLowerCase() && password === env.ADMIN_PASSWORD : true)) {
      const h = await hashPassword(password);
      await udb(env).prepare('INSERT INTO users (username, pass_hash, salt, role, created_at) VALUES (?,?,?,?,?)').bind(u, h.hash, h.salt, 'admin', now()).run();
      user = { username: u, pass_hash: h.hash, salt: h.salt, role: 'admin' };
    } else throw new HttpError(401, 'Wrong username or password.');
  } else {
    const h = await hashPassword(password, user.salt);
    if (!safeEqual(h.hash, user.pass_hash)) throw new HttpError(401, 'Wrong username or password.');
  }
  const session: Session = { u: user.username, role: user.role, exp: Date.now() + 12 * 3600 * 1000 };
  // v228: the MAS Plan Portal — only users given Portal access in the main system (Admin always); its sign-in is marked
  if (app === 'portal') {
    if (user.role !== 'admin') {
      portalCache.delete(user.username);
      if (!(await portalOk(env, user.username))) throw new HttpError(403, 'You have no access to the MAS Plan Portal. Ask the Admin to give it in the main system (Settings → Users & roles).');
    }
    session.app = 'portal';
  }
  // v167: while the system is down for maintenance only the Admin, or the maintenance password, gets in
  const m = await maintOf(udb(env), true);
  if (m && user.role !== 'admin') {
    const ph = await udb(env).prepare("SELECT v FROM config WHERE k = 'maint_pw'").first<{ v: string }>();
    const ok = !!ph && !!maint_pw && await (async () => { const st = JSON.parse(ph.v) as { hash: string; salt: string }; return safeEqual((await hashPassword(String(maint_pw), st.salt)).hash, st.hash); })();
    if (!ok) return json({ error: maint_pw ? 'Wrong maintenance password.' : `System down for maintenance: ${m.msg.replace(/[.\s]*$/, '.')} Sign in with the maintenance password.`, maintenance: maintPublic(m) }, 423);
    session.mp = m.id;
  }
  const divs = await userDivs({ ...env, MAIN: udb(env) }, user.username, user.role);
  return json({ token: await signToken(env, session), user: { username: user.username, role: user.role, divs }, expires: session.exp, kreeda: !!env.DB_KREEDA });
}

async function handleUsers(env: Env, req: Request, path: string) {
  const s = await requireUser(env, req, 'admin');
  // v228: users and roles are made and changed only in the main system — not from the MAS Plan Portal
  if (s.app === 'portal') throw new HttpError(403, 'Users and roles are managed in the main system only.');
  if (req.method === 'GET') {
    const r = await udb(env).prepare('SELECT username, role, plant, created_at, divs, portal FROM users ORDER BY username').all();
    return json({ users: r.results });
  }
  if (req.method === 'POST') {
    const b = (await req.json()) as { username?: string; password?: string; role?: Role; plant?: string | null; divs?: string[]; portal?: boolean };
    const u = (b.username || '').trim().toLowerCase();
    if (!/^[a-z0-9._-]{2,32}$/.test(u)) throw new HttpError(400, 'Username: 2–32 letters, numbers, dot, dash or underscore.');
    if (!b.role || !['admin', 'head', 'editor', 'viewer'].includes(b.role)) throw new HttpError(400, 'Choose a role.');
    const existing = await udb(env).prepare('SELECT username FROM users WHERE username = ?').bind(u).first();
    if (!existing && (!b.password || b.password.length < 6)) throw new HttpError(400, 'Password must be at least 6 characters.');
    if (b.password) {
      if (b.password.length < 6) throw new HttpError(400, 'Password must be at least 6 characters.');
      const h = await hashPassword(b.password);
      await udb(env).prepare(`INSERT INTO users (username, pass_hash, salt, role, created_at) VALUES (?,?,?,?,?)
        ON CONFLICT(username) DO UPDATE SET pass_hash=excluded.pass_hash, salt=excluded.salt, role=excluded.role`)
        .bind(u, h.hash, h.salt, b.role, now()).run();
    } else {
      await udb(env).prepare('UPDATE users SET role = ? WHERE username = ?').bind(b.role, u).run();
    }
    if ('plant' in b) await udb(env).prepare('UPDATE users SET plant = ? WHERE username = ?').bind(cleanPlant(b.plant), u).run();
    // the systems the user can open: MAS Active, MAS Kreeda or both (Admin and Head always have both)
    if (Array.isArray(b.divs)) { const d = parseDivs(b.divs.join(',')); await udb(env).prepare('UPDATE users SET divs = ? WHERE username = ?').bind(d.join(','), u).run(); divCache.delete(u); }
    // v228: MAS Plan Portal access
    if (typeof b.portal === 'boolean') { await udb(env).prepare('UPDATE users SET portal = ? WHERE username = ?').bind(b.portal ? 1 : 0, u).run(); portalCache.delete(u); }
    await logActivity(env, s.u, 'user', `${existing ? 'Updated' : 'Added'} ${u} (${b.role}${cleanPlant(b.plant) ? ', ' + cleanPlant(b.plant) : ''}${Array.isArray(b.divs) ? ', ' + parseDivs(b.divs.join(',')).map((d) => DIV_NAME[d]).join(' + ') : ''}${typeof b.portal === 'boolean' ? (b.portal ? ', Portal access' : ', no Portal access') : ''})`);
    return json({ ok: true });
  }
  if (req.method === 'DELETE') {
    const u = decodeURIComponent(path.split('/').pop() || '');
    if (u === s.u) throw new HttpError(400, 'You cannot remove your own account.');
    await udb(env).prepare('DELETE FROM users WHERE username = ?').bind(u).run();
    await logActivity(env, s.u, 'user', `Removed ${u}`);
    return json({ ok: true });
  }
  throw new HttpError(405, 'Method not allowed.');
}

async function handleClear(env: Env, req: Request, src: string) {
  const s = await requireUser(env, req, 'admin');
  // ?rid=<Pick>: only that Pick's own upload of the report is removed (the Pick then reads the shared report again)
  const crid = new URL(req.url).searchParams.get('rid');
  if (crid && scopeRid(crid) && ['zmmbe', 'zinr', 'zcoment', 'korber', 'zroll', 'ztrr'].includes(src)) {
    const t = src === 'zmmbe' ? 'stock' : src;
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM ${t} WHERE rid = ?`).bind(crid),
      ...(src === 'zmmbe' ? [env.DB.prepare('DELETE FROM stock_sent WHERE rid = ?').bind(crid)] : []),
      // v194: a removed ZROLLMGT / ZINSR takes the rows worked out from it (Mat. Doc) too
      ...(src === 'zroll' ? [env.DB.prepare('DELETE FROM zroll_doc WHERE rid = ?').bind(crid)] : []),
      ...(src === 'zroll' || src === 'zinr' ? [env.DB.prepare("DELETE FROM zcoment WHERE rid = ? AND accept = 'ZROLLMGT'").bind(crid)] : []),
      env.DB.prepare(`DELETE FROM uploads WHERE rid = ? AND src IN (${src === 'zmmbe' ? "'zmmbe', 'kfc', 'pfc', 'plant'" : `'${src}'`})`).bind(crid),
      env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'clear', `Cleared ${src.toUpperCase()} of ${periodLabel(crid)}`),
      env.DB.prepare("DELETE FROM config WHERE k IN ('c_counts', 'c_pick_counts')"),
    ]);
    await broadcast(env, { type: 'data', src, by: s.u, rows: 0 });
    return json({ ok: true });
  }
  if (!ALL_SRCS.includes(src as Src)) throw new HttpError(400, 'Unknown report type.');
  const wk = new URL(req.url).searchParams.get('week');
  if (src === 'plan' && wk) {
    // a week (2026-W42) or a day plan round (2026-10-20~C064~2)
    if (!/^\d{4}-W\d{2}$/.test(wk) && !parseRound(wk)) throw new HttpError(400, 'Week must look like 2026-W42.');
    await env.DB.batch([
      env.DB.prepare('DELETE FROM plan WHERE week = ?').bind(wk),
      env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'clear', `Deleted ${parseRound(wk) ? 'day plan ' + periodLabel(wk) : 'weekly plan ' + wk}`),
    ]);
    await broadcast(env, { type: 'data', src, by: s.u, rows: 0, weeks: [wk] });
    return json({ ok: true });
  }
  const stmt = src === 'plan' ? 'DELETE FROM plan' : src === 'trr' ? 'DELETE FROM trr' : "DELETE FROM stock WHERE src = ? AND rid = ''";
  // ZMMBE KFC / PFC (and PLANT, when it came from ZMMBE) are built from ZMMBE: they go with it
  const alsoClear: D1PreparedStatement[] = [];
  if (src === 'zmmbe' && (await getSettings(env)).deriveFromZmmbe) {
    alsoClear.push(env.DB.prepare("DELETE FROM stock WHERE src IN ('kfc', 'pfc') AND rid = ''"));
    alsoClear.push(env.DB.prepare("DELETE FROM stock_sent WHERE rid = ''"));
    const lastPlant = await env.DB.prepare("SELECT file_name FROM uploads WHERE src = 'plant' ORDER BY id DESC LIMIT 1").first<{ file_name: string | null }>();
    if (lastPlant && /\(from ZMMBE\)$/.test(String(lastPlant.file_name ?? ''))) alsoClear.push(env.DB.prepare("DELETE FROM stock WHERE src = 'plant' AND rid = ''"));
  }
  await env.DB.batch([
    ...alsoClear,
    src === 'plan' || src === 'trr' ? env.DB.prepare(stmt) : env.DB.prepare(stmt).bind(src),
    env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'clear', `Cleared ${SRC_LABEL[src as Src]}`),
  ]);
  await broadcast(env, { type: 'data', src, by: s.u, rows: 0 });
  return json({ ok: true });
}

// ---------------------------------------------------------------- admin: the uploaded plans (data change)

/**
 * GET: every plan (user × week plan / day) with lines and done; POST {action: 'reassign' | 'delete', owner, type, week, day?, to?}.
 * Admin only (system settings).
 */
async function handleAdminPlans(env: Env, req: Request) {
  const s = await requireUser(env, req, 'admin');
  if (req.method === 'GET') {
    const r = await env.DB.prepare(`SELECT p.owner, p.plan_type AS type, p.week, CASE WHEN p.plan_type = 'day' THEN p.date END AS day,
        COUNT(*) lines, ROUND(SUM(p.qty), 3) qty, MIN(p.date) start, MAX(p.date) end, MAX(p.src_at) uploaded,
        SUM(CASE WHEN lower(COALESCE(ls.status, '')) LIKE '%done%' THEN 1 ELSE 0 END) done
      FROM plan p LEFT JOIN line_status ls ON ls.key = ${SK('p')}
      GROUP BY p.owner, p.plan_type, p.week, CASE WHEN p.plan_type = 'day' THEN p.date END
      ORDER BY p.week DESC, day DESC, p.owner LIMIT 400`).all();
    return json({ plans: r.results });
  }
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
  const b = (await req.json()) as { action?: string; owner?: string; type?: string; week?: string; day?: string | null; to?: string };
  const type = b.type === 'day' ? 'day' : 'week';
  if (!b.owner || !b.week) throw new HttpError(400, 'Choose the plan.');
  const where = `owner = ?1 AND plan_type = ?2 AND week = ?3${type === 'day' && b.day ? ' AND date = ?4' : ''}`;
  const binds = [b.owner, type, b.week, ...(type === 'day' && b.day ? [b.day] : [])];
  const label = `${type === 'day' ? (parseRound(b.week) ? 'day plan ' + periodLabel(b.week) : 'day plan ' + (b.day || b.week)) : 'week plan ' + b.week} of ${b.owner}`;
  if (b.action === 'reassign') {
    const to = String(b.to || '').trim().toLowerCase();
    if (!(await udb(env).prepare('SELECT 1 FROM users WHERE username = ?').bind(to).first())) throw new HttpError(400, `There is no user "${to}".`);
    const n = (await env.DB.prepare(`UPDATE plan SET owner = ?${binds.length + 1} WHERE ${where}`).bind(...binds, to).run()).meta.changes;
    await logActivity(env, s.u, 'plan', `Moved ${label} to ${to} (${n} lines)`);
    await broadcast(env, { type: 'data', src: 'plan', by: s.u, rows: n });
    return json({ ok: true, lines: n });
  }
  if (b.action === 'delete') {
    const n = (await env.DB.prepare(`DELETE FROM plan WHERE ${where}`).bind(...binds).run()).meta.changes;
    await logActivity(env, s.u, 'plan', `Deleted ${label} (${n} lines)`);
    await broadcast(env, { type: 'data', src: 'plan', by: s.u, rows: n });
    return json({ ok: true, lines: n });
  }
  throw new HttpError(400, 'Unknown action.');
}

// ---------------------------------------------------------------- v152 Korber ↔ SAP tally
type ReconRoll = { pallet: string; batch: string | null; korber: number | null; sap: number | null; bin: string | null; location: string | null; kind: string; why: string };
async function reconOf(env: Env, rid: string) {
  const kenv = await envFor(env, rid);
  const st0 = await getSettings(env);
  const plantLocs = new Set((st0.plantSlocs || []).map((x) => up(normId(x))));
  const plan = (/^\d{4}-W\d{2}@/.test(rid)
    ? await env.DB.prepare("SELECT key, so, li, item, qty FROM plan WHERE week = ? AND upper(replace(trim(COALESCE(plant, '')), ' ', '')) = ?").bind(rid.split('@')[0], up(rid.split('@')[1])).all<Row>()
    : await env.DB.prepare('SELECT key, so, li, item, qty FROM plan WHERE week = ?').bind(rid).all<Row>()).results;
  const keys = Array.from(new Set(plan.map((x) => String(x.key))));
  const items = Array.from(new Set(plan.map((x) => normId(x.item)).filter(Boolean)));
  if (!items.length) return { rid, items: [], totals: {} };
  const gate = await makeGate(kenv);
  const stock = (await kenv.DB.prepare("SELECT /*exact*/ key, material, batch, sloc, ur, qi, block, descr FROM stock WHERE src = 'zmmbe' AND key IN (SELECT value FROM json_each(?))").bind(JSON.stringify(keys)).all<Row>()).results.filter((x) => !plantLocs.has(up(normId(x.sloc))));
  const korber = (await kenv.DB.prepare('SELECT /*exact*/ pallet, item, lot, qty, location, wh, pick_id FROM korber WHERE item IN (SELECT value FROM json_each(?))').bind(JSON.stringify(items)).all<Row>()).results;
  const pals = Array.from(new Set(korber.map((k) => up(k.pallet))));
  const zByPal = new Map<string, Row>();
  if (pals.length) {
    for (const z of (await kenv.DB.prepare('SELECT /*exact*/ barcode, bin, batch, status, qty FROM zroll WHERE barcode IN (SELECT value FROM json_each(?))').bind(JSON.stringify(pals)).all<Row>()).results) {
      const k = up(z.barcode); const e = zByPal.get(k); if (!e || (gate.rowWhy(e) && !gate.rowWhy(z))) zByPal.set(k, z);
    }
    const rest = pals.filter((x) => !zByPal.has(x));
    const cores = new Map(rest.map((x) => [palletCore(x), x]).filter(([c0]) => !!c0) as [string, string][]);
    if (cores.size) for (const z of (await kenv.DB.prepare('SELECT barcode, bin, batch, status, qty, pcore FROM zroll WHERE pcore IN (SELECT value FROM json_each(?))').bind(JSON.stringify(Array.from(cores.keys()))).all<Row>()).results) {
      const p0 = cores.get(String(z.pcore)); if (p0 && !zByPal.has(p0)) zByPal.set(p0, z);
    }
  }
  const batches = Array.from(new Set(stock.filter((x) => Number(x.ur) > 0).map((x) => normId(x.batch)).filter(Boolean)));
  // picks saved after the ZMMBE upload are not out of its UR yet: taken off here, by SO line and batch (as the pick window does)
  const zLatest = (await env.DB.prepare("SELECT MAX(uploaded_at) at FROM uploads WHERE src = 'zmmbe' AND rid IN (?1, '') ORDER BY (rid = ?1) DESC").bind(rid).first<{ at: string | null }>())?.at ?? '';
  const zAt = await zBaseAt(env, rid, zLatest);
  const after = new Map<string, number>(); // item|batch → qty
  if (zAt) for (const x of (await env.DB.prepare("SELECT p.line, p.item, p.batch, p.qty FROM picks p WHERE ((p.week = ?3 AND p.at > ?1) OR (COALESCE(p.week, '') <> ?3 AND p.at > ?4)) AND p.cancelled_at IS NULL AND EXISTS (SELECT 1 FROM json_each(?2) j WHERE substr(p.line, 1, length(j.value) + 1) = j.value || '|')").bind(zAt, JSON.stringify(keys), rid, zLatest || zAt).all<Row>()).results) {
    const k = normId(x.item) + '|' + normId(String(x.batch ?? '').split(',')[0]); after.set(k, r3((after.get(k) ?? 0) + Number(x.qty || 0)));
  }
  const pickedPlan = new Map<string, number>();
  for (const x of (await env.DB.prepare('SELECT item, SUM(qty) q FROM picks WHERE week = ? AND cancelled_at IS NULL GROUP BY item').bind(rid).all<Row>()).results) pickedPlan.set(normId(x.item), Number(x.q) || 0);
  const zBatch = batches.length ? (await kenv.DB.prepare('SELECT /*exact*/ barcode, bin, batch, status, qty, material FROM zroll WHERE batch IN (SELECT value FROM json_each(?))').bind(JSON.stringify(batches)).all<Row>()).results : [];
  const picked = new Map<string, { q: number; base: number | null; after: number }>();
  // v185: the Korber upload time — what was picked after it is not out of its Actual Qty yet
  const kUpAt = String((await kenv.DB.prepare(`SELECT (SELECT MAX(u.uploaded_at) FROM uploads u WHERE u.src = 'korber' AND u.rid = k.rid) at FROM korber k LIMIT 1`).first<Row>())?.at ?? '');
  if (pals.length) for (const x of (await env.DB.prepare('SELECT pallet, SUM(qty) q, MAX(roll_qty) base, SUM(CASE WHEN at > ?2 THEN qty ELSE 0 END) aq FROM picks WHERE pallet IN (SELECT value FROM json_each(?1)) AND cancelled_at IS NULL GROUP BY pallet').bind(JSON.stringify(pals), kUpAt || '9999').all<Row>()).results) picked.set(up(x.pallet), { q: Number(x.q) || 0, base: x.base === null ? null : Number(x.base), after: Number(x.aq) || 0 });
  const rej = new Set((await env.DB.prepare('SELECT pallet FROM pick_reject WHERE pallet IN (SELECT value FROM json_each(?))').bind(JSON.stringify(pals.length ? pals : [''])).all<Row>()).results.map((x) => up(x.pallet)));
  const res: Row[] = [];
  const tot: Record<string, number> = {};
  for (const item of items) {
    const lines = plan.filter((x) => normId(x.item) === item);
    const sk = stock.filter((x) => normId(x.material) === item);
    const trim = !!(await trimItem(kenv, item, sk));
    const planQty = r3(lines.reduce((t, x) => t + Number(x.qty || 0), 0));
    const urBy = new Map<string, number>();
    for (const x of sk) { const b = normId(x.batch); urBy.set(b, r3((urBy.get(b) ?? 0) + Math.max(0, Number(x.ur) || 0))); }
    for (const [b, v] of urBy) urBy.set(b, Math.max(0, r3(v - (after.get(item + '|' + b) ?? 0))));
    const itemB = new Set(Array.from(urBy.entries()).filter(([, v]) => v > 1e-9).map(([b]) => b));
    const rolls: ReconRoll[] = [];
    const kBy = new Map<string, number>(), zBy = new Map<string, number>(), nBy = new Map<string, number>();
    const seenZ = new Set<string>(), doneZ = new Set<string>();
    let kOk = 0;
    for (const k of korber.filter((x) => normId(x.item) === item)) {
      const pal = up(k.pallet), z = zByPal.get(pal) ?? null;
      if (z) seenZ.add(up(z.barcode));
      const pk = picked.get(pal);
      let left = Math.max(0, r3((pk?.base ?? Number(k.qty || 0)) - (pk?.q ?? 0)));
      // v185: Korber has less than the history leaves: the Korber QTY (less what was picked after its upload)
      if (pk && Number.isFinite(Number(k.qty))) left = Math.min(left, Math.max(0, r3(Number(k.qty) - pk.after)));
      if (left <= 1e-9) { if (z) doneZ.add(up(z.barcode)); continue; } // picked in full already (not counted on either side)
      const b = z?.batch ? normId(z.batch) : null;
      const base = { pallet: pal, batch: b, korber: left, sap: z && z.qty !== null ? Number(z.qty) : null, bin: z ? String(z.bin ?? '') : null, location: k.location ? String(k.location) : null };
      const wms = String(k.pick_id ?? '0') !== '0' && String(k.pick_id ?? '') !== '';
      const lw = gate.locWhy(k);
      let kind = 'ok', why = '';
      if (wms) { kind = 'wms'; why = `Korber Pick Id ${k.pick_id}`; }
      else if (rej.has(pal)) { kind = 'rejected'; why = 'Rejected before'; }
      else if (lw) { kind = 'location'; why = lw; }
      else if (trim) { kind = 'ok'; }
      else if (!z) { kind = gate.loaded ? 'notInSap' : 'noZroll'; why = gate.loaded ? 'Not in ZROLLMGT' : 'No ZROLLMGT uploaded'; }
      else if (gate.rowWhy(z)) { kind = 'bin'; why = String(gate.rowWhy(z)); }
      else if (b && itemB.size && !itemB.has(b)) { kind = 'otherBatch'; why = `SAP batch ${b} is not a batch of the plan's SO lines (${Array.from(itemB).join(', ')})`; }
      else if (base.sap !== null && Math.abs(base.sap - Number(k.qty || 0)) > 0.01 && Math.abs(base.sap - left) > 0.01) { kind = 'qtyDiff'; why = `Korber Actual Qty ${r3(Number(k.qty || 0))}${left + 1e-6 < Number(k.qty || 0) ? ` (${left} left after picks)` : ''} · ZROLLMGT ${r3(base.sap)}`; }
      if (kind === 'ok' || kind === 'qtyDiff') { kOk = r3(kOk + left); const bb = b ?? '–'; kBy.set(bb, r3((kBy.get(bb) ?? 0) + left)); nBy.set(bb, (nBy.get(bb) ?? 0) + 1); }
      if (kind !== 'ok') rolls.push({ ...base, kind, why });
      tot[kind] = (tot[kind] ?? 0) + 1;
    }
    // rolls SAP has (ZROLLMGT, a batch of the plan's SO lines, at the pick bin) that Korber does not
    if (!trim) for (const z of zBatch.filter((x) => itemB.has(normId(x.batch)) && (!x.material || normId(x.material) === item))) {
      if (gate.rowWhy(z) || doneZ.has(up(z.barcode))) continue;
      const b = normId(z.batch); zBy.set(b, r3((zBy.get(b) ?? 0) + Math.max(0, Number(z.qty) || 0)));
      if (seenZ.has(up(z.barcode))) continue;
      rolls.push({ pallet: up(z.barcode), batch: b, korber: null, sap: z.qty === null ? null : Number(z.qty), bin: String(z.bin ?? ''), location: null, kind: 'notInKorber', why: 'In ZROLLMGT, not in Korber Inventory' });
      tot.notInKorber = (tot.notInKorber ?? 0) + 1;
    }
    const urAll = r3(Array.from(urBy.values()).reduce((t, v) => t + v, 0));
    const done = r3(pickedPlan.get(item) ?? 0);
    const need = Math.max(0, r3(Math.min(planQty - done, urAll)));
    const bRows = Array.from(new Set([...itemB, ...kBy.keys()])).sort().map((b) => ({ batch: b, ur: urBy.get(b) ?? 0, zroll: zBy.get(b) ?? null, korber: kBy.get(b) ?? 0, rolls: nBy.get(b) ?? 0 }));
    const state = need <= 1e-9 && done + 1e-6 >= planQty ? 'ok' : !urAll ? 'noUr' : kOk + 1e-6 >= need ? (rolls.some((r) => r.kind === 'qtyDiff' || r.kind === 'notInKorber' || r.kind === 'notInSap') ? 'okCheck' : 'ok') : kOk > 1e-9 ? 'short' : 'none';
    tot['state_' + state] = (tot['state_' + state] ?? 0) + 1;
    res.push({ item, trim, lines: lines.length, plan: planQty, picked: done, ur: urAll, need, korber: kOk, state, batches: bRows, rolls: rolls.slice(0, 60), more: Math.max(0, rolls.length - 60) });
  }
  const order: Record<string, number> = { none: 0, short: 1, noUr: 2, okCheck: 3, ok: 4 };
  res.sort((a, b) => order[String(a.state)] - order[String(b.state)] || Number(b.need) - Number(a.need));
  return { rid, zroll: gate.loaded, bin: gate.bin, items: res, totals: tot };
}

// ---------------------------------------------------------------- v148 Smart Coach
/**
 * Advice learned from the system's own history (last 30 days of picks, rejects and uploads) — counts only, nothing is
 * changed. The team numbers are worked out at most every 15 minutes (kept, see revCached); the user's own tips are chosen
 * from them for each request.
 */
type Tip = { id: string; icon: string; tone: 'ok' | 'warn' | 'bad' | 'info' | 'accent'; title: string; text: string; si?: string; who?: string };
async function adviceStats(env: Env) {
  const since = new Date(Date.now() + 5.5 * 3600e3 - 30 * 86400e3).toISOString().slice(0, 10);
  const reqs = (await env.DB.prepare('SELECT by_user u, day, at, kind, auto, short, closed, item mat, qty, need FROM pick_req WHERE day >= ? AND cancelled_at IS NULL').bind(since).all<Row>()).results;
  const rej = (await env.DB.prepare('SELECT reason, item mat, by_user u, day FROM pick_reject WHERE day >= ?').bind(since).all<Row>()).results;
  const notes = (await env.DB.prepare("SELECT p.note, r.by_user u FROM pick_req r JOIN picks p ON p.req_id = r.id WHERE r.day >= ? AND r.cancelled_at IS NULL AND p.cancelled_at IS NULL AND p.note LIKE '%Confirmed%'").bind(since).all<Row>()).results;
  const tallied = Number((await env.DB.prepare("SELECT COUNT(*) n FROM pick_req r JOIN picks p ON p.req_id = r.id WHERE r.day >= ? AND r.cancelled_at IS NULL AND p.note LIKE 'Cut roll balance tallied%'").bind(since).first<{ n: number }>())?.n ?? 0);
  const ups = (await env.DB.prepare("SELECT src, uploaded_at FROM uploads WHERE src IN ('korber', 'zroll', 'zmmbe') AND uploaded_at >= ?").bind(since).all<Row>()).results;
  const lk = (iso: unknown) => new Date(Date.parse(String(iso)) + 5.5 * 3600e3); // Sri Lanka time
  const users: Record<string, { lines: number; auto: number; short: number; days: Record<string, number>; confirms: number; rejects: number; offsite: number }> = {};
  const U = (u: unknown) => (users[String(u || '–')] ??= { lines: 0, auto: 0, short: 0, days: {}, confirms: 0, rejects: 0, offsite: 0 });
  const hours = new Array(24).fill(0);
  const shortBy: Record<string, number> = {}, linesBy: Record<string, number> = {};
  const firstPick: Record<string, string> = {};
  for (const r of reqs) {
    const x = U(r.u); x.lines++; if (Number(r.auto)) x.auto++; if (Number(r.short) > 1e-9) x.short++; if (r.kind === 'offsite') x.offsite++;
    x.days[String(r.day)] = (x.days[String(r.day)] ?? 0) + 1;
    const m = normId(r.mat); linesBy[m] = (linesBy[m] ?? 0) + 1; if (Number(r.short) > 1e-9) shortBy[m] = (shortBy[m] ?? 0) + 1;
    if (r.at) { hours[lk(r.at).getUTCHours()]++; const d = String(r.day); if (!firstPick[d] || String(r.at) < firstPick[d]) firstPick[d] = String(r.at); }
  }
  const reasons: Record<string, number> = {}, rejMat: Record<string, number> = {};
  const rejBy: Record<string, Record<string, number>> = {};
  for (const r of rej) { U(r.u).rejects++; const k = String(r.reason || '–').trim().slice(0, 60).toLowerCase(); reasons[k] = (reasons[k] ?? 0) + 1; const m = normId(r.mat); rejMat[m] = (rejMat[m] ?? 0) + 1; const e = (rejBy[m] ??= {}); e[k] = (e[k] ?? 0) + 1; }
  const confirmKinds: Record<string, number> = {};
  for (const n of notes) {
    U(n.u).confirms++;
    const t = String(n.note ?? '');
    const k = /over ZINSR lot/i.test(t) ? 'lot' : /not a ZINSR lot/i.test(t) ? 'notlot' : 'other';
    confirmKinds[k] = (confirmKinds[k] ?? 0) + 1;
  }
  // days on which the Korber Inventory was uploaded after picking had started
  const korberDays: Record<string, string[]> = {};
  for (const u0 of ups) if (u0.src === 'korber') { const d = lk(u0.uploaded_at).toISOString().slice(0, 10); (korberDays[d] ??= []).push(String(u0.uploaded_at)); }
  let lateKorber = 0, pickDays = 0;
  for (const [d, at] of Object.entries(firstPick)) { pickDays++; if ((korberDays[d] || []).some((t) => t > at) && !(korberDays[d] || []).some((t) => t <= at)) lateKorber++; }
  const top = (o: Record<string, number>, n = 3) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n);
  return { since, total: reqs.length, users, hours, shortTop: top(shortBy).map(([m, n]) => ({ mat: m, n, of: linesBy[m] ?? n })), reasons: top(reasons), rejTop: top(rejMat, 1),
    confirms: notes.length, confirmKinds, tallied, lateKorber, pickDays, rejects: rej.length, shortBy, linesBy, rejBy };
}
function adviceFor(st: Awaited<ReturnType<typeof adviceStats>>, me: string): Tip[] {
  const tips: Tip[] = [];
  const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);
  const mine = st.users[me];
  const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  const people = Object.entries(st.users).filter(([u]) => u !== '–');
  if (!st.total) return [{ id: 'start', icon: '👋', tone: 'info', title: 'Learning from your picks', text: 'No picks in the last 30 days yet. As you pick, the system learns which Materials run short, why rolls are rejected and when you are busiest — and gives tips here.',
    si: 'පහුගිය දවස් 30 තුළ picks නැහැ. ඔයා pick කරනකොට, short වෙන Materials, rolls reject වෙන හේතු, වැඩ වැඩි වෙලාවල් system එක ඉගෙනගෙන මෙතන උපදෙස් දෙනවා.' }];
  if (mine) {
    const days = Object.keys(mine.days).filter((d) => d !== today);
    const per = days.length ? (mine.lines - (mine.days[today] ?? 0)) / days.length : 0;
    const t = mine.days[today] ?? 0;
    if (per > 0) tips.push({ id: 'pace', icon: t >= per ? '🚀' : '⏱️', tone: t >= per ? 'ok' : 'info', title: t >= per ? 'Ahead of your usual day' : 'Your day so far',
      text: `Today you picked ${t} line${t === 1 ? '' : 's'} — your usual day is about ${Math.round(per)} (last 30 days).${t >= per ? ' Great pace!' : ''}`,
      si: `අද ඔයා lines ${t}ක් pick කලා. ඔයාගේ සාමාන්‍ය දවසක lines ${Math.round(per)}ක් පමණ (පහුගිය දවස් 30).${t >= per ? ' නියම වේගයක්!' : ''}` });
    const ap = pct(mine.auto, mine.lines);
    const best = people.filter(([, x]) => x.lines >= 10).sort((a, b) => pct(b[1].auto, b[1].lines) - pct(a[1].auto, a[1].lines))[0];
    const bestT = best && best[0] !== me ? ` (${best[0]}: ${pct(best[1].auto, best[1].lines)}%)` : '';
    if (mine.lines >= 10 && ap < 50) tips.push({ id: 'auto', icon: '⚡', tone: 'accent', title: 'Let Pick all matched do the easy lines',
      text: `Only ${ap}% of your ${mine.lines} lines were picked by ⚡ Pick all matched${bestT}. Run it first, then pick the Needs-manual lines by hand.`,
      si: `ඔයාගේ lines ${mine.lines}න් ${ap}%ක් විතරයි ⚡ Pick all matched එකෙන් pick උනේ${bestT}. මුලින්ම ඒක run කරලා, ඉතුරු Needs-manual lines විතරක් අතින් pick කරන්න — වෙලාව ඉතුරු වෙනවා.` });
    if (mine.confirms >= 5) tips.push({ id: 'confirm', icon: '🧭', tone: 'warn', title: '“Pick anyway” used often',
      text: `${mine.confirms} of your rolls were picked with “I checked — pick anyway”. Picking a roll of the batch the system names keeps the SAP batch QTY right.`,
      si: `ඔයාගේ rolls ${mine.confirms}ක් “I checked — pick anyway” එකෙන් pick කරලා. ගැටලුව: SAP batch QTY එක mismatch වෙන්න පුළුවන්. කරන්න ඕනේ: system එක පෙන්නන batch එකේ roll එකක් තෝරන්න.` });
  }
  for (const x of st.shortTop.filter((x) => x.n >= 2).slice(0, 2)) tips.push({ id: 'short-' + x.mat, icon: '📉', tone: 'bad', title: `Material ${x.mat} often runs short`,
    text: `It was short in ${x.n} of its ${x.of} picks (last 30 days). Check its ZMMBE UR and ZINR before the plan goes out.`,
    si: `Material ${x.mat} picks ${x.of}න් ${x.n}ක short උනා (දවස් 30). කරන්න ඕනේ: plan එක යවන්න කලින් ඒකේ ZMMBE UR එකයි ZINR එකයි බලන්න.` });
  if (st.reasons.length && st.rejects >= 3) {
    const [r, n] = st.reasons[0];
    const m = st.rejTop[0] ? st.rejTop[0][0] : '';
    tips.push({ id: 'reject', icon: '🔍', tone: 'warn', title: 'Most rejected rolls', text: `${st.rejects} rolls were rejected — ${n} for “${r}”${m ? `, most of Material ${m}` : ''}. Check that first when you open those rolls.`,
      si: `Rolls ${st.rejects}ක් reject උනා — ${n}ක් “${r}” නිසා${m ? `, වැඩියෙන්ම Material ${m}` : ''}. කරන්න ඕනේ: ඒ rolls open කරනකොට මුලින්ම ඒ දේ check කරන්න.` });
  }
  const peak = st.hours.indexOf(Math.max(...st.hours));
  if (st.total >= 20) {
    const h = (x: number) => `${((x + 11) % 12) + 1}${x < 12 ? ' AM' : ' PM'}`;
    tips.push({ id: 'peak', icon: '🕙', tone: 'info', title: 'Busiest pick hour', text: `${h(peak)}–${h((peak + 1) % 24)} has ${pct(st.hours[peak], st.total)}% of all picks. Upload Korber Inventory and ZROLLMGT before then so no roll is missed.`,
      si: `වැඩියෙන්ම picks වෙන්නේ ${h(peak)}–${h((peak + 1) % 24)} (${pct(st.hours[peak], st.total)}%). කරන්න ඕනේ: ඊට කලින් Korber Inventory සහ ZROLLMGT upload කරන්න, එතකොට roll එකක්වත් මගහැරෙන්නේ නැහැ.` });
  }
  if (st.lateKorber >= 2) tips.push({ id: 'late', icon: '📦', tone: 'warn', title: 'Korber uploaded after picking started', text: `On ${st.lateKorber} of ${st.pickDays} days the first pick was made before that day's Korber Inventory upload. Upload it first — the rolls on the shelf then match.`,
    si: `දවස් ${st.pickDays}න් ${st.lateKorber}ක Korber Inventory upload කලේ picking පටන් ගත්තට පස්සේ. ගැටලුව: shelf එකේ rolls match නොවෙන්න පුළුවන්. කරන්න ඕනේ: මුලින්ම Korber upload කරලා pick කරන්න.` });
  if (st.tallied) tips.push({ id: 'tally', icon: '🧵', tone: 'ok', title: 'Cut roll balances are working for you', text: `${st.tallied} cut roll balance${st.tallied === 1 ? ' was' : 's were'} tallied to other SO lines. Keep “Tally cut roll balances” on when you download the Packing List.`,
    si: `Cut roll balances ${st.tallied}ක් වෙන SO lines වලට tally උනා. Packing List download කරනකොට “Tally cut roll balances” tick එක දාලා තියන්න.` });
  const week = new Date(Date.now() + 5.5 * 3600e3 - 6 * 86400e3).toISOString().slice(0, 10);
  const lead = people.map(([u, x]) => [u, Object.entries(x.days).filter(([d]) => d >= week).reduce((t, [, n]) => t + n, 0)] as const).sort((a, b) => b[1] - a[1])[0];
  if (lead && lead[1] > 0) tips.push({ id: 'lead', icon: '🏆', tone: 'accent', title: 'Top picker this week', text: `${lead[0] === me ? 'You' : lead[0]} — ${lead[1]} lines in the last 7 days.${lead[0] === me ? ' Keep it up!' : ''}`,
    si: `මේ සතියේ වැඩියෙන්ම pick කලේ ${lead[0] === me ? 'ඔයා' : lead[0]} — දවස් 7ට lines ${lead[1]}ක්.${lead[0] === me ? ' දිගටම කරගෙන යන්න!' : ''}`, who: lead[0] });
  return tips;
}
/** One Material's history (last 30 days): for the coach in the pick window. */
function adviceItem(st: Awaited<ReturnType<typeof adviceStats>>, item: string) {
  const m = normId(item);
  const rs = st.rejBy[m] || {};
  const top = Object.entries(rs).sort((a, b) => b[1] - a[1])[0];
  return { lines: st.linesBy[m] ?? 0, short: st.shortBy[m] ?? 0, rejects: Object.values(rs).reduce((t, n) => t + n, 0), reason: top ? top[0] : null };
}
// ---------------------------------------------------------------- D1 meter
/** Counts the rows D1 reads and writes for one request (sent back as x-d1-rows-read / x-d1-rows-written). */
interface Meter { read: number; written: number; queries: number; /** v230: the tables this request wrote rows to */ tables?: Set<string> }
/** the table a write statement changes (INSERT INTO t / UPDATE t / DELETE FROM t / REPLACE INTO t) */
const wTable = (sql: string) => /^\s*(?:WITH[\s\S]*?\)\s*)?(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+["`]?(\w+)/i.exec(sql)?.[1]?.toLowerCase() ?? null;
type Meta = { rows_read?: number; rows_written?: number } | undefined;
const QLOG = { on: false, min: 300 }; // local profiling only (wrangler dev --var QLOG:1)
function meterDb(db: D1Database, m: Meter): D1Database {
  const note = (meta: Meta, sql = '') => { m.queries++; m.read += meta?.rows_read ?? 0; m.written += meta?.rows_written ?? 0;
    if ((meta?.rows_written ?? 0) > 0) (m.tables ??= new Set()).add(wTable(String(sql)) ?? '?');
    if (QLOG.on && (meta?.rows_read ?? 0) >= QLOG.min) console.log('QLOG', meta?.rows_read, String(sql).replace(/\s+/g, ' ').slice(0, 260)); };
  const wrapStmt = (st: D1PreparedStatement, sql = ''): D1PreparedStatement => new Proxy(st, {
    get(t, k) {
      if (k === '__t') return t;
      if (k === '__sql') return sql;
      if (k === 'bind') return (...a: unknown[]) => wrapStmt(t.bind(...a), sql);
      if (k === 'all') return async () => { const r = await t.all(); note(r.meta as Meta, sql); return r; };
      if (k === 'run') return async () => { const r = await t.run(); note(r.meta as Meta, sql); return r; };
      if (k === 'first') return async (col?: string) => { const r = await t.all(); note(r.meta as Meta, sql); const row = (r.results[0] ?? null) as Record<string, unknown> | null; return col ? (row ? row[col] ?? null : null) : row; };
      if (k === 'raw') return async (o?: { columnNames?: boolean }) => { m.queries++; return o?.columnNames ? t.raw({ columnNames: true }) : t.raw(); };
      const v = Reflect.get(t, k); return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  return new Proxy(db, {
    get(t, k) {
      if (k === 'prepare') return (q: string) => wrapStmt(t.prepare(q), q);
      // statements given to batch are proxies: unwrap by re-preparing is not possible, so pass them through (Proxy targets are real statements)
      if (k === 'batch') return async (sts: D1PreparedStatement[]) => { const r = await t.batch(sts.map((x) => (x as unknown as { __t?: D1PreparedStatement }).__t ?? x)); r.forEach((x, i) => note(x.meta as Meta, String((sts[i] as unknown as { __sql?: string }).__sql ?? 'BATCH?'))); return r; };
      const v = Reflect.get(t, k); return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}

// ---------------------------------------------------------------- live data of the day
/**
 * v126: the rows the whole system processed today (every user, both systems): D1 rows read + written and requests, counted
 * per Sri Lanka day (UTC+5:30) — a new day starts at 12:00 midnight, so the count resets then. Each Worker isolate adds up
 * its requests and writes them to the users database at most every 10 s (one small write, not one per request).
 */
const lkDay = (ms = Date.now()) => new Date(ms + 330 * 60000).toISOString().slice(0, 10);
const liveAcc = { day: '', read: 0, written: 0, reqs: 0, last: 0, made: false, ep: new Map<string, { r: number; w: number; q: number }>(), epMade: false };
/** v151: the feature a request belongs to (method + path, ids taken out) — for the Data Manager */
const epOf = (method: string, path: string) => `${method} ${path.replace(/\/\d+(?=\/|$)/g, '/:id').slice(0, 60)}`;
async function liveFlush(db: D1Database) {
  if (!liveAcc.reqs && !liveAcc.read && !liveAcc.written) return;
  const d = liveAcc.day, r = liveAcc.read, w = liveAcc.written, q = liveAcc.reqs;
  const eps = Array.from(liveAcc.ep.entries()); liveAcc.ep = new Map();
  liveAcc.read = 0; liveAcc.written = 0; liveAcc.reqs = 0; liveAcc.last = Date.now();
  try {
    if (eps.length) {
      if (!liveAcc.epMade) { await db.prepare('CREATE TABLE IF NOT EXISTS live_ep (day TEXT NOT NULL, ep TEXT NOT NULL, rows_read INTEGER NOT NULL DEFAULT 0, rows_written INTEGER NOT NULL DEFAULT 0, reqs INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, ep))').run(); liveAcc.epMade = true; }
      await db.batch(eps.map(([ep, x]) => db.prepare('INSERT INTO live_ep (day, ep, rows_read, rows_written, reqs) VALUES (?, ?, ?, ?, ?) ON CONFLICT(day, ep) DO UPDATE SET rows_read = rows_read + excluded.rows_read, rows_written = rows_written + excluded.rows_written, reqs = reqs + excluded.reqs').bind(d, ep, x.r, x.w, x.q)));
      if (Math.random() < 0.02) await db.prepare('DELETE FROM live_ep WHERE day < ?').bind(lkDay(Date.now() - 40 * 86400000)).run();
    }
  } catch { /* only the per-feature split: the day total below still counts */ }
  try {
    if (!liveAcc.made) { await db.prepare('CREATE TABLE IF NOT EXISTS live_day (day TEXT PRIMARY KEY, rows_read INTEGER NOT NULL DEFAULT 0, rows_written INTEGER NOT NULL DEFAULT 0, reqs INTEGER NOT NULL DEFAULT 0, at INTEGER)').run(); liveAcc.made = true; }
    await db.prepare('INSERT INTO live_day (day, rows_read, rows_written, reqs, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET rows_read = rows_read + excluded.rows_read, rows_written = rows_written + excluded.rows_written, reqs = reqs + excluded.reqs, at = excluded.at').bind(d, r, w, q, Date.now()).run();
    if (Math.random() < 0.02) await db.prepare('DELETE FROM live_day WHERE day < ?').bind(lkDay(Date.now() - 40 * 86400000)).run();
  } catch { liveAcc.read += r; liveAcc.written += w; liveAcc.reqs += q; } // tried again with the next requests
}
function liveAdd(db: D1Database | undefined, m: Meter, ctx?: ExecutionContext, ep?: string) {
  if (!db) return;
  if (ep) { const e = liveAcc.ep.get(ep) ?? { r: 0, w: 0, q: 0 }; e.r += m.read; e.w += m.written; e.q++; liveAcc.ep.set(ep, e); }
  const d = lkDay();
  // a new day: what is left of yesterday goes to yesterday, today starts from 0
  if (liveAcc.day && liveAcc.day !== d) { const p = liveFlush(db); if (ctx) ctx.waitUntil(p); }
  liveAcc.day = d; liveAcc.read += m.read; liveAcc.written += m.written; liveAcc.reqs++;
  if (Date.now() - liveAcc.last > 10000) { const p = liveFlush(db); if (ctx) ctx.waitUntil(p); }
}
async function liveToday(db: D1Database) {
  const d = lkDay();
  let row: Row | null = null;
  try { row = await db.prepare('SELECT rows_read, rows_written, reqs FROM live_day WHERE day = ?').bind(d).first<Row>(); } catch { /* no table yet */ }
  const mine = liveAcc.day === d ? liveAcc : { read: 0, written: 0, reqs: 0 };
  const read = Number(row?.rows_read ?? 0) + mine.read, written = Number(row?.rows_written ?? 0) + mine.written;
  return { day: d, read, written, rows: read + written, reqs: Number(row?.reqs ?? 0) + mine.reqs, resets: 'at 12:00 midnight (Sri Lanka time)' };
}

// ---------------------------------------------------------------- v151 Data Manager
/**
 * Keeps the month's D1 rows read inside the plan (25 billion a month by default). It watches the month so far, works out
 * where the month will end at this pace and sets a level for the whole system:
 *   normal  — as now;
 *   saver   — pages wait a little and reload once for a burst of changes, kept results are kept longer (45 min);
 *   strict  — pages reload at most once a minute, kept results 90 min, the signed-in check every 3 min.
 * Pick rules, checks and saves are never changed: a pick is always checked against the database at save time.
 */
type BudgetMode = 'auto' | 'normal' | 'saver' | 'strict';
type Level = 'normal' | 'saver' | 'strict';
const budgetAcc = { at: 0, level: 'normal' as Level, info: null as null | Record<string, unknown> };
async function budgetInfo(db: D1Database) {
  let cfg: { limit?: number; mode?: BudgetMode } = {};
  try { cfg = JSON.parse(String((await db.prepare("SELECT v FROM config WHERE k = 'data_budget'").first<{ v: string }>())?.v ?? '{}')); } catch { /* defaults */ }
  const limit = Number(cfg.limit) > 0 ? Number(cfg.limit) : 25e9;
  const mode: BudgetMode = (['auto', 'normal', 'saver', 'strict'] as const).includes(cfg.mode as BudgetMode) ? cfg.mode as BudgetMode : 'auto';
  const lk = new Date(Date.now() + 330 * 60000);
  const month = lk.toISOString().slice(0, 7);
  const daysIn = new Date(Date.UTC(lk.getUTCFullYear(), lk.getUTCMonth() + 1, 0)).getUTCDate();
  const elapsed = Math.max(0.25, lk.getUTCDate() - 1 + (lk.getUTCHours() * 60 + lk.getUTCMinutes()) / 1440);
  let used = 0, written = 0;
  try {
    const r = await db.prepare('SELECT COALESCE(SUM(rows_read), 0) r, COALESCE(SUM(rows_written), 0) w FROM live_day WHERE day >= ? AND day <= ?').bind(month + '-01', month + '-31').first<{ r: number; w: number }>();
    used = Number(r?.r ?? 0); written = Number(r?.w ?? 0);
  } catch { /* no table yet */ }
  if (liveAcc.day.startsWith(month)) { used += liveAcc.read; written += liveAcc.written; }
  const projected = Math.round((used / elapsed) * daysIn);
  const pct = projected / limit;
  const auto: Level = used >= limit || pct > 1.15 ? 'strict' : pct > 0.9 ? 'saver' : 'normal';
  const level: Level = mode === 'auto' ? auto : mode;
  const daily = Math.max(0, (limit - used) / Math.max(0.5, daysIn - elapsed));
  return { month, limit, mode, level, auto, used, written, projected, pct, daysIn, elapsed: Math.round(elapsed * 10) / 10, dailyLeft: Math.round(daily) };
}
/** the level for this isolate: worked out again at most every 5 minutes (one small read) */
async function budgetLevel(db: D1Database | undefined): Promise<Level> {
  if (!db) return 'normal';
  if (Date.now() - budgetAcc.at < 5 * 60e3) return budgetAcc.level;
  budgetAcc.at = Date.now();
  try { const b = await budgetInfo(db); budgetAcc.level = b.level; budgetAcc.info = b; } catch { /* keep the last */ }
  return budgetAcc.level;
}
/** how long a kept result may live at this level (it is still dropped at once by a change it reads) */
const keepMs = () => (budgetAcc.level === 'strict' ? 90 : budgetAcc.level === 'saver' ? 45 : 15) * 60e3;

// ---------------------------------------------------------------- router

export default {
  /** v231: a Cron Trigger (optional — Cloudflare → Worker → Settings → Triggers) runs "keep the last 30 days" for both systems */
  async scheduled(_ev: unknown, env: Env, ctx: ExecutionContext) {
    for (const div of ['active', 'kreeda'] as Div[]) {
      const db = div === 'kreeda' ? env.DB_KREEDA : env.DB;
      if (!db) continue;
      const e2: Env = { ...env, MAIN: env.DB, DIV: div, DB: db };
      ctx.waitUntil((async () => { if ((await getSettings(e2)).historyKeep) await purgeRun(e2, 'auto (cron)', 25e3); })().catch((e) => console.error('history keep', e)));
    }
  },
  async fetch(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const meter: Meter = { read: 0, written: 0, queries: 0 };
    const rawDb = env.DB; // the users database, not metered: the day's live data is kept there
    QLOG.on = String((env as unknown as { QLOG?: string }).QLOG ?? '') === '1';
    if (rawDb && Date.now() - budgetAcc.at >= 5 * 60e3) { try { await budgetLevel(rawDb); } catch { /* normal */ } }
    if (env.DB) env = { ...env, DB: meterDb(env.DB, meter) };
    const cors = corsHeaders(env, req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    // v283: a request body must be a JSON object — `null`, a number, a string or an array is "not valid" (400), never a crash
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const orig = req;
      req = new Proxy(orig, {
        get(t, k) {
          if (k === 'json') return async () => { const v: unknown = await t.json(); if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new SyntaxError('The request JSON must be an object'); return v; };
          const x = Reflect.get(t, k, t);
          return typeof x === 'function' ? (x as (...a: unknown[]) => unknown).bind(t) : x;
        },
      });
    }
    let heavyRelease: (() => void) | null = null;
    let ck: string | null = null, cw = '';
    const fly = { mine: false };

    try {
      const p = url.pathname.replace(/\/+$/, '');
      if (p !== '/api/health' && !env.DB) throw new HttpError(500, 'The D1 database is not bound to the Worker as DB (Settings → Bindings).');
      // which system: MAS Active (DB) or MAS Kreeda (DB_KREEDA); users and logins always come from DB
      {
        const div: Div = String(req.headers.get('X-Div') || url.searchParams.get('div') || 'active').toLowerCase() === 'kreeda' ? 'kreeda' : 'active';
        if (div === 'kreeda' && p !== '/api/health' && p !== '/api/auth/login') {
          if (!env.DB_KREEDA) throw new HttpError(503, 'MAS Kreeda is not set up yet: create a D1 database and bind it to the Worker as DB_KREEDA (Settings → Bindings).');
        }
        // a signed-in user may open only the systems they have access to
        const h = req.headers.get('Authorization') || '';
        const tok = h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('token');
        const s0 = tok && p !== '/api/health' && p !== '/api/auth/login' ? await verifyToken(env, tok) : null;
        if (s0 && !(await userDivs(env, s0.u, s0.role)).includes(div)) throw new HttpError(403, `${s0.u} has no access to ${DIV_NAME[div]}. Ask the admin, or switch to ${DIV_NAME[div === 'active' ? 'kreeda' : 'active']}.`);
        // v167: down for maintenance — only the Admin and the maintenance password's sign-ins get through
        if (p !== '/api/health' && p !== '/api/auth/login' && p !== '/api/maint' && p !== '/api/changes') {
          const m = await maintOf(rawDb);
          if (m && !(s0 && (s0.role === 'admin' || s0.mp === m.id))) {
            if (p === '/api/live') return new Response('Down for maintenance', { status: 423, headers: cors });
            return new Response(JSON.stringify({ error: `System down for maintenance: ${m.msg}`, maintenance: maintPublic(m) }), { status: 423, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors } });
          }
        }
        env = { ...env, MAIN: env.DB, DIV: div, DB: div === 'kreeda' && env.DB_KREEDA ? meterDb(env.DB_KREEDA, meter) : env.DB };
        // v158: the Korber Inventory for all Picks expires 24 hours after its upload (checked at most every 30 s per system)
        if (p !== '/api/health' && p !== '/api/auth/login' && env.DB) { try { await allKorberAt(env); } catch { /* checked next time */ } }
      }
      // "has anything changed?" — one row, answered before anything else so it stays cheap
      if (p === '/api/changes') {
        let rev: string | null = null;
        try { rev = (await env.DB.prepare("SELECT v FROM config WHERE k = 'rev'").first<{ v: string }>())?.v ?? null; } catch { /* no config yet */ }
        return new Response(JSON.stringify({ rev, realtime: !!env.HUB }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors } });
      }
      if (p !== '/api/health' && p !== '/api/live') await ensureSchema(env);

      // WebSocket for live updates (token in the query string, browsers can't set headers on WebSockets)
      if (p === '/api/live') {
        const s = await verifyToken(env, url.searchParams.get('token'));
        if (!s) return new Response('Please sign in', { status: 401 });
        if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
        if (!env.HUB) return new Response('Realtime hub not configured', { status: 503 });
        const stub = env.HUB.get(env.HUB.idFromName(hubName(env)));
        return stub.fetch(`https://hub/connect?u=${encodeURIComponent(s.u)}`, req);
      }

      // v230: the same read for many users at once — worked out once, kept while nothing changed (see RCACHE_GET)
      let served: Response | null = null;
      if (req.method === 'GET' && RCACHE_GET.has(p)) {
        const hh = req.headers.get('Authorization') || '';
        const s = await verifyToken(env, hh.startsWith('Bearer ') ? hh.slice(7) : url.searchParams.get('token'));
        if (s) {
          const q = Array.from(url.searchParams.entries()).filter(([k]) => k !== 'token' && k !== '_').sort((a, b) => (a[0] + a[1] < b[0] + b[1] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
          ck = `${env.DIV || 'active'}|${s.role === 'editor' && s.app !== 'portal' ? 'u:' + s.u : s.role === 'editor' ? 'all' : 'all:' + (s.role === 'viewer' ? 'v' : 'x')}|${p}?${q}`;
          cw = await wrevOf(env.DB);
          const hit = rcache.get(ck);
          if (hit && hit.w === cw && Date.now() - hit.at < RCACHE_MS) served = new Response(hit.body, { headers: { 'Content-Type': 'application/json', 'X-Cache': 'hit' } });
          else {
            // the same answer is being worked out for another user right now: wait for it (own timer, at most 12 s)
            const until = Date.now() + 12e3;
            while (!served && rflight.has(ck) && Date.now() - (rflight.get(ck) as number) < 30e3 && Date.now() < until) {
              await nap(30 + Math.random() * 20);
              const k = rcache.get(ck);
              if (k && k.w === cw) served = new Response(k.body, { headers: { 'Content-Type': 'application/json', 'X-Cache': 'shared' } });
            }
            if (!served && !rflight.has(ck)) { rflight.set(ck, Date.now()); fly.mine = true; }
          }
        }
      }
      // v177: the big dashboard reads wait their turn (a few at a time in this Worker) so D1 is not flooded at once
      if (!served && req.method === 'GET' && HEAVY_GET.has(p)) heavyRelease = await heavyGate();

      let res: Response;
      if (served) res = served;
      else if (p === '/api/health') {
        let db = 'missing';
        let users = 0;
        if (env.DB) { try { users = (await udb(env).prepare('SELECT COUNT(*) n FROM users').first<{ n: number }>())?.n ?? 0; db = 'ok'; } catch { db = 'no tables (run schema.sql)'; } }
        // v225 (API 144): whether the monthly theme is on — the sign-in pages show it before anyone signs in (look only)
        let season = false, seasonPick = 'auto';
        if (db === 'ok') { try { const st = await getSettings(env); season = st.seasonTheme === true; seasonPick = st.seasonPick || 'auto'; } catch { /* look only */ } }
        res = json({ season, seasonPick, ok: db === 'ok', db, users, kreeda: env.DB_KREEDA ? 'bound' : 'not bound', setup: db !== 'ok' ? 'fix db first' : users === 0 ? 'ready: the first sign-in creates the admin account' : 'done', realtime: env.HUB ? 'on' : 'off (polling)', version: API_VERSION, at: now() });
      }
      else if (p === '/api/auth/login' && req.method === 'POST') res = await handleLogin(env, req);
      else if (p === '/api/maint') res = await handleMaint(env, req);
      else if (p === '/api/me') { const s = await requireUser(env, req); res = json({ user: { username: s.u, role: s.role, plant: await userPlant(env, s.u), divs: await userDivs(env, s.u, s.role) }, div: env.DIV, kreeda: !!env.DB_KREEDA }); }
      else if (p === '/api/plan' || p.startsWith('/api/plan/')) res = await handlePlanLine(env, req, p.split('/')[3] || '');
      else if (p === '/api/dispatch') res = await handleDispatch(env, req);
      else if (p.startsWith('/api/pick')) res = await handlePick(env, req, p);
      else if (p === '/api/admin/clear' && req.method === 'POST') res = await handleClearDb(env, req);
      else if (p.startsWith('/api/dispatch/assign')) res = await handleAssign(env, req, p.split('/')[4] || '');
      else if (p === '/api/release') res = await handleRelease(env, req);
      else if (p === '/api/plants') res = await handlePlants(env, req);
      else if (p === '/api/settings') {
        // system settings: everyone signed in reads them, only the admin changes them
        if (req.method === 'GET') { await requireUser(env, req); res = json({ settings: await getSettings(env) }); }
        else {
          const s = await requireUser(env, req, 'admin');
          const b = (await req.json()) as Partial<Settings>;
          const cur = await getSettings(env);
          const next: Settings = {
            fullRollPct: Math.max(0, Math.min(100, Number(b.fullRollPct ?? cur.fullRollPct) || 0)),
            defaultPickKind: b.defaultPickKind === 'offsite' ? 'offsite' : b.defaultPickKind === 'normal' ? 'normal' : cur.defaultPickKind,
            allowOffsite: b.allowOffsite === undefined ? cur.allowOffsite : !!b.allowOffsite,
            allowNormalShort: b.allowNormalShort === undefined ? cur.allowNormalShort : !!b.allowNormalShort,
            allowNormalFull: b.allowNormalFull === undefined ? cur.allowNormalFull : !!b.allowNormalFull,
            deriveFromZmmbe: b.deriveFromZmmbe === undefined ? cur.deriveFromZmmbe : !!b.deriveFromZmmbe,
            pfcSlocs: b.pfcSlocs === undefined ? cur.pfcSlocs : slocList(b.pfcSlocs, cur.pfcSlocs),
            plantSlocs: b.plantSlocs === undefined ? cur.plantSlocs : slocList(b.plantSlocs, cur.plantSlocs),
            soliPerHour: b.soliPerHour === undefined ? cur.soliPerHour : Math.max(1, Math.min(1000, Number(b.soliPerHour) || cur.soliPerHour)),
            lateGraceMin: b.lateGraceMin === undefined ? cur.lateGraceMin : Math.max(0, Math.min(600, Number(b.lateGraceMin) || 0)),
            defaultTarget: b.defaultTarget === undefined ? cur.defaultTarget : String(b.defaultTarget).trim().slice(0, 20),
            zmmbePlants: b.zmmbePlants === undefined ? cur.zmmbePlants : plantPairs(b.zmmbePlants),
            rollGate: b.rollGate === undefined ? cur.rollGate : !!b.rollGate,
            zrollAvail: b.zrollAvail === undefined ? cur.zrollAvail : !!b.zrollAvail,
            pickBin: b.pickBin === undefined ? cur.pickBin : (String(b.pickBin).trim().toUpperCase().slice(0, 30) || 'EXPO-FIX'),
            pickBinMode: b.pickBinMode === undefined ? (cur.pickBinMode ?? 'only') : (b.pickBinMode === 'except' ? 'except' : 'only'),
            pickBinExcept: b.pickBinExcept === undefined ? (cur.pickBinExcept ?? 'FIXED') : String(b.pickBinExcept).toUpperCase().split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean).slice(0, 20).join(', '),
            zrollNeedsZinsr: b.zrollNeedsZinsr === undefined ? cur.zrollNeedsZinsr !== false : !!b.zrollNeedsZinsr,
            seasonTheme: b.seasonTheme === undefined ? cur.seasonTheme === true : !!b.seasonTheme,
            historyKeep: b.historyKeep === undefined ? cur.historyKeep === true : !!b.historyKeep,
            seasonPick: b.seasonPick === undefined ? (cur.seasonPick || 'auto') : (/^(auto|pongal|nation|medin|avurudu|vesak|poson|esala|perahera|tea|vap|deepavali|christmas)$/.test(String(b.seasonPick)) ? String(b.seasonPick) : 'auto'),
            blockLocs: b.blockLocs === undefined ? (cur.blockLocs || []) : blockLocList(b.blockLocs),
            manualBlock: b.manualBlock === undefined ? cur.manualBlock : (() => {
              const m = b.manualBlock as Partial<NonNullable<Settings['manualBlock']>>;
              const until = m?.until && !Number.isNaN(Date.parse(String(m.until))) ? new Date(String(m.until)).toISOString() : null;
              const changed = !!m?.on !== !!cur.manualBlock?.on || until !== (cur.manualBlock?.until ?? null);
              return { on: !!m?.on, until, msg: String(m?.msg ?? '').trim().slice(0, 200), boss: m?.boss !== false,
                by: changed ? s.u : (cur.manualBlock?.by ?? s.u), at: changed ? now() : (cur.manualBlock?.at ?? now()) };
            })(),
          };
          await env.DB.batch([
            env.DB.prepare("INSERT INTO config (k, v) VALUES ('settings', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(next)),
            env.DB.prepare('INSERT INTO activity (at, username, action, detail) VALUES (?,?,?,?)').bind(now(), s.u, 'settings', `System settings: ${JSON.stringify(next)}`),
          ]);
          await broadcast(env, { type: 'data', src: 'settings', by: s.u, rows: 0 });
          res = json({ ok: true, settings: next });
        }
      }
      else if (p === '/api/admin/plans') res = await handleAdminPlans(env, req);
      else if (p === '/api/owners') {
        // who has a plan or picks: for the admin's / viewer's "Data of" choice
        const s = await requireUser(env, req);
        if (s.role === 'editor') res = json({ owners: [s.u] });
        else {
          const r = await env.DB.prepare('SELECT owner u FROM plan WHERE owner IS NOT NULL UNION SELECT by_user FROM pick_req').all<{ u: string }>();
          // the users of this system (Admin / Head have both)
          const us = (await udb(env).prepare("SELECT username u, role, divs FROM users WHERE role <> 'viewer'").all<{ u: string; role: Role; divs: string | null }>()).results
            .filter((x) => x.role === 'admin' || x.role === 'head' || parseDivs(x.divs).includes(env.DIV || 'active')).map((x) => x.u);
          res = json({ owners: Array.from(new Set([...r.results.map((x) => x.u), ...us].filter(Boolean))).sort() });
        }
      }
      else if (p === '/api/plants/received') res = await handleReceived(env, req);
      else if (p === '/api/pullplan' && req.method === 'GET') res = await handlePullPlan(env, req);
      else if (p === '/api/rounds') res = await handleRounds(env, req);
      else if (p === '/api/notify' || p === '/api/notify/read') res = await handleNotify(env, req, p);
      else if (p === '/api/history-keep') res = await handleHistoryKeep(env, req);
      else if (p === '/api/inbox' || p.startsWith('/api/inbox/')) res = await handleInbox(env, req, p, ctx);
      else if (p === '/api/sending' || p.startsWith('/api/sending/')) res = await handleSending(env, req, p);
      else if (p.startsWith('/api/ai/')) res = await handleAi(env, req, p);
      else if (p === '/api/so-history') res = await handleSoHistory(env, req);
      else if (p.startsWith('/api/learn/')) res = await handleLearn(env, req, p);
      else if (p === '/api/repick') res = await handleRepick(env, req);
      else if (p === '/api/used') res = await handleUsed(env, req);
      else if (p === '/api/remark-report') res = await handleRemarkReport(env, req);
      else if (p === '/api/apikeys') res = await handleApiKeys(env, req);
      else if (p === '/api/ext/v1' || p.startsWith('/api/ext/v1/')) res = await handleExt(env, req, p);
      // the Plant + SO Plant pairs in the ZMMBE uploads (for Settings → ZMMBE plants)
      else if (p === '/api/follow') res = await handleFollow(env, req);
      else if (p === '/api/zroll' && req.method === 'GET') res = await handleZroll(env, req);
      else if (p === '/api/storemap' && req.method === 'GET') res = await handleStoreMap(env, req);
      else if (p === '/api/plan-report' && req.method === 'GET') res = await handlePlanReport(env, req);
      else if (p === '/api/plan-check' && req.method === 'POST') res = await handlePlanCheck(env, req);
      else if (p === '/api/plan-diagnose' && req.method === 'POST') res = await handlePlanDiagnose(env, req);
      else if (p === '/api/week-plants' && req.method === 'GET') {
        // the plants of a week plan: lines, QTY and which reports each has uploaded for that week + plant
        await requireUser(env, req);
        const w = String(new URL(req.url).searchParams.get('week') || '');
        if (!/^\d{4}-W\d{2}$/.test(w)) throw new HttpError(400, 'Choose a week.');
        const ps = (await env.DB.prepare("SELECT upper(replace(trim(COALESCE(plant, '')), ' ', '')) plant, COUNT(*) lines, ROUND(SUM(qty), 3) qty FROM plan WHERE week = ? AND plan_type = 'week' GROUP BY 1 ORDER BY 1").bind(w).all<Row>()).results;
        const out: Row[] = [];
        for (const x of ps) {
          const r0 = weekPlantRid(w, x.plant);
          out.push({ ...x, rid: r0, reports: (await env.DB.prepare('SELECT src, MAX(uploaded_at) at FROM uploads WHERE rid = ? GROUP BY src').bind(r0).all<Row>()).results });
        }
        res = json({ week: w, plants: out });
      }
      else if (p === '/api/zmmbe-pairs' && req.method === 'GET') {
        await requireUser(env, req, 'admin');
        // by SO Plant only (the ZMMBE Plant is not set up any more)
        const inStock = (await env.DB.prepare("SELECT '*' plant, upper(COALESCE(so_plant, '')) soPlant, COUNT(*) n, ROUND(SUM(ur), 3) ur FROM stock WHERE src = 'zmmbe' GROUP BY 2 ORDER BY ur DESC").all<Row>()).results;
        // + the pairs left out at the last ZMMBE uploads (not set up here, so not in the stock)
        let out: { plant: string; soPlant: string; rows: number; ur: number }[] = [];
        try { out = JSON.parse(String((await env.DB.prepare("SELECT v FROM config WHERE k = 'zmmbe_left_out'").first<{ v: string }>())?.v ?? '[]')); } catch { /* none */ }
        const lo = new Map<string, { plant: string; soPlant: string; n: number; ur: number; leftOut: boolean }>();
        for (const o of out) {
          if (inStock.some((x) => x.soPlant === o.soPlant)) continue;
          const m = lo.get(o.soPlant) || { plant: '*', soPlant: o.soPlant, n: 0, ur: 0, leftOut: true };
          m.n += Number(o.rows) || 0; m.ur = r3(m.ur + (Number(o.ur) || 0)); lo.set(o.soPlant, m);
        }
        const extra = Array.from(lo.values());
        res = json({ pairs: [...inStock, ...extra] });
      }
      else if (p === '/api/days') res = await handleDays(env, req);
      else if (p === '/api/backup' || p.startsWith('/api/backup/') || p.startsWith('/api/restore/')) res = await handleBackup(env, req, p);
      else if (p === '/api/upload' && req.method === 'POST') res = await handleUpload(env, req);
      else if (p === '/api/files' || p.startsWith('/api/files/')) res = await handleFiles(env, req, p);
      else if (p === '/api/status' && req.method === 'PATCH') res = await handleStatus(env, req);
      else if (p === '/api/activity') {
        await requireUser(env, req);
        const only = url.searchParams.get('action');
        const r = only
          ? await env.DB.prepare('SELECT at, username, action, detail FROM activity WHERE action = ? ORDER BY id DESC LIMIT 30').bind(only).all()
          : await env.DB.prepare('SELECT at, username, action, detail FROM activity ORDER BY id DESC LIMIT 60').all();
        res = json({ activity: r.results });
      } else if (p === '/api/profile' || p.startsWith('/api/profile/') || p === '/api/people' || p === '/api/chat' || p.startsWith('/api/chat/') || p.startsWith('/api/mail/')) res = await handleSocial(env, req, p, url);
      else if (p.startsWith('/api/call/')) res = await handleCall(env, req, p, url);
      else if (p.startsWith('/api/users')) res = await handleUsers(env, req, p);
      else if (p.startsWith('/api/data/') && req.method === 'DELETE') res = await handleClear(env, req, p.split('/').pop() || '');
      else if (p === '/api/usage') {
        // v151 Data Manager: the month's D1 use against the plan, by day and by feature; POST {limit, mode} (admin)
        const s = await requireUser(env, req);
        if (!isBoss(s)) throw new HttpError(403, 'Only Admin or Head can see the Data Manager.');
        const U = rawDb!;
        if (req.method === 'POST') {
          if (s.role !== 'admin') throw new HttpError(403, 'Only the Admin can change the data plan.');
          const b = (await req.json()) as { limit?: number; mode?: string };
          const limit = Math.min(1e13, Math.max(1e8, Number(b.limit) || 25e9));
          const mode = ['auto', 'normal', 'saver', 'strict'].includes(String(b.mode)) ? String(b.mode) : 'auto';
          await U.prepare("INSERT INTO config (k, v) VALUES ('data_budget', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify({ limit, mode })).run();
          budgetAcc.at = 0;
        }
        await liveFlush(U);
        const info = await budgetInfo(U);
        budgetAcc.at = Date.now(); budgetAcc.level = info.level; budgetAcc.info = info;
        const since = lkDay(Date.now() - 29 * 86400000), since7 = lkDay(Date.now() - 6 * 86400000);
        let days: Row[] = [], eps: Row[] = [];
        try { days = (await U.prepare('SELECT day, rows_read r, rows_written w, reqs q FROM live_day WHERE day >= ? ORDER BY day').bind(since).all<Row>()).results; } catch { /* */ }
        try { eps = (await U.prepare('SELECT ep, SUM(rows_read) r, SUM(rows_written) w, SUM(reqs) q FROM live_ep WHERE day >= ? GROUP BY ep ORDER BY r DESC LIMIT 25').bind(since7).all<Row>()).results; } catch { /* */ }
        res = json({ ...info, days, eps, since7 });
      }
      else if (p === '/api/advice' && req.method === 'GET') {
        const s = await requireUser(env, req);
        const url0 = new URL(req.url);
        const st = await revCached(env, 'adv|' + (env.DIV || 'active') + '|' + colomboDay(), [], () => adviceStats(env)); // a new day: worked out again
        const it = url0.searchParams.get('item');
        res = json({ tips: it ? [] : adviceFor(st, s.u), learned: { since: st.since, picks: st.total, users: Object.keys(st.users).length }, ...(it ? { item: adviceItem(st, it) } : {}) });
      }
      else if (p === '/api/online') {
        // v126: who is signed in now — each open tab says "I am here" every minute (POST); a tab not heard from for 2.5
        // minutes is not counted; signing out removes the tab (DELETE). Kept in the users database (both systems).
        const s = await requireUser(env, req);
        const U = udb(env);
        await U.prepare('CREATE TABLE IF NOT EXISTS presence (tab TEXT PRIMARY KEY, username TEXT NOT NULL, div TEXT, at INTEGER NOT NULL)').run();
        const b = req.method === 'GET' ? {} : ((await req.json().catch(() => ({}))) as { tab?: string });
        const tab = String(b.tab ?? '').replace(/[^\w-]/g, '').slice(0, 40);
        const nowMs = Date.now();
        if (req.method === 'POST' && tab) await U.prepare('INSERT INTO presence (tab, username, div, at) VALUES (?, ?, ?, ?) ON CONFLICT(tab) DO UPDATE SET username = excluded.username, div = excluded.div, at = excluded.at').bind(tab, s.u, String(env.DIV ?? 'active'), nowMs).run();
        if (req.method === 'DELETE' && tab) await U.prepare('DELETE FROM presence WHERE tab = ?').bind(tab).run();
        if (Math.random() < 0.05) await U.prepare('DELETE FROM presence WHERE at < ?').bind(nowMs - 86400000).run();
        const rows = (await U.prepare('SELECT username, COUNT(*) tabs, MAX(at) at FROM presence WHERE at >= ? GROUP BY username ORDER BY username').bind(nowMs - 150000).all<Row>()).results;
        res = json({ online: rows.map((r) => String(r.username)), users: rows.map((r) => ({ username: r.username, tabs: Number(r.tabs), at: new Date(Number(r.at)).toISOString() })), n: rows.length, today: rawDb ? await liveToday(rawDb) : null, budget: { level: budgetAcc.level, pct: budgetAcc.info ? Number(budgetAcc.info.pct) : null } });
      } else throw new HttpError(404, 'Not found.');

      // v230: keep this answer for the next users (only a plain 200 that changed no data)
      if (ck && fly.mine) {
        if (res.status === 200 && !wroteData(meter, req.method)) {
          const body = await res.clone().text();
          rcache.delete(ck); rcache.set(ck, { w: cw, at: Date.now(), body });
          while (rcache.size > RCACHE_MAX) rcache.delete(rcache.keys().next().value as string);
        }
        fly.mine = false; rflight.delete(ck);
      }
      const h = new Headers(res.headers);
      Object.entries(cors).forEach(([k, v]) => h.set(k, v));
      h.set('x-d1-rows-read', String(meter.read)); h.set('x-d1-rows-written', String(meter.written)); h.set('x-d1-queries', String(meter.queries));
      if (meter.tables?.size) h.set('x-d1-wtables', Array.from(meter.tables).join(','));
      liveAdd(rawDb, meter, ctx, epOf(req.method, p));
      // v231: keep the last 30 days — once a day, after this answer has gone (nobody waits), when the Admin turned it on
      if (ctx && env.DB && p !== '/api/health' && p !== '/api/auth/login' && p !== '/api/history-keep') {
        const e2 = env;
        ctx.waitUntil((async () => { if (await purgeDue(e2)) await purgeRun(e2, 'auto'); })().catch((e) => console.error('history keep', e)));
      }
      return new Response(res.body, { status: res.status, headers: h });
    } catch (e) {
      let status = e instanceof HttpError ? e.status : 500;
      let message = e instanceof Error ? e.message : 'Unexpected error.';
      // v177: D1 busy for a moment (overloaded / queued too long / reset): 503 — the website waits a little and asks again
      if (status === 500 && D1_BUSY.test(message)) { status = 503; message = 'The database is busy for a moment — please try again.'; }
      // v259: a request body that is not JSON is the caller's mistake (400), not a server error
      if (status === 500 && e instanceof SyntaxError && req.method !== 'GET' && /JSON/.test(message)) { status = 400; message = 'The request data is not valid (not JSON).'; }
      if (status === 500) console.error(e);
      return new Response(JSON.stringify({ error: message, ...(status === 503 ? { busy: true } : {}) }), { status, headers: { 'Content-Type': 'application/json', ...(status === 503 ? { 'Retry-After': '2' } : {}), ...cors } });
    } finally {
      heavyRelease?.();
      if (fly.mine && ck) { fly.mine = false; rflight.delete(ck); }
      // v230: real data changed — kept answers are not used any more (this system; and the other one too for users / logins)
      if (wroteData(meter, req.method) && env.DB) {
        try {
          await bumpWrev(env.DB);
          if (meter.tables?.has('users') && env.MAIN && env.MAIN !== env.DB) await bumpWrev(env.MAIN);
        } catch { /* the 20 s limit still holds */ }
      }
    }
  },
};

// ---------------------------------------------------------------- realtime hub

/** One instance ("main") holds every dashboard's WebSocket and fans messages out to all of them. */
export class LiveHub {
  constructor(private state: DurableObjectState) {}

  private online() {
    const users = this.state.getWebSockets().map((ws) => (ws.deserializeAttachment() as { u: string } | null)?.u).filter(Boolean) as string[];
    return Array.from(new Set(users)).sort();
  }
  private send(msg: Record<string, unknown>) {
    const data = JSON.stringify(msg);
    for (const ws of this.state.getWebSockets()) { try { ws.send(data); } catch { /* closed */ } }
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/connect') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.serializeAttachment({ u: url.searchParams.get('u') || '?' });
      this.state.acceptWebSocket(server); // hibernation API: idle sockets cost nothing
      server.send(JSON.stringify({ type: 'hello', online: this.online(), at: new Date().toISOString() }));
      this.send({ type: 'presence', online: this.online() });
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === '/broadcast') {
      this.send((await req.json()) as Record<string, unknown>);
      return new Response('ok');
    }
    if (url.pathname === '/online') return json({ online: this.online() });
    return new Response('Not found', { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (message === 'ping') ws.send('pong');
  }
  async webSocketClose(ws: WebSocket) {
    try { ws.close(); } catch { /* already closed */ }
    this.send({ type: 'presence', online: this.online() });
  }
}
