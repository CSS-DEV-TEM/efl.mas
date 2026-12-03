'use client';
/**
 * v226 (API 145): the bell in the top bar — notifications for this system, now: a plan uploaded from the MAS Plan Portal.
 * Live (the Worker sends type "notify"): a toast at once and the count on the bell; also read again every 5 min and when the
 * tab comes back. Opening the list marks them read (for this user). Desktop alerts only when the user turns them on here.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '@/lib/api';
import type { LiveMessage } from '@/lib/live';

interface Note { id: number; at: string; by_user: string | null; kind: string; title: string; detail: string | null; rid: string | null }

const ago = (iso: string) => {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now'; if (s < 3600) return `${Math.floor(s / 60)} min ago`; if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleString();
};

export default function NotifyBell({ subscribe, toast }: { subscribe: (fn: (m: LiveMessage) => void) => () => void; toast: (m: string) => void }) {
  const [items, setItems] = useState<Note[]>([]);
  const [unread, setUnread] = useState(0);
  const [ok, setOk] = useState(true); // an older Worker has no notifications: no bell
  const [open, setOpen] = useState(false);
  const [desk, setDesk] = useState<NotificationPermission | 'none'>('none');
  const btn = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState({ top: 60, right: 16 });

  const load = useCallback(async () => {
    try { const r = await api<{ items: Note[]; unread: number }>('/api/notify'); setItems(r.items); setUnread(r.unread); setOk(true); }
    catch { setOk(false); }
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 300000);
    const vis = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', vis);
    try { setDesk(typeof Notification === 'undefined' ? 'none' : Notification.permission); } catch { /* not in this browser */ }
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', vis); };
  }, [load]);
  useEffect(() => subscribe((m) => {
    if (m.type !== 'notify') return;
    const n = { id: Number(m.id), at: String(m.at || new Date().toISOString()), by_user: (m.by as string) ?? null, kind: String(m.kind || ''), title: String(m.title || ''), detail: (m.detail as string) ?? null, rid: (m.rid as string) ?? null };
    setItems((x) => (x.some((y) => y.id === n.id) ? x : [n, ...x].slice(0, 40)));
    setUnread((u) => u + 1);
    toast(`🔔 ${n.title}${n.detail ? ' — ' + n.detail : ''}`);
    try {
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.visibilityState === 'hidden') new Notification(n.title, { body: n.detail || '', tag: 'mas-notify-' + n.id });
    } catch { /* desktop alerts are only a convenience */ }
  }), [subscribe, toast]);

  const show = () => {
    const r = btn.current?.getBoundingClientRect();
    if (r) setPos({ top: Math.round(r.bottom + 8), right: Math.max(8, Math.round(window.innerWidth - r.right)) });
    setOpen((o) => !o);
    if (!open && unread && items.length) { setUnread(0); void api('/api/notify/read', { method: 'POST', body: { id: items[0].id } }).catch(() => {}); }
  };
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [open]);

  if (!ok) return null;
  return (
    <>
      <button ref={btn} type="button" className={`nb-btn${unread ? ' has' : ''}`} onClick={show} aria-haspopup="dialog" aria-expanded={open}
        aria-label={unread ? `${unread} new notification${unread === 1 ? '' : 's'}` : 'Notifications'} title="Notifications">
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M6 9a6 6 0 1 1 12 0c0 5 2 6.5 2 6.5H4S6 14 6 9" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" /><path d="M10 19a2 2 0 0 0 4 0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
        {unread > 0 && <b className="nb-count">{unread > 99 ? '99+' : unread}</b>}
      </button>
      {open && typeof document !== 'undefined' && createPortal(
        <>
          <div className="nb-back" onClick={() => setOpen(false)} aria-hidden />
          <div className="nb-panel" role="dialog" aria-label="Notifications" style={{ top: pos.top, right: pos.right }}>
            <header><b>Notifications</b>
              {desk === 'default' && <button type="button" className="btn sm" onClick={() => { void Notification.requestPermission().then((p) => setDesk(p)); }}>Desktop alerts</button>}
              {desk === 'granted' && <span className="muted small">Desktop alerts on</span>}
            </header>
            {!items.length ? <p className="muted nb-empty">No notifications yet. A plan uploaded from the MAS Plan Portal, and a Sending Confirmation saved, show here.</p> : (
              <ul>{items.map((n) => (
                <li key={n.id} className={`nb-item k-${n.kind}`} onClick={n.kind === 'sending' ? () => { setOpen(false); location.href = '/sending/'; } : undefined} style={n.kind === 'sending' ? { cursor: 'pointer' } : undefined}>
                  <span className="nb-ico" aria-hidden>{n.kind === 'sending' ? '✉' : '⬆'}</span>
                  <span><b>{n.title}</b>{n.detail && <small>{n.detail}</small>}<time dateTime={n.at}>{ago(n.at)}</time></span>
                </li>))}</ul>
            )}
          </div>
        </>, document.body)}
    </>
  );
}
