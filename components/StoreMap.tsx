'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { ago } from '@/lib/calc';
import { P, SHADES, shadeOf, layoutOf, sceneSvg, forkliftSvg, truckSvg, centerOf, boundsOf, ROW_GAP, DEPTH, BAY_W, type MapBin, type MapPicked, type Layout } from '@/lib/isomap';

/**
 * v284: the Dashboard's store map — the ZROLLMGT rolls of the plan in view, drawn by StorageBin as a 2.5D store
 * (racks from bin names like C-18, other bins as floor zones). Tap a bin for its rolls. Read only.
 */
export interface MapKpi { label: string; value: string; sub?: string; icon: 'rolls' | 'lines' | 'qty' | 'short' }
interface MapData { at: string; rule: { mode: string; label: string }; bins: MapBin[]; picked: MapPicked[] }
interface BinRoll { barcode: string; material: string | null; batch: string | null; qty: number; uom: string | null; status: string | null; tn: string | null; picked: number }

const ICONS: Record<MapKpi['icon'], string> = {
  rolls: '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6"/>',
  lines: '<path d="m9 11 3 3 8-8"/><path d="M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9"/>',
  qty: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  short: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
};
const Svg = ({ d, size = 18 }: { d: string; size?: number }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" dangerouslySetInnerHTML={{ __html: d }} />;
const n0 = (v: number) => Math.round(v).toLocaleString();
const n1 = (v: number) => v.toLocaleString(undefined, { maximumFractionDigits: 1 });
const isUr = (st: string | null) => { const v = String(st ?? '').toUpperCase().replace(/[\s-]+/g, ''); return !v || ['UR', 'UNRESTRICTED', 'UNRESTRICTEDUSE', 'UNRESTRICTEDSTOCK', 'UNREST'].includes(v); };
type Filt = 'all' | 'tn' | 'picked' | 'nonur' | 'empty';

export default function StoreMap({ rids, rev, kpis, period }: { rids: string[]; rev?: string | null; kpis: MapKpi[]; period: string }) {
  const [hidden, setHidden0] = useState(false);
  useEffect(() => { try { setHidden0(localStorage.getItem('mas-storemap-hidden') === '1'); } catch { /* private mode */ } }, []);
  const setHidden = (v: boolean) => { setHidden0(v); try { localStorage.setItem('mas-storemap-hidden', v ? '1' : '0'); } catch { /* */ } };
  const [data, setData] = useState<MapData | null>(null);
  const [err, setErr] = useState('');
  const ridKey = rids.join(',');
  useEffect(() => {
    if (hidden || !ridKey) return;
    let stop = false;
    api<MapData>('/api/storemap?rids=' + encodeURIComponent(ridKey)).then((d) => { if (!stop) { setData(d); setErr(''); } }).catch((e) => { if (!stop) setErr(e instanceof Error ? e.message : 'Could not load the store map.'); });
    return () => { stop = true; };
  }, [ridKey, rev, hidden]);

  const L: Layout | null = useMemo(() => (data ? layoutOf(data.bins) : null), [data]);
  const byCode = useMemo(() => { const m = new Map<string, MapBin>(); for (const b of data?.bins ?? []) m.set(b.bin, b); return m; }, [data]);
  const famBy = useMemo(() => new Map((L?.slots ?? []).map((s) => [s.code, s.fam])), [L]);
  const pickedBy = useMemo(() => new Map((data?.picked ?? []).map((p) => [p.bin, p])), [data]);
  const totals = useMemo(() => { const bs = data?.bins ?? []; return { rolls: bs.reduce((a, b) => a + b.n, 0), bins: bs.filter((b) => b.n > 0).length, qty: bs.reduce((a, b) => a + b.qty, 0) }; }, [data]);

  const root = useRef<HTMLElement | null>(null), svg = useRef<SVGSVGElement | null>(null), world = useRef<SVGGElement | null>(null), tip = useRef<HTMLDivElement | null>(null);
  const cam = useRef({ k: 1, x: 0, y: 0 }), camAnim = useRef(0), fitted = useRef('');
  const motion = useRef(true);
  useEffect(() => { motion.current = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches; }, []);
  const apply = useCallback(() => { world.current?.setAttribute('transform', `translate(${cam.current.x.toFixed(1)},${cam.current.y.toFixed(1)}) scale(${cam.current.k.toFixed(4)})`); }, []);
  const size = () => { const r = root.current?.getBoundingClientRect(); return { w: r?.width ?? 800, h: r?.height ?? 500 }; };
  const narrow = () => size().w < 760;
  const fitCam = useCallback(() => {
    if (!L) return cam.current;
    const { w, h } = size(), nw = w < 760;
    const v = nw ? { l: 8, r: 8, t: 120, b: 60 } : { l: 20, r: 60, t: 110, b: 90 };
    const B = boundsOf(L), bw = B.x1 - 40 - B.x0, bh = B.y1 - B.y0;
    const k = Math.min((w - v.l - v.r) / bw, (h - v.t - v.b) / bh) * (nw ? 1.25 : 1.12);
    return { k, x: v.l + (w - v.l - v.r - bw * k) / 2 - B.x0 * k, y: v.t + (h - v.t - v.b - bh * k) / 2 - B.y0 * k };
  }, [L]);
  const flyTo = useCallback((t: { k: number; x: number; y: number }, ms = 600) => {
    const from = { ...cam.current }, t0 = performance.now();
    cancelAnimationFrame(camAnim.current);
    if (!motion.current) ms = 1;
    const step = (now: number) => {
      const p = Math.min(1, (now - t0) / ms), e = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
      cam.current = { k: from.k + (t.k - from.k) * e, x: from.x + (t.x - from.x) * e, y: from.y + (t.y - from.y) * e }; apply();
      if (p < 1) camAnim.current = requestAnimationFrame(step);
    };
    camAnim.current = requestAnimationFrame(step);
  }, [apply]);

  // draw the store when the data changes
  useEffect(() => {
    const g = world.current;
    if (!g || !L || hidden) return;
    g.innerHTML = sceneSvg(L, new Set(pickedBy.keys()), motion.current && fitted.current === '');
    const fk = (li: number) => { const a = g.querySelector(`#sm-aisle${li}`); if (a) a.innerHTML = `<g class="sm-fkl" data-line="${li}">${forkliftSvg()}</g>`; };
    if (L.lines.length > 1) fk(0);
    if (L.lines.length > 3) fk(2);
    const tr = g.querySelector('#sm-truck'); if (tr) tr.innerHTML = truckSvg();
    const key = `${L.x1}|${L.y1}`;
    if (fitted.current !== key) { cam.current = fitCam(); fitted.current = key; }
    apply();
  }, [L, hidden, pickedBy, fitCam, apply]);

  // movers: forklifts in the aisles, the truck at the dock — only while the map is on screen
  useEffect(() => {
    const g = world.current, el = root.current;
    if (!g || !L || hidden || !el || !motion.current) return;
    let raf = 0, last = performance.now(), on = true;
    const fl = Array.from(g.querySelectorAll<SVGGElement>('.sm-fkl')).map((e, i) => {
      const li = Number(e.dataset.line), ln = L.lines[li];
      return { e, fork: e.querySelector<SVGGElement>('.sm-fork'), y: ln.y0 + DEPTH + (ROW_GAP - DEPTH) / 2 - 0.23, max: ln.bays * BAY_W + 0.2, x: i ? ln.bays * BAY_W : -0.8, dir: i ? -1 : 1, wait: 0, stop: 3 + i * 2 };
    });
    const tEl = g.querySelector<SVGGElement>('#sm-truck');
    const tk = { x: L.x1 + 17, ph: 'in', t: 0 }, dock = L.x1 + 0.25, far = L.x1 + 17;
    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000); last = now;
      for (const k of fl) {
        let lift = 0;
        if (k.wait > 0) { k.wait -= dt; lift = Math.sin(Math.min(1, 1 - Math.max(0, k.wait) / 2.4) * Math.PI) * 24; }
        else {
          const px = k.x; k.x += k.dir * dt * 1.4;
          if (k.dir > 0 && k.x >= k.max) { k.dir = -1; k.wait = 1.2; }
          else if (k.dir < 0 && k.x <= -0.8) { k.dir = 1; k.wait = 1.2; }
          else if (k.dir > 0 && px < k.stop && k.x >= k.stop) { k.wait = 2.4; k.stop = 1 + Math.random() * Math.max(1, k.max - 2); }
        }
        const [X, Y] = P(k.x, k.y);
        k.e.setAttribute('transform', `translate(${X.toFixed(1)},${Y.toFixed(1)})`);
        k.fork?.setAttribute('transform', `translate(0,${(-lift).toFixed(1)})`);
      }
      tk.t += dt;
      if (tk.ph === 'in') { const p = Math.min(1, tk.t / 4), e = 1 - Math.pow(1 - p, 3); tk.x = far - (far - dock) * e; if (p >= 1) { tk.ph = 'load'; tk.t = 0; } }
      else if (tk.ph === 'load' && tk.t > 7) { tk.ph = 'out'; tk.t = 0; }
      else if (tk.ph === 'out') { const p = Math.min(1, tk.t / 3.5); tk.x = dock + (far + 2 - dock) * p * p * p; if (p >= 1) { tk.ph = 'gone'; tk.t = 0; } }
      else if (tk.ph === 'gone' && tk.t > 4) { tk.ph = 'in'; tk.t = 0; }
      if (tEl) { const [X, Y] = P(tk.x, 1.0); tEl.setAttribute('transform', `translate(${X.toFixed(1)},${Y.toFixed(1)})`); tEl.setAttribute('opacity', Math.max(0, Math.min(1, (far + 1 - tk.x) / 3)).toFixed(2)); }
      if (on) raf = requestAnimationFrame(tick);
    };
    const io = new IntersectionObserver(([en]) => {
      const vis = en.isIntersecting && !document.hidden;
      if (vis && !on) { on = true; last = performance.now(); raf = requestAnimationFrame(tick); }
      if (!vis) { on = false; cancelAnimationFrame(raf); }
    });
    io.observe(el);
    const onVis = () => { if (document.hidden) { on = false; cancelAnimationFrame(raf); } else if (!on) { on = true; last = performance.now(); raf = requestAnimationFrame(tick); } };
    document.addEventListener('visibilitychange', onVis);
    raf = requestAnimationFrame(tick);
    return () => { on = false; cancelAnimationFrame(raf); io.disconnect(); document.removeEventListener('visibilitychange', onVis); };
  }, [L, hidden]);

  // the chosen bin
  const [sel, setSel] = useState<string | null>(null);
  const [rolls, setRolls] = useState<BinRoll[] | null>(null);
  const [rollErr, setRollErr] = useState('');
  const focusOn = useCallback((code: string) => {
    if (!L) return;
    const c = centerOf(L, code); if (!c) return;
    const { w, h } = size(), nw = w < 760, k = Math.max(cam.current.k, fitCam().k * 1.7);
    const cx = nw ? w / 2 : (w - 400) / 2 + 20, cy = nw ? h * 0.32 : h * 0.5;
    flyTo({ k, x: cx - c[0] * k, y: cy - c[1] * k });
  }, [L, fitCam, flyTo]);
  const openBin = useCallback((code: string, fly = true) => { setSel(code); if (fly) focusOn(code); }, [focusOn]);
  useEffect(() => {
    const g = world.current; if (!g) return;
    g.querySelectorAll('.sm-bin.sel').forEach((e) => e.classList.remove('sel'));
    if (sel) g.querySelectorAll(`.sm-bin[data-bin="${CSS.escape(sel)}"]`).forEach((e) => e.classList.add('sel'));
  }, [sel, L]);
  useEffect(() => {
    setRolls(null); setRollErr('');
    if (!sel || !ridKey) return;
    let stop = false;
    api<{ rolls: BinRoll[] }>(`/api/storemap?rids=${encodeURIComponent(ridKey)}&bin=${encodeURIComponent(sel)}`).then((d) => { if (!stop) setRolls(d.rolls); }).catch((e) => { if (!stop) setRollErr(e instanceof Error ? e.message : 'Could not load the rolls.'); });
    return () => { stop = true; };
  }, [sel, ridKey, rev]);

  // filters
  const [filt, setFilt] = useState<Filt>('all');
  const [rowF, setRowF] = useState<string | null>(null);
  const test = useCallback((code: string) => {
    const b = byCode.get(code);
    const ok = filt === 'all' ? true : filt === 'tn' ? !!b?.tn : filt === 'picked' ? pickedBy.has(code) : filt === 'nonur' ? !!b?.nonur : !b || b.n === 0;
    return ok && (rowF === null || famBy.get(code) === rowF);
  }, [byCode, pickedBy, filt, rowF, famBy]);
  useEffect(() => {
    const g = world.current; if (!g || !L) return;
    const dim = filt !== 'all' || rowF !== null;
    g.classList.toggle('sm-dim', dim);
    g.querySelectorAll<SVGGElement>('.sm-bay .sm-bin').forEach((e) => e.classList.toggle('on', test(e.dataset.bin || '')));
  }, [L, test, filt, rowF]);
  const shownN = useMemo(() => (L ? [...L.slots.map((s) => s.code), ...L.zones.map((z) => z.code)].filter(test).length : 0), [L, test]);

  // pointer: drag to move, wheel / pinch to zoom, tap a bin
  useEffect(() => {
    const el = svg.current; if (!el || hidden) return;
    const ptrs = new Map<number, [number, number]>(); let drag = { x: 0, y: 0, cx: 0, cy: 0 }, moved = 0;
    const local = (e: { clientX: number; clientY: number }) => { const r = el.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top] as [number, number]; };
    const binAt = (t: EventTarget | null) => { const b = (t as Element | null)?.closest?.('[data-bin]') as HTMLElement | null; return b?.dataset.bin ?? null; };
    const showTip = (e: PointerEvent) => {
      const t = tip.current; if (!t) return;
      const code = binAt(e.target);
      if (!code) { t.classList.remove('on'); return; }
      const b = byCode.get(code), p = pickedBy.get(code), [x, y] = local(e);
      t.textContent = `${code} · ${b && b.n ? `${n0(b.n)} roll${b.n > 1 ? 's' : ''} · ${n1(b.qty)}` : 'no rolls'}${b?.tn ? ' · TN' : ''}${p ? ` · ${p.n} picked` : ''}`;
      t.style.left = x + 'px'; t.style.top = y + 'px'; t.classList.add('on');
    };
    const down = (e: PointerEvent) => { ptrs.set(e.pointerId, [e.clientX, e.clientY]); el.setPointerCapture(e.pointerId); drag = { x: e.clientX, y: e.clientY, cx: cam.current.x, cy: cam.current.y }; moved = 0; cancelAnimationFrame(camAnim.current); };
    const move = (e: PointerEvent) => {
      if (!ptrs.has(e.pointerId)) { if (e.pointerType === 'mouse') showTip(e); return; }
      const prev = ptrs.get(e.pointerId)!; ptrs.set(e.pointerId, [e.clientX, e.clientY]);
      if (ptrs.size === 2) {
        const all = Array.from(ptrs.values()), other = Array.from(ptrs.entries()).find(([id]) => id !== e.pointerId)![1];
        const d1 = Math.hypot(prev[0] - other[0], prev[1] - other[1]), d2 = Math.hypot(all[0][0] - all[1][0], all[0][1] - all[1][1]);
        const [mx, my] = local({ clientX: (all[0][0] + all[1][0]) / 2, clientY: (all[0][1] + all[1][1]) / 2 });
        const c = cam.current, k = Math.min(6, Math.max(0.2, c.k * d2 / (d1 || d2)));
        cam.current = { k, x: mx - (mx - c.x) * (k / c.k), y: my - (my - c.y) * (k / c.k) }; apply(); moved = 99; return;
      }
      moved = Math.max(moved, Math.hypot(e.clientX - drag.x, e.clientY - drag.y));
      if (moved > 4) { el.classList.add('drag'); cam.current = { ...cam.current, x: drag.cx + e.clientX - drag.x, y: drag.cy + e.clientY - drag.y }; apply(); tip.current?.classList.remove('on'); }
    };
    const up = (e: PointerEvent) => {
      const click = moved < 5 && ptrs.size === 1;
      ptrs.delete(e.pointerId); el.classList.remove('drag');
      if (ptrs.size === 1) { const [p] = Array.from(ptrs.values()); drag = { x: p[0], y: p[1], cx: cam.current.x, cy: cam.current.y }; }
      if (click && e.type === 'pointerup') { const code = binAt(document.elementFromPoint(e.clientX, e.clientY)); if (code) openBin(code); else setSel(null); }
    };
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return; // a plain wheel scrolls the page; Ctrl + wheel (or a trackpad pinch) zooms
      e.preventDefault();
      const [sx, sy] = local(e), c = cam.current, k = Math.min(6, Math.max(0.2, c.k * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
      cam.current = { k, x: sx - (sx - c.x) * (k / c.k), y: sy - (sy - c.y) * (k / c.k) }; apply();
    };
    const leave = () => tip.current?.classList.remove('on');
    el.addEventListener('pointerdown', down); el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
    el.addEventListener('wheel', wheel, { passive: false }); el.addEventListener('pointerleave', leave);
    return () => { el.removeEventListener('pointerdown', down); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); el.removeEventListener('wheel', wheel); el.removeEventListener('pointerleave', leave); };
  }, [hidden, byCode, pickedBy, apply, openBin]);
  useEffect(() => {
    if (hidden) return;
    const r = new ResizeObserver(() => { if (L) { cam.current = fitCam(); apply(); } });
    if (root.current) r.observe(root.current);
    return () => r.disconnect();
  }, [hidden, L, fitCam, apply]);
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setSel(null); }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, []);

  const zoom = (by: number) => { const { w, h } = size(), c = cam.current, k = Math.min(6, Math.max(0.2, c.k * by)); flyTo({ k, x: w / 2 - (w / 2 - c.x) * (k / c.k), y: h / 2 - (h / 2 - c.y) * (k / c.k) }, 250); };
  const pickI = useRef(0);
  const letters = useMemo(() => Array.from(new Set((L?.slots ?? []).map((l) => l.fam))), [L]);
  const rowStats = useMemo(() => {
    const st = letters.map((l) => { const slots = (L?.slots ?? []).filter((s) => s.fam === l); return { l, all: slots.length, rolls: slots.reduce((a, s) => a + (s.data?.n ?? 0), 0), pct: 0 }; });
    const max = Math.max(1, ...st.map((r) => r.rolls));
    return st.map((r) => ({ ...r, pct: r.rolls / max }));
  }, [letters, L]);

  if (hidden) return (
    <section className="smap-off" aria-label="Store map">
      <span className="smap-off-ic"><Svg d={ICONS.rolls} /></span><b>Store map</b><span>the ZROLLMGT rolls by bin, as a 2.5D store</span>
      <button type="button" className="btn sm" onClick={() => setHidden(false)}>Show</button>
    </section>
  );
  const selB = sel ? byCode.get(sel) ?? null : null, selP = sel ? pickedBy.get(sel) : undefined;
  const zone = sel ? L?.zones.find((z) => z.code === sel) : undefined, slot = sel ? L?.slots.find((s) => s.code === sel) : undefined;

  return (
    <section className="smap" ref={root} aria-label="Store map">
      <svg ref={svg} className="smap-svg" role="img" aria-label={`Store map: ${totals.rolls} rolls in ${totals.bins} bins`}>
        <defs><filter id="smblur" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="6" /></filter></defs>
        <g ref={world} />
      </svg>

      <div className="smap-top">
        <div className="smap-title"><b>Store map</b><span>{period} · ZROLLMGT {data ? `· ${n0(totals.rolls)} rolls in ${n0(totals.bins)} bins${data.at ? ` · uploaded ${ago(data.at)}` : ''}` : err ? '' : '· loading…'}</span></div>
        <button type="button" className="smap-hide" onClick={() => setHidden(true)} title="Hide the store map (it stays hidden on this computer)">Hide</button>
      </div>

      <div className="smap-kpis">
        {kpis.map((k, i) => (
          <div key={k.label} className="smap-card smap-kpi" style={{ animationDelay: `${i * 70}ms` }}>
            <span className={`smap-ic ${k.icon}`}><Svg d={ICONS[k.icon]} size={19} /></span>
            <div><small>{k.label}</small><b>{k.value}</b>{k.sub && <span>{k.sub}</span>}</div>
          </div>
        ))}
      </div>

      <div className="smap-card smap-tools">
        <button type="button" onClick={() => zoom(1.3)} title="Zoom in" aria-label="Zoom in"><Svg d="<path d='M12 5v14M5 12h14'/>" /></button>
        <button type="button" onClick={() => zoom(1 / 1.3)} title="Zoom out" aria-label="Zoom out"><Svg d="<path d='M5 12h14'/>" /></button>
        <hr />
        <button type="button" onClick={() => { setSel(null); flyTo(fitCam()); }} title="Fit the whole store" aria-label="Fit the whole store"><Svg d="<path d='M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5'/>" /></button>
        <button type="button" disabled={!data?.picked.length} onClick={() => { const p = data?.picked ?? []; if (p.length) openBin(p[pickI.current++ % p.length].bin); }} title="Go to the bins this plan picked from" aria-label="Go to the picked bins"><Svg d="<path d='M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z'/><circle cx='12' cy='10' r='2.5'/>" /></button>
      </div>

      {err && !data && <div className="smap-msg bad">{err}</div>}
      {data && !data.bins.length && <div className="smap-msg">No ZROLLMGT for this plan yet — upload it on the Upload page and the store fills in.</div>}

      <aside className={`smap-card smap-panel ${sel ? 'open' : ''}`} aria-live="polite">
        {sel && <>
          <div className="smp-h">
            <span className="smp-bi"><Svg d="<rect x='3' y='4' width='18' height='16' rx='2'/><path d='M3 12h18'/>" size={21} /></span>
            <div><small>{zone ? 'Floor bin' : slot ? `Rack ${slot.fam === 'No.' ? 'Numbered' : slot.fam} · level ${slot.lv + 1}` : 'Bin'}</small><h3>{sel}</h3><p>{selB?.ok ? `Picked from (StorageBin rule: ${data?.rule.label})` : `Not picked from — StorageBin rule: ${data?.rule.label ?? ''}`}</p></div>
            <button type="button" className="smp-x" onClick={() => setSel(null)} aria-label="Close" title="Close"><Svg d="<path d='M6 6l12 12M18 6 6 18'/>" size={16} /></button>
          </div>
          <div className="smp-tags">
            {selB && selB.n ? <span className="smp-tag ok">{n0(selB.n)} roll{selB.n > 1 ? 's' : ''}</span> : <span className="smp-tag">No rolls</span>}
            {!!selB?.tn && <span className="smp-tag tn">{selB.tn} Transfer Note</span>}
            {!!selB?.nonur && <span className="smp-tag nu">{selB.nonur} not UR</span>}
            {selP && <span className="smp-tag pk">{selP.n} picked · {n1(selP.qty)}</span>}
          </div>
          <div className="smp-fill"><div><span>vs the fullest bin · share of all rolls</span><span>{totals.rolls ? ((selB?.n ?? 0) / totals.rolls * 100).toFixed(1) : 0}%</span></div><i><b style={{ width: `${Math.min(100, Math.max(2, totals.rolls ? ((selB?.n ?? 0) / Math.max(...(data?.bins ?? []).map((b) => b.n), 1)) * 100 : 0))}%` }} /></i></div>
          <div className="smp-stats"><div><small>Rolls</small><b>{n0(selB?.n ?? 0)}</b></div><div><small>QTY</small><b>{n1(selB?.qty ?? 0)}</b></div><div><small>Materials</small><b>{selB?.mats ?? 0}</b></div></div>
          <div className="smp-rolls">
            {rollErr ? <div className="smp-empty bad">{rollErr}</div>
              : !rolls ? <div className="smp-empty">Loading the rolls…</div>
              : !rolls.length ? <div className="smp-empty">No rolls in this bin.</div>
              : rolls.map((r, i) => (
                <div key={r.barcode} className="smp-roll" style={{ animationDelay: `${Math.min(i, 12) * 35}ms` }}>
                  <span className="smp-dot" style={{ background: SHADES[shadeOf(String(r.material ?? r.barcode))][0] }} />
                  <div><b>{r.barcode}</b><small>{r.material || '–'}{r.batch ? ` · ${r.batch}` : ''}{r.tn ? <> · <em className="tn">{r.tn.replace(/\|/g, ', ')}</em></> : null}{!isUr(r.status) ? <> · <em className="nu">{r.status}</em></> : null}</small></div>
                  <div className="smp-q">{n1(r.qty)}<small> {r.uom || ''}</small>{r.picked > 0 && <span className="smp-pk">✓ picked {n1(r.picked)}</span>}</div>
                </div>
              ))}
          </div>
        </>}
      </aside>

      <div className="smap-card smap-rows">
        <div className="smr-h"><b>Racks by bin name</b><small>{filt !== 'all' || rowF ? `${shownN} bin${shownN === 1 ? '' : 's'} shown` : 'tap a row or a bin'}</small></div>
        <div className="smr-chips">
          {([['all', 'All bins'], ['picked', 'Picked from'], ['tn', 'Transfer Note'], ['nonur', 'Not UR']] as [Filt, string][]).map(([k, label]) => (
            <button key={k} type="button" className={`smr-chip ${k} ${filt === k ? 'on' : ''}`} aria-pressed={filt === k} onClick={() => setFilt(k)}>{k !== 'all' && <i />}{label}</button>
          ))}
        </div>
        {rowStats.length > 0 && <div className="smr-bars">
          {rowStats.map((r) => (
            <button key={r.l} type="button" className={`smr-bar ${rowF === r.l ? 'on' : ''}`} aria-pressed={rowF === r.l} onClick={() => { const v = rowF === r.l ? null : r.l; setRowF(v); if (!v) flyTo(fitCam()); }}>
              <span className="smr-col"><i style={{ height: `${Math.round(r.pct * 100)}%` }} /></span><b>{r.l === 'No.' ? 'Numbered' : r.l}</b><small>{n0(r.rolls)} rolls</small><small className="p">{r.all} bin{r.all === 1 ? '' : 's'}</small>
            </button>
          ))}
        </div>}
      </div>

      <div className="smap-card smap-picked">
        <div className="smr-h"><b>Picked from</b><small>{data?.picked.length ? `${data.picked.length} bin${data.picked.length > 1 ? 's' : ''} · this plan` : 'no picks saved yet'}</small></div>
        <div className="smk-list">
          {(data?.picked ?? []).slice(0, 4).map((p) => (
            <button key={p.bin} type="button" className="smk-row" onClick={() => openBin(p.bin)}>
              <span className="smk-ic"><Svg d="<path d='M12 20V8m0 0-5 5m5-5 5 5M5 4h14'/>" size={16} /></span>
              <span><b>{n0(p.n)} roll{p.n > 1 ? 's' : ''} · {n1(p.qty)}</b><small>{byCode.get(p.bin)?.n ? `${n0(byCode.get(p.bin)!.n)} in the bin` : 'from ZROLLMGT'}</small></span>
              <span className="smk-bin">{p.bin}</span>
            </button>
          ))}
          {!data?.picked.length && <p className="smk-none">When rolls are picked for this plan, their bins show here and get a pin on the map.</p>}
        </div>
      </div>

      <div className="smap-tip" ref={tip} />
    </section>
  );
}
