'use client';
/**
 * v252: Settings → Pick learning — the system's own model, learnt from people's manual picks (see lib/learn.ts).
 * Train it here (in this browser — nothing leaves the system), see what it learnt and how often it is right, save it, and
 * compare how each user picks by hand.
 */
import { useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { FV, rank, train, type LEvent, type LModel } from '@/lib/learn';

type URow = { u: string; manual: number; auto: number; manual_qty: number; manual_rolls: number; closed: number; short: number; offsite: number; first: string; last: string; cancelled: number; events: number };
const pct = (v: number) => `${Math.round(v * 100)}%`;
const daysAgo = (n: number) => { const d = new Date(); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10); };
// what a weight means, in Sinhala too
const SI: Record<number, string> = {
  3: 'Shared lot එකට suggest කරපු roll', 4: 'Shared lot roll', 5: 'Check කරන්න ඕනේ roll (warning)', 6: 'Warnings ගණන', 7: 'SAP fit (fields ගැලපීම)',
  8: 'Lot, Supplier Hu, QTY ඔක්කොම ගැලපෙනවා', 9: 'ඉතුරු QTY එකට roll QTY එක කිට්ටුයි', 10: 'Roll එක ඉතුරුවට වඩා ලොකුයි (cut)', 11: 'Roll එක ඉතුරුවට වඩා පොඩියි',
  12: 'Line එකේ වැඩිපුර rolls වල shade එක', 14: 'කලින් කොටසක් pick කරපු roll', 15: 'ඉතුරු ටික මේ SO plant එකටමයි', 16: 'Transfer Note roll', 17: 'ZINR → Korber කෙලින්ම match',
};

export default function LearnSettings({ toast }: { toast: (m: string) => void }) {
  const [info, setInfo] = useState<{ model: LModel | null; events: number; users: number } | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [fresh, setFresh] = useState<LModel | null>(null);
  const [evs, setEvs] = useState<LEvent[] | null>(null);
  const [rep, setRep] = useState<URow[] | null>(null);
  const [from, setFrom] = useState(daysAgo(90));
  const load = () => api<{ model: LModel | null; events: number; users: number }>('/api/learn/model').then(setInfo).catch((e) => setErr(e instanceof Error ? e.message : 'Could not load.'));
  useEffect(() => { void load(); }, []);
  useEffect(() => { api<{ users: URow[] }>(`/api/learn/report?from=${from}`).then((r) => setRep(r.users)).catch(() => setRep([])); }, [from]);

  const doTrain = async () => {
    setBusy('Reading the manual picks…');
    try {
      const r = await api<{ events: LEvent[] }>(`/api/learn/events?fv=${FV}`);
      setEvs(r.events);
      if (r.events.length < 10) { toast(`Only ${r.events.length} manual picks recorded — at least 10 are needed (30+ to be useful).`); setBusy(''); return; }
      setBusy(`Training on ${r.events.length} manual picks…`);
      await new Promise((res) => setTimeout(res, 30));
      setFresh(train(r.events));
    } catch (e) { toast(e instanceof Error ? e.message : 'Could not train.'); }
    setBusy('');
  };
  const save = async () => {
    if (!fresh) return;
    setBusy('Saving…');
    try { await api('/api/learn/model', { method: 'POST', body: { model: fresh } }); toast('Saved — ⭐ Best SAP match now also uses what people pick.'); setFresh(null); await load(); }
    catch (e) { toast(e instanceof Error ? e.message : 'Could not save.'); }
    setBusy('');
  };
  const clear = async () => {
    if (!window.confirm('Remove the saved model? (The recorded manual picks are kept.)')) return;
    try { await api('/api/learn/model', { method: 'POST', body: { clear: true } }); toast('Model removed.'); await load(); } catch (e) { toast(e instanceof Error ? e.message : 'Could not remove.'); }
  };

  const m = fresh ?? info?.model ?? null;
  // how often the model's first roll is the one each user chose (on the events read in this session)
  const agree = useMemo(() => {
    if (!m || !evs) return new Map<string, { n: number; hit: number }>();
    const a = new Map<string, { n: number; hit: number }>();
    for (const e of evs) { const r = rank(m, e.cands); if (!r.length) continue; const x = a.get(e.by_user || '') ?? { n: 0, hit: 0 }; x.n++; if (e.chosen.includes(r[0].p)) x.hit++; a.set(e.by_user || '', x); }
    return a;
  }, [m, evs]);
  const weights = m ? m.names.map((n, i) => ({ i, n, w: m.w[i] })).filter((x) => x.i > 2 && x.i !== 13 && Math.abs(x.w) > 0.05).sort((a, b) => Math.abs(b.w) - Math.abs(a.w)) : [];

  if (err) return <section className="card set-card"><h2>Pick learning</h2><p className="err">{err}</p></section>;
  return (
    <section className="card set-card">
      <h2>Pick learning — the system&apos;s own model</h2>
      <p className="muted">Every manual pick in the pick window is recorded with the rolls the window offered. Pick &amp; Dispatch → Manual pick suggestions shows <b>⭐ Best SAP match</b>: the rolls that fit the SAP reports best come first (the FIFO date is not used). Training learns how people choose (shade, roll size, suggested rolls …) and decides between rolls that fit SAP equally. It only ranks the rolls the system offers — it never picks and never changes a rule. Nothing leaves the system (no outside AI).</p>
      <p className="muted small" lang="si">Users ලා pick window එකේ කරන manual picks වලින් system එක ඉගෙනගන්නවා. Rolls rank කරනවා විතරයි — pick කරන්නේ නැහැ, rules වෙනස් කරන්නේ නැහැ. Data එළියට යන්නේ නැහැ.</p>

      <div className="lr-stats">
        <div><small>Manual picks recorded</small><b>{info?.events ?? '…'}</b></div>
        <div><small>Users</small><b>{info?.users ?? '…'}</b></div>
        <div><small>Saved model</small><b>{info?.model ? `${info.model.n} picks · ${String(info.model.at || info.model.trained).slice(0, 10)}` : 'none'}</b></div>
      </div>
      {(info?.events ?? 0) < 30 && <p className="small warn">Recording started with this version — after about 30 manual picks the model is worth training; it gets better with every pick.</p>}
      <div className="lr-actions">
        <button type="button" className="btn primary" disabled={!!busy} onClick={() => void doTrain()}>{busy || 'Train the model now'}</button>
        {fresh && <button type="button" className="btn" disabled={!!busy} onClick={() => void save()}>Save this model</button>}
        {info?.model && !fresh && <button type="button" className="btn ghost" onClick={() => void clear()}>Remove the model</button>}
      </div>

      {m && (
        <div className="lr-model">
          <h3>{fresh ? 'Just trained (not saved yet)' : 'Saved model'}</h3>
          <p className="small">Learnt from <b>{m.n}</b> manual picks by <b>{m.users}</b> user{m.users === 1 ? '' : 's'}.
            {m.top1 > 0 ? <> On picks it did not learn from, its first roll was the one chosen <b>{pct(m.top1)}</b> of the time (top 3: <b>{pct(m.top3)}</b>; a random roll: {pct(m.base1)}).</> : <> (Too few picks to test it — 20+ give a test.)</>}</p>
          <table className="mini lr-w">
            <thead><tr><th>What it learnt</th><th lang="si">සිංහලෙන්</th><th className="n">Weight</th></tr></thead>
            <tbody>{weights.map((x) => (
              <tr key={x.i}><td>{x.n}</td><td lang="si">{SI[x.i] ?? ''}</td><td className={`n ${x.w > 0 ? 'ok' : 'bad'}`}>{x.w > 0 ? '+' : ''}{x.w.toFixed(2)} {x.w > 0 ? 'people prefer' : 'people avoid'}</td></tr>
            ))}</tbody>
          </table>
        </div>
      )}

      <div className="lr-users">
        <div className="lr-uh"><h3>How each user picks</h3><label className="small">From <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label></div>
        {rep === null ? <p className="muted">Loading…</p> : !rep.length ? <p className="muted">No picks in these dates.</p> : (
          <div className="table-wrap"><table className="mini">
            <thead><tr><th>User</th><th className="n">Manual picks</th><th className="n">Manual QTY</th><th className="n">Rolls</th><th className="n">Pick all matched</th><th className="n">Closed short</th><th className="n">Offsite</th><th className="n">Cancelled</th><th className="n">Recorded</th>{evs && m ? <th className="n" title="How often the model's first roll is the one this user chose">Same as model</th> : null}<th>Days</th></tr></thead>
            <tbody>{rep.map((x) => { const a = agree.get(x.u); return (
              <tr key={x.u}><td>{x.u}</td><td className="n">{x.manual}</td><td className="n">{x.manual_qty}</td><td className="n">{x.manual_rolls}</td><td className="n">{x.auto}</td><td className="n">{x.closed}{x.short ? ` (${x.short})` : ''}</td><td className="n">{x.offsite}</td><td className="n">{x.cancelled}</td><td className="n">{x.events}</td>
                {evs && m ? <td className="n">{a ? `${pct(a.hit / a.n)} of ${a.n}` : '–'}</td> : null}<td className="small">{x.first} → {x.last}</td></tr>); })}</tbody>
          </table></div>
        )}
        <p className="small muted">“Same as model” low for one user = that user picks differently from the others — worth a look (a better way, or a habit to correct).</p>
      </div>
    </section>
  );
}
