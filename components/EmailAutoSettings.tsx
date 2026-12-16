'use client';
/**
 * v232: Settings → Email auto (Admin). The Email auto key (only shown once — the system keeps its hash) and the Gmail script
 * (Google Apps Script) with this system's address, the key and the label filled in, to paste in the planner's Gmail.
 */
import { useEffect, useState } from 'react';
import { API_URL, api, getDiv } from '@/lib/api';
import { askConfirm } from '@/lib/ask';
import MailSending from './MailSending';

export function gmailScript(o: { api: string; key: string; div: string; label: string }) {
  return `// MAS Email auto — Gmail script (${o.div === 'kreeda' ? 'MAS Kreeda' : 'MAS Active'})
// 1. The planner team's mail addresses: the system → Settings → Email auto (no Gmail filter or label needed).
// 2. script.google.com → New project → paste this → Save → Run "setup" once (allow Gmail access).
//    It runs every 5 minutes: reads the inbox (the last 3 days), sends the planner team's mails — their Excel files
//    (a .zip too) and replies — to the system (the label "${o.label}" is put on them to show it), replies all with the plan
//    report and the Pick ID, sends the replies (system / plant, OK NORMAL / OFFSITE, TALLY, DELETE) to the system, and
//    replies all with the Packing List. One script for MAS Active and MAS Kreeda: each mail is asked which system.
//    Which subject / reply for which task: the "Email guide" page of the system.
const API = '${o.api}';
const KEY = '${o.key}';
const DIV = '${o.div}';
const LABEL = '${o.label}';

function setup() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('masAuto').timeBased().everyMinutes(5).create();
  if (!GmailApp.getUserLabelByName(LABEL)) GmailApp.createLabel(LABEL);
  // v238: the seen list of the older script (too long for a property) starts again
  PropertiesService.getScriptProperties().deleteProperty('seen');
  // only mails that come from now on (older labelled mails are never sent in)
  var pr = PropertiesService.getScriptProperties();
  pr.setProperty('since', String(Date.now())); // setup = a new start: mails from now on
  masAuto();
}
function masAuto() { sendNew_(); replyDone_(); }

function call_(path, method, body) {
  var o = { method: method || 'get', headers: { 'X-Inbox-Key': KEY, 'X-Div': DIV }, muteHttpExceptions: true };
  if (body) { o.contentType = 'application/json'; o.payload = JSON.stringify(body); }
  var r = UrlFetchApp.fetch(API + path, o);
  if (r.getResponseCode() !== 200) throw new Error(path + ': ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 300));
  return JSON.parse(r.getContentText());
}
// the planner team's messages already sent in (a property holds 9 kB at most: the last 350)
function seen_() { var p = PropertiesService.getScriptProperties().getProperty('seen'); return p ? JSON.parse(p) : []; }
function setSeen_(a) { PropertiesService.getScriptProperties().setProperty('seen', JSON.stringify(a.slice(-350))); }
// "Name <a@b.com>" → a@b.com; "@efl.global" in the list = the whole domain
function emailOf_(v) { var m = /<([^>]+)>/.exec(String(v)); return (m ? m[1] : String(v)).trim().toLowerCase(); }
function fromOk_(list, from) { var e = emailOf_(from); return list.some(function (x) { return x.charAt(0) === '@' ? e.slice(-x.length) === x : e === x; }); }

// the first line of a reply (above the quoted mail) answers the system's question: OK, ACTIVE <plant>, KREEDA <plant>,
// OK NORMAL / OK OFFSITE, TALLY / NO TALLY … (the system reads it); DELETE / Cancel the Pick / මකන්න → the Pick is deleted
function firstLine_(m) {
  return m.getPlainBody().split(/\\r?\\n/).map(function (l) { return l.trim(); }).filter(function (l) { return l; })[0] || '';
}
// v250: the mail's own words above the quoted mail (2,000 letters at most) — the AI reads them when on (Settings → AI help)
function body_(m) {
  var out = [];
  var ls = m.getPlainBody().split(/\\r?\\n/);
  for (var i = 0; i < ls.length; i++) {
    var l = ls[i];
    if (/^\\s*>/.test(l) || /^\\s*(On .+wrote:|From:\\s|-{2,}\\s*Original Message|_{5,})/i.test(l)) break;
    out.push(l);
  }
  return out.join('\\n').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 2000);
}
// every reply of this script starts with this line — so the script never answers itself
var TAG_ = '[MAS Email auto]';
function cmdOf_(m) {
  var f = firstLine_(m), sub = m.getSubject();
  if (/^(delete|cancel\\s+(the\\s+)?pick|මකන්න|delete\\s+pick)(\\s|[.!,]|$)/i.test(f) || /^\\s*delete\\b/i.test(sub)) return 'delete';
  return f || sub ? 'reply' : '';
}
var EXCEL_ = /\\.(xlsx|xls|xlsm|csv)$/i;
// the mail's Excel files — the ones inside a .zip too
function filesOf_(m) {
  var out = [];
  m.getAttachments({ includeInlineImages: false }).forEach(function (a) {
    var n = a.getName();
    if (EXCEL_.test(n)) out.push(a.copyBlob().setName(n));
    else if (/\\.zip$/i.test(n)) {
      try {
        var z = a.copyBlob(); z.setContentType('application/zip');
        Utilities.unzip(z).forEach(function (u) { var un = String(u.getName()).split('/').pop(); if (EXCEL_.test(un) && un.indexOf('~$') !== 0 && String(u.getName()).indexOf('__MACOSX') < 0) out.push(u.setName(un)); });
      } catch (e) { Logger.log('zip ' + n + ': ' + e); }
    }
  });
  return out.map(function (b) { return { name: b.getName(), mime: b.getContentType() || 'application/octet-stream', b64: Utilities.base64Encode(b.getBytes()) }; });
}

function sendNew_() {
  var list = call_('/api/inbox/senders').list || [];
  if (!list.length) { Logger.log('No planner team addresses yet — the system → Settings → Email auto.'); return; }
  var label = GmailApp.getUserLabelByName(LABEL) || GmailApp.createLabel(LABEL);
  var seen = seen_();
  var me = Session.getActiveUser().getEmail();
  var since = Number(PropertiesService.getScriptProperties().getProperty('since') || Date.now());
  var sent = 0; // at most 5 mails with files a run (the rest next run) — the system is not flooded
  GmailApp.search('newer_than:3d -in:spam -in:trash', 0, 50).forEach(function (th) {
    th.getMessages().forEach(function (m) {
      var id = m.getId(); if (seen.indexOf(id) >= 0) return;
      if (m.getDate().getTime() < since) return;
      // only the planner team (this script's own replies are never sent in, nor answered)
      if (m.getFrom().indexOf(me) >= 0 && !fromOk_(list, m.getFrom())) return;
      if (firstLine_(m).indexOf(TAG_) === 0 || !fromOk_(list, m.getFrom())) return;
      try {
        var files = filesOf_(m);
        if (files.length && sent >= 5) return;
        if (files.length) { call_('/api/inbox/mail', 'post', { msgId: id, threadId: th.getId(), from: m.getFrom(), subject: m.getSubject(), body: body_(m), files: files }); sent++; Utilities.sleep(1500); }
        else {
          var c = cmdOf_(m);
          if (c) call_('/api/inbox/command', 'post', { cmd: c, text: firstLine_(m).slice(0, 300), body: body_(m), msgId: id, threadId: th.getId(), from: m.getFrom(), subject: m.getSubject(), to: me });
        }
        th.addLabel(label);
      } catch (e) { Logger.log(e); return; }
      seen.push(id);
    });
  });
  setSeen_(seen);
}

// v276 (script v3): Gmail's daily limit (100 recipients on a gmail.com account) — a mail that would go over it waits in the
// system's queue and goes by itself on a run after the limit resets (every 5 minutes it looks again); nothing is lost.
var QUOTA_RE_ = /too many times for one day/i;
function recipients_(m) {
  return [m.getFrom(), m.getTo(), m.getCc()].join(',').split(',').filter(function (a) { return a.indexOf('@') > 0; }).length;
}
function replyDone_() {
  var left = MailApp.getRemainingDailyQuota(); // recipients Gmail still lets this account send today
  call_('/api/inbox/outbox').mails.forEach(function (x) {
   // v274: one mail that fails (a file, Gmail) no longer stops the others — the system is told why
   try {
    // a Packing List made on Pick & Dispatch has no mail to reply to: it only goes to the saved addresses
    var err = '';
    var m = null; if (x.status !== 'mailpl' && !x.replied) { try { m = GmailApp.getMessageById(x.msg_id); } catch (e) { m = null; } }
    var need = (m ? (x.status === 'error' ? 1 : recipients_(m)) : 0) + (x.send && x.send.to ? x.send.to.length : 0);
    if (need > 0 && need > left) {
      call_('/api/inbox/sent', 'post', { id: x.id, v: 3, wait: true, err: 'Gmail daily limit: ' + left + ' left, this needs ' + need + ' — it goes when the limit resets' });
      return;
    }
    var opts = { attachments: (x.att || []).map(function (a) { var d = call_('/api/inbox/pldata?id=' + a.id); return Utilities.newBlob(Utilities.base64Decode(d.b64), d.mime, d.name); }) };
    var replied = !!x.replied;
    if (m) {
      var ids = (x.picks || []).map(function (p) { return (p.pick_id || '') + ' (' + p.rid + ')'; }).join(', ');
      var head = ids ? 'Pick ID: ' + ids + '\\n\\n' : '';
      var body = x.status === 'error'
        ? 'MAS Email auto could not finish this mail:\\n' + (x.note || '') + '\\n\\nFix it and send again, or finish it on the Uploads page.'
        : x.ask
        ? head + (x.err ? 'Your reply was not clear: ' + x.err + '\\n\\n' : '') + x.ask
        : x.status === 'confirm'
        ? head + 'Plan report attached. ' + (x.note || '') + '\\n\\nTo run Pick all matched, reply to this mail with: OK\\nTo delete this Pick, reply with: DELETE'
        : x.status === 'deleted'
        ? head + (x.note || 'The Pick was deleted.')
        : head + (x.pl_name ? 'Packing List attached: ' + x.pl_name + '\\n' : '') + (x.note || '') + (x.link ? '\\n\\nOpen it in the system: ' + x.link : '');
      body = TAG_ + '\\n' + body + (x.menu ? '\\n' + x.menu : '');
      // the templates come as a page with ✉ New mail buttons (the plain text is there too)
      var ropts = { attachments: opts.attachments };
      if (x.html) ropts.htmlBody = x.html + '<pre style="font-family:Consolas,monospace;font-size:12px;color:#555">' + String(x.menu || '').replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</pre>';
      try { if (x.status === 'error') m.reply(body, ropts); else m.replyAll(body, ropts); replied = true; left -= (x.status === 'error' ? 1 : recipients_(m)); }
      catch (e) {
        if (QUOTA_RE_.test(String(e))) { left = 0; call_('/api/inbox/sent', 'post', { id: x.id, v: 3, wait: true, err: String(e) }); return; }
        err = 'Reply: ' + e; Logger.log(err);
      }
    }
    // the Packing List to the addresses saved in Settings → Email auto (a separate mail, with a summary)
    if (x.send && x.send.to && x.send.to.length) {
      try { GmailApp.sendEmail(x.send.to.join(','), x.send.subject, TAG_ + '\\n' + x.send.text, { htmlBody: x.send.html, attachments: opts.attachments, name: 'MAS Email auto' }); left -= x.send.to.length; }
      catch (e) {
        if (QUOTA_RE_.test(String(e))) { left = 0; call_('/api/inbox/sent', 'post', { id: x.id, v: 3, wait: true, replied: replied, err: String(e) }); return; }
        err = (err ? err + ' · ' : '') + String(e); Logger.log('Packing List mail: ' + e); // never twice by itself (Send again on the page)
      }
    } else if (x.status === 'mailpl' || x.status === 'compose') err = 'No address to send it to (Settings → Email auto).';
    call_('/api/inbox/sent', 'post', { id: x.id, v: 3, err: err });
   } catch (e2) {
    Logger.log('Mail ' + x.id + ': ' + e2);
    try { call_('/api/inbox/sent', 'post', { id: x.id, v: 3, err: 'Script: ' + e2 }); } catch (e3) { /* the next run */ }
   }
  });
}
`;
}

export default function EmailAutoSettings({ toast }: { toast: (m: string) => void }) {
  const [k, setK] = useState<{ set: boolean; by: string | null; at: string | null } | null>(null);
  const [fresh, setFresh] = useState('');
  const [label, setLabel] = useState('MAS-AUTO');
  const [err, setErr] = useState('');
  const div = getDiv();
  const load = () => api<{ set: boolean; by: string | null; at: string | null }>('/api/inbox/key').then(setK).catch((e) => setErr(e instanceof Error ? e.message : 'Could not load.'));
  // v238: the planner team's addresses — only their mails are worked (no Gmail filter / label needed)
  const [from, setFrom] = useState('');
  const [fromSaved, setFromSaved] = useState<string[] | null>(null);
  const [savingFrom, setSavingFrom] = useState(false);
  useEffect(() => { void load(); void api<{ list: string[] }>('/api/inbox/from').then((r) => { setFromSaved(r.list); setFrom(r.list.join('\n')); }).catch(() => setFromSaved([])); }, []);
  const saveFrom = async () => {
    setSavingFrom(true);
    try {
      const r = await api<{ list: string[] }>('/api/inbox/from', { method: 'POST', body: { list: from } });
      setFromSaved(r.list); setFrom(r.list.join('\n'));
      toast(`${r.list.length} planner team address${r.list.length === 1 ? '' : 'es'} saved`);
    } catch (e) { setErr(e instanceof Error ? e.message : 'Could not save.'); } finally { setSavingFrom(false); }
  };
  // v242: every Packing List also goes to these addresses (a separate mail with a summary)
  const [plTo, setPlTo] = useState('');
  const [plToSaved, setPlToSaved] = useState<string[] | null>(null);
  const [plManual, setPlManual] = useState(true);
  useEffect(() => { void api<{ list: string[]; manual?: boolean }>('/api/inbox/plto').then((r) => { setPlToSaved(r.list); setPlTo(r.list.join('\n')); setPlManual(r.manual !== false); }).catch(() => setPlToSaved([])); }, []);
  const savePlTo = async (manual = plManual) => {
    setSavingFrom(true);
    try { const r = await api<{ list: string[]; manual?: boolean }>('/api/inbox/plto', { method: 'POST', body: { list: plTo, manual } }); setPlManual(r.manual !== false); setPlToSaved(r.list); setPlTo(r.list.join('\n')); toast(`Packing Lists go to ${r.list.length} address${r.list.length === 1 ? '' : 'es'}`); }
    catch (e) { setErr(e instanceof Error ? e.message : 'Could not save.'); } finally { setSavingFrom(false); }
  };
  const plToDirty = plToSaved !== null && plTo.split(/[\s,;]+/).filter(Boolean).map((x) => x.toLowerCase()).join('\n') !== plToSaved.join('\n');
  const fromDirty = fromSaved !== null && from.split(/[\s,;]+/).filter(Boolean).map((x) => x.toLowerCase()).join('\n') !== fromSaved.join('\n');
  const make = async () => {
    if (k?.set && !(await askConfirm('Make a new Email auto key? The old key stops working — put the new script in Gmail.'))) return;
    try { const r = await api<{ key: string }>('/api/inbox/key', { method: 'POST' }); setFresh(r.key); void load(); toast('Email auto key made — copy the script now (the key is shown only once).'); }
    catch (e) { setErr(e instanceof Error ? e.message : 'Could not make the key.'); }
  };
  const remove = async () => {
    if (!(await askConfirm('Remove the Email auto key? The Gmail script stops working.'))) return;
    try { await api('/api/inbox/key', { method: 'DELETE' }); setFresh(''); void load(); toast('Email auto key removed'); }
    catch (e) { setErr(e instanceof Error ? e.message : 'Could not remove.'); }
  };
  const script = fresh ? gmailScript({ api: API_URL, key: fresh, div, label: label.trim() || 'MAS-AUTO' }) : '';
  return (
    <section className="card set-card">
      <h2>Email auto</h2>
      <p className="muted small">Plans and reports mailed to the planner&apos;s Gmail become a Pick by themselves: a Gmail script sends the <b>planner team&apos;s</b> mails (the addresses below) to the system, the <b>Email auto</b> page (open on one office PC) makes the Pick of the plan&apos;s plant and day and uploads the files; then the script <b>replies all with the plan report and the Pick ID</b>. When someone replies <b>OK</b> (or presses Confirm on the Email auto page), <b>Pick all matched</b> runs and the script replies all with the Packing List and a share link (only signed-in users can open it). <b>One script for MAS Active and MAS Kreeda:</b> each mail is asked which system and plant before anything is uploaded, and before the Pick runs: Normal or Offsite, cut roll tally or not.</p>
      <ol className="small ea-steps">
        <li>Make the key here and copy the script.</li>
        <li>Put the planner team&apos;s mail addresses below and Save (no Gmail filter or label needed).</li>
        <li><a href="https://script.google.com" target="_blank" rel="noreferrer">script.google.com</a> → New project → paste → Save → run <b>setup</b> once (allow access).</li>
        <li>Open <b>Email auto</b> (menu) on an office PC and turn it on.</li>
        <li>Which subject / reply for which task (new Pick, OK, DELETE, manual pick, Packing List, .zip): the <a href="/mail-guide/">Email guide</a> page.</li>
      </ol>
      {err && <div className="notice bad">{err}</div>}
      <div className="set-row">
        <span><b>Key</b><small>{k?.set ? `Made by ${k.by} · ${k.at ? new Date(k.at).toLocaleString() : ''}` : 'No key yet.'}</small></span>
        <span style={{ display: 'flex', gap: 8 }}>
          <button className="btn primary" onClick={() => void make()}>{k?.set ? 'Make a new key' : 'Make the key'}</button>
          {k?.set && <button className="btn danger" onClick={() => void remove()}>Remove</button>}
        </span>
      </div>
      <div className="set-row ea-from">
        <span><b>Planner team addresses</b><small>One per line (or comma). Only mails from these are worked and answered — anyone else&apos;s mail is left alone. <code>@efl.global</code> = everyone at that domain.{fromSaved ? ` Saved: ${fromSaved.length}.` : ''}</small></span>
        <span style={{ display: 'grid', gap: 8, minWidth: 260, flex: 1, maxWidth: 420 }}>
          <textarea value={from} onChange={(e) => setFrom(e.target.value)} rows={6} placeholder={'janithaa@efl.global\nisankaw@efl.global'} aria-label="Planner team addresses" />
          <button className="btn primary" disabled={savingFrom || !fromDirty} onClick={() => void saveFrom()}>{savingFrom ? 'Saving…' : 'Save addresses'}</button>
        </span>
      </div>
      <div className="set-row ea-from">
        <span><b>Send every Packing List to</b><small>After Email auto runs a Pick, its Packing List goes to these addresses too — a separate mail with a summary (system, plant, day, Pick ID, Normal / Offsite, lines and QTY picked, not picked, the link). One per line. Empty = only the reply to the mail.{plToSaved ? ` Saved: ${plToSaved.length}.` : ''}</small></span>
        <span style={{ display: 'grid', gap: 8, minWidth: 260, flex: 1, maxWidth: 420 }}>
          <textarea value={plTo} onChange={(e) => setPlTo(e.target.value)} rows={4} placeholder={'stores@efl.global\ndispatch@efl.global'} aria-label="Send every Packing List to" />
          <label className="small" style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" checked={plManual} disabled={savingFrom} onChange={(e) => { setPlManual(e.target.checked); void savePlTo(e.target.checked); }} /> Also the Packing Lists downloaded on Pick &amp; Dispatch (manual Picks) — each one once</label>
          <button className="btn primary" disabled={savingFrom || !plToDirty} onClick={() => void savePlTo()}>{savingFrom ? 'Saving…' : 'Save addresses'}</button>
        </span>
      </div>
      <MailSending toast={toast} />
      <label className="set-row"><span><b>Gmail label</b><small>The script puts this label on the mails it worked (to see them in Gmail).</small></span><input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={40} style={{ maxWidth: 220 }} /></label>
      {fresh && (
        <div className="ea-script">
          <div className="notice warn small">Copy it now — the key is shown only this once. Keep it private: anyone with it can send files into the system.</div>
          <textarea readOnly value={script} rows={16} onFocus={(e) => e.currentTarget.select()} aria-label="Gmail script" />
          <button className="btn primary" onClick={() => { void navigator.clipboard?.writeText(script); toast('Gmail script copied'); }}>Copy the script</button>
        </div>
      )}
    </section>
  );
}
