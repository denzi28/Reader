import { useRef, type ReactNode } from 'react';
import { useLiquidBar } from '../lib/liquid';
import { t } from '../lib/i18n';
import { BooksIcon, MarkIcon, ShareIcon, ToolsIcon } from './icons';
import { Wordmark } from './Wordmark';

export type DeskTab = 'shelf' | 'notes' | 'tools' | 'share';

/** The desktop library's bar along the top: where to go, search, adding things and the account. */
export function TopBar({ tab, onTab, search, actions, account, news }: {
  tab: DeskTab;
  /** Something new came in on the Share page. */
  news?: boolean;
  onTab: (t: DeskTab) => void;
  search: ReactNode;
  actions: ReactNode;
  account: ReactNode;
}) {
  const tabs = useRef<HTMLElement>(null);
  useLiquidBar(tabs, 'button', tab);
  const item = (id: DeskTab, icon: ReactNode, label: string, dot = false) => (
    <button className={tab === id ? 'on' : ''} onClick={() => onTab(id)} aria-current={tab === id ? 'page' : undefined}>
      {icon}
      <span>{label}</span>
      {dot && <i className="tab-dot" aria-label={t('Something new')} />}
    </button>
  );
  return (
    <header className="deskbar">
      <h1 className="brand"><Wordmark /></h1>
      <nav className="top-tabs" aria-label={t('Sections')} ref={tabs}>
        {item('shelf', <BooksIcon />, t('Library'))}
        {item('notes', <MarkIcon />, t('Notes'))}
        {item('tools', <ToolsIcon />, t('PDF tools'))}
        {item('share', <ShareIcon />, t('Sharing'), Boolean(news) && tab !== 'share')}
      </nav>
      <div className="top-right">
        {search}
        {actions}
        {account}
      </div>
    </header>
  );
}
