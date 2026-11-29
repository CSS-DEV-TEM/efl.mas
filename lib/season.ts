/**
 * v224: the monthly Sri Lanka theme — each month of the year has its own colours, a small greeting chip in the top bar and a
 * faint motif. Turned on / off for everyone by the admin (Settings → Look → Monthly Sri Lanka theme: `seasonTheme`).
 * Only the look changes (accent colours, the button gradient, the background glow); no figure, rule or page changes.
 * The colours of each month are in app/globals.css (html[data-season="…"]).
 */
/** how the motifs move: rise (lanterns, sparks), fall (petals, leaves, snow), glow (lamps flicker in place), walk (elephants along the bottom) */
export type Motion = 'rise' | 'fall' | 'glow' | 'walk';
export interface Season { id: string; month: number; name: string; si: string; greet: string; mark: string; motifs: string[]; motion: Motion }

export const SEASONS: Season[] = [
  { id: 'pongal', month: 1, name: 'Thai Pongal · Duruthu', si: 'දුරුතු', greet: 'Happy Thai Pongal — harvest gold and sugarcane green', mark: '🌾', motifs: ['🌾', '☀️', '🌾', '🍚'], motion: 'fall' },
  { id: 'nation', month: 2, name: 'Independence Day', si: 'නිදහස් දිනය', greet: 'Independence Day, 4 February — maroon, gold and green of the flag', mark: '🦁', motifs: ['🦁', '✨', '🪷', '✨'], motion: 'rise' },
  { id: 'medin', month: 3, name: 'Medin · Na blossoms', si: 'මැදින්', greet: 'Medin Poya — the red young leaves of the Na tree', mark: '🌸', motifs: ['🌸', '🍃', '🌸', '🌺'], motion: 'fall' },
  { id: 'avurudu', month: 4, name: 'Aluth Avurudu', si: 'අලුත් අවුරුද්ද', greet: 'Subha Aluth Avuruddak Wewa! · Iniya Puthandu Nalvazhthukkal', mark: '🌞', motifs: ['🌺', '🌞', '🪔', '🥥'], motion: 'fall' },
  { id: 'vesak', month: 5, name: 'Vesak', si: 'වෙසක්', greet: 'Vesak — lanterns in the night', mark: '🏮', motifs: ['🏮', '✨', '🏮', '🏮'], motion: 'rise' },
  { id: 'poson', month: 6, name: 'Poson', si: 'පොසොන්', greet: 'Poson Poya — Mihintale, white and saffron', mark: '🪷', motifs: ['🪷', '🤍', '✨', '🪷'], motion: 'rise' },
  { id: 'esala', month: 7, name: 'Esala', si: 'ඇසළ', greet: 'Esala Poya — torches and drums', mark: '🔥', motifs: ['🔥', '✨', '🥁', '🔥'], motion: 'rise' },
  { id: 'perahera', month: 8, name: 'Kandy Esala Perahera', si: 'පෙරහැර', greet: 'Kandy Esala Perahera — royal purple and gold', mark: '🐘', motifs: ['🐘', '🐘', '✨', '🔥'], motion: 'walk' },
  { id: 'tea', month: 9, name: 'Binara · Tea country', si: 'බිනර', greet: 'Binara Poya — the green of the hill country', mark: '🍃', motifs: ['🍃', '🌿', '🍃', '🍂'], motion: 'fall' },
  { id: 'vap', month: 10, name: 'Vap · Kathina', si: 'වප්', greet: 'Vap Poya — the saffron of the Kathina season', mark: '🧡', motifs: ['🍂', '🧡', '🍂', '✨'], motion: 'fall' },
  { id: 'deepavali', month: 11, name: 'Deepavali · Il', si: 'දීපාවලී', greet: 'Happy Deepavali — oil lamps, magenta and gold', mark: '🪔', motifs: ['🪔', '✨', '🪔', '🪔'], motion: 'glow' },
  { id: 'christmas', month: 12, name: 'Christmas · Unduvap', si: 'නත්තල්', greet: 'Merry Christmas — Colombo lights in red, green and gold', mark: '🎄', motifs: ['❄️', '⭐', '❄️', '✨'], motion: 'fall' },
];

const PICK_KEY = 'mas-season-pick';
/** v226: the theme chosen in Settings — 'auto' (the month's) or one theme kept all year */
let picked = 'auto';
try { if (typeof localStorage !== 'undefined') picked = localStorage.getItem(PICK_KEY) || 'auto'; } catch { /* only a convenience */ }
export const seasonPicked = () => picked;
/** the theme of a month (1–12); with no month: the theme chosen by hand, else today's month (Sri Lanka time) */
export function seasonOf(month?: number): Season {
  if (!month && picked !== 'auto') { const f = SEASONS.find((s) => s.id === picked); if (f) return f; }
  const m = month ?? Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Colombo', month: 'numeric' }).format(new Date()));
  return SEASONS.find((s) => s.month === m) ?? SEASONS[0];
}

const KEY = 'mas-season';
/** the last setting seen on this device (so the sign-in page and the public dashboard show it too) */
export function seasonCached(): boolean { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } }
/** put the theme on the page (or take it off); `preview` = a month shown only for a look, nothing saved */
export function applySeason(on: boolean, preview?: number, pick?: string) {
  if (typeof document === 'undefined') return;
  if (pick !== undefined) { picked = SEASONS.some((x) => x.id === pick) ? pick : 'auto'; try { localStorage.setItem(PICK_KEY, picked); } catch { /* only a convenience */ } }
  const el = document.documentElement;
  if (on || preview) el.dataset.season = seasonOf(preview).id; else delete el.dataset.season;
  if (!preview) { try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* only a convenience */ } }
  window.dispatchEvent(new CustomEvent('mas-season', { detail: { on: on || !!preview, preview } }));
}
