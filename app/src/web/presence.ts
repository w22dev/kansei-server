/**
 * Tells Kansei while the owner is using it in this browser, so it does not also send a push notification to their
 * phone for what they can see here (see `seen` in src/server/push.ts). "Using" is the tab in front and touched in
 * the last two minutes: a tab left open on a desk for the night is not somebody reading it.
 */
const INTERVAL_MS = 30_000;
const IDLE_MS = 120_000;

export function installPresence(): void {
  let touched = Date.now();
  const touch = () => { touched = Date.now(); };
  for (const name of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart']) window.addEventListener(name, touch, { capture: true, passive: true });

  const inUse = () => document.visibilityState === 'visible' && document.hasFocus()
    // What is typed and clicked inside the Workspace page never reaches this window: it is another origin.
    && (Date.now() - touched < IDLE_MS || document.activeElement?.tagName === 'IFRAME');
  const beat = () => {
    if (inUse()) void fetch('/api/presence', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => { /* offline: the next one says it */ });
  };
  // Coming back to the tab says so at once, not at the next half minute.
  const back = () => { touch(); beat(); };
  window.addEventListener('focus', back);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') back(); });
  setInterval(beat, INTERVAL_MS);
  beat();
}
