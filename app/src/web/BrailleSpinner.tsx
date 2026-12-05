import { useEffect, useRef } from 'react';
import { BRAILLE_FRAMES, BrailleClock, drawnOnPage } from './braille.ts';

let clock: BrailleClock | null = null;

/** The page's one Braille clock, made when the first spinner appears. */
function brailleClock(): BrailleClock {
  if (clock) return clock;
  const still = window.matchMedia('(prefers-reduced-motion: reduce)');
  clock = new BrailleClock({
    now: () => performance.now(),
    every: (tick, ms) => window.setInterval(tick, ms),
    cancel: (timer) => window.clearInterval(timer as number),
    still: () => still.matches,
    watch: (refresh) => {
      // What shows or hides the chat without scrolling: the narrow layout's Chat and Workspace switch and the wide
      // one's hidden panes (data-view and data-panes on the shell), a resize across the narrow layout's width, the
      // tab coming forward, and Reduce Motion.
      const panes = new MutationObserver(refresh);
      panes.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['data-view', 'data-panes', 'hidden'] });
      window.addEventListener('resize', refresh);
      document.addEventListener('visibilitychange', refresh);
      still.addEventListener('change', refresh);
      return () => {
        panes.disconnect();
        window.removeEventListener('resize', refresh);
        document.removeEventListener('visibilitychange', refresh);
        still.removeEventListener('change', refresh);
      };
    },
  });
  return clock;
}

/**
 * The Braille spinner beside a line that says what an agent is doing: the live activity step, and the handoff notes
 * being written. It takes that line's size and colour. It moves only while it can be seen: the tab is shown, its pane
 * is not hidden, it is scrolled into view, and the system does not ask for less motion (then it holds ⠋).
 */
export function BrailleSpinner() {
  const box = useRef<HTMLSpanElement>(null);
  const face = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const node = box.current;
    const text = face.current?.firstChild;
    if (!node || !text) return;
    const spinners = brailleClock();
    let inView = true;
    const remove = spinners.add({
      shown: () => inView && document.visibilityState === 'visible' && drawnOnPage(node, window),
      // The text React drew, changed in place: it never draws another, so it never notices.
      draw: (frame) => { if (text.nodeValue !== frame) text.nodeValue = frame; },
    });
    const view = new IntersectionObserver((entries) => {
      inView = entries[entries.length - 1]!.isIntersecting;
      spinners.refresh();
    });
    view.observe(node);
    return () => {
      view.disconnect();
      remove();
    };
  }, []);
  return <span className="braille-spinner" ref={box} aria-hidden="true"><span className="braille-cell">⣿</span><span ref={face}>{BRAILLE_FRAMES[0]}</span></span>;
}
