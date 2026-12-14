'use client';
/**
 * v270 · the MAS Messenger desktop app (desktop/mas_messenger.py) — the website talks to it through window.pywebview.api.
 * In a normal browser there is no bridge and every call here does nothing.
 */
import { useEffect, useState } from 'react';
import { API_URL, getDiv, getSession } from './api';

export type DeskMode = 'messenger' | 'full';
export type Bridge = {
  session?: (token: string, user: string, api: string, div: string) => Promise<unknown>;
  notify?: (title: string, body: string) => Promise<unknown>;
  attention?: (why: string) => Promise<unknown>;
  badge?: (n: number) => Promise<unknown>;
  signout?: () => Promise<unknown>;
  mode?: (m: DeskMode) => Promise<unknown>;
};
const raw = (): Bridge | null => (typeof window !== 'undefined' ? ((window as unknown as { pywebview?: { api?: Bridge } }).pywebview?.api ?? null) : null);

/** run fn with the app bridge — now, or when the app has added it (event 'pywebviewready'); never in a browser */
export function withDesk(fn: (b: Bridge) => void) {
  if (typeof window === 'undefined') return;
  const go = () => { const b = raw(); if (b) try { fn(b); } catch { /* the app is closing */ } };
  if (raw()) go(); else window.addEventListener('pywebviewready', go, { once: true });
}
/** true inside the desktop app (after its bridge is ready) */
export function useDesk(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (raw()) { setOn(true); return; }
    const h = () => setOn(!!raw());
    window.addEventListener('pywebviewready', h);
    return () => window.removeEventListener('pywebviewready', h);
  }, []);
  return on;
}
export const deskSession = () => { const s = getSession(); if (s) withDesk((b) => { void b.session?.(s.token, s.user.username, API_URL, getDiv()); }); };
export const deskSignout = () => withDesk((b) => { void b.signout?.(); });
export const deskMode = (m: DeskMode) => withDesk((b) => { void b.mode?.(m); });
export const deskBadge = (n: number) => withDesk((b) => { void b.badge?.(n); });
/** a Windows notice — only when the window is not in front (the page shows its own toast then) */
export const deskNotify = (title: string, body: string) => {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus()) return;
  withDesk((b) => { void b.notify?.(title, body.length > 160 ? body.slice(0, 157) + '…' : body); });
};
/** sign-in to the app, and a ring brings its window up — mounted once by Shell (Messenger and full system alike) */
export function useDeskLink(user: string | undefined, nameFor: (u: string) => string) {
  useEffect(() => { if (user) deskSession(); }, [user]);
  useEffect(() => {
    const h = (e: Event) => {
      const d = (e as CustomEvent<{ ringing: boolean; from: string }>).detail;
      if (d?.ringing) withDesk((b) => { void b.attention?.(`📞 ${nameFor(d.from)} is calling`); });
    };
    window.addEventListener('mas-call-state', h);
    return () => window.removeEventListener('mas-call-state', h);
  }, [nameFor]);
}
