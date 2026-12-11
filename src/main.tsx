import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { UpdateToast } from './components/PwaBits';
import { applyFast, fastOn } from './lib/fastMode';
import { withholdWebGL } from './lib/liteGraphics';
import { startLiquid } from './lib/liquid';
import { listenForLaunchFiles, registerServiceWorker } from './lib/pwa';
import './styles.css';
import './glass.css';
import { GlassHost } from './components/glass/dialogs';

applyFast();
// Fast mode (chosen, or set by itself without hardware acceleration) keeps the glass in plain CSS.
if (fastOn()) withholdWebGL();
registerServiceWorker();
listenForLaunchFiles();
startLiquid();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <UpdateToast />
    <GlassHost />
  </StrictMode>,
);
