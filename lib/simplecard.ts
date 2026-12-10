/**
 * v259: the Dashboard's Simple plant card (Summary → Simple) as plain figures, so the Packing List mail can carry the same card.
 * simpleOf() is the one place the card's figures are worked out: the card on screen and the mail use it.
 */
import { api } from '@/lib/api';
import { fmt, type Line } from '@/lib/calc';
import type { DashKpi } from '@/components/Dashboard';
import type { PlanReportRes, PlanReportRow } from '@/components/PlanReport';

export interface SimpleFigs {
  plan: number; lines: number; ur: number; picked: number; rolls: number; disp: number; dispLines: number;
  toSend: number; toSendLines: number; short: number; shortLines: number; qi: number; block: number; hold: number; re: number; reLines: number;
  pct: number; chips: { t: string; c: string; tip: string }[]; jobs: string[];
}

export function simpleOf(k: DashKpi): SimpleFigs {
  const plan = k.t.qty, ur = k.planUr.v, picked = k.picked.qty, disp = k.t.dispatched + k.rp.closed.dispatched;
  const toSend = k.rp.urBalance, qi = k.rep?.qi ?? 0, block = k.rep?.block ?? 0, hold = qi + block, short = k.t.short + k.rp.closed.shortage, re = k.rp.reQty;
  const pct = ur > 1e-9 ? Math.round((Math.min(disp, ur) / ur) * 100) : 0;
  const chips: SimpleFigs['chips'] = [];
  if (ur > 1e-9 && toSend <= 0.0005) chips.push({ t: 'Done', c: 'ok', tip: 'All the Plan UR is dispatched' });
  else if (picked > 1e-9) chips.push({ t: 'In progress', c: 'run', tip: 'Picking / dispatching' });
  else chips.push({ t: 'Not started', c: 'idle', tip: 'Nothing picked yet' });
  if (k.t.shortLines) chips.push({ t: `UR short · ${k.t.shortLines} line${k.t.shortLines === 1 ? '' : 's'}`, c: 'bad', tip: 'Lines whose QTY is more than the UR in the warehouse' });
  if (hold > 1e-9) chips.push({ t: 'QI / Block hold', c: 'warn', tip: 'SO stock in QI or Block — picked when released' });
  if (re > 1e-9 && k.rp.newUr > 1e-9) chips.push({ t: 'Can re-pick', c: 'info', tip: `New UR since the first pick (${fmt(k.rp.newUr, 2)}): Pick all matched again` });
  if (k.rp.closedN) chips.push({ t: `Completed · ${k.rp.closedN}`, c: 'done', tip: 'Balance completed by hand' });
  return { plan, lines: k.t.lines, ur, picked, rolls: k.rolls.rolls, disp, dispLines: k.t.dispatchedLines, toSend, toSendLines: k.rp.urBalLines,
    short, shortLines: k.t.shortLines, qi, block, hold, re, reLines: k.rp.reLines, pct, chips, jobs: k.rp.jobs };
}

/** what the mail gets: a card per Pick (plant) */
export interface MailCard extends Omit<SimpleFigs, 'chips'> { rid: string; name: string; uid: string; chips: { t: string; c: string }[] }

/**
 * The Simple card of each Pick (rid = 2026-11-17~C058~1), read the way the Dashboard reads it (the day plan of that Pick,
 * its plan report and re-pick data). In the system (div) the caller has chosen. Never throws: a card that can't be read is left out.
 */
export async function mailCards(rids: string[]): Promise<MailCard[]> {
  const out: MailCard[] = [];
  try {
    const D = await import('@/components/Dashboard');
    const { loadRepick } = await import('@/lib/repick');
    const { totals } = await import('@/lib/calc');
    const { plantSummary } = await import('@/lib/summary');
    const plants = await api<{ plants: { code: string; name: string | null }[] }>('/api/plants').then((r) => r.plants || []).catch(() => []);
    const ids = Array.from(new Set(rids.filter(Boolean))).slice(0, 6);
    const repick = await loadRepick(ids);
    for (const rid of ids) {
      try {
        const p = await api<{ rows?: Line[]; pickRolls?: Parameters<typeof D.rollsOfLines>[1] }>(`/api/pullplan?type=day&day=${rid.slice(0, 10)}&round=${encodeURIComponent(rid)}`);
        const ls = (p.rows || []).filter((l) => l.week === rid);
        if (!ls.length) continue;
        const rep = await api<PlanReportRes>(`/api/plan-report?rid=${encodeURIComponent(rid)}`).catch(() => null);
        const repMap = rep ? new Map<string, PlanReportRow>(rep.rows.map((x) => [`${rid}|${x.key}|${x.pick_date ?? ''}`, x])) : null;
        const k: DashKpi = { t: totals(ls), planUr: D.planUrOf(ls), rep: D.repOfLines(ls, repMap), rolls: D.rollsOfLines(ls, p.pickRolls), picked: D.pickedOf(ls), rp: D.repickOf(ls, repick) };
        const f = simpleOf(k);
        const row = plantSummary(ls, plants as Parameters<typeof plantSummary>[1], [], {}, true).rows[0];
        const rd = D.roundOf(rid);
        const name = row?.name || `${rd?.plant || ''}${rd ? ` · Pick ${rd.round}` : ''}`;
        out.push({ ...f, chips: f.chips.map((x) => ({ t: x.t, c: x.c })), rid, name, uid: repick.uids.find((u) => u.rid === rid)?.uid ?? '' });
      } catch { /* this Pick's card is left out */ }
    }
  } catch { /* no cards */ }
  return out;
}
