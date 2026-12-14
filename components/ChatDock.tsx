'use client';
/**
 * v265 · Chat — the 💬 button in the top bar opens a panel: the Everyone room and every user (online first, with photo and
 * last message); a chat shows the messages, ✓✓ when the other one has read them. New messages come at once through the
 * realtime hub (it only says who wrote to whom); without it the panel asks every few seconds while open.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, getSession } from '@/lib/api';
import { stretch } from '@/lib/budget';
import type { LiveMessage, LiveState } from '@/lib/live';
import { loadPeople, nameOf, usePeople, type Person } from '@/lib/people';
import Avatar from './Avatar';
import { MAX_IN_CALL, startCall } from './CallDock';

type Msg = { id: number; at: string; from: string; to: string; body: string };
type Unread = { total: number; by: Record<string, number>; last: Record<string, { at: string; from: string; body: string }> };

const hhmm = (iso: string) => { const d = new Date(iso); const t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString([], { day: '2-digit', month: 'short' })} ${t}`; };
const ago = (iso: string | null) => { if (!iso) return 'never signed in'; const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000); return m < 60 ? `seen ${m} min ago` : m < 1440 ? `seen ${Math.round(m / 60)} h ago` : `seen ${Math.round(m / 1440)} d ago`; };

export default function ChatDock({ subscribe, live, toast, inline, onUnread, onMessage }: {
  subscribe: (fn: (m: LiveMessage) => void) => () => void; live: LiveState; toast: (t: string) => void;
  /** v269: the Messenger page — the panel is the page, always open, no button */
  inline?: boolean; onUnread?: (total: number) => void; onMessage?: (title: string, body: string) => void;
}) {
  const me = getSession()?.user.username ?? '';
  const people = usePeople();
  const [open, setOpenRaw] = useState(!!inline);
  const setOpen = useCallback((v: boolean | ((o: boolean) => boolean)) => { if (!inline) setOpenRaw(v); }, [inline]);
  const [peer, setPeer] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [seen, setSeen] = useState(0);
  const [un, setUn] = useState<Unread>({ total: 0, by: {}, last: {} });
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState('');
  const [pick, setPick] = useState<string[] | null>(null); // v266: choosing people for a group call
  const listRef = useRef<HTMLDivElement>(null);
  const peerRef = useRef<string | null>(null); peerRef.current = open ? peer : null;
  const lastId = useRef(0);

  const loadUnread = useCallback(async () => { try { setUn(await api<Unread>('/api/chat/unread')); } catch { /* next time */ } }, []);
  const loadChat = useCallback(async (p: string, fresh = false) => {
    try {
      const r = await api<{ msgs: Msg[]; seen: number }>(`/api/chat?with=${encodeURIComponent(p)}${fresh ? '' : `&after=${lastId.current}`}`);
      if (peerRef.current !== p) return;
      setMsgs((old) => { const all = fresh ? r.msgs : [...old, ...r.msgs.filter((m) => !old.some((o) => o.id === m.id))]; lastId.current = all.length ? all[all.length - 1].id : 0; return all; });
      setSeen(r.seen);
      if (r.msgs.length) void loadUnread();
    } catch { /* next time */ }
  }, [loadUnread]);

  // unread: at the start, then every 30 s (Saver / Strict longer); at once when the hub says someone wrote
  useEffect(() => {
    void loadUnread();
    let t: ReturnType<typeof setTimeout>;
    const loop = () => { t = setTimeout(() => { if (document.visibilityState === 'visible') void loadUnread(); loop(); }, stretch(live === 'live' ? 60000 : 30000)); };
    loop();
    return () => clearTimeout(t);
  }, [loadUnread, live]);
  useEffect(() => subscribe((m) => {
    if (m.type === 'people') { void loadPeople(true).catch(() => {}); return; }
    if (m.type !== 'chat' || m.from === me) return;
    const to = String(m.to ?? ''); const from = String(m.from ?? '');
    if (to !== me && to !== '*') return;
    const chat = to === '*' ? '*' : from;
    if (peerRef.current === chat) void loadChat(chat);
    else void api<Unread>('/api/chat/unread').then((u) => {
      setUn(u);
      const l = u.last[chat];
      if (l) toast(`💬 ${chat === '*' ? 'Everyone · ' : ''}${nameOf(people.find((p) => p.username === from), from)}: ${l.body}`);
      if (l) onMessage?.(`${nameOf(people.find((p) => p.username === from), from)}${chat === '*' ? ' · Everyone' : ''}`, l.body);
    }).catch(() => {});
    // v269: the Messenger app also tells Windows when the open chat gets a message while the window is hidden
    if (peerRef.current === chat && document.visibilityState !== 'visible') { const l = String(m.body ?? ''); onMessage?.(nameOf(people.find((p) => p.username === from), from), l || 'New message'); }
  }), [subscribe, me, loadChat, toast, people, onMessage]);
  useEffect(() => { onUnread?.(un.total); }, [un.total, onUnread]);
  // an open chat with no hub: ask every 6 s
  useEffect(() => {
    if (!open || !peer) return;
    lastId.current = 0; setMsgs([]); setSeen(0);
    void loadChat(peer, true);
    if (live === 'live') return;
    const t = setInterval(() => { if (document.visibilityState === 'visible') void loadChat(peer); }, stretch(6000));
    return () => clearInterval(t);
  }, [open, peer, live, loadChat]);
  useEffect(() => { const el = listRef.current; if (el) el.scrollTop = el.scrollHeight; }, [msgs.length, peer]);
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { if (peer) setPeer(null); else setOpen(false); } };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [open, peer]);

  const send = async () => {
    const b = text.trim(); if (!b || !peer || busy) return;
    setBusy(true);
    try { const r = await api<{ msg: Msg }>('/api/chat', { method: 'POST', body: { to: peer, body: b } }); setText(''); setMsgs((m) => [...m, r.msg]); lastId.current = r.msg.id; void loadUnread(); }
    catch (e) { toast(e instanceof Error ? e.message : 'Could not send.'); }
    finally { setBusy(false); }
  };

  const others = useMemo(() => people.filter((p) => p.username !== me && (!q || `${p.username} ${p.display ?? ''} ${p.title ?? ''}`.toLowerCase().includes(q.toLowerCase())))
    .sort((a, b) => (un.by[b.username] ?? 0) - (un.by[a.username] ?? 0) || Number(b.online) - Number(a.online) || (un.last[b.username]?.at ?? '').localeCompare(un.last[a.username]?.at ?? '') || a.username.localeCompare(b.username)), [people, me, q, un]);
  const onlineN = people.filter((p) => p.online && p.username !== me).length;
  const who = (u: string): Person | undefined => people.find((p) => p.username === u);
  const cur = peer && peer !== '*' ? who(peer) : undefined;

  const panel = (
        <aside className="chat-panel" aria-label="Chat">

          {!peer ? (
            <>
              <header className="chat-head">
                <div><b>Chat</b><small>{onlineN} online now</small></div>
                <button type="button" className="chat-x" onClick={() => setOpen(false)} aria-label="Close chat">✕</button>
              </header>
              <label className="chat-search"><span className="sr-only">Find someone</span><input type="search" placeholder="Find someone…" value={q} onChange={(e) => setQ(e.target.value)} /></label>
              <ul className="chat-people">
                <li>
                  <button type="button" onClick={() => setPeer('*')}>
                    <span className="av room" style={{ width: 40, height: 40 }} aria-hidden><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="9" cy="8" r="3.2" /><circle cx="17" cy="9" r="2.4" /><path d="M3 19c.6-3.2 3-5 6-5s5.4 1.8 6 5M15 14.5c2.6-.3 4.8 1.2 5.5 4" /></svg></span>
                    <span className="cp-txt"><b>Everyone</b><small>{un.last['*'] ? `${nameOf(who(un.last['*'].from), un.last['*'].from)}: ${un.last['*'].body}` : 'The team room — all users'}</small></span>
                    {(un.by['*'] ?? 0) > 0 && <em className="cp-n">{un.by['*']}</em>}
                  </button>
                </li>
                {others.map((p) => (
                  <li key={p.username}>
                    <button type="button" onClick={() => setPeer(p.username)}>
                      <Avatar src={p.avatar} name={p.display || p.username} size={40} online={p.online} />
                      <span className="cp-txt"><b>{p.display || p.username}{p.display && <span className="muted"> · {p.username}</span>}</b>
                        <small>{un.last[p.username] ? `${un.last[p.username].from === me ? 'You: ' : ''}${un.last[p.username].body}` : p.online ? (p.title || 'Online now') : `${p.title ? `${p.title} · ` : ''}${ago(p.seen)}`}</small></span>
                      {(un.by[p.username] ?? 0) > 0 && <em className="cp-n">{un.by[p.username]}</em>}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <>
              <header className="chat-head">
                <button type="button" className="chat-back" onClick={() => setPeer(null)} aria-label="Back to people">‹</button>
                {peer === '*' ? <span className="av room" style={{ width: 36, height: 36 }} aria-hidden>👥</span> : <Avatar src={cur?.avatar} name={cur?.display || peer} size={36} online={cur?.online} />}
                <div><b>{peer === '*' ? 'Everyone' : cur?.display || peer}</b><small>{peer === '*' ? `${people.length} users` : cur?.online ? 'Online now' : ago(cur?.seen ?? null)}</small></div>
                {peer !== '*' ? (
                  <button type="button" className="chat-call" onClick={() => { startCall([peer]); setOpen(false); }} aria-label={`Voice call ${cur?.display || peer}`} title="Voice call">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden><path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1A17 17 0 0 1 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1z" /></svg>
                  </button>
                ) : (
                  <button type="button" className="chat-call wide" onClick={() => setPick(pick ? null : [])} aria-expanded={!!pick} title="Group voice call">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden><path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1A17 17 0 0 1 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1z" /></svg><span>Group call</span>
                  </button>
                )}
                <button type="button" className="chat-x" onClick={() => setOpen(false)} aria-label="Close chat">✕</button>
              </header>
              {peer === '*' && pick && (
                <div className="chat-pick">
                  <small>Choose up to {MAX_IN_CALL - 1} people for a group voice call</small>
                  <ul>
                    {people.filter((p) => p.username !== me).sort((a, b) => Number(b.online) - Number(a.online)).map((p) => {
                      const on = pick.includes(p.username);
                      return (
                        <li key={p.username}><label className={on ? 'on' : ''}>
                          <input type="checkbox" checked={on} disabled={!on && pick.length >= MAX_IN_CALL - 1} onChange={() => setPick(on ? pick.filter((x) => x !== p.username) : [...pick, p.username])} />
                          <Avatar src={p.avatar} name={p.display || p.username} size={28} online={p.online} /><span>{p.display || p.username}</span>
                        </label></li>
                      );
                    })}
                  </ul>
                  <button type="button" className="btn primary sm" disabled={!pick.length} onClick={() => { startCall(pick); setPick(null); setOpen(false); }}>📞 Call {pick.length ? `${pick.length} ${pick.length === 1 ? 'person' : 'people'}` : ''}</button>
                </div>
              )}
              <div className="chat-msgs" ref={listRef} role="log" aria-live="polite">
                {!msgs.length && <p className="chat-empty">No messages yet — say hello 👋</p>}
                {msgs.map((m, i) => {
                  const mine = m.from === me; const prev = msgs[i - 1];
                  const head = !prev || prev.from !== m.from || new Date(m.at).getTime() - new Date(prev.at).getTime() > 5 * 60e3;
                  const w = who(m.from);
                  return (
                    <div key={m.id} className={`cm${mine ? ' me' : ''}${head ? ' head' : ''}`}>
                      {!mine && peer === '*' && (head ? <Avatar src={w?.avatar} name={w?.display || m.from} size={28} /> : <span className="cm-gap" />)}
                      <div className="cm-b">
                        {head && !mine && peer === '*' && <b className="cm-who">{w?.display || m.from}</b>}
                        <p>{m.body}</p>
                        <small>{hhmm(m.at)}{mine && peer !== '*' && <span className={`cm-tick${seen >= m.id ? ' read' : ''}`} title={seen >= m.id ? 'Read' : 'Sent'}>{seen >= m.id ? ' ✓✓' : ' ✓'}</span>}</small>
                      </div>
                    </div>
                  );
                })}
              </div>
              <form className="chat-in" onSubmit={(e) => { e.preventDefault(); void send(); }}>
                <label className="sr-only" htmlFor="chat-text">Message</label>
                <textarea id="chat-text" rows={1} placeholder="Type a message…  (Enter sends, Shift+Enter = new line)" value={text} maxLength={2000}
                  onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }} autoFocus />
                <button type="submit" className="chat-send" disabled={!text.trim() || busy} aria-label="Send">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M4 12l16-8-6 16-2.5-6.5z" /><path d="M11.5 13.5L20 4" /></svg>
                </button>
              </form>
            </>
          )}
        </aside>
  );
  const body = (
    <>
      <button type="button" className={`chat-btn${un.total ? ' has' : ''}`} onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={`Chat${un.total ? ` — ${un.total} new` : ''}`} title={`Chat · ${onlineN} online`}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" /><path d="M8.5 11h7M8.5 14h4" /></svg>
        {un.total > 0 && <b className="chat-badge">{un.total > 99 ? '99+' : un.total}</b>}
      </button>
      {/* the panel goes on <body>: the top bar's glass (backdrop-filter) would hold a fixed panel inside the bar */}
      {open && createPortal(<>
        <div className="chat-scrim" onClick={() => setOpen(false)} aria-hidden />
        {panel}
      </>, document.body)}
    </>
  );
  return inline ? panel : body;
}
