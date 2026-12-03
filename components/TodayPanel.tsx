'use client';
/**
 * v246: the top of the Day plan (the new look) — a "Next step" card and a card per Pick of the day with where it stands
 * (reports missing → ready to pick → picking → done). Read only: it shows the plan lines the page already has and asks
 * the Worker the Pick IDs (GET /api/rounds) and each Pick's reports (GET /api/pick/status), as the Uploads page does.
 * Its buttons only open Uploads or Pick & Dispatch on that Pick (the same day / Pick those pages remember).
 */
import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { fmt } from '@/lib/calc';
import type { Line } from '@/lib/calc';
import type { RoundInfo } from './Dashboard';
import { PICK_SRCS } from '@/lib/pick';

// the reports Pick all matched needs (as the Uploads page and Email auto count them)
const NEED: { src: string; title: string }[] = [
  { src: 'zmmbe', title: 'ZMMBE' },
  ...PICK_SRCS.filter((p) => !p.optional && p.src !== 'zcoment' && p.src !== 'ztrr').map((p) => ({ src: p.src, title: p.title.replace(/ Inventory$/, '').replace(/ \(optional\)$/, '') })),
];
type Rep = { src: string; uses: string };

export default function TodayPanel({ day, rounds, rows, plantLabel, canEdit }: { day: string; rounds: RoundInfo[]; rows: Line[]; plantLabel: (c: string | null) => string; canEdit: boolean }) {
  const router = useRouter();
  const [uids, setUids] = useState<Record<string, string>>({});
  const [reps, setReps] = useState<Record<string, Rep[]>>({});
  const key = rounds.map((r) => r.id).join(',');
  useEffect(() => {
    let on = true;
    void api<{ rounds?: { id: string; pick_uid?: string | null }[] }>(`/api/rounds?day=${encodeURIComponent(day)}`)
      .then((r) => { if (on) setUids(Object.fromEntries((r.rounds || []).filter((x) => x.pick_uid).map((x) => [x.id, String(x.pick_uid)]))); }).catch(() => {});
    for (const r of rounds) {
      void api<{ reports?: Rep[]; counts?: { src: string; n: number }[] }>(`/api/pick/status?rid=${encodeURIComponent(r.id)}`)
        .then((s) => { if (on) setReps((x) => ({ ...x, [r.id]: NEED.map((n) => ({ src: n.src, uses: (s.counts || []).some((c) => c.src === n.src && c.n > 0) ? 'own' : s.reports?.find((y) => y.src === n.src)?.uses ?? 'none' })) })); })
        .catch(() => {});
    }
    return () => { on = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [day, key]);

  const cards = useMemo(() => rounds.map((r) => {
    const ls = rows.filter((l) => l.week === r.id);
    const lines = ls.length || r.lines;
    const picked = ls.filter((l) => (l.picked ?? 0) > 0).length;
    const rp = reps[r.id];
    const missing = rp ? NEED.filter((n) => rp.find((x) => x.src === n.src)?.uses === 'none').map((n) => n.title) : [];
    const done = lines > 0 && r.done >= lines;
    const state: 'wait' | 'missing' | 'ready' | 'picking' | 'done' = !rp ? 'wait' : missing.length ? 'missing' : done ? 'done' : picked ? 'picking' : 'ready';
    return { r, lines, picked, pct: lines ? Math.round((picked / lines) * 100) : 0, missing, state, uid: uids[r.id] || '' };
  }), [rounds, rows, reps, uids]);

  const open = (rid: string, page: '/upload/' | '/dispatch/') => {
    try { localStorage.setItem('mas-day', day); localStorage.setItem('mas-rid', rid); localStorage.setItem('mas-pick-round', rid); } catch { /* private mode: the page asks */ }
    router.push(page);
  };
  const name = (r: RoundInfo) => `${plantLabel(r.plant)} · Pick ${r.round}`;

  // the next step: the first Pick that needs something
  const next = cards.find((c) => c.state === 'missing') ?? cards.find((c) => c.state === 'ready') ?? cards.find((c) => c.state === 'picking');
  const allDone = cards.length > 0 && cards.every((c) => c.state === 'done');

  return (
    <section className="today" aria-label="Today">
      {next ? (
        <div className="today-next">
          <span className="tn-ico" aria-hidden>
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2"><path d={next.state === 'missing' ? 'M12 16V4M6 10l6-6 6 6M4 20h16' : 'M5 12l5 5L20 7'} /></svg>
          </span>
          <div className="tn-text">
            <small>NEXT STEP</small>
            <b>{next.state === 'missing' ? `${name(next.r)} — upload ${next.missing.join(', ')}` : next.state === 'ready' ? `${name(next.r)} is ready — run Pick all matched` : `${name(next.r)} — ${next.lines - next.picked} line${next.lines - next.picked === 1 ? '' : 's'} still to pick`}</b>
            <span>{fmt(next.lines)} plan lines{next.uid ? ` · ${next.uid}` : ''}{next.state === 'picking' ? ` · ${next.pct}% picked` : ''}</span>
          </div>
          {canEdit && <button type="button" className="tn-go" onClick={() => open(next.r.id, next.state === 'missing' ? '/upload/' : '/dispatch/')}>{next.state === 'missing' ? 'Open Uploads →' : 'Open the Pick →'}</button>}
        </div>
      ) : allDone ? (
        <div className="today-next done"><span className="tn-ico" aria-hidden><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2"><path d="M5 12l5 5L20 7" /></svg></span>
          <div className="tn-text"><small>ALL DONE</small><b>Every Pick of the day is picked</b><span>Packing Lists: Pick &amp; Dispatch → Pick history &amp; Packing List</span></div></div>
      ) : null}

      {cards.length > 0 && (
        <div className="today-picks">
          {cards.map((c) => (
            <button key={c.r.id} type="button" className={`tp-card s-${c.state}`} onClick={() => open(c.r.id, c.state === 'missing' ? '/upload/' : '/dispatch/')}
              title={c.state === 'missing' ? 'Open Uploads on this Pick' : 'Open Pick & Dispatch on this Pick'}>
              <span className="tp-top"><span className="tp-id">{c.uid || c.r.id}</span>
                <span className="tp-state">{c.state === 'wait' ? '…' : c.state === 'missing' ? `${c.missing.length} REPORT${c.missing.length === 1 ? '' : 'S'} MISSING` : c.state === 'ready' ? 'READY TO PICK' : c.state === 'done' ? 'DONE' : `PICKING · ${c.pct}%`}</span></span>
              <b className="tp-name">{name(c.r)}</b>
              <span className="tp-sub">{fmt(c.lines)} lines · {fmt(c.picked)} picked</span>
              <span className="tp-bar" aria-hidden><i style={{ width: `${c.pct}%` }} /></span>
              <span className="tp-reps">{(reps[c.r.id] || []).map((x) => {
                const t = NEED.find((n) => n.src === x.src)?.title;
                return <span key={x.src} className={x.uses === 'none' ? 'no' : 'ok'}>{t}{x.uses === 'none' ? '' : ' ✓'}</span>;
              })}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
