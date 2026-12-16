/**
 * v232: Email auto — one mail sent in by the Gmail script, worked the same way a person works it on the Uploads page:
 * the files are read with the same helpers (sheet name / file name / columns), the plan's plant and day come from its
 * Plant and Date columns, the Pick is made (POST /api/rounds) — or the Pick of an earlier mail of the same thread is used —
 * and the plan (its Pick column too), ZMMBE and the pick reports are uploaded in the same order (plan → ZMMBE → pick reports).
 * The checks and the figures are the server's, as on the Uploads page.
 */
import { api } from '@/lib/api';
import { applyMapping, detectMapping, guessSrc, guessSrcFromGrid, isHelpSheet, readWorkbook, type Grid } from '@/lib/mapping';
import { PICK_SRCS, PLAN_SHEET, pickSrcOfSheet, uploadPickSheets, type PickSrc } from '@/lib/pick';
import { keepFile } from '@/lib/files';
import { korberPicked, readPL, type PlSheet } from '@/lib/usedpallets';

export interface InboxFile { id: number; mail_id: number; name: string; mime: string; size: number; parts: number; kind: string | null }
export interface InboxMail { id: number; at: string; thread_id: string | null; from_addr: string; subject: string; status: string; rid: string | null; note: string | null; pl_token: string | null; reply_at: string | null; by_user: string | null; upd_at: string | null; link: string | null; files: InboxFile[]; picks?: { rid: string; pick_id: string | null }[]; opts?: InboxOpts }
export type Div2 = 'active' | 'kreeda';
export type PlantRef = { code: string; name: string | null };
/** v235: what a mail chose (MAS Active / Kreeda, plant, day, Normal / Offsite, cut roll tally) and the question it was asked */
export interface InboxOpts {
  stage?: 'check' | 'confirm'; div?: Div2; plant?: string | null; day?: string | null; detected?: { div: Div2; plant: string | null };
  /** v250: what the AI read in the mail's text — a hint only, the person confirms */
  aiHint?: { div: Div2 | null; plant: string | null; day: string | null; kind: 'normal' | 'offsite' | null; tally: boolean | null; note: string | null } | null;
  /** v274: what the Gmail script (v2) said after sending */
  sent?: { at: string; ok: boolean; err?: string; tries?: number; via?: string; waiting?: boolean };
  /** v275: the worker's own sending (Cloudflare / Microsoft 365) */
  direct?: { at: string; ok: boolean; via?: string; err?: string; pending?: boolean };
  plants?: Partial<Record<Div2, PlantRef[]>>; usedOnly?: boolean;
  kind?: 'normal' | 'offsite'; tally?: boolean; allowOffsite?: boolean; kindDefault?: 'normal' | 'offsite';
  ask?: string; err?: string | null; reply?: string | null;
}

/** the reports a Pick needs before Pick all matched runs (ZMM_TRR and ZCOMENT are optional) */
export const NEEDED: { src: string; title: string }[] = [
  { src: 'plan', title: 'Plan' }, { src: 'zmmbe', title: 'ZMMBE' },
  ...PICK_SRCS.filter((p) => !p.optional && p.src !== 'zcoment' && p.src !== 'ztrr').map((p) => ({ src: p.src, title: p.title })),
];

export const b64ToFile = (b64: string, name: string, mime: string) => {
  const bin = atob(b64); const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return new File([u], name, { type: mime || 'application/octet-stream' });
};
export const bytesToB64 = (u: Uint8Array) => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...Array.from(u.subarray(i, i + 0x8000))); return btoa(s); };

/** Excel serial / ISO / dd.mm.yyyy → yyyy-mm-dd (as the Uploads page reads a plan's dates) */
export function toIsoDate(v: unknown): string | null {
  if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
  const s = String(v ?? '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null;
}
const squash = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

type Job = { file: File; sheet: string; grid: Grid; kind: 'plan' | 'zmmbe' | 'pick'; pickSrc?: PickSrc };

/** the sheets of the mail's files, as the Uploads page sorts them */
export async function readMail(files: File[], log: (s: string) => void) {
  const jobs: Job[] = []; const skipped: string[] = [];
  for (const f of files) {
    let sheets: ReturnType<typeof readWorkbook>;
    try { sheets = readWorkbook(await f.arrayBuffer()); } catch { skipped.push(`${f.name} (cannot be read — save it as .xlsx)`); continue; }
    const data = sheets.filter((s) => s.grid.length && !isHelpSheet(s.name));
    for (const s of data) {
      if (/^al+re?a?dy\s*sen[dt]/i.test(s.name.trim())) { skipped.push(`${f.name} › ${s.name} (made from ZMMBE)`); continue; }
      const ps = pickSrcOfSheet(s.name, s.grid, f.name, data.length === 1);
      if (ps) { jobs.push({ file: f, sheet: s.name, grid: s.grid, kind: 'pick', pickSrc: ps }); continue; }
      const byName = guessSrc(s.name);
      const byFile = data.filter((x) => !guessSrc(x.name)).length === 1 ? guessSrc(f.name.replace(/\.\w+$/, '').replace(/\(\d+\)/g, '')) : null;
      let src = byName ?? byFile ?? guessSrcFromGrid(s.grid);
      if (!src && detectMapping('plan', s.grid).how === 'header') src = 'plan';
      if (src === 'plan' || src === 'zmmbe') jobs.push({ file: f, sheet: s.name, grid: s.grid, kind: src });
      else skipped.push(`${f.name}${data.length > 1 ? ' › ' + s.name : ''}${src ? ` (${src.toUpperCase()} is made by the system)` : ' (not a known report)'}`);
    }
  }
  log(`Read ${files.length} file${files.length === 1 ? '' : 's'}: ${jobs.map((j) => `${j.kind === 'pick' ? PICK_SRCS.find((p) => p.src === j.pickSrc)?.title : j.kind.toUpperCase()} (${j.file.name}${j.sheet ? ' › ' + j.sheet : ''})`).join(', ') || 'nothing usable'}`);
  if (skipped.length) log(`Left out: ${skipped.join(' · ')}`);
  return jobs;
}

/** v235: the plan sheet's own plant names (Plant column, else a "PLANT-DD" sheet name), its day (most lines) and lines */
export function planInfo(j: Job): { plants: string[]; day: string | null; lines: number } {
  const rows = applyMapping('plan', j.grid, detectMapping('plan', j.grid)) as Record<string, unknown>[];
  const pl = Array.from(new Set(rows.map((r) => String(r.plant ?? '').trim()).filter(Boolean)));
  const m = PLAN_SHEET.exec(j.sheet);
  if (!pl.length && m && !m[1].toUpperCase().startsWith('SHEET')) pl.push(m[1]);
  const days = new Map<string, number>();
  for (const r of rows) { const d = toIsoDate(r.date); if (d) days.set(d, (days.get(d) || 0) + 1); }
  const day = days.size ? Array.from(days.entries()).sort((a, b) => b[1] - a[1])[0][0] : null;
  return { plants: pl, day, lines: rows.length };
}
export type MailJob = Job;

/** the plant and day of a plan sheet: its Plant and Date columns (one of each), else a "PLANT-DD" sheet name */
export function planTarget(j: Job, plants: { code: string; name: string | null }[]): { plant: string; day: string } | { error: string } {
  const rows = applyMapping('plan', j.grid, detectMapping('plan', j.grid)) as Record<string, unknown>[];
  const find = (v: string) => { const w = squash(v); return plants.find((p) => squash(p.code) === w || (p.name && squash(p.name) === w))?.code.toUpperCase() ?? null; };
  const pl = Array.from(new Set(rows.map((r) => String(r.plant ?? '').trim()).filter(Boolean)));
  const days = new Map<string, number>();
  for (const r of rows) { const d = toIsoDate(r.date); if (d) days.set(d, (days.get(d) || 0) + 1); }
  let plant = pl.length === 1 ? find(pl[0]) : null;
  let day = days.size === 1 ? Array.from(days.keys())[0] : null;
  const m = PLAN_SHEET.exec(j.sheet);
  if (!plant && m && !m[1].toUpperCase().startsWith('SHEET')) plant = find(m[1]);
  if (!plant && pl.length > 1) return { error: `The plan has more than one plant (${pl.slice(0, 5).join(', ')}) — send one plant per mail.` };
  if (!plant) return { error: `The plant of the plan is not known${pl.length ? ` (${pl[0]})` : ''} — check its Plant column (Settings → Plants).` };
  if (!day && days.size > 1) {
    // several dates: the date most lines have (the others are noted)
    day = Array.from(days.entries()).sort((a, b) => b[1] - a[1])[0][0];
  }
  if (!day) return { error: 'The plan has no Date — fill its Date column.' };
  return { plant, day };
}

/** v234: the mail's picked-pallets files — a Packing List (always; its "Plan" / "Korber Inventory" sheets are not reports), or,
 *  when the subject says MANUAL PICK / PICKED PALLETS, a Korber file of pallets picked outside the system — and the rest */
export async function splitUsed(files: File[], subject: string, log: (s: string) => void) {
  const manual = /\b(manual\s*pick|picked\s*pallets?)\b/i.test(subject);
  const used: { file: string; sheets: PlSheet[] }[] = []; const rest: File[] = [];
  for (const f of files) {
    let sheets: ReturnType<typeof readWorkbook> | null = null;
    try { sheets = readWorkbook(await f.arrayBuffer()); } catch { sheets = null; }
    const pl = sheets ? readPL(sheets) : null;
    const k = !pl && manual && sheets ? korberPicked(sheets) : null;
    if (pl) { used.push({ file: f.name, sheets: pl }); log(`${f.name}: a Packing List — saved as picked pallets`); }
    else if (k?.length) { used.push({ file: f.name, sheets: k }); log(`${f.name}: manual pick (Korber) — saved as picked pallets`); }
    else rest.push(f);
  }
  return { used, rest };
}

/** upload the mail's sheets to the Pick `rid` (a plan with a Pick column goes to Pick 1, 2 …); returns the Picks used.
 *  `to`: the Picks the reports go to when the mail has no plan (all Picks of the thread's plan) */
export async function uploadMail(jobs: Job[], rid: string, log: (s: string) => void, to?: string[]): Promise<string[]> {
  let targets = to?.length ? to : [rid];
  const ridN = (r: string, n: number) => r.replace(/~\d+$/, `~${n}`);
  for (const j of jobs.filter((x) => x.kind === 'plan')) {
    const all = applyMapping('plan', j.grid, detectMapping('plan', j.grid)) as Record<string, unknown>[];
    const pickOf = (r: Record<string, unknown>) => { const m = /\d+/.exec(String(r.pick ?? '')); const n = m ? Number(m[0]) : 0; return n >= 1 && n <= 50 ? n : 0; };
    const groups = new Map<string, Record<string, unknown>[]>();
    for (const r of all) { const n = pickOf(r); const to = n ? ridN(rid, n) : rid; if (!groups.has(to)) groups.set(to, []); groups.get(to)!.push(r); }
    targets = Array.from(groups.keys()).sort((a, b) => Number(/\d+$/.exec(a)?.[0]) - Number(/\d+$/.exec(b)?.[0]));
    for (const to of targets) {
      const r = await api<{ added?: number; updated?: number; removed?: number }>('/api/upload', { method: 'POST', body: { src: 'plan', fileName: j.file.name, sheetName: j.sheet, rows: groups.get(to)!, rid: to, mode: 'replace-round' } });
      log(`Plan → ${to}: ${groups.get(to)!.length} lines (${r.added ?? 0} new, ${r.updated ?? 0} updated${r.removed ? `, ${r.removed} removed` : ''})`);
    }
    await keepFile(j.file, ['plan'], rid);
  }
  // ZMMBE: the first file replaces it, more files are added to it — to every Pick of the plan
  let zm = 0;
  for (const j of jobs.filter((x) => x.kind === 'zmmbe')) {
    const rows = applyMapping('zmmbe', j.grid, detectMapping('zmmbe', j.grid));
    for (const to of targets) {
      await api('/api/upload', { method: 'POST', body: { src: 'zmmbe', fileName: j.file.name, sheetName: j.sheet, rows, rid: to, ...(zm ? { mode: 'add' } : {}) } });
    }
    zm++;
    log(`ZMMBE (${j.file.name}) → ${targets.join(', ')}`);
    await keepFile(j.file, ['zmmbe'], rid);
  }
  // the pick reports last (Korber keeps the plan's items)
  for (const j of jobs.filter((x) => x.kind === 'pick')) {
    for (const to of targets) {
      const r = await uploadPickSheets(j.pickSrc!, [{ name: j.sheet, grid: j.grid }], j.file.name, to);
      log(`${PICK_SRCS.find((p) => p.src === j.pickSrc)?.title} (${j.file.name}) → ${to}: ${r.rows} rows`);
      await keepFile(j.file, [j.pickSrc!], to);
    }
  }
  return targets;
}

/** the reports still missing for a Pick (Plan, ZMMBE, ZINSR, Korber, ZROLLMGT) */
export async function missingOf(rid: string): Promise<string[]> {
  const st = await api<{ counts: { src: string; n: number }[]; reports?: { src: string; uses: string }[] }>(`/api/pick/status?rid=${encodeURIComponent(rid)}`);
  const n = (src: string) => st.counts.find((c) => c.src === src)?.n ?? 0;
  const rep = (src: string) => st.reports?.find((r) => r.src === src);
  const plan = await api<{ rows?: unknown[] }>(`/api/pullplan?type=day&day=${rid.slice(0, 10)}&round=${encodeURIComponent(rid)}`).catch(() => ({ rows: [] }));
  return NEEDED.filter((x) => {
    if (x.src === 'plan') return !(plan.rows?.length);
    if (x.src === 'zmmbe') return !(n('zmmbe') > 0 || (rep('zmmbe') && rep('zmmbe')!.uses !== 'none'));
    const r = rep(x.src);
    return !(n(x.src) > 0 || (r && r.uses !== 'none'));
  }).map((x) => x.title);
}
