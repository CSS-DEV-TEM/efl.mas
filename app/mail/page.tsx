'use client';
/**
 * v265: Send email — a mail written here goes out through the Gmail script of Email auto (from the Gmail account that runs
 * it), with my name at the end. The list shows my mails: waiting for the script, or sent.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import Shell, { useShell } from '@/components/Shell';
import { WAY } from '@/components/MailSending';
import { api } from '@/lib/api';
import { usePeople } from '@/lib/people';

type Sent = { id: number; at: string; by: string; subject: string; to: string[]; text: string; sentAt: string | null; sendErr?: string | null; waiting?: boolean; via?: string | null; directErr?: string | null; files: { name: string; size: number }[] };
type F = { name: string; mime: string; b64: string; size: number };
const MAX = 7 * 1024 * 1024;
const kb = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const when = (iso: string) => new Date(iso).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

function Inner() {
  const { user, toast } = useShell();
  const people = usePeople();
  const [to, setTo] = useState<string[]>([]);
  const [toIn, setToIn] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [files, setFiles] = useState<F[]>([]);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<Sent[]>([]);
  const [script, setScript] = useState<string | null>(null);
  const fileIn = useRef<HTMLInputElement>(null);
  const can = user.role !== 'viewer';

  const resend = async (id: number) => {
    try {
      const r = await api<{ direct?: { ok: boolean; via?: string } }>('/api/inbox/resend', { method: 'POST', body: { id } });
      toast(r.direct?.ok ? `Sent by ${WAY[String(r.direct.via)] ?? r.direct.via} ✓` : 'Sent again — the Gmail script sends it on its next run'); void load();
    }
    catch (e) { toast(e instanceof Error ? e.message : 'Could not send again'); }
  };
  const load = useCallback(async () => { try { const r = await api<{ mails: Sent[]; script: string | null }>('/api/mail/sent'); setSent(r.mails); setScript(r.script); } catch { /* later */ } }, []);
  useEffect(() => { void load(); const t = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 30e3); return () => clearInterval(t); }, [load]);

  const addTo = (raw: string) => {
    const xs = raw.split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (!xs.length) return;
    const bad = xs.filter((x) => !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(x));
    if (bad.length) toast(`Not an e-mail address: ${bad.join(', ')}`);
    setTo((t) => Array.from(new Set([...t, ...xs.filter((x) => !bad.includes(x))])).slice(0, 20));
    setToIn('');
  };
  const addFiles = async (list: FileList | null) => {
    if (!list) return;
    const out: F[] = [];
    for (const f of Array.from(list)) {
      const b64 = await new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] ?? ''); r.onerror = () => rej(new Error('read')); r.readAsDataURL(f); });
      out.push({ name: f.name, mime: f.type || 'application/octet-stream', b64, size: f.size });
    }
    setFiles((old) => {
      const all = [...old, ...out].slice(0, 5);
      if (all.reduce((a, f) => a + f.size, 0) > MAX) { toast('The files are too big — at most 7 MB in all.'); return old; }
      return all;
    });
  };
  const send = async () => {
    const all = toIn.trim() ? [...to, ...toIn.split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean)] : to;
    if (!all.length) { toast('Add at least one address.'); return; }
    setBusy(true);
    try {
      const r = await api<{ direct?: { ok: boolean; via?: string } }>('/api/mail/send', { method: 'POST', body: { to: all, subject, body, files: files.map(({ name, mime, b64 }) => ({ name, mime, b64 })) } });
      toast(r.direct?.ok ? `Mail sent ✓ (${WAY[String(r.direct.via)] ?? r.direct.via})` : 'Mail is on its way ✓ — the Gmail script sends it within a few minutes.');
      setTo([]); setToIn(''); setSubject(''); setBody(''); setFiles([]); void load();
    } catch (e) { toast(e instanceof Error ? e.message : 'Could not send.'); }
    finally { setBusy(false); }
  };
  const stale = !script || Date.now() - new Date(script).getTime() > 30 * 60e3;

  return (
    <main className="page anim mail-page">
      <div className="page-head"><div>
        <h1>Send email</h1>
        <p className="muted" style={{ margin: 0 }}>Write a mail here — it goes out from the Email auto Gmail account, with your name at the end.</p>
      </div><Link className="btn" href="/profile/">My profile</Link></div>

      {stale && <div className="notice warn small">The Gmail script of Email auto has not sent anything for a while{script ? ` (last: ${when(script)})` : ''} — mails wait until it runs. Check it on the <Link href="/auto/">Email auto</Link> page.</div>}
      {!can && <div className="notice info">Your account can read only — ask an admin for editor access to send mail.</div>}

      <div className="mail-grid">
        <section className="card mail-compose">
          <h2>New mail</h2>
          <form onSubmit={(e) => { e.preventDefault(); void send(); }}>
            <label>To
              <div className="mail-to">
                {to.map((x) => <span key={x} className="mail-chip">{x}<button type="button" onClick={() => setTo((t) => t.filter((y) => y !== x))} aria-label={`Remove ${x}`}>✕</button></span>)}
                <input value={toIn} placeholder={to.length ? 'Add another…' : 'name@company.com — Enter or comma adds it'} disabled={!can} list="mail-known"
                  onChange={(e) => { const v = e.target.value; if (/[,;]\s*$/.test(v)) addTo(v); else setToIn(v); }}
                  onKeyDown={(e) => { if (e.key === 'Enter' && toIn.trim()) { e.preventDefault(); addTo(toIn); } if (e.key === 'Backspace' && !toIn && to.length) setTo((t) => t.slice(0, -1)); }}
                  onBlur={() => { if (toIn.trim()) addTo(toIn); }} />
                <datalist id="mail-known">{Array.from(new Set(sent.flatMap((m) => m.to))).map((x) => <option key={x} value={x} />)}</datalist>
              </div>
            </label>
            <label>Subject<input value={subject} maxLength={200} disabled={!can} onChange={(e) => setSubject(e.target.value)} placeholder="e.g. Packing List for Shadowline · 14.12.2026" /></label>
            <label>Message<textarea rows={10} value={body} disabled={!can} onChange={(e) => setBody(e.target.value)} placeholder="Write your mail…" /></label>
            <div className="mail-files">
              {files.map((f) => <span key={f.name} className="mail-chip file">📎 {f.name} <small>{kb(f.size)}</small><button type="button" onClick={() => setFiles((x) => x.filter((y) => y !== f))} aria-label={`Remove ${f.name}`}>✕</button></span>)}
              <button type="button" className="btn sm" disabled={!can || files.length >= 5} onClick={() => fileIn.current?.click()}>📎 Attach files</button>
              <input ref={fileIn} type="file" multiple hidden onChange={(e) => { void addFiles(e.target.files); e.target.value = ''; }} />
              <small className="muted">Up to 5 files, 7 MB in all</small>
            </div>
            <div className="mail-acts">
              <span className="muted small">Signed: {people.find((p) => p.username === user.username)?.display || user.username}</span>
              <button type="submit" className="btn primary" disabled={!can || busy || !(to.length || toIn.trim()) || !subject.trim() || !body.trim()} aria-busy={busy || undefined}>{busy ? 'Sending…' : 'Send mail ➤'}</button>
            </div>
          </form>
        </section>

        <section className="card mail-sent">
          <h2>My mails</h2>
          {!sent.length ? <p className="muted small">Nothing sent yet.</p> : (
            <ul>
              {sent.map((m) => (
                <li key={m.id}>
                  <div className="ms-top"><b>{m.subject}</b><span className={`pill ${m.sendErr ? 'bad' : m.sentAt ? 'ok' : 'warn'}`}>{m.sendErr ? 'Not sent' : m.waiting && !m.sentAt ? 'Waiting · Gmail daily limit' : m.sentAt ? `Sent ${when(m.sentAt)}${m.via ? ` · ${WAY[m.via] ?? m.via}` : ''}` : 'Waiting for the Gmail script'}</span></div>
                  {m.directErr && !m.sentAt && <div className="notice warn small">The system could not send it ({m.directErr}) — the Gmail script sends it on its next run.</div>}
                  {m.sendErr && <div className="notice bad small">Gmail did not send it: {m.sendErr} <button type="button" className="btn sm" onClick={() => void resend(m.id)}>↻ Send again</button></div>}
                  <small className="muted">To {m.to.join(', ')} · {when(m.at)}{m.files.length ? ` · 📎 ${m.files.map((f) => f.name).join(', ')}` : ''}</small>
                  <p>{m.text}</p>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </main>
  );
}
export default function Page() { return <Shell><Inner /></Shell>; }
