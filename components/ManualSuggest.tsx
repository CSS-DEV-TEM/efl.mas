'use client';
/**
 * v249: Manual pick suggestions — the lines "Pick all matched" cannot pick in full, all in one list, each with the reason
 * (notPickedWhy, in English and Sinhala) and the rolls the system itself already offers in the pick window: shared-lot rolls
 * it suggests, rolls that need a check, the Smart suggestion, the Korber roll for a roll with no barcode and the Korber rolls
 * for a roll that did not match (best SAP fit first). Read only — no rule and no pick changes: "Review & pick" opens the same
 * pick window, and the pick goes through all its checks ("I checked — pick anyway" included).
 * AI help (optional, Settings → AI help): Cloudflare Workers AI explains the same facts in Sinhala or English; it never picks.
 */
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { fmt } from '@/lib/calc';
import type { Line } from '@/lib/calc';
import { notPickedWhy, type Candidates } from '@/lib/pick';
import { smartSuggest } from '@/lib/rollSuggest';
import { featuresOf, lotFullOf, rank, type LModel } from '@/lib/learn';

type LineP = Line & { picked?: number };
type Plan = (c: Candidates) => { sel: Record<string, { qty: string }> };
type Sug = { kind: 'auto' | 'shared' | 'check' | 'smart' | 'nobarcode' | 'manual' | 'blocked' | 'free'; pallet?: string; qty?: number; note: string };
type Hist = { pick_id: string; week: string; date: string | null; plant: string | null; li: string; item: string; plan_qty: number; picked: number; rolls: number; last: string | null; pallets: string[]; sending: { id: number; title: string | null; at: string }[] };
type HistR = { rows: Hist[]; picked: number; rolls: number };
type Res = { c: Candidates | null; err: string; left: number; autoQty: number; reason: string; detail: string; sugs: Sug[]; hist?: HistR | null; learned?: { p: string; t: string; prob: number | null; sap: number; exact: boolean }[] };
type AiState = { on: boolean; bound: boolean; lang: 'si' | 'en' };

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const q = (n: number) => fmt(r3(n), 2);
const KIND: Record<Sug['kind'], string> = { auto: 'Pick all matched', shared: 'Shared lot', check: 'Needs a check', smart: 'Smart suggestion', nobarcode: 'No barcode', manual: 'Not matched', blocked: 'Blocked — not pickable', free: 'Manual pallet' };
/** the reasons of notPickedWhy, in Sinhala (the same meaning, no AI) */
const SI: Record<string, string> = {
  'On hold': 'Pick Hold එකේ තියෙනවා — release කරනකම් pick කරන්න බැහැ.',
  'Could not check': 'Rolls කියවගන්න බැරි වුණා — ආයෙත් try කරන්න.',
  'No UR in ZMMBE': 'ZMMBE එකේ මේ SO / LI එකට Unrestricted (UR) stock නැහැ.',
  'Nothing left to pick': 'Pick කරන්න ඉතුරු QTY එකක් නැහැ.',
  'No ZINSR inspection lot': 'ZINSR එකේ මේ SO / LI / Material එකට inspection lot එකක් නැහැ.',
  'Needs manual choice — no barcode': 'Barcode නැති rolls තියෙනවා — ගැලපෙන Korber roll එක අතින් තෝරන්න ඕනේ.',
  'Needs manual choice — not matched': 'Inspection lot rolls Korber pallet එකකට match වෙන්නේ නැහැ (Lot / HU / Invoice / Po වෙනස්) — අතින් තෝරන්න ඕනේ.',
  'No ZROLLMGT': 'මේ Pick එකට ZROLLMGT upload කරලා නැහැ.',
  'Rolls blocked': 'ගැලපෙන rolls block වෙලා (ZROLLMGT / Korber).',
  'No matching roll': 'ZINSR → ZCOMENT → Korber හරහා ගැලපෙන Korber roll එකක් නැහැ.',
  'Needs manual choice — shared lot': 'Lot Number එක SO lines කිහිපයකට share වෙනවා — මේ line එකේ rolls tick කරන්න ඕනේ.',
  'Needs checking': 'Rolls වල check එකක් pass වෙලා නැහැ — බලලා "I checked" කරලා pick කරන්න.',
  'ZINSR lot QTY used up': 'ZINSR lot එකෙන් මේ line එකට දෙන QTY එක pick කරලා ඉවරයි.',
  'Matched rolls short': 'Match වුණු rolls වල QTY එක මදි — ඉතුරු ටික අතින් තෝරන්න ඕනේ.',
  'Not picked yet': 'Match වුණු rolls තියෙනවා — Pick all matched එකෙන් pick වෙනවා.',
};

function suggestions(c: Candidates, plan: Plan): { sugs: Sug[]; autoQty: number } {
  const left = Math.max(0, r3(c.need - c.picked));
  const sugs: Sug[] = [];
  const a = Object.entries(plan(c).sel).map(([pallet, x]) => ({ pallet, qty: r3(Number(x.qty) || 0) })).filter((x) => x.qty > 1e-9);
  const autoQty = r3(a.reduce((t, x) => t + x.qty, 0));
  if (a.length) sugs.push({ kind: 'auto', qty: autoQty, note: `${a.length} matched roll${a.length === 1 ? '' : 's'} — Pick all matched takes them` });
  // v252: only rolls the pick window lets you tick (a lot that gives this line nothing more is left out)
  const avail = c.rolls.filter((r) => r.available > 1e-9 && !lotFullOf(c, r));
  // shared-lot rolls: the suggested ones (their Actual Qty adds up to this line's lot QTY), or all of them when none is suggested
  const pooled = avail.filter((x) => x.pool);
  const anySug = pooled.some((x) => x.suggested);
  for (const r of pooled.filter((x) => !anySug || x.suggested).slice(0, 5)) sugs.push({ kind: 'shared', pallet: r.pallet, qty: r3(r.available), note: `lot ${r.lot ?? '–'}${r.shade ? ` · shade ${r.shade}` : ''} — ${anySug ? 'suggested for this line' : 'one of this lot\'s rolls — tick the ones of this line'} (lot shared by ${r.pool} SO lines)` });
  if (pooled.filter((x) => !anySug || x.suggested).length > 5) sugs.push({ kind: 'shared', note: `${pooled.filter((x) => !anySug || x.suggested).length - 5} more shared-lot roll(s) — see the pick window` });
  for (const r of avail.filter((x) => x.needsConfirm).slice(0, 3)) sugs.push({ kind: 'check', pallet: r.pallet, qty: r3(r.available), note: r.warnings.slice(0, 2).join('; ') || 'a check did not pass' });
  if (autoQty < left - 1e-9) {
    const lotCaps = new Map(c.lots.filter((l) => (l.cap ?? l.need) != null).map((l) => [String(l.lot), Number(l.cap ?? l.need)] as [string, number]));
    const sm = smartSuggest(c.rolls, { need: left, lotCaps, batchNeed: c.batchNeed?.length ? new Map(c.batchNeed.map((b) => [b.batch, b.need])) : undefined });
    if (sm.best && sm.best.picks.length) {
      const b = sm.best;
      sugs.push({ kind: 'smart', qty: r3(b.total), note: `${b.picks.map((p) => `${p.pallet} ${q(p.qty)}${p.cut ? ' (cut)' : ''}`).join(', ')}${b.short > 1e-9 ? ` · ${q(b.short)} still short` : ''}${b.warnings.length ? ` · ${b.warnings.slice(0, 2).join('; ')}` : ''}` });
    }
    for (const m of (c.nobarcode || []).filter((x) => !x.done).slice(0, 4)) {
      const o = m.options.filter((x) => x.available > 1e-9 && !x.blocked).sort((x, y) => Number(y.exact) - Number(x.exact) || (y.sap?.score ?? 0) - (x.sap?.score ?? 0))[0];
      sugs.push(o ? { kind: 'nobarcode', pallet: o.pallet, qty: r3(Math.min(o.available, Number(m.roll_qty) > 0 ? Number(m.roll_qty) : o.available)), note: `for roll ${m.roll_no || '?'} of lot ${m.lot}${o.exact ? ' — Lot, HU and QTY match' : ` — ${(['lot', 'hu', 'qty'] as const).filter((k) => o.checks[k] === false).join(', ') || 'check'} differ`}` }
        : { kind: 'nobarcode', note: `roll ${m.roll_no || '?'} of lot ${m.lot}: no free Korber roll matches` });
    }
    for (const m of (c.manual || []).slice(0, 4)) {
      const k = (m.suggest || []).filter((x) => x.available > 1e-9 && !x.blocked).sort((x, y) => (y.sap?.score ?? 0) - (x.sap?.score ?? 0))[0];
      sugs.push(k ? { kind: 'manual', pallet: k.pallet, qty: r3(Math.min(k.available, Number(m.roll_qty) > 0 ? Number(m.roll_qty) : k.available)), note: `for lot ${m.lot} roll ${m.roll_no || '?'}${k.sap ? ` — SAP fit ${k.sap.hits.join(', ') || '–'}${k.sap.miss.length ? ` · differs: ${k.sap.miss.join(', ')}` : ''}` : ''}` }
        : { kind: 'manual', note: `lot ${m.lot} roll ${m.roll_no || '?'}: ${m.reason}` });
    }
    for (const b of (c.blocked || []).slice(0, 3)) sugs.push({ kind: 'blocked', pallet: b.pallet || b.barcode || undefined, qty: b.qty ?? undefined, note: `lot ${b.lot}${b.roll_no ? ` roll ${b.roll_no}` : ''} — ${b.why}` });
    if ((c.blocked || []).length > 3) sugs.push({ kind: 'blocked', note: `${c.blocked!.length - 3} more blocked roll(s) — see the pick window` });
    const got = r3(autoQty + sugs.filter((s) => s.kind !== 'auto' && s.kind !== 'smart' && s.qty).reduce((t, s) => t + (s.qty || 0), 0));
    if (!sugs.some((s) => s.kind === 'smart') && got < left - 1e-9 && avail.length === 0 && !(c.nobarcode || []).length && !(c.manual || []).length)
      sugs.push({ kind: 'free', note: `no pickable roll in the system's data for ${q(left - got)} — after checking, a Korber pallet can be added by hand in the pick window (Manual pallet)` });
  }
  return { sugs: sugs.slice(0, 10), autoQty };
}

export default function ManualSuggest({ week, lines, canEdit, blocked, plan, onPick }: { week: string; lines: LineP[]; canEdit: boolean; blocked: boolean; plan: Plan; onPick: (l: LineP) => void }) {
  const [res, setRes] = useState<Record<number, Res>>({});
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState('');
  const [open, setOpen] = useState(false);
  const [ai, setAi] = useState<AiState | null>(null);
  const [lang, setLang] = useState<'si' | 'en'>('si');
  const [aiText, setAiText] = useState<Record<number, { busy?: boolean; text?: string; err?: string }>>({});
  // v252: the model learnt from people's manual picks (Settings → Pick learning)
  const [lm, setLm] = useState<LModel | null>(null);
  useEffect(() => { api<{ model: LModel | null }>('/api/learn/model').then((r) => setLm(r.model)).catch(() => setLm(null)); }, []);
  useEffect(() => { api<AiState>('/api/ai/settings').then((r) => { setAi(r); setLang(r.lang); }).catch(() => setAi(null)); }, []);
  // the lines change (a pick, an upload): the suggestions are read again when asked
  const key = lines.map((l) => `${l.id}:${l.picked ?? 0}`).join(',');
  useEffect(() => { setRes({}); setAiText({}); }, [key]);

  const find = useCallback(async () => {
    setBusy(true); setOpen(true);
    const out: Record<number, Res> = {};
    const queue = [...lines];
    let done = 0;
    await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => {
      for (let l = queue.shift(); l; l = queue.shift()) {
        let c: Candidates | null = null, err = '';
        try { c = await api<Candidates>(`/api/pick/candidates?week=${encodeURIComponent(l.week || week)}&key=${encodeURIComponent(l.key)}&date=${encodeURIComponent(l.date ?? '')}`); } catch (e) { err = e instanceof Error ? e.message : 'failed'; }
        const w = notPickedWhy(c, l, err);
        const s = c ? suggestions(c, plan) : { sugs: [], autoQty: 0 };
        const left = c ? Math.max(0, r3(c.need - c.picked)) : 0;
        // v251: a line that needs a manual choice — was this SO / LI / Item sent before (other Picks of this system)?
        let hist: HistR | null = null;
        if (left > 1e-9 && s.autoQty < left - 1e-9) {
          try { hist = await api<HistR>(`/api/so-history?so=${encodeURIComponent(l.so)}&li=${encodeURIComponent(String(l.li))}&item=${encodeURIComponent(l.item)}&except=${encodeURIComponent(l.week || week)}`); } catch { hist = null; }
        }
        const fc = c && left > 1e-9 && s.autoQty < left - 1e-9 ? featuresOf(c) : [];
        // a ranking needs a choice: two rolls or more — the best SAP fit first, then what people pick (a saved model)
        const learned = fc.length >= 2 ? rank(lm, fc).slice(0, 3) : [];
        out[l.id] = { c, err, left, autoQty: s.autoQty, reason: w.reason, detail: w.detail, sugs: s.sugs, hist, learned };
        done++; setProg(`${done} / ${lines.length}`);
      }
    }));
    setRes(out); setProg(''); setBusy(false);
  }, [lines, week, plan, lm]);

  const rowsAll = lines.map((l) => ({ l, r: res[l.id] })).filter((x) => x.r);
  // the lines Pick all matched cannot pick in full
  const manual = rowsAll.filter((x) => x.r.left > 1e-9 && x.r.autoQty < x.r.left - 1e-9);
  const autoOk = rowsAll.filter((x) => x.r.left > 1e-9 && x.r.autoQty >= x.r.left - 1e-9).length;

  const explain = async (l: LineP, r: Res) => {
    setAiText((x) => ({ ...x, [l.id]: { busy: true } }));
    const facts = {
      so: l.so, li: String(l.li), material: l.item, plant: l.plant, plan_qty: Number(l.qty) || 0, ur: r.c?.ur ?? null,
      picked: r.c ? r3(r.c.picked) : Number(l.picked ?? 0), balance_to_pick: r.left, pick_all_matched_takes: r.autoQty,
      reason: r.reason, reason_detail: r.detail,
      system_suggestions: r.sugs.map((s) => ({ type: KIND[s.kind], pallet: s.pallet ?? null, qty: s.qty ?? null, note: s.note })),
      zinsr_lots: (r.c?.lots || []).slice(0, 6).map((x) => ({ lot: x.lot, batch: x.batch, qty: x.qty, still_gives: x.cap ?? x.need ?? null })),
      blocked_rolls: (r.c?.blocked || []).slice(0, 5).map((b) => ({ pallet: b.pallet, why: b.why })),
      already_sent_zmmbe_plant_locations: r.c?.sent ?? null,
      earlier_picks_of_this_so_li_item: (r.hist?.rows || []).slice(0, 8).map((h) => ({ pick_id: h.pick_id || h.week, date: h.date, plant: h.plant, plan_qty: h.plan_qty, picked: h.picked, rolls: h.rolls, sending_confirmation: h.sending.map((x) => x.title) })),
      earlier_picked_total: r.hist?.picked ?? 0,
      best_sap_fit_rolls: (r.learned || []).map((x) => ({ pallet: x.p, sap_fields_matching: Math.round(x.sap * 100) + '%', lot_hu_qty_all_match: x.exact, people_choose_it: x.prob == null ? null : Math.round(x.prob * 100) + '%' })),
    };
    try {
      const a = await api<{ text: string }>('/api/ai/explain', { method: 'POST', body: { facts, lang } });
      setAiText((x) => ({ ...x, [l.id]: { text: a.text } }));
    } catch (e) { setAiText((x) => ({ ...x, [l.id]: { err: e instanceof Error ? e.message : 'failed' } })); }
  };
  const aiReady = !!ai?.on && !!ai?.bound;

  return (
    <section className="card ms-card" aria-labelledby="ms-title">
      <div className="ms-head">
        <div>
          <h2 id="ms-title">Manual pick suggestions</h2>
          <p className="muted small">The lines Pick all matched cannot pick in full — why, and the rolls the system itself offers. Nothing is picked here: <b>Review &amp; pick</b> opens the pick window with all its checks.<br /><span lang="si">Pick all matched එකට pick කරන්න බැරි lines — හේතුව සහ system එක යෝජනා කරන rolls. මෙතනින් pick වෙන්නේ නැහැ.</span></p>
        </div>
        <div className="ms-tools">
          {aiReady && <div className="seg" role="radiogroup" aria-label="AI language">{(['si', 'en'] as const).map((x) => <button key={x} type="button" role="radio" aria-checked={lang === x} className={lang === x ? 'on' : ''} onClick={() => setLang(x)}>{x === 'si' ? 'සිංහල' : 'English'}</button>)}</div>}
          <button type="button" className="btn primary" disabled={busy || !lines.length} onClick={() => void find()}>{busy ? `Checking… ${prog}` : rowsAll.length ? 'Check again' : `Find suggestions (${lines.length} open line${lines.length === 1 ? '' : 's'})`}</button>
          {rowsAll.length > 0 && <button type="button" className="btn ghost" onClick={() => setOpen((o) => !o)}>{open ? 'Hide' : 'Show'}</button>}
        </div>
      </div>
      {open && rowsAll.length > 0 && (
        <>
          <p className="ms-sum">{manual.length ? <><b>{manual.length}</b> line{manual.length === 1 ? '' : 's'} need{manual.length === 1 ? 's' : ''} a manual choice</> : <b>No line needs a manual choice</b>}{manual.length ? <> · manual QTY <b>{q(manual.reduce((t, x) => t + (x.r.left - x.r.autoQty), 0))}</b></> : null}{autoOk ? <> · {autoOk} line{autoOk === 1 ? '' : 's'} Pick all matched can pick in full</> : null}
            {(() => { const sb = manual.filter((x) => (x.r.hist?.picked ?? 0) > 1e-9 || (Number(x.r.c?.sent) || 0) > 1e-9); return sb.length ? <><br /><span className="ms-sb">↺ {sb.length} of them were sent before (earlier Picks{sb.some((x) => (Number(x.r.c?.sent) || 0) > 1e-9) ? ' / ZMMBE Already sent' : ''}) — see “Sent before” on each</span> <span lang="si" className="small">· {sb.length}ක් කලින් යවලා තියෙනවා</span></> : null; })()}</p>
          <div className="ms-list">
            {manual.map(({ l, r }) => {
              const at = aiText[l.id];
              return (
                <article key={l.id} className="ms-item">
                  <div className="ms-top">
                    <b>{l.so} / {l.li}</b><span className="mono small">{l.item}</span>
                    <span className="ms-bal">to pick <b>{q(r.left)}</b>{r.autoQty > 1e-9 ? <> · matched {q(r.autoQty)}</> : null}</span>
                    {canEdit && <button type="button" className="btn sm primary ms-go" disabled={blocked} title={blocked ? 'Manual pick is blocked for now' : 'Open the pick window of this line'} onClick={() => onPick(l)}>Review &amp; pick</button>}
                  </div>
                  <div className="ms-why"><span className="pill">{r.reason}</span> <span className="small">{r.detail}</span>{SI[r.reason] && <div className="small ms-si" lang="si">{SI[r.reason]}</div>}</div>
                  <History r={r} />
                  {(r.learned || []).length > 0 && (
                    <div className="ms-learn small" title="The rolls the pick window offers, the best fit to the SAP reports first (Lot, Supplier Hu, QTY, then the other SAP fields); among equal fits, the one people pick more (Settings → Pick learning). A ranking only — check the roll.">
                      <b>⭐ Best SAP match</b> {r.learned!.map((x, i) => <span key={x.p} className={`ms-lp${i === 0 ? ' top' : ''}`}><span className="mono">{x.p}</span> {x.exact ? 'Lot · HU · QTY ✓' : `SAP ${Math.round(x.sap * 100)}%`}{x.prob != null ? <span className="muted"> · people {Math.round(x.prob * 100)}%</span> : null}</span>)}
                      <span lang="si" className="muted"> · SAP reports වලට වැඩියෙන්ම ගැලපෙන roll එක මුලින් — check කරන්න</span>
                    </div>
                  )}
                  {r.sugs.length > 0 ? (
                    <ul className="ms-sugs">{r.sugs.map((s, i) => (
                      <li key={i} className={`k-${s.kind}`}><span className="ms-kind">{KIND[s.kind]}</span>{s.pallet && <span className="mono ms-pal">{s.pallet}</span>}{s.qty != null && <span className="ms-q">{q(s.qty)}</span>}<span className="small ms-note">{s.note}</span></li>
                    ))}</ul>
                  ) : <p className="small muted">No roll in the system&apos;s data for this line.</p>}
                  {aiReady && (
                    <div className="ms-ai">
                      {!at?.text && <button type="button" className="btn sm" disabled={at?.busy} onClick={() => void explain(l, r)}>{at?.busy ? 'AI is writing…' : lang === 'si' ? '🤖 AI — සිංහලෙන් පැහැදිලි කරන්න' : '🤖 AI — explain'}</button>}
                      {at?.err && <p className="err small">{at.err}</p>}
                      {at?.text && <div className="ms-ai-text" lang={lang}><small className="muted">🤖 AI ({lang === 'si' ? 'සිංහල' : 'English'}) — from the facts above only; check against the system. It does not pick.</small><div>{at.text}</div>
                        <button type="button" className="btn sm ghost" onClick={() => { setAiText((x) => { const n = { ...x }; delete n[l.id]; return n; }); }}>Clear</button></div>}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
          {ai && !ai.on && <p className="small muted ms-foot">AI help (Sinhala / English explanations) is off — an Admin can turn it on in Settings → AI help.</p>}
          {ai && ai.on && !ai.bound && <p className="small muted ms-foot">AI help is on, but Workers AI is not connected to the Worker yet (Cloudflare → the Worker → Settings → Bindings → Workers AI, name <code>AI</code>).</p>}
        </>
      )}
      {!busy && rowsAll.length === 0 && !lines.length && <p className="small muted">No open lines.</p>}
    </section>
  );
}
export { suggestions as manualSuggestions };

const dmy = (d: string | null) => (d && /^\d{4}-\d{2}-\d{2}/.test(d) ? `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}` : d || '–');
/** v251: sent before — ZMMBE "Already sent" (plant locations) and the earlier Picks of the same SO / LI / Item */
function History({ r }: { r: Res }) {
  const sent = Number(r.c?.sent) || 0;
  const h = r.hist;
  if (!sent && !h) return null;
  const rows = (h?.rows || []).filter((x) => x.plan_qty > 1e-9 || x.picked > 1e-9);
  const sentRows = rows.filter((x) => x.picked > 1e-9);
  if (!sent && !rows.length) return <div className="ms-hist none small"><b>Sent before:</b> not in an earlier Pick of this system · <span lang="si">කලින් Pick එකකින් යවලා නැහැ</span></div>;
  return (
    <div className="ms-hist small">
      <b>Sent before</b>
      {sent > 1e-9 && <div>ZMMBE “Already sent” (plant locations): <b>{q(sent)}</b> · <span lang="si">Plant එකට දැනටමත් {q(sent)}ක් යවලා (ZMMBE)</span></div>}
      {sentRows.length > 0 && <div lang="si">මේ SO / LI / Item එක කලින් Pick {sentRows.length}කින් <b>{q(h!.picked)}</b>ක් (rolls {h!.rolls}) pick කරලා තියෙනවා.</div>}
      {rows.length > 0 && (
        <ul>{rows.slice(0, 6).map((x, i) => (
          <li key={i}><span className="mono">{x.pick_id || x.week}</span> · {dmy(x.date)}{x.plant ? ` · ${x.plant}` : ''} · plan {q(x.plan_qty)} · picked <b>{q(x.picked)}</b>{x.rolls ? ` (${x.rolls} roll${x.rolls === 1 ? '' : 's'})` : ''}{x.last ? ` · last ${dmy(String(x.last).slice(0, 10))}` : ''}
            {x.sending.length > 0 && <span className="ms-send"> · ✉ Sending Confirmation: {x.sending[0].title || 'saved'}</span>}</li>
        ))}{rows.length > 6 && <li className="muted">{rows.length - 6} more…</li>}</ul>
      )}
    </div>
  );
}
