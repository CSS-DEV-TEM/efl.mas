'use client';
/**
 * v269 · Messenger — chat, voice calls and screen share in one small window. The desktop app (desktop/mas_messenger.py)
 * opens this page; it also works in any browser. The page tells the app about new messages, rings and the sign-in
 * through window.pywebview.api (lib/desktop.ts) so the app can show Windows notices and bring its window up.
 * v270: “System” opens the whole system in the same app window (and “💬 Messenger” in the top bar comes back).
 */
import { useCallback, useEffect } from 'react';
import Link from 'next/link';
import Shell, { useShell } from '@/components/Shell';
import ChatDock from '@/components/ChatDock';
import Avatar from '@/components/Avatar';
import { APP_VERSION, clearSession } from '@/lib/api';
import { deskBadge, deskMode, deskNotify, deskSignout, useDesk } from '@/lib/desktop';
import { useProfile, usePeople } from '@/lib/people';

function Inner() {
  const { user, live, subscribe, toast } = useShell();
  const prof = useProfile();
  const people = usePeople();
  const app = useDesk(); // sign-in and rings go to the app from Shell (lib/desktop)
  const onlineN = people.filter((p) => p.online && p.username !== user.username).length;

  useEffect(() => {
    document.documentElement.classList.add('msgr-on');
    return () => document.documentElement.classList.remove('msgr-on');
  }, []);
  const onUnread = useCallback((n: number) => {
    document.title = n > 0 ? `(${n}) MAS Messenger` : 'MAS Messenger';
    deskBadge(n);
  }, []);
  const signOut = () => {
    if (!confirm('Sign out of MAS Messenger?')) return;
    deskSignout();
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
        {app
          ? <button type="button" className="btn sm ghost" onClick={() => deskMode('full')} title="Open the whole MAS system in this app">System</button>
          : <Link href="/" className="btn sm ghost" title="Open the full system">System</Link>}
        <button type="button" className="btn sm ghost" onClick={signOut} title={`Sign out · ${APP_VERSION}`}>Sign out</button>
      </div>
      <div className="msgr-body">
        <ChatDock inline subscribe={subscribe} live={live} toast={toast} onUnread={onUnread} onMessage={deskNotify} />
      </div>
    </div>
  );
}

export default function MessengerPage() {
  return <Shell bare><Inner /></Shell>;
}
