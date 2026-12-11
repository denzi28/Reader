// Leafpage's own doors into Liquid Glass UI (src/components/liquid-glass, copied verbatim, MIT).
// The kit is customised only through its props and classes: these wrappers pass Leafpage's paper
// colours and words to it, so the screens that use them stay free of Tailwind classes.
import { useId, useSyncExternalStore, type ReactNode } from 'react';
import { useFast } from '../../lib/fastMode';
import { GlassTabs } from '@/components/liquid-glass';
import { GlassSelect } from '@/components/liquid-glass/glass-select';
import { RangeSlider } from '@/components/liquid-glass/controls/RangeSlider';
import { Switch } from '@/components/liquid-glass/controls/Switch';
import type { IconName } from '@/components/liquid-glass/controls/Icon';

/** The accent of day and night paper (--accent in styles.css). The glass controls take a colour, not a variable. */
const ACCENT = { light: '#8a4b2a', dark: '#d79a5f' } as const;

function watchTheme(change: () => void) {
  const watcher = new MutationObserver(change);
  watcher.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => watcher.disconnect();
}

export function usePaperAccent() {
  return useSyncExternalStore(
    watchTheme,
    () => (document.documentElement.dataset.theme === 'dark' ? ACCENT.dark : ACCENT.light),
    () => ACCENT.light,
  );
}

/** Two to five choices in a row: the selection travels as a glass lens. */
export function GlassSeg<T extends string>({ label, value, options, onPick }: {
  label: string;
  value: T;
  options: [T, string][];
  onPick: (v: T) => void;
}) {
  return (
    <GlassTabs
      aria-label={label}
      size="sm"
      value={value}
      onValueChange={onPick}
      highlightClassName="bg-[var(--page)] text-[var(--ink)]"
      options={options.map(([id, text]) => ({ value: id, label: text }))}
    />
  );
}

/** A range with a glass thumb that opens into a lens while held. */
export function GlassRange({ label, value, min, max, step = 1, onChange, startIcon, endIcon }: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (v: number) => void;
  startIcon?: IconName;
  endIcon?: IconName;
}) {
  const accent = usePaperAccent();
  const fast = useFast();
  const id = useId();
  // Fast mode: the glass slider draws only on WebGL, so a plain range takes its place.
  if (fast) {
    return (
      <div className="flex w-full flex-col gap-2">
        <label htmlFor={id} className="px-1 text-[13px] font-medium text-[var(--ink)]">{label}</label>
        <input id={id} type="range" min={min} max={max} step={step} value={value}
          onChange={(e) => onChange(Number(e.target.value))} className="w-full cursor-pointer" style={{ accentColor: accent }} />
      </div>
    );
  }
  return (
    <div className="w-full [&>*]:max-w-none">
      <RangeSlider
        label={label}
        value={value}
        min={min}
        max={max}
        step={step}
        onChange={onChange}
        showValue={false}
        size="sm"
        startIcon={startIcon ?? 'none'}
        endIcon={endIcon ?? 'none'}
        color={accent}
      />
    </div>
  );
}

/** An on/off setting that takes effect at once: the knob swells into a lens as it crosses. */
export function GlassToggle({ label, description, checked, onChange, disabled }: {
  label: string;
  description?: string;
  checked: boolean;
  onChange: (on: boolean) => void;
  disabled?: boolean;
}) {
  const accent = usePaperAccent();
  const fast = useFast();
  const id = useId();
  // Fast mode: the glass switch draws only on WebGL, so a plain CSS switch takes its place.
  if (fast) {
    return (
      <div className="inline-flex flex-row-reverse items-center gap-3">
        <button id={id} type="button" role="switch" aria-checked={checked} disabled={disabled} onClick={() => onChange(!checked)}
          className="relative h-[22px] w-[38px] shrink-0 cursor-pointer rounded-full disabled:cursor-not-allowed disabled:opacity-40"
          style={{ background: checked ? accent : 'rgba(120,110,90,.35)' }}>
          <span aria-hidden className="absolute top-[2px] left-[2px] size-[18px] rounded-full bg-white shadow-sm" style={{ transform: checked ? 'translateX(16px)' : 'none' }} />
        </button>
        <label htmlFor={id} className="flex cursor-pointer flex-col text-start select-none">
          <span className="text-[13px] font-medium text-[var(--ink)]">{label}</span>
          {description && <span className="text-[12px] text-[var(--muted)]">{description}</span>}
        </label>
      </div>
    );
  }
  return (
    <Switch
      label={label}
      description={description}
      checked={checked}
      onChange={onChange}
      disabled={disabled}
      labelSide="left"
      size="sm"
      color={accent}
    />
  );
}

/**
 * A row of the Me page or a share card: an optional icon, then the glass switch with its title and
 * line under it, the switch on the trailing edge. Replaces a whole-row <button role="switch">.
 */
export function GlassSwitchRow({ icon, title, sub, checked, onChange, disabled, className = '' }: {
  icon?: ReactNode;
  title: string;
  sub?: string;
  checked: boolean;
  onChange: (on: boolean) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div className={`me-row me-row-glass ${className}`}>
      {icon && <span className="me-row-icon">{icon}</span>}
      <div className="me-glass">
        <GlassToggle label={title} description={sub} checked={checked} onChange={onChange} disabled={disabled} />
      </div>
    </div>
  );
}

/** A select whose list stretches out of its button on a glass neck; its label is read, not shown. */
export function GlassQuietSelect<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
}) {
  return (
    <GlassSelect
      label={<span className="sr-only">{label}</span>}
      className="w-52 gap-0"
      value={value}
      onValueChange={(v) => { if (v) onChange(v as T); }}
      options={options}
    />
  );
}

/** Two to five icon choices (grid or list…) in one glass lens. Each icon is named for screen readers. */
export function GlassIconTabs<T extends string>({ label, value, options, onPick }: {
  label: string;
  value: T;
  options: { value: T; label: string; icon: ReactNode }[];
  onPick: (v: T) => void;
}) {
  return (
    <GlassTabs
      aria-label={label}
      value={value}
      onValueChange={onPick}
      highlightClassName="bg-[var(--page)] text-[var(--ink)]"
      options={options.map((o) => ({ value: o.value, label: '', icon: o.icon, 'aria-label': o.label }))}
    />
  );
}
