'use client';
/**
 * v275 · Settings → Email auto → Mail sending (Admin): the worker sends the Packing List mails and the mails written in
 * the system itself — Cloudflare Email Service and / or Microsoft 365 — so the Gmail script's daily limit no longer
 * stops them. What these cannot send still goes by the Gmail script. Keys live only in Cloudflare (bindings / Secrets).
 */
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';

type Via = 'auto' | 'cloudflare' | 'm365' | 'gmail';
type Info = {
  via: Via;
  cloudflare: { ready: boolean; binding: boolean; from: string | null };
  m365: { ready: boolean; sender: string | null; missing: string[] };
  last: { via: string | null; ok: boolean; err: string | null; at: string } | null;
};
const VIA_LABEL: Record<Via, string> = {
  auto: 'Cloudflare first, then Microsoft 365, then the Gmail script',
  cloudflare: 'Cloudflare first, then Microsoft 365, then the Gmail script',
  m365: 'Microsoft 365 first, then Cloudflare, then the Gmail script',
  gmail: 'The Gmail script only (as before)',
};
export const WAY: Record<string, string> = { cloudflare: 'Cloudflare', m365: 'Microsoft 365', gmail: 'Gmail script', pc: 'MAS Mailer (Gmail on the office PC)' };
type Seen = { at: string; host: string; ver: string; sent: number; err: string | null; online: boolean } | null;
type MKey = { set: boolean; by: string | null; at: string | null; mode?: 'overflow' | 'first'; seen: Seen };

export default function MailSending({ toast }: { toast: (m: string) => void }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [err, setErr] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<{ via: string; ok: boolean; err?: string }[] | null>(null);
  const [mk, setMk] = useState<MKey | null>(null);
  const [fresh, setFresh] = useState<{ key: string; api: string } | null>(null);
  const loadMk = useCallback(async () => { try { setMk(await api<MKey>('/api/inbox/mailer/key')); } catch { setMk(null); } }, []);
  useEffect(() => { void loadMk(); const t = setInterval(() => { void loadMk(); }, 60000); return () => clearInterval(t); }, [loadMk]);
  const makeKey = async () => {
    if (mk?.set && !confirm('Make a new MAS Mailer key? The PC that uses the old key stops sending until setup.bat is run again with the new key.')) return;
    try { const r = await api<{ key: string; api: string }>('/api/inbox/mailer/key', { method: 'POST' }); setFresh(r); void loadMk(); }
    catch (e) { toast(e instanceof Error ? e.message : 'Could not make the key'); }
  };
  const setupFile = (f: { key: string; api: string }) => {
    const blob = new Blob([JSON.stringify({ api: f.api, key: f.key, made: new Date().toISOString(), note: 'MAS Mailer set-up file: setup.bat reads it and then removes it. Keep it to yourself.' }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'mas-mailer-setup.json';
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  const setMode = async (mode: 'overflow' | 'first') => {
    try { await api('/api/inbox/mailer/mode', { method: 'POST', body: { mode } }); void loadMk(); toast('Saved'); }
    catch (e) { toast(e instanceof Error ? e.message : 'Could not save'); }
  };
  const dropKey = async () => {
    if (!confirm('Remove the MAS Mailer key? The PC stops sending; the Gmail script sends everything again.')) return;
    try { await api('/api/inbox/mailer/key', { method: 'DELETE' }); setFresh(null); void loadMk(); toast('MAS Mailer key removed'); }
    catch (e) { toast(e instanceof Error ? e.message : 'Could not remove'); }
  };
  const load = useCallback(async () => { try { setInfo(await api<Info>('/api/inbox/mailvia')); setErr(''); } catch (e) { setErr(e instanceof Error ? e.message : 'Could not read'); } }, []);
  useEffect(() => { void load(); }, [load]);
  const save = async (via: Via) => {
    try { setInfo(await api<Info>('/api/inbox/mailvia', { method: 'POST', body: { via } })); toast('Mail sending saved'); }
    catch (e) { toast(e instanceof Error ? e.message : 'Could not save'); }
  };
  const sendTest = async () => {
    setBusy(true); setTest(null);
    try { const r = await api<{ results: { via: string; ok: boolean; err?: string }[] }>('/api/inbox/mailtest', { method: 'POST', body: { to } }); setTest(r.results); void load(); }
    catch (e) { toast(e instanceof Error ? e.message : 'Could not send'); }
    finally { setBusy(false); }
  };
  if (err) return <div className="notice bad small">Mail sending: {err}</div>;
  if (!info) return null;
  const none = !info.cloudflare.ready && !info.m365.ready;
  return (
    <div className="ms-box">
      <div className="set-row">
        <span><b>Mail sending</b><small>Packing List mails and mails written in the system go straight from the system — not limited by Gmail&apos;s 100 a day. Whatever cannot go this way is sent by the Gmail script, as before. Replies to the planner team&apos;s mails always go from Gmail.</small></span>
        <select value={info.via} onChange={(e) => void save(e.target.value as Via)} aria-label="Mail sending order" style={{ maxWidth: 420 }}>
          {(['auto', 'm365', 'gmail'] as Via[]).map((v) => <option key={v} value={v}>{VIA_LABEL[v]}</option>)}
        </select>
      </div>
      <div className="ms-ways">
        <div className={`ms-way ${info.cloudflare.ready ? 'on' : ''}`}>
          <b>Cloudflare Email Service</b>
          <span className={`pill ${info.cloudflare.ready ? 'ok' : ''}`}>{info.cloudflare.ready ? 'Set up' : 'Not set up'}</span>
          <small>{info.cloudflare.ready ? `Sends as ${info.cloudflare.from}` : `Worker → Settings → Bindings: “Send email” named EMAIL${info.cloudflare.binding ? ' ✓' : ''} · Variable MAIL_FROM = an address of a domain added to Email Sending${info.cloudflare.from ? ' ✓' : ''}`}</small>
        </div>
        <div className={`ms-way ${info.m365.ready ? 'on' : ''}`}>
          <b>Microsoft 365</b>
          <span className={`pill ${info.m365.ready ? 'ok' : ''}`}>{info.m365.ready ? 'Set up' : 'Not set up'}</span>
          <small>{info.m365.ready ? `Sends as ${info.m365.sender}` : `IT: an Entra app with Mail.Send (application) for one mailbox · Worker Secrets: ${info.m365.missing.join(', ')}`}</small>
        </div>
      </div>
      <div className={`ms-way ms-pc ${mk?.seen?.online ? 'on' : ''}`}>
        <b>MAS Mailer — Gmail from the office PC</b>
        <span className={`pill ${mk?.seen?.online ? (mk.seen.err ? 'warn' : 'ok') : mk?.set ? 'warn' : ''}`}>{mk?.seen?.online ? (mk.seen.err ? 'Online · needs a look' : 'Online') : mk?.set ? (mk.seen ? 'Offline' : 'Not started') : 'Not set up'}</span>
        <small>
          {mk?.seen
            ? <>{mk.seen.online ? 'Sending' : 'Last seen'} on {mk.seen.host || 'the PC'} · {new Date(mk.seen.at).toLocaleString()} · sent to {mk.seen.sent} recipient(s) in 24 h (Gmail allows about 500) · v{mk.seen.ver}{mk.seen.err ? <> · <b className="bad">{mk.seen.err}</b></> : null}</>
            : 'A small program (setup.bat, no admin) on a PC that is on in the day: it sends the Packing List mails by Gmail SMTP when the Gmail script cannot. Mails from every user and every Pick go through it — not only the mails of the person on that PC.'}
        </small>
        <label className="ms-mode" style={{ gridColumn: '1 / -1' }}>
          <span>Sends</span>
          <select value={mk?.mode ?? 'overflow'} onChange={(e) => void setMode(e.target.value as 'overflow' | 'first')} aria-label="When MAS Mailer sends">
            <option value="overflow">Only when the Gmail script&apos;s daily limit is used up (recommended)</option>
            <option value="first">Every mail first — the Gmail script is the backup</option>
          </select>
        </label>
        <span className="row" style={{ gridColumn: '1 / -1' }}>
          <a className="btn sm primary" href="/downloads/MAS-Mailer.zip" download="MAS-Mailer.zip" title="The MAS Mailer program for any Windows 10 / 11 PC (setup.bat, no admin)">⬇ Download MAS Mailer</a>
          <button type="button" className="btn sm" onClick={() => void makeKey()}>{mk?.set ? 'Make a new key' : 'Make a key'}</button>
          {mk?.set && <button type="button" className="btn sm ghost" onClick={() => void dropKey()}>Remove</button>}
          {mk?.at && <span className="muted small">key by {mk.by} · {new Date(mk.at).toLocaleDateString()}</span>}
        </span>
        {fresh && (
          <div className="notice warn small" style={{ gridColumn: '1 / -1' }}>
            Download the set-up file now (the key is shown only this once) — setup.bat finds it in Downloads and fills in the API address and key by itself:
            <div className="row" style={{ margin: '6px 0' }}>
              <button type="button" className="btn sm primary" onClick={() => setupFile(fresh)}>⬇ Download set-up file</button>
              <span className="muted">mas-mailer-setup.json — keep it to yourself; setup removes it after use</span>
            </div>
            Or type them in setup.bat:
            <div className="ms-fresh"><span>API address</span><code>{fresh.api}</code><button type="button" className="btn sm" onClick={() => { void navigator.clipboard.writeText(fresh.api); toast('Copied'); }}>Copy</button></div>
            <div className="ms-fresh"><span>MAS Mailer key</span><code>{fresh.key}</code><button type="button" className="btn sm" onClick={() => { void navigator.clipboard.writeText(fresh.key); toast('Copied'); }}>Copy</button></div>
          </div>
        )}
      </div>
      {info.last && (
        <div className={`notice small ${info.last.ok ? 'ok' : 'warn'}`}>
          Last mail from the system: {info.last.ok ? `sent by ${WAY[String(info.last.via)] ?? info.last.via}` : `could not go (${info.last.err ?? 'unknown'}) — the Gmail script sends it`} · {new Date(info.last.at).toLocaleString()}
        </div>
      )}
      <div className="set-row">
        <span><b>Test mail</b><small>{none ? 'For Cloudflare / Microsoft 365 (MAS Mailer has its own test in setup.bat).' : 'Sends one short mail by Cloudflare / Microsoft 365, each that is set up.'}</small></span>
        <span className="row">
          <input type="email" value={to} onChange={(e) => setTo(e.target.value)} placeholder="you@company.com" aria-label="Test mail address" style={{ minWidth: 220 }} />
          <button className="btn sm" disabled={busy || none || !to.includes('@')} onClick={() => void sendTest()}>{busy ? 'Sending…' : 'Send test'}</button>
        </span>
      </div>
      {test && <ul className="ms-test small">{test.map((t) => <li key={t.via} className={t.ok ? 'ok' : 'bad'}>{WAY[t.via] ?? t.via}: {t.ok ? 'sent ✓ — check the inbox (and Junk)' : t.err}</li>)}</ul>}
    </div>
  );
}
