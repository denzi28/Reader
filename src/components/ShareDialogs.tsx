import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { count, t } from '../lib/i18n';
import {
  cleanCode, fetchShare, follow, getFollows, receive, shareDocs, showCode, sizeText, withPageNotes,
  type Manifest, type Progress,
} from '../lib/share';
import { useSyncStatus } from '../lib/sync/useSync';
import type { DocMeta } from '../lib/types';
import { BookLoader } from './BookLoader';
import { CheckIcon, CloseIcon, CopyIcon, ShareIcon } from './icons';
import { GoogleButton } from './SyncControl';

const size = sizeText;
const percent = (p: Progress | null) => (p && p.total ? Math.min(100, Math.round((p.done / p.total) * 100)) : 0);
export const message = (err: unknown) => (err instanceof Error ? err.message : t('Something went wrong. Try again.'));

/** The web address that opens a code in the app. */
const linkFor = (code: string) => `${location.origin}/?code=${code}`;

/** Always closable: whatever is being sent or brought in carries on behind it. */
function Modal({ title, sub, onClose, children, label }: { title: string; sub?: string; onClose: () => void; children: React.ReactNode; label: string }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  return createPortal(
    <div className="tool-menu" role="dialog" aria-modal="true" aria-label={label}>
      <div className="tool-menu-backdrop" onClick={onClose} />
      <div className="tool-menu-sheet newnote share-sheet">
        <header className="tool-menu-head">
          <span className="tool-menu-spark"><ShareIcon /></span>
          <div>
            <h2>{title}</h2>
            {sub && <p>{sub}</p>}
          </div>
          <button className="icon-button" onClick={onClose} aria-label={t('Close')}><CloseIcon /></button>
        </header>
        {children}
      </div>
    </div>,
    document.body,
  );
}

export function Busy({ text, progress }: { text: string; progress: Progress | null }) {
  return (
    <div className="download-busy" role="status">
      <BookLoader size={34} label={text} />
      <p>{text}</p>
      {progress && progress.total > 1 && <div className="share-bar" aria-hidden="true"><i style={{ width: `${percent(progress)}%` }} /></div>}
    </div>
  );
}

/** A code, big, with copy and share. */
export function CodeCard({ code, note }: { code: string; note?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(showCode(code));
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch { /* not allowed here; the code is on screen */ }
  };
  const canShare = typeof navigator.share === 'function';
  const send = () => void navigator.share({
    title: 'Leafpage',
    text: t('Open this in Leafpage with the code {code}', { code: showCode(code) }),
    url: linkFor(code),
  }).catch(() => undefined);
  return (
    <div className="share-code">
      <output className="share-code-text" aria-label={t('Code {code}', { code: showCode(code) })}>{showCode(code)}</output>
      {note && <p className="share-code-note">{note}</p>}
      <div className="share-code-actions">
        <button className="chip-button" onClick={() => void copy()}>{copied ? <CheckIcon /> : <CopyIcon />}{copied ? t('Copied') : t('Copy')}</button>
        {canShare && <button className="chip-button chip-primary" onClick={send}><ShareIcon />{t('Send')}</button>}
      </div>
    </div>
  );
}

export function SignInFirst({ why }: { why: string }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="share-signin">
      <p>{why}</p>
      <GoogleButton onError={setError} />
      {error && <p className="tool-error" role="alert">{error}</p>}
    </div>
  );
}

/** Makes a code for one document (and, if wanted, the notes on it). */
export function ShareDocDialog({ doc, onClose }: { doc: DocMeta; onClose: () => void }) {
  const sync = useSyncStatus();
  const [docs, setDocs] = useState<DocMeta[] | null>(null);
  const [notes, setNotes] = useState(true);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { void withPageNotes(doc).then(setDocs); }, [doc]);
  const pageNotes = (docs?.length ?? 1) - 1;
  const go = async () => {
    setBusy(true);
    setError(null);
    setProgress(null);
    try {
      const res = await shareDocs(docs ?? [doc], notes, setProgress);
      setCode(res.code);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };
  const signedIn = sync.available && sync.connected;
  return (
    <Modal title={t('Share with a code')} sub={doc.name} onClose={onClose} label={t('Share {name} with a code', { name: doc.name })}>
      {!signedIn ? (
        <SignInFirst why={t('Sign in with Google to make a code. Whoever has the code can add this document to their own library.')} />
      ) : busy ? (
        <Busy text={t('Sending it…')} progress={progress} />
      ) : code ? (
        <CodeCard code={code} note={t('Works for 7 days. Whoever enters it gets their own copy.')} />
      ) : (
        <>
          <p className="share-lead">{t('Anyone you give the code to can add this document to their own library. Their changes stay theirs.')}</p>
          {doc.kind !== 'note' && (
            <button className="me-row share-switch" role="switch" aria-checked={notes} onClick={() => setNotes((v) => !v)}>
              <span className="me-row-text">
                <span className="me-row-title">{t('Send my notes and marks too')}</span>
                <span className="me-row-sub">{pageNotes > 0 ? t('Pen, highlights, typed notes and {notes}', { notes: count(pageNotes, 'page note', 'page notes') }) : t('Pen, highlights and typed notes')}</span>
              </span>
              <span className={`switch${notes ? ' on' : ''}`} aria-hidden="true" />
            </button>
          )}
          <button className="button newnote-go" disabled={!docs} onClick={() => void go()}>{t('Make a code')}</button>
        </>
      )}
      {error && <p className="tool-error" role="alert">{error}</p>}
    </Modal>
  );
}

/** Enter a code: see what it holds, then take it (or follow a library). */
export function ReceiveDialog({ initial, onClose, onOpen }: { initial?: string; onClose: () => void; onOpen?: (id: string) => void }) {
  const [text, setText] = useState(initial ? showCode(initial) : '');
  const [share, setShare] = useState<Manifest | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ added: number; updated: number; ids: string[] } | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const code = cleanCode(text);
  const following = share ? getFollows().some((f) => f.code === share.code) : false;

  const look = async (c = code) => {
    if (!c) return;
    setError(null);
    setBusy(t('Looking it up…'));
    try {
      setShare(await fetchShare(c));
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(null);
    }
  };
  useEffect(() => {
    if (initial && cleanCode(initial)) void look(cleanCode(initial)!);
    else field.current?.focus();
    // Only once, for the code it was opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const take = async () => {
    if (!share) return;
    setError(null);
    setProgress(null);
    setBusy(share.kind === 'lib' ? t('Bringing in the library…') : t('Adding it…'));
    try {
      setDone(share.kind === 'lib' ? await follow(share, setProgress) : await receive(share, { onProgress: setProgress }));
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(null);
    }
  };

  // Documents first; the notes made for their pages ride along.
  const main = share?.items.filter((i) => !i.attached) ?? [];
  const pageNotes = (share?.items.length ?? 0) - main.length;
  const total = share?.items.reduce((n, i) => n + i.size + (i.inkSize ?? 0), 0) ?? 0;
  const days = share?.expires ? Math.max(1, Math.ceil((share.expires - Date.now()) / 86_400_000)) : 0;
  const single = done && share && main.length === 1 ? main[0].id : null;

  return (
    <Modal title={t('Enter a code')} sub={t('A document or a library someone shared with you')} onClose={onClose} label={t('Enter a code')}>
      {busy ? (
        <Busy text={busy} progress={progress} />
      ) : done && share ? (
        <div className="share-done" role="status">
          <span className="share-done-mark"><CheckIcon /></span>
          <p>
            {share.kind === 'lib'
              ? done.added || done.updated
                ? t('You follow {name}. New documents and notes arrive by themselves.', { name: share.by ?? t('this library') })
                : t('You follow {name}. Nothing has arrived yet; the library may still be on its way. Documents will appear by themselves as they come.', { name: share.by ?? t('this library') })
              : done.added
                ? t('Added to your library: {what}.', { what: count(done.added, 'document', 'documents') })
                : t('You already had it; the notes were brought in.')}
          </p>
          <div className="share-code-actions">
            {single && onOpen && <button className="chip-button chip-primary" onClick={() => { onClose(); onOpen(single); }}>{t('Open')}</button>}
            <button className="chip-button" onClick={onClose}>{t('Done')}</button>
          </div>
        </div>
      ) : share ? (
        <div className="share-preview">
          <p className="share-from">
            <b>{share.kind === 'lib' ? t('Library') : t('Shared document')}</b>
            {share.by ? t('from {name}', { name: share.by }) : null}
          </p>
          <ul className="share-items">
            {main.slice(0, 6).map((i) => <li key={i.id}>{i.name}{i.ink ? <em>{t('with notes')}</em> : null}</li>)}
            {main.length > 6 && <li className="share-more">{t('and {n} more', { n: main.length - 6 })}</li>}
            {main.length === 0 && <li className="share-more">{t('Nothing in it yet')}</li>}
          </ul>
          <p className="share-facts">
            {[count(main.length, 'document', 'documents'), pageNotes ? count(pageNotes, 'page note', 'page notes') : '', size(total), days ? t('works {n} more days', { n: days }) : '']
              .filter(Boolean).join(' · ')}
          </p>
          {share.kind === 'lib' && <p className="share-lead">{t('Following brings in everything now, and later what they add or write. What you change in your copies stays yours.')}</p>}
          <button className="button newnote-go" onClick={() => void take()}>
            {share.kind === 'lib' ? (following ? t('Bring in what is new') : t('Follow this library')) : t('Add to my library')}
          </button>
          <button className="share-back" onClick={() => { setShare(null); setText(''); }}>{t('Another code')}</button>
        </div>
      ) : (
        <form className="share-enter" onSubmit={(e) => { e.preventDefault(); void look(); }}>
          <label className="tool-field">
            <span>{t('Code')}</span>
            <input
              ref={field}
              className="share-input"
              value={text}
              inputMode="text"
              autoCapitalize="characters"
              autoComplete="off"
              spellCheck={false}
              placeholder="ABCD-2345"
              maxLength={12}
              onChange={(e) => {
                const raw = e.target.value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 8);
                setText(raw.length > 4 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw);
              }}
            />
          </label>
          <button className="button newnote-go" type="submit" disabled={!code}>{t('Look')}</button>
        </form>
      )}
      {error && <p className="tool-error" role="alert">{error}</p>}
    </Modal>
  );
}
