'use client';
import { UiModeSwitch, useUiMode } from '@/lib/uimode';
import { MaintBar } from '@/components/Maintenance';
import ThemeToggle from './ThemeToggle';
import SmartCoach from './SmartCoach';
import Welcome from './Welcome';
import { gatherMs, getLevel, getPct, onBudget, setBudget, stretch, type Level } from '@/lib/budget';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { APP_VERSION, ApiError, DIV_NAME, NEEDS_API, ROLE_NAME, api, clearSession, getDiv, getSession, getViewUser, onApiBusy, onApiMeter, saveSession, setDiv, setViewUser, userDivs, type ApiMeter, type Div, type User } from '@/lib/api';
import { onTasks, type Task } from '@/lib/progress';
import { useLive, type LiveMessage, type LiveState } from '@/lib/live';
import { Credit, Logo } from '@/components/Brand';
import TableFilters from '@/components/TableFilters';
import { CommandSearch, ICON, Icon, SideNav, isOn, type NavItem } from '@/components/SideNav';
import AskHost from '@/components/AskHost';
import { applySeason, seasonCached, seasonOf, type Season } from '@/lib/season';
import SeasonScene from '@/components/SeasonScene';
import NotifyBell from '@/components/NotifyBell';
import ChatDock from '@/components/ChatDock';
import CallDock from '@/components/CallDock';
import Avatar from '@/components/Avatar';
import { applyWall, cachedProfile, loadProfile, nameOf, usePeople, useProfile } from '@/lib/people';
import { deskBadge, deskMode, deskNotify, deskSignout, useDesk, useDeskLink } from '@/lib/desktop';

interface Ctx {
  user: User;
  guest: boolean;
  live: LiveState;
  online: string[];
  subscribe: (fn: (m: LiveMessage) => void) => () => void;
  toast: (text: string) => void;
}
const ShellCtx = createContext<Ctx | null>(null);
export const useShell = () => {
  const c = useContext(ShellCtx);
  if (!c) throw new Error('useShell outside Shell');
  return c;
};

const SRC_NAME: Record<string, string> = { plan: 'Weekly plan', zmmbe: 'ZMMBE', kfc: 'ZMMBE KFC', pfc: 'ZMMBE PFC', plant: 'PLANT report', trr: 'TRR', dispatch: 'a dispatch' };

/** Every page needs a signed-in user: without one the login screen opens straight away (`allowGuest` is no longer used). */
export default function Shell({ children, admin, allowGuest, bare }: { children: React.ReactNode; admin?: boolean; allowGuest?: boolean; /** v269: no menu / top bar (the desktop Messenger app) */ bare?: boolean }) {
  const router = useRouter();
  const path = usePathname();
  const [user, setUser] = useState<User | null>(null);
  const [guest] = useState(false);
  const [div, setDivS] = useState<Div>('active');
  const [toasts, setToasts] = useState<{ id: number; text: string }[]>([]);
  // v187: the sidebar — collapsed to icons (remembered on this device), and open / shut on a phone
  const [sideMin, setSideMin] = useState(false);
  const [sideOpen, setSideOpen] = useState(false);
  useEffect(() => { try { setSideMin(localStorage.getItem('mas-side-min') === '1'); } catch { /* private mode */ } }, []);
  const toggleSide = () => setSideMin((v) => { try { localStorage.setItem('mas-side-min', v ? '0' : '1'); } catch { /* private mode */ } return !v; });
  useEffect(() => { setSideOpen(false); }, [path]);
  const subs = useRef(new Set<(m: LiveMessage) => void>());

  useEffect(() => {
    const s = getSession();
    if (!s) { if (bare) { try { sessionStorage.setItem('mas-next', path || '/'); } catch { /* private */ } } router.replace('/login/'); return; }
    if (admin && s.user.role !== 'admin') { router.replace('/'); return; }
    // the system open on this device must be one the user has (else their own one)
    const ds = userDivs(s.user);
    if (!ds.includes(getDiv())) setDiv(ds[0]);
    setDivS(getDiv());
    setUser(s.user);
    // v265: my wallpaper and photo (this device's copy first, then the latest)
    applyWall(cachedProfile()); void loadProfile();
    // the access may have changed since the sign-in: read it again
    api<{ user: User }>('/api/me').then((r) => {
      const nd = userDivs(r.user);
      saveSession({ ...s, user: { ...s.user, divs: r.user.divs } }); try { sessionStorage.removeItem('mas-div-switch'); } catch { /* private mode */ }
      if (!nd.includes(getDiv())) { setDiv(nd[0]); location.reload(); }
    }).catch((e) => {
      // access to this system was taken away: open the other one (once)
      if (e instanceof ApiError && e.status === 403 && /no access/i.test(e.message)) {
        let tried = false; try { tried = sessionStorage.getItem('mas-div-switch') === '1'; sessionStorage.setItem('mas-div-switch', '1'); } catch { /* private mode */ }
        if (!tried) { setDiv(getDiv() === 'active' ? 'kreeda' : 'active'); location.reload(); }
      }
    });
  }, [router, admin, allowGuest]);

  // macOS-style close: React removes a window at once, so a copy of it is shown for a moment while it shrinks and fades
  useEffect(() => {
    if (typeof window === 'undefined' || !('MutationObserver' in window)) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const isWin = (n: Node): n is HTMLElement => n instanceof HTMLElement && (n.classList.contains('modal-back') || n.classList.contains('drawer-back')) && !n.classList.contains('mac-closing');
    const mo = new MutationObserver((recs) => {
      for (const r of recs) r.removedNodes.forEach((n) => {
        const wins: HTMLElement[] = isWin(n) ? [n] : n instanceof HTMLElement ? Array.from(n.querySelectorAll<HTMLElement>('.modal-back, .drawer-back')).filter(isWin) : [];
        for (const w of wins) {
          if (!w.firstElementChild) continue;
          const ghost = w.cloneNode(true) as HTMLElement;
          ghost.classList.add('mac-closing');
          ghost.setAttribute('aria-hidden', 'true');
          ghost.setAttribute('inert', '');
          ghost.querySelectorAll('[id]').forEach((e) => e.removeAttribute('id'));
          ghost.scrollTop = w.scrollTop;
          document.body.appendChild(ghost);
          const done = () => ghost.remove();
          ghost.addEventListener('animationend', (e) => { if (e.target === ghost) done(); });
          setTimeout(done, 400);
        }
      });
    });
    mo.observe(document.body, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, []);

  // warn when the website was updated but the Cloudflare Worker was not
  const [oldApi, setOldApi] = useState<number | null>(null);
  const [apiV, setApiV] = useState<number | null>(null);
  // v224: the monthly Sri Lanka theme — the system setting (admin, Settings); the last one seen is kept on the device
  const [season, setSeason] = useState<Season | null>(null);
  useEffect(() => {
    const on = (e: Event) => { const d = (e as CustomEvent<{ on: boolean; preview?: number }>).detail; setSeason(d?.on ? seasonOf(d.preview) : null); };
    window.addEventListener('mas-season', on);
    applySeason(seasonCached());
    return () => window.removeEventListener('mas-season', on);
  }, []);
  useEffect(() => {
    if (!user || guest) return;
    api<{ settings: { seasonTheme?: boolean; seasonPick?: string } }>('/api/settings').then((r) => applySeason(r.settings.seasonTheme === true, undefined, r.settings.seasonPick || 'auto')).catch(() => {});
  }, [user, guest]);
  useEffect(() => {
    if (!user || guest) return;
    api<{ version?: number; season?: boolean; seasonPick?: string }>('/api/health').then((h) => { setApiV(h.version ?? null); if (typeof h.season === 'boolean') applySeason(h.season, undefined, h.seasonPick); setOldApi((h.version ?? 0) < NEEDS_API ? h.version ?? 0 : null); }).catch(() => {});
  }, [user, guest]);

  // admins and viewers choose whose plan / picks they look at; editors only ever see their own
  const [owners, setOwners] = useState<string[] | null>(null);
  const [viewU, setViewU] = useState('');
  useEffect(() => {
    if (!user || guest || user.role === 'editor') return;
    setViewU(getViewUser());
    api<{ owners: string[] }>('/api/owners').then((r) => setOwners(r.owners)).catch(() => {});
  }, [user, guest]);

  // a thin bar under the header while data loads (shown only if it takes more than a moment)
  const [netBusy, setNetBusy] = useState(false);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const off = onApiBusy((n) => { clearTimeout(t); if (n > 0) t = setTimeout(() => setNetBusy(true), 180); else setNetBusy(false); });
    return () => { off(); clearTimeout(t); };
  }, []);

  // v126: the live data meter (what this page asked of the server: requests running, rows read / written, data received)
  const [inflight, setInflight] = useState(0);
  const [meter, setMeter] = useState<ApiMeter | null>(null);
  useEffect(() => { const a = onApiBusy(setInflight); const b = onApiMeter(setMeter); return () => { a(); b(); }; }, []);
  // the long jobs running now (Packing List, uploads, imports …): a progress bar each
  const [tasks, setTasks] = useState<Task[]>([]);
  const [, setTick] = useState(0);
  useEffect(() => onTasks(setTasks), []);
  useEffect(() => { if (!tasks.length) return; const t = setInterval(() => setTick((x) => x + 1), 1000); return () => clearInterval(t); }, [tasks.length]);
  // v126: who is signed in now — this tab says "I am here" every minute; the answer is everyone heard from lately
  const [present, setPresent] = useState<{ username: string; tabs: number }[] | null>(null);
  // the whole system's live data today (every user): rows processed, reset at 12:00 midnight (Sri Lanka time)
  type Today = { day: string; read: number; written: number; rows: number; reqs: number };
  const [today, setToday] = useState<Today | null>(null);
  const tabId = useRef('');
  useEffect(() => {
    if (!user || guest) return;
    try { tabId.current = sessionStorage.getItem('mas-tab') || ''; if (!tabId.current) { tabId.current = Math.random().toString(36).slice(2, 12); sessionStorage.setItem('mas-tab', tabId.current); } } catch { tabId.current = Math.random().toString(36).slice(2, 12); }
    let stop = false;
    const beat = () => { if (stop || document.visibilityState === 'hidden') return; api<{ users: { username: string; tabs: number }[]; today?: Today | null; budget?: { level: string; pct: number | null } }>('/api/online', { method: 'POST', body: { tab: tabId.current } }).then((r) => { if (!stop) { setPresent(r.users || []); if (r.today) setToday(r.today); if (r.budget) setBudget(r.budget.level, r.budget.pct); } }).catch(() => {}); };
    beat();
    // v151: every 30 s (Saver 90 s, Strict 3 min)
    let t: ReturnType<typeof setTimeout>;
    const loop = () => { t = setTimeout(() => { beat(); loop(); }, stretch(30000)); };
    loop();
    const vis = () => { if (document.visibilityState === 'visible') beat(); };
    document.addEventListener('visibilitychange', vis);
    return () => { stop = true; clearTimeout(t); document.removeEventListener('visibilitychange', vis); };
  }, [user, guest]);
  const signOut = async () => {
    try { if (tabId.current) await api('/api/online', { method: 'DELETE', body: { tab: tabId.current } }); } catch { /* signed out anyway */ }
    deskSignout();
    clearSession(); router.replace('/login/');
  };
  // v270: inside the MAS Messenger desktop app — sign-in, rings and message notices go to Windows too
  const desk = useDesk();
  const deskPeople = usePeople();
  const deskName = useCallback((u: string) => nameOf(deskPeople.find((p) => p.username === u), u), [deskPeople]);
  useDeskLink(user && !guest ? user.username : undefined, deskName);

  const toast = useCallback((text: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5000);
  }, []);

  // v151 Data Manager: a hidden tab keeps the change messages and reloads once when it is opened again; in Saver / Strict a
  // burst of changes is gathered into one reload (20 s / 60 s). Line status messages patch the screen and go at once.
  const held = useRef<LiveMessage | null>(null);
  const holdT = useRef<ReturnType<typeof setTimeout>>();
  const sendHeld = useCallback(() => { const m = held.current; held.current = null; clearTimeout(holdT.current); holdT.current = undefined; if (m) subs.current.forEach((fn) => fn(m)); }, []);
  useEffect(() => {
    const vis = () => { if (document.visibilityState === 'visible' && held.current && !gatherMs()) sendHeld(); else if (document.visibilityState === 'visible' && held.current) { clearTimeout(holdT.current); holdT.current = setTimeout(sendHeld, 1500); } };
    document.addEventListener('visibilitychange', vis);
    return () => document.removeEventListener('visibilitychange', vis);
  }, [sendHeld]);
  const [level, setLevelS] = useState<Level>('normal');
  const [pct, setPctS] = useState<number | null>(null);
  useEffect(() => onBudget(() => { setLevelS(getLevel()); setPctS(getPct()); }), []);
  const { state, online } = useLive((m) => {
    if (m.type === 'data' && (document.visibilityState === 'hidden' || gatherMs() > 0)) {
      // one reload for all of them: the messages are merged (their weeks / items), the page reloads everything anyway
      held.current = held.current ? { ...m, weeks: Array.from(new Set([...((held.current.weeks as string[]) || []), ...((m.weeks as string[]) || [])])) } : m;
      if (document.visibilityState !== 'hidden' && !holdT.current) holdT.current = setTimeout(() => { holdT.current = undefined; sendHeld(); }, gatherMs());
    } else subs.current.forEach((fn) => fn(m));
    const me = getSession()?.user.username;
    if (m.by && m.by !== me) {
      if (m.type === 'data') toast(`${m.by} uploaded ${SRC_NAME[String(m.src)] || m.src} — dashboard updated`);
      if (m.type === 'status') {
        const l = m.line as { key: string; status?: string };
        toast(`${m.by} updated ${l.key.split('|').slice(0, 2).join(' / ')}${l.status ? ' → ' + l.status : ''}`);
      }
    }
  });

  const subscribe = useCallback((fn: (m: LiveMessage) => void) => {
    subs.current.add(fn);
    return () => { subs.current.delete(fn); };
  }, []);

  useUiMode(); // v243: keeps html[data-ui] (Simple / Advanced) in step on every page
  const prof = useProfile(); // v265: my name and photo in the menu

  if (!user) return null;

  // the week plan is retired: the home page is the day plan (Pick 1, 2 … per plant)
  // v243: grouped in the order of the day's work; the rarely used pages are Advanced only (the search finds every page)
  const nav: NavItem[] = guest ? [{ href: '/', label: 'Day plan' }, { href: '/week/', label: 'Week plan' }] : [
    { href: '/', label: 'Day plan', hint: 'dashboard · Pick 1, 2 … per plant', group: 'Daily work' },
    { href: '/upload/', label: 'Uploads', hint: 'ZMMBE Korber ZINSR ZROLLMGT reports', group: 'Daily work' },
    { href: '/dispatch/', label: 'Pick & Dispatch', hint: 'pick workspace packing list history', group: 'Daily work' },
    { href: '/sending/', label: 'Sending Confirmation', hint: 'sending conformation mail msg plant date portal notify download', group: 'Daily work' },
    { href: '/week/', label: 'Week plan', hint: 'week', group: 'Reports' },
    { href: '/remark-report/', label: 'Remark report', hint: 'remarks plan picked auto manual excel date range', group: 'Reports' },
    { href: '/plan-check/', label: 'Plan Check', hint: 'sent check pick diagnosis', group: 'Reports', adv: true },
    { href: '/inventory/', label: 'Inventory', hint: 'SAP Korber reconciliation', group: 'Reports', adv: true },
    { href: '/data/', label: 'Data', hint: 'tables', group: 'Reports', adv: true },
    { href: '/auto/', label: 'Email auto', hint: 'gmail mail plan reports auto pick packing list reply', group: 'Email' },
    { href: '/mail/', label: 'Send email', hint: 'compose write mail email send attach gmail', group: 'Email' },
    { href: '/mail-guide/', label: 'Email guide', hint: 'mail subject which task delete ok zip manual pick packing list', group: 'Email' },
    ...(user.role === 'admin' ? [{ href: '/settings/', label: 'Settings', hint: 'users backup', group: 'Help & settings' }] : []),
    { href: '/profile/', label: 'My profile', hint: 'profile photo picture password wallpaper name', group: 'Help & settings' },
    { href: '/readme/', label: 'README', hint: 'help how it works guide rules', group: 'Help & settings' },
  ];
  const here = nav.find((n) => isOn(n.href, path))?.label ?? '';
  const liveText = state === 'live' ? 'Live' : state === 'connecting' ? 'Connecting…' : 'Updates on activity';

  // v269: the desktop Messenger app — the page alone, with the live hub, presence, calls and toasts
  if (bare) return (
    <ShellCtx.Provider value={{ user, guest, live: state, online, subscribe, toast }}>
      <div className="mini-app">{children}</div>
      {user && !guest && <CallDock subscribe={subscribe} live={state} toast={toast} />}
      <div className="toasts" aria-live="polite">{toasts.map((t) => <div key={t.id} className="toast">{t.text}</div>)}</div>
    </ShellCtx.Provider>
  );

  return (
    <ShellCtx.Provider value={{ user, guest, live: state, online, subscribe, toast }}>
      {netBusy && <div className="net-bar" role="progressbar" aria-label="Loading" />}
      {season && <><div className="season-strip" aria-hidden /><SeasonScene season={season} mode="mark" /></>}
      <TableFilters />
      <div className={`app${sideMin ? ' side-min' : ''}${sideOpen ? ' side-open' : ''}`}>
        <aside className="side" aria-label="Main menu">
          <div className="side-head">
            <Link href="/" className="side-brand" title="MAS AUTOMATE PICK SYSTEM"><Logo size={34} /><span className="side-name"><b>MAS Automate Pick</b><small><span className="tpl-badge" aria-label="3PL"><span>3PL</span></span>EFL · {DIV_NAME[div]}</small></span><span className="tpl-badge side-3pl-min" aria-hidden><span>3PL</span></span></Link>
            <button type="button" className="side-min-btn" onClick={toggleSide} title={sideMin ? 'Open the menu' : 'Collapse the menu'} aria-label={sideMin ? 'Open the menu' : 'Collapse the menu'} aria-expanded={!sideMin}><Icon d={ICON.collapse} size={17} /></button>
          </div>
          {/* the system open now: MAS Active or MAS Kreeda — a user with both switches here */}
          {userDivs(user).length > 1 ? (
            <div className={`div-switch side-div ${div}`} role="radiogroup" aria-label="System">
              {(['active', 'kreeda'] as Div[]).map((d) => <button key={d} type="button" role="radio" aria-checked={div === d} className={div === d ? 'on' : ''} title={DIV_NAME[d]} onClick={() => { if (d !== div) { setDiv(d); location.reload(); } }}>{sideMin ? DIV_NAME[d].replace('MAS ', '').slice(0, 1) : DIV_NAME[d]}</button>)}
            </div>
          ) : <span className={`div-tag side-div ${div}`} title={DIV_NAME[div]}>{sideMin ? DIV_NAME[div].replace('MAS ', '').slice(0, 1) : DIV_NAME[div]}</span>}
          <SideNav items={nav} path={path} onGo={() => setSideOpen(false)} />
          <div className="side-foot">
            {guest ? <Link className="btn sm primary" href="/login/">Sign in</Link> : (
              <>
                <Link href="/profile/" className="side-user" title={`My profile — ${prof?.display || user.username} · ${ROLE_NAME[user.role] || user.role}`}>{prof?.avatar ? <Avatar src={prof.avatar} name={prof.display || user.username} size={34} /> : <i aria-hidden>{(prof?.display || user.username).slice(0, 1).toUpperCase()}</i>}<span className="side-label"><b>{prof?.display || user.username}</b><small>{prof?.title || ROLE_NAME[user.role] || user.role}</small></span></Link>
                <button type="button" className="side-out" onClick={() => { void signOut(); }} title="Sign out" aria-label="Sign out"><Icon d={ICON.out} size={17} /></button>
              </>
            )}
          </div>
        </aside>
        <div className="side-scrim" onClick={() => setSideOpen(false)} aria-hidden />
        <div className="main">
          <header className="bar">
            <div className="bar-in">
              <button type="button" className="side-burger" onClick={() => setSideOpen(true)} aria-label="Open the menu"><Icon d={ICON.menu} size={20} /></button>
              <nav className="crumb" aria-label="You are here"><span>{DIV_NAME[div]}</span><Icon d={ICON.chev} size={13} /><b>{here}</b></nav>
              <span className="ver-badge adv-only" title={`Website ${APP_VERSION}${apiV ? ` · Worker API ${apiV}` : ''}`}>{APP_VERSION}{apiV ? ` · API ${apiV}` : ''}</span>
              {season && <span className="season-chip adv-only" title={season.greet}><span aria-hidden>{season.mark}</span><b>{season.name}</b></span>}
              {user && !guest && <NotifyBell subscribe={subscribe} toast={toast} />}
              {user && !guest && <ChatDock subscribe={subscribe} live={state} toast={toast} onUnread={desk ? deskBadge : undefined} onMessage={desk ? deskNotify : undefined} />}
              {desk && user && !guest && <button type="button" className="btn sm ghost desk-mini" onClick={() => deskMode('messenger')} title="Back to the small Messenger window">💬 Messenger</button>}
              {user && !guest && <CallDock subscribe={subscribe} live={state} toast={toast} />}
              <CommandSearch items={nav} />
              <div className="bar-right">
                {!guest && user.role !== 'viewer' && <Link className="btn primary sm new-btn" href="/upload/"><Icon d={ICON.plus} size={16} />Upload</Link>}
                <UiModeSwitch compact />
                <span className="adv-only"><Credit compact /></span>
                <ThemeToggle />
                <span className={`live ${state === 'live' ? 'on' : state === 'offline' ? 'off' : ''}`} title={online.length ? 'Online: ' + online.join(', ') : ''}>
                  <i />{liveText}
                </span>
                {!guest && owners && (
                  <label className={`view-user${viewU ? '' : ' adv-only'}`} title="Whose plan and picks to show">
                    <span>Data of</span>
                    <select value={viewU} onChange={(e) => { setViewUser(e.target.value); location.reload(); }} aria-label="Data of">
                      <option value="">All users</option>
                      {owners.map((o) => <option key={o} value={o}>{o === user.username ? `${o} (me)` : o}</option>)}
                    </select>
                  </label>
                )}
              </div>
            </div>
        {/* v126: live data and who is signed in — at the top of every page */}
        <div className="top-status adv-only" role="status" aria-live="off">
          <span className={`ts-live ${inflight > 0 ? 'on' : ''}`} title={`${today ? `Whole system today (${today.day}, every user — resets at 12:00 midnight): ${today.rows.toLocaleString()} rows processed = ${today.read.toLocaleString()} read + ${today.written.toLocaleString()} written · ${today.reqs.toLocaleString()} requests\n` : ''}${meter ? `This tab since it opened (${new Date(meter.since).toLocaleTimeString()}): ${meter.requests.toLocaleString()} requests · ${meter.queries.toLocaleString()} database queries · ${meter.read.toLocaleString()} rows read · ${meter.written.toLocaleString()} rows written · ${fmtBytes(meter.bytes)} received` : ''}`}>
            <i />Live data: {inflight > 0 ? <b>{inflight} running</b> : 'idle'}
            {today ? <> · Today <b>{fmtN(today.rows)}</b> rows processed <span className="muted">({fmtN(today.read)} read · {fmtN(today.written)} written · {fmtN(today.reqs)} requests · resets 12:00 AM)</span></>
              : meter && <> · {fmtN(meter.read)} rows read · {fmtN(meter.written)} written · {fmtN(meter.requests)} requests · {fmtBytes(meter.bytes)}</>}
          </span>
          {pct !== null && (user.role === 'admin' || user.role === 'head') && (
            <a className={`ts-budget lv-${level}`} href="/settings/#data" title={`Data Manager: this month is heading for ${Math.round(pct * 100)}% of the D1 plan${level !== 'normal' ? ` — ${level === 'saver' ? 'Saver' : 'Strict'} mode: pages reload a little less often (pick checks are not changed)` : ''}`}>
              <i />Data {Math.round(pct * 100)}%{level !== 'normal' ? ` · ${level === 'saver' ? 'Saver' : 'Strict'}` : ''}
            </a>
          )}
          <span className="ts-online" title={(present ?? []).length ? 'Signed in now: ' + (present ?? []).map((u) => `${u.username}${u.tabs > 1 ? ` (${u.tabs} tabs)` : ''}`).join(', ') : online.length ? 'Online: ' + online.join(', ') : ''}>
            👥 {present ? present.length : online.length} user{(present ? present.length : online.length) === 1 ? '' : 's'} signed in{present && present.length ? `: ${present.slice(0, 4).map((u) => u.username).join(', ')}${present.length > 4 ? ` +${present.length - 4}` : ''}` : ''}
          </span>
        </div>
        {tasks.length > 0 && (
          <div className="task-strip">
            {tasks.map((t) => {
              const pct = t.total > 0 ? Math.min(100, Math.round((t.done / t.total) * 100)) : null;
              const sec = Math.round((Date.now() - t.started) / 1000);
              return (
                <div key={t.id} className="task-row" role="progressbar" aria-label={t.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
                  <span className="task-label"><b>{t.label}</b>{t.step ? ` · ${t.step}` : ''}{t.total > 0 ? ` · ${t.done.toLocaleString()} / ${t.total.toLocaleString()}` : ''}</span>
                  <span className={`task-bar ${pct === null ? 'ind' : ''}`}><i style={pct === null ? undefined : { width: `${pct}%` }} /></span>
                  <span className="task-pct">{pct === null ? '…' : `${pct}%`} · {sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${sec % 60}s`}</span>
                </div>
              );
            })}
          </div>
        )}
          </header>
      {oldApi !== null && (
        <div className="notice bad api-old" role="alert">
          <b>The Worker (API) on Cloudflare is out of date</b> (version {oldApi || 'old'}, this website needs {NEEDS_API}). Uploads will lose data — e.g. SOs starting with a letter (E101697207) are dropped.
          Paste the latest <b>worker.js</b> in Cloudflare → Worker → Edit code → Deploy, then reload this page.
        </div>
      )}
      {user.role === 'admin' && <MaintBar />}
      {children}
          {/* v246: on a phone, the day's three pages at the bottom of the screen */}
          {!guest && (
            <nav className="tabbar" aria-label="Main">
              {[['/', 'Today', 'M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z'], ['/upload/', 'Uploads', 'M12 16V4M6 10l6-6 6 6M4 20h16'], ['/dispatch/', 'Pick', 'M4 7h16M4 12h10M4 17h7M17 15l2 2 3-4']].map(([h, t, d]) => (
                <Link key={h} href={h} className={(h === '/' ? path === '/' : path.startsWith(h)) ? 'on' : ''} aria-current={(h === '/' ? path === '/' : path.startsWith(h)) ? 'page' : undefined}>
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden><path d={d} /></svg>{t}
                </Link>
              ))}
            </nav>
          )}
          <footer className="site-foot"><Logo size={22} /><span>EFL 3PL · MAS AUTOMATE PICK SYSTEM · {APP_VERSION}{apiV ? ` · API ${apiV}` : ''}</span><Credit /></footer>
        </div>
      </div>
      {!guest && <SmartCoach />}
      {!guest && <Welcome name={user.username} />}
      <AskHost />
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => <div key={t.id} className="toast">{t.text}</div>)}
      </div>
    </ShellCtx.Provider>
  );
}

const fmtN = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
const fmtBytes = (b: number) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : b >= 1024 ? `${Math.round(b / 1024)} KB` : `${b} B`);
