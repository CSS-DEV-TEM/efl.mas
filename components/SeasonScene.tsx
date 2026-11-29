'use client';
/**
 * v225: the moving picture of the monthly Sri Lanka theme — lanterns rising at Vesak, petals and leaves falling, oil lamps
 * flickering at Deepavali, elephants walking at the Perahera, snow at Christmas …
 *  - mode "login": the sign-in page background (more and brighter)
 *  - mode "mark":  a faint watermark behind every page (few, very light; it never takes a click)
 * Only CSS animation (transform / opacity); still pictures when the device asks for less motion. Nothing else changes.
 */
import { useMemo } from 'react';
import type { Season } from '@/lib/season';

// the same "random" places every time (no jump between renders)
const rnd = (i: number, k: number) => { const x = Math.sin(i * 12.9898 + k * 78.233) * 43758.5453; return x - Math.floor(x); };

export default function SeasonScene({ season, mode }: { season: Season; mode: 'login' | 'mark' }) {
  const n = mode === 'login' ? (season.motion === 'walk' ? 7 : 22) : (season.motion === 'walk' ? 4 : 11);
  const items = useMemo(() => Array.from({ length: n }, (_, i) => {
    const r1 = rnd(i, 1), r2 = rnd(i, 2), r3 = rnd(i, 3), r4 = rnd(i, 4);
    const walk = season.motion === 'walk', glow = season.motion === 'glow';
    return {
      ch: season.motifs[i % season.motifs.length],
      style: {
        left: walk ? undefined : `${(i / n) * 100 + r1 * (100 / n) - 2}%`,
        top: glow ? `${8 + r2 * 80}%` : walk ? `${(mode === 'login' ? 70 : 78) + r2 * 16}%` : undefined,
        fontSize: `${Math.round((mode === 'login' ? 22 : 26) + r3 * (mode === 'login' ? 26 : 30))}px`,
        animationDuration: `${(walk ? 38 : glow ? 3.2 : 14) + r4 * (walk ? 20 : glow ? 3 : 12)}s`,
        animationDelay: `${-(r2 * (walk ? 50 : glow ? 6 : 26)).toFixed(2)}s`,
        ['--sway' as string]: `${Math.round(18 + r1 * 40) * (i % 2 ? 1 : -1)}px`,
        ['--spin' as string]: `${Math.round(r3 * 300 - 150)}deg`,
      } as React.CSSProperties,
    };
  }), [season, mode, n]);
  return (
    <div className={`season-scene scene-${mode} m-${season.motion}`} data-scene={season.id} aria-hidden>
      {items.map((x, i) => <span key={i} style={x.style}>{x.ch}</span>)}
    </div>
  );
}
