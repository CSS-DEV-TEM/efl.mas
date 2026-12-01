/**
 * v234: the picked-pallets file (a Korber Inventory file of pallets picked outside this system, or a Packing List) — read,
 * checked against the system and saved. Moved out of components/UsedPallets.tsx unchanged, so Email auto saves a mailed
 * manual pick / Packing List with the same rules as the Uploads page card.
 */
import { api } from '@/lib/api';
import { findTable } from '@/lib/pick';

export const hn = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
export type Grid = unknown[][];
export const num = (v: unknown) => { const n = typeof v === 'number' ? v : Number(String(v ?? '').replace(/,/g, '').trim()); return Number.isFinite(n) ? n : 0; };
export const r3 = (x: number) => Math.round(x * 1000) / 1000;
export interface PlRow { pallet: string; item: string; lot: string; qty: number }
export interface PlSheet { name: string; pickId: string; hj: string; rows: PlRow[] }
export type Flag = '' | 'used' | 'sys' | 'dup';
export interface UsedPlan { file: string; sheets: (PlSheet & { known: boolean; on: boolean })[]; info: Record<string, { sys: number; used: number; korber: number | null; sysQ?: number[]; usedQ?: number[] }> }

/** a Packing List workbook: every sheet's pallet rows (under each "Pallet … Actual Qty" header; the SAP rows under them have
 *  no Actual Qty and are skipped). null = not a Packing List (a Korber Inventory file). */
export function readPL(sheets: { name: string; grid: Grid }[]): PlSheet[] | null {
  const out: PlSheet[] = [];
  let isPl = false;
  for (const s of sheets) {
    let pickId = '', hj = '', heads = 0;
    for (let i = 0; i < Math.min(8, s.grid.length); i++) (s.grid[i] || []).forEach((c, j) => {
      const h = hn(c);
      if (h === 'pick id') pickId = String(s.grid[i + 1]?.[j] ?? '').trim();
      if (h === 'hj pick') hj = String(s.grid[i + 1]?.[j] ?? '').trim();
      if (h === 'total qty') isPl = true;
    });
    if (/packing\s*list/i.test(s.name)) isPl = true;
    let col: { pi: number; qi: number; ii: number; di: number; li: number } | null = null;
    const rows: PlRow[] = [];
    for (const r of s.grid) {
      const h = (r || []).map(hn);
      if (h.includes('pallet') && h.includes('actual qty')) { heads++; col = { pi: h.indexOf('pallet'), qi: h.indexOf('actual qty'), ii: h.indexOf('item number'), di: h.indexOf('display item number'), li: h.indexOf('lot number') }; continue; }
      if (!col) continue;
      const pallet = String(r[col.pi] ?? '').trim().toUpperCase(), qty = num(r[col.qi]);
      const item = String((col.di >= 0 && r[col.di]) || (col.ii >= 0 ? r[col.ii] : '') || '').trim();
      if (pallet && qty > 0 && item) rows.push({ pallet, item, lot: col.li >= 0 ? String(r[col.li] ?? '').trim() : '', qty: r3(qty) });
    }
    if (heads > 1) isPl = true;
    if (rows.length) out.push({ name: s.name, pickId, hj, rows });
  }
  return isPl && out.length ? out : null;
}


/** a Korber Inventory file of pallets picked outside the system: its pallets with Actual Qty above 0 (null: not a Korber file) */
export function korberPicked(sheets: { name: string; grid: Grid }[]): PlSheet[] | null {
  const t = findTable(sheets, 'korber');
  if (!t) return null;
  const h = t.header.map(hn);
  const pi = h.indexOf('pallet'), qi = h.indexOf('actual qty'), ii = h.indexOf('item number'), di = h.indexOf('display item number'), li = h.indexOf('lot number');
  const rows = t.rows.map((r) => ({ pallet: String(r[pi] ?? '').trim().toUpperCase(), item: String((di >= 0 && r[di]) || r[ii] || '').trim(), lot: li >= 0 ? String(r[li] ?? '').trim() : '', qty: r3(num(r[qi])) })).filter((r) => r.pallet && r.qty > 0);
  return rows.length ? [{ name: t.sheet || 'Korber', pickId: '', hj: '', rows }] : [];
}

/** the system's check: the pallets already picked / uploaded, and which sheets are this system's own Picks (left out) */
export async function checkUsed(file: string, pl: PlSheet[]): Promise<UsedPlan> {
  const all = pl.flatMap((x) => x.rows);
  const ck = await api<{ pallets: UsedPlan['info']; picks: { uid: string }[] }>('/api/used', { method: 'POST', body: { check: true, rows: all.map((r) => ({ pallet: r.pallet })), pickIds: pl.map((x) => x.pickId).filter(Boolean) } });
  const known = new Set(ck.picks.map((x) => x.uid.toUpperCase()));
  const pid = (x: PlSheet) => (x.pickId && x.pickId !== '0' ? x.pickId.toUpperCase() : '');
  const isKnown = (x: PlSheet) => !!pid(x) && known.has(pid(x));
  // v234: a Packing List made by this system (a sheet with its Pick ID): its sheets with no Pick ID ("KFC Cut Roll", "Korber
  // Inventory" — the cut rolls of those picks and the stock they came from) are counted already too, never saved as picked
  const own = pl.some(isKnown);
  // and in a workbook with "… Packing List" sheets, its other sheets (KFC Cut Roll, Korber Inventory …) are not ticked by
  // default — the Packing List sheets have the picked pallets; the Uploads page can tick them
  const hasPl = pl.some((x) => /packing\s*list/i.test(x.name));
  return { file, info: ck.pallets, sheets: pl.map((x) => { const k = isKnown(x) || (own && !pid(x)); return { ...x, known: k, on: !k && (!hasPl || /packing\s*list/i.test(x.name)) }; }) };
}

// v219: never a duplicate — a row whose pallet and QTY the system has already (an earlier upload, a system pick, all the
// pallet's system picks together) or that is the same as an earlier row of the ticked sheets is always left out
export const flagsOf = (p: UsedPlan) => {
  const out = new Map<PlRow, Flag>();
  const same = (a: number, b: number) => Math.abs(a - b) <= 0.0005;
  const seen = new Map<string, number[]>();
  for (const x of p.sheets) for (const r of x.rows) {
    const inf = p.info[r.pallet];
    let f: Flag = '';
    if (inf?.usedQ?.some((q) => same(q, r.qty))) f = 'used';
    else if (inf && (inf.sysQ?.some((q) => same(q, r.qty)) || (inf.sys > 1e-9 && same(inf.sys, r.qty)))) f = 'sys';
    else if (x.on && (seen.get(r.pallet) ?? []).some((q) => same(q, r.qty))) f = 'dup';
    if (x.on && !f) seen.set(r.pallet, [...(seen.get(r.pallet) ?? []), r.qty]);
    out.set(r, f);
  }
  return out;
};
export const chosenRows = (p: UsedPlan) => { const fl = flagsOf(p); return p.sheets.filter((x) => x.on).flatMap((x) => x.rows.filter((r) => !fl.get(r))); };
export type UsedSaved = { pallets: number; qty: number; over: number; unknown: number; dup?: number };
export const saveUsed = (p: UsedPlan) => api<UsedSaved>('/api/used', { method: 'POST', body: { fileName: p.file, rows: chosenRows(p) } });
