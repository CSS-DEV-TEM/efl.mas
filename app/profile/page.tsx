'use client';
/** v265: My profile — name, job title, photo; password; wallpaper (a ready one or my own picture) */
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import Shell, { useShell } from '@/components/Shell';
import Avatar from '@/components/Avatar';
import { ROLE_NAME } from '@/lib/api';
import { WALLS, applyWall, loadProfile, saveProfile, shrinkImage, useProfile, type Profile, type WallId } from '@/lib/people';

function Inner() {
  const { user, toast } = useShell();
  const prof = useProfile();
  useEffect(() => { void loadProfile(); }, []);

  // ---- name, title, photo
  const [display, setDisplay] = useState('');
  const [title, setTitle] = useState('');
  const [avatar, setAvatar] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => { if (prof && !dirty) { setDisplay(prof.display ?? ''); setTitle(prof.title ?? ''); setAvatar(prof.avatar); } }, [prof, dirty]);
  const photoIn = useRef<HTMLInputElement>(null);
  const pickPhoto = async (f?: File) => {
    if (!f) return;
    try { setAvatar(await shrinkImage(f, { square: 256, quality: 0.85 })); setDirty(true); } catch (e) { toast(e instanceof Error ? e.message : 'Could not read that picture.'); }
  };
  const saveMe = async () => {
    setSaving(true);
    try { await saveProfile({ display: display.trim() || null, title: title.trim() || null, avatar }); setDirty(false); toast('Profile saved ✓'); }
    catch (e) { toast(e instanceof Error ? e.message : 'Could not save.'); }
    finally { setSaving(false); }
  };

  // ---- password
  const [cur, setCur] = useState(''); const [nx, setNx] = useState(''); const [nx2, setNx2] = useState('');
  const [show, setShow] = useState(false); const [pwBusy, setPwBusy] = useState(false); const [pwMsg, setPwMsg] = useState<{ ok: boolean; t: string } | null>(null);
  const strength = (() => { let n = 0; if (nx.length >= 8) n++; if (nx.length >= 12) n++; if (/[A-Z]/.test(nx) && /[a-z]/.test(nx)) n++; if (/\d/.test(nx)) n++; if (/[^A-Za-z0-9]/.test(nx)) n++; return Math.min(4, n); })();
  const changePw = async () => {
    setPwMsg(null);
    if (nx.length < 6) { setPwMsg({ ok: false, t: 'The new password must be at least 6 characters.' }); return; }
    if (nx !== nx2) { setPwMsg({ ok: false, t: 'The two new passwords are not the same.' }); return; }
    setPwBusy(true);
    try {
      const { api } = await import('@/lib/api');
      await api('/api/profile/password', { method: 'POST', body: { current: cur, next: nx } });
      setCur(''); setNx(''); setNx2(''); setPwMsg({ ok: true, t: 'Password changed ✓ — use it next time you sign in.' });
    } catch (e) { setPwMsg({ ok: false, t: e instanceof Error ? e.message : 'Could not change it.' }); }
    finally { setPwBusy(false); }
  };

  // ---- wallpaper (shown at once; saved when chosen)
  const wallIn = useRef<HTMLInputElement>(null);
  const [wBusy, setWBusy] = useState(false);
  const [dim, setDim] = useState(0.55);
  useEffect(() => { if (prof) setDim(prof.wallDim); }, [prof]);
  const setWall = async (w: WallId) => {
    if (!prof) return;
    applyWall({ ...prof, wall: w } as Profile);
    try { await saveProfile({ wall: w }); toast('Wallpaper changed ✓'); } catch (e) { toast(e instanceof Error ? e.message : 'Could not save.'); applyWall(prof); }
  };
  const ownWall = async (f?: File) => {
    if (!f) return;
    setWBusy(true);
    try { const img = await shrinkImage(f, { max: 1920, quality: 0.8 }); await saveProfile({ wallImg: img }); toast('Your picture is the wallpaper now ✓'); }
    catch (e) { toast(e instanceof Error ? e.message : 'Could not use that picture.'); }
    finally { setWBusy(false); }
  };
  const dimT = useRef<ReturnType<typeof setTimeout>>();
  const changeDim = (v: number) => {
    setDim(v);
    document.documentElement.style.setProperty('--wall-dim', String(v));
    clearTimeout(dimT.current);
    dimT.current = setTimeout(() => { void saveProfile({ wallDim: v }).catch(() => {}); }, 600);
  };

  const name = display.trim() || user.username;
  return (
    <main className="page anim prof-page">
      <div className="page-head"><div>
        <h1>My profile</h1>
        <p className="muted" style={{ margin: 0 }}>Your name and photo show in Chat and next to your work. The wallpaper follows you on every PC you sign in on.</p>
      </div><Link className="btn" href="/mail/">✉ Send email</Link></div>

      <section className="card prof-hero">
        <div className="prof-av">
          <Avatar src={avatar} name={name} size={112} ring />
          <div className="prof-av-acts">
            <button type="button" className="btn sm" onClick={() => photoIn.current?.click()}>📷 {avatar ? 'Change photo' : 'Add a photo'}</button>
            {avatar && <button type="button" className="btn sm ghost" onClick={() => { setAvatar(null); setDirty(true); }}>Remove</button>}
            <input ref={photoIn} type="file" accept="image/*" hidden onChange={(e) => { void pickPhoto(e.target.files?.[0]); e.target.value = ''; }} />
          </div>
        </div>
        <div className="prof-fields">
          <div className="prof-id"><b>{name}</b><span className="mono">@{user.username}</span><span className="pill info">{ROLE_NAME[user.role] || user.role}</span></div>
          <label>Name shown to others<input value={display} maxLength={60} placeholder={user.username} onChange={(e) => { setDisplay(e.target.value); setDirty(true); }} /></label>
          <label>Job title<input value={title} maxLength={80} placeholder="e.g. Planner · EFL 3PL" onChange={(e) => { setTitle(e.target.value); setDirty(true); }} /></label>
          <div className="prof-save"><button type="button" className="btn primary" disabled={!dirty || saving} aria-busy={saving || undefined} onClick={() => { void saveMe(); }}>{saving ? 'Saving…' : 'Save profile'}</button>{dirty && <span className="muted small">Not saved yet</span>}</div>
        </div>
      </section>

      <div className="prof-grid">
        <section className="card">
          <h2>Password</h2>
          <form className="prof-pw" onSubmit={(e) => { e.preventDefault(); void changePw(); }}>
            <input type="text" name="username" autoComplete="username" value={user.username} readOnly hidden />
            <label>Current password<input type={show ? 'text' : 'password'} autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} required /></label>
            <label>New password<input type={show ? 'text' : 'password'} autoComplete="new-password" value={nx} onChange={(e) => setNx(e.target.value)} minLength={6} required /></label>
            <div className={`pw-meter s${nx ? strength : 0}`} aria-hidden><i /><i /><i /><i /></div>
            <small className="muted">{!nx ? 'At least 6 characters — longer with numbers and symbols is stronger.' : ['Weak', 'Weak', 'Fair', 'Good', 'Strong'][strength]}</small>
            <label>New password again<input type={show ? 'text' : 'password'} autoComplete="new-password" value={nx2} onChange={(e) => setNx2(e.target.value)} required /></label>
            <label className="pw-show"><input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} /> Show the passwords</label>
            {pwMsg && <div className={`notice ${pwMsg.ok ? 'ok' : 'bad'} small`} role="status">{pwMsg.t}</div>}
            <button type="submit" className="btn primary" disabled={pwBusy || !cur || !nx || !nx2} aria-busy={pwBusy || undefined}>{pwBusy ? 'Changing…' : 'Change password'}</button>
          </form>
        </section>

        <section className="card">
          <h2>Wallpaper</h2>
          <p className="muted small" style={{ marginTop: 0 }}>Shown behind every page, only for you. Light / Dark still come from the ☀ ◐ ☾ buttons.</p>
          <div className="wall-grid" role="radiogroup" aria-label="Wallpaper">
            {WALLS.map((w) => (
              <button key={w.id} type="button" role="radio" aria-checked={prof?.wall === w.id} className={`wall-tile w-${w.id}${prof?.wall === w.id ? ' on' : ''}`} onClick={() => { void setWall(w.id); }} title={w.note}>
                <span className="wall-sw" aria-hidden /><b>{w.name}</b>
              </button>
            ))}
            <button type="button" role="radio" aria-checked={prof?.wall === 'img'} className={`wall-tile w-img${prof?.wall === 'img' ? ' on' : ''}`} disabled={wBusy} onClick={() => wallIn.current?.click()} title="Use your own picture">
              <span className="wall-sw own" aria-hidden>{wBusy ? '…' : '＋'}</span><b>{prof?.wall === 'img' ? 'My picture · change' : 'My own picture'}</b>
            </button>
            <input ref={wallIn} type="file" accept="image/*" hidden onChange={(e) => { void ownWall(e.target.files?.[0]); e.target.value = ''; }} />
          </div>
          {prof?.wall === 'img' && (
            <label className="wall-dim">How dark it is laid behind the pages <b>{Math.round(dim * 100)}%</b>
              <input type="range" min={0} max={0.9} step={0.05} value={dim} onChange={(e) => changeDim(Number(e.target.value))} />
            </label>
          )}
        </section>
      </div>
    </main>
  );
}
export default function Page() { return <Shell><Inner /></Shell>; }
