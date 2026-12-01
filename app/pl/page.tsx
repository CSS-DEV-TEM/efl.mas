'use client';
/** v232: a Packing List shared by Email auto (/pl/?t=…) — opens for anyone signed in to the system, and downloads */
import { useEffect, useState } from 'react';
import Shell from '@/components/Shell';
import { api } from '@/lib/api';
import { b64ToFile } from '@/lib/emailauto';

function Inner() {
  const [r, setR] = useState<{ name: string; mime: string; subject: string; rid: string; at: string; b64: string } | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    const t = new URLSearchParams(location.search).get('t') || '';
    api<NonNullable<typeof r>>(`/api/inbox/share?t=${encodeURIComponent(t)}`).then(setR).catch((e) => setErr(e instanceof Error ? e.message : 'Could not open it.'));
  }, []);
  const save = () => {
    if (!r) return;
    const u = URL.createObjectURL(b64ToFile(r.b64, r.name, r.mime));
    const a = document.createElement('a'); a.href = u; a.download = r.name; a.click(); setTimeout(() => URL.revokeObjectURL(u), 4000);
  };
  return (
    <main className="page anim" style={{ maxWidth: 720 }}>
      <div className="page-head"><div><h1>Packing List</h1><p className="muted" style={{ margin: 0 }}>Shared by Email auto</p></div></div>
      <section className="card">
        {err ? <div className="notice bad">{err}</div> : !r ? <p className="muted">Loading…</p> : <>
          <p><b>{r.name}</b></p>
          <p className="muted small">Pick <span className="mono">{r.rid}</span> · mail “{r.subject}” · {new Date(r.at).toLocaleString()}</p>
          <button className="btn primary" onClick={save}>⬇ Download the Packing List</button>
        </>}
      </section>
    </main>
  );
}
export default function Page() { return <Shell><Inner /></Shell>; }
