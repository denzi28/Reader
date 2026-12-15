// Share codes. Someone signed in can hand a document (with their ink, book
// marks and page notes) to someone else as a short code, or keep their whole
// library shared under one code that friends follow.
//
// The files go up from the browser straight into the store (so they skip the
// function's body limit); this function hands out upload addresses and keeps the
// small list of what a code holds (its manifest). The store is Cloudflare R2 when
// SHARE_STORE=r2 (and its R2_* settings are there), Vercel Blob otherwise; with R2,
// what is still in Vercel Blob from before stays readable and moves over as the
// owner's devices send again.
//
//   POST /api/auth/share/upload-url → R2: a signed address to PUT one file to; Blob: { mode: 'blob' }
//   POST /api/auth/share/upload   ← @vercel/blob/client upload() asks here for a token (Blob only)
//   POST /api/auth/share/copy     → { url, size }   copies a file from the caller's Google Drive (their
//                                   access token in X-Drive-Token), so the phone needn't send it again
//   POST /api/auth/share/text     → { urls }         small files (ink, notes) sent together in one go
//   POST /api/auth/share/doc      → { code, expires }   a code for a few documents, gone after 7 days
//   GET  /api/auth/share/get?code → the manifest behind a code
//   GET  /api/auth/share/library  → { code, items } of the caller's shared library (code null when off)
//   POST /api/auth/share/library  → publishes the caller's library list; makes a code the first time
//   POST /api/auth/share/rotate   → a new code for the library; the old one stops working
//   POST /api/auth/share/stop     → stops sharing the library; its files are removed
//   GET  /api/auth/share/cleanup  ← the daily cron: removes library files no list mentions, and what
//                                   followers sent to libraries no longer shared
//   POST /api/auth/share/settings → { collab } turns "both ways" on or off for the caller's library
//   POST /api/auth/share/contribute → a follower sends their ink on a both-ways library's documents
//   GET  /api/auth/share/contribs → the owner's view of what followers sent (signed addresses)
//   POST /api/auth/share/follow   → counts the caller among a library's followers (f/<CODE>/<key>.json, no names)
//   POST /api/auth/share/unfollow → stops counting them
//   GET  /api/auth/share/r2check  → tries every R2 step once (sets the bucket's CORS and clean-up rules)
//
// Layout: d/… document-code files (deleted by the store itself after 7-8 days),
// l/… library files, s/<CODE>.json manifests, o/<owner>.json the owner's
// library code (owner = an HMAC of the Google id, never the id itself).
// The session cookie is read the same way as in auth.ts (keep the two in step).
// /api/auth/share/:action is rewritten to this file in vercel.json.

import { del, get, head, list, put } from '@vercel/blob';
import { handleUpload, type HandleUploadBody } from '@vercel/blob/client';
import { AwsV4Signer } from 'aws4fetch';

declare const process: { env: Record<string, string | undefined> };

const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET ?? '';
const SESSION_SECRET = process.env.SESSION_SECRET ?? '';
const BLOB_TOKEN = process.env.BLOB_READ_WRITE_TOKEN ?? '';
const R2 = {
  account: process.env.R2_ACCOUNT_ID ?? '',
  bucket: process.env.R2_BUCKET ?? '',
  key: process.env.R2_ACCESS_KEY_ID ?? '',
  secret: process.env.R2_SECRET_ACCESS_KEY ?? '',
};
const r2Ready = () => Boolean(R2.account && R2.bucket && R2.key && R2.secret);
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
  /** Both ways: people following the library may send their notes on its documents back. */
  collab?: boolean;
}

/** What one follower sent back to a library shared both ways: their ink per document. */
interface Contribution {
  by?: string;
  updated: number;
  docs: Record<string, { ink: string; inkAt: number }>;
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
  /** R2: a signed address the browser can PUT one new file to, and the file's reference. */
  uploadUrl?(pathname: string): Promise<{ ref: string; url: string }>;
  /** An address a browser can fetch a stored file from (R2 files: signed, for a while). */
  downloadUrl(ref: string): Promise<string>;
  readonly kind: 'blob' | 'r2';
}
interface UploadRules {
  addRandomSuffix: boolean;
  maximumSizeInBytes: number;
  allowedContentTypes: string[];
  cacheControlMaxAge: number;
  ttlDays?: number;
}

const blobStore: Store = {
  kind: 'blob',
  async downloadUrl(ref) {
    return ref;
  },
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

// ---- Cloudflare R2 (S3-compatible), with files from Vercel Blob still readable ----
const R2_REF = /^r2:((?:d|l|s|o|t)\/[A-Za-z0-9._-]{1,160})$/;
/** c/<CODE>/<follower>.json: what one follower sent back; their ink files sit next to it. */
const CONTRIB = /^c\/([23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8})\/([0-9a-f]{40})\.json$/;
const isR2 = (ref: string) => ref.startsWith('r2:');
const r2Url = (key: string, query = '') => `https://${R2.account}.r2.cloudflarestorage.com/${R2.bucket}/${key}${query}`;

async function r2Sign(method: string, url: string, headers: Record<string, string> = {}, signQuery = false) {
  return new AwsV4Signer({
    method,
    url,
    headers: { ...headers, ...(signQuery ? {} : { 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' }) },
    accessKeyId: R2.key,
    secretAccessKey: R2.secret,
    service: 's3',
    region: 'auto',
    signQuery,
  }).sign();
}

/** One signed request to R2. A body that streams is sent as it comes. */
async function r2(method: string, key: string, init: { query?: string; body?: BodyInit | ReadableStream<Uint8Array> | null; headers?: Record<string, string> } = {}) {
  const signed = await r2Sign(method, r2Url(key, init.query ?? ''), init.headers ?? {});
  const stream = typeof ReadableStream !== 'undefined' && init.body instanceof ReadableStream;
  return fetch(signed.url, {
    method,
    headers: signed.headers,
    body: init.body as BodyInit | null | undefined,
    ...(stream ? { duplex: 'half' } : {}),
  } as RequestInit);
}

const randomTail = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
/** "l/abc.pdf" → "l/abc-k3x9fq.pdf": every file gets a new name, so it never changes. */
const freshKey = (pathname: string) => {
  const dot = pathname.lastIndexOf('.');
  return `${pathname.slice(0, dot)}-${randomTail()}${pathname.slice(dot)}`;
};

async function md5Base64(text: string) {
  const name = 'node:crypto';
  const { createHash } = (await import(/* @vite-ignore */ name)) as { createHash: (a: string) => { update: (t: string) => { digest: (e: string) => string } } };
  return createHash('md5').update(text).digest('base64');
}

/** Lets the browser send and fetch files directly (CORS), and has R2 delete document-code files after 8 days. */
async function r2Setup() {
  const cors = '<?xml version="1.0" encoding="UTF-8"?><CORSConfiguration><CORSRule><AllowedOrigin>*</AllowedOrigin><AllowedMethod>GET</AllowedMethod><AllowedMethod>PUT</AllowedMethod><AllowedMethod>HEAD</AllowedMethod><AllowedHeader>*</AllowedHeader><ExposeHeader>ETag</ExposeHeader><MaxAgeSeconds>86400</MaxAgeSeconds></CORSRule></CORSConfiguration>';
  const life = `<?xml version="1.0" encoding="UTF-8"?><LifecycleConfiguration><Rule><ID>document-codes</ID><Filter><Prefix>d/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>${DOC_DAYS + 1}</Days></Expiration></Rule><Rule><ID>unfinished-uploads</ID><Filter><Prefix></Prefix></Filter><Status>Enabled</Status><AbortIncompleteMultipartUpload><DaysAfterInitiation>2</DaysAfterInitiation></AbortIncompleteMultipartUpload></Rule></LifecycleConfiguration>`;
  const out: Record<string, string> = {};
  for (const [name, xml] of [['cors', cors], ['lifecycle', life]] as const) {
    const res = await r2('PUT', '', { query: `?${name}`, body: xml, headers: { 'content-type': 'application/xml', 'content-md5': await md5Base64(xml) } });
    out[name] = res.ok ? 'ok' : `${res.status} ${(await res.text()).slice(0, 300)}`;
  }
  return out;
}
let setupDone: Promise<unknown> | null = null;

const r2Store: Store = {
  kind: 'r2',
  async read(pathname, cached) {
    const res = await r2('GET', pathname);
    if (res.ok) return res.json().catch(() => null);
    await res.body?.cancel().catch(() => undefined);
    // Lists and owners kept in Vercel Blob before the move are still found there.
    return BLOB_TOKEN && /^(s|o)\//.test(pathname) ? blobStore.read(pathname, cached) : null;
  },
  async write(pathname, body) {
    const res = await r2('PUT', pathname, { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    if (!res.ok) throw new Error(`r2 write ${res.status}`);
  },
  async exists(pathname) {
    const res = await r2('HEAD', pathname);
    if (res.ok) return true;
    return BLOB_TOKEN ? blobStore.exists(pathname) : false;
  },
  async size(ref) {
    if (!isR2(ref)) return BLOB_TOKEN ? blobStore.size(ref) : null;
    const res = await r2('HEAD', ref.slice(3));
    return res.ok ? Number(res.headers.get('content-length')) || 0 : null;
  },
  async remove(list) {
    const here = list.filter((x) => isR2(x) || !x.startsWith('https:')).map((x) => (isR2(x) ? x.slice(3) : x));
    const there = list.filter((x) => !isR2(x));
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(8, here.length) }, async () => {
      while (next < here.length) await r2('DELETE', here[next++]).then((r) => r.body?.cancel()).catch(() => undefined);
    }));
    if (BLOB_TOKEN && there.length) await blobStore.remove(there);
  },
  async listAll(prefix) {
    const out: { url: string; pathname: string; uploadedAt: number }[] = [];
    let token = '';
    do {
      const res = await r2('GET', '', { query: `?list-type=2&max-keys=1000&prefix=${encodeURIComponent(prefix)}${token ? `&continuation-token=${encodeURIComponent(token)}` : ''}` });
      if (!res.ok) throw new Error(`r2 list ${res.status}`);
      const xml = await res.text();
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = /<Key>([^<]+)<\/Key>/.exec(m[1])?.[1].replace(/&amp;/g, '&') ?? '';
        const when = Date.parse(/<LastModified>([^<]+)<\/LastModified>/.exec(m[1])?.[1] ?? '') || 0;
        if (key) out.push({ url: `r2:${key}`, pathname: key, uploadedAt: when });
      }
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] ?? '' : '';
    } while (token);
    // What is still in Vercel Blob is found (and cleaned up) too.
    if (BLOB_TOKEN) out.push(...(await blobStore.listAll(prefix).catch(() => [])));
    return out;
  },
  async putFile(pathname, body, contentType, { big }) {
    const key = freshKey(pathname);
    let payload: BodyInit | ReadableStream<Uint8Array> = body;
    const headers: Record<string, string> = { 'content-type': contentType };
    if (typeof body !== 'string' && !big) payload = await new Response(body).arrayBuffer(); // small: send in one piece
    else if (typeof body !== 'string') headers['content-length'] = String(bigLength.get(body) ?? '');
    if (headers['content-length'] === '') delete headers['content-length'];
    const res = await r2('PUT', key, { body: payload, headers });
    if (!res.ok) throw new Error(`r2 put ${res.status} ${(await res.text()).slice(0, 200)}`);
    return `r2:${key}`;
  },
  uploadToken() {
    throw new Error('not with r2');
  },
  async uploadUrl(pathname) {
    await (setupDone ??= r2Setup().catch((err) => { setupDone = null; console.error('share/r2: setup failed', err); }));
    const key = freshKey(pathname);
    const signed = await r2Sign('PUT', r2Url(key, '?X-Amz-Expires=3600'), {}, true);
    return { ref: `r2:${key}`, url: signed.url.toString() };
  },
  async downloadUrl(ref) {
    if (!isR2(ref)) return ref;
    const signed = await r2Sign('GET', r2Url(ref.slice(3), '?X-Amz-Expires=43200'), {}, true);
    return signed.url.toString();
  },
};
/** The length of a big stream being copied, so R2 can take it as it comes. */
const bigLength = new WeakMap<object, number>();

let store: Store = process.env.SHARE_STORE === 'r2' && r2Ready() ? r2Store : blobStore;
/** For trying this out locally with a store kept in memory. */
export function useStore(s: Store) {
  store = s;
  testing = true;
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
 * Only files in the store (an R2 reference, or an address in Vercel Blob), under the right folder. Whether a file is really
 * in this store is then proved by a receipt from this server or by asking the store.
 */
function fileOk(url: unknown, prefix: 'd' | 'l'): url is string {
  if (typeof url !== 'string' || url.length > 400) return false;
  if (isR2(url)) return R2_REF.test(url) && url.startsWith(`r2:${prefix}/`);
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

/** R2: a signed address to send one file to, straight from the browser. Its size is checked when it is listed. */
async function uploadUrl(request: Request) {
  const uid = await signedIn(request);
  if (!uid) return json({ error: 'signed_out' }, 401);
  if (!store.uploadUrl) return json({ mode: 'blob' });
  const b = (await request.json().catch(() => ({}))) as { prefix?: string; name?: string; ext?: string; size?: number };
  const prefix = b.prefix === 'd' || b.prefix === 'l' ? b.prefix : null;
  if (!prefix || !NAME.test(b.name ?? '') || !TYPES[b.ext ?? '']) return json({ error: 'bad_request' }, 400);
  const limit = prefix === 'd' ? DOC_LIMIT : LIBRARY_LIMIT;
  if ((Number(b.size) || 0) > limit) return json({ error: 'too_big', limit }, 413);
  return json({ mode: 'r2', ...(await store.uploadUrl(`${prefix}/${b.name}.${b.ext}`)) });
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
  if (size) bigLength.set(res.body, size);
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
  const m = await readManifest(code, false);
  if (!m) return json({ error: 'not_found' }, 404);
  // Files in R2 are fetched through signed addresses that work for a while.
  const items = await Promise.all(m.items.map(async (i) => ({
    ...i,
    file: await store.downloadUrl(i.file),
    ...(i.ink ? { ink: await store.downloadUrl(i.ink) } : {}),
  })));
  return json({ code, ...m, items });
}

async function myLibrary(request: Request) {
  const uid = await signedIn(request);
  if (!uid) return json({ error: 'signed_out' }, 401);
  const code = await libraryCode(await ownerKey(uid));
  const m = code ? await readManifest(code) : null;
  const followers = m && code ? (await store.listAll(`f/${code}/`).catch(() => [])).length : 0;
  return json({ code: m ? code : null, items: m?.items ?? [], updated: m?.updated ?? null, limit: LIBRARY_LIMIT, store: store.kind, collab: Boolean(m?.collab), followers });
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
  const m: Manifest = { v: 1, kind: 'lib', by: str(b.by, 60), created: before?.created ?? now, updated: now, items, ...(before?.collab ? { collab: true } : {}) };
  await store.write(`s/${code}.json`, m);
  // Files the library no longer lists are removed.
  const listed = new Set(filesOf(m));
  await store.remove(filesOf(before).filter((u) => !listed.has(u)));
  return json({ code, size: total, limit: LIBRARY_LIMIT, updated: now, store: store.kind, collab: Boolean(m.collab) });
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
  // The old code's followers and what they sent back go with it.
  const gone = [...(await store.listAll(`c/${old}/`)), ...(await store.listAll(`f/${old}/`))].map((b) => b.url);
  await store.remove([`s/${old}.json`, ...gone]);
  return json({ code });
}

async function stop(request: Request) {
  const uid = await signedIn(request);
  if (!uid) return json({ error: 'signed_out' }, 401);
  const owner = await ownerKey(uid);
  const code = await libraryCode(owner);
  const m = code ? await readManifest(code) : null;
  const sentBack = code ? [...(await store.listAll(`c/${code}/`)), ...(await store.listAll(`f/${code}/`))].map((b) => b.url) : [];
  await store.remove([...filesOf(m), ...sentBack, ...(code ? [`s/${code}.json`] : []), `o/${owner}.json`]);
  return json({ ok: true });
}

// ---- both ways: what followers write comes back to the owner --------------------
async function settings(request: Request) {
  const uid = await signedIn(request);
  if (!uid) return json({ error: 'signed_out' }, 401);
  const code = await libraryCode(await ownerKey(uid));
  const m = code ? await readManifest(code) : null;
  if (!code || !m) return json({ error: 'not_sharing' }, 404);
  const b = (await request.json().catch(() => ({}))) as { collab?: unknown };
  m.collab = b.collab === true;
  if (!m.collab) delete m.collab;
  m.updated = Date.now();
  await store.write(`s/${code}.json`, m);
  return json({ collab: Boolean(m.collab), updated: m.updated });
}

/** Counts (or stops counting) the caller as following a library: a marker per person, no names. */
async function followMark(request: Request, on: boolean) {
  const uid = await signedIn(request);
  if (!uid) return json({ error: 'signed_out' }, 401);
  const b = (await request.json().catch(() => ({}))) as { code?: string };
  const code = cleanCode(b.code);
  if (!code) return json({ error: 'bad_request' }, 400);
  const path = `f/${code}/${await ownerKey(uid)}.json`;
  if (!on) {
    await store.remove([path]);
    return json({ ok: true });
  }
  const m = await readManifest(code, true);
  if (!m || m.kind !== 'lib') return json({ error: 'not_found' }, 404);
  if (!(await store.exists(path))) await store.write(path, { at: Date.now() });
  return json({ ok: true });
}

/** A follower of a both-ways library sends their ink on its documents (the whole log per document). */
async function contribute(request: Request) {
  const uid = await signedIn(request);
  if (!uid) return json({ error: 'signed_out' }, 401);
  const b = (await request.json().catch(() => ({}))) as { code?: string; by?: unknown; docs?: { id?: string; inkAt?: unknown; ink?: unknown }[] };
  const code = cleanCode(b.code);
  const m = code ? await readManifest(code) : null;
  if (!code || !m || m.kind !== 'lib') return json({ error: 'not_found' }, 404);
  if (!m.collab) return json({ error: 'not_collab' }, 403);
  const listed = new Set(m.items.map((i) => i.id));
  const docs = Array.isArray(b.docs) ? b.docs : [];
  if (!docs.length || docs.length > 200) return json({ error: 'bad_request' }, 400);
  for (const d of docs) {
    if (typeof d.id !== 'string' || !listed.has(d.id) || typeof d.ink !== 'string' || d.ink.length > 3 * MB) return json({ error: 'bad_request' }, 400);
  }
  const me = await ownerKey(uid);
  const path = `c/${code}/${me}.json`;
  const prev = ((await store.read(path)) as Contribution | null) ?? { updated: 0, docs: {} };
  const old: string[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(6, docs.length) }, async () => {
    while (next < docs.length) {
      const d = docs[next++];
      const ink = await store.putFile(`c/${code}/${me}-${d.id!.slice(0, 16)}.json`, d.ink as string, 'application/json', {});
      if (prev.docs[d.id!]) old.push(prev.docs[d.id!].ink);
      prev.docs[d.id!] = { ink, inkAt: num(d.inkAt) };
    }
  }));
  const out: Contribution = { by: str(b.by, 60), updated: Date.now(), docs: prev.docs };
  await store.write(path, out);
  await store.remove(old);
  return json({ ok: true, updated: out.updated });
}

/** The owner's view: what each follower sent, with signed addresses to fetch the ink from. */
async function contributions(request: Request) {
  const uid = await signedIn(request);
  if (!uid) return json({ error: 'signed_out' }, 401);
  const code = await libraryCode(await ownerKey(uid));
  const m = code ? await readManifest(code) : null;
  if (!code || !m?.collab) return json({ collab: false, from: [] });
  const from = [];
  for (const b of await store.listAll(`c/${code}/`)) {
    const hit = CONTRIB.exec(b.pathname);
    if (!hit) continue;
    const c = (await store.read(b.pathname)) as Contribution | null;
    if (!c) continue;
    const docs: Record<string, { inkAt: number; url: string }> = {};
    for (const [id, d] of Object.entries(c.docs ?? {})) docs[id] = { inkAt: d.inkAt, url: await store.downloadUrl(d.ink) };
    from.push({ key: hit[2], by: c.by, updated: c.updated, docs });
  }
  return json({ collab: true, from });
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
  const expired: string[] = [];
  for (const m of await store.listAll('s/')) {
    const raw = (await store.read(m.pathname)) as Manifest | null;
    if (raw?.expires && raw.expires < Date.now()) expired.push(m.url.startsWith('https:') ? m.url : m.pathname);
    else for (const u of filesOf(raw)) listed.add(u);
  }
  await store.remove(expired);
  // What followers sent back to libraries no longer shared (stopped, or a new code).
  const live = new Set((await store.listAll('s/')).map((b) => b.pathname));
  const stale = [...(await store.listAll('c/')), ...(await store.listAll('f/'))].filter((b) => !live.has(`s/${b.pathname.split('/')[1]}.json`)).map((b) => b.url);
  await store.remove(stale);
  const old = Date.now() - 6 * 3600_000;
  const orphans = (await store.listAll('l/')).filter((b) => b.uploadedAt < old && !listed.has(b.url)).map((b) => b.url);
  await store.remove(orphans);
  return json({ removed: orphans.length, expired: expired.length, sentBack: stale.length });
}

/**
 * Tries each thing sharing does with R2, once, and says how each went (no secrets
 * in the answer). It also sets the bucket's CORS and clean-up rules.
 */
async function r2check() {
  if (!r2Ready()) return json({ ready: false, missing: Object.entries(R2).filter(([, v]) => !v).map(([k]) => k), using: store.kind });
  const steps: Record<string, unknown> = { using: store.kind };
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      steps[name] = (await fn()) ?? 'ok';
    } catch (err) {
      steps[name] = `FAILED: ${err instanceof Error ? err.message : String(err)}`;
    }
  };
  await step('setup', r2Setup);
  await step('write', () => r2Store.write('t/check.json', { at: Date.now() }));
  await step('read', async () => ((await r2Store.read('t/check.json')) ? 'ok' : 'FAILED: nothing read'));
  let ref = '';
  await step('putFile', async () => { ref = await r2Store.putFile('t/file.md', 'hello', 'text/markdown', {}); return ref; });
  await step('size', async () => ((await r2Store.size(ref)) === 5 ? 'ok' : 'FAILED: wrong size'));
  await step('signedGet', async () => {
    const res = await fetch(await r2Store.downloadUrl(ref));
    return res.ok && (await res.text()) === 'hello' ? 'ok' : `FAILED: ${res.status}`;
  });
  await step('signedPut', async () => {
    const { ref: up, url } = await r2Store.uploadUrl!('t/up.json');
    const res = await fetch(url, { method: 'PUT', body: '{"a":1}', headers: { 'content-type': 'application/json' } });
    if (!res.ok) return `FAILED: ${res.status} ${(await res.text()).slice(0, 200)}`;
    return (await r2Store.size(up)) === 7 ? 'ok' : 'FAILED: not stored';
  });
  await step('list', async () => `${(await r2Store.listAll('t/')).filter((b) => b.url.startsWith('r2:')).length} files`);
  await step('remove', async () => {
    const all = (await r2Store.listAll('t/')).filter((b) => b.url.startsWith('r2:')).map((b) => b.url);
    await r2Store.remove(all);
    return (await r2Store.listAll('t/')).filter((b) => b.url.startsWith('r2:')).length === 0 ? 'ok' : 'FAILED: still there';
  });
  return json(steps);
}

const action = (request: Request) => new URL(request.url).searchParams.get('action');
const ready = () => Boolean(CLIENT_SECRET && (BLOB_TOKEN || store.kind === 'r2')) || testing;
let testing = false;

export async function GET(request: Request): Promise<Response> {
  if (!ready()) return json({ error: 'not_configured' }, 501);
  const a = action(request);
  if (a === 'get') return getShare(request);
  if (a === 'library') return myLibrary(request);
  if (a === 'contribs') return contributions(request);
  if (a === 'cleanup') return cleanup(request);
  if (a === 'r2check') return r2check();
  return json({ error: 'not_found' }, 404);
}

export async function POST(request: Request): Promise<Response> {
  if (!ready()) return json({ error: 'not_configured' }, 501);
  if (!sameOrigin(request)) return json({ error: 'forbidden' }, 403);
  const a = action(request);
  try {
    if (a === 'upload-url') return await uploadUrl(request);
    if (a === 'upload') return await upload(request);
    if (a === 'copy') return await copy(request);
    if (a === 'text') return await texts(request);
    if (a === 'doc') return await shareDoc(request);
    if (a === 'library') return await publishLibrary(request);
    if (a === 'rotate') return await rotate(request);
    if (a === 'stop') return await stop(request);
    if (a === 'settings') return await settings(request);
    if (a === 'contribute') return await contribute(request);
    if (a === 'follow') return await followMark(request, true);
    if (a === 'unfollow') return await followMark(request, false);
    return json({ error: 'not_found' }, 404);
  } catch (err) {
    // Kept in the function's logs (no document contents, only what went wrong).
    console.error(`share/${a} failed:`, err instanceof Error ? `${err.name}: ${err.message}` : err);
    return json({ error: 'unavailable', detail: err instanceof Error ? err.name : 'error' }, 503);
  }
}
