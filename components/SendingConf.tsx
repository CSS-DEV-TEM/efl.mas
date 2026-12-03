'use client';
/**
 * v248 (main) / portal-13: Sending Confirmation — the mail that confirms what goes to a plant on a day (the planner's
 * "… Sending Conformation" mail, saved from Outlook as .msg, or .eml, with any other file such as the Packing List).
 * The main system keeps it with its plant and date (Save); the MAS Plan Portal sees it at once (a live message, a toast and
 * the "new" mark) and downloads the files as they were saved. Nothing else in the system reads or changes it.
 * The same file is in both repos (main: canSave for editors; portal: read and download only).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { useShell } from '@/components/Shell';

export const SEEN_KEY = 'mas-sending-seen';
const MAX_MB = 15;
type SFile = { id: number; conf_id: number; name: string; mime: string | null; size: number | null };
type Conf = { id: number; at: string; by_user: string | null; plant: string; day: string; title: string | null; note: string | null; files: SFile[] };
type Plant = { code: string; name: string | null };
type Pend = { name: string; mime: string; b64: string; size: number };

const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const addDays = (d: string, n: number) => { const x = new Date(d + 'T00:00:00'); x.setDate(x.getDate() + n); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };
const dmy = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;
const sq = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
const size = (n: number | null) => (n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const toB64 = (u: Uint8Array) => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...Array.from(u.subarray(i, i + 0x8000))); return btoa(s); };
const mimeOf = (name: string, t: string) => t || (/\.msg$/i.test(name) ? 'application/vnd.ms-outlook' : /\.eml$/i.test(name) ? 'message/rfc822' : 'application/octet-stream');
const isMail = (n: string) => /\.(msg|eml)$/i.test(n);
/** the mail's subject from its saved file name: "RE__Contourline_Sending_Conformation.msg" → "RE: Contourline Sending Conformation" */
const titleOf = (name: string) => name.replace(/\.[^.]+$/, '').replace(/^((?:RE|FW|FWD)_{1,2})+/i, (m) => m.replace(/_+/g, ': ').replace(/:\s*$/, ': ')).replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
/** the mail's text (an .eml is text; an Outlook .msg keeps its text as UTF-16) — only to suggest the plant and the date */
function textOf(u: Uint8Array) {
  const head = u.subarray(0, Math.min(u.length, 3_000_000));
  let a = ''; for (let i = 0; i < head.length; i += 0x8000) a += String.fromCharCode(...Array.from(head.subarray(i, i + 0x8000)));
  let w = ''; try { w = new TextDecoder('utf-16le').decode(head.subarray(0, head.length - (head.length % 2))); } catch { /* */ }
  return `${a}\n${w}`;
}
function dayIn(t: string): string | null {
  // "TODAY (2026/12/03)", "03.12.2026", "2026-12-03"
  let m = t.match(/\b(20\d\d)[/.-](\d{1,2})[/.-](\d{1,2})\b/);
  if (m) { const d = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`; if (!Number.isNaN(Date.parse(d))) return d; }
  m = t.match(/\b(\d{1,2})[/.](\d{1,2})[/.](20\d\d)\b/);
  if (m) { const d = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`; if (!Number.isNaN(Date.parse(d))) return d; }
  return null;
}

async function download(f: SFile) {
  const r = await api<{ name: string; mime: string; b64: string }>(`/api/sending/file?id=${f.id}`);
  const bin = atob(r.b64); const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([u], { type: r.mime || 'application/octet-stream' }));
  const a = document.createElement('a'); a.href = url; a.download = r.name || f.name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export default function SendingConf({ canSave }: { canSave: boolean }) {
  const { toast, subscribe } = useShell();
  const [plants, setPlants] = useState<Plant[]>([]);
  const [items, setItems] = useState<Conf[] | null>(null);
  const [err, setErr] = useState('');
  const [from, setFrom] = useState(addDays(today(), -30));
  const [to, setTo] = useState(addDays(today(), 7));
  const [fPlant, setFPlant] = useState('');
  const [seen, setSeen] = useState<number>(() => { try { return Number(localStorage.getItem(SEEN_KEY) || 0); } catch { return 0; } });
  // the form
  const [files, setFiles] = useState<Pend[]>([]);
  const [plant, setPlant] = useState('');
  const [day, setDay] = useState(today());
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const [auto, setAuto] = useState<{ plant?: boolean; day?: boolean }>({});
  const inp = useRef<HTMLInputElement>(null);
  const [desk, setDesk] = useState<string>('');
  useEffect(() => { try { setDesk(typeof Notification === 'undefined' ? 'none' : Notification.permission); } catch { setDesk('none'); } }, []);

  const load = useCallback(async () => {
    try {
      const r = await api<{ items: Conf[]; latest: number }>(`/api/sending?from=${from}&to=${to}${fPlant ? `&plant=${encodeURIComponent(fPlant)}` : ''}`);
      setItems(r.items); setErr('');
    } catch (e) { setErr((e as Error).message); }
  }, [from, to, fPlant]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { api<{ plants: Plant[] }>('/api/plants').then((r) => setPlants(r.plants || [])).catch(() => {}); }, []);
  useEffect(() => subscribe((m) => { if (m.type === 'sending') void load(); }), [subscribe, load]);
  // opening the page marks what it shows as seen (after a moment, so the "new" marks are seen first)
  useEffect(() => {
    if (!items?.length) return;
    const top = Math.max(...items.map((x) => x.id));
    if (top <= seen) return;
    const t = setTimeout(() => { try { localStorage.setItem(SEEN_KEY, String(top)); window.dispatchEvent(new Event('mas-sending-seen')); } catch { /* */ } }, 1500);
    return () => clearTimeout(t);
  }, [items, seen]);
  useEffect(() => { const f = () => { try { setSeen(Number(localStorage.getItem(SEEN_KEY) || 0)); } catch { /* */ } }; window.addEventListener('storage', f); return () => window.removeEventListener('storage', f); }, []);

  const pname = useMemo(() => Object.fromEntries(plants.map((p) => [p.code.toUpperCase(), p.name || p.code])), [plants]);
  const label = (c: string) => (pname[c] && pname[c] !== c ? `${pname[c]} (${c})` : c);
  const findPlant = (t: string) => {
    const s = sq(t);
    // the longest name first (so "Shadowline 2" wins over "Shadowline")
    const cand = plants.flatMap((p) => [{ k: sq(p.name || ''), c: p.code.toUpperCase() }, { k: sq(p.code), c: p.code.toUpperCase() }]).filter((x) => x.k.length >= 3).sort((a, b) => b.k.length - a.k.length);
    return cand.find((x) => s.includes(x.k))?.c ?? '';
  };

  const add = async (list: FileList | File[]) => {
    const fs = Array.from(list);
    if (!fs.length) return;
    const out: Pend[] = [];
    let tx = '';
    for (const f of fs) {
      if (f.size > MAX_MB * 1048576) { toast(`${f.name} is too big (${MAX_MB} MB at most).`); continue; }
      const u = new Uint8Array(await f.arrayBuffer());
      out.push({ name: f.name, mime: mimeOf(f.name, f.type), b64: toB64(u), size: f.size });
      if (isMail(f.name)) tx += `\n${f.name}\n${textOf(u)}`;
    }
    const next = [...files, ...out].slice(0, 10);
    setFiles(next);
    const mail = next.find((x) => isMail(x.name)) ?? next[0];
    if (mail && !title.trim()) setTitle(titleOf(mail.name));
    // suggestions only: the plant in the mail's name (else its text) and the date in its text — check them before Save
    if (!plant) { const p = findPlant(next.map((x) => x.name).join(' ')) || findPlant(tx); if (p) { setPlant(p); setAuto((a) => ({ ...a, plant: true })); } }
    const d = dayIn(tx); if (d && !auto.day) { setDay(d); setAuto((a) => ({ ...a, day: true })); }
  };

  const reset = () => { setFiles([]); setTitle(''); setNote(''); setPlant(''); setDay(today()); setAuto({}); if (inp.current) inp.current.value = ''; };
  const save = async () => {
    if (!plant) { toast('Choose the plant.'); return; }
    if (!day) { toast('Choose the date.'); return; }
    if (!files.length) { toast('Attach the mail (.msg / .eml).'); return; }
    setBusy(true);
    try {
      await api('/api/sending', { method: 'POST', body: { plant, day, title: title.trim(), note: note.trim(), files: files.map((f) => ({ name: f.name, mime: f.mime, b64: f.b64 })) } });
      toast(`Saved — ${label(plant)} · ${dmy(day)}. The MAS Plan Portal is notified.`);
      reset(); await load();
    } catch (e) { toast((e as Error).message); }
    setBusy(false);
  };
  const remove = async (c: Conf) => {
    if (!window.confirm(`Remove the Sending Confirmation ${label(c.plant)} · ${dmy(c.day)}\n“${c.title || ''}” and its files?`)) return;
    try { await api(`/api/sending?id=${c.id}`, { method: 'DELETE' }); toast('Removed.'); await load(); } catch (e) { toast((e as Error).message); }
  };

  const groups = useMemo(() => {
    const g = new Map<string, Conf[]>();
    for (const c of items || []) { const a = g.get(c.day) || []; a.push(c); g.set(c.day, a); }
    return Array.from(g.entries());
  }, [items]);

  return (
    <main className="page anim sc-page">
      <header className="sc-head">
        <div>
          <h1>Sending Confirmation</h1>
          <p className="muted">{canSave ? 'Attach the confirmation mail (.msg / .eml from Outlook, with the Packing List if you like), choose the plant and the date, and Save — the MAS Plan Portal is told at once and can download it.' : 'The confirmation mails the main system saved, by date and plant. A new one shows here at once — download the mail or its files.'}</p>
        </div>
        {!canSave && desk === 'default' && <button type="button" className="btn" onClick={() => { void Notification.requestPermission().then((p) => setDesk(p)); }}>Turn on desktop alerts</button>}
        {!canSave && desk === 'granted' && <span className="muted small">Desktop alerts on — a new confirmation pops up even when this tab is hidden.</span>}
      </header>

      {canSave && (
        <section className="card sc-form" aria-label="New Sending Confirmation">
          <h2>New confirmation</h2>
          <div className={`sc-drop${drag ? ' on' : ''}`} onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
            onDrop={(e) => { e.preventDefault(); setDrag(false); void add(e.dataTransfer.files); }}>
            <span className="sc-drop-ico" aria-hidden><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2"><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" /></svg></span>
            <b>Drop the mail here</b>
            <span className="muted small">In Outlook drag the mail to the desktop (or File → Save As) — a .msg file. Up to 10 files, {MAX_MB} MB each.</span>
            <label className="btn">Choose files<input ref={inp} type="file" multiple hidden onChange={(e) => { if (e.target.files) void add(e.target.files); }} /></label>
          </div>
          {files.length > 0 && (
            <ul className="sc-pend">{files.map((f, i) => (
              <li key={i}><span className={`sc-ext${isMail(f.name) ? ' mail' : ''}`}>{(f.name.split('.').pop() || '').toUpperCase().slice(0, 4)}</span><span className="sc-fn">{f.name}</span><span className="muted small">{size(f.size)}</span>
                <button type="button" className="btn sm ghost" onClick={() => setFiles((x) => x.filter((_, j) => j !== i))} aria-label={`Remove ${f.name}`}>✕</button></li>))}</ul>
          )}
          <div className="sc-fields">
            <label>Plant {auto.plant && <small className="sc-auto">found in the mail — check</small>}
              <select value={plant} onChange={(e) => { setPlant(e.target.value); setAuto((a) => ({ ...a, plant: false })); }} required>
                <option value="">Choose the plant…</option>
                {plants.map((p) => <option key={p.code} value={p.code.toUpperCase()}>{label(p.code.toUpperCase())}</option>)}
              </select></label>
            <label>Date {auto.day && <small className="sc-auto">found in the mail — check</small>}
              <input type="date" value={day} onChange={(e) => { setDay(e.target.value); setAuto((a) => ({ ...a, day: false })); }} required /></label>
            <label className="sc-wide">Subject<input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="RE: Contourline Sending Conformation" maxLength={300} /></label>
            <label className="sc-wide">Note (optional)<textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={2000} placeholder="e.g. 2 trips — 1st 98 rolls, 2nd 99 rolls" /></label>
          </div>
          <div className="sc-actions">
            <button type="button" className="btn primary" disabled={busy || !files.length || !plant || !day} onClick={() => void save()}>{busy ? 'Saving…' : 'Save and notify the Portal'}</button>
            {(files.length > 0 || title || note) && <button type="button" className="btn ghost" disabled={busy} onClick={reset}>Clear</button>}
          </div>
        </section>
      )}

      <section className="card sc-list" aria-label="Sending Confirmations">
        <div className="sc-list-head">
          <h2>Confirmations</h2>
          <div className="sc-filt">
            <label>From<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
            <label>To<input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
            <label>Plant<select value={fPlant} onChange={(e) => setFPlant(e.target.value)}><option value="">All plants</option>{plants.map((p) => <option key={p.code} value={p.code.toUpperCase()}>{label(p.code.toUpperCase())}</option>)}</select></label>
          </div>
        </div>
        {err && <p className="err">{err}</p>}
        {items === null ? <p className="muted">Loading…</p> : !items.length ? <p className="muted sc-empty">No Sending Confirmation in these dates{fPlant ? ' for this plant' : ''}.</p> : (
          groups.map(([d, cs]) => (
            <div key={d} className="sc-day">
              <h3>{dmy(d)}{d === today() && <span className="pill sc-today">Today</span>}</h3>
              {cs.map((c) => (
                <article key={c.id} className={`sc-item${c.id > seen ? ' new' : ''}`}>
                  <div className="sc-item-top">
                    <span className="sc-plant">{label(c.plant)}</span>
                    {c.id > seen && <span className="pill sc-new">NEW</span>}
                    <b className="sc-title">{c.title}</b>
                    <span className="muted small sc-by">{c.by_user ? `${c.by_user} · ` : ''}{new Date(c.at).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</span>
                  </div>
                  {c.note && <p className="sc-note">{c.note}</p>}
                  <div className="sc-files">
                    {c.files.map((f) => (
                      <button key={f.id} type="button" className="sc-file" onClick={() => { void download(f).catch((e) => toast((e as Error).message)); }} title={`Download ${f.name}`}>
                        <span className={`sc-ext${isMail(f.name) ? ' mail' : ''}`}>{(f.name.split('.').pop() || '').toUpperCase().slice(0, 4)}</span>
                        <span className="sc-fn">{f.name}</span><span className="muted small">{size(f.size)}</span><span aria-hidden>⬇</span>
                      </button>))}
                    {canSave && <button type="button" className="btn sm ghost sc-del" onClick={() => void remove(c)}>Remove</button>}
                  </div>
                </article>
              ))}
            </div>
          ))
        )}
      </section>
    </main>
  );
}
