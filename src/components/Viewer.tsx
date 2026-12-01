import { fastOn, pixelRatio } from '../lib/fastMode';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { flushSync } from 'react-dom';
import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
} from 'react';
import { t } from '../lib/i18n';
import { BRUSH_SIZES, TEXT_SIZES } from '../lib/ink';
import { copies, restyle } from '../lib/inkOps';
import type { NoteKind, NotebookSpec } from '../lib/notebookSpec';
import { loadPrefs, savePrefs, type ToolPrefs } from '../lib/toolPrefs';
import { addPage } from '../lib/addPage';
import { acquirePdf, pageSize, type PageSize, readPageSizes, refreshPdf, releasePdf } from '../lib/pdf';
import { BookLoader } from './BookLoader';
import { DownloadDialog } from './DownloadDialog';
import { ShareDocDialog } from './ShareDialogs';
import { FindBar } from './FindBar';
import { type FindMatch, Finder } from '../lib/find';
import { LinkCard } from './LinkCard';
import { type Corner, LinkStack, loadCorner } from './LinkStack';
import { NewNote } from './NewNote';
import { PALM_WINDOW_MS, type PointerHub } from '../lib/pointerHub';
import { setRenderFocus } from '../lib/renderQueue';
import {
  getDocFile, getMeta, getPageSizes, listDocs, loadInk, patchMeta, putPageSizes, recordInkEdit,
} from '../lib/storage';
import { downloadPdf, onRemoteInk, onRemotePdf, syncDoc } from '../lib/sync/engine';
import { useDownloadProgress } from '../lib/sync/useSync';
import type { DocInk, DocMeta, Stroke, Tool } from '../lib/types';
import { BackIcon, BookOpenIcon, DownloadIcon, FitIcon, MinusIcon, MoonIcon, MoreVIcon, NotePlusIcon, PanelIcon, PenIcon, PlusIcon, RailIcon, SearchIcon, ShareIcon, SunIcon } from './icons';
import { DocPanel, PageRail } from './ReaderSide';
import { SyncBadge, SyncRow } from './SyncControl';
import { useCompact, usePhone } from '../lib/usePhone';
import { PageView } from './PageView';
import type { SelectionApi } from './SelectionLayer';
import { Toolbar } from './Toolbar';

interface Props {
  docId: string;
  /** Open at this page (zero-based) instead of where the reader left off. */
  startPage?: number;
  dark: boolean;
  onTheme: () => void;
  onClose: () => void;
  /** Opens another document (a note, or the page it was made for). */
  onOpen: (id: string, page?: number) => void;
  /** Reads this document as a book instead. */
  onBook?: () => void;
}

/** The small book that turns a PDF into a book to read; a hint shows once, the first time. */
function BookButton({ onBook }: { onBook: () => void }) {
  const [tip, setTip] = useState(() => {
    try { return !localStorage.getItem('reader.bookTip'); } catch { return false; }
  });
  useEffect(() => {
    if (!tip) return;
    const t = window.setTimeout(() => setTip(false), 9000);
    try { localStorage.setItem('reader.bookTip', '1'); } catch { /* ignore */ }
    return () => clearTimeout(t);
  }, [tip]);
  return (
    <span className="book-btn">
      <button className="icon-button" onClick={() => { setTip(false); onBook(); }} aria-label={t('Read as a book')} title={t('Read as a book')}>
        <BookOpenIcon />
      </button>
      {tip && (
        <span className="book-tip" role="status" onClick={() => setTip(false)}>
          <b>{t('Read it as a book')}</b>
          {t('Turns this PDF into clean, resizable text. The PDF stays as it is.')}
        </span>
      )}
    </span>
  );
}

/** A spot on a page (as fractions of its size) and where on the screen it should stay. */
interface Focus {
  page: HTMLElement;
  fx: number;
  fy: number;
  x: number;
  y: number;
}

/** Scrolls so the focused spot on its page sits at its screen position. */
function keepUnder(scroller: HTMLElement, f: Focus) {
  const r = f.page.getBoundingClientRect();
  scroller.scrollLeft += r.left + f.fx * r.width - f.x;
  scroller.scrollTop += r.top + f.fy * r.height - f.y;
}

interface Edit {
  page: number;
  prev: Stroke[];
  next: Stroke[];
}

const NO_STROKES: Stroke[] = [];
const MIN_ZOOM = 0.4;
const MAX_ZOOM = 5;
const GUTTER = 14;
const MAX_BASE = 900;

export function Viewer({ docId, startPage, dark, onTheme, onClose, onOpen, onBook }: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const goToRef = useRef<(n: number) => void>(() => undefined);
  const [meta, setMeta] = useState<DocMeta | null>(null);
  /** The record as it was when the document opened. */
  const startMeta = useRef<DocMeta | null>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [sizes, setSizes] = useState<PageSize[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ink, setInk] = useState<DocInk>({});

  const [tool, setToolRaw] = useState<Tool>('hand');
  const toolRef = useRef<Tool>('hand');
  toolRef.current = tool;
  const [prefs, setPrefsState] = useState<ToolPrefs>(loadPrefs);
  const [panel, setPanel] = useState(true);
  const [selection, setSelection] = useState<{ page: number; ids: string[] } | null>(null);
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const clipboard = useRef<Stroke[]>([]);
  const pasteStep = useRef(0);
  const [canPaste, setCanPaste] = useState(false);
  const setPrefs = useCallback((change: Partial<ToolPrefs>) => {
    setPrefsState((cur) => {
      const next = { ...cur, ...change };
      savePrefs(next);
      return next;
    });
  }, []);
  /** Picks a tool and shows its menu; a selection only lives while the select tool does. */
  const chooseTool = useCallback((t: Tool) => {
    setToolRaw(t);
    setPanel(t !== 'hand');
    if (t !== 'select') setSelection(null);
  }, []);

  const [containerWidth, setContainerWidth] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [renderZoom, setRenderZoom] = useState(1);
  const [visible, setVisible] = useState<ReadonlySet<number>>(new Set());
  const [current, setCurrent] = useState(0);
  // The opening cover stays up until the pages have settled where they belong, so
  // the page counter never flickers through the places the layout passes on its way.
  const [cover, setCover] = useState<'on' | 'fading' | 'off'>('on');
  const settledRef = useRef(false);
  const quietUntil = useRef(0);
  // Until the pages' real sizes are known the layout is a guess, and what looks
  // most visible in it is not what the reader was on: the counter keeps the page
  // they opened at, unless they move the document themselves.
  const finalLayout = useRef(false);
  const afterAnchor = useRef(false);
  const userMoved = useRef(false);

  const undoStack = useRef<Edit[]>([]);
  const redoStack = useRef<Edit[]>([]);
  const [, bump] = useState(0);
  const hub = useRef<PointerHub>({
    lastPenAt: -Infinity,
    gesture: false,
    cancelStroke: null,
    overlay: null,
  }).current;
  const overlay = useRef<HTMLCanvasElement>(null);
  const root = useRef<HTMLDivElement>(null);

  // ---- load the document ------------------------------------------------
  const downloaded = useDownloadProgress(docId);
  const currentRef = useRef(0);
  /** Keeps the page being read in place while the layout changes under it. */
  const anchor = useRef<{ page: number; offset: number } | null>(null);
  /** A jump to a page that is still scrolling there. */
  const jumping = useRef<{ page: number; until: number } | null>(null);
  useEffect(() => {
    let cancelled = false;
    let doc: PDFDocumentProxy | null = null;
    let held = false;
    (async () => {
      const [m, saved, known] = await Promise.all([getMeta(docId), loadInk(docId), getPageSizes(docId)]);
      let file = await getDocFile(docId);
      if (!file && m?.cloudOnly) {
        await downloadPdf(docId);
        file = await getDocFile(docId);
      }
      if (!m || !file || m.deleted) throw new Error(t('This document is no longer on this device.'));
      const stored = file;
      held = true;
      doc = await acquirePdf(docId, async () => stored);
      if (!doc) throw new Error(t('This PDF could not be opened.'));
      const start = Math.max(0, Math.min(startPage ?? m.lastPage, doc.numPages - 1));
      // Show the document straight away. Page sizes measured on an earlier
      // visit are exact; the first time, every page is assumed to match the
      // first (true of most documents) and the rest are measured afterwards.
      const exact = known?.length === doc.numPages;
      let guess: PageSize[];
      if (exact) {
        guess = known;
      } else {
        const first = await pageSize(doc, 0);
        guess = Array.from({ length: doc.numPages }, () => first);
        if (start > 0) guess[start] = await pageSize(doc, start);
      }
      if (cancelled) return;
      setMeta(m);
      startMeta.current = m;
      // A fresh notebook is for writing: the pen is in hand.
      if (m.notebook && !Object.values(saved).some((list) => list.length)) setToolRaw('pen');
      setInk(saved);
      setPdf(doc);
      setSizes(guess);
      setCurrent(start);
      finalLayout.current = exact;
      void patchMeta(docId, { openedAt: Date.now() });
      void syncDoc(docId); // pick up notes made on other devices
      if (exact) return;
      await new Promise((r) => setTimeout(r, 800)); // let the first pages draw first
      if (cancelled) return;
      const real = await readPageSizes(doc);
      if (cancelled) return;
      void putPageSizes(docId, real);
      if (real.some((r, i) => r.w !== guess[i].w || r.h !== guess[i].h)) {
        const el = scroller.current;
        const jump = jumping.current;
        if (jump && Date.now() < jump.until) {
          anchor.current = { page: jump.page, offset: 70 }; // finish the jump under way
        } else if (el) {
          // The page at the top of the screen (where a restored page sits)
          // stays exactly where it is.
          let at = 0;
          pageEls.current.forEach((page, i) => {
            if (page.offsetTop <= el.scrollTop + 71 && i > at) at = i;
          });
          const page = pageEls.current.get(at);
          if (page) anchor.current = { page: at, offset: page.offsetTop - el.scrollTop };
        }
        afterAnchor.current = true; // the layout effect below marks the layout final once it has re-anchored
        setSizes(real);
      } else {
        finalLayout.current = true;
        recheckCurrent.current();
      }
    })().catch((err: unknown) => {
      if (!cancelled) setError(err instanceof Error ? err.message : t('Could not open this document.'));
    });
    return () => {
      cancelled = true;
      if (held) releasePdf(docId);
    };
  }, [docId]);

  // ---- measure the reading area -----------------------------------------
  // Measured before anything is drawn: pages laid out at a stand-in width
  // would be drawn twice, and a document opened deep inside would first draw
  // its opening pages.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setContainerWidth(el.clientWidth));
    ro.observe(el);
    setContainerWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const baseWidth = Math.max(240, Math.min(MAX_BASE, containerWidth - GUTTER * 2));
  const pageWidth = baseWidth * zoom;
  const renderWidth = baseWidth * renderZoom;

  // ---- zoom -------------------------------------------------------------
  // Zooming never re-lays-out the pages frame by frame. The pages are scaled by
  // the compositor (a CSS transform, so the sheets just look soft while moving),
  // and the new size is set once, when the pinch, wheel turn or button press has
  // settled; the sheets are then drawn sharp again, nearest first.
  const pendingRatio = useRef<number | null>(null);
  /** The spot on a page that a pinch keeps under the fingers once its new zoom has rendered. */
  const pendingFocus = useRef<Focus | null>(null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const pagesEl = useRef<HTMLDivElement>(null);
  const zoomApi = useMemo(() => {
    interface Session {
      z0: number;
      focus: Focus | null;
      /** Where the focused point sits inside the pages block, and where that block's corner was. */
      cx: number;
      cy: number;
      left: number;
      top: number;
      s: number;
      x: number;
      y: number;
      target: number;
      timer: number;
    }
    let ses: Session | null = null;
    const clamp = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
    /** The page under (or nearest to) a point, and the spot on it. */
    const focusAt = (x: number, y: number): Focus | null => {
      let best: HTMLElement | null = null;
      let gap = Infinity;
      pageEls.current.forEach((page) => {
        const r = page.getBoundingClientRect();
        const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
        if (d < gap) { gap = d; best = page; }
      });
      if (!best) return null;
      const r = (best as HTMLElement).getBoundingClientRect();
      return { page: best, fx: (x - r.left) / r.width, fy: (y - r.top) / r.height, x, y };
    };
    const begin = (x: number, y: number) => {
      if (ses) return ses;
      const el = pagesEl.current;
      if (!el) return null;
      const r = el.getBoundingClientRect();
      ses = { z0: zoomRef.current, focus: focusAt(x, y), cx: x - r.left, cy: y - r.top, left: r.left, top: r.top, s: 1, x, y, target: zoomRef.current, timer: 0 };
      el.style.transformOrigin = '0 0';
      el.style.willChange = 'transform';
      return ses;
    };
    /** Shows the pages at zoom `z` with the point under (x, y) held there. */
    const scale = (z: number, x: number, y: number, animate = false) => {
      const el = pagesEl.current;
      const cur = begin(x, y);
      if (!el || !cur) return;
      const target = clamp(z);
      const s = target / cur.z0;
      cur.s = s;
      cur.x = x;
      cur.y = y;
      cur.target = target;
      el.style.transition = animate ? 'transform 0.16s cubic-bezier(0.2, 0.7, 0.3, 1)' : 'none';
      el.style.transform = `translate(${x - s * cur.cx - cur.left}px, ${y - s * cur.cy - cur.top}px) scale(${s})`;
    };
    /** Makes the zoom real: one layout, one scroll adjustment, in the same frame. */
    const commit = () => {
      const cur = ses;
      if (!cur) return;
      ses = null;
      clearTimeout(cur.timer);
      const el = pagesEl.current;
      if (el) {
        el.style.transform = '';
        el.style.transition = '';
        el.style.willChange = '';
        el.style.transformOrigin = '';
      }
      const z = clamp(cur.z0 * cur.s);
      const focus = cur.focus && { ...cur.focus, x: cur.x, y: cur.y };
      if (Math.abs(z - zoomRef.current) < 1e-4) {
        // Only moved (two fingers panning): the scroll position takes the shift.
        if (focus && scroller.current) keepUnder(scroller.current, focus);
        return;
      }
      pendingFocus.current = focus;
      if (!focus) pendingRatio.current = z / zoomRef.current;
      flushSync(() => setZoom(z));
    };
    /** Commits `ms` after the last change. */
    const settle = (ms: number) => {
      if (!ses) return;
      clearTimeout(ses.timer);
      ses.timer = window.setTimeout(commit, ms);
    };
    const target = () => ses?.target ?? zoomRef.current;
    const middle = () => {
      const r = scroller.current?.getBoundingClientRect();
      return { x: r ? r.left + r.width / 2 : 0, y: r ? r.top + r.height / 2 : 0 };
    };
    return { begin, scale, commit, settle, target, middle };
  }, []);

  /** Zoom buttons and keys: a short glide to the new size about the middle of the screen. */
  const applyZoom = useCallback((next: number) => {
    const { x, y } = zoomApi.middle();
    zoomApi.scale(next, x, y, true);
    zoomApi.settle(190);
  }, [zoomApi]);

  useLayoutEffect(() => {
    const el = scroller.current;
    const ratio = pendingRatio.current;
    const focus = pendingFocus.current;
    pendingRatio.current = null;
    pendingFocus.current = null;
    if (!el) return;
    if (focus) {
      keepUnder(el, focus);
      return;
    }
    if (ratio === null) return;
    // Keep whatever is in the middle of the screen in the middle.
    el.scrollTop = (el.scrollTop + el.clientHeight / 2) * ratio - el.clientHeight / 2;
    el.scrollLeft = (el.scrollLeft + el.clientWidth / 2) * ratio - el.clientWidth / 2;
  }, [zoom]);

  useEffect(() => {
    const t = setTimeout(() => setRenderZoom(zoom), 160);
    return () => clearTimeout(t);
  }, [zoom]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      zoomApi.scale(zoomApi.target() * Math.exp(-e.deltaY * 0.01), e.clientX, e.clientY);
      zoomApi.settle(140);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [pdf, zoomApi]);

  // ---- screen-sized canvas for the stroke being drawn --------------------
  useEffect(() => {
    const canvas = overlay.current;
    if (!canvas) return;
    hub.overlay = canvas;
    const size = () => {
      const dpr = pixelRatio(3);
      canvas.width = Math.round(canvas.clientWidth * dpr);
      canvas.height = Math.round(canvas.clientHeight * dpr);
    };
    size();
    const ro = new ResizeObserver(size);
    ro.observe(canvas);
    return () => {
      ro.disconnect();
      hub.overlay = null;
      canvas.width = 0; // hand the memory back now, not whenever it is collected
      canvas.height = 0;
    };
  }, [hub, pdf]);

  // ---- fingers scroll and zoom the document -----------------------------
  // The browser's own scrolling and page zoom are switched off over the pages
  // (touch-action: none, see CSS): its page zoom would magnify the toolbars off
  // screen, and its scrolling would carry on underneath a pinch, sliding the
  // page about. So both are done here, by hand, in every mode.
  //
  // Reading: one finger drags the document (and glides on release), two fingers
  // pinch and pan together. Drawing: one finger draws, two fingers do the same
  // as above. The pointer handlers run in the capture phase, before React's page
  // handlers, so a second finger can claim the gesture and drop the stroke the
  // first started.
  useEffect(() => {
    const el = scroller.current;
    if (!el || !pdf) return;
    const drawing = tool !== 'hand';
    const touches = new Map<number, { x: number; y: number }>();
    let start: { dist: number; zoom: number } | null = null;
    let panning = false;
    let raf = 0;
    let fling = 0;
    let last = { x: 0, y: 0, t: 0 };
    let vx = 0;
    let vy = 0;
    let pinched = false;

    const centre = () => {
      const pts = [...touches.values()];
      const [a, b] = pts;
      return b
        ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, dist: Math.hypot(a.x - b.x, a.y - b.y) }
        : { x: a.x, y: a.y, dist: 0 };
    };
    /** Two fingers down (or one lifted and another landed): measure from here. */
    const begin = () => {
      const m = centre();
      zoomApi.commit(); // a different pair of fingers: what was done so far is made real
      zoomApi.begin(m.x, m.y);
      start = { dist: Math.max(m.dist, 1), zoom: zoomRef.current };
      panning = false;
      last = { x: m.x, y: m.y, t: performance.now() };
      vx = vy = 0;
      pinched = false;
    };
    /** One finger on a reading page: it drags the document. */
    const beginPan = () => {
      const m = centre();
      start = null;
      panning = true;
      last = { x: m.x, y: m.y, t: performance.now() };
      vx = vy = 0;
      pinched = false;
    };
    const track = (m: { x: number; y: number }) => {
      const now = performance.now();
      const dt = Math.max(1, now - last.t);
      vx = vx * 0.6 + (-(m.x - last.x) / dt) * 0.4;
      vy = vy * 0.6 + (-(m.y - last.y) / dt) * 0.4;
      last = { x: m.x, y: m.y, t: now };
    };

    const update = () => {
      raf = 0;
      if (!start || touches.size < 2) return;
      const m = centre();
      const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, start.zoom * (m.dist / start.dist)));
      if (Math.abs(z / start.zoom - 1) > 0.04) pinched = true;
      // The pages follow the fingers (scaled and moved); the layout waits until they lift.
      zoomApi.scale(z, m.x, m.y);
      track(m);
    };

    const launchFling = () => {
      if (pinched || performance.now() - last.t > 80) return;
      let prev = performance.now();
      const step = (now: number) => {
        const dt = now - prev;
        prev = now;
        el.scrollLeft += vx * dt;
        el.scrollTop += vy * dt;
        const decay = Math.pow(0.994, dt);
        vx *= decay;
        vy *= decay;
        if (Math.hypot(vx, vy) > 0.02) fling = requestAnimationFrame(step);
      };
      fling = requestAnimationFrame(step);
    };

    const onDown = (e: PointerEvent) => {
      cancelAnimationFrame(fling); // touching the page stops a glide
      // A stylus drags the document too when reading; when drawing it writes.
      if (e.pointerType !== 'touch' && !(e.pointerType === 'pen' && !drawing)) return;
      if (e.timeStamp - hub.lastPenAt < PALM_WINDOW_MS) return; // palm while writing
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size < 2) {
        if (!drawing) beginPan();
        return;
      }
      if (!hub.gesture) {
        hub.gesture = true;
        hub.cancelStroke?.();
        hub.cancelStroke = null;
      }
      for (const id of touches.keys()) {
        try { el.setPointerCapture(id); } catch { /* pointer already gone */ }
      }
      begin();
    };

    const onMove = (e: PointerEvent) => {
      if (!touches.has(e.pointerId)) return;
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size >= 2) {
        if (hub.gesture && !raf) raf = requestAnimationFrame(update);
      } else if (panning) {
        const m = centre();
        el.scrollLeft -= m.x - last.x;
        el.scrollTop -= m.y - last.y;
        track(m);
      }
    };

    const onUp = (e: PointerEvent) => {
      if (!touches.delete(e.pointerId)) return;
      if (touches.size >= 2) {
        begin();
      } else if (start) {
        // A pinch ended. In reading mode the finger left behind carries on as a drag.
        start = null;
        zoomApi.commit();
        cancelAnimationFrame(raf);
        raf = 0;
        if (touches.size === 1 && !drawing) beginPan();
        else launchFling();
      } else if (panning) {
        panning = false;
        launchFling();
      }
      // The finger left behind after a gesture must not start drawing.
      if (touches.size === 0) hub.gesture = false;
    };

    el.addEventListener('pointerdown', onDown, true);
    el.addEventListener('pointermove', onMove, true);
    el.addEventListener('pointerup', onUp, true);
    el.addEventListener('pointercancel', onUp, true);
    return () => {
      el.removeEventListener('pointerdown', onDown, true);
      el.removeEventListener('pointermove', onMove, true);
      el.removeEventListener('pointerup', onUp, true);
      el.removeEventListener('pointercancel', onUp, true);
      cancelAnimationFrame(raf);
      cancelAnimationFrame(fling);
      hub.gesture = false;
    };
  }, [pdf, tool, hub, zoomApi]);

  // Safari zooms the whole page with its own gesture events, ignoring
  // touch-action in places. Block that; on a Mac trackpad, zoom the document.
  useEffect(() => {
    let startZoom = 1;
    const touchScreen = navigator.maxTouchPoints > 0;
    const onStart = (e: Event) => {
      e.preventDefault();
      startZoom = zoomApi.target();
    };
    const onChange = (e: Event) => {
      e.preventDefault();
      const scale = (e as Event & { scale?: number }).scale;
      if (!touchScreen && scale) {
        const { x, y } = zoomApi.middle();
        zoomApi.scale(startZoom * scale, x, y);
        zoomApi.settle(120);
      }
    };
    document.addEventListener('gesturestart', onStart, { passive: false });
    document.addEventListener('gesturechange', onChange, { passive: false });
    return () => {
      document.removeEventListener('gesturestart', onStart);
      document.removeEventListener('gesturechange', onChange);
    };
  }, [zoomApi]);

  // ---- which pages are on screen ----------------------------------------
  const pageEls = useRef(new Map<number, HTMLDivElement>());
  const observer = useRef<IntersectionObserver | null>(null);
  const visibleSet = useRef(new Set<number>());

  const register = useCallback((index: number, el: HTMLDivElement | null) => {
    const prev = pageEls.current.get(index);
    if (prev && prev !== el) observer.current?.unobserve(prev);
    if (el) {
      pageEls.current.set(index, el);
      observer.current?.observe(el);
    } else {
      pageEls.current.delete(index);
      visibleSet.current.delete(index);
    }
  }, []);

  useEffect(() => {
    const root = scroller.current;
    if (!root || !pdf) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const i = Number((entry.target as HTMLElement).dataset.page);
          if (entry.isIntersecting) visibleSet.current.add(i);
          else visibleSet.current.delete(i);
        }
        setVisible(new Set(visibleSet.current));
        recheckCurrent.current();
      },
      { root, rootMargin: fastOn() ? '60% 0px' : '120% 0px' },
    );
    observer.current = io;
    pageEls.current.forEach((el) => io.observe(el));
    return () => {
      io.disconnect();
      observer.current = null;
      visibleSet.current.clear();
    };
  }, [pdf]);

  // ---- current page + remembering it ------------------------------------
  const restored = useRef(false);
  useLayoutEffect(() => {
    if (restored.current || !sizes || !containerWidth) return;
    restored.current = true;
    const el = pageEls.current.get(current);
    if (el && scroller.current) scroller.current.scrollTop = el.offsetTop - 70;
  }, [sizes, containerWidth, current]);

  currentRef.current = current;
  setRenderFocus(current);
  useLayoutEffect(() => {
    const a = anchor.current;
    anchor.current = null;
    if (afterAnchor.current) {
      afterAnchor.current = false;
      finalLayout.current = true;
    }
    const page = a && pageEls.current.get(a.page);
    if (page && scroller.current) scroller.current.scrollTop = page.offsetTop - a.offset;
    if (a) {
      quietUntil.current = Date.now() + 500; // the counter waits for the new layout to stop moving
      recheckCurrent.current();
    }
  }, [sizes]);

  const recheckCurrent = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!pdf || !sizes) return;
    const t = setTimeout(() => {
      settledRef.current = true;
      recheckCurrent.current();
      setCover('fading');
      setTimeout(() => setCover('off'), 400);
    }, 350);
    return () => clearTimeout(t);
  }, [pdf, sizes]);
  useEffect(() => {
    const el = scroller.current;
    if (!el || !pdf) return;
    let raf = 0;
    let save = 0;
    let saved = -1;
    let pending: number | null = null;
    const persist = () => {
      clearTimeout(save);
      if (pending !== null && pending !== saved) {
        saved = pending;
        // (The place kept for book mode follows the page read here.)
        // (Staying on the page book mode left it on keeps the exact place there.)
        void patchMeta(docId, { lastPage: pending, ...(pending !== startMeta.current?.lastPage ? { bookPos: undefined } : {}) });
      }
      pending = null;
    };
    let wait = 0;
    const update = () => {
      raf = 0;
      const hold = settledRef.current ? quietUntil.current - Date.now() : 0;
      if (!settledRef.current || (!finalLayout.current && !userMoved.current) || hold > 0) {
        if (settledRef.current && !wait) {
          wait = window.setTimeout(() => { wait = 0; recheckCurrent.current(); }, hold + 20);
        }
        return;
      }
      const box = el.getBoundingClientRect();
      let best = -1;
      let bestArea = 0;
      visibleSet.current.forEach((i) => {
        const r = pageEls.current.get(i)?.getBoundingClientRect();
        if (!r) return;
        const area = Math.max(0, Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top));
        if (area > bestArea) { bestArea = area; best = i; }
      });
      if (best >= 0) {
        setCurrent(best);
        pending = best;
        clearTimeout(save);
        save = window.setTimeout(persist, 600);
      }
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(update); };
    // After a big jump the visible pages are only known once the observer
    // reports, which can be after the last scroll event; check again then.
    recheckCurrent.current = onScroll;
    el.addEventListener('scroll', onScroll, { passive: true });
    const moved = () => { userMoved.current = true; };
    el.addEventListener('wheel', moved, { passive: true });
    el.addEventListener('pointerdown', moved, { passive: true, capture: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('wheel', moved);
      el.removeEventListener('pointerdown', moved, true);
      recheckCurrent.current = () => undefined;
      cancelAnimationFrame(raf);
      clearTimeout(wait);
      persist(); // don't lose the page if the reader leaves right after scrolling
    };
  }, [pdf, docId]);

  const goToPage = (n: number) => {
    const i = Math.min(Math.max(n, 1), pdf?.numPages ?? 1) - 1;
    const el = pageEls.current.get(i);
    if (el && scroller.current) {
      jumping.current = { page: i, until: Date.now() + 1500 };
      scroller.current.scrollTo({ top: el.offsetTop - 70, behavior: 'smooth' });
    }
  };
  goToRef.current = goToPage;

  // ---- ink: commit, undo, redo (each is saved as it happens) -------------
  const commit = useCallback((page: number, prev: Stroke[], next: Stroke[]) => {
    // On a phone the menu would cover the page you are working on: it tucks away once used.
    if (window.matchMedia('(pointer: coarse)').matches) setPanel(false);
    void recordInkEdit(docId, page, prev, next);
    setInk((cur) => ({ ...cur, [page]: next }));
    undoStack.current.push({ page, prev, next });
    redoStack.current = [];
    bump((n) => n + 1);
  }, [docId]);

  const undo = useCallback(() => {
    const edit = undoStack.current.pop();
    if (!edit) return;
    redoStack.current.push(edit);
    void recordInkEdit(docId, edit.page, edit.next, edit.prev);
    setInk((cur) => ({ ...cur, [edit.page]: edit.prev }));
    bump((n) => n + 1);
  }, [docId]);

  const redo = useCallback(() => {
    const edit = redoStack.current.pop();
    if (!edit) return;
    undoStack.current.push(edit);
    void recordInkEdit(docId, edit.page, edit.prev, edit.next);
    setInk((cur) => ({ ...cur, [edit.page]: edit.next }));
    bump((n) => n + 1);
  }, [docId]);

  // ---- selecting, moving and restyling notes ---------------------------
  const inkRef = useRef(ink);
  inkRef.current = ink;
  const strokesOf = (page: number) => inkRef.current[page] ?? NO_STROKES;
  const selectionApi = useMemo<SelectionApi>(() => {
    const remove = (page: number, ids: string[]) => {
      const gone = new Set(ids);
      const prev = strokesOf(page);
      commit(page, prev, prev.filter((st) => !gone.has(st.id)));
      setSelection(null);
    };
    const copy = (page: number, ids: string[]) => {
      const keep = new Set(ids);
      clipboard.current = strokesOf(page).filter((st) => keep.has(st.id));
      pasteStep.current = 0;
      setCanPaste(clipboard.current.length > 0);
    };
    return {
      canPaste,
      remove,
      copy,
      cut: (page, ids) => {
        copy(page, ids);
        remove(page, ids);
      },
      paste: (page) => {
        if (!clipboard.current.length) return;
        pasteStep.current += 1;
        const made = copies(clipboard.current, 0.025 * pasteStep.current, 0.025 * pasteStep.current);
        const prev = strokesOf(page);
        commit(page, prev, [...prev, ...made]);
        setToolRaw('select');
        setSelection({ page, ids: made.map((st) => st.id) });
      },
      style: (page, ids, change) => {
        const set = new Set(ids);
        const prev = strokesOf(page);
        commit(page, prev, prev.map((st) => {
          if (!set.has(st.id)) return st;
          const size = change.size === undefined ? undefined : st.tool === 'text' ? TEXT_SIZES[change.size] : BRUSH_SIZES[st.tool][change.size];
          return restyle(st, { color: change.color, size });
        }));
      },
    };
  }, [commit, canPaste]); // eslint-disable-line react-hooks/exhaustive-deps
  const onSelect = useCallback((page: number, ids: string[] | null) => {
    if (ids?.length && window.matchMedia('(pointer: coarse)').matches) setPanel(false);
    setSelection(ids?.length ? { page, ids } : null);
  }, []);
  const clearPage = () => {
    const page = currentRef.current;
    const prev = strokesOf(page);
    if (prev.length) commit(page, prev, []);
    setSelection(null);
  };
  const selectAll = () => {
    const page = currentRef.current;
    const ids = strokesOf(page).map((st) => st.id);
    if (ids.length) setSelection({ page, ids });
  };
  const eraser = useMemo(
    () => ({ mode: prefs.eraserMode, size: prefs.eraserSize, onlyHighlighter: prefs.eraserOnlyHl }),
    [prefs.eraserMode, prefs.eraserSize, prefs.eraserOnlyHl],
  );

  // ---- finding words ---------------------------------------------------------
  const [findOpen, setFindOpen] = useState(false);
  const findOpenRef = useRef(false);
  findOpenRef.current = findOpen;
  const phone = usePhone();
  // Held sideways, a phone gets the slim bars too: the desktop's top bar would crowd out the page.
  const compact = useCompact();
  // Sideways on a phone the block of tools can be put away, to leave the whole page for reading.
  const [toolsOff, setToolsOff] = useState(() => { try { return localStorage.getItem('reader.toolsOff') === '1'; } catch { return false; } });
  const toggleTools = () => setToolsOff((v) => { try { localStorage.setItem('reader.toolsOff', v ? '0' : '1'); } catch { /* ignore */ } return !v; });
  const slim = phone || compact;
  // The page strip (left) and the panel of marks (right) of the desktop reading screen; remembered between visits.
  const remembered = (key: string, fallback: boolean) => {
    try { const v = localStorage.getItem(key); return v === null ? fallback : v === '1'; } catch { return fallback; }
  };
  const [rail, setRailState] = useState(() => remembered('reader.rail', window.innerWidth >= 1200));
  const [side, setSideState] = useState(() => remembered('reader.panel', false));
  const setRail = (v: boolean) => { setRailState(v); try { localStorage.setItem('reader.rail', v ? '1' : '0'); } catch { /* ignore */ } };
  const setSide = (v: boolean) => { setSideState(v); try { localStorage.setItem('reader.panel', v ? '1' : '0'); } catch { /* ignore */ } };
  // On a phone the less-used actions live in a menu behind the three dots.
  const [menuOpen, setMenuOpen] = useState(false);
  const menuOpenRef = useRef(false);
  menuOpenRef.current = menuOpen;
  const [found, setFound] = useState<{ matches: FindMatch[]; active: FindMatch | null }>({ matches: [], active: null });
  const finder = useMemo(() => (pdf ? new Finder(pdf, docId) : null), [pdf, docId]);
  /** For each page with matches, where they are (the shown one marked). */
  const findRects = useMemo(() => {
    const byPage = new Map<number, { x: number; y: number; w: number; h: number; active: boolean }[]>();
    for (const m of found.matches) {
      const list = byPage.get(m.page) ?? [];
      for (const r of m.rects) list.push({ ...r, active: m === found.active });
      byPage.set(m.page, list);
    }
    return byPage;
  }, [found]);
  // Showing a match: bring it into view.
  useEffect(() => {
    const m = found.active;
    const el = m && pageEls.current.get(m.page);
    const box = scroller.current;
    if (!m || !el || !box) return;
    const y = el.offsetTop + m.rects[0].y * pageWidth;
    const visible = y > box.scrollTop + 100 && y < box.scrollTop + box.clientHeight - 160;
    if (!visible) box.scrollTo({ top: Math.max(0, y - box.clientHeight / 3), behavior: 'smooth' });
  }, [found.active]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- a notebook grows --------------------------------------------------
  const [adding, setAdding] = useState(false);
  /** Takes up the stored file again after it gained pages (here, or on another device). */
  const reloadPdf = useCallback(async () => {
    const next = await acquirePdf(docId, () => getDocFile(docId));
    if (!next) return;
    releasePdf(docId); // the hold this viewer had on the shorter file
    const m = await getMeta(docId);
    if (m) setMeta(m);
    setPdf(next);
    setSizes((cur) => (cur ? Array.from({ length: next.numPages }, (_, i) => cur[Math.min(i, cur.length - 1)]) : cur));
  }, [docId]);
  useEffect(
    () => onRemotePdf(docId, () => {
      refreshPdf(docId, () => getDocFile(docId));
      void reloadPdf();
    }),
    [docId, reloadPdf],
  );
  const addNotebookPage = async () => {
    if (adding) return;
    setAdding(true);
    try {
      const pages = await addPage(docId);
      await reloadPdf();
      // Once the new sheet has its place, show it.
      setTimeout(() => goToRef.current(pages), 200);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('A page could not be added.'));
    } finally {
      setAdding(false);
    }
  };

  // ---- notes dedicated to a page ----------------------------------------
  // The corner cards at the bottom sit above the toolbar and whatever menu it has open.
  useEffect(() => {
    const el = root.current;
    const bar = el?.querySelector('.toolbar-wrap');
    if (!el || !bar) return;
    // The desktop's tools stand at the side, so nothing is in the way along the bottom.
    const ro = new ResizeObserver(() => el.style.setProperty('--bar-h', bar.classList.contains('dock') ? '0px' : `${bar.getBoundingClientRect().height}px`));
    ro.observe(bar);
    return () => ro.disconnect();
  }, [pdf, phone]);

  // A tool's menu (colours, thickness) goes away when the page is touched.
  useEffect(() => {
    if (!panel) return;
    const away = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.('.toolbar-wrap')) setPanel(false);
    };
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  }, [panel]);
  const [allDocs, setAllDocs] = useState<DocMeta[]>([]);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [cardCorner, setCardCorner] = useState<Corner>(loadCorner);
  const [noteDialog, setNoteDialog] = useState(false);
  const [downloadOpen, setDownloadOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [makingNote, setMakingNote] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  useEffect(() => {
    void listDocs().then(setAllDocs).catch(() => undefined);
  }, [docId]);
  /** What waits in the corner: the notes made for this page, or (in a note) the page it was made for. */
  const links = useMemo(() => {
    const at = meta?.attached;
    if (at) {
      const target = allDocs.find((d) => d.id === at.doc);
      return target ? [{ doc: target, page: at.page, label: target.name, sub: t('page {n}', { n: at.page + 1 }) }] : [];
    }
    return allDocs
      .filter((d) => d.attached?.doc === docId && d.attached.page === current)
      .sort((a, b) => b.addedAt - a.addedAt)
      .slice(0, 3)
      .map((d) => ({ doc: d, page: 0, label: d.name, sub: t('your note') }));
  }, [allDocs, meta, docId, current]);
  const createDedicated = async (spec: NotebookSpec, kind: NoteKind = 'notebook') => {
    if (!meta) return;
    setMakingNote(true);
    setNoteError(null);
    try {
      const attached = { doc: docId, page: currentRef.current, name: meta.name };
      const made = kind === 'doc'
        ? await (await import('../lib/typedNote')).createTypedNote(spec.name, meta.folder, attached)
        : await (await import('../lib/createNote')).createNotebook(spec, { folder: meta.folder, attached });
      setNoteDialog(false);
      onOpen(made.id);
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : t('The note could not be made.'));
    } finally {
      setMakingNote(false);
    }
  };

  // Another device's notes arrived: show them. The undo history no longer
  // matches what is on the page, so it starts afresh.
  useEffect(
    () =>
      onRemoteInk(docId, () => {
        void loadInk(docId).then((fresh) => {
          setInk(fresh);
          undoStack.current = [];
          redoStack.current = [];
          bump((n) => n + 1);
        });
      }),
    [docId],
  );

  // ---- keyboard ---------------------------------------------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      // Typing goes to the field; a slider or switch that was just used doesn't keep the shortcuts.
      const typing = target.tagName === 'TEXTAREA' || target.isContentEditable
        || (target.tagName === 'INPUT' && !['range', 'checkbox', 'radio', 'button'].includes((target as HTMLInputElement).type));
      if (typing) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
      } else if (mod && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setFindOpen(true);
      } else if (mod && selectionRef.current && ['c', 'x'].includes(e.key.toLowerCase())) {
        e.preventDefault();
        const { page, ids } = selectionRef.current;
        if (e.key.toLowerCase() === 'c') selectionApi.copy(page, ids); else selectionApi.cut(page, ids);
      } else if (mod && e.key.toLowerCase() === 'v' && canPaste) {
        e.preventDefault();
        selectionApi.paste(selectionRef.current?.page ?? currentRef.current);
      } else if (!mod && selectionRef.current && (e.key === 'Delete' || e.key === 'Backspace')) {
        e.preventDefault();
        selectionApi.remove(selectionRef.current.page, selectionRef.current.ids);
      } else if (!mod && (e.key === '+' || e.key === '=')) applyZoom(zoomApi.target() * 1.2);
      else if (!mod && e.key === '-') applyZoom(zoomApi.target() / 1.2);
      else if (!mod && e.key === 'Escape') {
        if (menuOpenRef.current) setMenuOpen(false);
        else if (selectionRef.current) setSelection(null);
        else if (findOpenRef.current) {
          setFindOpen(false);
          setFound({ matches: [], active: null });
        } else onClose();
      } else if (!mod) {
        const map: Record<string, Tool> = { h: 'hand', p: 'pen', l: 'highlighter', e: 'eraser', s: 'select', t: 'text' };
        const next = map[e.key.toLowerCase()];
        if (next) {
          e.preventDefault();
          chooseTool(toolRef.current === next ? 'hand' : next);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo, redo, applyZoom, zoomApi, onClose, chooseTool, selectionApi, canPaste]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- render -----------------------------------------------------------
  if (error) {
    return (
      <div className="viewer-message">
        <p>{error}</p>
        <button className="button" onClick={onClose}>{t('Back to library')}</button>
      </div>
    );
  }

  const brush = tool === 'highlighter' ? prefs.hlSize : prefs.penSize;
  const color = tool === 'highlighter' ? prefs.hlColor : prefs.penColor;

  return (
    <div ref={root} className={`viewer tool-${tool}${cover === 'on' ? ' opening' : ''}${!slim && rail ? ' rail-on' : ''}${!slim && side ? ' side-on' : ''}${compact && !phone && toolsOff ? ' tools-off' : ''}`}>
      {slim ? (
        <header className="topbar phone-topbar">
          <button className="icon-button" onClick={onClose} aria-label={t('Back to library')} title={t('Back')}>
            <BackIcon />
          </button>
          <div className="doc-head">
            <h1 className="doc-title" title={meta?.name}>{meta?.name ?? t('Opening…')}</h1>
            {meta?.attached ? (
              <button className="doc-link" onClick={() => onOpen(meta.attached!.doc, meta.attached!.page)} title={t('Go to that page')}>
                {t('Dedicated to {name} · page {n}', { name: links[0]?.label ?? meta.attached.name, n: meta.attached.page + 1 })}
              </button>
            ) : pdf && (
              <label className="page-jump page-jump-sub" title={t('Go to page')}>
                <span>{t('Page')}</span>
                <input
                  key={current}
                  type="number"
                  min={1}
                  max={pdf.numPages}
                  defaultValue={current + 1}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      goToPage(Number(e.currentTarget.value));
                      e.currentTarget.blur();
                    }
                  }}
                  onBlur={(e) => { e.currentTarget.value = String(current + 1); }}
                  aria-label={t('Current page')}
                />
                <span>{t('of {total}', { total: pdf.numPages })}</span>
              </label>
            )}
          </div>
          {compact && !phone && (
            <button className={`icon-button${toolsOff ? '' : ' on'}`} onClick={toggleTools} aria-pressed={!toolsOff}
              aria-label={toolsOff ? t('Show the drawing tools') : t('Hide the drawing tools')} title={toolsOff ? t('Show the drawing tools') : t('Hide the drawing tools')}>
              <PenIcon />
            </button>
          )}
          {onBook && pdf && !meta?.notebook && <BookButton onBook={onBook} />}
          {finder && !meta?.notebook && (
            <button className="icon-button" onClick={() => { setMenuOpen(false); setFindOpen((v) => !v); }} aria-pressed={findOpen}
              aria-label={t('Find in this document')} title={t('Find in this document')}>
              <SearchIcon />
            </button>
          )}
          <button className="icon-button" onClick={() => setMenuOpen((v) => !v)} aria-expanded={menuOpen} aria-haspopup="menu"
            aria-label={t('More')} title={t('More')}>
            <MoreVIcon />
          </button>
        </header>
      ) : (
      <header className="topbar">
        <button className="icon-button" onClick={onClose} aria-label={t('Back to library')} title={t('Back (Esc)')}>
          <BackIcon />
        </button>
        <div className="doc-head">
          <h1 className="doc-title" title={meta?.name}>{meta?.name ?? t('Opening…')}</h1>
          {meta?.attached && (
            <button className="doc-link" onClick={() => onOpen(meta.attached!.doc, meta.attached!.page)} title={t('Go to that page')}>
              {t('Dedicated to {name} · page {n}', { name: links[0]?.label ?? meta.attached.name, n: meta.attached.page + 1 })}
            </button>
          )}
        </div>
        {pdf && (
          <label className="page-jump" title={t('Go to page')}>
            <input
              key={current}
              type="number"
              min={1}
              max={pdf.numPages}
              defaultValue={current + 1}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  goToPage(Number(e.currentTarget.value));
                  e.currentTarget.blur();
                }
              }}
              onBlur={(e) => { e.currentTarget.value = String(current + 1); }}
              aria-label={t('Current page')}
            />
            <span>/ {pdf.numPages}</span>
          </label>
        )}
        <div className="zoom-group" role="group" aria-label={t('Zoom')}>
          <button className="icon-button" onClick={() => applyZoom(zoomApi.target() / 1.2)} aria-label={t('Zoom out')} title={t('Zoom out (-)')}><MinusIcon /></button>
          <span className="zoom-value" aria-live="polite">{Math.round(zoom * 100)}%</span>
          <button className="icon-button" onClick={() => applyZoom(zoomApi.target() * 1.2)} aria-label={t('Zoom in')} title={t('Zoom in (+)')}><PlusIcon /></button>
          <button className="icon-button" onClick={() => applyZoom(1)} aria-label={t('Fit to width')} title={t('Fit to width')}><FitIcon /></button>
        </div>
        {onBook && pdf && !meta?.notebook && <BookButton onBook={onBook} />}
        {finder && !meta?.notebook && (
          <button className="icon-button" onClick={() => setFindOpen((v) => !v)} aria-pressed={findOpen}
            aria-label={t('Find in this document')} title={t('Find in this document (Ctrl+F)')}>
            <SearchIcon />
          </button>
        )}
        {pdf && meta?.notebook && (
          <button className="icon-button" onClick={() => void addNotebookPage()} disabled={adding}
            aria-label={t('Add a page')} title={t('Add a page at the end')}>
            <PlusIcon />
          </button>
        )}
        {pdf && meta && !meta.notebook && (
          <button className="icon-button" onClick={() => { setNoteError(null); setNoteDialog(true); }}
            aria-label={t('Add a note for this page')} title={t('Add a note for this page')}>
            <NotePlusIcon />
          </button>
        )}
        {pdf && meta && (
          <>
            <button className="icon-button" onClick={() => setDownloadOpen(true)} aria-label={t('Download this document')} title={t('Download to this device')}>
              <DownloadIcon />
            </button>
            <button className="icon-button" onClick={() => setShareOpen(true)} aria-label={t('Share with a code')} title={t('Share with a code')}>
              <ShareIcon />
            </button>
          </>
        )}
        <SyncBadge />
        <button
          className="icon-button"
          onClick={onTheme}
          aria-label={dark ? t('Switch to day paper') : t('Switch to night paper')}
          title={dark ? t('Day paper') : t('Night paper')}
        >
          {dark ? <SunIcon /> : <MoonIcon />}
        </button>
        <button className={`icon-button${rail ? ' on' : ''}`} onClick={() => setRail(!rail)} aria-pressed={rail} aria-label={t('Page strip')} title={t('Show the pages down the side')}><RailIcon /></button>
        <button className={`icon-button${side ? ' on' : ''}`} onClick={() => setSide(!side)} aria-pressed={side} aria-label={t('Marks and notes')} title={t('Show the marks and notes of this document')}><PanelIcon /></button>
      </header>
      )}

      {slim && menuOpen && (
        <>
          <div className="vmenu-scrim" onClick={() => setMenuOpen(false)} />
          <div className="vmenu" role="menu" aria-label={t('More')}>
            {pdf && meta?.notebook && (
              <button role="menuitem" className="vmenu-item" disabled={adding} onClick={() => { setMenuOpen(false); void addNotebookPage(); }}>
                <PlusIcon /><span>{t('Add a page')}</span>
              </button>
            )}
            {pdf && meta && !meta.notebook && (
              <button role="menuitem" className="vmenu-item" onClick={() => { setMenuOpen(false); setNoteError(null); setNoteDialog(true); }}>
                <NotePlusIcon /><span>{t('Add a note for this page')}</span>
              </button>
            )}
            {pdf && meta && (
              <button role="menuitem" className="vmenu-item" onClick={() => { setMenuOpen(false); setDownloadOpen(true); }}>
                <DownloadIcon /><span>{t('Download')}</span>
              </button>
            )}
            {pdf && meta && (
              <button role="menuitem" className="vmenu-item" onClick={() => { setMenuOpen(false); setShareOpen(true); }}>
                <ShareIcon /><span>{t('Share with a code')}</span>
              </button>
            )}
            <hr />
            <button role="menuitem" className="vmenu-item" onClick={() => { setMenuOpen(false); onTheme(); }}>
              <MoonIcon /><span>{t('Night paper')}</span><small>{dark ? t('On') : t('Off')}</small>
            </button>
            <SyncRow onDone={() => setMenuOpen(false)} />
          </div>
        </>
      )}

      <div className="scroller" ref={scroller} role="main" aria-label={t('Document pages')} tabIndex={0}>
        {!pdf || !sizes ? (
          <div className="loading" role="status" />
        ) : (
          <div className="pages" ref={pagesEl}>
            {sizes.map((s, i) => (
              <PageView
                key={i}
                index={i}
                pdf={pdf}
                width={pageWidth}
                height={pageWidth * (s.h / s.w)}
                renderWidth={renderWidth}
                visible={visible.has(i)}
                strokes={ink[i] ?? NO_STROKES}
                tool={tool}
                color={color}
                brush={brush}
                dark={dark}
                hub={hub}
                onCommit={commit}
                register={register}
                eraser={eraser}
                textSize={prefs.textSize}
                selection={selection?.page === i ? selection.ids : null}
                onSelect={onSelect}
                selectionApi={selectionApi}
                finds={findRects.get(i)}
              />
            ))}
            {meta?.notebook && (
              <button className="add-page" style={{ width: pageWidth }} onClick={() => void addNotebookPage()} disabled={adding}>
                <PlusIcon />
                <span>{adding ? t('Adding…') : t('Add a page')}</span>
              </button>
            )}
          </div>
        )}
      </div>

      <canvas ref={overlay} className="ink-overlay" aria-hidden="true" />

      {cover === 'off' && links.some((l) => !hidden.has(l.doc.id)) && (
        <LinkStack corner={cardCorner} onCorner={setCardCorner} label={meta?.attached ? t('The page this note is for') : t('Notes for this page')}>
          {links.filter((l) => !hidden.has(l.doc.id)).map((l) => (
            <LinkCard key={`${l.doc.id}:${l.page}`} doc={l.doc} page={l.page} label={l.label} sub={l.sub}
              onOpen={() => onOpen(l.doc.id, l.page)} onHide={() => setHidden((cur) => new Set(cur).add(l.doc.id))} />
          ))}
        </LinkStack>
      )}
      {findOpen && finder && (
        <FindBar finder={finder} startPage={current} onState={(matches, active) => setFound({ matches, active })} onClose={() => { setFindOpen(false); setFound({ matches: [], active: null }); }} />
      )}
      {downloadOpen && meta && <DownloadDialog doc={meta} onClose={() => setDownloadOpen(false)} />}
      {shareOpen && meta && <ShareDocDialog doc={meta} onClose={() => setShareOpen(false)} />}
      {noteDialog && meta && (
        <NewNote busy={makingNote} error={noteError} dedicated={{ name: meta.name, page: current + 1 }}
          onCreate={(spec, kind) => void createDedicated(spec, kind)} onClose={() => setNoteDialog(false)} />
      )}

      {cover !== 'off' && (
        <div className={`opening-cover${cover === 'fading' ? ' fading' : ''}`} role="status">
          <BookLoader size={46} label={t('Opening your document')} />
          <p>
            {downloaded === null ? t('Opening your document…') : t('Bringing it down from Google Drive…')}
            {downloaded !== null && <small>{Math.round(downloaded * 100)}%</small>}
          </p>
        </div>
      )}

      {!slim && rail && pdf && sizes && cover === 'off' && <PageRail pdf={pdf} sizes={sizes} current={current} dark={dark} onGo={goToPage} />}
      {!slim && side && (
        <DocPanel
          pdf={pdf}
          docId={docId}
          ink={ink}
          current={current}
          dark={dark}
          links={links}
          canNote={Boolean(pdf && meta && !meta.notebook)}
          onGo={goToPage}
          onOpen={onOpen}
          onNote={() => { setNoteError(null); setNoteDialog(true); }}
        />
      )}

      <Toolbar
        tool={tool}
        onTool={chooseTool}
        prefs={prefs}
        onPrefs={setPrefs}
        panel={panel}
        onPanel={setPanel}
        canUndo={undoStack.current.length > 0}
        canRedo={redoStack.current.length > 0}
        onUndo={undo}
        onRedo={redo}
        zoom={zoom}
        onZoomBy={(f) => applyZoom(zoomApi.target() * f)}
        dark={dark}
        onClearPage={clearPage}
        onSelectAll={selectAll}
      />
    </div>
  );
}
