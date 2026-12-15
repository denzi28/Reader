// Share codes: hand documents (with their ink, book marks and page notes) to
// someone as a short code, or keep the whole library shared under one code
// that friends follow. Whoever opens a code gets their own copies: their
// changes stay theirs, and a followed library only adds what is new.
// The server side is api/share.ts.
import { fileId } from './hash';
import { t } from './i18n';
import { assertRoom } from './plan';
import {
  createFolder, currentSpace, getDocFile, getFolderLog, getInkLog, getInkStamps, getMeta, getSyncRecord, listDocs, markPdfChanged,
  mergeInk, onLocalChange, patchMeta, putDocFile, requestPersistence, saveDoc,
} from './storage';
import type { DocMeta, InkLog } from './types';

const API = '/api/auth/share';
const MB = 1024 * 1024;
/** 512 KB, 3.4 MB, 120 MB, 1 GB. */
export const sizeText = (bytes: number) =>
  bytes >= 1024 * MB ? `${+(bytes / (1024 * MB)).toFixed(1)} GB` : bytes < MB ? `${bytes ? Math.max(1, Math.round(bytes / 1024)) : 0} KB` : `${(bytes / MB).toFixed(bytes < 10 * MB ? 1 : 0)} MB`;
export const DOC_LIMIT = 100 * MB;
export const LIBRARY_LIMIT = 1024 * MB;

export interface ShareItem {
  id: string;
  name: string;
  kind?: 'epub' | 'note';
  pages: number;
  author?: string;
  notebook?: boolean;
  attached?: { doc: string; page: number; name: string };
  at: number;
  fp?: string;
  file: string;
  size: number;
  ink?: string;
  inkSize?: number;
  inkAt?: number;
}

export interface Manifest {
  code: string;
  kind: 'doc' | 'lib';
  by?: string;
  created: number;
  updated: number;
  expires?: number;
  items: ShareItem[];
  /** Both ways: followers' notes on these documents go back to the owner (and from there to everyone). */
  collab?: boolean;
}

/** "ABCD2345" → "ABCD-2345". */
export const showCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;
/** What someone typed, as a code, or null when it can't be one. */
export function cleanCode(raw: string) {
  const code = raw.toUpperCase().replace(/[^0-9A-Z]/g, '');
  return /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/.test(code) ? code : null;
}

// ---- talking to the server -------------------------------------------------
export class ShareError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

function explain(code: string, limit?: number) {
  switch (code) {
    case 'signed_out': return t('Sign in with Google to share.');
    case 'not_found': return t('No share has this code. Check it again; a document code also stops working after 7 days.');
    case 'too_big': return t('That is more than {n}, the most one code can hold.', { n: sizeText(limit ?? DOC_LIMIT) });
    case 'not_sharing': return t('Your library is not being shared.');
    case 'offline': return t('You are offline. Try again when you are connected.');
    // The code helps when someone sends a screenshot.
    default: return `${t('Sharing is not available right now. Try again in a little while.')} (${code})`;
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new ShareError('offline', explain('offline'));
  let res: Response;
  try {
    res = await fetch(`${API}/${path}`, {
      credentials: 'same-origin',
      ...init,
      headers: { 'x-reader': '1', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
    });
  } catch {
    throw new ShareError('offline', explain('offline'));
  }
  const body = (await res.json().catch(() => ({}))) as T & { error?: string; limit?: number };
  if (!res.ok) throw new ShareError(body.error ?? 'unavailable', explain(body.error ?? 'unavailable', body.limit));
  return body;
}

const post = <T>(path: string, body?: unknown) => call<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });

const TYPES: Record<string, string> = { pdf: 'application/pdf', epub: 'application/epub+zip', md: 'text/markdown', json: 'application/json' };

/** Sends one file straight to the share store; returns where it is. */
/** Sends a file to a signed address, reporting how much has gone. */
function putTo(url: string, blob: Blob, type: string, onBytes?: (n: number) => void) {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', type);
    if (onBytes) xhr.upload.onprogress = (e) => onBytes(e.loaded);
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new ShareError('unavailable', explain(`store_${xhr.status}`))));
    xhr.onerror = () => reject(navigator.onLine === false ? new ShareError('offline', explain('offline')) : new ShareError('unavailable', explain('store_network')));
    xhr.send(blob);
  });
}

async function upload(prefix: 'd' | 'l', name: string, data: Blob, ext: keyof typeof TYPES, onBytes?: (n: number) => void) {
  const blob = data.type === TYPES[ext] ? data : new Blob([data], { type: TYPES[ext] });
  const clean = name.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'file';
  // The server says where files go: a signed address in R2, or Vercel Blob.
  const where = await post<{ mode: 'r2' | 'blob'; ref?: string; url?: string }>('upload-url', { prefix, name: clean, ext, size: blob.size });
  if (where.mode === 'r2' && where.url && where.ref) {
    await putTo(where.url, blob, TYPES[ext], onBytes);
    return where.ref;
  }
  const { upload: put } = await import('@vercel/blob/client');
  try {
    const out = await put(`${prefix}/${clean}.${ext}`, blob, {
      access: 'public',
      handleUploadUrl: `${API}/upload`,
      clientPayload: prefix,
      headers: { 'x-reader': '1' },
      contentType: TYPES[ext],
      multipart: blob.size > 20 * MB,
      onUploadProgress: onBytes ? (e) => onBytes(e.loaded) : undefined,
    });
    return out.url;
  } catch (err) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new ShareError('offline', explain('offline'));
    const text = err instanceof Error ? err.message : '';
    throw new ShareError(/401|signed_out/.test(text) ? 'signed_out' : 'unavailable', explain(/401|signed_out/.test(text) ? 'signed_out' : 'unavailable'));
  }
}

async function download(url: string) {
  let res: Response;
  try {
    res = await fetch(url, { cache: 'no-store' });
  } catch {
    throw new ShareError('offline', explain('offline'));
  }
  if (res.status === 404 || res.status === 410) throw new ShareError('file_missing', t('A file in this share is no longer there.'));
  if (!res.ok) throw new ShareError('unavailable', explain(`file_${res.status}`));
  return res.blob();
}

// ---- what goes out -----------------------------------------------------------
/** The file of a document, brought down from Drive first when it lives only there. */
async function fileOf(meta: DocMeta) {
  let file = await getDocFile(meta.id);
  if (!file && meta.cloudOnly) {
    const { downloadPdf } = await import('./sync/engine');
    await downloadPdf(meta.id);
    file = await getDocFile(meta.id);
  }
  if (!file) throw new ShareError('missing', t('“{name}” is not on this device yet.', { name: meta.name }));
  return file;
}

const extOf = (meta: DocMeta) => (meta.kind === 'note' ? 'md' : meta.kind === 'epub' ? 'epub' : 'pdf');

/** Changes when the file itself does (not when it is merely opened). */
async function fingerprint(meta: DocMeta) {
  if (meta.kind === 'note') {
    const file = await getDocFile(meta.id);
    if (file) return `n${(await fileId(await file.arrayBuffer())).slice(0, 16)}`;
    return `n${meta.size}.${meta.words ?? 0}`;
  }
  return `${meta.size}.${meta.pages}`;
}

function inkCount(log: InkLog) {
  let n = 0;
  for (const e of Object.values(log)) if (!e.d) n++;
  return n;
}

/** The first name of whoever is signed in, shown to the people who open a code. */
async function myName() {
  const { getStatus } = await import('./sync/engine');
  const s = getStatus();
  return (s.name ?? '').trim().split(/\s+/)[0] || undefined;
}

/** A document and the notes made for its pages. */
export async function withPageNotes(meta: DocMeta) {
  const docs = await listDocs();
  return [meta, ...docs.filter((d) => d.attached?.doc === meta.id)];
}

export interface Progress { done: number; total: number }

/**
 * Makes a code for these documents (their ink and page notes too, when
 * `withNotes`). It works for 7 days.
 */
export async function shareDocs(metas: DocMeta[], withNotes: boolean, onProgress?: (p: Progress) => void) {
  const list = withNotes ? metas : metas.filter((m) => !m.attached);
  const total = list.reduce((n, m) => n + m.size, 0);
  if (total > DOC_LIMIT) throw new ShareError('too_big', explain('too_big', DOC_LIMIT));
  let done = 0;
  const tell = () => onProgress?.({ done, total: list.length + 1 });
  tell();
  // The small things first, all together: notes, and the ink on each document.
  const texts: TextFile[] = [];
  const at: { meta: DocMeta; what: 'file' | 'ink'; inkAt?: number }[] = [];
  const stamps = await getInkStamps(list.map((m) => m.id));
  for (const meta of list) {
    if (smallNote(meta)) {
      texts.push({ name: meta.id.slice(0, 16), ext: 'md', text: await (await fileOf(meta)).text() });
      at.push({ meta, what: 'file' });
    }
    if (withNotes) {
      const log = await getInkLog(meta.id);
      if (inkCount(log)) {
        texts.push({ name: `${meta.id.slice(0, 16)}-ink`, ext: 'json', text: JSON.stringify(log) });
        at.push({ meta, what: 'ink', inkAt: stamps.get(meta.id) || Date.now() });
      }
    }
  }
  const files = new Map<string, { url: string; size: number; sig?: string }>();
  const inks = new Map<string, { ink: string; inkSize: number; inkSig?: string; inkAt?: number }>();
  if (texts.length) {
    const sent = await sendTexts('d', texts);
    at.forEach((x, i) => (x.what === 'file' ? files.set(x.meta.id, sent[i]) : inks.set(x.meta.id, { ink: sent[i].url, inkSize: sent[i].size, inkSig: sent[i].sig, inkAt: x.inkAt })));
  }
  done += 1;
  tell();
  // Then the files, a few at a time (from Drive by the server when they are there).
  const drive = list.some((m) => !files.has(m.id)) ? await driveCopies() : new Map();
  await pool(list.filter((m) => !files.has(m.id)), 3, async (meta) => {
    files.set(meta.id, await sendFile('d', meta, drive));
    done++;
    tell();
  });
  const items = await Promise.all(list.map(async (meta) => {
    const f = files.get(meta.id)!;
    return { ...describe(meta, f.url, await fingerprint(meta)), size: f.size, fileSig: f.sig, ...inks.get(meta.id) };
  }));
  onProgress?.({ done: 1, total: 1 });
  const res = await post<{ code: string; expires: number }>('doc', { by: await myName(), items });
  rememberCode({ code: res.code, name: metas[0]?.name ?? '', expires: res.expires, at: Date.now() });
  return res;
}

function describe(meta: DocMeta, file: string, fp: string): Omit<ShareItem, 'size'> {
  return {
    id: meta.id,
    name: meta.name,
    ...(meta.kind ? { kind: meta.kind } : {}),
    pages: meta.pages,
    ...(meta.author ? { author: meta.author } : {}),
    ...(meta.notebook ? { notebook: true } : {}),
    ...(meta.attached ? { attached: meta.attached } : {}),
    at: meta.updatedAt ?? meta.addedAt,
    fp,
    file,
  };
}

// ---- sending files, as fast as we can ------------------------------------------
/** Where each document's file is in the person's Google Drive (by document id), when sync has put it there. */
async function driveCopies(): Promise<Map<string, { id: string; size: number }>> {
  const out = new Map<string, { id: string; size: number }>();
  try {
    const { getAccessToken } = await import('./sync/google');
    const token = await getAccessToken();
    if (!token) return out;
    const { listFiles } = await import('./sync/drive');
    const files = (await listFiles(token, 'pdf-')).sort((a, b) => (a.modifiedTime < b.modifiedTime ? 1 : -1));
    for (const f of files) {
      const m = /^pdf-([A-Za-z0-9]+)\.pdf$/.exec(f.name);
      if (m && !out.has(m[1])) out.set(m[1], { id: f.id, size: Number(f.size) || 0 });
    }
  } catch { /* no Drive: everything goes from this device */ }
  return out;
}

const SMALL = 1024 * 1024;

/**
 * Sends a document's file. When the same file is in the person's Drive, the
 * server copies it from there: the phone neither downloads nor uploads it.
 */
async function sendFile(prefix: 'd' | 'l', meta: DocMeta, drive: Map<string, { id: string; size: number }>) {
  const remote = drive.get(meta.id);
  if (remote && (meta.cloudOnly || remote.size === meta.size) && !(await getSyncRecord(meta.id)).pdfDirty) {
    try {
      const { getAccessToken } = await import('./sync/google');
      const token = await getAccessToken();
      if (token) {
        return await call<{ url: string; size: number; sig?: string }>('copy', {
          method: 'POST',
          headers: { 'X-Drive-Token': token },
          body: JSON.stringify({ prefix, drive: remote.id, name: meta.id.slice(0, 16), ext: extOf(meta) }),
        });
      }
    } catch (err) {
      if (err instanceof ShareError && (err.code === 'signed_out' || err.code === 'too_big' || err.code === 'offline')) throw err;
      // Otherwise send it from here.
    }
  }
  const blob = await fileOf(meta);
  return { url: await upload(prefix, meta.id.slice(0, 16), blob, extOf(meta)), size: blob.size, sig: undefined as string | undefined };
}

interface TextFile { name: string; ext: 'json' | 'md'; text: string }
/** Small files (ink, typed notes) go together, a few requests in all instead of two each. */
async function sendTexts(prefix: 'd' | 'l', files: TextFile[]) {
  const out: { url: string; size: number; sig?: string }[] = new Array(files.length);
  const batches: number[][] = [];
  let batch: number[] = [];
  let bytes = 0;
  // Kept well under the 4.5 MB a request may carry, counting what JSON adds.
  const cost = (f: TextFile) => JSON.stringify(f.text).length + 80;
  files.forEach((f, i) => {
    if (batch.length && (bytes + cost(f) > 2 * SMALL || batch.length >= 60)) { batches.push(batch); batch = []; bytes = 0; }
    batch.push(i);
    bytes += cost(f);
  });
  if (batch.length) batches.push(batch);
  await pool(batches, 2, async (b) => {
    try {
      const res = await post<{ urls: string[]; sizes: number[]; sigs: string[] }>('text', { prefix, files: b.map((i) => files[i]) });
      b.forEach((i, k) => { out[i] = { url: res.urls[k], size: res.sizes?.[k] ?? 0, sig: res.sigs?.[k] }; });
    } catch (err) {
      if (err instanceof ShareError && (err.code === 'signed_out' || err.code === 'offline')) throw err;
      // Sent one by one from here instead.
      await pool(b, 3, async (i) => {
        const f = files[i];
        const blob = new Blob([f.text]);
        out[i] = { url: await upload(prefix, f.name, blob, f.ext), size: blob.size };
      });
    }
  });
  return out;
}

/** A typed note small enough to go with the ink. */
const smallNote = (meta: DocMeta) => meta.kind === 'note' && meta.size < SMALL;


// ---- what comes in -----------------------------------------------------------
export function fetchShare(code: string) {
  return call<Manifest>(`get?code=${encodeURIComponent(code)}`);
}

/** What this device remembers of a followed library. */
export interface Follow {
  code: string;
  by?: string;
  /** The folder its documents go into. */
  folder?: string;
  since: number;
  checkedAt?: number;
  /** The code stopped working (the sharer stopped or made a new one). */
  ended?: boolean;
  /** Per document: the file and ink last taken from it, and the note text as it arrived. */
  seen: Record<string, { fp?: string; inkAt?: number; local?: string }>;
  /** When the list last changed there, as last brought in: an unchanged list needs no work. */
  updated?: number;
  /** The owner shares both ways: what is written here on their documents goes back to them. */
  collab?: boolean;
  /** Per document: the ink stamp last sent back. */
  sent?: Record<string, number>;
  /** What arrived since the reader last looked at this library: new documents, documents with new notes. */
  unseen?: { docs: number; notes: number };
  /** Counted among the owner's followers (by the server, without names). */
  registered?: boolean;
  /** How many documents failed to download on the last check (retried next time). */
  failed?: number;
  /** Why the last check had trouble, if any. */
  lastError?: string;
}

/** Synced across a person's own devices via Drive (follows.json), so following on PC also follows on phone. */
export interface FollowLogEntry {
  code: string;
  by?: string;
  since: number;
  updatedAt: number;
  unfollowed?: 1;
}
export type FollowLog = Record<string, FollowLogEntry>;

const followsKey = () => `reader.follows.${currentSpace()}`;
const followLogKey = () => `reader.followlog.${currentSpace()}`;
export function getFollows(): Follow[] {
  try {
    return JSON.parse(localStorage.getItem(followsKey()) ?? '[]') as Follow[];
  } catch {
    return [];
  }
}
function putFollows(list: Follow[]) {
  try {
    localStorage.setItem(followsKey(), JSON.stringify(list));
  } catch { /* full or blocked: it is only lost on this device */ }
  changed();
}

export function getFollowLog(): FollowLog {
  let log: FollowLog = {};
  try {
    log = JSON.parse(localStorage.getItem(followLogKey()) ?? '{}') as FollowLog;
  } catch {
    log = {};
  }
  // Seed any follows created before follow-sync existed so other devices pick them up.
  let seeded = false;
  for (const f of getFollows()) {
    if (!log[f.code]) {
      log[f.code] = { code: f.code, by: f.by, since: f.since, updatedAt: f.since };
      seeded = true;
    }
  }
  if (seeded) {
    try { localStorage.setItem(followLogKey(), JSON.stringify(log)); } catch { /* ignore */ }
  }
  return log;
}

function recordFollowLog(entry: FollowLogEntry) {
  const log = getFollowLog();
  log[entry.code] = entry;
  try { localStorage.setItem(followLogKey(), JSON.stringify(log)); } catch { /* ignore */ }
  void import('./sync/engine').then(({ syncFollowList }) => void syncFollowList());
}

/** Folds followed libraries from another of this person's devices into this one. True if anything changed. */
export function mergeFollowLog(remote: FollowLog): boolean {
  const local = getFollowLog();
  let logChanged = false;
  for (const [code, entry] of Object.entries(remote)) {
    if (!entry || !cleanCode(code) || typeof entry.updatedAt !== 'number') continue;
    if (!local[code] || entry.updatedAt > local[code].updatedAt) {
      local[code] = { ...entry, code };
      logChanged = true;
    }
  }
  if (logChanged) {
    try { localStorage.setItem(followLogKey(), JSON.stringify(local)); } catch { /* ignore */ }
  }
  const list = getFollows();
  let followsChanged = false;
  for (const entry of Object.values(local)) {
    const idx = list.findIndex((f) => f.code === entry.code);
    if (entry.unfollowed) {
      if (idx >= 0) { list.splice(idx, 1); followsChanged = true; }
    } else if (idx < 0) {
      list.push({ code: entry.code, by: entry.by, since: entry.since, seen: {} });
      followsChanged = true;
    } else if (entry.by && !list[idx].by) {
      list[idx].by = entry.by;
      followsChanged = true;
    }
  }
  if (followsChanged) putFollows(list);
  return followsChanged;
}

export function followsAhead(local: FollowLog, remote: FollowLog) {
  return Object.entries(local).some(([code, e]) => !remote[code] || e.updatedAt > remote[code].updatedAt);
}

export const latestFollowChange = (log: FollowLog) =>
  Object.values(log).reduce((max, e) => Math.max(max, e.updatedAt), 0);

/** Every document id that came from someone else's library (never shared on). */
function followedIds() {
  const out = new Set<string>();
  for (const f of getFollows()) for (const id of Object.keys(f.seen)) out.add(id);
  return out;
}

const listeners = new Set<() => void>();
const changed = () => listeners.forEach((fn) => fn());
export function onShareChange(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** What a received document's file looks like now, to tell whether it was changed here. */
async function localFingerprint(meta: DocMeta) {
  return fingerprint(meta);
}

interface ReceiveResult { added: number; updated: number; failed: number; lastError?: string; ids: string[]; addedIds: string[]; inkIds: string[] }

/**
 * Brings what a code holds into this library as the reader's own copies.
 * Ink is merged in (their own marks stay); a file is only replaced when it
 * changed there and was not changed here. `follow` keeps track for later.
 */
export async function receive(m: Manifest, options: { folder?: string; follow?: Follow; onProgress?: (p: Progress) => void } = {}): Promise<ReceiveResult> {
  const { follow, onProgress } = options;
  const out: ReceiveResult = { added: 0, updated: 0, failed: 0, ids: [], addedIds: [], inkIds: [] };
  const inked: string[] = [];
  // Documents first, so the notes made for their pages find them.
  const items = [...m.items].sort((a, b) => Number(Boolean(a.attached)) - Number(Boolean(b.attached)));
  const total = items.reduce((n, i) => n + i.size + (i.inkSize ?? 0), 0);
  let done = 0;
  const one = async (item: ShareItem) => {
    const seen = follow?.seen[item.id];
    const totalItem = item.size + (item.inkSize ?? 0);
    let counted = 0;
    const bump = (n: number) => {
      done += n;
      counted += n;
      onProgress?.({ done, total });
    };
    try {
      let local = await getMeta(item.id);
      let touched = false;
      if (follow && seen && local?.deleted) { bump(totalItem); return; } // removed here: stays removed
      if (!local || local.deleted) {
        const blob = await download(item.file);
        await addReceived(item, blob, options.folder);
        local = await getMeta(item.id);
        out.added++;
        out.addedIds.push(item.id);
        touched = true;
      } else if (follow && seen && item.fp && item.fp !== seen.fp && (await localFingerprint(local)) === seen.local) {
        // Changed there, untouched here: take the new version.
        const blob = await download(item.file);
        await replaceFile(item, blob);
        local = await getMeta(item.id);
        out.updated++;
        touched = true;
      } else if (follow && options.folder && !local.folder && !item.attached) {
        // Already on the shelf without a folder: file it in the followed library's folder so it's easy to find.
        await patchMeta(item.id, { folder: options.folder });
        local = (await getMeta(item.id)) ?? local;
        touched = true;
      }
      bump(item.size);
      if (item.ink && (!seen || (item.inkAt ?? 0) > (seen.inkAt ?? 0))) {
        const log = JSON.parse(await (await download(item.ink)).text()) as InkLog;
        if (await mergeInk(item.id, log)) {
          if (!touched) out.updated++;
          touched = true;
          inked.push(item.id);
          out.inkIds.push(item.id);
        }
      }
      bump(item.inkSize ?? 0);
      if (follow && local) follow.seen[item.id] = { fp: item.fp, inkAt: item.inkAt ?? seen?.inkAt, local: await localFingerprint(local) };
      if (touched) out.ids.push(item.id);
    } catch (err) {
      if ((err instanceof ShareError && err.code === 'offline') || (err instanceof Error && err.name === 'PlanLimit')) throw err;
      console.warn('share: could not receive item:', item.name, err);
      out.failed++;
      out.lastError ??= err instanceof Error ? err.message : undefined;
      bump(totalItem - counted);
    }
  };
  // A few at a time: the documents, then the notes made for their pages.
  await pool(items.filter((i) => !i.attached), 3, one);
  await pool(items.filter((i) => i.attached), 3, one);
  // Show it at once (no reload), and send it on to Drive (ink merged in doesn't announce itself).
  if (out.ids.length || inked.length) {
    void import('./sync/engine').then(({ syncDoc, announceArrivals }) => {
      announceArrivals(out.ids, inked);
      for (const id of out.ids) void syncDoc(id);
    });
  }
  requestPersistence();
  return out;
}

async function addReceived(item: ShareItem, blob: Blob, folder: string | undefined) {
  // A note made for a page only keeps that link when the page's document is here.
  const target = item.attached ? await getMeta(item.attached.doc) : undefined;
  const attached = target && !target.deleted ? item.attached : undefined;
  if (item.kind === 'note') {
    if (!attached) await assertRoom();
    const { noteThumbnail, wordCount, previewOf, NOTE_TYPE } = await import('./typedNote');
    const text = await blob.text();
    const now = Date.now();
    const meta: DocMeta = {
      id: item.id,
      name: item.name,
      kind: 'note',
      size: blob.size,
      pages: 1,
      words: wordCount(text),
      preview: previewOf(text),
      addedAt: now,
      openedAt: now,
      lastPage: 0,
      folder: attached ? undefined : folder,
      ...(attached ? { attached } : {}),
      thumb: await noteThumbnail(item.name, text).catch(() => undefined),
    };
    await saveDoc(meta, new Blob([text], { type: NOTE_TYPE }));
    return;
  }
  const { importPdf } = await import('./importPdf');
  const ext = item.kind === 'epub' ? 'epub' : 'pdf';
  const file = new File([blob], `${item.name}.${ext}`, { type: TYPES[ext] });
  await importPdf(file, attached ? undefined : folder, { unmetered: Boolean(attached), as: { id: item.id, name: item.name } });
  const patch: Partial<DocMeta> = {};
  if (item.notebook) patch.notebook = true;
  if (attached) patch.attached = attached;
  if (item.author && item.kind === 'epub') patch.author = item.author;
  if (Object.keys(patch).length) await patchMeta(item.id, patch);
}

async function replaceFile(item: ShareItem, blob: Blob) {
  await markPdfChanged(item.id); // so sync sends the new file to Drive
  if (item.kind === 'note') {
    const { saveNote } = await import('./typedNote');
    await saveNote(item.id, await blob.text(), { thumb: true });
    return;
  }
  const ext = item.kind === 'epub' ? 'epub' : 'pdf';
  await putDocFile(item.id, new Blob([blob], { type: TYPES[ext] }));
  await patchMeta(item.id, { pages: item.pages, size: blob.size });
}

/** A folder for a followed library, named after whoever shares it. */
async function folderFor(by: string | undefined) {
  const name = by ? t('{name}’s library', { name: by }) : t('Shared with me');
  const log = await getFolderLog();
  const have = Object.values(log).find((f) => !f.deleted && f.name === name);
  return (have ?? (await createFolder(name, 'teal'))).id;
}

/** Starts following a library code: everything in it comes in now, and what's new later. */
export async function follow(m: Manifest, onProgress?: (p: Progress) => void) {
  const list = getFollows();
  let f = list.find((x) => x.code === m.code);
  if (!f) {
    f = { code: m.code, by: m.by, since: Date.now(), seen: {} };
    list.push(f);
  }
  f.ended = false;
  f.collab = Boolean(m.collab);
  // The folder is made when the first document comes (a library still being sent may be empty).
  if (m.items.length) f.folder ??= await folderFor(m.by);
  const result = await receive(m, { folder: f.folder, follow: f, onProgress });
  if (!result.failed) f.updated = m.updated;
  f.failed = result.failed || undefined;
  f.lastError = result.failed ? result.lastError : undefined;
  f.checkedAt = Date.now();
  f.by = m.by ?? f.by;
  f.registered = true;
  putFollows(list);
  recordFollowLog({ code: f.code, by: f.by, since: f.since, updatedAt: Date.now() });
  void registerFollow(f.code);
  logShare({ at: Date.now(), who: m.by, kind: 'followed', docs: [], incoming: false });
  return result;
}

/** The library being followed that a document came from, or null (then it is the reader's own to remove). */
export function followedFrom(id: string): Follow | null {
  return getFollows().find((f) => !f.ended && f.seen[id]) ?? null;
}

/** The library being followed whose documents a folder holds, or null. */
export function followedFolder(folder: string): Follow | null {
  return getFollows().find((f) => !f.ended && f.folder === folder) ?? null;
}

export function unfollow(code: string) {
  const prev = getFollows().find((f) => f.code === code);
  putFollows(getFollows().filter((f) => f.code !== code));
  recordFollowLog({ code, by: prev?.by, since: prev?.since ?? Date.now(), updatedAt: Date.now(), unfollowed: 1 });
  void post('unfollow', { code }).catch(() => undefined);
}

/** Counts this person among the owner's followers (the server keeps no names). */
async function registerFollow(code: string) {
  await post('follow', { code }).catch(() => undefined);
}

// ---- what happened: a short log for the Share page, and "new" marks ------------
export interface ShareEvent {
  at: number;
  /** Who it was about: the person followed, or the follower who sent notes. */
  who?: string;
  kind: 'added' | 'notes' | 'sentBack' | 'tookIn' | 'followed';
  /** Names of the documents. */
  docs: string[];
  /** Something that came in (marks the Share tab), rather than something done here. */
  incoming: boolean;
}
const logKey = () => `reader.sharelog.${currentSpace()}`;
const seenKey = () => `reader.sharelog.seen.${currentSpace()}`;
export function shareLog(): ShareEvent[] {
  try { return JSON.parse(localStorage.getItem(logKey()) ?? '[]') as ShareEvent[]; } catch { return []; }
}
export function logShare(e: ShareEvent) {
  try { localStorage.setItem(logKey(), JSON.stringify([e, ...shareLog()].slice(0, 40))); } catch { /* only the log */ }
  changed();
}
/** Something came in since the Share page was last looked at. */
export function shareNews() {
  let seen = 0;
  try { seen = Number(localStorage.getItem(seenKey())) || 0; } catch { /* none */ }
  return shareLog().some((e) => e.incoming && e.at > seen) || getFollows().some((f) => !f.ended && (f.unseen?.docs || f.unseen?.notes));
}
export function markShareSeen() {
  try { localStorage.setItem(seenKey(), String(Date.now())); } catch { /* fine */ }
  changed();
}
/** The reader opened a followed library: its "new" marks go. */
export function clearUnseen(code: string) {
  const list = getFollows();
  const f = list.find((x) => x.code === code);
  if (f?.unseen) { delete f.unseen; putFollows(list); }
}

function noteArrivals(f: Follow, m: Manifest, r: ReceiveResult) {
  const names = (ids: string[]) => ids.map((id) => m.items.find((i) => i.id === id)?.name ?? '').filter(Boolean);
  const notes = r.inkIds.filter((id) => !r.addedIds.includes(id));
  if (!r.addedIds.length && !notes.length) return;
  f.unseen = { docs: (f.unseen?.docs ?? 0) + r.addedIds.length, notes: (f.unseen?.notes ?? 0) + notes.length };
  if (r.addedIds.length) logShare({ at: Date.now(), who: f.by ?? m.by, kind: 'added', docs: names(r.addedIds), incoming: true });
  if (notes.length) logShare({ at: Date.now(), who: f.by ?? m.by, kind: 'notes', docs: names(notes), incoming: true });
}

// ---- document codes made here ----------------------------------------------------
export interface MyCode { code: string; name: string; expires: number; at: number }
const codesKey = () => `reader.mycodes.${currentSpace()}`;
export function myCodes(): MyCode[] {
  try { return (JSON.parse(localStorage.getItem(codesKey()) ?? '[]') as MyCode[]).filter((c) => c.expires > Date.now()); } catch { return []; }
}
function rememberCode(c: MyCode) {
  try { localStorage.setItem(codesKey(), JSON.stringify([c, ...myCodes()].slice(0, 30))); } catch { /* only the list */ }
  changed();
}

let checking: Promise<number> | null = null;
/** Looks for anything new in the followed libraries; returns how many documents changed. */
export function checkFollows(options: { force?: boolean; recheckEnded?: boolean } = {}): Promise<number> {
  if (checking && !options.force) return checking;
  const prev = checking;
  let self: Promise<number>;
  const run = async () => {
    if (prev) await prev.catch(() => undefined);
    let n = 0;
    let surfaceError: unknown = null;
    try {
      const list = getFollows();
      for (const f of list) {
        if (f.ended && !options.force && !options.recheckEnded) continue;
        let m: Manifest;
        try {
          m = await fetchShare(f.code);
        } catch (err) {
          // Only a missing share code itself ends a follow (never a file download error).
          if (err instanceof ShareError && err.code === 'not_found') {
            f.ended = true;
            f.lastError = undefined;
          } else if (err instanceof ShareError && err.code === 'offline') {
            if (options.force) surfaceError ??= err;
            break;
          } else {
            f.lastError = err instanceof Error ? err.message : undefined;
            if (options.force) surfaceError ??= err;
          }
          continue;
        }
        if (m.kind !== 'lib') continue;
        f.ended = false;
        f.checkedAt = Date.now();
        f.collab = Boolean(m.collab);
        f.by = m.by ?? f.by;
        if (!f.registered) { f.registered = true; void registerFollow(f.code); }
        const missingAny = m.items.some((i) => !f.seen[i.id]);
        if (!options.force && f.updated === m.updated && !f.failed && !missingAny) continue; // nothing new there
        try {
          if (m.items.length) f.folder ??= await folderFor(m.by);
          const r = await receive(m, { folder: f.folder, follow: f });
          f.failed = r.failed || undefined;
          f.lastError = r.failed ? r.lastError : undefined;
          if (!r.failed) f.updated = m.updated;
          n += r.added + r.updated;
          noteArrivals(f, m, r);
          f.checkedAt = Date.now();
        } catch (err) {
          if (err instanceof ShareError && err.code === 'offline') {
            if (options.force) surfaceError ??= err;
            break;
          }
          f.lastError = err instanceof Error ? err.message : undefined;
          if (options.force) surfaceError ??= err;
        }
      }
      putFollows(list);
    } finally {
      if (checking === self) checking = null;
    }
    // Anything written here while away goes back to both-ways libraries.
    void sendBack().catch(() => undefined);
    if (options.force && surfaceError) throw surfaceError;
    return n;
  };
  self = run();
  checking = self;
  return self;
}

// ---- both ways: notes go back to the owner, and come in from followers ----------
let sendingBack: Promise<void> | null = null;
/**
 * Sends the ink written here on documents of libraries shared both ways back to
 * their owners: a document's whole log, when something in it is newer than what
 * came from the owner and than what was sent before. The owner keeps only what
 * this person added (or changed of their own).
 */
export function sendBack(): Promise<void> {
  return (sendingBack ??= (async () => {
    try {
      const list = getFollows();
      const by = await myName();
      const dirty = getDirty();
      let changedAny = false;
      for (const f of list) {
        if (f.ended || !f.collab) continue;
        const ids = Object.keys(f.seen);
        const stamps = await getInkStamps(ids);
        const docs: { id: string; inkAt: number; ink: string }[] = [];
        for (const id of ids) {
          const stamp = stamps.get(id) ?? 0;
          const meta = await getMeta(id);
          if (!meta || meta.deleted) continue;
          const newer = stamp > (f.seen[id].inkAt ?? 0) && stamp > (f.sent?.[id] ?? 0);
          if (!dirty.has(id) && !newer) continue;
          docs.push({ id, inkAt: stamp, ink: JSON.stringify(await getInkLog(id)) });
        }
        // A few documents per request, kept under the size a request may carry.
        let batch: typeof docs = [];
        let bytes = 0;
        const flush = async () => {
          if (!batch.length) return;
          try {
            await post('contribute', { code: f.code, by, docs: batch });
            f.sent ??= {};
            for (const d of batch) { f.sent[d.id] = d.inkAt; dirty.delete(d.id); }
            const names = (await Promise.all(batch.map((d) => getMeta(d.id)))).map((x) => x?.name ?? '').filter(Boolean);
            logShare({ at: Date.now(), who: f.by, kind: 'sentBack', docs: names, incoming: false });
            putDirty(dirty);
            changedAny = true;
          } catch (err) {
            if (err instanceof ShareError && err.code === 'not_collab') f.collab = false;
            else throw err;
          }
          batch = [];
          bytes = 0;
        };
        for (const d of docs) {
          if (bytes + d.ink.length > 2 * SMALL) await flush();
          batch.push(d);
          bytes += d.ink.length;
        }
        await flush();
      }
      if (changedAny || list.some((f) => f.collab === false)) putFollows(list);
    } finally {
      sendingBack = null;
    }
  })());
}

/** Documents written on here since their ink last went back (kept, so a closed app sends them next time). */
const dirtyKey = () => `reader.backdirty.${currentSpace()}`;
function getDirty(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(dirtyKey()) ?? '[]') as string[]); } catch { return new Set(); }
}
function putDirty(ids: Set<string>) {
  try { localStorage.setItem(dirtyKey(), JSON.stringify([...ids])); } catch { /* the stamps still catch most of it */ }
}

let backTimer = 0;
let backSince = 0;
/** Ink written on a both-ways document goes back 20 seconds after the last stroke (at most a minute after the first). */
function sendBackSoon(id: string) {
  if (!getFollows().some((f) => f.collab && !f.ended && f.seen[id])) return;
  const dirty = getDirty();
  dirty.add(id);
  putDirty(dirty);
  const now = Date.now();
  if (!backSince) backSince = now;
  clearTimeout(backTimer);
  backTimer = window.setTimeout(() => { backSince = 0; void sendBack().catch(() => undefined); }, Math.min(QUIET, backSince + GAP - now));
}

/** What came back from followers, per follower and document: the ink stamp taken, and the strokes that are theirs. */
type Taken = Record<string, Record<string, { inkAt: number; ids: string[] }>>;
const takenKey = () => `reader.sentback.${currentSpace()}`;
function getTaken(): Taken {
  try { return JSON.parse(localStorage.getItem(takenKey()) ?? '{}') as Taken; } catch { return {}; }
}

let pulling: Promise<number> | null = null;
/**
 * The owner's side: brings in what followers of a both-ways library wrote.
 * From each follower only their own strokes and marks are taken: new ones, and
 * changes to the ones they added before, never changes to anyone else's.
 */
export function takeFromFollowers(): Promise<number> {
  return (pulling ??= (async () => {
    let n = 0;
    try {
      const res = await call<{ collab: boolean; from: { key: string; by?: string; docs: Record<string, { inkAt: number; url: string }> }[] }>('contribs');
      const state = libraryState();
      if (state && Boolean(state.collab) !== res.collab) keepLibrary({ ...state, collab: res.collab });
      if (!res.collab) return 0;
      const taken = getTaken();
      const inked: string[] = [];
      const got: Record<string, string[]> = {};
      for (const person of res.from) {
        const mine = (taken[person.key] ??= {});
        for (const [id, d] of Object.entries(person.docs)) {
          const had = mine[id];
          if (had && had.inkAt >= d.inkAt) continue;
          const meta = await getMeta(id);
          if (!meta || meta.deleted) continue;
          const theirs = JSON.parse(await (await download(d.url)).text()) as InkLog;
          const own = await getInkLog(id);
          const before = new Set(had?.ids ?? []);
          const keep: InkLog = {};
          for (const [sid, entry] of Object.entries(theirs)) if (!own[sid] || before.has(sid)) keep[sid] = entry;
          if (await mergeInk(id, keep)) { inked.push(id); n++; (got[person.by ?? ''] ??= []).push(meta.name); }
          mine[id] = { inkAt: d.inkAt, ids: [...new Set([...before, ...Object.keys(keep)])] };
        }
      }
      try { localStorage.setItem(takenKey(), JSON.stringify(taken)); } catch { /* taken again next time; merging twice changes nothing */ }
      for (const [who, docs] of Object.entries(got)) logShare({ at: Date.now(), who: who || undefined, kind: 'tookIn', docs, incoming: true });
      if (inked.length) {
        void import('./sync/engine').then(({ announceArrivals, syncDoc }) => {
          announceArrivals([], inked);
          for (const id of inked) void syncDoc(id);
        });
        sendSoon(); // and on to everyone following
      }
    } finally {
      pulling = null;
    }
    return n;
  })());
}

/** Turns "both ways" on or off for the library shared from here. */
export async function setBothWays(on: boolean) {
  const res = await post<{ collab: boolean; updated: number }>('settings', { collab: on });
  const s = libraryState();
  if (s) keepLibrary({ ...s, collab: res.collab });
  return res.collab;
}

// ---- the library, shared -----------------------------------------------------
interface LibraryState {
  code: string | null;
  items: ShareItem[];
  updated: number | null;
  size?: number;
  skipped?: number;
  /** Where the server keeps files now; files still in the old store are sent again. */
  store?: 'blob' | 'r2';
  /** Both ways: followers' notes come back here. */
  collab?: boolean;
  /** How many people follow it (no names). */
  followers?: number;
  /** How many documents could not be uploaded on the last send. */
  failed?: number;
}

const libKey = () => `reader.libshare.${currentSpace()}`;
export function libraryState(): LibraryState | null {
  try {
    const raw = localStorage.getItem(libKey());
    return raw ? (JSON.parse(raw) as LibraryState) : null;
  } catch {
    return null;
  }
}
function keepLibrary(state: LibraryState | null) {
  try {
    if (state) localStorage.setItem(libKey(), JSON.stringify(state));
    else localStorage.removeItem(libKey());
  } catch { /* only lost on this device */ }
  changed();
}

/** Asks the server whether the library is shared (another device may have started or stopped it). */
export async function refreshLibrary() {
  const s = await call<LibraryState>('library');
  keepLibrary(s.code ? { ...libraryState(), ...s } : null);
  return s;
}

let publishing: Promise<LibraryState> | null = null;
/** Bumped when sharing stops, so a send still running doesn't start it again. */
let generation = 0;

/** How far the library send running now has got (documents), or null when none is. */
export interface SendProgress { done: number; total: number; failed: number }
let sending: SendProgress | null = null;
export const libraryProgress = () => sending;

/** Runs `fn` over the list, a few at a time. */
async function pool<T>(list: T[], n: number, fn: (x: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => {
    while (next < list.length) await fn(list[next++]);
  }));
}

/**
 * Sends the library as it is now: new and changed files go up (a few at a
 * time, those already on this device first), the list is replaced. Starts
 * sharing when it wasn't: the code comes at once, and the list is sent again
 * every few documents, so friends get them as they go. Documents beyond the
 * size limit (oldest first) are left out; one that can't be sent is skipped.
 */
export function publishLibrary(options: { onlyIfChanged?: boolean } = {}) {
  return (publishing ??= (async () => {
    const gen = generation;
    try {
      // Always ask the server what the list holds now (store kind, items from another device, etc.).
      const now = await refreshLibrary();
      if (options.onlyIfChanged && !now.code) return { code: null, items: [], updated: null };
      // Once files go to R2, what is still in Vercel Blob is sent again (moved over).
      const moved = libraryState()?.store === 'r2';
      const before = new Map((libraryState()?.items ?? []).filter((i) => !moved || (i.file.startsWith('r2:') && (!i.ink || i.ink.startsWith('r2:')))).map((i) => [i.id, i]));
      const theirs = followedIds();
      const docs = (await listDocs())
        .filter((d) => !d.localOnly && !theirs.has(d.id))
        .sort((a, b) => b.openedAt - a.openedAt);
      const stamps = await getInkStamps(docs.map((d) => d.id));
      // What fits: newest first, until the limit.
      let room = LIBRARY_LIMIT;
      const chosen: { meta: DocMeta; fp: string; prev?: ShareItem; inkAt: number }[] = [];
      let skipped = 0;
      for (const meta of docs) {
        const fp = await fingerprint(meta);
        const prev = before.get(meta.id);
        const size = prev && prev.fp === fp ? prev.size : meta.size;
        if (size > room) { skipped++; continue; }
        room -= size + (prev?.inkSize ?? 0);
        chosen.push({ meta, fp, prev, inkAt: stamps.get(meta.id) ?? 0 });
      }
      const fresh = (c: (typeof chosen)[number]) => Boolean(c.prev && c.prev.fp === c.fp && (c.prev.inkAt ?? 0) === c.inkAt && c.prev.name === c.meta.name);
      const same = chosen.length === before.size && chosen.every(fresh);
      if (options.onlyIfChanged && same) return libraryState()!;

      // Until a document is sent again, the list keeps what was sent of it before.
      const items = new Map<string, ShareItem>();
      for (const c of chosen) if (c.prev) items.set(c.meta.id, c.prev);
      const by = await myName();
      let state = libraryState();
      let sends = 0;
      const send = async () => {
        if (gen !== generation) throw new ShareError('stopped', '');
        sends++;
        const list = chosen.flatMap((c) => items.get(c.meta.id) ?? []);
        const res = await post<{ code: string; size: number; updated: number; store?: 'blob' | 'r2'; collab?: boolean }>('library', { by, items: list });
        if (gen !== generation) return; // stopped meanwhile
        state = { code: res.code, items: list, updated: res.updated, size: res.size, skipped, failed: sending?.failed || undefined, store: res.store, collab: res.collab };
        keepLibrary(state);
      };
      const work = chosen.filter((c) => !fresh(c));
      // Starting: the code comes first, the documents after.
      if (!state?.code) await send();
      const quick = sends;
      sending = { done: 0, total: work.length, failed: 0 };
      changed();

      // What each document still needs: its file, its ink, or both.
      const files = new Map<string, { file: string; size: number; fileSig?: string }>();
      const inks = new Map<string, { ink?: string; inkSize?: number; inkSig?: string; inkAt?: number }>();
      for (const c of work) {
        if (c.prev?.fp === c.fp) files.set(c.meta.id, { file: c.prev.file, size: c.prev.size });
        if (!c.inkAt) inks.set(c.meta.id, {});
        else if (c.prev?.ink && (c.prev.inkAt ?? 0) === c.inkAt) inks.set(c.meta.id, { ink: c.prev.ink, inkSize: c.prev.inkSize, inkAt: c.inkAt });
      }
      const ready = new Set<string>();
      let unsent = 0;
      const finish = (c: (typeof work)[number]) => {
        const f = files.get(c.meta.id);
        const k = inks.get(c.meta.id);
        if (!f || !k || ready.has(c.meta.id)) return;
        ready.add(c.meta.id);
        items.set(c.meta.id, { ...describe(c.meta, f.file, c.fp), size: f.size, ...(f.fileSig ? { fileSig: f.fileSig } : {}), ...k });
        sending!.done++;
        unsent++;
      };

      // 1. The small things, all together: ink, and typed notes.
      const texts: TextFile[] = [];
      const targets: { c: (typeof work)[number]; what: 'file' | 'ink' }[] = [];
      for (const c of work) {
        if (!inks.has(c.meta.id)) {
          const log = await getInkLog(c.meta.id);
          if (inkCount(log)) {
            texts.push({ name: `${c.meta.id.slice(0, 16)}-ink`, ext: 'json', text: JSON.stringify(log) });
            targets.push({ c, what: 'ink' });
          } else inks.set(c.meta.id, {});
        }
        if (!files.has(c.meta.id) && smallNote(c.meta) && (await getDocFile(c.meta.id))) {
          texts.push({ name: c.meta.id.slice(0, 16), ext: 'md', text: await (await getDocFile(c.meta.id))!.text() });
          targets.push({ c, what: 'file' });
        }
      }
      if (texts.length) {
        const sent = await sendTexts('l', texts);
        targets.forEach(({ c, what }, i) => {
          if (what === 'ink') inks.set(c.meta.id, { ink: sent[i].url, inkSize: sent[i].size, inkSig: sent[i].sig, inkAt: c.inkAt });
          else files.set(c.meta.id, { file: sent[i].url, size: sent[i].size, fileSig: sent[i].sig });
        });
      }
      work.forEach(finish);
      changed();
      if (unsent) { unsent = 0; await send(); }

      // 2. The files, a few at a time: the server copies those in Drive straight
      // from there; the rest go from this device, those already on it first.
      const rest = work.filter((c) => !ready.has(c.meta.id));
      const drive = rest.length ? await driveCopies() : new Map();
      const fromDrive = (c: (typeof work)[number]) => drive.has(c.meta.id);
      rest.sort((a, b) => Number(!fromDrive(a) && Boolean(a.meta.cloudOnly)) - Number(!fromDrive(b) && Boolean(b.meta.cloudOnly)));
      let lastSend = Date.now();
      await pool(rest, 4, async (c) => {
        if (gen !== generation) return;
        try {
          files.set(c.meta.id, await sendFile('l', c.meta, drive).then((r) => ({ file: r.url, size: r.size, fileSig: r.sig })));
          finish(c);
        } catch (err) {
          if (err instanceof ShareError && (err.code === 'signed_out' || err.code === 'offline')) throw err;
          console.warn('share: failed to send document:', c.meta.name, err);
          sending!.failed++;
          sending!.done++;
        }
        changed();
        // Friends get the documents as they go: the list goes out every 8 documents or 20 seconds.
        if (unsent >= 8 || (unsent && Date.now() - lastSend > 20_000)) {
          unsent = 0;
          lastSend = Date.now();
          await send();
        }
      });
      if (gen !== generation) return libraryState() ?? { code: null, items: [], updated: null };
      if (unsent || sends === quick) await send();
      else if (state && (state.failed ?? 0) !== (sending?.failed ?? 0)) {
        state = { ...state, failed: sending?.failed || undefined };
        keepLibrary(state);
      }
      if (sending?.failed) schedule(GAP); // the ones that failed get another go
      return state!;
    } finally {
      publishing = null;
      sending = null;
      changed();
    }
  })());
}

export async function rotateLibraryCode() {
  const { code } = await post<{ code: string }>('rotate');
  const s = libraryState();
  keepLibrary({ items: [], updated: null, ...s, code });
  return code;
}

export async function stopLibrary() {
  generation++;
  await post('stop');
  keepLibrary(null);
}

// ---- keeping it all up to date in the background ------------------------------
const QUIET = 20_000; // after the last change
const GAP = 60_000; // between two sends
const CHECK = 30_000; // between looks at followed libraries, while Leafpage is on screen
let timer = 0;
let lastSent = 0;
let lastCheck = 0;
let started = false;

let pendingSince = 0;
/**
 * Something changed: it goes out 20 seconds after the last change, but never
 * later than a minute after the first (so writing on and on still goes out), and
 * never sooner than a minute after the last send.
 */
function sendSoon() {
  if (!libraryState()?.code) return;
  const now = Date.now();
  if (!pendingSince) pendingSince = now;
  const due = Math.max(Math.min(now + QUIET, pendingSince + GAP), lastSent + GAP);
  schedule(due - now);
}

function schedule(delay: number) {
  clearTimeout(timer);
  timer = window.setTimeout(() => {
    if (!libraryState()?.code) return;
    if (navigator.onLine === false) return schedule(GAP);
    // A send still running: this one waits for it, so what changed meanwhile goes too.
    if (publishing) { void publishing.catch(() => undefined).finally(() => schedule(QUIET)); return; }
    pendingSince = 0;
    lastSent = Date.now();
    void publishLibrary({ onlyIfChanged: true }).catch((err) => {
      if (err instanceof ShareError && err.code === 'signed_out') return;
      schedule(GAP);
    });
  }, delay);
}

/** Starts sending changes to a shared library and looking at followed ones. Safe to call more than once. */
export function startSharing() {
  if (started || typeof window === 'undefined') return;
  started = true;
  const soon = sendSoon;
  // What is added or written here goes out by itself…
  onLocalChange(soon);
  // Ink written on a both-ways library's documents goes back to its owner.
  onLocalChange((id, kind) => { if (kind === 'ink') sendBackSoon(id); });
  // …and so does what sync brings from the person's other devices.
  void import('./sync/engine').then(({ subscribe }) => {
    let last = 0;
    subscribe((st) => {
      if (st.lastSyncedAt && st.lastSyncedAt !== last) {
        last = st.lastSyncedAt;
        soon();
      }
    });
  });
  // Any of the person's devices sends: ask once whether the library is shared
  // (it may have been turned on elsewhere).
  // Once an hour per device is enough when it isn’t shared from here yet.
  const key = `reader.libcheck.${currentSpace()}`;
  let lastAsked = 0;
  try { lastAsked = Number(localStorage.getItem(key)) || 0; } catch { /* ask */ }
  if (libraryState()?.code) schedule(15_000);
  else if (Date.now() - lastAsked > 3_600_000) {
    try { localStorage.setItem(key, String(Date.now())); } catch { /* fine */ }
    void refreshLibrary().then((st) => { if (st.code) schedule(15_000); }).catch(() => undefined);
  }

  let lastTake = 0;
  let recheckedEnded = false;
  const look = () => {
    if (document.visibilityState !== 'visible') return;
    // The owner of a both-ways library looks for what followers wrote.
    if (libraryState()?.collab && Date.now() - lastTake > 45_000) {
      lastTake = Date.now();
      void takeFromFollowers().catch(() => undefined);
    }
    const all = getFollows();
    const shouldRecheckEnded = !recheckedEnded && all.some((f) => f.ended);
    const live = all.filter((f) => !f.ended);
    if (!live.length && !shouldRecheckEnded) return;
    if (!shouldRecheckEnded && Date.now() - lastCheck < CHECK) return;
    lastCheck = Date.now();
    if (shouldRecheckEnded) recheckedEnded = true;
    void checkFollows({ recheckEnded: shouldRecheckEnded });
  };
  window.setTimeout(look, 4000);
  window.setInterval(look, 15_000);
  // Coming back to the app looks at once.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastCheck > 20_000) lastCheck = 0;
    look();
  });
}

// ---- a code in the address (leafpage.app/?code=…) ------------------------------
const PENDING = 'reader.pendingCode';

/** Keeps a code from the address for later (signing in first goes through Google and back), and tidies the address. */
export function stashCodeFromAddress() {
  const params = new URLSearchParams(location.search);
  const code = cleanCode(params.get('code') ?? '');
  if (!params.has('code')) return;
  if (code) {
    try { sessionStorage.setItem(PENDING, code); } catch { /* it just won't open by itself */ }
  }
  params.delete('code');
  const rest = params.toString();
  history.replaceState(history.state, '', location.pathname + (rest ? `?${rest}` : '') + location.hash);
}

/** The code waiting to be opened, once (then it's forgotten). */
export function takePendingCode() {
  try {
    const code = sessionStorage.getItem(PENDING);
    sessionStorage.removeItem(PENDING);
    return code ? cleanCode(code) : null;
  } catch {
    return null;
  }
}
