import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { appThemeCss } from '../server/themes.ts';
import { setFavicon } from './favicon.ts';
import { installScrollbars, SCROLLBAR_CSS } from '../scrollbars.ts';
import { installPresence } from './presence.ts';
import { installViewport } from './viewport.ts';
import { MIN_FONT_SIZE, MAX_FONT_SIZE } from '../server/types.ts';

// Theme colours, before anything renders.
const themes = document.createElement('style');
themes.id = 'kansei-themes';
themes.textContent = appThemeCss();
document.head.prepend(themes);

const scrollbars = document.createElement('style');
scrollbars.textContent = SCROLLBAR_CSS;
document.head.append(scrollbars);
installScrollbars();
installViewport();
installPresence();

// Paint the last theme and appearance this browser saw before the first render, so a reload does not flash the default.
try {
  const theme = localStorage.getItem('kansei.theme');
  if (theme) {
    document.documentElement.dataset.theme = theme;
    void setFavicon(theme);
  }
  const appearance = localStorage.getItem('kansei.appearance');
  if (appearance) document.documentElement.dataset.appearance = appearance;
  const font = localStorage.getItem('kansei.uiFont');
  if (font) document.documentElement.dataset.uiFont = font;
  const sizes = JSON.parse(localStorage.getItem('kansei.fontSizes') ?? '{}');
  for (const pane of ['agents', 'chat'] as const) {
    const size = sizes?.[pane];
    if (Number.isInteger(size) && size >= MIN_FONT_SIZE && size <= MAX_FONT_SIZE) {
      document.documentElement.style.setProperty(`--${pane}-font-scale`, String(size / 100));
    }
  }
} catch { /* private mode: the server's choice applies once it loads */ }

createRoot(document.getElementById('root')!).render(<App />);
