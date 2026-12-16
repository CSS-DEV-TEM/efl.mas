'use client';
/**
 * v232: Email auto — keep this page open on one office PC. Each mail the Gmail script sends in (a plan and its reports) is
 * worked here, one at a time, the same way a person works it:
 *  1. (v235) the files are read and the mail is asked, reply all: MAS Active or MAS Kreeda, and which plant (the plants of both
 *     systems are listed; the plan's own plant is found first) — nothing is uploaded before that reply (or Confirm here),
 *  2. the Pick of that plant and day is made in that system (or the Pick of an earlier mail of the same thread is used), and
 *     the plan, ZMMBE and the pick reports are uploaded (as on the Uploads page); Packing Lists / manual picks → Picked pallets,
 *  3. when Plan, ZMMBE, ZINSR, Korber and ZROLLMGT are all there: the Pick's plan report goes to everyone on the mail with the
 *     Pick ID, and asks: Normal or Offsite pick, cut roll tally or not — Pick all matched waits for that reply (or Confirm here),
 *  4. then Pick all matched runs as chosen (the same code as the button, no OK box) and the Packing List is made,
 *  5. the Packing List is kept with the mail: the Gmail script replies all with it, and its share link opens it for anyone signed in.
 * A mail with missing reports waits: a reply in the same thread with them (or an upload on the Uploads page) goes on with it.
 */
import { mailCards } from '@/lib/simplecard';
import { useCallback, useEffect, useRef, useState } from 'react';
import Shell, { useShell } from '@/components/Shell';
import PickWorkspace, { type BotJob, type BotRun, type DayPL } from '@/components/PickWorkspace';
import { api, setDivOverride } from '@/lib/api';
import { WAY } from '@/components/MailSending';
import { askConfirm } from '@/lib/ask';
import { planReportBytes, type PlanReportRes } from '@/components/PlanReport';
import type { Line } from '@/lib/calc';
import { workbookBytes, PICK_SRCS } from '@/lib/pick';
import { b64ToFile, bytesToB64, missingOf, planInfo, readMail, splitUsed, uploadMail, type Div2, type InboxMail, type InboxOpts, type PlantRef } from '@/lib/emailauto';
import { checkUsed, chosenRows, saveUsed } from '@/lib/usedpallets';

const ON_KEY = 'mas-email-auto-on';
type PickJob = { rid: string; rows: Line[]; bot: BotJob };
const SYS = (d: Div2) => (d === 'kreeda' ? 'MAS Kreeda' : 'MAS Active');
const sq = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
const dmy = (d: string | null | undefined) => (d ? `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}` : '—');
const plantTxt = (p: PlantRef) => (p.name && sq(p.name) !== sq(p.code) ? `${p.code} (${p.name})` : p.code);

function Inner() {
  const { user, toast, subscribe } = useShell();
  const canRun = user.role === 'admin' || user.role === 'head' || user.role === 'editor';
  const [on, setOn0] = useState(() => { try { return localStorage.getItem(ON_KEY) === '1'; } catch { return false; } });
  const setOn = (v: boolean) => { setOn0(v); try { localStorage.setItem(ON_KEY, v ? '1' : '0'); } catch { /* */ } };
  const [mails, setMails] = useState<InboxMail[] | null>(null);
  const [keySet, setKeySet] = useState(true);
  const [kreedaOn, setKreedaOn] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState<number | null>(null);
  const [logs, setLogs] = useState<Record<number, string[]>>({});
  const [pick, setPick] = useState<PickJob | null>(null);
  const busyRef = useRef(false);
  const kreedaRef = useRef(false);

  const load = useCallback(async () => {
    try {
      const r = await api<{ key: boolean; kreeda?: boolean; mails: InboxMail[] }>('/api/inbox');
      setMails(r.mails); setKeySet(r.key); setKreedaOn(!!r.kreeda); kreedaRef.current = !!r.kreeda; setErr(''); return r.mails;
    } catch (e) { setErr(e instanceof Error ? e.message : 'Could not load.'); return null; }
  }, []);
  useEffect(() => { void load(); }, [load]);

  /** Pick all matched on one Pick, by the real Pick workspace; resolves with the run and (for the last Pick) the Packing List */
  // v234: never waits for ever — a Pick with no plan lines is not run, and after 30 min it gives up (the mail shows the error)
  const runPick = (rid: string, rows: Line[], plRids: string[] | null, kind: 'normal' | 'offsite', tally: boolean) => new Promise<{ run: BotRun; pl: Awaited<ReturnType<DayPL['run']>>; error?: string }>((done) => {
    const none: BotRun = { picked: 0, manual: 0, lines: 0, kind };
    if (!rows.length) { done({ run: none, pl: null, error: `${rid} has no plan lines` }); return; }
    let over = false;
    const t = setTimeout(() => { over = true; setPick(null); done({ run: none, pl: null, error: 'Pick all matched did not finish in 30 min — look at the Pick on the Pick & Dispatch page' }); }, 30 * 60000);
    setPick({ rid, rows, bot: { run: Date.now(), day: rid.slice(0, 10), pl: plRids ?? undefined, kind, tally, onDone: (r) => { if (over) return; clearTimeout(t); setPick(null); done(r); } } });
  });
  const rowsOf = async (rid: string) => (await api<{ rows: Line[] }>(`/api/pullplan?type=day&day=${rid.slice(0, 10)}&round=${encodeURIComponent(rid)}`)).rows || [];
  /** the plants of a system (this tab asks that system for a moment) */
  const plantsOf = async (d: Div2): Promise<PlantRef[] | null> => {
    if (d === 'kreeda' && !kreedaRef.current) return null;
    setDivOverride(d);
    try { return (await api<{ plants: PlantRef[] }>('/api/plants')).plants; } catch { return null; } finally { setDivOverride(null); }
  };

  const work = useCallback(async (m: InboxMail, all: InboxMail[]) => {
    const lines: string[] = [];
    const log = (s: string) => { lines.push(s); setLogs((x) => ({ ...x, [m.id]: [...lines] })); };
    const o: InboxOpts = { ...(m.opts || {}) };
    const state = (status: string, note: string, rid?: string | null, opts?: InboxOpts) => api('/api/inbox/state', { method: 'POST', body: { id: m.id, status, note, rid: rid ?? null, ...(opts ? { opts } : {}) } });
    const got = await api<{ ok: boolean }>('/api/inbox/state', { method: 'POST', body: { id: m.id, status: 'working', take: true } });
    if (!got.ok) return; // another Email auto page has it
    setBusy(m.id);
    try {
      // the Pick: of an earlier mail of this thread (a Pick deleted by a DELETE reply is not used again), or made from the plan
      const thread = m.thread_id ? all.filter((x) => x.thread_id === m.thread_id && x.id !== m.id && x.rid && !['delete', 'deleted', 'gone'].includes(x.status)).sort((a, b) => b.id - a.id) : [];
      const div: Div2 = o.div ?? thread[0]?.opts?.div ?? 'active';
      // v234: DELETE reply — the Pick(s) of the thread are deleted with their picks (as Delete on the Uploads page: Admin / Head)
      if (m.status === 'delete') {
        setDivOverride(div);
        const rids = (m.rid || '').split(',').filter(Boolean);
        const done: string[] = [];
        for (const r of rids) {
          const x = await api<{ picks: number; rolls: number }>(`/api/rounds?rid=${encodeURIComponent(r)}&history=1`, { method: 'DELETE' });
          done.push(`${r}${x.picks ? ` (${x.picks} pick${x.picks === 1 ? '' : 's'}, ${x.rolls} roll${x.rolls === 1 ? '' : 's'})` : ''}`);
          log(`Deleted ${done[done.length - 1]} in ${SYS(div)}`);
        }
        const note = `Pick deleted in ${SYS(div)}: ${done.join(', ')} — asked by ${m.from_addr}.`;
        await state('deleted', note);
        for (const x of all.filter((y) => y.id !== m.id && y.rid && y.rid.split(',').some((r) => rids.includes(r)) && !['deleted', 'gone'].includes(y.status))) await api('/api/inbox/state', { method: 'POST', body: { id: x.id, status: 'gone', note: `Its Pick was deleted (mail #${m.id})` } });
        toast(`Email auto: ${note}`);
        return;
      }
      let targets: string[] = (m.rid || thread[0]?.rid || '').split(',').filter(Boolean);
      let rid = targets[0] || null;
      const src = m.files.filter((f) => !f.kind);
      if (src.length && (m.status === 'new' || m.status === 'upload')) {
        log(`Mail “${m.subject}” from ${m.from_addr}`);
        const files: File[] = [];
        for (const f of src) { const r = await api<{ name: string; mime: string; b64: string }>(`/api/inbox/file?id=${f.id}`); files.push(b64ToFile(r.b64, r.name, r.mime)); }
        const { used, rest } = await splitUsed(files, m.subject, log);
        const jobs = await readMail(rest, log);
        const plan = jobs.find((j) => j.kind === 'plan');
        // v235: a mail with no Pick yet asks first: MAS Active or MAS Kreeda, and which plant — nothing is uploaded before the reply
        if (!rid && m.status === 'new') {
          if (!plan && !used.length) {
            const n = jobs.length ? 'No plan in this mail, and no earlier mail of this thread made a Pick — send the plan first (the reports can come in a reply to it).' : 'No plan, report or Packing List could be read in this mail.';
            log(n); await state(jobs.length ? 'waiting' : 'error', n); return;
          }
          const plants: Partial<Record<Div2, PlantRef[]>> = {};
          for (const d of ['active', 'kreeda'] as Div2[]) { const p = await plantsOf(d); if (p) plants[d] = p; }
          const info = plan ? planInfo(plan) : null;
          if (info && info.plants.length > 1) { const n = `The plan has more than one plant (${info.plants.slice(0, 5).join(', ')}) — send one plant per mail.`; log(n); await state('error', n); return; }
          if (plan && !info?.day) { const n = 'The plan has no Date — fill its Date column.'; log(n); await state('error', n); return; }
          // the plan's plant in either system (MAS Active first)
          let found: { div: Div2; plant: string | null } = { div: 'active', plant: null };
          for (const d of ['active', 'kreeda'] as Div2[]) {
            const hit = info?.plants[0] ? plants[d]?.find((p) => sq(p.code) === sq(info.plants[0]) || (p.name && sq(p.name) === sq(info.plants[0]))) : null;
            if (hit) { found = { div: d, plant: hit.code.toUpperCase() }; break; }
          }
          // v250: the plan's plant is not known (or no plan): what the AI read in the mail's text — still asked, the person confirms
          const hint = o.aiHint ?? null;
          let byAi = false;
          if (hint && !found.plant) {
            const hd = hint.div && plants[hint.div] ? hint.div : null;
            if (plan && hint.plant) { const d2 = hd ?? (['active', 'kreeda'] as Div2[]).find((d) => plants[d]?.some((p) => p.code.toUpperCase() === hint.plant)) ?? null; if (d2 && plants[d2]?.some((p) => p.code.toUpperCase() === hint.plant)) { found = { div: d2, plant: hint.plant }; byAi = true; } }
            else if (!plan && hd) { found = { div: hd, plant: null }; byAi = true; }
          }
          const aiSays = hint ? [hint.div ? SYS(hint.div) : '', hint.plant ?? '', hint.day ? dmy(hint.day) : '', hint.kind ? hint.kind.toUpperCase() : '', hint.tally === false ? 'NO TALLY' : hint.tally ? 'TALLY' : ''].filter(Boolean).join(' · ') : '';
          const aiDiff = !!(hint && plan && ((hint.plant && found.plant && hint.plant !== found.plant) || (hint.day && info?.day && hint.day !== info.day)));
          const reps = jobs.filter((j) => j.kind !== 'plan').map((j) => (j.kind === 'pick' ? PICK_SRCS.find((p) => p.src === j.pickSrc)?.title ?? j.pickSrc : j.kind.toUpperCase()));
          const ex = (d: Div2) => plants[d]?.find((p) => p.code.toUpperCase() !== found.plant)?.code ?? plants[d]?.[0]?.code ?? 'PLANT';
          const ask = [
            `Please confirm before the upload — reply to this mail (reply all) with one line.`,
            ``,
            `Found in the files:`,
            plan ? `  Plan: ${plan.file.name} — ${info!.lines} lines · day ${dmy(info!.day)} · plant “${info!.plants[0] ?? '—'}”` : `  Plan: none`,
            reps.length ? `  Reports: ${reps.join(', ')}` : '',
            used.length ? `  Picked pallets (Packing List / manual pick): ${used.map((u) => u.file).join(', ')}` : '',
            ``,
            aiSays ? `🤖 AI read the mail's text: ${aiSays}${hint?.note ? ` — ${hint.note}` : ''}${aiDiff ? '  ⚠ not the same as the plan file — check' : ''}` : '',
            plan ? (found.plant ? `The system found: ${SYS(found.div)} · ${found.plant} · ${dmy(info!.day)}${byAi ? ' (plant from the mail text — check)' : ''}` : `The plan’s plant “${info!.plants[0] ?? '—'}” is not a plant of ${plants.kreeda ? 'either system' : 'MAS Active'} — reply with the system and the plant.`) : `Only picked pallets: which system?`,
            ``,
            ...(['active', 'kreeda'] as Div2[]).filter((d) => plants[d]).map((d) => `Plants in ${SYS(d)}: ${plants[d]!.map(plantTxt).join(', ') || '(none yet)'}`),
            ``,
            `Reply:`,
            plan
              ? (found.plant ? `  OK  → ${SYS(found.div)} · ${found.plant}` : '')
              : `  OK  → ${SYS(found.div)}`,
            plan ? `  ACTIVE <plant>  → e.g. ACTIVE ${ex('active')}` : `  ACTIVE  → MAS Active`,
            plants.kreeda ? (plan ? `  KREEDA <plant>  → e.g. KREEDA ${ex('kreeda')}` : `  KREEDA  → MAS Kreeda`) : '',
            plan ? `You can add NORMAL or OFFSITE, and TALLY or NO TALLY, now too (asked again before the Pick runs).${hint?.kind || hint?.tally === false ? ` The mail says ${[hint.kind?.toUpperCase(), hint.tally === false ? 'NO TALLY' : ''].filter(Boolean).join(' ')} — add it to your reply to use it.` : ''}` : '',
            `To stop, do not reply (or reply DELETE after the Pick is made).`,
          ].filter((x, i, a) => x !== '' || (a[i - 1] !== '' && i > 0)).join('\n');
          const no: InboxOpts = { ...o, stage: 'check', detected: found, div: found.div, plant: found.plant, day: info?.day ?? null, plants, usedOnly: !plan, ask, err: null };
          await state('check', plan ? `Asked: system and plant (found ${found.plant ? `${SYS(found.div)} · ${found.plant}` : 'no plant'}) — reply OK / ACTIVE <plant> / KREEDA <plant>, or Confirm here.` : 'Asked: which system for the picked pallets — reply OK / ACTIVE / KREEDA, or Confirm here.', null, no);
          log('Asked everyone on the mail: MAS Active or MAS Kreeda, and the plant — nothing is uploaded before the reply.');
          return;
        }
        // in the chosen system from here
        setDivOverride(div);
        for (const u of used) {
          const p = await checkUsed(u.file, u.sheets);
          if (!chosenRows(p).length) { log(`${u.file}: every pallet is in ${SYS(div)} already — nothing saved`); continue; }
          const r = await saveUsed(p);
          log(`${u.file} → ${SYS(div)}: ${r.pallets} pallet${r.pallets === 1 ? '' : 's'} · ${r.qty.toFixed(2)} QTY saved as picked${r.dup ? ` · ${r.dup} already there` : ''}${r.over ? ` · ${r.over} over the pallet` : ''}${r.unknown ? ` · ${r.unknown} not in Korber` : ''}`);
        }
        if (used.length && !jobs.length) { await state('done', `Picked pallets saved in ${SYS(div)} — ${lines.slice(-used.length).join(' · ')}`, null, { ...o, div }); return; }
        if (plan && !rid) {
          if (!o.plant || !o.day) { const n = 'No plant / day chosen — reply to the question with the plant.'; log(n); await state('error', n); return; }
          const r = await api<{ rid: string; pick_uid?: string | null }>('/api/rounds', { method: 'POST', body: { day: o.day, plant: o.plant } });
          rid = r.rid; targets = [rid];
          await state('working', 'Uploading…', rid, { ...o, div });
          log(`New Pick in ${SYS(div)}: ${rid}${r.pick_uid ? ` · Pick ID ${r.pick_uid}` : ''} (plant ${o.plant}, day ${o.day})`);
        }
        if (!rid) { const n = 'No plan in this mail, and no earlier mail of this thread made a Pick — send the plan first (the reports can come in a reply to it).'; log(n); await state('waiting', n); return; }
        targets = await uploadMail(jobs, rid, log, targets);
      }
      if (!rid) { await state('waiting', 'No Pick yet — send the plan.'); return; }
      setDivOverride(div);
      // every report there? (a mail waits for the rest: a reply in the thread, or an upload on the Uploads page)
      const miss = Array.from(new Set((await Promise.all(targets.map(missingOf))).flat()));
      if (miss.length) { const n = `Waiting for: ${miss.join(', ')} — reply to this mail with them (or upload them on the Uploads page).`; log(n); await state('waiting', n, targets.join(','), { ...o, div }); return; }
      const earlier = async (note: string) => { for (const x of thread.filter((y) => y.status === 'waiting' || y.status === 'confirm' || y.status === 'check')) await api('/api/inbox/state', { method: 'POST', body: { id: x.id, status: 'skip', note } }); };
      if (m.status !== 'go') {
        // v233: the plan report of each Pick, to everyone on the mail with the Pick ID — v235: and asks Normal / Offsite, tally
        const files: { name: string; b64: string }[] = []; const sums: string[] = [];
        for (const t of targets) {
          const r = await api<PlanReportRes>(`/api/plan-report?rid=${encodeURIComponent(t)}`);
          files.push({ name: `${r.name}.xlsx`, b64: bytesToB64(await planReportBytes(r)) });
          sums.push(`${r.name}: ${r.totals.lines} lines · QTY ${r.totals.qty.toFixed(3)} · ${r.totals.possibleLines} possible pending · QI ${r.totals.qi.toFixed(3)} · Block ${r.totals.block.toFixed(3)}`);
        }
        const st = await api<{ settings: { allowOffsite?: boolean; defaultPickKind?: 'normal' | 'offsite' } }>('/api/settings').catch(() => ({ settings: {} as { allowOffsite?: boolean; defaultPickKind?: 'normal' | 'offsite' } }));
        const allowOffsite = st.settings.allowOffsite !== false;
        const kindDefault: 'normal' | 'offsite' = o.kind ?? (allowOffsite && st.settings.defaultPickKind === 'offsite' ? 'offsite' : 'normal');
        const tallyDefault = o.tally ?? true;
        const plantNow = o.plant ?? targets[0].split('~')[1] ?? '';
        const okSays = kindDefault === 'offsite' ? 'OFFSITE pick (the last roll cut to the exact QTY; no tally)' : `NORMAL pick, ${tallyDefault ? 'with' : 'no'} cut roll tally`;
        const ask = [
          `Plan report attached — ${sums.join(' | ')}.`,
          `System: ${SYS(div)} · Plant ${plantNow} · Day ${dmy(targets[0].slice(0, 10))}`,
          ``,
          `Before Pick all matched runs, reply (reply all) with one line:`,
          `  OK  → ${okSays}`,
          `  OK NORMAL TALLY  → Normal pick, cut roll balances tallied to other SO lines`,
          `  OK NORMAL NO TALLY  → Normal pick, cut roll balances not tallied`,
          allowOffsite ? `  OK OFFSITE  → Offsite pick (the last roll cut to the exact QTY; no tally)` : `  (Offsite pick is turned off in ${SYS(div)} — Settings → Pick rules)`,
          `  DELETE  → delete this Pick`,
        ].join('\n');
        const no: InboxOpts = { ...o, stage: 'confirm', div, allowOffsite, kindDefault, kind: o.kind, tally: o.tally, ask, err: null };
        const note = `${sums.join(' | ')} — reply OK (Normal / Offsite, tally) to run Pick all matched, or Confirm here.`;
        const r = await api<{ picks: { rid: string; pick_id: string | null }[] }>('/api/inbox/report', { method: 'POST', body: { id: m.id, rid: targets.join(','), files, note, opts: no } });
        log(`Plan report${files.length > 1 ? 's' : ''} made (${files.map((f) => f.name).join(', ')}) — Pick ID ${r.picks.map((x) => x.pick_id || x.rid).join(', ')}. Asked everyone: Normal / Offsite, cut roll tally; Pick all matched runs after the reply.`);
        await earlier(`Went on in mail #${m.id}`);
        return;
      }
      // Pick all matched on each Pick as chosen, then one Packing List of them all
      const kind: 'normal' | 'offsite' = o.kind ?? o.kindDefault ?? 'normal';
      const tally = kind === 'offsite' ? false : o.tally !== false;
      let picked = 0, manual = 0; let pl: Awaited<ReturnType<DayPL['run']>> = null; let perr = '';
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        log(`Pick all matched — ${t} · ${SYS(div)} · ${kind === 'offsite' ? 'Offsite' : 'Normal'}${kind === 'offsite' ? '' : tally ? ' · cut roll tally' : ' · no tally'}…`);
        const r = await runPick(t, await rowsOf(t), i === targets.length - 1 ? targets : null, kind, tally);
        picked += r.run.picked; manual += r.run.manual;
        log(`${t}: ${r.run.picked} line${r.run.picked === 1 ? '' : 's'} picked, ${r.run.manual} left for manual (${r.run.kind})${r.error ? ` — ${r.error}` : ''}`);
        if (r.error) perr = r.error;
        if (i === targets.length - 1) pl = r.pl;
      }
      const note = `${SYS(div)} · Pick ${targets.join(', ')} · ${kind === 'offsite' ? 'Offsite' : 'Normal'}${kind === 'offsite' ? '' : tally ? ' · tally' : ' · no tally'}: ${picked} line${picked === 1 ? '' : 's'} picked, ${manual} left for manual${pl?.issues ? ` · ${pl.issues} Packing List check${pl.issues === 1 ? '' : 's'} to look at` : ''}${pl?.tallied ? ` · ${pl.tallied} cut roll balance${pl.tallied === 1 ? '' : 's'} tallied` : ''}${perr ? ` · ${perr}` : ''}`;
      if (pl) {
        const r = await api<{ link: string }>('/api/inbox/pl', { method: 'POST', body: { id: m.id, rid: targets.join(','), name: pl.file, b64: bytesToB64(workbookBytes(pl.wb)), note, cards: await mailCards(targets) } });
        log(`Packing List ${pl.file} kept — the Gmail script replies with it · ${r.link}`);
      } else { log('Nothing was picked: no Packing List.'); await state('done', `${note} — nothing picked, no Packing List.`, targets.join(',')); }
      // the earlier mails of this thread that waited are done with this one
      await earlier(`Done with mail #${m.id}`);
      toast(`Email auto: ${note}`);
    } catch (e) {
      const n = e instanceof Error ? e.message : 'failed';
      log(`Stopped: ${n}`); await state('error', n).catch(() => {});
    } finally { setDivOverride(null); setBusy(null); void load(); }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, toast]);

  // the loop: a new mail (live), or every 30 s; one mail at a time; waiting mails are looked at again
  const tick = useCallback(async () => {
    if (!on || !canRun || busyRef.current) return;
    busyRef.current = true;
    try {
      const all = await load();
      const next = (all || []).filter((m) => ['new', 'upload', 'go', 'delete'].includes(m.status) || (m.status === 'waiting' && m.rid)).sort((a, b) => a.id - b.id);
      for (const m of next) await work(m, all || []);
    } finally { busyRef.current = false; }
  }, [on, canRun, load, work]);
  useEffect(() => {
    if (!on) return;
    void tick();
    const t = setInterval(() => { void tick(); }, 30000);
    const off = subscribe((msg) => { if (msg.type === 'inbox') void tick(); });
    return () => { clearInterval(t); off(); };
  }, [on, tick, subscribe]);

  /** Run again / Confirm here: then the mail is worked at once, on this PC */
  const again = async (m: InboxMail, how?: { status: 'upload' | 'go'; opts: InboxOpts; note: string }) => {
    await api('/api/inbox/state', { method: 'POST', body: how ? { id: m.id, status: how.status, note: how.note, opts: how.opts } : { id: m.id, status: m.status === 'waiting' ? 'waiting' : 'new', note: 'Run again' } });
    const all = await load();
    const x = all?.find((y) => y.id === m.id);
    if (!x || busyRef.current) { toast('Email auto is busy — it runs this mail next.'); return; }
    busyRef.current = true;
    try { await work(x, all!); } finally { busyRef.current = false; }
  };
  // v237: old mails (e.g. a new Gmail filter labelled them) — skipped, nothing uploaded or replied
  const skipAll = async () => {
    const n = (mails || []).filter((m) => ['new', 'check', 'waiting', 'loading'].includes(m.status)).length;
    if (!(await askConfirm(`Skip all ${n} mail${n === 1 ? '' : 's'} not started (new / asked / waiting)? Nothing is uploaded or replied for them.`))) return;
    try { const r = await api<{ skipped: number }>('/api/inbox/skip-all', { method: 'POST', body: {} }); toast(`${r.skipped} mail${r.skipped === 1 ? '' : 's'} skipped`); void load(); }
    catch (e) { toast(e instanceof Error ? e.message : 'Could not skip.'); }
  };
  const pill = (s: string) => ({ new: 'accent', check: 'warn', upload: 'accent', waiting: 'warn', working: 'accent', confirm: 'warn', go: 'accent', delete: 'bad', deleted: 'bad', gone: '', done: 'ok', error: 'bad', skip: '', answer: 'ok', loading: 'accent', mailpl: 'ok' } as Record<string, string>)[s] ?? '';
  const gmailWait = (m: InboxMail) => !m.reply_at && !!m.opts?.sent?.waiting;
  const sentBad = (m: InboxMail) => !!m.reply_at && !!m.opts?.sent && !m.opts.sent.ok && !!m.opts.sent.err;
  const resend = async (m: InboxMail) => {
    try {
      const r = await api<{ direct?: { ok: boolean; via?: string; err?: string; skipped?: string } }>('/api/inbox/resend', { method: 'POST', body: { id: m.id } });
      toast(r.direct?.ok ? `Sent by ${WAY[String(r.direct.via)] ?? r.direct.via} ✓` : 'Sent again — the Gmail script sends it on its next run');
      void load();
    }
    catch (e) { toast(e instanceof Error ? e.message : 'Could not send again'); }
  };
  const said = (s: string) => ({ check: 'waiting for system / plant', upload: 'confirmed — uploading', confirm: 'waiting for OK', go: 'confirmed', delete: 'to delete', deleted: 'Pick deleted', gone: 'Pick deleted', answer: 'data sent', loading: 'receiving files…', mailpl: 'PL to mail' } as Record<string, string>)[s] ?? s;

  return (
    <main className="page anim ea-page">
      <div className="page-head">
        <div>
          <h1>Email auto</h1>
          <p className="muted" style={{ margin: 0 }}>Plans and reports mailed to the planner&apos;s Gmail (label set in the Gmail script): the mail is asked <b>which system and plant</b>, then uploaded; the plan report asks <b>Normal / Offsite and cut roll tally</b>, then <b>Pick all matched</b> runs and the Packing List goes back as a reply and a share link. Keep this page open on one PC. Which mail for which task: <a href="/mail-guide/">Email guide</a>.</p>
        </div>
        {canRun && <label className={`hk-switch${on ? ' on ea-on' : ''}`}><input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} aria-label="Run Email auto on this PC" /><span>{on ? 'Running on this PC' : 'Off on this PC'}</span></label>}
      </div>
      {!keySet && <div className="notice warn">No Email auto key yet — the Admin makes it in <b>Settings → Email auto</b> and puts it in the Gmail script.</div>}
      {err && <div className="notice bad">{err}</div>}
      {on && <div className="notice ok small">This page works the mails while it is open. If the PC sleeps or the tab is closed, the mails wait and are worked when it is open again.</div>}

      {pick && (
        <section className="card ea-run" aria-live="polite">
          <h2>Picking {pick.rid}…</h2>
          <PickWorkspace week={pick.rid} rows={pick.rows as never} canEdit toast={toast} reload={() => { void rowsOf(pick.rid).then((rows) => setPick((p) => (p && p.rid === pick.rid ? { ...p, rows } : p))); }} label={pick.rid} bot={pick.bot} />
        </section>
      )}

      <section className="card">
        <div className="table-head"><h2>Mails</h2>
          <span style={{ display: 'flex', gap: 8 }}>
            {canRun && (mails || []).some((m) => ['new', 'check', 'waiting', 'loading'].includes(m.status)) && <button className="btn sm" onClick={() => void skipAll()} title="Old mails a new Gmail filter labelled: nothing is uploaded or replied for them">Skip all not started ({(mails || []).filter((m) => ['new', 'check', 'waiting', 'loading'].includes(m.status)).length})</button>}
            <button className="btn sm" onClick={() => void load()}>↻</button>
          </span>
        </div>
        {!mails ? <p className="muted">Loading…</p> : !mails.length ? <p className="muted">No mail yet.</p> : (
          <div className="ea-list">{mails.map((m) => (
            <article key={m.id} className={`ea-mail s-${m.status}`}>
              <header>
                <span className={`pill ${sentBad(m) ? 'bad' : gmailWait(m) ? 'warn' : pill(m.status)}`}>{busy === m.id ? 'working…' : sentBad(m) ? 'Not sent' : gmailWait(m) ? 'Waiting · Gmail limit' : m.status === 'mailpl' && m.reply_at ? (m.opts?.sent?.ok ? `PL mailed ✓${m.opts.direct?.ok ? ` · ${WAY[String(m.opts.direct.via)] ?? ''}` : ''}` : 'PL mailed') : m.status === 'mailpl' ? 'PL to mail…' : said(m.status)}</span>
                <b>{m.subject || '(no subject)'}</b>
                <small className="muted">{m.from_addr} · {new Date(m.at).toLocaleString()}</small>
                {m.opts?.div && <span className={`pill ${m.opts.div === 'kreeda' ? 'warn' : ''}`}>{SYS(m.opts.div)}</span>}
              </header>
              <div className="ea-files">{m.files.map((f) => <span key={f.id} className={`chip${f.kind === 'pl' ? ' ea-pl' : f.kind === 'rep' ? ' ea-rep' : ''}`}>{f.kind === 'pl' ? '📦 ' : f.kind === 'rep' ? '📋 ' : ''}{f.name}</span>)}</div>
              {!!m.picks?.length && <div className="small">{m.picks.map((x) => <span key={x.rid} className="ea-pick">Pick ID <b className="mono">{x.pick_id || '—'}</b> <span className="mono muted">{x.rid}</span></span>)}</div>}
              {m.note && <div className="small muted">{m.note}</div>}
              {sentBad(m) && <div className="notice bad small">Gmail did not send it: {m.opts?.sent?.err}</div>}
              {gmailWait(m) && <div className="notice warn small">Gmail&apos;s daily sending limit is used up — MAS Mailer sends it in a minute if it is running on a PC; if not, it waits in the queue and goes by itself when the limit resets (within 24 hours). Nothing to do.</div>}
              {m.opts?.direct?.pending && !m.reply_at && <div className="notice small">Sending…</div>}
              {m.opts?.direct && !m.opts.direct.ok && !m.opts.direct.pending && !m.reply_at && <div className="notice warn small">The system could not send it ({m.opts.direct.err}) — the Gmail script sends it on its next run.</div>}
              {m.status === 'done' && m.opts?.direct?.ok && <div className="small muted">Packing List to the saved addresses: sent by {WAY[String(m.opts.direct.via)] ?? m.opts.direct.via} ✓</div>}
              {canRun && m.reply_at && ['mailpl', 'compose'].includes(m.status) && (
                <div className="row small">
                  <button className="btn sm" disabled={busy === m.id} onClick={() => void resend(m)} title="The Gmail script sends it again on its next run (within a few minutes)">↻ Send again</button>
                  {!m.opts?.sent && <span className="muted">Did it not arrive? The Gmail script only says “sent” — make the script again (Settings → Email auto) to see Gmail&apos;s own errors here.</span>}
                </div>
              )}
              {m.opts?.err && (m.status === 'check' || m.status === 'confirm') && <div className="notice warn small">Last reply not understood: {m.opts.err}</div>}
              {m.link && <div className="small ea-link"><a href={m.link} target="_blank" rel="noreferrer">Packing List link</a> <button className="btn sm" onClick={() => { void navigator.clipboard?.writeText(m.link!); toast('Link copied'); }}>Copy</button>{m.reply_at ? <span className="muted"> · replied {new Date(m.reply_at).toLocaleString()}</span> : <span className="muted"> · reply on the next Gmail script run</span>}</div>}
              {logs[m.id] && <details className="sp-more" open={busy === m.id}><summary>Steps</summary><ol className="ea-log">{logs[m.id].map((s, i) => <li key={i}>{s}</li>)}</ol></details>}
              {canRun && m.status === 'check' && <CheckForm m={m} kreeda={kreedaOn} user={user.username} onGo={(how) => void again(m, how)} />}
              {canRun && m.status === 'confirm' && <ConfirmForm m={m} user={user.username} onGo={(how) => void again(m, how)} />}
              {canRun && (m.status === 'error' || m.status === 'waiting') && (m.files.length > 0 || !!m.rid) && <button className="btn sm" onClick={() => void again(m)}>Run again</button>}
            </article>
          ))}</div>
        )}
      </section>
    </main>
  );
}

type Go = (how: { status: 'upload' | 'go'; opts: InboxOpts; note: string }) => void;

/** v235: confirm here — the system and plant (and day) before the upload */
function CheckForm({ m, kreeda, user, onGo }: { m: InboxMail; kreeda: boolean; user: string; onGo: Go }) {
  const o = m.opts || {};
  const [div, setDiv] = useState<Div2>(o.div ?? 'active');
  const list = o.plants?.[div] ?? [];
  const [plant, setPlant] = useState<string>(o.plant ?? '');
  const [day, setDay] = useState<string>(o.day ?? '');
  const okPlant = o.usedOnly || list.some((p) => p.code.toUpperCase() === plant.toUpperCase());
  return (
    <div className="ea-acts ea-form">
      <label className="small">System <select value={div} onChange={(e) => { const d = e.target.value as Div2; setDiv(d); if (!(o.plants?.[d] ?? []).some((p) => p.code.toUpperCase() === plant.toUpperCase())) setPlant(''); }}>
        <option value="active">MAS Active</option>{(kreeda && o.plants?.kreeda) && <option value="kreeda">MAS Kreeda</option>}
      </select></label>
      {!o.usedOnly && <>
        <label className="small">Plant <select value={plant.toUpperCase()} onChange={(e) => setPlant(e.target.value)}>
          <option value="">— choose —</option>{list.map((p) => <option key={p.code} value={p.code.toUpperCase()}>{plantTxt(p)}</option>)}
        </select></label>
        <label className="small">Day <input type="date" value={day} onChange={(e) => setDay(e.target.value)} /></label>
      </>}
      <button className="btn primary sm" disabled={!okPlant || (!o.usedOnly && !day)} onClick={() => onGo({ status: 'upload', opts: { ...o, div, plant: o.usedOnly ? null : plant.toUpperCase(), day: o.usedOnly ? null : day, err: null }, note: `Confirmed by ${user} (Email auto page): ${SYS(div)}${o.usedOnly ? '' : ` · ${plant.toUpperCase()} · ${dmy(day)}`}` })}>✓ Confirm &amp; upload</button>
      <span className="muted small">{m.reply_at ? `Asked on the mail ${new Date(m.reply_at).toLocaleString()} — or wait for the reply` : 'The question goes on the next Gmail script run'}</span>
    </div>
  );
}

/** v235: confirm here — Normal / Offsite and cut roll tally, then Pick all matched */
function ConfirmForm({ m, user, onGo }: { m: InboxMail; user: string; onGo: Go }) {
  const o = m.opts || {};
  const [kind, setKind] = useState<'normal' | 'offsite'>(o.kind ?? o.kindDefault ?? 'normal');
  const [tally, setTally] = useState(o.tally ?? true);
  return (
    <div className="ea-acts ea-form">
      <label className="small">Pick <select value={kind} onChange={(e) => setKind(e.target.value as 'normal' | 'offsite')}>
        <option value="normal">Normal</option>{o.allowOffsite !== false && <option value="offsite">Offsite</option>}
      </select></label>
      <label className="small"><input type="checkbox" checked={kind === 'normal' && tally} disabled={kind === 'offsite'} onChange={(e) => setTally(e.target.checked)} /> Tally cut roll balances</label>
      <button className="btn primary sm" onClick={() => onGo({ status: 'go', opts: { ...o, kind, tally: kind === 'offsite' ? false : tally, err: null }, note: `Confirmed by ${user} (Email auto page): ${kind === 'offsite' ? 'Offsite' : `Normal · ${tally ? 'tally' : 'no tally'}`}` })}>✓ Confirm &amp; run Pick all matched</button>
      <span className="muted small">{m.reply_at ? `Plan report sent ${new Date(m.reply_at).toLocaleString()} — or wait for the reply` : 'The plan report goes on the next Gmail script run'}</span>
    </div>
  );
}

export default function Page() { return <Shell><Inner /></Shell>; }
