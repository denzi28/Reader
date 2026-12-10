import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { UpdateToast } from './components/PwaBits';
import { applyFast } from './lib/fastMode';
import { startLiquid } from './lib/liquid';
import { listenForLaunchFiles, registerServiceWorker } from './lib/pwa';
import './styles.css';
import './glass.css';
import { GlassHost } from './components/glass/dialogs';

applyFast();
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
