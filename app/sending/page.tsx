'use client';
/** v248: Sending Confirmation — save the planner's confirmation mail with its plant and date; the MAS Plan Portal is notified */
import Shell, { useShell } from '@/components/Shell';
import SendingConf from '@/components/SendingConf';

function Inner() {
  const { user } = useShell();
  return <SendingConf canSave={!!user && user.role !== 'viewer'} />;
}
export default function Page() { return <Shell><Inner /></Shell>; }
