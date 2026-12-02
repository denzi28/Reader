import type { ReactNode } from 'react';
import { calm } from '../../lib/fastMode';
import { t } from '../../lib/i18n';

const LOOP = '6s';

/** One value changing at given moments of the loop (SMIL, so it runs anywhere without a script). */
function Anim({ attr, values, times }: { attr: string; values: string; times: string }) {
  return <animate attributeName={attr} values={values} keyTimes={times} dur={LOOP} repeatCount="indefinite" calcMode="linear" />;
}

/**
 * The little film at the top of the welcome page: a highlight made on your page
 * flies, with the code, to your friend's; their pen note comes back to you.
 * Without motion (reduced motion, fast mode) it shows how it ends.
 */
export function ShareScene() {
  const still = calm();
  const ARC = 'M150 118 C 215 22, 305 22, 370 118';
  const BACK = 'M370 118 C 305 22, 215 22, 150 118';
  const you = t('You').slice(0, 1).toUpperCase();
  const friend = t('Friend').slice(0, 1).toUpperCase();
  return (
    <svg className="sb-scene" viewBox="0 0 520 270" role="img" aria-label={t('A highlight made on your page appears on your friend’s, and their note comes back to you.')}>
      <path className="sb-arc" d={ARC} />
      {/* your page */}
      <g transform="translate(36 42) rotate(-4 85 102)">
        <rect className="sb-page" width="170" height="205" rx="12" />
        <rect className="sb-title" x="16" y="22" width="96" height="10" rx="5" />
        {[52, 74, 118, 140, 162].map((y) => <rect key={y} className="sb-line" x="16" y={y} width={y === 140 ? 100 : 138} height="7" rx="3.5" />)}
        <rect className="sb-line" x="16" y="96" width="138" height="7" rx="3.5" />
        <rect className="sb-hl" x="12" y="91" height="16" rx="3" width={still ? 120 : 0}>
          {!still && <Anim attr="width" values="0;0;120;120;120;0" times="0;0.05;0.2;0.9;0.97;1" />}
        </rect>
        <path className="sb-pen" d="M18 179 q14 -10 28 0 t28 0 t28 0" pathLength={1} strokeDasharray="1" strokeDashoffset={still ? 0 : 1}>
          {!still && <Anim attr="stroke-dashoffset" values="1;1;0;0;1" times="0;0.83;0.9;0.97;1" />}
        </path>
        <circle className="sb-av you" cx="4" cy="205" r="17" />
        <text className="sb-av-t" x="4" y="210" textAnchor="middle">{you}</text>
      </g>
      {/* your friend's page */}
      <g transform="translate(314 42) rotate(4 85 102)">
        <rect className="sb-page" width="170" height="205" rx="12" />
        <rect className="sb-title" x="16" y="22" width="96" height="10" rx="5" />
        {[52, 74, 118, 140, 162].map((y) => <rect key={y} className="sb-line" x="16" y={y} width={y === 140 ? 100 : 138} height="7" rx="3.5" />)}
        <rect className="sb-line" x="16" y="96" width="138" height="7" rx="3.5" />
        <rect className="sb-hl" x="12" y="91" width="120" height="16" rx="3" opacity={still ? 1 : 0}>
          {!still && <Anim attr="opacity" values="0;0;1;1;0" times="0;0.45;0.5;0.97;1" />}
        </rect>
        <path className="sb-pen" d="M18 179 q14 -10 28 0 t28 0 t28 0" pathLength={1} strokeDasharray="1" strokeDashoffset={still ? 0 : 1}>
          {!still && <Anim attr="stroke-dashoffset" values="1;1;0;0;1" times="0;0.55;0.65;0.97;1" />}
        </path>
        <circle className="sb-av friend" cx="166" cy="205" r="17" />
        <text className="sb-av-t" x="166" y="210" textAnchor="middle">{friend}</text>
      </g>
      {/* what travels: the highlight there, the note back */}
      {!still && (
        <>
          <circle className="sb-dot" r="9" opacity="0">
            <animateMotion dur={LOOP} repeatCount="indefinite" path={ARC} keyPoints="0;0;1;1" keyTimes="0;0.22;0.45;1" calcMode="linear" />
            <Anim attr="opacity" values="0;0;1;1;0;0" times="0;0.21;0.23;0.44;0.46;1" />
          </circle>
          <circle className="sb-dot back" r="8" opacity="0">
            <animateMotion dur={LOOP} repeatCount="indefinite" path={BACK} keyPoints="0;0;1;1" keyTimes="0;0.66;0.82;1" calcMode="linear" />
            <Anim attr="opacity" values="0;0;1;1;0;0" times="0;0.65;0.67;0.81;0.83;1" />
          </circle>
        </>
      )}
      <g className="sb-code">
        <rect x="202" y="4" width="116" height="30" rx="15" />
        <text x="260" y="24" textAnchor="middle">7PW6-D83Z</text>
      </g>
    </svg>
  );
}

/** "New: sharing notes" — the band at the very top of the welcome page. */
export function ShareBand({ cta }: { cta: ReactNode }) {
  return (
    <section className="shareband" aria-labelledby="shareband-title">
      <div className="sb-text">
        <p className="sb-new"><i>{t('New')}</i>{t('Note sharing')}</p>
        <h2 id="shareband-title">
          {t('Read together,')}<br />
          <span className="hl-under">{t('take notes together.')}</span>
        </h2>
        <p className="sb-lead">{t('Give a document, or your whole library, to a friend with an 8-character code. As you take notes they go to them; with “Both ways” on, theirs come to you.')}</p>
        <ul className="sb-chips">
          <li>{t('One code')}</li>
          <li>{t('Updates by itself')}</li>
          <li>{t('Notes both ways')}</li>
        </ul>
        <div className="sb-cta">
          {cta}
          <a className="link" href="#share-steps">{t('How does it work?')}</a>
        </div>
      </div>
      <div className="sb-art"><ShareScene /></div>
      <ol className="sb-steps" id="share-steps">
        <li><b>1</b><span><strong>{t('Share with a code')}</strong>{t('A document for 7 days, or your library for as long as you like.')}</span></li>
        <li><b>2</b><span><strong>{t('Notes go by themselves')}</strong>{t('What you add and write reaches them in a minute, no button to press.')}</span></li>
        <li><b>3</b><span><strong>{t('Both ways, if you like')}</strong>{t('Turn it on and their notes on your documents come back to you, and on to everyone.')}</span></li>
      </ol>
    </section>
  );
}
