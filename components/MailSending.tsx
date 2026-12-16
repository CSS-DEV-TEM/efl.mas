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
export const WAY: Record<string, string> = { cloudflare: 'Cloudflare', m365: 'Microsoft 365', gmail: 'Gmail script' };

export default function MailSending({ toast }: { toast: (m: string) => void }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [err, setErr] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<{ via: string; ok: boolean; err?: string }[] | null>(null);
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
      {info.last && (
        <div className={`notice small ${info.last.ok ? 'ok' : 'warn'}`}>
          Last mail from the system: {info.last.ok ? `sent by ${WAY[String(info.last.via)] ?? info.last.via}` : `could not go (${info.last.err ?? 'unknown'}) — the Gmail script sends it`} · {new Date(info.last.at).toLocaleString()}
        </div>
      )}
      <div className="set-row">
        <span><b>Test mail</b><small>{none ? 'Set up Cloudflare or Microsoft 365 first.' : 'Sends one short mail by each way that is set up.'}</small></span>
        <span className="row">
          <input type="email" value={to} onChange={(e) => setTo(e.target.value)} placeholder="you@company.com" aria-label="Test mail address" style={{ minWidth: 220 }} />
          <button className="btn sm" disabled={busy || none || !to.includes('@')} onClick={() => void sendTest()}>{busy ? 'Sending…' : 'Send test'}</button>
        </span>
      </div>
      {test && <ul className="ms-test small">{test.map((t) => <li key={t.via} className={t.ok ? 'ok' : 'bad'}>{WAY[t.via] ?? t.via}: {t.ok ? 'sent ✓ — check the inbox (and Junk)' : t.err}</li>)}</ul>}
    </div>
  );
}
