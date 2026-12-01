import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { count, t } from '../lib/i18n';
import {
  checkFollows, cleanCode, libraryProgress, fetchShare, follow, getFollows, libraryState, onShareChange, publishLibrary, receive, refreshLibrary,
  rotateLibraryCode, setBothWays, shareDocs, showCode, sizeText, stopLibrary, unfollow, withPageNotes, LIBRARY_LIMIT,
  type Follow, type Manifest, type Progress,
} from '../lib/share';
import { ShareError } from '../lib/share';
import { useSyncStatus } from '../lib/sync/useSync';
import type { DocMeta } from '../lib/types';
import { BookLoader } from './BookLoader';
import { CheckIcon, CloseIcon, CodeIcon, CopyIcon, ShareIcon, SyncIcon } from './icons';
import { GoogleButton } from './SyncControl';

const size = sizeText;
const percent = (p: Progress | null) => (p && p.total ? Math.min(100, Math.round((p.done / p.total) * 100)) : 0);
const message = (err: unknown) => (err instanceof Error ? err.message : t('Something went wrong. Try again.'));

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

function Busy({ text, progress }: { text: string; progress: Progress | null }) {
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

function SignInFirst({ why }: { why: string }) {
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

function useShareState() {
  const [, bump] = useState(0);
  useEffect(() => onShareChange(() => bump((n) => n + 1)), []);
  return { lib: libraryState(), follows: getFollows(), sending: libraryProgress() };
}

const ago = (time: number) => {
  const m = Math.round((Date.now() - time) / 60_000);
  if (m < 1) return t('just now');
  if (m < 60) return t('{n} min ago', { n: m });
  const h = Math.round(m / 60);
  if (h < 24) return t('{n} h ago', { n: h });
  return t('{n} days ago', { n: Math.round(h / 24) });
};

/** Sharing the whole library, the libraries followed, and entering a code. */
export function ShareCenter({ onClose, onEnterCode }: { onClose: () => void; onEnterCode: () => void }) {
  const sync = useSyncStatus();
  const { lib, follows, sending } = useShareState();
  const [busy, setBusy] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [looked, setLooked] = useState(false);
  const signedIn = sync.available && sync.connected;

  // Another device may have started or stopped sharing.
  useEffect(() => {
    if (!signedIn) return;
    void refreshLibrary().catch(() => undefined).finally(() => setLooked(true));
  }, [signedIn]);

  const run = async (label: string, job: () => Promise<unknown>) => {
    setError(null);
    setProgress(null);
    setBusy(label);
    try {
      await job();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(null);
    }
  };
  /** Sending runs behind the page: the code shows at once and the window can be closed. */
  const sendLibrary = () => {
    setError(null);
    if (!lib?.code) setStarting(true);
    void publishLibrary()
      .catch((err) => { if (!(err instanceof ShareError && err.code === 'stopped')) setError(message(err)); })
      .finally(() => setStarting(false));
  };
  const on = Boolean(lib?.code);
  const toggle = () => {
    if (on) {
      if (!window.confirm(t('Stop sharing your library? The code stops working and the copies on our server are deleted. People who followed keep what they already have.'))) return;
      void run(t('Stopping…'), stopLibrary);
    } else {
      sendLibrary();
    }
  };

  return (
    <Modal title={t('Share')} sub={t('Codes for documents and libraries')} onClose={onClose} label={t('Share')}>
      {busy ? <Busy text={busy} progress={progress} /> : (
        <div className="share-center">
          <button className="download-option" onClick={onEnterCode}>
            <span className="download-icon"><CodeIcon /></span>
            <span>
              <strong>{t('Enter a code')}</strong>
              <small>{t('Add a document, or follow a library, someone shared with you')}</small>
            </span>
          </button>

          <section className="share-block" aria-label={t('Share my library')}>
            {!signedIn ? (
              <SignInFirst why={t('Sign in with Google to share your library with friends.')} />
            ) : (
              <>
                <button className="me-row share-switch" role="switch" aria-checked={on || starting} disabled={!looked || (starting && !on)} onClick={toggle}>
                  <span className="me-row-text">
                    <span className="me-row-title">{t('Share my library')}</span>
                    <span className="me-row-sub">{t('Friends with the code get what you add and write, as you go')}</span>
                  </span>
                  <span className={`switch${on || starting ? ' on' : ''}`} aria-hidden="true" />
                </button>
                {starting && !on && <Busy text={t('Making your code…')} progress={null} />}
                {on && lib?.code && (
                  <>
                    <CodeCard
                      code={lib.code}
                      note={[
                        count(lib.items.filter((i) => !i.attached).length, 'document', 'documents'),
                        lib.size !== undefined ? t('{used} of {max}', { used: size(lib.size), max: size(LIBRARY_LIMIT) }) : '',
                        lib.updated ? t('sent {when}', { when: ago(lib.updated) }) : '',
                      ].filter(Boolean).join(' · ')}
                    />
                    {sending && sending.total > 0 && (
                      <div className="share-sending" role="status">
                        <p><b>{t('Sending: {done} of {total}', { done: sending.done, total: count(sending.total, 'document', 'documents') })}</b></p>
                        <div className="share-bar" aria-hidden="true"><i style={{ width: `${Math.round((sending.done / sending.total) * 100)}%` }} /></div>
                        <p>{t('You can close this; sending carries on while Leafpage is open. Friends get each document as it arrives.')}</p>
                        {sending.failed > 0 && <p className="share-warn">{t('{what} could not be sent; they will be tried again.', { what: count(sending.failed, 'document', 'documents') })}</p>}
                      </div>
                    )}
                    <button className="me-row share-switch" role="switch" aria-checked={Boolean(lib.collab)} onClick={() => void run(t('Saving…'), () => setBothWays(!lib.collab))}>
                      <span className="me-row-text">
                        <span className="me-row-title">{t('Both ways')}</span>
                        <span className="me-row-sub">{t('Notes that people with the code write on these documents come to you too, and from you to everyone')}</span>
                      </span>
                      <span className={`switch${lib.collab ? ' on' : ''}`} aria-hidden="true" />
                    </button>
                    {Boolean(lib.skipped) && <p className="share-warn">{t('{what} did not fit in {max} and are not shared.', { what: count(lib.skipped!, 'document', 'documents'), max: size(LIBRARY_LIMIT) })}</p>}
                    <div className="share-links">
                      <button disabled={Boolean(sending)} onClick={sendLibrary}><SyncIcon />{t('Send now')}</button>
                      <button onClick={() => {
                        if (window.confirm(t('Make a new code? The old one stops working; people who followed it will need the new one.'))) void run(t('Making a new code…'), rotateLibraryCode);
                      }}>{t('New code')}</button>
                      <button className="danger" onClick={toggle}>{t('Stop sharing')}</button>
                    </div>
                    <p className="share-small">{t('Documents kept only on this device are not shared. A copy of what you share is kept on our server while sharing is on.')}</p>
                  </>
                )}
              </>
            )}
          </section>

          {follows.length > 0 && (
            <section className="share-block" aria-label={t('Libraries you follow')}>
              <h3 className="tool-label">{t('Libraries you follow')}</h3>
              <ul className="share-follows">
                {follows.map((f: Follow) => (
                  <li key={f.code}>
                    <span>
                      <b>{f.by ?? showCode(f.code)}</b>
                      <small>{f.ended ? t('This code no longer works') : f.checkedAt ? t('Checked {when}', { when: ago(f.checkedAt) }) : showCode(f.code)}</small>
                      {!f.ended && f.collab && <small className="share-both">{t('Both ways: your notes on their documents go to them too')}</small>}
                    </span>
                    <button className="chip-button" onClick={() => {
                      if (window.confirm(t('Stop following? What you already have stays in your library.'))) unfollow(f.code);
                    }}>{t('Unfollow')}</button>
                  </li>
                ))}
              </ul>
              {follows.some((f) => !f.ended) && (
                <div className="share-links">
                  <button onClick={() => void run(t('Looking for anything new…'), checkFollows)}><SyncIcon />{t('Look for new things now')}</button>
                </div>
              )}
            </section>
          )}
          {error && <p className="tool-error" role="alert">{error}</p>}
        </div>
      )}
    </Modal>
  );
}

