'use client';
/** v234: Email guide — which mail (subject / reply / files) for which Email auto task */
import Link from 'next/link';
import Shell, { useShell } from '@/components/Shell';

type Task = { icon: string; task: string; si: string; subject: string; files: string; reply?: string; then: string; note?: string };
const TASKS: Task[] = [
  { icon: '🆕', task: 'New Pick (plan + reports)', si: 'අලුත් Pick එකක්', subject: 'PLAN Contourline 25.11.2026', files: 'Plan + ZMMBE + ZINSR + Korber Inventory + ZROLLMGT (ZCOMENT, ZMM_TRR optional) — Excel files, or all in one .zip', then: 'First a reply-all asks: MAS Active or MAS Kreeda, and which plant (the plants of both systems are listed; the plan’s own plant is found first). Nothing is uploaded before the answer.', note: 'The subject can be anything; this form is easy to find later. One plant per mail.' },
  { icon: '🏭', task: 'Answer: system and plant', si: 'System එක සහ plant එක confirm කරන්න', subject: 'Reply all to the question mail', reply: 'OK', files: '—', then: 'The Pick is made in that system for that plant and day, the files are uploaded, and a reply-all comes with the Pick ID and the plan report.', note: 'OK = as the system found it. Or ACTIVE SHADOWLINE / KREEDA <plant>. You can add NORMAL / OFFSITE and TALLY / NO TALLY. Or Confirm on the Email auto page.' },
  { icon: '📎', task: 'Send the missing reports', si: 'අඩු reports යවන්න', subject: 'Reply all to the Email auto mail', reply: '(attach the files)', files: 'The missing reports (Excel or .zip)', then: 'They go to the same Pick. When all are there, the plan report comes.', note: 'Or a new mail with the Pick ID in the subject: REPORTS PK-261201-0008' },
  { icon: '✏️', task: 'Change the plan', si: 'Plan එක වෙනස් කරන්න', subject: 'Reply all to the Email auto mail', reply: '(attach the new plan)', files: 'The new plan', then: 'The Pick’s plan is replaced, a new plan report comes, and it waits for OK again.' },
  { icon: '✅', task: 'Run the Pick (Normal / Offsite, tally)', si: 'Pick එක run කරන්න', subject: 'Reply all to the plan report mail', reply: 'OK NORMAL TALLY', files: '—', then: 'Pick all matched runs as chosen, and a reply-all comes with the Packing List and its share link. The Packing List with a summary also goes to the addresses saved in Settings → Email auto (Send every Packing List to) — and so does a Packing List downloaded on Pick & Dispatch for a manual Pick (once per content).', note: 'OK alone = the system’s default pick (Settings → Pick rules) with cut roll tally. OK NORMAL NO TALLY = no tally. OK OFFSITE = the last roll cut to the exact QTY (no tally). Or Confirm on the Email auto page.' },
  { icon: '🗑️', task: 'Delete the Pick', si: 'Pick එක delete කරන්න', subject: 'Reply all to a mail of that Pick', reply: 'DELETE', files: '—', then: 'The Pick is deleted with its plan, reports and picks, and a reply-all says so.', note: 'Or a new mail with the subject DELETE PK-261201-0008 (only a Pick made by Email auto). The Email auto PC must be signed in as Admin or Head. It cannot be undone.' },
  { icon: '✋', task: 'Manual pick (picked outside the system)', si: 'Manual pick', subject: 'MANUAL PICK 25.11.2026', files: 'Korber Inventory file of only the pallets picked — Actual Qty = the QTY taken', then: 'Saved as picked pallets: the system does not pick that QTY again (as “Picked pallets” on the Uploads page).', note: 'The subject must have MANUAL PICK (else a Korber file is read as a Pick report).' },
  { icon: '📊', task: 'Ask for data', si: 'System එකෙන් data ගන්න', subject: 'STATUS PK-261201-0008', reply: 'STATUS', files: '—', then: 'A reply-all with the answer (and a CSV file that opens in Excel). In the thread of a Pick: STATUS, PLAN, REPORT, PICKS or PL alone. Anywhere: DAY 25.11.2026 (add KREEDA), SO 2000368441 LI 10, PLANTS.', note: 'As a reply (first line) or as the subject of a new mail. Every Email auto reply ends with the list of replies the system understands.' },
  { icon: '📝', task: 'Get the email templates', si: 'Email templates ගන්න', subject: 'EMAIL', reply: 'EMAIL', files: '—', then: 'A reply with a ready mail for every task — each with its subject, a ✉ New mail button that opens it addressed to the Email auto mailbox, and each one as an attached .eml file (Outlook opens it as a new mail, To and Subject filled in). In the thread of a Pick, its Pick ID is filled in.', note: 'Change the <…> parts, attach files where it says, and send. OK / DELETE / STATUS … PK-… work as new mails too.' },
  { icon: '❓', task: 'Get this guide by mail', si: 'Guide එක email එකට', subject: 'HELP', reply: 'HELP', files: '—', then: 'A reply with a summary of this guide (every task and reply).' },
  { icon: '📦', task: 'Packing List (made outside / earlier)', si: 'Packing List upload', subject: 'PL 25.11.2026', files: 'The Packing List Excel', then: 'Its pallets are saved as picked pallets. A sheet of a Pick of this system is left out (counted already), and rows already in the system are never saved twice.', note: 'A Packing List is found by itself in any mail.' },
];

function Inner() {
  const { toast } = useShell();
  const copy = (t: string) => { void navigator.clipboard?.writeText(t); toast(`Copied: ${t}`); };
  return (
    <main className="page anim mg-page">
      <div className="page-head"><div>
        <h1>Email guide</h1>
        <p className="muted" style={{ margin: 0 }}>Which mail to send for each Email auto task. Mails go to the planner&apos;s Gmail from the planner team&apos;s addresses (Settings → Email auto).</p>
      </div><Link className="btn" href="/auto/">Email auto ↗</Link></div>

      <div className="mg-grid">
        {TASKS.map((t) => (
          <section key={t.task} className="card mg-card">
            <h2><span aria-hidden>{t.icon}</span> {t.task}<small className="muted">{t.si}</small></h2>
            <dl>
              <dt>Subject</dt>
              <dd>{t.subject.startsWith('Reply') ? t.subject : <><code>{t.subject}</code> <button className="btn sm" onClick={() => copy(t.subject)}>Copy</button></>}</dd>
              {t.reply && <><dt>Reply text</dt><dd>{t.reply.startsWith('(') ? t.reply : <><code>{t.reply}</code> <button className="btn sm" onClick={() => copy(t.reply!)}>Copy</button></>}</dd></>}
              <dt>Attach</dt><dd>{t.files}</dd>
              <dt>Then</dt><dd>{t.then}</dd>
            </dl>
            {t.note && <p className="muted small">{t.note}</p>}
          </section>
        ))}
      </div>

      <section className="card">
        <h2>Who can use it</h2>
        <p className="small">Only mails from the <b>planner team&apos;s addresses</b> (Settings → Email auto) are worked and answered — no Gmail filter or label needed. A mail from anyone else is left alone.</p>
        <ul className="small">
          <li>Files: .xlsx, .xls, .xlsm, .csv — or a <b>.zip</b> of them (no password). At most 20 files in one mail.</li>
          <li>The Pick ID (PK-yymmdd-nnnn) is in every Email auto reply; put it in a subject to work on that Pick from a new mail.</li>
          <li>Every reply goes to <b>everyone on the mail</b> (reply all) — anyone on it can reply OK or DELETE.</li>
          <li>The Email auto page must be open on the office PC (turned on). The Gmail script runs every 5 minutes.</li>
        </ul>
      </section>
    </main>
  );
}
export default function Page() { return <Shell><Inner /></Shell>; }
