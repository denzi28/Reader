// Share codes. Someone signed in can hand a document (with their ink, book
// marks and page notes) to someone else as a short code, or keep their whole
// library shared under one code that friends follow.
//
// The files go up from the browser straight into Vercel Blob (client uploads,
// so they skip the function's body limit); this function only hands out upload
// tokens and keeps the small list of what a code holds (its manifest).
//
//   POST /api/auth/share/upload   ← @vercel/blob/client upload() asks here for a token
//   POST /api/auth/share/copy     → { url, size }   copies a file from the caller's Google Drive (their
//                                   access token in X-Drive-Token), so the phone needn't send it again
//   POST /api/auth/share/text     → { urls }         small files (ink, notes) sent together in one go
//   POST /api/auth/share/doc      → { code, expires }   a code for a few documents, gone after 7 days
//   GET  /api/auth/share/get?code → the manifest behind a code
//   GET  /api/auth/share/library  → { code, items } of the caller's shared library (code null when off)
//   POST /api/auth/share/library  → publishes the caller's library list; makes a code the first time
//   POST /api/auth/share/rotate   → a new code for the library; the old one stops working
//   POST /api/auth/share/stop     → stops sharing the library; its files are removed
//   GET  /api/auth/share/cleanup  ← the daily cron: removes library files no list mentions
//
// Blob layout: d/… document-code files (deleted by Blob itself after 7 days),
// l/… library files, s/<CODE>.json manifests, o/<owner>.json the owner's
// library code (owner = an HMAC of the Google id, never the id itself).
// The session cookie is read the same way as in auth.ts (keep the two in step).
// /api/auth/share/:action is rewritten to this file in vercel.json.

import { del, get, head, list, put } from '@vercel/blob';
import { handleUpload, type HandleUploadBody } from '@vercel/blob/client';

declare const process: { env: Record<string, string | undefined> };

const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET ?? '';
const SESSION_SECRET = process.env.SESSION_SECRET ?? '';
const BLOB_TOKEN = process.env.BLOB_READ_WRITE_TOKEN ?? '';
const SESSION = 'tr_session';

const MB = 1024 * 1024;
/** What one document code may hold. */
export const DOC_LIMIT = 100 * MB;
/** What one shared library may hold. */
export const LIBRARY_LIMIT = 1024 * MB;
const DOC_DAYS = 7;
const DAY = 24 * 3600 * 1000;
const MAX_ITEMS = 2000;
/** Codes: 8 letters and digits that can't be mistaken for each other. */
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const CODE = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/;

export interface ShareItem {
  id: string;
  name: string;
  kind?: 'epub' | 'note';
  pages: number;
  author?: string;
  notebook?: boolean;
  attached?: { doc: string; page: number; name: string };
  /** When the document last changed (its updatedAt). */
  at: number;
  /** A fingerprint of the file, so a follower can tell when it changed. */
  fp?: string;
  /** The file (PDF, ePub or the note's text) and its size. */
  file: string;
  size: number;
  /** The ink log (strokes, book marks) as JSON, and when it last changed. */
  ink?: string;
  inkSize?: number;
  inkAt?: number;
  /** Receipts for files this server stored itself (copy, text): their size, signed, so they needn't be looked up. Not kept. */
  fileSig?: string;
  inkSig?: string;
}

export interface Manifest {
  v: 1;
  kind: 'doc' | 'lib';
  /** The sharer's first name, shown to whoever opens the code. */
  by?: string;
  created: number;
  updated: number;
  expires?: number;
  items: ShareItem[];
}

// ---- storage (swappable so it can be tried without a real store) ----------
export interface Store {
  /** `cached`: a copy up to a minute old will do. */
  read(pathname: string, cached?: boolean): Promise<unknown | null>;
  write(pathname: string, body: unknown, ttlDays?: number): Promise<void>;
  exists(pathname: string): Promise<boolean>;
  /** Real size of an uploaded file, or null when it isn't there. */
  size(url: string): Promise<number | null>;
  remove(urlsOrPathnames: string[]): Promise<void>;
  /** Every file under a folder, with when it was stored. */
  listAll(prefix: string): Promise<{ url: string; pathname: string; uploadedAt: number }[]>;
  /** Stores a file under a new name next to `pathname`; returns its address. */
  putFile(pathname: string, body: ReadableStream<Uint8Array> | string, contentType: string, options: { ttlDays?: number; big?: boolean }): Promise<string>;
  uploadToken(request: Request, body: HandleUploadBody, check: (pathname: string, payload: string | null) => Promise<UploadRules>): Promise<unknown>;
}
interface UploadRules {
  addRandomSuffix: boolean;
  maximumSizeInBytes: number;
  allowedContentTypes: string[];
  cacheControlMaxAge: number;
  ttlDays?: number;
}

const blobStore: Store = {
  async read(pathname, cached) {
    try {
      const res = await get(pathname, { access: 'public', useCache: Boolean(cached), token: BLOB_TOKEN });
      if (!res || res.statusCode !== 200) return null;
      return await new Response(res.stream).json();
    } catch {
      return null;
    }
  },
  async write(pathname, body, ttlDays) {
    await put(pathname, JSON.stringify(body), {
      access: 'public',
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: 'application/json',
      cacheControlMaxAge: 60,
      token: BLOB_TOKEN,
      ...(ttlDays ? { ttlDays } : {}),
    });
  },
  async exists(pathname) {
    try {
      await head(pathname, { token: BLOB_TOKEN });
      return true;
    } catch {
      return false;
    }
  },
  async size(url) {
    try {
      return (await head(url, { token: BLOB_TOKEN })).size;
    } catch {
      return null;
    }
  },
  async remove(list) {
    if (list.length) await del(list, { token: BLOB_TOKEN }).catch(() => undefined);
  },
  async listAll(prefix) {
    const out: { url: string; pathname: string; uploadedAt: number }[] = [];
    let cursor: string | undefined;
    do {
      const page = await list({ prefix, cursor, limit: 1000, token: BLOB_TOKEN });
      for (const b of page.blobs) out.push({ url: b.url, pathname: b.pathname, uploadedAt: new Date(b.uploadedAt).getTime() });
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    return out;
  },
  async putFile(pathname, body, contentType, { ttlDays, big }) {
    const out = await put(pathname, body, {
      access: 'public',
      addRandomSuffix: true,
      contentType,
      cacheControlMaxAge: 365 * 24 * 3600,
      multipart: Boolean(big),
      token: BLOB_TOKEN,
      ...(ttlDays ? { ttlDays } : {}),
    });
    return out.url;
  },
  uploadToken(request, body, check) {
    return handleUpload({
      token: BLOB_TOKEN,
      request,
      body,
      onBeforeGenerateToken: async (pathname, payload) => check(pathname, payload),
    });
  },
};

let store: Store = blobStore;
/** For trying this out locally with a store kept in memory. */
export function useStore(s: Store) {
  store = s;
}

// ---- helpers (the session is read exactly as auth.ts seals it) -------------
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function cookies(request: Request) {
  const out: Record<string, string> = {};
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function origin(request: Request) {
  const url = new URL(request.url);
  const proto = request.headers.get('x-forwarded-proto') ?? url.protocol.replace(':', '');
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host') ?? url.host;
  return `${proto}://${host}`;
}

/** Only accept writes made by the app itself. */
function sameOrigin(request: Request) {
  const from = request.headers.get('origin');
  return request.headers.get('x-reader') === '1' && (!from || from === origin(request));
}

const fromB64url = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

let keyPromise: Promise<CryptoKey> | null = null;
const sessionKey = () =>
  (keyPromise ??= (async () => {
    const raw = SESSION_SECRET
      ? fromB64url(SESSION_SECRET)
      : new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`reader-session:${CLIENT_SECRET}`)));
    return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  })());

/** The signed-in person's Google id, from the session cookie. */
async function signedIn(request: Request): Promise<string | null> {
  const value = cookies(request)[SESSION];
  if (!value) return null;
  try {
    const bytes = fromB64url(value);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, await sessionKey(), bytes.slice(12));
    const s = JSON.parse(new TextDecoder().decode(plain)) as { uid?: string; rt?: string };
    return s.uid ?? null;
  } catch {
    return null;
  }
}

let ownerKeyPromise: Promise<CryptoKey> | null = null;
async function ownerKey(uid: string) {
  ownerKeyPromise ??= (async () => {
    const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`reader-share:${CLIENT_SECRET}`));
    return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  })();
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', await ownerKeyPromise, new TextEncoder().encode(uid)));
  return Array.from(mac.slice(0, 20), (b) => b.toString(16).padStart(2, '0')).join('');
}

let receiptKeyPromise: Promise<CryptoKey> | null = null;
/** A signature for a file this server stored, and its size: proof enough to skip asking the store. */
async function receipt(url: string, size: number) {
  receiptKeyPromise ??= (async () => {
    const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`reader-share-receipt:${CLIENT_SECRET}`));
    return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  })();
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', await receiptKeyPromise, new TextEncoder().encode(`${url}|${size}`)));
  return Array.from(mac.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => ALPHABET[b % 32]).join('');
}

/** "abcd-2345", "ABCD 2345" → "ABCD2345"; null when it can't be a code. */
export function cleanCode(raw: string | null | undefined) {
  const code = (raw ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  return CODE.test(code) ? code : null;
}

async function freshCode() {
  for (let i = 0; i < 5; i++) {
    const code = newCode();
    if (!(await store.exists(`s/${code}.json`))) return code;
  }
  throw new Error('no_code');
}

/**
 * Only addresses in Vercel Blob, under the right folder. Whether a file is really
 * in this store is then proved by a receipt from this server or by asking the store.
 */
function fileOk(url: unknown, prefix: 'd' | 'l'): url is string {
  if (typeof url !== 'string' || url.length > 400) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname.endsWith('.public.blob.vercel-storage.com') && u.pathname.startsWith(`/${prefix}/`);
  } catch {
    return false;
  }
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

/** Keeps only the fields a manifest item may have, or null when it's unusable. */
function cleanItem(raw: unknown, prefix: 'd' | 'l'): ShareItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id, 80);
  const name = str(r.name, 300);
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id) || !name || !fileOk(r.file, prefix)) return null;
  const item: ShareItem = { id, name, pages: Math.max(1, num(r.pages)), at: num(r.at), file: r.file, size: num(r.size) };
  const fileSig = str(r.fileSig, 64);
  if (fileSig) item.fileSig = fileSig;
  if (r.kind === 'epub' || r.kind === 'note') item.kind = r.kind;
  const fp = str(r.fp, 100);
  if (fp) item.fp = fp;
  if (r.notebook === true) item.notebook = true;
  const author = str(r.author, 200);
  if (author) item.author = author;
  const a = r.attached as Record<string, unknown> | undefined;
  if (a && typeof a === 'object' && typeof a.doc === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(a.doc)) {
    item.attached = { doc: a.doc, page: num(a.page), name: str(a.name, 300) ?? '' };
  }
  if (r.ink !== undefined) {
    if (!fileOk(r.ink, prefix)) return null;
    item.ink = r.ink;
    item.inkSize = num(r.inkSize);
    item.inkAt = num(r.inkAt);
    const inkSig = str(r.inkSig, 64);
    if (inkSig) item.inkSig = inkSig;
  }
  return item;
}

async function body(request: Request): Promise<{ items?: unknown; by?: unknown }> {
  try {
    return (await request.json()) as { items?: unknown; by?: unknown };
  } catch {
    return {};
  }
}

function cleanItems(raw: unknown, prefix: 'd' | 'l') {
  if (!Array.isArray(raw) || raw.length > MAX_ITEMS) return null;
  const items: ShareItem[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    const item = cleanItem(r, prefix);
    if (!item) return null;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
  }
  return items;
}

/**
 * Puts the real size on every file the caller says they uploaded (a file not
 * there is an error), reusing what an earlier manifest already measured.
 */
async function measure(items: ShareItem[], known: Map<string, number>) {
  // Sizes come from the earlier list, from this server's own receipts, or, for files
  // the browser sent itself, from the store: a few lookups at a time, each tried twice.
  const lookups: { url: string; set: (n: number) => void }[] = [];
  for (const item of items) {
    const sizeOf = async (url: string, claimed: number, sig: string | undefined, set: (n: number) => void) => {
      const have = known.get(url);
      if (have !== undefined) return set(have);
      if (sig && sig === (await receipt(url, claimed))) return set(claimed);
      lookups.push({ url, set });
    };
    await sizeOf(item.file, item.size, item.fileSig, (n) => { item.size = n; });
    if (item.ink) await sizeOf(item.ink, item.inkSize ?? 0, item.inkSig, (n) => { item.inkSize = n; });
    delete item.fileSig;
    delete item.inkSig;
  }
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, lookups.length) }, async () => {
    while (next < lookups.length) {
      const { url, set } = lookups[next++];
      let size = await store.size(url);
      if (size === null) {
        await new Promise((res) => setTimeout(res, 800));
        size = await store.size(url);
      }
      if (size === null) throw new Error('missing_file');
      set(size);
    }
  }));
  let total = 0;
  for (const item of items) total += item.size + (item.inkSize ?? 0);
  return total;
}

const filesOf = (m: Manifest | null) => (m ? m.items.flatMap((i) => (i.ink ? [i.file, i.ink] : [i.file])) : []);

async function readManifest(code: string, cached = false) {
  const m = (await store.read(`s/${code}.json`, cached)) as Manifest | null;
  if (!m || m.v !== 1 || !Array.isArray(m.items)) return null;
  if (m.expires && m.expires < Date.now()) return null;
  return m;
}

async function libraryCode(owner: string) {
  const o = (await store.read(`o/${owner}.json`)) as { code?: string } | null;
  return cleanCode(o?.code);
}

// ---- actions --------------------------------------------------------------
async function upload(request: Request) {
  const uid = await signedIn(request);
  if (!uid) return json({ error: 'signed_out' }, 401);
  let payload: HandleUploadBody;
  try {
    payload = (await request.json()) as HandleUploadBody;
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
  if (payload.type !== 'blob.generate-client-token') return json({ error: 'bad_request' }, 400);
  try {
    const out = await store.uploadToken(request, payload, async (pathname, kind) => {
      const m = /^(d|l)\/[A-Za-z0-9._-]{1,120}$/.exec(pathname);
      if (!m || m[1] !== kind) throw new Error('bad_path');
      const doc = kind === 'd';
      return {
        addRandomSuffix: true,
        maximumSizeInBytes: doc ? DOC_LIMIT : LIBRARY_LIMIT,
        allowedContentTypes: ['application/pdf', 'application/epub+zip', 'application/json', 'text/markdown', 'text/plain'],
        cacheControlMaxAge: 365 * 24 * 3600, // every upload gets a new name, so it never changes
        ...(doc ? { ttlDays: DOC_DAYS + 1 } : {}),
      };
    });
    return json(out);
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
}

const TYPES: Record<string, string> = { pdf: 'application/pdf', epub: 'application/epub+zip', md: 'text/markdown', json: 'application/json' };
const NAME = /^[A-Za-z0-9_-]{1,60}$/;

/** Copies one file from the caller's Google Drive (Leafpage's own folder there) into the store. */
async function copy(request: Request) {
  const uid = await signedIn(request);
  if (!uid) return json({ error: 'signed_out' }, 401);
  const token = request.headers.get('x-drive-token') ?? '';
  const b = (await request.json().catch(() => ({}))) as { prefix?: string; drive?: string; name?: string; ext?: string };
  const prefix = b.prefix === 'd' || b.prefix === 'l' ? b.prefix : null;
  if (!prefix || !token || token.length > 4096 || !/^[A-Za-z0-9_-]{10,200}$/.test(b.drive ?? '') || !NAME.test(b.name ?? '') || !TYPES[b.ext ?? '']) {
    return json({ error: 'bad_request' }, 400);
  }
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${b.drive}?alt=media`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok || !res.body) {
    console.warn(`share/copy: Drive answered ${res.status}`);
    return json({ error: 'drive', status: res.status }, 502);
  }
  const size = Number(res.headers.get('content-length')) || 0;
  const limit = prefix === 'd' ? DOC_LIMIT : LIBRARY_LIMIT;
  if (size > limit) {
    await res.body.cancel().catch(() => undefined);
    return json({ error: 'too_big', limit }, 413);
  }
  const url = await store.putFile(`${prefix}/${b.name}.${b.ext}`, res.body, TYPES[b.ext!], {
    ttlDays: prefix === 'd' ? DOC_DAYS + 1 : undefined,
    big: size > 30 * MB,
  });
  return json({ url, size, sig: await receipt(url, size) });
}

/** Small files (ink, typed notes) in one request instead of two each. */
async function texts(request: Request) {
  const uid = await signedIn(request);
  if (!uid) return json({ error: 'signed_out' }, 401);
  const b = (await request.json().catch(() => ({}))) as { prefix?: string; files?: { name?: string; ext?: string; text?: string }[] };
  const prefix = b.prefix === 'd' || b.prefix === 'l' ? b.prefix : null;
  const files = Array.isArray(b.files) ? b.files : [];
  if (!prefix || !files.length || files.length > 100) return json({ error: 'bad_request' }, 400);
  for (const f of files) {
    if (!NAME.test(f.name ?? '') || (f.ext !== 'json' && f.ext !== 'md') || typeof f.text !== 'string' || f.text.length > 3 * MB) return json({ error: 'bad_request' }, 400);
  }
  const urls: string[] = new Array(files.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(6, files.length) }, async () => {
    while (next < files.length) {
      const i = next++;
      const f = files[i];
      urls[i] = await store.putFile(`${prefix}/${f.name}.${f.ext}`, f.text!, TYPES[f.ext!], { ttlDays: prefix === 'd' ? DOC_DAYS + 1 : undefined });
    }
  }));
  const sizes = files.map((f) => new TextEncoder().encode(f.text!).length);
  return json({ urls, sizes, sigs: await Promise.all(urls.map((u, i) => receipt(u, sizes[i]))) });
}

async function shareDoc(request: Request) {
  const uid = await signedIn(request);
  if (!uid) return json({ error: 'signed_out' }, 401);
  const b = await body(request);
  const items = cleanItems(b.items, 'd');
  if (!items?.length || items.length > 50) return json({ error: 'bad_request' }, 400);
  let total: number;
  try {
    total = await measure(items, new Map());
  } catch (err) {
    console.warn('share: a listed file could not be measured:', err instanceof Error ? err.message : err);
    return json({ error: 'missing_file' }, 400);
  }
  if (total > DOC_LIMIT) {
    await store.remove(filesOf({ items } as Manifest));
    return json({ error: 'too_big', limit: DOC_LIMIT }, 413);
  }
  const now = Date.now();
  const code = await freshCode();
  const m: Manifest = { v: 1, kind: 'doc', by: str(b.by, 60), created: now, updated: now, expires: now + DOC_DAYS * DAY, items };
  await store.write(`s/${code}.json`, m, DOC_DAYS + 1);
  return json({ code, expires: m.expires });
}

async function getShare(request: Request) {
  const code = cleanCode(new URL(request.url).searchParams.get('code'));
  if (!code) return json({ error: 'not_found' }, 404);
  const m = await readManifest(code, true);
  if (!m) return json({ error: 'not_found' }, 404);
  return json({ code, ...m });
}

async function myLibrary(request: Request) {
  const uid = await signedIn(request);
  if (!uid) return json({ error: 'signed_out' }, 401);
  const code = await libraryCode(await ownerKey(uid));
  const m = code ? await readManifest(code) : null;
  return json({ code: m ? code : null, items: m?.items ?? [], updated: m?.updated ?? null, limit: LIBRARY_LIMIT });
}

async function publishLibrary(request: Request) {
  const uid = await signedIn(request);
  if (!uid) return json({ error: 'signed_out' }, 401);
  const b = await body(request);
  const items = cleanItems(b.items, 'l');
  if (!items) return json({ error: 'bad_request' }, 400);
  const owner = await ownerKey(uid);
  let code = await libraryCode(owner);
  const before = code ? await readManifest(code) : null;
  const known = new Map<string, number>();
  for (const i of before?.items ?? []) {
    known.set(i.file, i.size);
    if (i.ink) known.set(i.ink, i.inkSize ?? 0);
  }
  let total: number;
  try {
    total = await measure(items, known);
  } catch (err) {
    console.warn('share: a listed file could not be measured:', err instanceof Error ? err.message : err);
    return json({ error: 'missing_file' }, 400);
  }
  if (total > LIBRARY_LIMIT) {
    const kept = new Set(filesOf(before));
    await store.remove(filesOf({ items } as Manifest).filter((u) => !kept.has(u)));
    return json({ error: 'too_big', limit: LIBRARY_LIMIT, size: total }, 413);
  }
  const now = Date.now();
  if (!code || !before) {
    code = await freshCode();
    await store.write(`o/${owner}.json`, { code });
  }
  const m: Manifest = { v: 1, kind: 'lib', by: str(b.by, 60), created: before?.created ?? now, updated: now, items };
  await store.write(`s/${code}.json`, m);
  // Files the library no longer lists are removed.
  const listed = new Set(filesOf(m));
  await store.remove(filesOf(before).filter((u) => !listed.has(u)));
  return json({ code, size: total, limit: LIBRARY_LIMIT, updated: now });
}

async function rotate(request: Request) {
  const uid = await signedIn(request);
  if (!uid) return json({ error: 'signed_out' }, 401);
  const owner = await ownerKey(uid);
  const old = await libraryCode(owner);
  const m = old ? await readManifest(old) : null;
  if (!old || !m) return json({ error: 'not_sharing' }, 404);
  const code = await freshCode();
  await store.write(`s/${code}.json`, { ...m, updated: Date.now() });
  await store.write(`o/${owner}.json`, { code });
  await store.remove([`s/${old}.json`]);
  return json({ code });
}

async function stop(request: Request) {
  const uid = await signedIn(request);
  if (!uid) return json({ error: 'signed_out' }, 401);
  const owner = await ownerKey(uid);
  const code = await libraryCode(owner);
  const m = code ? await readManifest(code) : null;
  await store.remove([...filesOf(m), ...(code ? [`s/${code}.json`] : []), `o/${owner}.json`]);
  return json({ ok: true });
}

/**
 * Once a day (vercel.json crons): removes library files that no list mentions,
 * left by a send that stopped half-way. Files younger than 6 hours are left alone,
 * as a send may still be on its way. Document-code files expire by themselves.
 */
async function cleanup(request: Request) {
  const secret = process.env.CRON_SECRET;
  const auth = request.headers.get('authorization') ?? '';
  if (secret ? auth !== `Bearer ${secret}` : !/vercel-cron/i.test(request.headers.get('user-agent') ?? '')) {
    return json({ error: 'forbidden' }, 403);
  }
  const listed = new Set<string>();
  for (const m of await store.listAll('s/')) {
    const code = cleanCode(m.pathname.slice(2, -5));
    const manifest = code ? await readManifest(code) : null;
    for (const u of filesOf(manifest)) listed.add(u);
  }
  const old = Date.now() - 6 * 3600_000;
  const orphans = (await store.listAll('l/')).filter((b) => b.uploadedAt < old && !listed.has(b.url)).map((b) => b.url);
  await store.remove(orphans);
  return json({ removed: orphans.length });
}

const action = (request: Request) => new URL(request.url).searchParams.get('action');
const ready = () => Boolean(BLOB_TOKEN && CLIENT_SECRET) || store !== blobStore;

export async function GET(request: Request): Promise<Response> {
  if (!ready()) return json({ error: 'not_configured' }, 501);
  const a = action(request);
  if (a === 'get') return getShare(request);
  if (a === 'library') return myLibrary(request);
  if (a === 'cleanup') return cleanup(request);
  return json({ error: 'not_found' }, 404);
}

export async function POST(request: Request): Promise<Response> {
  if (!ready()) return json({ error: 'not_configured' }, 501);
  if (!sameOrigin(request)) return json({ error: 'forbidden' }, 403);
  const a = action(request);
  try {
    if (a === 'upload') return await upload(request);
    if (a === 'copy') return await copy(request);
    if (a === 'text') return await texts(request);
    if (a === 'doc') return await shareDoc(request);
    if (a === 'library') return await publishLibrary(request);
    if (a === 'rotate') return await rotate(request);
    if (a === 'stop') return await stop(request);
    return json({ error: 'not_found' }, 404);
  } catch (err) {
    // Kept in the function's logs (no document contents, only what went wrong).
    console.error(`share/${a} failed:`, err instanceof Error ? `${err.name}: ${err.message}` : err);
    return json({ error: 'unavailable', detail: err instanceof Error ? err.name : 'error' }, 503);
  }
}
