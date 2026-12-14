'use client';
/**
 * v187: the dashboard-style frame — a left sidebar (icons + names, collapses to icons) whose lime pill slides to the open
 * page, and a command search in the top bar (Ctrl / ⌘ K). Only how the pages are reached: nothing a page does is changed.
 */
import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

export interface NavItem { href: string; label: string; hint?: string; /** v243: the menu group */ group?: string; /** v243: Advanced view only (search still finds it) */ adv?: boolean }

const P: Record<string, React.ReactNode> = {
  '/': <path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z" />,
  '/week/': <><rect x="3" y="4.5" width="18" height="16" rx="2.5" /><path d="M8 2.5v4M16 2.5v4M3 9.5h18" /></>,
  '/upload/': <><path d="M12 15V3M7 8l5-5 5 5" /><path d="M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4" /></>,
  '/dispatch/': <><path d="M2.5 6.5h11v9.5h-11z" /><path d="M13.5 9.5h4.2l3 3.2V16h-7.2" /><circle cx="6.5" cy="18" r="2" /><circle cx="17" cy="18" r="2" /></>,
  '/data/': <><ellipse cx="12" cy="5.5" rx="8" ry="3" /><path d="M4 5.5v13c0 1.7 3.6 3 8 3s8-1.3 8-3v-13" /><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" /></>,
  '/mail-guide/': <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M7 10h10M7 14h6" /></>,
  '/sending/': <><path d="M3 11.5 21 3l-6.5 18-3-7.5z" /><path d="m11.5 13.5 4-4" /></>,
  '/auto/': <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" /></>,
  '/mail/': <><path d="M4 12l16-8-6 16-2.5-6.5z" /><path d="M11.5 13.5 20 4" /></>,
  '/profile/': <><circle cx="12" cy="8" r="4" /><path d="M4 21c.8-4 4-6 8-6s7.2 2 8 6" /></>,
  '/remark-report/': <><path d="M6 3h9l4 4v14H6z" /><path d="M15 3v4h4" /><path d="M9 12h7M9 15.5h7M9 19h4" /></>,
  '/inventory/': <><path d="M3 7.2 12 3l9 4.2-9 4.2z" /><path d="M3 7.2v9.6L12 21l9-4.2V7.2" /><path d="M12 11.4V21" /></>,
  '/plan-check/': <><rect x="5" y="4" width="14" height="17" rx="2.5" /><path d="M9 2.5h6v3H9z" /><path d="m9 13.5 2 2 4-4" /></>,
  '/readme/': <><path d="M4 4.5A2.5 2.5 0 0 1 6.5 2H20v17H6.5A2.5 2.5 0 0 0 4 21.5z" /><path d="M4 21.5V4.5M8 7h8M8 11h6" /></>,
  '/settings/': <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></>,
};
export const Icon = ({ d, size = 18 }: { d: React.ReactNode; size?: number }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{d}</svg>
);
export const ICON = {
  collapse: <><rect x="3" y="4" width="18" height="16" rx="3" /><path d="M9.5 4v16" /></>,
  search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  out: <><path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3" /><path d="m10 16 4-4-4-4M14 12H4" /></>,
  chev: <path d="m9 6 6 6-6 6" />,
};
export const iconOf = (href: string) => P[href] ?? P['/'];

// v265: '/mail/' must not light up on '/mail-guide/' — a page is on when the path is the href, or under it
export const isOn = (href: string, path: string | null) => (href === '/' ? path === '/' : !!path && (path === href.replace(/\/$/, '') || path.startsWith(href.endsWith('/') ? href : href + '/')));

/** v222: the open page's parts (its cards' headings) for the sidebar — they follow what the page shows */
function useSections(path: string | null) {
  const [secs, setSecs] = useState<{ id: string; label: string }[]>([]);
  const [act, setAct] = useState('');
  useEffect(() => {
    const root = document.querySelector<HTMLElement>('.app .main') || document.querySelector<HTMLElement>('.main');
    if (!root) return;
    const labelOf = (h: HTMLElement) => {
      // the heading's own words (not its live badges such as "Live · 8:10 PM" or "Auto-generated")
      const own = Array.from(h.childNodes).filter((x) => x.nodeType === 3).map((x) => x.textContent || '').join(' ').replace(/\s+/g, ' ').trim();
      if (own.length > 1) return own.replace(/\s*\(?[\d,]+\)?\s*$/, '').trim();
      const c = h.cloneNode(true) as HTMLElement;
      c.querySelectorAll('small, .pill, .badge, .count, .chip, button, input, select, [aria-hidden="true"]').forEach((x) => x.remove());
      return (c.textContent || '').replace(/\s+/g, ' ').replace(/\s*\(?[\d,]+\)?\s*$/, '').trim();
    };
    const slug = (t: string) => 'sec-' + t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
    const scan = () => {
      const out: { id: string; label: string }[] = [];
      const seen = new Set<string>();
      for (const h of Array.from(root.querySelectorAll<HTMLElement>('h2'))) {
        if (h.closest('.bal-back, .ask-back, [role="dialog"], header.bar, .site-foot') || !h.offsetParent) continue;
        const label = labelOf(h);
        if (!label || seen.has(label)) continue;
        seen.add(label);
        const box = (h.closest('section, .card') as HTMLElement | null) || h;
        if (!box.id) { let id = slug(label), n = 2; while (document.getElementById(id)) id = `${slug(label)}-${n++}`; box.id = id; }
        out.push({ id: box.id, label });
        if (out.length >= 14) break;
      }
      setSecs((p) => (p.length === out.length && p.every((x, i) => x.id === out[i].id && x.label === out[i].label) ? p : out));
    };
    let t: ReturnType<typeof setTimeout> | undefined;
    const mo = new MutationObserver(() => { clearTimeout(t); t = setTimeout(scan, 400); });
    mo.observe(root, { childList: true, subtree: true, characterData: true });
    scan();
    // the part in view: the last one whose top is above the top bar
    const onScroll = () => {
      let cur = '';
      for (const el of Array.from(root.querySelectorAll<HTMLElement>('[id^="sec-"]'))) if (el.getBoundingClientRect().top <= 170) cur = el.id;
      setAct(cur);
    };
    document.addEventListener('scroll', onScroll, { passive: true, capture: true });
    onScroll();
    return () => { mo.disconnect(); clearTimeout(t); document.removeEventListener('scroll', onScroll, { capture: true }); };
  }, [path]);
  return { secs, act };
}

/** the sidebar list with the sliding pill: it stretches toward the new page first, then its back end follows (power3.out) */
export function SideNav({ items, path, onGo }: { items: NavItem[]; path: string | null; onGo?: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [pill, setPill] = useState<{ top: number; h: number; down: boolean } | null>(null);
  const last = useRef<number | null>(null);
  useLayoutEffect(() => {
    const place = () => {
      const a = box.current?.querySelector<HTMLAnchorElement>('a.on');
      if (!a) { setPill(null); return; }
      const top = a.offsetTop, h = a.offsetHeight;
      setPill({ top, h, down: last.current === null || top >= last.current });
      last.current = top;
    };
    place();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(place) : null;
    if (ro && box.current) ro.observe(box.current);
    return () => ro?.disconnect();
  }, [path, items.length]);
  const { secs, act } = useSections(path);
  const fast = '.26s cubic-bezier(.215,.61,.355,1)', slow = '.55s cubic-bezier(.215,.61,.355,1)';
  return (
    <div className="side-nav" ref={box}>
      {pill && (
        <span className="side-pill" aria-hidden style={{
          top: pill.top, bottom: `calc(100% - ${pill.top + pill.h}px)`,
          transition: pill.down ? `bottom ${fast}, top ${slow}` : `top ${fast}, bottom ${slow}`,
        }} />
      )}
      {items.map((n, i) => (
        <React.Fragment key={n.href}>
          {n.group && n.group !== items[i - 1]?.group && (
            <span className={`side-group${items.filter((x) => x.group === n.group).every((x) => x.adv) ? ' adv-only' : ''}`} aria-hidden>{n.group}</span>
          )}
          <Link href={n.href} className={`${isOn(n.href, path) ? 'on' : ''}${n.adv && !isOn(n.href, path) ? ' adv-only' : ''}`} title={n.label} onClick={onGo} aria-current={isOn(n.href, path) ? 'page' : undefined}>
            <Icon d={iconOf(n.href)} />
            <span className="side-label">{n.label}</span>
          </Link>
          {isOn(n.href, path) && secs.length > 1 && (
            <div className="side-sub adv-only" role="group" aria-label={`${n.label} — parts`}>
              {secs.map((x) => (
                <button key={x.id} type="button" className={act === x.id ? 'on' : ''} title={x.label}
                  onClick={() => { document.getElementById(x.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); onGo?.(); }}>{x.label}</button>
              ))}
            </div>
          )}
        </React.Fragment>
      ))}
    </div>
  );
}

/** the top-bar search: type a page name (or what it is for) and press Enter — Ctrl / ⌘ K opens it from anywhere */
export function CommandSearch({ items }: { items: NavItem[] }) {
  const router = useRouter();
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const inp = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); inp.current?.focus(); setOpen(true); } };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  const list = useMemo(() => {
    const t = q.trim().toLowerCase();
    return t ? items.filter((n) => `${n.label} ${n.hint ?? ''}`.toLowerCase().includes(t)) : items;
  }, [q, items]);
  useEffect(() => { setHi(0); }, [q]);
  const go = (n?: NavItem) => { if (!n) return; setOpen(false); setQ(''); inp.current?.blur(); router.push(n.href); };
  const [mac, setMac] = useState(false);
  useEffect(() => { setMac(/mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent)); }, []);
  return (
    <div className="cmd" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOpen(false); }}>
      <Icon d={ICON.search} size={16} />
      <input ref={inp} value={q} placeholder="Search pages — Day plan, Pick, Plan Check…" aria-label="Search pages"
        onFocus={() => setOpen(true)} onChange={(e) => { setQ(e.target.value); setOpen(true); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min(list.length - 1, h + 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(0, h - 1)); }
          else if (e.key === 'Enter') { e.preventDefault(); go(list[hi]); }
          else if (e.key === 'Escape') { setOpen(false); inp.current?.blur(); }
        }} />
      <kbd>{mac ? '⌘' : 'Ctrl'} K</kbd>
      {open && list.length > 0 && (
        <div className="cmd-list" role="listbox">
          {list.map((n, i) => (
            <button key={n.href} type="button" role="option" aria-selected={i === hi} className={i === hi ? 'hi' : ''} onMouseEnter={() => setHi(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => go(n)}>
              <Icon d={iconOf(n.href)} size={16} /><b>{n.label}</b>{n.hint && <small>{n.hint}</small>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
