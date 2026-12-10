import { useEffect, useRef, useState } from 'react';
import { t } from '../lib/i18n';
import { fastOn, fastTipSeen, markFastTipSeen, weakDevice } from '../lib/fastMode';
import { toast } from './glass/dialogs';

/** Shown once, in the library: there is a fast mode now. "Show me" goes to its switch; the cross puts the note away. */
export function FastTip({ onShow }: { onShow: () => void }) {
  const [open] = useState(() => !fastTipSeen() && !fastOn());
  const show = useRef(onShow);
  useEffect(() => { show.current = onShow; }, [onShow]);
  // A glass toast, once: "Show me" goes to the switch; swiping it away puts the note away too.
  useEffect(() => {
    if (!open) return;
    toast({
      id: 'leafpage-fast-tip',
      title: t('New: Fast mode'),
      description: weakDevice() ? t('Recommended for this device: it turns off animations and blur so everything runs smoother.') : t('If the app feels slow on your device, it turns off animations and blur.'),
      duration: Infinity,
      action: { label: t('Show me'), onAction: () => { markFastTipSeen(); show.current(); } },
      onDismiss: () => markFastTipSeen(),
    });
  }, [open]);
  return null;
}
