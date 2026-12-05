import { useEffect, useState } from 'react';

/**
 * Phones and tablets: keeps the app inside the part of the screen that is actually visible.
 *
 * A software keyboard does not shrink the page on iOS or Android. It covers the bottom of it, and the browser
 * then scrolls the whole page to bring the focused field into view, which pushes the top of the app off screen.
 * This measures the visible area instead and hands it to the stylesheet as `--viewport-height` and
 * `--viewport-top`, so the shell and the dialogs end where the keyboard begins.
 */
export function installViewport(): void {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const root = document.documentElement;
  const apply = () => {
    // Pinch-zoomed: the visible area is a window onto a larger layout, so leave the layout as it is.
    if (Math.abs(viewport.scale - 1) > 0.01) return;
    root.style.setProperty('--viewport-height', `${viewport.height}px`);
    root.style.setProperty('--viewport-top', `${viewport.offsetTop}px`);
    // Resizing a desktop window moves both heights together, so only a keyboard opens a gap this large.
    root.toggleAttribute('data-keyboard', window.innerHeight - viewport.height > 150);
  };
  viewport.addEventListener('resize', apply);
  viewport.addEventListener('scroll', apply);
  apply();
}

/** True while a software keyboard covers part of the screen. A hardware keyboard never sets it. */
export const softKeyboardOpen = (): boolean => document.documentElement.hasAttribute('data-keyboard');

/** True on touch-first devices, where focusing a field raises the keyboard. */
export const touchFirst = (): boolean => window.matchMedia('(pointer: coarse)').matches;

/** Whether a media query matches, kept up to date. */
export function useMedia(query: string) {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const update = () => setMatches(list.matches);
    update();
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, [query]);
  return matches;
}
