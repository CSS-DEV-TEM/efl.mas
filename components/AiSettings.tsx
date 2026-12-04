'use client';
/** v249: Settings → AI help — Cloudflare Workers AI explanations (Sinhala / English) on Pick & Dispatch → Manual pick suggestions */
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

type S = { on: boolean; lang: 'si' | 'en'; daily: number; mail: boolean; bound: boolean; model?: string; used?: number };
export default function AiSettings({ toast }: { toast: (m: string) => void }) {
  const [s, setS] = useState<S | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<S>('/api/ai/settings').then(setS).catch((e) => setErr(e instanceof Error ? e.message : 'Could not load.')); }, []);
  const save = async (n: S) => {
    setBusy(true);
    try { const r = await api<S>('/api/ai/settings', { method: 'POST', body: { on: n.on, lang: n.lang, daily: n.daily, mail: n.mail } }); setS((x) => ({ ...(x as S), ...r })); toast(`AI help ${r.on ? 'on' : 'off'}.`); }
    catch (e) { toast(e instanceof Error ? e.message : 'Could not save.'); }
    setBusy(false);
  };
  if (err) return <section className="card set-card"><h2>AI help</h2><p className="err">{err}</p></section>;
  if (!s) return <section className="card set-card"><h2>AI help</h2><p className="muted">Loading…</p></section>;
  return (
    <section className="card set-card">
      <h2>AI help</h2>
      <p className="muted">On Pick &amp; Dispatch → <b>Manual pick suggestions</b>, a 🤖 button explains a line in Sinhala or English: why it was not picked, the rolls the system suggests, and what to check. The AI only words the facts the system gives it — it never picks and never changes a rule.</p>
      <p className="muted small" lang="si">AI එකෙන් වෙන්නේ system එක දෙන facts සිංහලෙන් / ඉංග්‍රීසියෙන් පැහැදිලි කරන එක විතරයි — pick කරන්නේ නැහැ, rules වෙනස් කරන්නේ නැහැ.</p>
      <div className="ai-warn"><b>Before turning it on:</b> the line&apos;s data (SO, LI, Material, QTY, pallets, lots) goes to Cloudflare Workers AI (model <code>{s.model || 'gemma-4'}</code>). Get IT / management approval first.</div>
      <div className="ai-rows">
        <label className="ai-on"><input type="checkbox" checked={s.on} disabled={busy} onChange={(e) => void save({ ...s, on: e.target.checked })} /> AI help on</label>
        <label className="ai-on"><input type="checkbox" checked={s.mail} disabled={busy || !s.on} onChange={(e) => void save({ ...s, mail: e.target.checked })} /> Email auto: AI reads the mails</label>
        <label>Language<select value={s.lang} disabled={busy} onChange={(e) => void save({ ...s, lang: e.target.value === 'en' ? 'en' : 'si' })}><option value="si">සිංහල (Sinhala)</option><option value="en">English</option></select></label>
        <label>Most a day<input type="number" min={1} max={2000} value={s.daily} disabled={busy} onChange={(e) => setS({ ...s, daily: Number(e.target.value) })} onBlur={() => void save(s)} /></label>
      </div>
      <div className="small ai-mail">
        <b>Email auto with AI</b> (the Gmail script must be made again once — Settings → Email auto):
        <ul>
          <li>A mail the system does not understand by its keywords (e.g. “Contourline pick eka kohomada?”, “what is left for SO 2000368441?”, “අද picks මොනවද?”) — the AI finds the question (STATUS, DAY, SO …), the system answers with <b>its own data</b>, and a short summary comes on top in Sinhala or English (the mail’s language).</li>
          <li>A mail with files — the AI reads its text for the system, plant, day, Normal / Offsite and tally. It is shown in the question mail (“🤖 AI read the mail’s text …”); a plant the plan file does not give is taken from it, and the reply OK still confirms.</li>
          <li>“Run it” / “delete the pick” in words is <b>never done</b> by the AI — the reply says the exact line to send (OK … / DELETE).</li>
        </ul>
      </div>
      <p className="small">Workers AI on the Worker: {s.bound ? <b className="ok">connected</b> : <b className="warn">not connected</b>}{typeof s.used === 'number' ? <> · used today: <b>{s.used}</b> / {s.daily}</> : null}</p>
      {!s.bound && (
        <ol className="small ai-steps">
          <li>Cloudflare dashboard → <b>Workers &amp; Pages</b> → this Worker (the API) → <b>Settings</b> → <b>Bindings</b> → <b>Add</b> → <b>Workers AI</b>.</li>
          <li>Variable name: <code>AI</code> → <b>Deploy</b>.</li>
          <li>Open this page again — it shows “connected”.</li>
        </ol>
      )}
      <p className="small muted">Free: Cloudflare gives 10,000 Neurons a day (one explanation is about 30). The limit here keeps it inside that; it starts again every day at 05:30 (Sri Lanka time).</p>
    </section>
  );
}
