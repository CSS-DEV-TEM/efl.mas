'use client';
/**
 * v231 (API 149): Settings → Data manage → "Keep the last 30 days". When the Admin turns it on, once a day this system deletes
 * every Pick whose day is more than 30 days ago (with its plan, reports, picks, history, dispatch, Complete balance, files …),
 * week plans past that, logs older than that, and shared reports not uploaded again in 30 days. Users, passwords, settings,
 * plants and API keys are never deleted. Each system (MAS Active / MAS Kreeda) has its own switch.
 */
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { fmt, fmtDate } from '@/lib/calc';
import { askConfirm } from '@/lib/ask';
import { getDiv } from '@/lib/api';

interface Prev { cut: string; keepDays: number; picks: number; rows: number; parts: { label: string; table: string; rows: number }[] }
interface Last { at: string; cut: string; rows: number; done: boolean; by: string }

export default function HistoryKeep({ toast, onBackup }: { toast: (m: string) => void; onBackup: () => void }) {
  const [on, setOn] = useState<boolean | null>(null);
  const [prev, setPrev] = useState<Prev | null>(null);
  const [last, setLast] = useState<Last | null>(null);
  const [busy, setBusy] = useState<'' | 'save' | 'run'>('');
  const [err, setErr] = useState('');
  const sys = getDiv() === 'kreeda' ? 'MAS Kreeda' : 'MAS Active';

  const load = useCallback(async () => {
    try { const r = await api<{ on: boolean; lastRun: Last | null; preview: Prev }>('/api/history-keep'); setOn(r.on); setLast(r.lastRun); setPrev(r.preview); setErr(''); }
    catch (e) { setErr(e instanceof Error ? e.message : 'Could not load.'); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const save = async (v: boolean) => {
    if (v && !(await askConfirm(`Turn on "Keep the last 30 days" for ${sys}?\n\nFrom now on, once a day, everything older than 30 days is DELETED for good: ${prev ? `now ${fmt(prev.picks)} Pick${prev.picks === 1 ? '' : 's'} and ${fmt(prev.rows)} rows (from before ${fmtDate(prev.cut)})` : 'old Picks, reports, picks and logs'}.\n\nDownload a backup first (Settings → Backup) if you may need them.`))) return;
    setBusy('save'); setErr('');
    try {
      const r = await api<{ settings: { historyKeep?: boolean } }>('/api/settings', { method: 'POST', body: { historyKeep: v } });
      if ((r.settings.historyKeep === true) !== v) throw new Error('The Worker did not keep this setting — upload the new worker.js (API 149) first.');
      setOn(v); toast(v ? `${sys}: keeps the last 30 days — older data goes once a day` : `${sys}: nothing is deleted by itself any more`);
    } catch (e) { setErr(e instanceof Error ? e.message : 'Could not save.'); } finally { setBusy(''); }
  };
  const runNow = async () => {
    if (!prev?.rows) return;
    if (!(await askConfirm(`Delete now, for good, everything of ${sys} from before ${fmtDate(prev.cut)}?\n\n${fmt(prev.picks)} Pick${prev.picks === 1 ? '' : 's'} · ${fmt(prev.rows)} rows. This cannot be undone.`))) return;
    setBusy('run'); setErr('');
    try {
      const r = await api<{ rows: number; done: boolean; preview: Prev }>('/api/history-keep', { method: 'POST' });
      setPrev(r.preview); toast(`${fmt(r.rows)} rows deleted${r.done ? '' : ' — the rest goes on the next run'}`); void load();
    } catch (e) { setErr(e instanceof Error ? e.message : 'Could not delete.'); } finally { setBusy(''); }
  };

  return (
    <section className="card hk-card" aria-labelledby="hk-t">
      <div className="hk-head">
        <div>
          <h2 id="hk-t">Keep the last 30 days</h2>
          <p className="muted small" style={{ margin: 0 }}>
            When on, once a day <b>{sys}</b> deletes for good: every <b>Pick whose day is more than 30 days ago</b> with all of it (plan lines, ZMMBE / ZINSR / Korber / ZROLLMGT / ZMM_TRR, picks and pick history, dispatch, Complete balance, received times, kept files), week plans past that, logs older than that (activity, notices, uploads list, picked pallets), and shared reports not uploaded again in 30 days.
            {' '}<b>Never deleted:</b> users, passwords, settings, plants, API keys. MAS Active and MAS Kreeda each have their own switch.
          </p>
        </div>
        {on !== null && (
          <label className={`hk-switch${on ? ' on' : ''}`}>
            <input type="checkbox" checked={on} disabled={!!busy} onChange={(e) => void save(e.target.checked)} aria-label="Keep the last 30 days" />
            <span>{on ? 'On' : 'Off'}</span>
          </label>
        )}
      </div>
      {err && <div className="notice bad">{err}</div>}
      {prev && (
        <div className="hk-prev">
          <div className="hk-kpis">
            <span><small>Cut-off</small><b>{fmtDate(prev.cut)}</b></span>
            <span><small>Picks to go</small><b>{fmt(prev.picks)}</b></span>
            <span><small>Rows to go</small><b>{fmt(prev.rows)}</b></span>
            <span><small>Last run</small><b>{last ? `${new Date(last.at).toLocaleString()}` : '—'}</b>{last && <small>{fmt(last.rows)} rows · {last.by}{last.done ? '' : ' · not finished'}</small>}</span>
          </div>
          {prev.parts.length > 0 ? (
            <details className="sp-more">
              <summary>What goes now ({prev.parts.length})</summary>
              <div className="table-wrap"><table className="tbl">
                <thead><tr><th>Data</th><th>Table</th><th className="n">Rows</th></tr></thead>
                <tbody>{prev.parts.map((x, i) => <tr key={i}><td>{x.label}</td><td className="mono muted">{x.table}</td><td className="n">{fmt(x.rows)}</td></tr>)}</tbody>
              </table></div>
            </details>
          ) : <p className="muted small">Nothing is older than 30 days now.</p>}
          <div className="hk-acts">
            <button type="button" className="btn" onClick={onBackup}>Backup first ↗</button>
            <button type="button" className="btn" onClick={() => void load()} disabled={!!busy}>↻ Check again</button>
            <button type="button" className="btn danger" onClick={() => void runNow()} disabled={!!busy || !prev.rows} aria-busy={busy === 'run' || undefined}>{busy === 'run' ? 'Deleting…' : 'Delete now'}</button>
          </div>
        </div>
      )}
    </section>
  );
}
