import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../lib/i18n';
import { CloseIcon, ShareIcon } from './icons';
import { ShareScene } from './landing/ShareBand';

const KEY = 'reader.whatsnew.share';
export function whatsNewSeen() {
  try { return localStorage.getItem(KEY) === '1'; } catch { return true; }
}
function markSeen() {
  try { localStorage.setItem(KEY, '1'); } catch { /* shown again next time, which is harmless */ }
}

/**
 * Once, for everyone, in the library (never over a document being read): note
 * sharing is here. "Show me" opens the Share page.
 */
export function WhatsNew({ onShow }: { onShow: () => void }) {
  const [open, setOpen] = useState(() => !whatsNewSeen());
  const done = () => { markSeen(); setOpen(false); };
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') done(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [open]);
  if (!open) return null;
  return createPortal(
    <div className="tool-menu" role="dialog" aria-modal="true" aria-labelledby="whatsnew-title">
      <div className="tool-menu-backdrop" onClick={done} />
      <div className="tool-menu-sheet whatsnew">
        <button className="icon-button whatsnew-x" onClick={done} aria-label={t('Close')}><CloseIcon /></button>
        <div className="whatsnew-art"><ShareScene /></div>
        <p className="sb-new"><i>{t('New')}</i>{t('Note sharing')}</p>
        <h2 id="whatsnew-title">{t('Read together, take notes together')}</h2>
        <ul className="whatsnew-list">
          <li><b>{t('Share with a code')}</b>{t('A document, with your notes, or your whole library, as an 8-character code.')}</li>
          <li><b>{t('Notes go by themselves')}</b>{t('What you add and write reaches your friends in a minute, no button to press.')}</li>
          <li><b>{t('Both ways, if you like')}</b>{t('Turn it on and their notes come back to you, and on to everyone.')}</li>
        </ul>
        <div className="whatsnew-actions">
          <button className="button" onClick={() => { done(); onShow(); }}><ShareIcon />{t('Open Sharing')}</button>
          <button className="link" onClick={done}>{t('Later')}</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
