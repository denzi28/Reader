import { useEffect, useState } from 'react';
import { count, t } from '../lib/i18n';
import {
  checkFollows, clearUnseen, getFollows, libraryProgress, libraryState, markShareSeen, myCodes, onShareChange, publishLibrary,
  refreshLibrary, rotateLibraryCode, setBothWays, shareLog, ShareError, showCode, sizeText, stopLibrary, unfollow, LIBRARY_LIMIT,
  type Follow, type ShareEvent,
} from '../lib/share';
import { useSyncStatus } from '../lib/sync/useSync';
import type { DocMeta } from '../lib/types';
import { Cover } from './Cover';
import { Busy, CodeCard, message, SignInFirst } from './ShareDialogs';
import { CodeIcon, ShareIcon, SyncIcon } from './icons';
import { GlassSwitchRow } from './glass';
import { glassConfirm } from './glass/dialogs';

/** Re-renders when anything about sharing changes. */
export function useShareState() {
  const [, bump] = useState(0);
  useEffect(() => onShareChange(() => bump((n) => n + 1)), []);
  return { lib: libraryState(), follows: getFollows(), sending: libraryProgress(), log: shareLog(), codes: myCodes() };
}

const ago = (time: number) => {
  const m = Math.round((Date.now() - time) / 60_000);
  if (m < 1) return t('just now');
  if (m < 60) return t('{n} min ago', { n: m });
  const h = Math.round(m / 60);
  if (h < 24) return t('{n} h ago', { n: h });
  return t('{n} days ago', { n: Math.round(h / 24) });
};

const TONES = ['#2f7f86', '#7b3fa0', '#b3561e', '#2e6b3a', '#25489b', '#a0306b'];
/** A round mark with someone's first letter, in a colour that stays theirs. */
function Avatar({ name, me }: { name?: string; me?: boolean }) {
  const n = name ?? '?';
  let h = 0;
  for (const c of n) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return <span className="hub-av" style={{ background: me ? 'var(--accent)' : TONES[h % TONES.length] }} aria-hidden="true">{n.slice(0, 1).toUpperCase()}</span>;
}

/** "“Biology”", "“Biology” and 2 more". */
const what = (docs: string[]) => (docs.length ? (docs.length > 1 ? t('“{name}” and {n} more', { name: docs[0], n: docs.length - 1 }) : `“${docs[0]}”`) : t('a document'));

function eventText(e: ShareEvent) {
  const who = e.who ?? t('A friend');
  switch (e.kind) {
    case 'added': return t('{who} added {what}', { who, what: what(e.docs) });
    case 'notes': return t('{who} wrote on {what}', { who, what: what(e.docs) });
    case 'sentBack': return t('Your notes on {what} went to {who}', { who, what: what(e.docs) });
    case 'tookIn': return t('{who} sent notes on {what}', { who, what: what(e.docs) });
    case 'followed': return t('You follow {who} now', { who });
  }
}

/**
 * The Share page: entering a code, sharing the library (and both ways), the
 * document codes made here, the libraries followed and what happened lately.
 */
export function SharePage({ phone, docs, onEnterCode, onOpenFolder }: {
  phone: boolean;
  docs: DocMeta[];
  onEnterCode: () => void;
  onOpenFolder: (folder: string) => void;
}) {
  const sync = useSyncStatus();
  const { lib, follows, sending, log, codes } = useShareState();
  const [busy, setBusy] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [looked, setLooked] = useState(false);
  const signedIn = sync.available && sync.connected;

  // Looking here clears the dot on the tab; and another device may have started or stopped sharing.
  useEffect(() => { markShareSeen(); }, [log.length]);
  useEffect(() => {
    if (!signedIn) return;
    void refreshLibrary().catch(() => undefined).finally(() => setLooked(true));
  }, [signedIn]);

  const run = async (label: string, job: () => Promise<unknown>) => {
    setError(null);
    setBusy(label);
    try {
      await job();
    } catch (err) {
      if (!(err instanceof ShareError && err.code === 'stopped')) setError(message(err));
    } finally {
      setBusy(null);
    }
  };
  const sendLibrary = () => {
    setError(null);
    if (!lib?.code) setStarting(true);
    void publishLibrary()
      .catch((err) => { if (!(err instanceof ShareError && err.code === 'stopped')) setError(message(err)); })
      .finally(() => setStarting(false));
  };
  const on = Boolean(lib?.code);
  const toggle = async () => {
    if (on) {
      if (!(await glassConfirm(t('Stop sharing your library? The code stops working and the copies on our server are deleted. People who followed keep what they already have.'), { confirm: t('Stop sharing'), destructive: true }))) return;
      void run(t('Stopping…'), stopLibrary);
    } else sendLibrary();
  };

  const mine = (
    <section className="hub-card" aria-label={t('My library')}>
      <h3 className="hub-label">{t('My library')}</h3>
      {!signedIn ? (
        <SignInFirst why={t('Sign in with Google to share your library with friends.')} />
      ) : busy ? <Busy text={busy} progress={null} /> : (
        <>
          <GlassSwitchRow className="share-switch" title={t('Share my library')} sub={t('Friends with the code get what you add and write, as you go')}
            checked={on || starting} disabled={!looked || (starting && !on)}
            onChange={(next) => { if (next !== (on || starting)) void toggle(); }} />
          {starting && !on && <Busy text={t('Making your code…')} progress={null} />}
          {on && lib?.code && (
            <>
              <CodeCard
                code={lib.code}
                note={[
                  count(lib.items.filter((i) => !i.attached).length, 'document', 'documents'),
                  lib.size !== undefined ? t('{used} of {max}', { used: sizeText(lib.size), max: sizeText(LIBRARY_LIMIT) }) : '',
                  lib.followers ? count(lib.followers, 'person following', 'people following') : '',
                  lib.updated ? t('sent {when}', { when: ago(lib.updated) }) : '',
                ].filter(Boolean).join(' · ')}
              />
              <GlassSwitchRow className="share-switch" title={t('Both ways')}
                sub={t('Notes that people with the code write on these documents come to you too, and from you to everyone')}
                checked={Boolean(lib.collab)} onChange={(next) => void run(t('Saving…'), () => setBothWays(next))} />
              {sending && sending.total > 0 && (
                <div className="share-sending" role="status">
                  <p><b>{t('Sending: {done} of {total}', { done: sending.done, total: count(sending.total, 'document', 'documents') })}</b></p>
                  <div className="share-bar" aria-hidden="true"><i style={{ width: `${Math.round((sending.done / sending.total) * 100)}%` }} /></div>
                  <p>{t('You can close this; sending carries on while Leafpage is open. Friends get each document as it arrives.')}</p>
                </div>
              )}
              {Boolean(lib.skipped) && <p className="share-warn">{t('{what} did not fit in {max} and are not shared.', { what: count(lib.skipped!, 'document', 'documents'), max: sizeText(LIBRARY_LIMIT) })}</p>}
              {Boolean(lib.failed) && <p className="share-warn">{t('{what} could not be sent. Tap Send now to try again.', { what: count(lib.failed!, 'document', 'documents') })}</p>}
              <div className="share-links">
                <button disabled={Boolean(sending)} onClick={sendLibrary}><SyncIcon />{t('Send now')}</button>
                <button onClick={async () => {
                  if (await glassConfirm(t('Make a new code? The old one stops working; people who followed it will need the new one.'), { confirm: t('New code') })) void run(t('Making a new code…'), rotateLibraryCode);
                }}>{t('New code')}</button>
                <button className="danger" onClick={() => void toggle()}>{t('Stop sharing')}</button>
              </div>
              <p className="share-small">{t('Documents kept only on this device are not shared. A copy of what you share is kept on our server while sharing is on.')}</p>
            </>
          )}
        </>
      )}
    </section>
  );

  const myDocCodes = codes.length > 0 && (
    <section className="hub-card" aria-label={t('Documents I shared with a code')}>
      <h3 className="hub-label">{t('Documents I shared with a code')}</h3>
      <ul className="hub-codes">
        {codes.map((c) => (
          <li key={c.code}>
            <span>{c.name}</span>
            <code>{showCode(c.code)}</code>
            <small>{t('{n} days left', { n: Math.max(1, Math.ceil((c.expires - Date.now()) / 86_400_000)) })}</small>
          </li>
        ))}
      </ul>
    </section>
  );

  const followCard = (f: Follow) => {
    const inIt = docs.filter((d) => !d.attached && ((f.folder && d.folder === f.folder) || Boolean(f.seen[d.id])));
    const open = () => {
      if (!f.folder) return;
      clearUnseen(f.code);
      onOpenFolder(f.folder);
    };
    return (
      <li key={f.code} className={`hub-follow${f.ended ? ' ended' : ''}`}>
        <button className="hub-follow-open" onClick={open} disabled={!f.folder} aria-label={t('Open {name}', { name: f.by ?? showCode(f.code) })}>
          <span className="hub-follow-head">
            <Avatar name={f.by} />
            <span>
              <b>{f.by ?? showCode(f.code)}</b>
              <small>{[count(inIt.length, 'document', 'documents'), f.checkedAt ? ago(f.checkedAt) : ''].filter(Boolean).join(' · ')}</small>
            </span>
          </span>
          {inIt.length > 0 && <span className="hub-covers">{inIt.slice(0, 4).map((d) => <span key={d.id} className="hub-cover"><Cover meta={d} /></span>)}</span>}
          <span className="hub-badges">
            {f.ended && <span className="warn">{t('This code no longer works')}</span>}
            {!f.ended && Boolean(f.failed) && <span className="warn">{count(f.failed!, 'document could not be downloaded', 'documents could not be downloaded')}</span>}
            {!f.ended && Boolean(f.unseen?.docs) && <span className="new">{count(f.unseen!.docs, 'new document', 'new documents')}</span>}
            {!f.ended && Boolean(f.unseen?.notes) && <span className="new">{count(f.unseen!.notes, 'document with new notes', 'documents with new notes')}</span>}
            {!f.ended && f.collab && <span>{t('Both ways')}</span>}
          </span>
        </button>
        <button className="hub-unfollow" onClick={async () => {
          if (await glassConfirm(t('Stop following? What you already have stays in your library.'), { confirm: t('Unfollow'), destructive: true })) unfollow(f.code);
        }}>{t('Unfollow')}</button>
      </li>
    );
  };

  const following = (
    <section className="hub-card" aria-label={t('Libraries you follow')}>
      <div className="hub-row">
        <h3 className="hub-label">{t('Libraries you follow')}</h3>
        {follows.length > 0 && (
          <div className="share-links"><button onClick={() => void run(t('Looking for anything new…'), () => checkFollows({ force: true }))}><SyncIcon />{t('Look for new things now')}</button></div>
        )}
      </div>
      {follows.length ? <ul className="hub-follows">{follows.map(followCard)}</ul> : (
        <p className="hub-empty">{t('When a friend gives you their library’s code, enter it: their documents and notes come to you as they add them.')}</p>
      )}
      {log.length > 0 && (
        <>
          <h3 className="hub-label hub-label-gap">{t('Lately')}</h3>
          <ul className="hub-feed">
            {log.slice(0, phone ? 6 : 10).map((e, i) => (
              <li key={`${e.at}-${i}`}>
                <Avatar name={e.kind === 'sentBack' || e.kind === 'followed' ? sync.name ?? undefined : e.who} me={e.kind === 'sentBack' || e.kind === 'followed'} />
                <span>{eventText(e)}</span>
                <time>{ago(e.at)}</time>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );

  const enter = (
    <button className="hub-enter" onClick={onEnterCode}>
      <span className="hub-enter-icon"><CodeIcon /></span>
      <span><b>{t('Enter a code')}</b><small>{t('Add a document, or follow a library, someone shared with you')}</small></span>
    </button>
  );

  return (
    <section className={`share-hub${phone ? ' phone-page' : ''}`} aria-label={t('Sharing')}>
      {!phone && (
        <header className="hub-head">
          <span className="hub-mark"><ShareIcon /></span>
          <div>
            <h2 className="page-title">{t('Sharing')}</h2>
            <p>{t('Read together, take notes together')}</p>
          </div>
        </header>
      )}
      <div className="hub-grid">
        <div className="hub-col">
          {enter}
          {mine}
          {myDocCodes}
        </div>
        <div className="hub-col">{following}</div>
      </div>
      {error && <p className="tool-error" role="alert">{error}</p>}
    </section>
  );
}
