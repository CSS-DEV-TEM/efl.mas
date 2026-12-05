/**
 * v252: Pick learning — the system's own small model, learnt from how people pick by hand in the pick window.
 *
 * For every manual pick the pick window sends the rolls it offered (each as a few numbers: its features) and the rolls
 * chosen. Training (in the browser, Settings → Pick learning) fits one weight per feature so that, line after line, the
 * chosen rolls score highest (a softmax over the rolls of the line — the "conditional logit" of choice models).
 * The model only ranks rolls the system already offers: it never picks and never changes a rule. Nothing leaves the system.
 */
import type { Candidate, Candidates, KorberRow, NbOption } from './pick';

/** the feature list version: a new list needs new events (older ones are kept, not mixed) */
export const FV = 1;
export const FEATURES = [
  'bias: a roll of the line (ZINSR → Korber)', 'bias: a Korber roll for a roll with no barcode', 'bias: a Korber roll chosen by hand (not matched)',
  'suggested for a shared lot', 'shared-lot roll', 'needs a check (warning)', 'number of warnings',
  'SAP fit (share of fields that match)', 'Lot, Supplier Hu and QTY all match (no barcode)',
  'roll QTY close to what is left', 'roll is more than what is left (a cut)', 'roll is less than what is left',
  'shade of most of the line', '(not used: Korber FIFO date)', 'used before (part picked)', 'the rest stays with this SO plant',
  'Transfer Note roll', 'matched straight (ZINR → Korber)',
] as const;
export const NF = FEATURES.length;
/** v252b: features the model does not use — the FIFO date (old roll first) is not wanted: the best SAP fit is */
export const IGNORED = new Set([13]);
/** how well a roll fits the SO line by the SAP reports: all of Lot, Supplier Hu and QTY (no barcode) first, then the share of SAP fields that match */
export const sapKey = (f: number[]) => (f[8] || 0) + (f[7] || 0);

export type LCand = { p: string; t: 'roll' | 'nb' | 'man'; f: number[] };
export type LEvent = { id?: number; by_user?: string; chosen: string[]; cands: LCand[] };
export type LModel = { fv: number; w: number[]; names: string[]; n: number; users: number; top1: number; top3: number; base1: number; trained: string; by?: string; at?: string };

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const fitOf = (avail: number, left: number) => (left > 1e-9 && avail > 1e-9 ? 1 - Math.min(1, Math.abs(avail - left) / Math.max(avail, left)) : 0);
const sapShare = (s?: { hits: string[]; miss: string[] } | null) => (s && s.hits.length + s.miss.length ? s.hits.length / (s.hits.length + s.miss.length) : 0);

/** a roll the pick window cannot tick: its ZINSR lot gives this SO line nothing more (as PickWorkspace's lotFull) */
export function lotFullOf(c: Candidates, r: Candidate): boolean {
  const caps = new Map((c.lots || []).filter((l) => (l.cap ?? l.need) != null).map((l) => [String(l.lot), Number(l.cap ?? l.need)]));
  const ls = Array.from(new Set((r.parts?.length ? r.parts.map((p) => p.lot) : r.insp_lots).map(String))).filter((l) => caps.has(l));
  if (!ls.length) return false;
  return ls.reduce((t, l) => t + (caps.get(l) ?? 0), 0) <= 1e-9;
}
/** the rolls a line's pick window offers, as features (the same for training and for ranking) */
export function featuresOf(c: Candidates): LCand[] {
  const left = Math.max(0, c.need - c.picked);
  const rolls = c.rolls.filter((r) => r.available > 1e-9 && !lotFullOf(c, r));
  // the shade most of the line's rolls have (by QTY)
  const byShade = new Map<string, number>();
  for (const r of rolls) if (r.shade) byShade.set(r.shade, (byShade.get(r.shade) ?? 0) + r.available);
  const major = Array.from(byShade.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const out: LCand[] = [];
  const base = (t: LCand['t']) => { const f = new Array(NF).fill(0); f[t === 'roll' ? 0 : t === 'nb' ? 1 : 2] = 1; return f; };
  for (const r of rolls as Candidate[]) {
    const f = base('roll');
    f[3] = r.suggested ? 1 : 0; f[4] = r.pool ? 1 : 0; f[5] = r.needsConfirm ? 1 : 0; f[6] = Math.min(3, r.warnings.length) / 3;
    f[7] = sapShare(r.sap); f[9] = fitOf(r.available, left); f[10] = r.available > left + 1e-6 ? 1 : 0; f[11] = r.available < left - 1e-6 ? 1 : 0;
    f[12] = major && r.shade === major ? 1 : 0; f[13] = 0; f[14] = r.picked_before > 1e-9 ? 1 : 0; f[15] = r.sameSoPlant ? 1 : 0;
    f[16] = r.tn ? 1 : 0; f[17] = r.direct ? 1 : 0;
    out.push({ p: r.pallet, t: 'roll', f: f.map(r4) });
  }
  const seen = new Set(out.map((x) => x.p));
  const addK = (k: KorberRow | NbOption, t: 'nb' | 'man', want: number) => {
    if (seen.has(k.pallet) || k.blocked || !(k.available > 1e-9)) return;
    seen.add(k.pallet);
    const f = base(t);
    f[7] = sapShare(k.sap); f[8] = 'exact' in k && k.exact ? 1 : 0;
    f[9] = fitOf(k.available, want); f[10] = k.available > want + 1e-6 ? 1 : 0; f[11] = k.available < want - 1e-6 ? 1 : 0;
    f[14] = k.picked_before > 1e-9 ? 1 : 0;
    out.push({ p: k.pallet, t, f: f.map(r4) });
  };
  for (const m of c.nobarcode || []) if (!m.done) for (const o of m.options) addK(o, 'nb', Number(m.roll_qty) > 0 ? Number(m.roll_qty) : left);
  for (const m of c.manual || []) for (const k of m.suggest || []) addK(k, 'man', Number(m.roll_qty) > 0 ? Number(m.roll_qty) : left);
  return out.slice(0, 80);
}

const dot = (w: number[], f: number[]) => { let s = 0; for (let i = 0; i < f.length && i < w.length; i++) if (!IGNORED.has(i)) s += w[i] * f[i]; return s; };
/**
 * The rolls in order: the best fit to the SAP reports first (v252b — that is what is wanted, not the oldest roll);
 * among rolls that fit SAP equally, the one people choose more (the model's softmax), when a model is saved.
 */
export function rank(m: LModel | null, cands: LCand[]): { p: string; t: LCand['t']; prob: number | null; sap: number; exact: boolean }[] {
  if (!cands.length) return [];
  const ok = !!m && m.fv === FV;
  const s = ok ? cands.map((c) => dot(m!.w, c.f)) : cands.map(() => 0);
  const mx = Math.max(...s);
  const e = s.map((v) => Math.exp(v - mx));
  const z = e.reduce((a, b) => a + b, 0);
  return cands.map((c, i) => ({ p: c.p, t: c.t, prob: ok ? e[i] / z : null, sap: c.f[7] || 0, exact: (c.f[8] || 0) > 0, k: sapKey(c.f) }))
    .sort((a, b) => b.k - a.k || (b.prob ?? 0) - (a.prob ?? 0))
    .map(({ k: _k, ...x }) => { void _k; return x; });
}

/** trains the weights: gradient descent on the chosen rolls' log-likelihood (softmax per line), with a little L2 */
export function train(evs: LEvent[], o: { epochs?: number; lr?: number; l2?: number; onStep?: (e: number) => void } = {}): LModel {
  const data = evs.filter((e) => e.cands.length >= 2 && e.chosen.some((p) => e.cands.some((c) => c.p === p)));
  const nTest = data.length >= 20 ? Math.max(5, Math.round(data.length * 0.2)) : 0;
  const tr = data.slice(0, data.length - nTest), te = data.slice(data.length - nTest);
  const fit = (set: LEvent[]) => {
    const w = new Array(NF).fill(0);
    const epochs = o.epochs ?? 300, lr = o.lr ?? 0.3, l2 = o.l2 ?? 0.01;
    for (let ep = 0; ep < epochs; ep++) {
      const g = new Array(NF).fill(0);
      for (const e of set) {
        const s = e.cands.map((c) => dot(w, c.f));
        const mx = Math.max(...s);
        const ex = s.map((v) => Math.exp(v - mx));
        const z = ex.reduce((a, b) => a + b, 0);
        const ch: number[] = e.cands.map((c) => (e.chosen.includes(c.p) ? 1 : 0));
        const k = ch.reduce((a, b) => a + b, 0);
        // each chosen roll is one "choice" of the line: d/dw = Σ chosen f − k · E[f]
        for (let i = 0; i < e.cands.length; i++) {
          const pr = ex[i] / z;
          for (let j = 0; j < NF; j++) g[j] += (ch[i] - k * pr) * e.cands[i].f[j];
        }
      }
      for (let j = 0; j < NF; j++) w[j] = IGNORED.has(j) ? 0 : w[j] + (lr * (g[j] / Math.max(1, set.length))) - lr * l2 * w[j];
      if (o.onStep && ep % 25 === 0) o.onStep(ep / epochs);
    }
    return w;
  };
  // how often the top 1 / top 3 rolls hold a chosen one (on lines the model did not learn from)
  const score = (w: number[], set: LEvent[]) => {
    if (!set.length) return { top1: 0, top3: 0, base1: 0 };
    let t1 = 0, t3 = 0, b1 = 0;
    for (const e of set) {
      const r = e.cands.map((c) => ({ p: c.p, s: dot(w, c.f) })).sort((a, b) => b.s - a.s);
      if (e.chosen.includes(r[0].p)) t1++;
      if (r.slice(0, 3).some((x) => e.chosen.includes(x.p))) t3++;
      b1 += e.chosen.filter((p) => e.cands.some((c) => c.p === p)).length / e.cands.length; // a random pick
    }
    return { top1: t1 / set.length, top3: t3 / set.length, base1: b1 / set.length };
  };
  const wTest = nTest ? fit(tr) : null;
  const sc = wTest ? score(wTest, te) : { top1: 0, top3: 0, base1: 0 };
  const w = fit(data);
  const users = new Set(data.map((e) => e.by_user || '')).size;
  return { fv: FV, w: w.map(r4), names: [...FEATURES], n: data.length, users, top1: r4(sc.top1), top3: r4(sc.top3), base1: r4(sc.base1), trained: new Date().toISOString() };
}
