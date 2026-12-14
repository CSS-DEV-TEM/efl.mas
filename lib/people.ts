'use client';
/**
 * v265 · people — my profile (name, job title, photo, wallpaper), everyone's name / photo / online, and the helpers that
 * make a picture small before it is sent. The profile and the wallpaper are kept on this device too, so the page paints
 * them before the network answers.
 */
import { useEffect, useState } from 'react';
import { api, getSession } from '@/lib/api';

export type WallId = 'grid' | 'aurora' | 'nebula' | 'circuit' | 'ocean' | 'sunset' | 'plain' | 'img';
export interface Profile { username: string; role: string; display: string | null; title: string | null; avatar: string | null; wall: WallId; wallDim: number; wallAt: string | null }
export interface Person { username: string; role: string; display: string | null; title: string | null; avatar: string | null; online: boolean; seen: string | null }

export const WALLS: { id: WallId; name: string; note: string }[] = [
  { id: 'grid', name: 'Holo grid', note: 'The Future look (default)' },
  { id: 'aurora', name: 'Aurora', note: 'Cyan, violet and orange light' },
  { id: 'nebula', name: 'Nebula', note: 'Deep space, pink and purple' },
  { id: 'circuit', name: 'Circuit', note: 'Lit circuit lines' },
  { id: 'ocean', name: 'Ocean', note: 'Deep teal waves' },
  { id: 'sunset', name: 'EFL Sunset', note: 'Orange horizon' },
  { id: 'plain', name: 'Plain', note: 'No picture, no motion' },
];

const key = (u: string) => `mas-prof:${u}`;
const wkey = (u: string) => `mas-wall:${u}`;
const me = () => getSession()?.user.username ?? '';

export function cachedProfile(): Profile | null {
  try { const v = localStorage.getItem(key(me())); return v ? (JSON.parse(v) as Profile) : null; } catch { return null; }
}
function keepProfile(p: Profile) { try { localStorage.setItem(key(p.username), JSON.stringify(p)); } catch { /* full */ } }

const subs = new Set<(p: Profile) => void>();
export function onProfile(fn: (p: Profile) => void) { subs.add(fn); return () => { subs.delete(fn); }; }
function tell(p: Profile) { keepProfile(p); applyWall(p); subs.forEach((fn) => fn(p)); }

export async function loadProfile(): Promise<Profile | null> {
  try { const r = await api<{ profile: Profile }>('/api/profile'); tell(r.profile); return r.profile; } catch { return cachedProfile(); }
}
export async function saveProfile(b: Partial<{ display: string | null; title: string | null; avatar: string | null; wall: WallId; wallDim: number; wallImg: string }>): Promise<Profile> {
  const r = await api<{ profile: Profile }>('/api/profile', { method: 'POST', body: b });
  if (b.wallImg) { try { localStorage.setItem(wkey(r.profile.username), JSON.stringify({ at: r.profile.wallAt, img: b.wallImg })); } catch { /* too big for this device: read again next time */ } }
  tell(r.profile);
  return r.profile;
}
export function useProfile(): Profile | null {
  const [p, setP] = useState<Profile | null>(null);
  useEffect(() => { setP(cachedProfile()); return onProfile(setP); }, []);
  return p;
}

/** the wallpaper on <html data-wall> (+ the picture and how dark it is laid) */
let wallImgUrl = '';
export function applyWall(p: Profile | null) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const w = p?.wall ?? 'grid';
  root.setAttribute('data-wall', w);
  root.style.setProperty('--wall-dim', String(p?.wallDim ?? 0.55));
  if (w !== 'img' || !p) { root.style.removeProperty('--wall-img'); return; }
  const use = (img: string) => { wallImgUrl = img; root.style.setProperty('--wall-img', `url("${img}")`); };
  try {
    const c = JSON.parse(localStorage.getItem(wkey(p.username)) || 'null') as { at: string | null; img: string } | null;
    if (c && c.at === p.wallAt) { if (wallImgUrl !== c.img) use(c.img); return; }
  } catch { /* read it */ }
  void api<{ img: string | null; at: string | null }>('/api/profile/wall').then((r) => {
    if (!r.img) return;
    use(r.img);
    try { localStorage.setItem(wkey(p.username), JSON.stringify({ at: r.at, img: r.img })); } catch { /* too big */ }
  }).catch(() => { /* the plain look stays */ });
}

/** a picture made small on this device: square (cover) for a photo, at most `max` px wide for a wallpaper */
export async function shrinkImage(file: File, o: { square?: number; max?: number; quality?: number }): Promise<string> {
  if (!/^image\//.test(file.type)) throw new Error('Choose a picture (JPG, PNG or WebP).');
  if (file.size > 25 * 1024 * 1024) throw new Error('That picture is too big (over 25 MB).');
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Could not read that picture.')); i.src = url; });
    const c = document.createElement('canvas');
    const g = c.getContext('2d');
    if (!g) throw new Error('This browser cannot resize pictures.');
    if (o.square) {
      const s = Math.min(img.naturalWidth, img.naturalHeight);
      c.width = c.height = o.square;
      g.imageSmoothingQuality = 'high';
      g.drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, o.square, o.square);
    } else {
      const k = Math.min(1, (o.max ?? 1920) / img.naturalWidth);
      c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
      g.imageSmoothingQuality = 'high';
      g.drawImage(img, 0, 0, c.width, c.height);
    }
    let q = o.quality ?? 0.82;
    let out = c.toDataURL('image/webp', q);
    if (!out.startsWith('data:image/webp')) out = c.toDataURL('image/jpeg', q);
    const limit = o.square ? 150_000 : 1_000_000;
    while (out.length > limit && q > 0.35) { q -= 0.1; out = c.toDataURL(out.startsWith('data:image/webp') ? 'image/webp' : 'image/jpeg', q); }
    if (out.length > limit) throw new Error('That picture is still too big after making it smaller — try another one.');
    return out;
  } finally { URL.revokeObjectURL(url); }
}

/** everyone (name, photo, online) — read again every minute while a page uses it, and when someone changes a photo */
let peopleCache: { at: number; list: Person[] } | null = null;
const psubs = new Set<(l: Person[]) => void>();
export async function loadPeople(force = false): Promise<Person[]> {
  if (!force && peopleCache && Date.now() - peopleCache.at < 30e3) return peopleCache.list;
  const r = await api<{ people: Person[] }>('/api/people');
  peopleCache = { at: Date.now(), list: r.people };
  psubs.forEach((fn) => fn(r.people));
  return r.people;
}
export function usePeople(): Person[] {
  const [l, setL] = useState<Person[]>(peopleCache?.list ?? []);
  useEffect(() => {
    psubs.add(setL);
    void loadPeople().catch(() => {});
    const t = setInterval(() => { if (document.visibilityState === 'visible') void loadPeople(true).catch(() => {}); }, 60e3);
    return () => { psubs.delete(setL); clearInterval(t); };
  }, []);
  return l;
}
export const nameOf = (p: Pick<Person, 'username' | 'display'> | undefined, u: string) => p?.display || u;
export const initials = (s: string) => s.split(/[\s._-]+/).filter(Boolean).slice(0, 2).map((x) => x[0]!.toUpperCase()).join('') || '?';
