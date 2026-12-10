// A question that must be answered (Liquid Glass alert dialog) and Leafpage's toasts, asked from code.
// GlassHost is mounted once in main.tsx; glassConfirm() replaces window.confirm, and Leafpage's toasts
// go through toast() from the kit.
import { useState, useSyncExternalStore } from 'react';
import {
  createConfirm,
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogTitle,
} from '@/components/liquid-glass/glass-dialog';
import { GlassToaster } from '@/components/liquid-glass/glass-toast';
import { t } from '../../lib/i18n';

export { toast } from '@/components/liquid-glass/glass-toast';

type Question = { title: string; message?: string; confirm: string; destructive: boolean };

const ask = createConfirm();
let current: Question = { title: '', confirm: '', destructive: false };
const listeners = new Set<() => void>();
let queue: Promise<unknown> = Promise.resolve();

/**
 * Asks before something that can't be taken back. The question's first sentence (up to its first
 * "?") is the title, the rest the message under it. Resolves true only for the answer that agrees.
 * Questions asked while one is open wait their turn.
 */
export function glassConfirm(question: string, options: { confirm: string; destructive?: boolean }): Promise<boolean> {
  const cut = question.indexOf('?');
  const title = cut >= 0 ? question.slice(0, cut + 1) : question;
  const message = cut >= 0 ? question.slice(cut + 1).trim() || undefined : undefined;
  const answer = queue.then(() => {
    current = { title, message, confirm: options.confirm, destructive: options.destructive ?? false };
    listeners.forEach((l) => l());
    return ask();
  });
  queue = answer.catch(() => false);
  return answer.then(Boolean, () => false);
}

function useQuestion() {
  return useSyncExternalStore(
    (change) => { listeners.add(change); return () => { listeners.delete(change); }; },
    () => current,
    () => current,
  );
}

/** The confirm dialog and the toaster, once for the whole app. */
export function GlassHost() {
  const q = useQuestion();
  const [labels] = useState(() => ({ less: t('Show less'), clear: t('Clear') }));
  return (
    <>
      <GlassDialog alert controller={ask.controller}>
        <GlassDialogContent>
          <GlassDialogTitle>{q.title}</GlassDialogTitle>
          {q.message && <GlassDialogDescription>{q.message}</GlassDialogDescription>}
          <GlassDialogFooter>
            <GlassDialogClose>{t('Cancel')}</GlassDialogClose>
            <GlassDialogClose variant={q.destructive ? 'destructive' : 'solid'} value="confirm">
              {q.confirm}
            </GlassDialogClose>
          </GlassDialogFooter>
        </GlassDialogContent>
      </GlassDialog>
      <GlassToaster aria-label={t('Notifications')} side="bottom" align="center" labels={labels} />
    </>
  );
}
