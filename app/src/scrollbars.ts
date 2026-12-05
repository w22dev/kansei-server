/** Shared by the app and the separately served Workspace page. */
export const SCROLLBAR_CSS = `
:where(*) {
  scrollbar-width: thin;
  scrollbar-color: transparent transparent;
  transition: scrollbar-color 180ms ease-out;
}
[data-kansei-scrolling] {
  scrollbar-color: var(--kansei-faint, var(--faint, #888)) transparent;
}
/* Older WebKit uses pseudo-elements instead of scrollbar-color. */
@supports not (scrollbar-color: gray transparent) {
  ::-webkit-scrollbar { width: 8px; height: 8px; }
  ::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent; }
  ::-webkit-scrollbar-thumb { background: transparent; border-radius: 999px; }
  [data-kansei-scrolling]::-webkit-scrollbar-thumb { background: var(--kansei-faint, var(--faint, #888)); }
}
@media (prefers-reduced-motion: reduce) {
  :where(*) { transition: none; }
}
`;

/** Self-contained so the Workspace can run the same helper without a build step. */
export function installScrollbars() {
  const timers = new WeakMap<Element, ReturnType<typeof setTimeout>>();
  document.addEventListener('scroll', (event) => {
    const element = event.target === document ? document.scrollingElement : event.target;
    if (!(element instanceof Element)) return;
    clearTimeout(timers.get(element));
    element.setAttribute('data-kansei-scrolling', '');
    timers.set(element, setTimeout(() => {
      element.removeAttribute('data-kansei-scrolling');
      timers.delete(element);
    }, 900));
  }, { capture: true, passive: true });
}
