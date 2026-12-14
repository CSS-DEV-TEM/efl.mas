'use client';
/** v265: a user's photo (or initials) with a green dot when they are online */
import { initials } from '@/lib/people';

export default function Avatar({ src, name, size = 36, online, ring }: { src?: string | null; name: string; size?: number; online?: boolean; ring?: boolean }) {
  return (
    <span className={`av${ring ? ' ring' : ''}`} style={{ width: size, height: size, fontSize: Math.round(size * 0.38) }} aria-hidden>
      {src ? <img src={src} alt="" width={size} height={size} /> : <span className="av-in">{initials(name)}</span>}
      {online !== undefined && <i className={`av-dot${online ? ' on' : ''}`} />}
    </span>
  );
}
