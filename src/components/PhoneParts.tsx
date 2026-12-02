import { useEffect, useRef, useState } from 'react';
import { useLiquidBar } from '../lib/liquid';
import { setFast, useFast } from '../lib/fastMode';
import { hapticsOn, hapticsSupported, setHaptics } from '../lib/haptics';
import { count, lang, setLang, t } from '../lib/i18n';
import { createPortal } from 'react-dom';
import type { DocMeta } from '../lib/types';
import {
  BooksIcon, CheckIcon, ChevronIcon, DownloadIcon, FolderMoveIcon, FolderPlusIcon, MarkIcon, MoonIcon, PlusIcon, ShieldIcon,
  BoltIcon, ToolsIcon, VibrateIcon, SparkIcon, StarIcon, SunIcon, TrashIcon, UploadIcon, UserIcon, PencilIcon, ShareIcon, CodeIcon,
} from './icons';
import { useSyncStatus } from '../lib/sync/useSync';
import { InstallChip } from './PwaBits';
import { PlanCard } from './Paywall';
import { AccountCard, GlobeIcon } from './SyncControl';
import { TOOLS, type ToolId } from './toolList';
import { Cover } from './Cover';
import { ToolArt } from './ToolArt';

export type PhoneTab = 'shelf' | 'notes' | 'tools' | 'share' | 'me';

/** The bar at the bottom of the phone's library: four places and the plus in the middle (the PDF tools are in the plus, and on Me). */
export function PhoneNav({ tab, onTab, onAdd, news }: { tab: PhoneTab; onTab: (t: PhoneTab) => void; onAdd: () => void; news?: boolean }) {
  const sync = useSyncStatus();
  const bar = useRef<HTMLElement>(null);
  useLiquidBar(bar, '.pn-item', tab);
  // Me is where the account lives: a dot says when syncing needs attention.
  const attention = sync.connected && (sync.state === 'reauth' || sync.state === 'error');
  const item = (id: PhoneTab, label: string, icon: React.ReactNode) => (
    <button key={id} className={`pn-item${tab === id ? ' on' : ''}`} onClick={() => onTab(id)} aria-current={tab === id ? 'page' : undefined}>
      <span className="pn-pill">
        {icon}
        {id === 'me' && attention && <i className="pn-dot" aria-label={t('Sync needs attention')} />}
        {id === 'share' && news && tab !== 'share' && <i className="pn-dot" aria-label={t('Something new')} />}
      </span>
      {label}
    </button>
  );
  // In the body, not inside the page: the page's entrance animation would otherwise be what "fixed" means to it.
  return createPortal(
    <nav className="phone-nav" aria-label={t('Main')} ref={bar}>
      {item('shelf', t('Library'), <BooksIcon />)}
      {item('notes', t('Notes'), <MarkIcon />)}
      <button className="pn-plus" onClick={onAdd} aria-label={t('Add')} aria-haspopup="dialog"><PlusIcon /></button>
      {item('share', t('Sharing'), <ShareIcon />)}
      {item('me', t('Me'), <UserIcon />)}
    </nav>,
    document.body,
  );
}

/** A sheet rising from the bottom, closed by its backdrop, the grab bar or Escape. */
function Sheet({ title, onClose, children, label }: { title?: string; onClose: () => void; children: React.ReactNode; label: string }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  return createPortal(
    <div className="phone-sheet-wrap" role="dialog" aria-modal="true" aria-label={label}>
      <div className="phone-scrim" onClick={onClose} />
      <div className="phone-sheet">
        <button className="phone-grab" onClick={onClose} aria-label={t('Close')} />
        {title && <h3 className="phone-sheet-title">{title}</h3>}
        {children}
      </div>
    </div>,
    document.body,
  );
}

function Row({ icon, title, sub, onClick, danger, label }: { icon: React.ReactNode; title: string; sub?: string; onClick: () => void; danger?: boolean; label?: string }) {
  return (
    <button className={`sheet-row${danger ? ' danger' : ''}`} onClick={onClick} aria-label={label}>
      <span className="sheet-row-icon">{icon}</span>
      <span className="sheet-row-text">
        <span className="sheet-row-title">{title}</span>
        {sub && <span className="sheet-row-sub">{sub}</span>}
      </span>
      <span className="sheet-row-go" aria-hidden="true"><ChevronIcon /></span>
    </button>
  );
}

/** What the plus adds: files, a note, a folder. */
export function AddSheet({ onFiles, onNote, onFolder, onCode, onTools, onClose }: { onFiles: () => void; onNote: () => void; onFolder?: () => void; onCode?: () => void; onTools?: () => void; onClose: () => void }) {
  return (
    <Sheet title={t('Add something')} onClose={onClose} label={t('Add something')}>
      <Row icon={<UploadIcon />} title={t('Add files')} sub={t('PDF, Office files, text, pictures')} onClick={onFiles} />
      <Row icon={<PencilIcon />} title={t('New note')} sub={t('Blank, lined, squared or dotted paper')} onClick={onNote} label={t('New note')} />
      {onFolder && <Row icon={<FolderPlusIcon />} title={t('New folder')} sub={t('Group notes by course or client')} onClick={onFolder} />}
      {onCode && <Row icon={<CodeIcon />} title={t('Enter a code')} sub={t('A document or library a friend shared')} onClick={onCode} />}
      {onTools && <Row icon={<ToolsIcon />} title={t('PDF tools')} sub={t('Merge, split, crop, reorder pages')} onClick={onTools} />}
    </Sheet>
  );
}

/** The actions of one document (the three dots on its card). */
export function BookSheet({ doc, canMove, onStar, onMove, onDownload, onShare, onRemove, onClose }: {
  doc: DocMeta;
  canMove: boolean;
  onStar: () => void;
  onMove: () => void;
  onDownload: () => void;
  onShare: () => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  return (
    <Sheet title={doc.name} onClose={onClose} label={t('{name}: actions', { name: doc.name })}>
      <Row icon={<StarIcon />} title={doc.starred ? t('Remove the star') : t('Star')} onClick={onStar} />
      {canMove && <Row icon={<FolderMoveIcon />} title={t('Move to a folder')} onClick={onMove} />}
      <Row icon={<DownloadIcon />} title={t('Download')} onClick={onDownload} />
      <Row icon={<ShareIcon />} title={t('Share with a code')} sub={t('Someone else adds it to their library')} onClick={onShare} />
      <Row icon={<TrashIcon />} title={t('Remove from this device')} onClick={onRemove} danger />
    </Sheet>
  );
}

const STEPS: Record<ToolId, string[]> = {
  merge: [t('Add the PDFs'), t('Put them in order'), t('Download the one file')],
  split: [t('Choose a document'), t('Set how to cut it'), t('Download the pieces')],
  crop: [t('Choose a document'), t('Drag the frame'), t('Download the result')],
  edit: [t('Choose a document'), t('Reorder, rotate, delete'), t('Download the result')],
};
const DETAIL: Record<ToolId, string> = {
  merge: t('Put several PDFs in the order you want, and get one file.'),
  split: t('Cut a PDF into parts, or pull out just the pages you need.'),
  crop: t('Trim the margins off every page, or only some of them.'),
  edit: t('Reorder, rotate, delete or add pages in one document.'),
};

const recent = (docs: DocMeta[]) =>
  docs.filter((d) => !d.kind && !d.attached).sort((a, b) => b.openedAt - a.openedAt).slice(0, 10);

function DocCover({ d, on, onClick }: { d: DocMeta; on?: boolean; onClick: () => void }) {
  return (
    <button className={`tw-doc${on ? ' on' : ''}`} onClick={onClick} aria-pressed={on === undefined ? undefined : on}>
      <span className="tw-cover"><Cover meta={d} />{on && <span className="tw-check"><CheckIcon /></span>}</span>
      <span className="tw-name">{d.name}</span>
    </button>
  );
}

/** The PDF tools: on a computer a list with the chosen tool open beside it, on a phone a grid of cards. */
export function ToolsPage({ phone, docs, onPick }: { phone: boolean; docs: DocMeta[]; onPick: (id: ToolId, start?: DocMeta[]) => void }) {
  return phone ? <PhoneTools docs={docs} onPick={onPick} /> : <Workbench docs={docs} onPick={onPick} />;
}

const Privacy = () => <p className="tools-privacy"><ShieldIcon /> {t('Done on your device · never uploaded')}</p>;

function Workbench({ docs, onPick }: { docs: DocMeta[]; onPick: (id: ToolId, start?: DocMeta[]) => void }) {
  const [id, setId] = useState<ToolId>('merge');
  const [chosen, setChosen] = useState<string[]>([]);
  const meta = TOOLS.find((x) => x.id === id)!;
  const list = recent(docs);
  const pickTool = (next: ToolId) => { setId(next); setChosen([]); };
  const toggle = (d: DocMeta) => setChosen((c) => (c.includes(d.id) ? c.filter((x) => x !== d.id) : [...c, d.id]));
  const chosenDocs = chosen.flatMap((x) => list.filter((d) => d.id === x));
  return (
    <section className="workbench" aria-label={t('PDF tools')}>
      <div className="tools-intro">
        <p>{t('Pick a tool on the left; its details open right here.')}</p>
        <Privacy />
      </div>
      <div className="wb-grid">
        <ul className="wb-list" role="tablist" aria-orientation="vertical" aria-label={t('Tools')}>
          {TOOLS.map((tool) => (
            <li key={tool.id}>
              <button
                role="tab"
                id={`wb-tab-${tool.id}`}
                aria-selected={id === tool.id}
                aria-controls="wb-panel"
                className={`wb-item c-${tool.color}${id === tool.id ? ' on' : ''}`}
                onClick={() => pickTool(tool.id)}
              >
                <span className="wb-icon"><tool.Icon /></span>
                <span className="wb-text"><b>{tool.title}</b><small>{tool.blurb}</small></span>
              </button>
            </li>
          ))}
        </ul>
        <div className={`wb-panel c-${meta.color}`} id="wb-panel" role="tabpanel" aria-labelledby={`wb-tab-${id}`} key={id}>
          <header className="wb-head">
            <div>
              <span className="wb-icon big"><meta.Icon /></span>
              <h2>{meta.title}</h2>
              <p>{DETAIL[id]}</p>
            </div>
            <ToolArt id={id} />
          </header>
          <div className="wb-start">
            <strong>{id === 'merge' ? t('Choose the PDFs to join') : t('Choose a PDF to work on')}</strong>
            <span>{t('from your library below, or from this device')}</span>
            <button className="chip-button chip-primary" onClick={() => onPick(id, id === 'merge' ? chosenDocs : undefined)}>
              {id === 'merge' && chosenDocs.length ? t('Start with {what}', { what: count(chosenDocs.length, 'PDF', 'PDFs') }) : t('Choose files')}
            </button>
          </div>
          <ol className="wb-steps">
            {STEPS[id].map((step, i) => <li key={step}><i>{i + 1}</i>{step}</li>)}
          </ol>
          {list.length > 0 && (
            <>
              <h3 className="wb-label">{t('From your library')}</h3>
              <div className="wb-docs">
                {list.map((d) => (
                  <DocCover
                    key={d.id}
                    d={d}
                    on={id === 'merge' ? chosen.includes(d.id) : undefined}
                    onClick={() => (id === 'merge' ? toggle(d) : onPick(id, [d]))}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}

function PhoneTools({ docs, onPick }: { docs: DocMeta[]; onPick: (id: ToolId, start?: DocMeta[]) => void }) {
  const [doc, setDoc] = useState<DocMeta | null>(null);
  const list = recent(docs);
  return (
    <section className="phone-page tools-phone" aria-label={t('PDF tools')}>
      <Privacy />
      <div className="tp-grid">
        {TOOLS.map(({ id, title, blurb, color, Icon }, i) => (
          <button key={id} className={`tp-card c-${color}`} style={{ ['--i' as string]: i }} onClick={() => onPick(id)}>
            <span className="tp-icon"><Icon /></span>
            <ToolArt id={id} />
            <span className="tp-title">{title}</span>
            <span className="tp-blurb">{blurb}</span>
          </button>
        ))}
      </div>
      {list.length > 0 && (
        <>
          <h3 className="wb-label">{t('Start from a document')}</h3>
          <div className="tp-docs">
            {list.map((d) => <DocCover key={d.id} d={d} onClick={() => setDoc(d)} />)}
          </div>
        </>
      )}
      {doc && (
        <Sheet title={doc.name} onClose={() => setDoc(null)} label={t('{name}: choose a tool', { name: doc.name })}>
          {TOOLS.map(({ id, title, blurb, color, Icon }) => (
            <button key={id} className={`tool-row sheet-tool c-${color}`} onClick={() => { const d = doc; setDoc(null); onPick(id, [d]); }}>
              <span className="tool-row-icon"><Icon /></span>
              <span className="tool-row-text"><span className="tool-row-title">{title}</span><span className="tool-row-blurb">{blurb}</span></span>
              <span className="sheet-row-go" aria-hidden="true"><ChevronIcon /></span>
            </button>
          ))}
        </Sheet>
      )}
    </section>
  );
}

/** Account, night paper, installing the app, and the small print. */
export function MePage({ dark, onTheme, docCount, onTour, onTools }: { dark: boolean; onTheme: () => void; docCount: number; onTour?: () => void; onTools?: () => void }) {
  const [touch, setTouch] = useState(hapticsOn);
  const fast = useFast();
  return (
    <section className="phone-page" aria-label={t('Me')}>
      <AccountCard />
      <InstallChip card />
      <PlanCard docCount={docCount} />
      <div className="me-card me-list">
        <button className="me-row" onClick={onTheme} role="switch" aria-checked={dark}>
          <span className="me-row-icon">{dark ? <SunIcon /> : <MoonIcon />}</span>
          <span className="me-row-text">
            <span className="me-row-title">{t('Night paper')}</span>
            <span className="me-row-sub">{t('Easier on the eyes in the dark')}</span>
          </span>
          <span className={`switch${dark ? ' on' : ''}`} aria-hidden="true" />
        </button>
        <button className="me-row" onClick={() => setFast(!fast)} role="switch" aria-checked={fast}>
          <span className="me-row-icon"><BoltIcon /></span>
          <span className="me-row-text">
            <span className="me-row-title">{t('Fast mode')}</span>
            <span className="me-row-sub">{t('No animations or blur, for older devices')}</span>
          </span>
          <span className={`switch${fast ? ' on' : ''}`} aria-hidden="true" />
        </button>
        {hapticsSupported && (
          <button className="me-row" onClick={() => { const next = !touch; setTouch(next); setHaptics(next); }} role="switch" aria-checked={touch}>
            <span className="me-row-icon"><VibrateIcon /></span>
            <span className="me-row-text">
              <span className="me-row-title">{t('Touch feedback')}</span>
              <span className="me-row-sub">{t('A light vibration when you tap')}</span>
            </span>
            <span className={`switch${touch ? ' on' : ''}`} aria-hidden="true" />
          </button>
        )}
        {onTools && (
          <button className="me-row" onClick={onTools}>
            <span className="me-row-icon"><ToolsIcon /></span>
            <span className="me-row-text"><span className="me-row-title">{t('PDF tools')}</span><span className="me-row-sub">{t('Merge, split, crop, reorder pages')}</span></span>
            <span className="sheet-row-go" aria-hidden="true"><ChevronIcon /></span>
          </button>
        )}
        {onTour && (
          <button className="me-row" onClick={onTour}>
            <span className="me-row-icon"><SparkIcon /></span>
            <span className="me-row-text"><span className="me-row-title">{t('How it works')}</span><span className="me-row-sub">{t('A short tour')}</span></span>
            <span className="sheet-row-go" aria-hidden="true"><ChevronIcon /></span>
          </button>
        )}
        <a className="me-row" href="/privacy.html"><span className="me-row-icon"><ShieldIcon /></span><span className="me-row-text"><span className="me-row-title">{t('Privacy')}</span></span><span className="sheet-row-go"><ChevronIcon /></span></a>
        <a className="me-row" href="/terms.html"><span className="me-row-icon"><ShieldIcon /></span><span className="me-row-text"><span className="me-row-title">{t('Terms')}</span></span><span className="sheet-row-go"><ChevronIcon /></span></a>
        <button className="me-row" onClick={() => setLang(lang === 'tr' ? 'en' : 'tr')}>
          <span className="me-row-icon"><GlobeIcon /></span>
          <span className="me-row-text">
            <span className="me-row-title">{t('Language')}</span>
            <span className="me-row-sub">{lang === 'tr' ? 'Türkçe' : 'English'}</span>
          </span>
          <span className="sheet-row-go" aria-hidden="true"><ChevronIcon /></span>
        </button>
      </div>
    </section>
  );
}
