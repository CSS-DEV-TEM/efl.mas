'use client';
/**
 * v268 · Noise cancellation for voice calls. The microphone goes through a chain on this PC before it is sent:
 *   mic (the browser's echo cancel + noise suppression) → high-pass 85 Hz (fan / AC rumble out) → RNNoise (AI: keeps the
 *   voice, takes out machines, keyboards, talk in the background) → the call.
 * Three settings: 'ai' (all of it, the default), 'std' (the browser's own suppression only), 'off' (echo cancel only).
 * RNNoise runs as an AudioWorklet with WebAssembly from /nc/ (vendored, MIT / BSD-3) — nothing leaves the PC.
 * If the AI part cannot start on a PC (an old browser), the call carries on with 'std'.
 */
export type NcMode = 'ai' | 'std' | 'off';
const KEY = 'mas-call-nc';
export const NC_LABEL: Record<NcMode, string> = { ai: 'AI', std: 'Standard', off: 'Off' };
export const NC_HINT: Record<NcMode, string> = {
  ai: 'AI noise cancellation — keeps your voice, removes machines, fans, keyboards and talk around you',
  std: "The browser's own noise suppression — lighter",
  off: 'No noise suppression (echo cancel stays on)',
};
export function ncMode(): NcMode { try { const v = localStorage.getItem(KEY); return v === 'std' || v === 'off' ? v : 'ai'; } catch { return 'ai'; } }
export function keepNcMode(m: NcMode) { try { localStorage.setItem(KEY, m); } catch { /* private */ } }

const RN_ID = '@sapphi-red/web-noise-suppressor/rnnoise';
let wasm: Promise<ArrayBuffer> | null = null;
const simd = () => { try { return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11])); } catch { return false; } };
function rnWasm() {
  if (!wasm) wasm = fetch(simd() ? '/nc/rnnoise_simd.wasm' : '/nc/rnnoise.wasm').then((r) => { if (!r.ok) throw new Error(`wasm ${r.status}`); return r.arrayBuffer(); }).catch((e) => { wasm = null; throw e; });
  return wasm;
}

export class MicChain {
  mode: NcMode = 'ai';
  raw!: MediaStream;
  out!: MediaStream;
  private ctx!: AudioContext;
  private src!: MediaStreamAudioSourceNode;
  private hp!: BiquadFilterNode;
  private rn: AudioWorkletNode | null = null;
  private dest!: MediaStreamAudioDestinationNode;
  private workletReady = false;

  /** open the microphone with this setting; the stream to send is .out */
  static async open(mode: NcMode): Promise<MicChain> {
    const c = new MicChain();
    c.raw = await navigator.mediaDevices.getUserMedia({ audio: MicChain.constraints(mode), video: false });
    try {
      c.ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      if (c.ctx.state === 'suspended') await c.ctx.resume().catch(() => {});
      c.src = c.ctx.createMediaStreamSource(c.raw);
      c.hp = c.ctx.createBiquadFilter(); c.hp.type = 'highpass'; c.hp.frequency.value = 85; c.hp.Q.value = 0.7;
      c.dest = c.ctx.createMediaStreamDestination();
      c.src.connect(c.hp);
      c.out = c.dest.stream;
      await c.setMode(mode);
    } catch {
      // no Web Audio here: send the microphone as it is (the browser's suppression still works)
      c.out = c.raw; c.mode = mode === 'ai' ? 'std' : mode;
    }
    return c;
  }
  private static constraints(mode: NcMode): MediaTrackConstraints {
    return { echoCancellation: true, autoGainControl: true, noiseSuppression: mode !== 'off', channelCount: 1, ...(mode === 'ai' ? { voiceIsolation: true } : {}) } as MediaTrackConstraints;
  }
  /** change the setting during a call — the track sent stays the same, so the others notice nothing */
  async setMode(mode: NcMode): Promise<NcMode> {
    if (!this.ctx) { this.mode = mode === 'ai' ? 'std' : mode; return this.mode; }
    let want = mode;
    if (want === 'ai' && !this.rn) {
      try {
        const bin = await rnWasm();
        if (!this.workletReady) { await this.ctx.audioWorklet.addModule('/nc/rnnoise-worklet.js'); this.workletReady = true; }
        this.rn = new AudioWorkletNode(this.ctx, RN_ID, { processorOptions: { maxChannels: 2, wasmBinary: bin } });
      } catch { want = 'std'; }
    }
    try { this.hp.disconnect(); } catch { /* not joined */ }
    try { this.rn?.disconnect(); } catch { /* not joined */ }
    if (want === 'ai' && this.rn) { this.hp.connect(this.rn); this.rn.connect(this.dest); }
    else this.hp.connect(this.dest);
    // the browser's own suppression on / off (best effort — some browsers keep it as it was opened)
    const t = this.raw.getAudioTracks()[0];
    if (t) await t.applyConstraints(MicChain.constraints(want)).catch(() => {});
    this.mode = want;
    return want;
  }
  set muted(on: boolean) { this.out.getAudioTracks().forEach((t) => { t.enabled = !on; }); this.raw.getAudioTracks().forEach((t) => { t.enabled = !on; }); }
  close() {
    this.raw?.getTracks().forEach((t) => t.stop());
    if (this.out !== this.raw) this.out?.getTracks().forEach((t) => t.stop());
    try { this.rn?.port.postMessage('destroy'); } catch { /* gone */ }
    void this.ctx?.close().catch(() => {});
  }
}
