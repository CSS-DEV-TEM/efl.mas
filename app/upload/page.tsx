'use client';
import { askConfirm, askPrompt } from '@/lib/ask';
import { startTask } from '@/lib/progress';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader } from '@/components/Loader';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import Shell, { useShell } from '@/components/Shell';
import { isDispatchGrid } from '@/lib/handoff';
import { action } from '@/lib/smart';
import type { Line } from '@/lib/calc';
import { api, isBossRole, userParam } from '@/lib/api';
import { useRefreshOnActivity } from '@/lib/freshness';
import { ago, fmt, fmtDate, type Upload, type WeekInfo } from '@/lib/calc';
import { TEMPLATES, downloadTemplate } from '@/lib/templates';
import DayPickBar, { useDayPick } from '@/components/DayPickBar';
import UsedPallets from '@/components/UsedPallets';
import KorberLess from '@/components/KorberLess';
import PlanReport from '@/components/PlanReport';
import { todayLocal, weekDays, weekIdOf, weekOptions } from '@/lib/smart';
import { keepFile } from '@/lib/files';
import UploadedFiles from '@/components/UploadedFiles';
import { PICK_SRCS, PLAN_SHEET, pickSrcOfSheet, squash, uploadPickSheets, korberCheckText, docText, type PickSrc } from '@/lib/pick';
import {
  FIELDS, SRC_INFO, SRC_ORDER, applyMapping, colLetter, detectMapping, guessSrc, guessSrcFromGrid, isHelpSheet, readWorkbook, usableCount,
  type Grid, type Mapping, type Src,
} from '@/lib/mapping';

/** The day DD nearest to today (this month, or the month before / after): "ASIALLINE-30" uploaded on 2 Nov is 30 Oct,
 *  "-01" uploaded on 30 Oct is 1 Nov. A DD the month does not have (31 in a 30-day month) is skipped. */
function nearDay(today: string, dd: number) {
  const t = Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1, +today.slice(8, 10));
  let best = '', bestD = Infinity;
  for (const off of [-1, 0, 1]) {
    const d = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1 + off, dd));
    if (d.getUTCDate() !== dd) continue;
    const dist = Math.abs(d.getTime() - t);
    if (dist < bestD) { bestD = dist; best = d.toISOString().slice(0, 10); }
  }
  return best || today;
}

export default function Page() {
  return <Shell><Uploads /></Shell>;
}

interface SheetJob {
  id: string; file: string; sheet: string; grid: Grid;
  src: Src | ''; map: Mapping | null;
  state: 'ready' | 'sending' | 'done' | 'error'; msg?: string;
  /** plan only: '' = auto from dates, or a week id like 2026-W43 */
  week?: string;
  /** plan only: how the file joins what is already there (a day plan round: replace the round, or merge into it) */
  mode?: 'merge' | 'replace-plant' | 'replace-week' | 'replace-day' | 'replace-round';
  /** plan only: the day and the Pick No (1, 2 …) of the plant on that day */
  day?: string; round?: number;
  /** plan only: plant for lines that have none (and the plant a replace-plant upload replaces) */
  plant?: string;
  /** stock reports: 'replace' the whole report (default) or 'add' this file to what is there (another part of the same report) */
  stockMode?: 'replace' | 'add';
  /** plan only: a week plan or a day plan (separate dashboards) */
  planType?: 'week' | 'day';
  /** plan only: Admin / Head upload a plan for a user ('' = own plan) */
  owner?: string;
  /** the Pick No was chosen by hand (not the suggested next one) */
  roundTouched?: boolean;
  /** a plan sheet named "PLANT-DD" (ASIALLINE-23): its Pick — that plant on that day of the month — is used or created */
  autoPick?: { name: string; plant: string; day: string; rid: string; exists: boolean };
  /** a pick report sheet of the same workbook (ZINSR, SHADE, ZROLLMGT, KORBER, ZMM_TRR): goes to the plan's Pick */
  pickSrc?: PickSrc;
}

/** "ASIALLINE-23", "ASIA LINE - 5" … → the plant text and the day of the month */
function Uploads() {
  const { user, subscribe, toast } = useShell();
  // 1 day → 2 Pick → 3 reports: everything uploaded here goes to the chosen Pick
  const { day, setDay, rid, setRid } = useDayPick();
  const [barKey, setBarKey] = useState(0);
  const [jobs, setJobs] = useState<SheetJob[]>([]);
  const [over, setOver] = useState(false);
  const [reading, setReading] = useState(false);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [weeks, setWeeks] = useState<WeekInfo[]>([]);
  const [rev, setRev] = useState<string | null | undefined>(undefined);
  const [history, setHistory] = useState<{ at: string; username: string; detail: string }[]>([]);
  const [myPlant, setMyPlant] = useState<string>('');
  // Admin / Head can upload a plan for a user
  const [owners, setOwners] = useState<string[] | null>(null);
  useEffect(() => { if (isBossRole(user.role)) api<{ owners: string[] }>('/api/owners').then((r) => setOwners(r.owners)).catch(() => {}); }, [user.role]);
  const [plants, setPlants] = useState<string[]>([]);
  const [plantNames, setPlantNames] = useState<Record<string, string>>({});
  useEffect(() => { api<{ user: { plant?: string | null } }>('/api/me').then((m) => setMyPlant(m.user.plant || '')).catch(() => {}); }, []);
  const input = useRef<HTMLInputElement>(null);
  const router = useRouter();
  // after a ZMMBE upload: how many lines of the latest week are now Ready to pull (they show on the Pick page)
  const [readyNow, setReadyNow] = useState<{ week: string; n: number } | null>(null);
  const [showReady, setShowReady] = useState(false);
  const canEdit = user.role !== 'viewer';

  const loadStatus = useCallback(async () => {
    try {
      const p = await api<{ week: string | null; day?: string | null; rev?: string | null; uploads: Upload[]; counts: { src: string; n: number }[]; weeks: WeekInfo[]; rows: Line[]; plants?: { code: string; name: string | null }[] }>('/api/pullplan?type=day' + userParam());
      if (p.day) setReadyNow({ week: p.day, n: p.rows.filter((l) => action(l) === 'Ready to pull').length });
      setPlants(Array.from(new Set([...(p.plants || []).map((x) => x.code.toUpperCase()), ...p.rows.map((r) => r.plant || '')].filter(Boolean))).sort());
      setPlantNames(Object.fromEntries((p.plants || []).map((x) => [x.code.toUpperCase(), x.name || ''])));
      setUploads(p.uploads);
      setRev(p.rev ?? null);
      setWeeks(p.weeks || []);
      api<{ activity: { at: string; username: string; detail: string }[] }>('/api/activity?action=upload').then((a) => setHistory(a.activity.slice(0, 12))).catch(() => {});
      setCounts(Object.fromEntries(p.counts.map((c) => [c.src, c.n])));
    } catch { /* shown on dashboard */ }
  }, []);
  useEffect(() => { loadStatus(); }, [loadStatus]);
  useEffect(() => subscribe((m) => { if (m.type === 'data') loadStatus(); }), [subscribe, loadStatus]);
  useRefreshOnActivity(loadStatus, rev);

  async function addFiles(files: FileList | File[]) {
    setReading(true);
    const next: SheetJob[] = [];
    const disp: File[] = [];
    const skipped: string[] = [];
    for (const f of Array.from(files)) {
      try {
        fileObj.current[f.name] = f;
        const sheets = readWorkbook(await f.arrayBuffer());
        // a dispatch / pick file (Display Item Number + Actual Qty) belongs on the Dispatch page
        // dispatch files are no longer uploaded: picks count as dispatched
        // (a Korber Inventory / other pick report is not a dispatch file)
        const oneData = sheets.filter((s) => s.grid.length && !isHelpSheet(s.name)).length === 1;
        if (sheets.some((s) => isDispatchGrid(s.grid)) && !sheets.some((s) => guessSrc(s.name)) && !sheets.some((s) => s.grid.length && pickSrcOfSheet(s.name, s.grid, f.name, oneData))) { disp.push(f); continue; }
        const dataSheets = sheets.filter((s) => s.grid.length && !isHelpSheet(s.name));
        // a "PLANT-DD" plan sheet (ASIALLINE-23): the plan of that plant's Pick on that day of this month
        let filePick: { plant: string; day: string } | null = null;
        for (const s of dataSheets) {
          if (detectMapping('plan', s.grid).how !== 'header') continue;
          // "PLANT-DD" (ASIALLINE-23), or a sheet named after the plant ("SLEEK LINE") in a file like
          // SLEEK_LINE_WEEKLY_PULL_27.xlsx: the day from the sheet's DATE column (one date), else the number in the file name
          const m0 = PLAN_SHEET.exec(s.name);
          let pName = '', dd = 0, dayIso: string | null = null;
          if (m0 && !m0[1].toUpperCase().startsWith('SHEET')) { pName = m0[1]; dd = Number(m0[2]); }
          else if (!/^(sheet\s*\d*|plan|data|day\s*plan|week\s*plan|plan\s*format|pull\s*plan)$/i.test(s.name.trim()) && !pickSrcOfSheet(s.name, s.grid) && !guessSrc(s.name)) {
            const want0 = squash(s.name);
            const known = plants.some((c) => squash(c) === want0) || Object.values(plantNames).some((nm) => nm && squash(nm) === want0);
            if (want0.length >= 3 && (known || squash(f.name).includes(want0))) {
              pName = s.name;
              const ds = Array.from(new Set(applyMapping('plan', s.grid, detectMapping('plan', s.grid)).map((r) => toIsoDate((r as Record<string, unknown>).date)).filter(Boolean))) as string[];
              if (ds.length === 1) dayIso = ds[0];
              else { const fm = /(\d{1,2})(?!.*\d)/.exec(f.name.replace(/\.\w+$/, '')); dd = fm ? Number(fm[1]) : 0; }
            }
          }
          if (!pName || (!dayIso && !(dd >= 1 && dd <= 31))) continue;
          const want = squash(pName);
          const hit = plants.find((c) => squash(c) === want) ?? Object.entries(plantNames).find(([, nm]) => nm && squash(nm) === want)?.[0];
          const code = (hit || pName.replace(/\s+/g, '')).toUpperCase();
          if (!dd) dd = Number(dayIso!.slice(8, 10));
          filePick = { plant: code, day: dayIso || nearDay(todayLocal(), Math.min(31, Math.max(1, dd))) };
          const ex = await api<{ rounds: RoundInfo[] }>(`/api/rounds?day=${filePick.day}`).then((r) => r.rounds.filter((x) => (x.plant || '').toUpperCase() === code)).catch(() => [] as RoundInfo[]);
          const last = ex.sort((a, b) => b.round - a.round)[0];
          const map = detectMapping('plan', s.grid);
          // the report columns of such a sheet are worked out by the system: not plan fields
          for (const k of ['qi_note', 'status', 'comment']) if (map.cols[k] !== undefined) map.cols[k] = -1;
          next.push({ id: f.name + '::' + s.name + '::' + Math.random(), file: f.name, sheet: s.name, grid: s.grid, src: 'plan', map, state: 'ready', planType: 'day', mode: 'replace-round',
            autoPick: { name: `${pName.replace(/\s+/g, '').toUpperCase()}-${String(dd).padStart(2, '0')}`, plant: code, day: filePick.day, rid: last ? last.id : `${filePick.day}~${code}~1`, exists: !!last } });
        }
        for (const s of dataSheets) {
          if (next.some((j) => j.file === f.name && j.sheet === s.name)) continue;
          // generated by the system from ZMMBE (the plan report's ALRADY SEND)
          if (/^al+re?a?dy\s*sen[dt]/i.test(s.name.trim())) { skipped.push(`${f.name} › ${s.name} (made from ZMMBE)`); continue; }
          // a pick report by its sheet name, its file name (one sheet) or its columns — never taken for ZMMBE
          const ps = pickSrcOfSheet(s.name, s.grid, f.name, dataSheets.length === 1);
          if (ps) { next.push({ id: f.name + '::' + s.name + '::' + Math.random(), file: f.name, sheet: s.name, grid: s.grid, src: '', map: null, state: 'ready', pickSrc: ps }); continue; }
          // KFC / PFC are built from the ZMMBE upload; TRR is not used any more
          const named = guessSrc(s.name) ?? (dataSheets.length === 1 ? guessSrc(f.name.replace(/\.\w+$/, '').replace(/\(\d+\)/g, '')) : null);
          if (named === 'kfc' || named === 'pfc' || named === 'trr') { skipped.push(`${f.name}${dataSheets.length > 1 ? ' › ' + s.name : ''}`); continue; }
          // sheet name first ("ZMMBE KFC"), then the file name ("ZMMBE_PFC.xlsx" with a "Data" sheet), then the headers
          const byName = guessSrc(s.name);
          const byFile = dataSheets.filter((x) => !guessSrc(x.name)).length === 1 ? guessSrc(f.name.replace(/\.\w+$/, '').replace(/\(\d+\)/g, '')) : null;
          const src = byName ?? byFile ?? guessSrcFromGrid(s.grid) ?? '';
          if (src === 'kfc' || src === 'pfc' || src === 'trr') { skipped.push(f.name); continue; }
          next.push({ id: f.name + '::' + s.name + '::' + Math.random(), file: f.name, sheet: s.name, grid: s.grid, src, map: src ? detectMapping(src, s.grid) : null, state: 'ready', planType: 'day', mode: 'replace-round' });
        }
      } catch {
        toast(`Could not read ${f.name}. Save it as .xlsx and try again.`);
      }
    }
    setJobs((j) => [...j, ...next]);
    setReading(false);
    if (skipped.length) toast(`Skipped ${skipped.join(', ')}: built by the system (KFC / PFC / Already sent come from the ZMMBE upload).`);
    if (disp.length) toast(`${disp.map((f) => f.name).join(', ')}: dispatch files are no longer uploaded — picked QTY on the Pick page counts as dispatched.`);
  }

  const setJob = (id: string, patch: Partial<SheetJob>) => setJobs((js) => js.map((j) => (j.id === id ? { ...j, ...patch } : j)));

  // the Pick a workbook's plan sheet went to: its other report sheets go there too
  const fileRid = useRef<Record<string, string>>({});
  // a plan with a Pick column (1, 2, 3 …) goes to Pick 1, 2, 3 … of the same day and plant: the reports uploaded with it
  // go to each of those Picks (key: the Pick chosen on the page / the plan sheet's Pick)
  const splitRids = useRef<Record<string, string[]>>({});
  const targetsOf = (to: string) => (to && splitRids.current[to]?.length ? splitRids.current[to] : [to]);
  // the files as chosen: after a sheet is saved, its original file is kept for download (Uploaded files)
  const fileObj = useRef<Record<string, File>>({});
  async function send(j: SheetJob) {
    if (j.pickSrc) {
      const to0 = fileRid.current[j.file] || rid;
      if (!to0) { setJob(j.id, { state: 'error', msg: 'Choose or create a Pick first.' }); return; }
      setJob(j.id, { state: 'sending', msg: undefined });
      try {
        const msgs: string[] = [];
        for (const to of targetsOf(to0)) {
          const r = await uploadPickSheets(j.pickSrc, [{ name: j.sheet, grid: j.grid }], j.file, to);
          msgs.push(`${fmt(r.rows)} rows → ${roundName(to, plantNames)}${r.total > r.rows ? ` (of ${fmt(r.total)})` : ''}${korberCheckText(r.check)}${docText(r)}`);
          await keepFile(fileObj.current[j.file], [j.pickSrc], to);
        }
        setJob(j.id, { state: 'done', msg: `${PICK_SRCS.find((x) => x.src === j.pickSrc)!.title}: ${msgs.join(' · ')}.` });
        setBarKey((k) => k + 1);
      } catch (e) { setJob(j.id, { state: 'error', msg: e instanceof Error ? e.message : 'Upload failed.' }); }
      return;
    }
    if (!j.src || !j.map) return;
    if (j.autoPick) {
      // use the plant's Pick of that day, or create it
      let to = j.autoPick.rid;
      try {
        if (!j.autoPick.exists) { const r = await api<{ rid: string; round: number }>('/api/rounds', { method: 'POST', body: { day: j.autoPick.day, plant: j.autoPick.plant } }); to = r.rid; }
      } catch (e) { setJob(j.id, { state: 'error', msg: e instanceof Error ? e.message : 'Could not create the Pick.' }); return; }
      fileRid.current[j.file] = to;
      await sendPlan(j, to);
      setDay(j.autoPick.day); setRid(to); setBarKey((k) => k + 1);
      return;
    }
    // a stock report (ZMMBE): to every Pick the plan was split into
    if (j.src !== 'plan') {
      const ts = targetsOf(fileRid.current[j.file] || rid);
      for (let i = 0; i < ts.length; i++) await sendPlan(j, ts[i], ts.length > 1 ? `${i + 1}/${ts.length}` : '');
      return;
    }
    await sendPlan(j, fileRid.current[j.file] || rid);
  }
  /** Pick N of the same day and plant as `rid` ("2026-10-27~SHADOWLINE~1" → "…~N") */
  const ridN = (rid: string, n: number) => rid.replace(/~\d+$/, `~${n}`);
  async function sendPlan(j: SheetJob, rid: string, part = '') {
    if (!j.src || !j.map) return;
    // a day plan with a Pick column: each Pick's lines go to that Pick (one upload per Pick; blank = the chosen Pick)
    if (j.src === 'plan' && /^\d{4}-\d{2}-\d{2}~[^~]*~\d+$/.test(rid) && !part) {
      const all = applyMapping(j.src, j.grid, j.map);
      const pickOf = (r: Record<string, unknown>) => { const m = /\d+/.exec(String(r.pick ?? '')); const n = m ? Number(m[0]) : 0; return n >= 1 && n <= 50 ? n : 0; };
      if (all.some((r) => pickOf(r) > 0)) {
        const groups = new Map<string, Record<string, unknown>[]>();
        for (const r of all) { const n = pickOf(r); const to = n ? ridN(rid, n) : rid; if (!groups.has(to)) groups.set(to, []); groups.get(to)!.push(r); }
        const ts = Array.from(groups.keys()).sort((a, b) => Number(/\d+$/.exec(a)?.[0]) - Number(/\d+$/.exec(b)?.[0]));
        setJob(j.id, { state: 'sending', msg: undefined });
        try {
          const msgs: string[] = [];
          for (const to of ts) {
            const r = await api<PlanPreview & { accepted: number; skipped: number }>('/api/upload', { method: 'POST', body: { src: 'plan', fileName: j.file, sheetName: j.sheet, rows: groups.get(to)!, ...planOpts(j, to) } });
            msgs.push(`${roundName(to, plantNames)}: ${fmt(groups.get(to)!.length)} lines (${fmt(r.added ?? 0)} new, ${fmt(r.updated ?? 0)} updated${r.removed ? `, ${fmt(r.removed)} removed` : ''})`);
          }
          splitRids.current[rid] = ts;
          await keepFile(fileObj.current[j.file], ['plan'], rid || null);
          await loadStatus(); setBarKey((k) => k + 1); setShowReady(true);
          setJob(j.id, { state: 'done', msg: `Pick column → ${ts.length} Pick${ts.length === 1 ? '' : 's'}: ${msgs.join(' · ')}. The reports uploaded with it go to each of these Picks.` });
        } catch (e) { setJob(j.id, { state: 'error', msg: e instanceof Error ? e.message : 'Upload failed.' }); }
        return;
      }
    }
    setJob(j.id, { state: 'sending', msg: part ? `Uploading ${part}…` : undefined });
    try {
      const rows = applyMapping(j.src, j.grid, j.map);
      const r = await api<PlanPreview & { accepted: number; skipped: number; weeks?: string[]; stockDups?: number; changes?: { added: number; removed: number; unchanged: number }; derived?: { kfc: number; pfc: number; plant: number | null; plantKept?: number }; notInSetup?: { plant: string; soPlant: string; rows: number; ur: number }[]; setupOut?: number }>('/api/upload', { method: 'POST', body: { src: j.src, fileName: j.file, sheetName: j.sheet, rows, ...planOpts(j, rid) } });
      const wk = r.weeks?.length ? ` to ${r.weeks.map((w) => roundName(w, plantNames)).join(', ')}` : '';
      await loadStatus(); setBarKey((k) => k + 1);
      if (j.src === 'zmmbe' || j.src === 'plan') setShowReady(true);
      const plan = j.src === 'plan' && r.added !== undefined ? `${fmt(r.added)} new, ${fmt(r.updated)} updated${r.removed ? `, ${fmt(r.removed)} removed` : ''}${r.inFileDups ? `, ${fmt(r.inFileDups)} repeated SO / LI / Item rows (their QTYs added together)` : ''}` : `${fmt(r.accepted)} rows saved — ${j.stockMode === 'add' ? 'added to the current report' : 'whole report replaced, no duplicates'}${r.stockDups ? ` · ${fmt(r.stockDups)} repeated rows counted once` : ''}${r.changes ? ` · ${fmt(r.changes.unchanged)} unchanged, ${fmt(r.changes.added)} new or changed, ${fmt(r.changes.removed)} removed` : ''}${r.derived ? ` · also built ZMMBE KFC (${fmt(r.derived.kfc)}) and PFC (${fmt(r.derived.pfc)})${r.derived.plant ? ` · ${fmt(r.derived.plant)} plant-location row${r.derived.plant === 1 ? '' : 's'} left out` : ''}` : ''}`;
      // Plant + SO Plant pairs not in Settings → ZMMBE plants: left out, listed so they can be added
      const notSet = r.notInSetup?.length ? ` · ${fmt(r.setupOut || 0)} row${r.setupOut === 1 ? '' : 's'} left out — SO Plant not set up for this plant in Settings → ZMMBE plants: ${r.notInSetup.map((m) => `${m.soPlant || '–'} (${fmt(m.rows)} rows, UR ${fmt(m.ur, 2)})`).join(', ')}` : '';
      await keepFile(fileObj.current[j.file], [j.src], rid || null);
      setJob(j.id, { state: 'done', msg: `${part ? `${roundName(rid, plantNames)} (${part}): ` : ''}${plan}${wk}${notSet}${r.skipped > 0 ? ` · ${fmt(r.skipped)} rows without SO/LI/Material skipped` : ''}. Every open dashboard has updated.` });
    } catch (e) {
      setJob(j.id, { state: 'error', msg: e instanceof Error ? e.message : 'Upload failed.' });
    }
  }
  async function sendAll() {
    // plan first so the stock reports land on the new lines; the pick reports last (Korber keeps the plan's items)
    const rank = (j: SheetJob) => (j.pickSrc ? 10 : SRC_ORDER.indexOf(j.src as Src));
    const order = [...jobs].filter((j) => (j.src || j.pickSrc) && j.state !== 'done').sort((a, b) => rank(a) - rank(b));
    // several files of the same stock report: the first replaces it, the rest are added to it
    const seen = new Set<string>();
    // v126: the progress bar at the top — sheet by sheet
    const task = startTask('Uploading reports', '', order.length);
    let k = 0;
    try {
    for (const j of order) {
      task.set(k++, undefined, j.sheet || j.file);
      if (j.pickSrc) { await send(j); continue; }
      const extra = j.src !== 'plan' && seen.has(j.src);
      seen.add(j.src);
      if (extra && j.stockMode !== 'add') setJob(j.id, { stockMode: 'add' });
      await send(extra ? { ...j, stockMode: 'add' } : j);
    }
    } finally { task.end(); }
  }

  // a Pick with its whole pick history (picks, packing lists, rejected rolls, balances) — Admin / Head
  async function deleteWithHistory(w: string) {
    const t = await askPrompt(`Delete ${roundName(w, plantNames)} WITH its pick history?\n\nThe plan, its reports, every pick saved for it, its packing lists, rejected rolls and balance follow-up are deleted. This cannot be undone.\n\nType DELETE to confirm.`);
    if (t === null) return;
    if (t.trim().toUpperCase() !== 'DELETE') { toast('Not deleted — type DELETE to confirm.'); return; }
    try {
      const x = await api<{ picks: number; rolls: number }>(`/api/rounds?rid=${encodeURIComponent(w)}&history=1`, { method: 'DELETE' });
      toast(`${roundName(w, plantNames)} deleted with its history (${x.picks} pick${x.picks === 1 ? '' : 's'}, ${x.rolls} roll${x.rolls === 1 ? '' : 's'})`); setBarKey((k) => k + 1); loadStatus();
    } catch (e) { toast(e instanceof Error ? e.message : 'Could not delete.'); }
  }
  const [reportRid, setReportRid] = useState<string | null>(null);
  const [tab, setTabS] = useState<'upload' | 'plans'>(() => { try { return location.hash === '#plans' ? 'plans' : 'upload'; } catch { return 'upload'; } });
  const setTab = (t: 'upload' | 'plans') => { setTabS(t); try { window.history.replaceState(null, '', t === 'plans' ? '#plans' : location.pathname); } catch { /* ignore */ } };

  async function deleteWeek(w: string) {
    if (!await askConfirm(`Delete the plan ${roundName(w, plantNames)}? Stock reports and the other Picks stay.`)) return;
    try { await api('/api/data/plan?week=' + encodeURIComponent(w), { method: 'DELETE' }); toast(`${roundName(w, plantNames)} deleted`); loadStatus(); }
    catch (e) { toast(e instanceof Error ? e.message : 'Could not delete.'); }
  }

  async function clear(src: Src) {
    if (!await askConfirm(`Remove all ${SRC_INFO[src].title} rows? The dashboard will update for everyone.`)) return;
    try { await api('/api/data/' + src, { method: 'DELETE' }); toast(`${SRC_INFO[src].title} cleared`); loadStatus(); }
    catch (e) { toast(e instanceof Error ? e.message : 'Could not clear.'); }
  }

  const up = new Map(uploads.map((u) => [u.src, u]));
  const ready = jobs.filter((j) => (j.src || j.pickSrc) && j.state !== 'done').length;
  const dupSrc = useMemo(() => {
    const c: Record<string, number> = {};
    jobs.forEach((j) => { if (j.src && j.state !== 'done') c[j.src] = (c[j.src] || 0) + 1; });
    return Object.keys(c).filter((k) => c[k] > 1);
  }, [jobs]);

  return (
    <main className="page anim">
      <div className="page-head">
        <div>
          <h1>Upload reports</h1>
        </div>
      </div>

      <div className="steps-guide simple-only" aria-label="How to upload">
        <span className={`sg ${day ? 'done' : 'now'}`}><i>{day ? '✓' : 1}</i><span><b>Choose the day</b><small>Or “+ Create day” for a new one.</small></span></span>
        <span className={`sg ${rid ? 'done' : day ? 'now' : ''}`}><i>{rid ? '✓' : 2}</i><span><b>Choose or create the Pick</b><small>Plant → “+ Create Pick”.</small></span></span>
        <span className={`sg ${rid ? 'now' : ''}`}><i>3</i><span><b>Upload each report</b><small>Drop the files (or a .zip) — the red “missing” cards show what is left.</small></span></span>
        <a className="sg" href="/dispatch/"><i>4</i><span><b>Go to Pick &amp; Dispatch</b><small>Then press Pick all matched.</small></span></a>
      </div>
      <DayPickBar day={day} setDay={setDay} rid={rid} setRid={setRid} toast={toast} refreshKey={barKey} onUploaded={() => { void loadStatus(); }} />
      <div className="adv-only"><UsedPallets canEdit={canEdit} toast={toast} /></div>
      <div className="adv-only"><KorberLess toast={toast} pickName={(w) => { const m = /^(\d{4})-(\d{2})-(\d{2})~([^~]*)~(\d+)$/.exec(w); return m ? `${m[3]}-${m[2]} · ${m[4] === '-' ? 'No plant' : m[4]} · Pick ${m[5]}` : /^\d{4}-W\d{2}/.test(w) ? `Week plan ${w}` : w; }} /></div>

      <div className="tabs" role="tablist" style={{ margin: '4px 0 2px' }}>
        <button role="tab" aria-selected={tab === 'upload'} className={tab === 'upload' ? 'on' : ''} onClick={() => setTab('upload')}>Upload reports</button>
        <button role="tab" aria-selected={tab === 'plans'} className={tab === 'plans' ? 'on' : ''} onClick={() => setTab('plans')}>Day plans in the system{weeks.length ? ` (${weeks.length})` : ''}</button>
      </div>

      {tab === 'plans' && (weeks.length > 0 ? <>
      {weeks.length > 0 && (
        <section className="card" aria-labelledby="wk-title">
          <h2 id="wk-title">Day plans in the system</h2>
          <div className="wk-list">
            {weeks.slice(0, 30).map((w, i) => (
              <div key={w.week} className="wk-row">
                <button type="button" className="linkish" onClick={() => setReportRid(w.week)} title="Open the plan report"><b>{roundName(w.week, plantNames)}</b></button>{i === 0 && <span className="pill accent">Latest</span>}
                <span className="muted">{w.start ? fmtDate(w.start) : 'no date'}</span>
                <span className="num">{fmt(w.lines)} lines · {fmt(w.done)} done</span>
                {/^\d{4}-\d{2}-\d{2}~[^~]*~\d+$/.test(w.week) && <button className="btn sm" onClick={() => setReportRid(w.week)}>📋 Report</button>}
                {user.role === 'admin' && <button className="btn sm danger" onClick={() => deleteWeek(w.week)}>Delete</button>}
                {isBossRole(user.role) && /^\d{4}-\d{2}-\d{2}~[^~]*~\d+$/.test(w.week) && <button className="btn sm danger" onClick={() => deleteWithHistory(w.week)} title="Delete this Pick with its plan, reports AND its pick history">Delete + history</button>}
              </div>
            ))}
          </div>
        </section>
      )}
      {reportRid && <PlanReport rid={reportRid} onClose={() => setReportRid(null)} />}
      </> : <div className="card empty"><strong>No day plans yet</strong><span>Upload a Pick&apos;s plan on the Upload reports tab.</span></div>)}

      {tab === 'upload' && <>

      <section className="card adv-only" aria-labelledby="tpl-title">
        <h2 id="tpl-title">Sample formats</h2>
        <div className="tpl-grid">
          {SRC_ORDER.map((s) => (
            <button key={s} type="button" className="tpl" onClick={() => downloadTemplate(s)}>
              <span className="tpl-ico" aria-hidden="true">XLSX</span>
              <span className="tpl-txt"><b>{TEMPLATES[s].title}</b><span>{TEMPLATES[s].file}</span></span>
              <span className="tpl-dl" aria-hidden="true">↓</span>
            </button>
          ))}
        </div>
      </section>



      {!canEdit ? <div className="notice info">Your account can view the dashboard. Ask an admin for editor access to upload.</div> : (
        <>
          <div
            className={`drop ${over ? 'over' : ''}`}
            role="button" tabIndex={0}
            onClick={() => input.current?.click()}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') input.current?.click(); }}
            onDragOver={(e) => { e.preventDefault(); setOver(true); }}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => { e.preventDefault(); setOver(false); if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files); }}
          >
            <strong>{reading ? <Loader inline label="Reading the file…" /> : 'Drop Excel files here, or click to choose'}</strong>
            <span className="muted">One workbook with all sheets (Day plan, ZMMBE) or separate files. .xlsx, .xls, .csv</span>
            <input ref={input} type="file" hidden multiple accept=".xlsx,.xlsm,.xls,.csv" onChange={(e) => { if (e.target.files?.length) addFiles(e.target.files); e.target.value = ''; }} />
          </div>

          {showReady && readyNow && (
            <div className="notice ok" style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <span>ZMMBE updated: <b>{fmt(readyNow.n)}</b> line{readyNow.n === 1 ? ' is' : 's are'} Ready to pull on {fmtDate(readyNow.week)} — they are on the Pick list now.</span>
              <Link className="btn sm primary" href="/dispatch/">Open Pick list →</Link>
            </div>
          )}
          {jobs.length > 0 && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <button className="btn primary" disabled={!ready} onClick={sendAll}>Upload {ready} sheet{ready === 1 ? '' : 's'}</button>
              <button className="btn" onClick={() => setJobs([])}>Clear list</button>
              {dupSrc.length > 0 && <span className="notice info" style={{ padding: '5px 10px' }}>{dupSrc.includes('plan') ? 'Several plan sheets: each merges into the plan without duplicates. ' : ''}{dupSrc.filter((x) => x !== 'plan').length ? `Several ${dupSrc.filter((x) => x !== 'plan').map((x) => SRC_INFO[x as Src].title).join(', ')} files: "Upload all" replaces the report with the first and adds the others to it — rows that repeat count once.` : ''}</span>}
            </div>
          )}

          {jobs.map((j) => j.pickSrc ? (
            <section key={j.id} className="card sheet">
              <div className="sheet-top">
                <div><h2>{j.sheet} <span className="muted" style={{ fontWeight: 400 }}>· {j.file}</span></h2>
                  <p className="sub" style={{ margin: 0 }}>{PICK_SRCS.find((x) => x.src === j.pickSrc)!.title} · {fmt(Math.max(0, j.grid.length - 1))} rows → {fileRid.current[j.file] || rid ? <b>{roundName(fileRid.current[j.file] || rid, plantNames)}</b> : (jobs.some((x) => x.file === j.file && x.autoPick) ? <b>the plan sheet&apos;s Pick</b> : <b>choose a Pick</b>)}</p></div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button className="btn primary" aria-busy={j.state === 'sending' || undefined} disabled={j.state === 'sending' || j.state === 'done'} onClick={() => send(j)}>{j.state === 'done' ? 'Uploaded ✓' : 'Upload'}</button>
                  <button className="btn" onClick={() => setJobs((js) => js.filter((x) => x.id !== j.id))}>Remove</button>
                </div>
              </div>
              {j.msg && <div className={`notice ${j.state === 'error' ? 'bad' : 'ok'}`}>{j.msg}</div>}
            </section>
          ) : (
            <div key={j.id}>
              {j.autoPick && j.state !== 'done' && <div className="notice info" style={{ marginBottom: 6 }}>📋 <b>{j.sheet}</b> → {j.autoPick.exists ? 'the existing' : 'a new'} Pick of <b>{j.autoPick.plant}</b> on <b>{fmtDate(j.autoPick.day)}</b> ({j.autoPick.name}). Its report columns (AVALABALE, ALRADY SEND, Pending, POSIBAL PENDING, QI, BLOCK, TRANSFER NOTE) are worked out from the Pick&apos;s ZMMBE and ZMM_TRR.</div>}
              <SheetCard job={j} rid={j.autoPick ? j.autoPick.rid : rid} ridLabel={j.autoPick ? `${j.autoPick.name} · ${fmtDate(j.autoPick.day)}${j.autoPick.exists ? '' : ' (new Pick)'}` : rid ? roundName(rid, plantNames) : ''} owners={owners} me={user.username} onChange={(p) => setJob(j.id, p)} onSend={() => send(j)} onRemove={() => setJobs((js) => js.filter((x) => x.id !== j.id))} />
            </div>
          ))}
        </>
      )}
      {history.length > 0 && (
        <section className="card adv-only" aria-labelledby="hist-title">
          <h2 id="hist-title">Recent uploads</h2>
          <p className="sub">Last {history.length} uploads, newest first.</p>
          <div className="wk-list">
            {history.map((h, i) => (
              <div key={i} className="wk-row"><span>{h.detail}</span><span className="num muted">{h.username} · {ago(h.at)}</span></div>
            ))}
          </div>
        </section>
      )}
      <div className="adv-only"><UploadedFiles toast={toast} /></div>
      </>}
    </main>
  );
}

/** Excel serial / ISO / dd.mm.yyyy → yyyy-mm-dd (or null). */
function toIsoDate(v: unknown): string | null {
  if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
  const s = String(v ?? '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null;
}
/** The weeks a plan sheet covers, with line counts and date range. */
function planWeeks(rows: Record<string, unknown>[]) {
  const m = new Map<string, { n: number; min: string; max: string }>();
  for (const r of rows) {
    const d = toIsoDate(r.date);
    if (!d) continue;
    const w = weekIdOf(d);
    const o = m.get(w) || { n: 0, min: d, max: d };
    o.n++; if (d < o.min) o.min = d; if (d > o.max) o.max = d;
    m.set(w, o);
  }
  return Array.from(m.entries()).sort(([a], [b]) => a.localeCompare(b));
}

/** Problems worth knowing before a plan goes in. */
function planChecks(rows: Record<string, unknown>[], fixedWeek: string, dayPlan = false) {
  const out: string[] = [];
  const usable = rows.filter((r) => /^[A-Za-z]{0,4}\d/.test(String(r.so ?? '').trim()) && String(r.li ?? '').trim() && String(r.item ?? '').trim());
  const noDate = usable.filter((r) => !toIsoDate(r.date)).length;
  const badQty = usable.filter((r) => !(Number(String(r.qty ?? '').replace(/,/g, '')) > 0)).length;
  const seen = new Map<string, number>();
  for (const r of usable) { const k = `${r.so}|${r.li}|${r.item}`; seen.set(k, (seen.get(k) || 0) + 1); }
  const dups = Array.from(seen.values()).filter((n) => n > 1).length;
  if (badQty) out.push(`${fmt(badQty)} line${badQty > 1 ? 's have' : ' has'} QTY 0 or blank`);
  if (noDate && !dayPlan) out.push(`${fmt(noDate)} line${noDate > 1 ? 's have' : ' has'} no readable date${fixedWeek ? '' : ' (they go to the current week)'}`);
  if (dups) out.push(`${fmt(dups)} SO / LI / Item combination${dups > 1 ? 's appear' : ' appears'} more than once`);
  if (fixedWeek) {
    const [mon, sun] = weekDays(fixedWeek);
    const outside = usable.filter((r) => { const d = toIsoDate(r.date); return d && (d < mon || d > sun); }).length;
    if (outside) out.push(`${fmt(outside)} line${outside > 1 ? 's are' : ' is'} dated outside ${fixedWeek} (${fmtDate(mon)} – ${fmtDate(sun)}) but will be saved to it`);
  }
  return out;
}
const wkLabel = (id: string) => { const [m, su] = weekDays(id); return `Week ${Number(id.slice(-2))} · ${fmtDate(m)} – ${fmtDate(su)}${id.slice(0, 4) !== todayLocal().slice(0, 4) ? ' ' + id.slice(0, 4) : ''}`; };

/** Preview formatting: Excel date serials as dates, long floats rounded. */
function show(v: unknown, id: string) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') {
    if (/date/.test(id) && v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
    return Number.isInteger(v) ? String(v) : String(Math.round(v * 1000) / 1000);
  }
  return String(v);
}

const r3n = (x: number) => Math.round(x * 1000) / 1000;
interface PlanPreview { owner?: string; planType?: string; days?: string[]; round?: number; added: number; updated: number; removed: number; kept: number; inFileDups: number; dupQty?: { so: string; li: string; item: string; date: string | null; was: number; now: number }[]; dupQtyCount?: number; lines: number; plant: string | null; mode: string }
/** A Pick's upload: the plan and ZMMBE go to the chosen Pick (rid). */
function planOpts(j: SheetJob, rid: string) {
  if (j.src !== 'plan') return { ...(j.stockMode === 'add' ? { mode: 'add' } : {}), ...(rid ? { rid } : {}) };
  return { rid, mode: j.mode === 'merge' ? 'merge' : 'replace-round', ...(j.owner ? { owner: j.owner } : {}) };
}
interface RoundInfo { id: string; plant: string | null; round: number; lines: number; qty: number; src_at: string | null; src_user: string | null }

function SheetCard({ job, rid, ridLabel, owners, me, onChange, onSend, onRemove }: { job: SheetJob; rid: string; ridLabel: string; owners: string[] | null; me: string; onChange: (p: Partial<SheetJob>) => void; onSend: () => void; onRemove: () => void }) {
  const fields = job.src ? FIELDS[job.src] : [];
  const width = Math.max(0, ...job.grid.slice(0, 50).map((r) => r?.length || 0));
  const header = job.map?.how === 'header' && job.map.headerRow !== undefined ? job.grid[job.map.headerRow] : null;
  const colName = (c: number) => `${colLetter(c)}${header && header[c] ? ' · ' + String(header[c]).slice(0, 18) : ''}`;
  const rows = useMemo(() => (job.src && job.map ? applyMapping(job.src, job.grid, job.map) : []), [job.src, job.map, job.grid]);
  const usable = job.src ? usableCount(job.src, rows) : 0;
  const checks = useMemo(() => (job.src === 'plan' ? planChecks(rows, '', true) : []), [job.src, rows]);
  // a Pick column (1, 2, 3 …): the lines of each Pick
  const picks = useMemo(() => {
    if (job.src !== 'plan') return [] as [number, number][];
    const m = new Map<number, number>();
    for (const r of rows) { const x = /\d+/.exec(String((r as Record<string, unknown>).pick ?? '')); const n = x ? Number(x[0]) : 0; m.set(n >= 1 && n <= 50 ? n : 0, (m.get(n >= 1 && n <= 50 ? n : 0) ?? 0) + 1); }
    return Array.from(m).filter(([n]) => n > 0).length ? Array.from(m).sort((a, b) => a[0] - b[0]) : [];
  }, [job.src, rows]);
  // ask the server what this upload would do (new / updated / removed) before it is sent
  const [preview, setPreview] = useState<PlanPreview | null>(null);
  const [previewErr, setPreviewErr] = useState('');
  useEffect(() => {
    if (job.src !== 'plan' || job.state === 'done' || !usable || !rid || picks.length) { setPreview(null); return; }
    let stop = false;
    const t = setTimeout(async () => {
      try {
        const r = await api<PlanPreview>('/api/upload', { method: 'POST', body: { src: 'plan', rows, dryRun: true, ...planOpts(job, rid) } });
        if (!stop) { setPreview(r); setPreviewErr(''); }
      } catch (e) { if (!stop) { setPreview(null); setPreviewErr(e instanceof Error ? e.message : ''); } }
    }, 350);
    return () => { stop = true; clearTimeout(t); };
  }, [job.src, job.state, job.mode, job.owner, rows, usable, rid]); // eslint-disable-line react-hooks/exhaustive-deps
  const missing = fields.filter((f) => f.required && (job.map?.cols[f.id] ?? -1) < 0);
  const how = job.map?.how === 'header' ? `header row ${(job.map.headerRow ?? 0) + 1}` : job.map?.how === 'keyed' ? 'your workbook layout (key in column A)' : 'SAP layout without key column';

  return (
    <section className="card sheet">
      <div className="sheet-top">
        <div>
          <h2>{job.sheet} <span className="muted" style={{ fontWeight: 400 }}>· {job.file}</span></h2>
          <p className="sub" style={{ margin: 0 }}>{job.src ? <>Columns found by {how}. {fmt(usable)} usable rows of {fmt(rows.length)}.</> : 'Choose what this sheet is, or skip it.'}</p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <select aria-label="Report type" value={job.src} onChange={(e) => { const src = e.target.value as Src | ''; onChange({ src, map: src ? detectMapping(src, job.grid) : null, state: 'ready', msg: undefined }); }}
            style={{ border: '1px solid var(--line-strong)', borderRadius: 6, padding: '6px 8px', background: 'var(--panel)' }}>
            <option value="">Skip this sheet</option>
            {SRC_ORDER.map((s) => <option key={s} value={s}>{SRC_INFO[s].title}</option>)}
          </select>
          <button className="btn primary" aria-busy={job.state === 'sending' || undefined} disabled={!job.src || !usable || missing.length > 0 || job.state === 'sending' || !rid} title={rid ? `Upload to ${ridLabel}` : 'Choose or create a Pick first'} onClick={onSend}>
            {job.state === 'sending' ? 'Uploading…' : job.state === 'done' ? 'Upload again' : 'Upload'}
          </button>
          <button className="btn sm" onClick={onRemove} aria-label="Remove">✕</button>
        </div>
      </div>

      {job.msg && <div className={`notice ${job.state === 'error' ? 'bad' : 'ok'}`}>{job.msg}</div>}
      {job.src && job.src !== 'plan' && job.state !== 'done' && (
        <div className="mode-pick" role="radiogroup" aria-label="How this report is saved">
          <label><input type="radio" checked={job.stockMode !== 'add'} onChange={() => onChange({ stockMode: 'replace' })} /> <b>Replace whole report</b> <span className="muted">— a fresh {SRC_INFO[job.src].title} export. Old rows are removed, nothing is counted twice.</span></label>
          <label><input type="radio" checked={job.stockMode === 'add'} onChange={() => onChange({ stockMode: 'add' })} /> <b>Add to current</b> <span className="muted">— another part of the same report (e.g. split by plant). Rows already there are updated, not duplicated.</span></label>
        </div>
      )}
      {job.src === 'plan' && job.state !== 'done' && (
        <div className="plan-opts">
          <div className="round-pick">
            <span>{rid ? <>All {fmt(usable)} lines go to <b>{ridLabel}</b>. The day, the plant and the Pick No come from the Pick chosen above.</> : <b>Choose or create a Pick above — the plan goes to that Pick.</b>}</span>
          </div>
          {owners && (
            <label className="plant-pick">Plan of
              <select value={job.owner || ''} onChange={(e) => onChange({ owner: e.target.value, state: 'ready', msg: undefined })}>
                <option value="">Me ({me})</option>
                {owners.filter((o) => o !== me).map((o) => <option key={o} value={o}>{o}</option>)}
              </select>
              <span className="muted">Admin / Head: upload this plan for a user. It becomes that user&apos;s plan.</span>
            </label>
          )}
          {rid && (
            <div className="mode-pick" role="radiogroup" aria-label="How to add this file">
              {([['replace-round', 'Replace the Pick\'s plan', 'The lines of this Pick are removed, then the file is added. Other Picks stay.'],
                ['merge', 'Add to the Pick\'s plan', 'Add new lines and update matching ones in this Pick. Nothing else is touched.']] as const).map(([v, label, help]) => {
                const cur = job.mode === 'merge' ? 'merge' : 'replace-round';
                return (
                  <label key={v} className={`mode ${cur === v ? 'on' : ''}`}>
                    <input type="radio" name={`mode-${job.id}`} value={v} checked={cur === v} onChange={() => onChange({ mode: v, state: 'ready', msg: undefined })} />
                    <b>{label}</b><span>{help}</span>
                  </label>
                );
              })}
            </div>
          )}
          <div className={`preview-counts ${previewErr ? 'bad' : ''}`} aria-live="polite">
            {previewErr ? previewErr : preview ? (
              <>
                <span className="pc new"><b>{fmt(preview.added)}</b> new</span>
                <span className="pc upd"><b>{fmt(preview.updated)}</b> updated</span>
                <span className="pc del"><b>{fmt(preview.removed)}</b> removed</span>
                <span className="pc keep"><b>{fmt(preview.kept)}</b> other lines kept</span>
                {preview.inFileDups > 0 && <span className="pc">{fmt(preview.inFileDups)} line{preview.inFileDups === 1 ? ' is' : 's are'} in the file twice — the last row is kept</span>}
                {preview.days?.length ? <span className="pc">Day plan {preview.days.map((d) => fmtDate(d)).join(', ')}{preview.round ? ` · Pick ${preview.round}` : ''}</span> : null}
                {preview.owner && preview.owner !== me ? <span className="pc">Plan of <b>{preview.owner}</b></span> : null}
                <span className="muted">No line is ever added twice: a line with the same SO, LI and Item in this Pick is updated.</span>
                {!!preview.dupQtyCount && (
                  <div className="notice warn dup-qty" style={{ width: '100%' }}>
                    <b>{preview.dupQtyCount} repeated SO / LI / Item row{preview.dupQtyCount === 1 ? '' : 's'}</b> — one line each, the QTYs added together (picked against the UR as one line):
                    <ul>{(preview.dupQty || []).map((d, i) => <li key={i}>{d.so} / {d.li} / {d.item} · {fmtDate(d.date)}: {fmt(d.was, 3)} + {fmt(r3n(d.now - d.was), 3)} = <b>{fmt(d.now, 3)}</b></li>)}</ul>
                    {preview.dupQtyCount > (preview.dupQty?.length || 0) && <span className="muted">… and {preview.dupQtyCount - (preview.dupQty?.length || 0)} more</span>}
                  </div>
                )}
              </>
            ) : <Loader inline label="Checking what this upload will change…" />}
          </div>
        </div>
      )}
      {picks.length > 0 && job.state !== 'done' && (
        <div className="notice info" style={{ margin: '6px 0' }}>
          <b>Pick column</b> — the lines go to {picks.map(([n, c]) => `${n ? `Pick ${n}` : 'the chosen Pick'} (${fmt(c)} line${c === 1 ? '' : 's'})`).join(', ')} of this day and plant, each picked on its own. Each of these Picks&apos; plan is replaced by its lines; the reports uploaded with this file go to every one of them.
          {!/^\d{4}-\d{2}-\d{2}~[^~]*~\d+$/.test(rid) && <> <b>Choose the day and plant (a Pick) first.</b></>}
        </div>
      )}
      {job.src === 'plan' && job.state !== 'done' && checks.length > 0 && (
        <div className="notice warn"><b>Check before uploading:</b> {checks.join(' · ')}.</div>
      )}
      {missing.length > 0 && <div className="notice bad">Pick a column for {missing.map((f) => f.label).join(', ')}.</div>}

      {job.src && job.map && (
        <details open={job.state !== 'done'}>
          <summary className="muted" style={{ cursor: 'pointer', marginBottom: 8 }}>Column mapping and preview</summary>
          <div className="maprow">
            {fields.map((f) => (
              <label key={f.id} className={f.required ? 'req' : ''}>
                <span>{f.label}</span>
                <select value={job.map!.cols[f.id] ?? -1} onChange={(e) => onChange({ map: { ...job.map!, cols: { ...job.map!.cols, [f.id]: Number(e.target.value) } }, state: 'ready' })}>
                  <option value={-1}>— none —</option>
                  {Array.from({ length: width }, (_, c) => <option key={c} value={c}>{colName(c)}</option>)}
                </select>
              </label>
            ))}
            <label>
              <span>First data row</span>
              <select value={job.map.start} onChange={(e) => onChange({ map: { ...job.map!, start: Number(e.target.value) }, state: 'ready' })}>
                {Array.from({ length: Math.min(20, job.grid.length) }, (_, r) => <option key={r} value={r}>Row {r + 1}</option>)}
              </select>
            </label>
          </div>
          <div className="preview" style={{ marginTop: 10 }}>
            <table>
              <thead><tr>{fields.filter((f) => (job.map!.cols[f.id] ?? -1) >= 0).map((f) => <th key={f.id}>{f.label}</th>)}</tr></thead>
              <tbody>
                {rows.slice(0, 8).map((r, i) => (
                  <tr key={i}>{fields.filter((f) => (job.map!.cols[f.id] ?? -1) >= 0).map((f) => <td key={f.id}>{show(r[f.id], f.id)}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  );
}

/** "2026-10-20~C064~2" → "20 Oct · SHADELINE · Pick 2" (a week id stays "Week 43") */
function roundName(w: string, names: Record<string, string>) {
  const m = /^(\d{4}-\d{2}-\d{2})~([^~]*)~(\d+)$/.exec(w);
  if (!m) return /W\d{2}$/.test(w) ? `Week ${Number(w.slice(-2))}` : w;
  const pl = m[2] === '-' ? 'No plant' : names[m[2]] || m[2];
  return `${fmtDate(m[1])} · ${pl} · Pick ${m[3]}`;
}
