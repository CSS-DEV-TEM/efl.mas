'use client';
/** v224: the Remark report on its own page (it was under Data) — plan lines of a date range with a plan Remark, auto / manual picks, Excel */
import Shell, { useShell } from '@/components/Shell';
import RemarkReport from '@/components/RemarkReport';

function Inner() {
  const { toast } = useShell();
  return (
    <main className="page anim">
      <div className="page-head"><div><h1>Remark report</h1><p className="muted" style={{ margin: 0 }}>Plan vs picked for a plan Remark over a date range — auto (Pick all matched) and manual — with an Excel download.</p></div></div>
      <RemarkReport toast={toast} />
    </main>
  );
}
export default function Page() { return <Shell><Inner /></Shell>; }
