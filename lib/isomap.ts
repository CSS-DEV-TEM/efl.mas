/**
 * v284: the store map on the Dashboard — a 2.5D (isometric) drawing of the store built from the ZROLLMGT StorageBins.
 * This file only draws (SVG strings) and lays out; StoreMap.tsx does the data, the camera and the clicks.
 * Read only: nothing here changes a pick or the matching.
 */

export interface MapBin { bin: string; n: number; qty: number; mats: number; tn: number; nonur: number; ok: boolean }
export interface MapPicked { bin: string; n: number; qty: number }

export const S = 34;
const C = 0.8660254;
export const P = (x: number, y: number, z = 0): [number, number] => [(x - y) * C * S, (x + y) * 0.5 * S - z * S];
const f = (n: number) => Math.round(n * 10) / 10;
const pts = (a: [number, number][]) => 'M' + a.map((p) => f(p[0]) + ',' + f(p[1])).join('L') + 'Z';
export const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
const box = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, c: string) =>
  `<path class="${c}-y" d="${pts([P(x0, y1, z0), P(x1, y1, z0), P(x1, y1, z1), P(x0, y1, z1)])}"/>` +
  `<path class="${c}-x" d="${pts([P(x1, y0, z0), P(x1, y1, z0), P(x1, y1, z1), P(x1, y0, z1)])}"/>` +
  `<path class="${c}-t" d="${pts([P(x0, y0, z1), P(x1, y0, z1), P(x1, y1, z1), P(x0, y1, z1)])}"/>`;
const quad = (x0: number, y0: number, x1: number, y1: number, z: number, cls: string) => `<path class="${cls}" d="${pts([P(x0, y0, z), P(x1, y0, z), P(x1, y1, z), P(x0, y1, z)])}"/>`;
const onFloor = (x: number, y: number) => { const [X, Y] = P(x, y); return `matrix(${C},.5,${-C},.5,${f(X)},${f(Y)})`; };
const onWallY = (x: number, y: number, z: number) => { const [X, Y] = P(x, y, z); return `matrix(${C},.5,0,1,${f(X)},${f(Y)})`; };
const line = (a: [number, number], b: [number, number]) => `M${f(a[0])},${f(a[1])}L${f(b[0])},${f(b[1])}`;

/** fabric shades for the rolls (a material always gets the same one) */
export const SHADES: [string, string][] = [['#2b3a63', '#151d38'], ['#c9541f', '#8a3410'], ['#16837a', '#0b524c'], ['#8f3aa3', '#5f1a6b'], ['#5b6880', '#353e50'],
  ['#d19a12', '#8f690a'], ['#c4234a', '#7f1630'], ['#e8e6e0', '#b8b4aa'], ['#23262e', '#0b0d14'], ['#6e9e1d', '#456512']];
export const shadeOf = (key: string) => { let h = 2166136261; for (let i = 0; i < key.length; i++) { h ^= key.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) % SHADES.length; };

export const ROW_GAP = 3.2, BAY_W = 1.05, DEPTH = 0.9, LV = [0.1, 1.35], TOP = 2.55;

export interface Slot { code: string; fam: string; line: number; bay: number; lv: number; x0: number; y0: number; data: MapBin | null }
export interface Zone { code: string; x0: number; y0: number; x1: number; y1: number; data: MapBin; rest?: number }
export interface Layout { lines: { label: string; fam: string; y0: number; bays: number }[]; segs: { fam: string; line: number; x0: number }[]; slots: Slot[]; zones: Zone[]; x1: number; y1: number; rackX: number; dockY: [number, number] }

/**
 * Which rack a bin goes on. The store's real layout is not in any report, so the map groups the StorageBins by their
 * names: a bin starting with letters (MKB-20 → MKB), else the letter before its last number (08.09B-13 → B),
 * else "No." (only numbers, e.g. 01-070075). A bin without any digit (EXPO-FIX, FIXED) is a floor zone.
 */
export const famOf = (bin: string) => { let m = /^([A-Z]+)[-_.]?\d/.exec(bin); if (m) return m[1]; m = /([A-Z])-?\d+$/.exec(bin); if (m) return m[1]; return 'No.'; };
const natural = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

/** racks: one family a rack line (two bins a bay, 16 bays a line, in name order); floor zones: the biggest bins without digits */
export function layoutOf(bins: MapBin[]): Layout {
  const zc = bins.filter((b) => !/\d/.test(b.bin) || (b.ok && b.n > 0)).sort((a, b) => b.n - a.n);
  const zoneBins = zc.slice(0, 4), zoneSet = new Set(zoneBins.map((b) => b.bin));
  const fams = new Map<string, MapBin[]>();
  for (const b of bins) {
    if (zoneSet.has(b.bin)) continue;
    const f = /\d/.test(b.bin) ? famOf(b.bin) : 'Other';
    let a = fams.get(f); if (!a) fams.set(f, a = []); a.push(b);
  }
  const order = Array.from(fams.entries()).sort((a, b) => b[1].reduce((t, x) => t + x.n, 0) - a[1].reduce((t, x) => t + x.n, 0));
  // pack the families along rack lines (a gap bay between two), the lines about as long as the store is deep
  const allBays = order.reduce((t, [, l]) => t + Math.ceil(l.length / 2) + 1, 0);
  const per = Math.max(10, Math.min(30, Math.round(Math.sqrt(allBays * ROW_GAP / BAY_W))));
  const lines: Layout['lines'] = [], slots: Slot[] = [], segs: Layout['segs'] = [];
  let li = 0, cur = 0, maxBays = 0;
  const newLine = () => { if (cur > 0) { lines.push({ label: '', fam: '', y0: li * ROW_GAP, bays: cur }); maxBays = Math.max(maxBays, cur); li++; cur = 0; } };
  for (const [fam, list] of order) {
    list.sort((a, b) => natural(a.bin, b.bin));
    if (cur > 0 && per - cur < Math.min(4, Math.ceil(list.length / 2))) newLine();
    else if (cur > 0) cur++;
    let i = 0;
    while (i < list.length) {
      if (cur >= per) newLine();
      segs.push({ fam, line: li, x0: cur * BAY_W });
      while (i < list.length && cur < per) {
        for (let lv = 0; lv < 2 && i < list.length; lv++, i++) slots.push({ code: list[i].bin, fam, line: li, bay: cur, lv, x0: cur * BAY_W, y0: li * ROW_GAP, data: list[i] });
        cur++;
      }
    }
  }
  newLine();
  const rackX = Math.max(6, maxBays * BAY_W) + 1.4;
  const zones: Zone[] = zoneBins.map((d, i) => ({ code: d.bin, x0: rackX, y0: 0.5 + i * 3.8, x1: rackX + 3.6, y1: 0.5 + i * 3.8 + 3.1, data: d }));
  const x1 = rackX + (zones.length ? 4.6 : 1.5);
  const y1 = Math.max(lines.length * ROW_GAP + 0.6, zones.length * 3.8 + 1, 7);
  return { lines, segs, slots, zones, x1, y1, rackX, dockY: [0.9, 3.7] };
}
/** rolls drawn in a bin: 1 for 1, 2 for 2–3, 3 for 4–7, 4 for 8 or more */
export const drawnOf = (n: number) => (n <= 0 ? 0 : Math.min(4, Math.ceil(Math.log2(n + 1))));

const cyl = (x: number, y: number, z: number, r: number, h: number, sh: number, cls: string) => {
  const [cx, cyB] = P(x, y, z), cyT = cyB - h * S, rx = 1.2247 * r * S, ry = 0.7071 * r * S;
  return `<g class="${cls}"><ellipse cx="${f(cx)}" cy="${f(cyB)}" rx="${f(rx)}" ry="${f(ry)}" fill="${SHADES[sh][1]}"/>` +
    `<rect x="${f(cx - rx)}" y="${f(cyT)}" width="${f(rx * 2)}" height="${f(cyB - cyT)}" fill="url(#smsh${sh})"/>` +
    `<ellipse cx="${f(cx)}" cy="${f(cyT)}" rx="${f(rx)}" ry="${f(ry)}" fill="${SHADES[sh][0]}" style="filter:brightness(1.15)"/>` +
    `<ellipse cx="${f(cx)}" cy="${f(cyT)}" rx="${f(rx * 0.32)}" ry="${f(ry * 0.32)}" fill="rgba(0,0,0,.45)"/></g>`;
};
const SLOTS: [number, number][] = [[0.28, 0.25], [0.28, 0.65], [0.72, 0.25], [0.72, 0.65]];
const hull = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) => pts([P(x0, y0, z1), P(x1, y0, z1), P(x1, y0, z0), P(x1, y1, z0), P(x0, y1, z0), P(x0, y1, z1)]);

function slotSvg(s: Slot) {
  const x1 = s.x0 + BAY_W - 0.05, y1 = s.y0 + DEPTH, z = LV[s.lv], d = s.data;
  const n = drawnOf(d?.n ?? 0), sh = shadeOf(s.code);
  const rolls = SLOTS.slice(0, n).map(([a, b], i) => cyl(s.x0 + a * BAY_W, s.y0 + b * DEPTH, z + 0.07, 0.18, 0.98, (sh + i * 3) % SHADES.length, 'sm-rl')).join('');
  return `<g class="sm-bin${d?.tn ? ' tn' : ''}${d && d.nonur ? ' nu' : ''}" data-bin="${esc(s.code)}">${s.lv === 0 ? box(s.x0, s.y0, z - 0.1, x1, y1, z, 'sm-pal') : ''}` +
    box(s.x0, s.y0, z, x1, y1, z + 0.07, 'sm-pl') + rolls + `<path class="sm-hit" d="${hull(s.x0, s.y0, z, x1, y1, z + 1.15)}"/></g>`;
}
function baySvg(line: Layout['lines'][number], b: number, slots: Slot[], d: number) {
  const x0 = b * BAY_W, y0 = line.y0, x1 = x0 + BAY_W - 0.05, y1 = y0 + DEPTH, w = 0.07;
  const post = (x: number, y: number) => box(x, y, 0, x + w, y + w, TOP, 'sm-rk');
  return `<g class="sm-bay" style="--d:${d}ms"><path class="sm-shadow" filter="url(#smblur)" d="${pts([P(x0, y1), P(x1, y1), P(x1 + 0.9, y1 + 0.9), P(x0 + 0.9, y1 + 0.9)])}"/>` +
    post(x0, y0) + post(x1 - w, y0) + slots.map(slotSvg).join('') +
    box(x0, y0, TOP - 0.09, x1, y0 + w, TOP, 'sm-bm') + box(x0, y1 - w, TOP - 0.09, x1, y1, TOP, 'sm-bm') + box(x0, y1 - w, 1.27, x1, y1, 1.35, 'sm-bm') +
    post(x0, y1 - w) + post(x1 - w, y1 - w) + '</g>';
}
function zoneSvg(z: Zone, d: number) {
  const n = Math.min(8, z.data.n <= 8 ? z.data.n : 4 + Math.ceil(Math.log10(z.data.n))), sh = shadeOf(z.code);
  const spots: [number, number][] = [];
  for (let i = 0; i < n; i++) spots.push([z.x0 + 0.6 + (i % 4) * 0.8 + (Math.floor(i / 4) % 2) * 0.4, z.y0 + 0.8 + Math.floor(i / 4) * 1.2]);
  spots.sort((a, b) => a[0] + a[1] - b[0] - b[1]);
  return `<g class="sm-bay" style="--d:${d}ms"><g class="sm-bin zone${z.data.tn ? ' tn' : ''}" data-bin="${esc(z.code)}">` +
    `<path class="sm-zone${z.data.ok ? ' ok' : ''}" d="${pts([P(z.x0, z.y0), P(z.x1, z.y0), P(z.x1, z.y1), P(z.x0, z.y1)])}"/>` +
    `<text class="sm-ftext${z.data.ok ? ' ok' : ''}" transform="${onFloor(z.x0 + 0.2, z.y1 + 0.55)}">${esc(z.code)}</text>` +
    spots.map((p, i) => cyl(p[0], p[1], 0, 0.21, 1.0, (sh + i * 3) % SHADES.length, 'sm-rl')).join('') +
    `<path class="sm-hit" d="${pts([P(z.x0, z.y0, 1.2), P(z.x1, z.y0, 1.2), P(z.x1, z.y0, 0), P(z.x1, z.y1, 0), P(z.x0, z.y1, 0), P(z.x0, z.y1, 1.2)])}"/></g></g>`;
}
export function forkliftSvg() {
  const [hx, hy] = P(0.25, 0.23, 0.78), [lx, ly] = P(0.04, 0.23, 1.12), [sx, sy] = P(0.35, 0.22);
  return `<g><ellipse cx="${f(sx)}" cy="${f(sy + 4)}" rx="26" ry="11" class="sm-shadow"/>` +
    box(0, 0, 0.1, 0.72, 0.46, 0.46, 'sm-dk') + box(0.02, 0.02, 0.46, 0.5, 0.44, 0.6, 'sm-fk') +
    box(0.02, 0.02, 0.6, 0.06, 0.06, 1.05, 'sm-dk') + box(0.02, 0.4, 0.6, 0.06, 0.44, 1.05, 'sm-dk') +
    box(0.44, 0.02, 0.6, 0.48, 0.06, 1.05, 'sm-dk') + box(0.44, 0.4, 0.6, 0.48, 0.44, 1.05, 'sm-dk') +
    box(0, 0, 1.05, 0.5, 0.46, 1.09, 'sm-fk') + `<circle cx="${f(hx)}" cy="${f(hy)}" r="4.6" fill="#2a2d33"/>` +
    box(0.72, 0.06, 0.08, 0.78, 0.4, 1.45, 'sm-dk') + '</g>' +
    `<g class="sm-fork">${box(0.78, 0.08, 0.12, 1.25, 0.14, 0.16, 'sm-dk')}${box(0.78, 0.32, 0.12, 1.25, 0.38, 0.16, 'sm-dk')}${box(0.78, 0.06, 0.12, 0.82, 0.4, 0.5, 'sm-dk')}</g>` +
    `<circle class="sm-beacon" cx="${f(lx)}" cy="${f(ly)}" r="2.6"/>`;
}
export function truckSvg() {
  const wheel = (x: number) => { const [X, Y] = P(x, 1.36, 0.3); const m = `matrix(${C},.5,0,1,${f(X)},${f(Y)})`; return `<circle transform="${m}" r="${f(0.3 * S)}" fill="#1f2228"/><circle transform="${m}" r="${f(0.12 * S)}" fill="#a3a7b0"/>`; };
  const [sx, sy] = P(2.7, 0.7);
  return `<ellipse cx="${f(sx)}" cy="${f(sy + 6)}" rx="140" ry="44" class="sm-shadow" filter="url(#smblur)"/>` +
    box(0.2, 0.1, 0.18, 5.3, 1.26, 0.36, 'sm-dk') + box(0, 0, 0.36, 4.2, 1.36, 2.0, 'sm-tr') +
    `<path class="sm-stripe" d="${pts([P(0, 1.36, 0.6), P(4.2, 1.36, 0.6), P(4.2, 1.36, 0.82), P(0, 1.36, 0.82)])}"/>` +
    `<text class="sm-ttext" transform="${onWallY(0.4, 1.36, 1.1)}">efl</text>` +
    box(4.3, 0.05, 0.36, 5.4, 1.31, 1.6, 'sm-cab') +
    `<path d="${pts([P(4.45, 1.31, 1.0), P(5.05, 1.31, 1.0), P(5.2, 1.31, 1.42), P(4.45, 1.31, 1.42)])}" fill="#d9e6f5" opacity=".9"/>` +
    `<path d="${pts([P(5.41, 0.15, 1.0), P(5.41, 1.2, 1.0), P(5.41, 1.2, 1.45), P(5.41, 0.15, 1.45)])}" fill="#d9e6f5" opacity=".75"/>` +
    wheel(0.7) + wheel(1.45) + wheel(4.85);
}

/** the whole store; `aisles` get an empty <g id="sm-aisleN"> for the forklifts */
export function sceneSvg(L: Layout, picked: Set<string>, motion: boolean) {
  let s = '<defs>' + SHADES.map((c, i) => `<linearGradient id="smsh${i}" x1="0" x2="1"><stop offset="0" stop-color="${c[0]}"/><stop offset=".45" stop-color="${c[0]}" stop-opacity=".92"/><stop offset="1" stop-color="${c[1]}"/></linearGradient>`).join('') + '</defs>';
  const X1 = L.x1, Y1 = L.y1;
  // apron outside the dock, the floor, tiles, aisle lines, row letters
  s += `<g class="sm-fade">${quad(X1, -0.3, X1 + 16, 5.2, 0, 'sm-rd')}<path class="sm-rdl" d="${line(P(X1 + 0.6, 2.45), P(X1 + 16, 2.45))}"/>`;
  s += quad(-1.5, -1.2, X1, Y1, 0, 'sm-fl');
  let grid = '';
  for (let x = 0; x <= X1; x += 2) grid += line(P(x, -1.2), P(x, Y1));
  for (let y = 0; y <= Y1; y += 2) grid += line(P(-1.5, y), P(X1, y));
  s += `<path class="sm-flg" d="${grid}"/>`;
  let mk = '';
  L.lines.forEach((ln, i) => { if (i < L.lines.length - 1) [ln.y0 + DEPTH + 0.25, ln.y0 + ROW_GAP - 0.25].forEach((y) => { mk += line(P(-0.6, y), P(ln.bays * BAY_W + 0.2, y)); }); });
  s += `<path class="sm-mk" d="${mk}"/>`;
  L.segs.forEach((g) => { const y = L.lines[g.line].y0; s += `<text class="sm-ftext seg" transform="${onFloor(g.x0 + 0.05, y + DEPTH + 0.62)}">${esc(g.fam === 'No.' ? 'NUMBERED' : g.fam)}</text>`; });
  s += '</g>';
  // back walls
  s += `<g class="sm-fade">` + box(-1.5, -1.5, 0, X1, -1.2, 3.4, 'sm-w') + box(-1.8, -1.5, 0, -1.5, Y1, 3.4, 'sm-w');
  for (let y = 0; y < Y1 - 2; y += 3) s += `<path class="sm-win" d="${pts([P(-1.5, y, 2.5), P(-1.5, y + 2.2, 2.5), P(-1.5, y + 2.2, 3.05), P(-1.5, y, 3.05)])}"/>`;
  s += `<text class="sm-wtext" transform="${onWallY(0.4, -1.2, 3.02)}">efl · 3PL STORE</text>`;
  const [a, b] = L.dockY;
  s += box(X1 - 0.1, a - 0.12, 0, X1 + 0.05, a, 2.6, 'sm-rk') + box(X1 - 0.1, b, 0, X1 + 0.05, b + 0.12, 2.6, 'sm-rk') + box(X1 - 0.1, a - 0.12, 2.6, X1 + 0.05, b + 0.12, 2.75, 'sm-bm') + '</g>';
  // racks, line by line, an aisle layer after each (forklifts)
  L.lines.forEach((ln, li) => {
    s += `<g class="sm-line" data-line="${li}">`;
    for (let bi = 0; bi < ln.bays; bi++) { const sl = L.slots.filter((x) => x.line === li && x.bay === bi).sort((p, q) => p.lv - q.lv); if (sl.length) s += baySvg(ln, bi, sl, motion ? 200 + li * 90 + bi * 25 : 0); }
    s += `</g><g id="sm-aisle${li}"></g>`;
  });
  L.zones.forEach((z, i) => { s += zoneSvg(z, motion ? 900 + i * 120 : 0); });
  s += '<g id="sm-truck"></g><g id="sm-pins">';
  // pins over the bins this plan picked from
  for (const code of Array.from(picked).slice(0, 14)) {
    const sl = L.slots.find((x) => x.code === code), z = L.zones.find((x) => x.code === code);
    if (!sl && !z) continue;
    const [X, Y] = sl ? P(sl.x0 + 0.5, sl.y0 + 0.45, TOP + 0.25) : P((z!.x0 + z!.x1) / 2, (z!.y0 + z!.y1) / 2, 1.6);
    s += `<g transform="translate(${f(X)},${f(Y)})" class="sm-bin sm-pinb" data-bin="${esc(code)}"><ellipse class="sm-ring" rx="16" ry="8"/><g class="sm-pin"><path d="M0 -6 C-3 -13 -11 -17 -11 -25 A11 11 0 1 1 11 -25 C11 -17 3 -13 0 -6Z"/><circle cy="-25" r="4.2" fill="#fff"/></g></g>`;
  }
  s += '</g><g id="sm-fx"></g>';
  return s;
}
export function centerOf(L: Layout, code: string): [number, number] | null {
  const sl = L.slots.find((x) => x.code === code);
  if (sl) return P(sl.x0 + 0.5, sl.y0 + 0.45, LV[sl.lv] + 0.6);
  const z = L.zones.find((x) => x.code === code);
  return z ? P((z.x0 + z.x1) / 2, (z.y0 + z.y1) / 2, 0.6) : null;
}
export function boundsOf(L: Layout) {
  const a = [P(-1.8, -1.5, 3.4), P(L.x1 + 3, -0.3), P(L.x1 + 3, 5.2), P(L.x1, L.y1), P(-1.8, L.y1), P(-1.8, -1.5)];
  return { x0: Math.min(...a.map((p) => p[0])), x1: Math.max(...a.map((p) => p[0])), y0: Math.min(...a.map((p) => p[1])), y1: Math.max(...a.map((p) => p[1])) };
}
