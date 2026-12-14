'use client';
/**
 * v266 · Voice calls — 1:1 and group (up to 4), WebRTC between the browsers (mesh: each one talks to each one).
 * The worker rings and passes the connection notes; the realtime hub says "look now" (else it is asked every 15 s,
 * every 1–2.5 s while a call rings or runs). The one who joins later calls the ones already in.
 * Start a call from anywhere with startCall(['kasun']) — the chat's 📞 buttons do.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { API_URL, api, getDiv, getSession } from '@/lib/api';
import type { LiveMessage, LiveState } from '@/lib/live';
import { nameOf, usePeople, type Person } from '@/lib/people';
import Avatar from './Avatar';
import { MicChain, NC_HINT, NC_LABEL, keepNcMode, ncMode, type NcMode } from '@/lib/noise';

type Member = { username: string; tab: string | null; state: string };
type Call = { id: string; at: string; by: string; ended: boolean; members: Member[] };
type Sig = { id: number; room: string; from: string; fromTab: string; kind: 'offer' | 'answer' | 'ice' | 'bye'; body: unknown };
type State = { rings: Call[]; call: Call | null; elsewhere: boolean; last: number; sigs: Sig[] };
type Peer = { pc: RTCPeerConnection; user: string; tab: string; audio: HTMLAudioElement; queue: RTCIceCandidateInit[]; status: string; stop?: () => void };

export const MAX_IN_CALL = 4;
/** start a call from anywhere (the chat's buttons) */
export function startCall(to: string[]) { window.dispatchEvent(new CustomEvent('mas-call', { detail: { to } })); }

const tabId = (() => { let t = ''; return () => { if (t) return t; try { t = sessionStorage.getItem('mas-call-tab') || ''; } catch { /* private */ } if (!t) { t = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`; try { sessionStorage.setItem('mas-call-tab', t); } catch { /* private */ } } return t; }; })();
const mmss = (s: number) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

/** a soft two-tone ring (incoming) or ring-back (outgoing), made in the browser — no sound file */
function tone(kind: 'ring' | 'back') {
  let ctx: AudioContext | null = null; let t: ReturnType<typeof setInterval> | undefined;
  try {
    ctx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
    const play = () => {
      if (!ctx) return;
      const at = ctx.currentTime;
      const notes = kind === 'ring' ? [[880, 0], [660, 0.18], [880, 0.36], [660, 0.54]] : [[440, 0], [480, 0]];
      for (const [f, d] of notes) {
        const o = ctx.createOscillator(); const g = ctx.createGain();
        o.type = 'sine'; o.frequency.value = f; o.connect(g); g.connect(ctx.destination);
        const len = kind === 'ring' ? 0.16 : 1.2;
        g.gain.setValueAtTime(0, at + d); g.gain.linearRampToValueAtTime(kind === 'ring' ? 0.16 : 0.06, at + d + 0.02); g.gain.linearRampToValueAtTime(0, at + d + len);
        o.start(at + d); o.stop(at + d + len + 0.05);
      }
    };
    play(); t = setInterval(play, kind === 'ring' ? 2200 : 3500);
  } catch { /* no sound: the screen still shows it */ }
  return () => { clearInterval(t); void ctx?.close().catch(() => {}); };
}

export default function CallDock({ subscribe, live, toast }: { subscribe: (fn: (m: LiveMessage) => void) => () => void; live: LiveState; toast: (t: string) => void }) {
  const me = getSession()?.user.username ?? '';
  const people = usePeople();
  const who = useCallback((u: string): Person | undefined => people.find((p) => p.username === u), [people]);
  const [rings, setRings] = useState<Call[]>([]);
  const [call, setCall] = useState<Call | null>(null);
  const [muted, setMuted] = useState(false);
  const [small, setSmall] = useState(false);
  const [adding, setAdding] = useState(false);
  const [secs, setSecs] = useState(0);
  const [status, setStatus] = useState<Record<string, string>>({});
  const [turn, setTurn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [nc, setNc] = useState<NcMode>('ai'); // v268: noise cancellation
  useEffect(() => { setNc(ncMode()); }, []);

  const callRef = useRef<Call | null>(null); callRef.current = call;
  const since = useRef(0);
  const peers = useRef(new Map<string, Peer>());
  const mic = useRef<MicChain | null>(null); // v268: the microphone through noise cancellation; mic.out is what is sent
  const ice = useRef<RTCIceServer[] | null>(null);
  const levels = useRef(new Map<string, HTMLElement>());
  const actx = useRef<AudioContext | null>(null);
  const meters = useRef<{ key: string; an: AnalyserNode }[]>([]);
  const polling = useRef(false);
  const startedAt = useRef(0);

  // ---- the speaking glow: one loop reads every voice and sets --lvl on its photo
  useEffect(() => {
    let raf = 0; const buf = new Uint8Array(256);
    const loop = () => {
      for (const m of meters.current) {
        m.an.getByteTimeDomainData(buf);
        let sum = 0; for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
        const lvl = Math.min(1, Math.sqrt(sum / buf.length) * 6);
        levels.current.get(m.key)?.style.setProperty('--lvl', lvl.toFixed(2));
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);
  const meter = (key: string, stream: MediaStream) => {
    try {
      if (!actx.current) actx.current = new AudioContext();
      const src = actx.current.createMediaStreamSource(stream); const an = actx.current.createAnalyser(); an.fftSize = 512; src.connect(an);
      meters.current = [...meters.current.filter((m) => m.key !== key), { key, an }];
    } catch { /* no glow */ }
  };

  const signal = (room: string, to: string, toTab: string, kind: string, body: unknown) =>
    api('/api/call/signal', { method: 'POST', body: { tab: tabId(), room, to, toTab, kind, body } }).catch(() => { /* the next one carries on */ });

  const closePeer = (key: string) => {
    const p = peers.current.get(key); if (!p) return;
    try { p.pc.close(); } catch { /* closed */ }
    p.audio.srcObject = null; p.audio.remove();
    peers.current.delete(key); meters.current = meters.current.filter((m) => m.key !== key);
    setStatus((s) => { const n = { ...s }; delete n[key]; return n; });
  };
  const hangUpLocal = useCallback(() => {
    for (const k of Array.from(peers.current.keys())) closePeer(k);
    mic.current?.close(); mic.current = null;
    meters.current = []; setCall(null); setMuted(false); setAdding(false); setSmall(false); setStatus({});
  }, []);

  const peerFor = (room: string, user: string, tab: string) => {
    const key = `${user}|${tab}`;
    const have = peers.current.get(key); if (have) return have;
    const pc = new RTCPeerConnection({ iceServers: ice.current ?? [{ urls: 'stun:stun.cloudflare.com:3478' }] });
    const audio = document.createElement('audio'); audio.autoplay = true; audio.setAttribute('playsinline', ''); audio.style.display = 'none'; document.body.appendChild(audio);
    const p: Peer = { pc, user, tab, audio, queue: [], status: 'connecting' };
    const out = mic.current?.out; out?.getTracks().forEach((t) => pc.addTrack(t, out));
    pc.onicecandidate = (e) => { if (e.candidate) void signal(room, user, tab, 'ice', e.candidate.toJSON()); };
    pc.ontrack = (e) => { const st = e.streams[0] ?? new MediaStream([e.track]); audio.srcObject = st; void audio.play().catch(() => {}); meter(user, st); };
    pc.onconnectionstatechange = () => {
      const st = pc.connectionState; p.status = st;
      setStatus((s) => ({ ...s, [key]: st }));
      if (st === 'failed') toast(`Could not reach ${nameOf(who(user), user)} — a firewall may block the call${turn ? '' : ' (ask the admin to switch on the TURN relay)'}.`);
    };
    peers.current.set(key, p);
    setStatus((s) => ({ ...s, [key]: 'connecting' }));
    return p;
  };
  const offerTo = async (room: string, user: string, tab: string) => {
    const p = peerFor(room, user, tab);
    const o = await p.pc.createOffer(); await p.pc.setLocalDescription(o);
    await signal(room, user, tab, 'offer', p.pc.localDescription?.toJSON());
  };

  const prepare = async () => {
    if (!ice.current) { try { const r = await api<{ iceServers: RTCIceServer[]; turn: boolean }>('/api/call/ice'); ice.current = r.iceServers; setTurn(r.turn); } catch { ice.current = [{ urls: 'stun:stun.cloudflare.com:3478' }]; } }
    if (!mic.current) {
      try { mic.current = await MicChain.open(ncMode()); }
      catch { throw new Error('Allow the microphone for this site (the 🎤 / 🔒 sign in the address bar), then try again.'); }
      setNc(mic.current.mode);
      meter(me, mic.current.out); // the glow follows the cleaned voice
    }
  };

  // ---- read the state: rings, my call, and the notes sent to this tab
  const poll = useCallback(async () => {
    if (polling.current) return; polling.current = true;
    try {
      const r = await api<State>(`/api/call/state?tab=${tabId()}&since=${since.current}`);
      setRings(r.rings);
      const cur = callRef.current;
      if (cur && !r.call) { if (!r.elsewhere) toast('The call has ended.'); hangUpLocal(); }
      else if (r.call) {
        setCall(r.call);
        // members who left: close them
        for (const [k, p] of Array.from(peers.current.entries())) {
          const m = r.call.members.find((x) => x.username === p.user);
          if (!m || m.state !== 'in' || (m.tab && m.tab !== p.tab)) closePeer(k);
        }
      }
      for (const sg of r.sigs) {
        since.current = Math.max(since.current, sg.id);
        const room = callRef.current?.id ?? r.call?.id;
        if (!room || sg.room !== room) continue;
        const key = `${sg.from}|${sg.fromTab}`;
        try {
          if (sg.kind === 'offer') {
            const p = peerFor(room, sg.from, sg.fromTab);
            await p.pc.setRemoteDescription(sg.body as RTCSessionDescriptionInit);
            for (const c of p.queue.splice(0)) await p.pc.addIceCandidate(c).catch(() => {});
            const a = await p.pc.createAnswer(); await p.pc.setLocalDescription(a);
            await signal(room, sg.from, sg.fromTab, 'answer', p.pc.localDescription?.toJSON());
          } else if (sg.kind === 'answer') {
            const p = peers.current.get(key); if (p && !p.pc.currentRemoteDescription) { await p.pc.setRemoteDescription(sg.body as RTCSessionDescriptionInit); for (const c of p.queue.splice(0)) await p.pc.addIceCandidate(c).catch(() => {}); }
          } else if (sg.kind === 'ice') {
            const p = peers.current.get(key);
            if (p?.pc.remoteDescription) await p.pc.addIceCandidate(sg.body as RTCIceCandidateInit).catch(() => {});
            else if (p) p.queue.push(sg.body as RTCIceCandidateInit);
          } else if (sg.kind === 'bye') closePeer(key);
        } catch { /* a bad note: the next poll carries on */ }
      }
      if (!since.current) since.current = r.last;
    } catch { /* next time */ } finally { polling.current = false; }
  }, [hangUpLocal, toast]);

  // fast while a call rings or runs; slow when idle (the hub wakes us)
  useEffect(() => {
    void poll();
    const ms = call ? (Object.values(status).some((s) => s !== 'connected') ? 1000 : 2500) : rings.length ? 2500 : live === 'live' ? 60000 : 15000;
    const t = setInterval(() => { if (call || rings.length || document.visibilityState === 'visible') void poll(); }, ms);
    return () => clearInterval(t);
  }, [poll, call, rings.length, live, status]);
  useEffect(() => subscribe((m) => {
    if (m.type !== 'call') return;
    const to = Array.isArray(m.to) ? (m.to as string[]) : [];
    if (to.includes(me)) void poll();
  }), [subscribe, me, poll]);

  // v268: during a call the moving backgrounds rest, so a slow PC keeps its CPU for the voice (noise cancellation)
  useEffect(() => { document.documentElement.classList.toggle('in-call', !!call); return () => document.documentElement.classList.remove('in-call'); }, [call]);
  // ---- ring sounds and the call clock
  const ringing = rings.length > 0 && !call;
  useEffect(() => { if (!ringing) return; const stop = tone('ring'); try { navigator.vibrate?.([300, 200, 300]); } catch { /* none */ } return stop; }, [ringing]);
  const waiting = !!call && call.by === me && !call.members.some((m) => m.username !== me && m.state === 'in') && call.members.some((m) => m.state === 'ringing');
  useEffect(() => { if (!waiting) return; return tone('back'); }, [waiting]);
  useEffect(() => {
    if (!call) { startedAt.current = 0; setSecs(0); return; }
    if (!startedAt.current && Object.values(status).includes('connected')) startedAt.current = Date.now();
    const t = setInterval(() => setSecs(startedAt.current ? Math.round((Date.now() - startedAt.current) / 1000) : 0), 1000);
    return () => clearInterval(t);
  }, [call, status]);

  // ---- actions
  const start = useCallback(async (to: string[]) => {
    if (callRef.current) { toast('You are already in a call.'); return; }
    setBusy(true);
    try {
      await prepare();
      const r = await api<{ call: Call }>('/api/call/start', { method: 'POST', body: { tab: tabId(), to } });
      setCall(r.call); setSmall(false);
    } catch (e) { mic.current?.close(); mic.current = null; toast(e instanceof Error ? e.message : 'Could not start the call.'); }
    finally { setBusy(false); }
  }, [toast]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const h = (e: Event) => { const to = (e as CustomEvent<{ to: string[] }>).detail?.to ?? []; void start(to); }; window.addEventListener('mas-call', h); return () => window.removeEventListener('mas-call', h); }, [start]);
  const answer = async (c: Call) => {
    setBusy(true);
    try {
      await prepare();
      const r = await api<{ call: Call }>('/api/call/join', { method: 'POST', body: { tab: tabId(), room: c.id } });
      setCall(r.call); setRings([]); setSmall(false);
      // I came later: I call the ones already in
      for (const m of r.call.members) if (m.username !== me && m.state === 'in' && m.tab) await offerTo(c.id, m.username, m.tab);
    } catch (e) { mic.current?.close(); mic.current = null; toast(e instanceof Error ? e.message : 'Could not answer.'); }
    finally { setBusy(false); }
  };
  const decline = async (c: Call) => { setRings((r) => r.filter((x) => x.id !== c.id)); await api('/api/call/decline', { method: 'POST', body: { tab: tabId(), room: c.id } }).catch(() => {}); };
  const hangUp = async () => { const c = callRef.current; hangUpLocal(); if (c) await api('/api/call/leave', { method: 'POST', body: { tab: tabId(), room: c.id } }).catch(() => {}); };
  const toggleMute = () => { const on = !muted; if (mic.current) mic.current.muted = on; setMuted(on); };
  const changeNc = async (m: NcMode) => {
    keepNcMode(m); setNc(m);
    if (!mic.current) return;
    const got = await mic.current.setMode(m);
    setNc(got);
    if (got !== m) toast('AI noise cancellation could not start on this PC — Standard is on.');
  };
  const invite = async (u: string) => {
    const c = callRef.current; if (!c) return;
    try { const r = await api<{ call: Call }>('/api/call/invite', { method: 'POST', body: { tab: tabId(), room: c.id, to: [u] } }); setCall(r.call); setAdding(false); }
    catch (e) { toast(e instanceof Error ? e.message : 'Could not add them.'); }
  };
  // closing the tab leaves the call (keepalive carries the last word)
  useEffect(() => {
    const bye = () => {
      const c = callRef.current; const s = getSession(); if (!c || !s) return;
      void fetch(`${API_URL}/api/call/leave`, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-Div': getDiv(), Authorization: `Bearer ${s.token}` }, body: JSON.stringify({ tab: tabId(), room: c.id }) }).catch(() => {});
    };
    window.addEventListener('pagehide', bye);
    return () => window.removeEventListener('pagehide', bye);
  }, []);

  if (typeof document === 'undefined') return null;
  const ring = rings[0];
  const others = call ? call.members.filter((m) => m.username !== me && m.state !== 'declined' && m.state !== 'missed' && m.state !== 'left') : [];
  const anyOn = Object.values(status).includes('connected');
  const allFailed = Object.keys(status).length > 0 && Object.values(status).every((x) => x === 'failed');
  const title = !call ? '' : waiting ? 'Calling…' : anyOn ? `Voice call · ${mmss(secs)}` : allFailed ? 'Could not connect' : 'Connecting…';
  const canAdd = call && call.members.filter((m) => m.state === 'in' || m.state === 'ringing').length < MAX_IN_CALL;
  const addable = people.filter((p) => p.username !== me && !call?.members.some((m) => m.username === p.username && (m.state === 'in' || m.state === 'ringing'))).sort((a, b) => Number(b.online) - Number(a.online));
  const stateOf = (m: Member) => m.state === 'ringing' ? 'Ringing…' : (() => { const st = status[`${m.username}|${m.tab}`]; return st === 'connected' ? 'Connected' : st === 'failed' ? 'Could not connect' : 'Connecting…'; })();

  return createPortal(<>
    {ring && !call && (
      <div className="call-ring" role="alertdialog" aria-label={`Incoming call from ${nameOf(who(ring.by), ring.by)}`}>
        <div className="cr-orb">
          <i /><i /><i />
          <Avatar src={who(ring.by)?.avatar} name={nameOf(who(ring.by), ring.by)} size={96} />
        </div>
        <small className="cr-kind">{ring.members.length > 2 ? `Group voice call · ${ring.members.length} people` : 'Incoming voice call'}</small>
        <b className="cr-name">{nameOf(who(ring.by), ring.by)}</b>
        {ring.members.length > 2 && <span className="cr-with">with {ring.members.filter((m) => m.username !== ring.by && m.username !== me).map((m) => nameOf(who(m.username), m.username)).join(', ')}</span>}
        <div className="cr-acts">
          <button type="button" className="cr-no" onClick={() => { void decline(ring); }} aria-label="Decline"><svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor" aria-hidden><path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .4-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85a1 1 0 0 1-1.4-.02L.29 13.08a1 1 0 0 1 0-1.41C3.34 8.78 7.46 7 12 7s8.66 1.78 11.71 4.67a1 1 0 0 1 0 1.41l-2.49 2.47a1 1 0 0 1-1.4.02 11.4 11.4 0 0 0-2.67-1.85.99.99 0 0 1-.56-.9v-3.1A15 15 0 0 0 12 9z" /></svg><span>Decline</span></button>
          <button type="button" className="cr-yes" disabled={busy} onClick={() => { void answer(ring); }} aria-label="Answer"><svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor" aria-hidden><path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1A17 17 0 0 1 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1z" /></svg><span>Answer</span></button>
        </div>
      </div>
    )}
    {call && (small ? (
      <button type="button" className="call-pill" onClick={() => setSmall(false)} aria-label="Open the call">
        <span className="cp-live" aria-hidden />{title}{muted && ' · muted'}
      </button>
    ) : (
      <section className="call-panel" aria-label="Voice call">
        <header>
          <span className="cp-live" aria-hidden />
          <div><b>{title}</b><small>{others.length > 1 ? `${others.length + 1} people` : nameOf(who(others[0]?.username ?? ''), others[0]?.username ?? '')}{turn === false ? ' · direct' : turn ? ' · relay ready' : ''}</small></div>
          <button type="button" className="cp-min" onClick={() => setSmall(true)} aria-label="Make the call small">–</button>
        </header>
        <ul className="cp-people">
          <li>
            <span className="cp-av" ref={(el) => { if (el) levels.current.set(me, el); }}><Avatar src={who(me)?.avatar} name={nameOf(who(me), me)} size={64} /></span>
            <b>You</b><small>{muted ? '🔇 Muted' : 'Mic on'}</small>
          </li>
          {others.map((m) => (
            <li key={m.username} className={m.state === 'ringing' ? 'ringing' : ''}>
              <span className="cp-av" ref={(el) => { if (el) levels.current.set(m.username, el); }}><Avatar src={who(m.username)?.avatar} name={nameOf(who(m.username), m.username)} size={64} /></span>
              <b>{nameOf(who(m.username), m.username)}</b><small>{stateOf(m)}</small>
            </li>
          ))}
        </ul>
        {adding && (
          <div className="cp-add">
            <small>Add someone ({MAX_IN_CALL} at most)</small>
            <ul>{addable.slice(0, 12).map((p) => <li key={p.username}><button type="button" onClick={() => { void invite(p.username); }}><Avatar src={p.avatar} name={p.display || p.username} size={28} online={p.online} /><span>{p.display || p.username}</span></button></li>)}</ul>
          </div>
        )}
        <div className="cp-nc" role="radiogroup" aria-label="Noise cancellation">
          <span aria-hidden>🎧 Noise</span>
          {(['ai', 'std', 'off'] as NcMode[]).map((m) => (
            <button key={m} type="button" role="radio" aria-checked={nc === m} className={nc === m ? 'on' : ''} title={NC_HINT[m]} onClick={() => { void changeNc(m); }}>{m === 'ai' && <i aria-hidden />}{NC_LABEL[m]}</button>
          ))}
        </div>
        <div className="cp-acts">
          <button type="button" className={`cp-btn${muted ? ' on' : ''}`} onClick={toggleMute} aria-pressed={muted} title={muted ? 'Unmute' : 'Mute'}>
            {muted ? <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden><path d="M3 3l18 18M9 9v3a3 3 0 0 0 5.1 2.1M15 9.3V5a3 3 0 0 0-5.9-.7M19 11a7 7 0 0 1-1.2 3.9M5 11a7 7 0 0 0 11.3 5.5M12 18v3" /></svg>
              : <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden><rect x="9" y="2" width="6" height="12" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></svg>}
            <span>{muted ? 'Unmute' : 'Mute'}</span>
          </button>
          <button type="button" className={`cp-btn${adding ? ' on' : ''}`} disabled={!canAdd} onClick={() => setAdding((a) => !a)} title="Add someone">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden><circle cx="9" cy="8" r="4" /><path d="M2 21c.7-3.6 3.5-6 7-6s6.3 2.4 7 6M19 8v6M16 11h6" /></svg><span>Add</span>
          </button>
          <button type="button" className="cp-btn end" onClick={() => { void hangUp(); }} title="Hang up">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden><path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .4-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85a1 1 0 0 1-1.4-.02L.29 13.08a1 1 0 0 1 0-1.41C3.34 8.78 7.46 7 12 7s8.66 1.78 11.71 4.67a1 1 0 0 1 0 1.41l-2.49 2.47a1 1 0 0 1-1.4.02 11.4 11.4 0 0 0-2.67-1.85.99.99 0 0 1-.56-.9v-3.1A15 15 0 0 0 12 9z" /></svg><span>Hang up</span>
          </button>
        </div>
      </section>
    ))}
  </>, document.body);
}
