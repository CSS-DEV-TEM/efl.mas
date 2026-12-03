'use client';
/**
 * v243: Simple / Advanced view (this browser). Simple (the default) shows the main work only — the figures, buttons and
 * pages used every day; Advanced shows everything as before. Only what is shown changes: every part stays mounted
 * (hidden with CSS: html[data-ui="simple"] .adv-only), so no logic, calculation or data changes with the view.
 */
import { useEffect, useState } from 'react';

export type UiMode = 'simple' | 'advanced';
const KEY = 'mas-ui-mode';
export function getUiMode(): UiMode { try { return localStorage.getItem(KEY) === 'advanced' ? 'advanced' : 'simple'; } catch { return 'simple'; } }
export function setUiMode(m: UiMode) {
  try { localStorage.setItem(KEY, m); } catch { /* the view still changes for this page */ }
  try { document.documentElement.setAttribute('data-ui', m); } catch { /* */ }
  try { window.dispatchEvent(new CustomEvent('mas-ui', { detail: m })); } catch { /* */ }
}
export function useUiMode(): [UiMode, (m: UiMode) => void] {
  const [m, setM] = useState<UiMode>('simple');
  useEffect(() => {
    const now = getUiMode(); setM(now);
    try { document.documentElement.setAttribute('data-ui', now); } catch { /* */ }
    const on = (e: Event) => setM((e as CustomEvent<UiMode>).detail);
    const st = (e: StorageEvent) => { if (e.key === KEY) { const v = getUiMode(); setM(v); document.documentElement.setAttribute('data-ui', v); } };
    window.addEventListener('mas-ui', on); window.addEventListener('storage', st);
    return () => { window.removeEventListener('mas-ui', on); window.removeEventListener('storage', st); };
  }, []);
  return [m, setUiMode];
}

/** the switch: Simple | Advanced */
export function UiModeSwitch({ compact }: { compact?: boolean }) {
  const [m, set] = useUiMode();
  return (
    <div className={`seg sm ui-mode${compact ? ' compact' : ''}`} role="radiogroup" aria-label="View" title="Simple: the main work only · Advanced: every figure, tool and page">
      {(['simple', 'advanced'] as UiMode[]).map((k) => (
        <button key={k} type="button" role="radio" aria-checked={m === k} className={m === k ? 'on' : ''} onClick={() => set(k)}>{k === 'simple' ? 'Simple' : 'Advanced'}</button>
      ))}
    </div>
  );
}
