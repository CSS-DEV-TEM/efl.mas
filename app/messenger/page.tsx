'use client';
/** v272: the desktop Messenger app was removed — an old link or app window lands on the system's home page */
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

export default function MessengerGone() {
  const router = useRouter();
  useEffect(() => { router.replace('/'); }, [router]);
  return null;
}
