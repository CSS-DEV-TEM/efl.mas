'use client';
/**
 * v269 · Messenger — chat, voice calls and screen share in one small window. The desktop app (desktop/mas_messenger.py)
 * opens this page; it also works in any browser. The page tells the app about new messages, rings and the sign-in
 * through window.pywebview.api (only there) so the app can show Windows notices and bring its window up.
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import Shell, { useShell } from '@/components/Shell';
import ChatDock from '@/components/ChatDock';
import Avatar from '@/components/Avatar';
import { API_URL, APP_VERSION, clearSession, getDiv, getSession } from '@/lib/api';
import { nameOf, useProfile, usePeople } from '@/lib/people';

type Bridge = {
  session?: (token: string, user: string, api: string, div: string) => Promise<unknown>;
  notify?: (title: string, body: string) => Promise<unknown>;
  attention?: (why: string) => Promise<unknown>;
  badge?: (n: number) => Promise<unknown>;
  signout?: () => Promise<unknown>;
};
const bridge = (): Bridge | null => (typeof window !== 'undefined' ? ((window as unknown as { pywebview?: { api?: Bridge } }).pywebview?.api ?? null) : null);
/** the bridge comes a little after the page (event 'pywebviewready') */
const withBridge = (fn: (b: Bridge) => void) => {
  const b = bridge(); if (b) { try { fn(b); } catch { /* app closing */ } return; }
  const h = () => { const x = bridge(); if (x) try { fn(x); } catch { /* app closing */ } };
  window.addEventListener('pywebviewready', h, { once: true });
};

function Inner() {
  const { user, live, subscribe, toast } = useShell();
  const prof = useProfile();
  const people = usePeople();
  const [app, setApp] = useState(false);
  const onlineN = people.filter((p) => p.online && p.username !== user.username).length;

  useEffect(() => {
    document.documentElement.classList.add('msgr-on');
    return () => document.documentElement.classList.remove('msgr-on');
  }, []);
  // give the app the sign-in, so it can check for calls while the window is hidden
  useEffect(() => {
    const s = getSession(); if (!s) return;
    withBridge((b) => { setApp(true); void b.session?.(s.token, s.user.username, API_URL, getDiv()); });
  }, [user.username]);
  // rings: bring the window up
  useEffect(() => {
    const h = (e: Event) => {
      const d = (e as CustomEvent<{ ringing: boolean; from: string }>).detail;
      if (d?.ringing) withBridge((b) => { void b.attention?.(`📞 ${nameOf(people.find((p) => p.username === d.from), d.from)} is calling`); });
    };
    window.addEventListener('mas-call-state', h);
    return () => window.removeEventListener('mas-call-state', h);
  }, [people]);
  const onUnread = useCallback((n: number) => {
    document.title = n > 0 ? `(${n}) MAS Messenger` : 'MAS Messenger';
    withBridge((b) => { void b.badge?.(n); });
  }, []);
  const onMessage = useCallback((title: string, body: string) => {
    if (document.visibilityState === 'visible' && document.hasFocus()) return;
    withBridge((b) => { void b.notify?.(title, body.length > 160 ? body.slice(0, 157) + '…' : body); });
  }, []);
  const signOut = () => {
    if (!confirm('Sign out of MAS Messenger?')) return;
    withBridge((b) => { void b.signout?.(); });
    clearSession(); location.href = '/login/';
  };

  return (
    <div className="msgr">
      <div className="msgr-top">
        <Avatar src={prof?.avatar} name={prof?.display || user.username} size={30} online={live === 'live'} />
        <div style={{ display: 'grid', minWidth: 0 }}>
          <b>{prof?.display || user.username}</b>
          <small>{live === 'live' ? '● live' : live === 'connecting' ? 'connecting…' : 'updates on activity'} · {onlineN} online</small>
        </div>
        <span className="grow" />
        {!app && <Link href="/" className="btn sm ghost" title="Open the full system">System</Link>}
        <button type="button" className="btn sm ghost" onClick={signOut} title={`Sign out · ${APP_VERSION}`}>Sign out</button>
      </div>
      <div className="msgr-body">
        <ChatDock inline subscribe={subscribe} live={live} toast={toast} onUnread={onUnread} onMessage={onMessage} />
      </div>
    </div>
  );
}

export default function MessengerPage() {
  return <Shell bare><Inner /></Shell>;
}
