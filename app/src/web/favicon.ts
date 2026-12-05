import orbit from './orbit.svg';
import { PALETTES, isBuiltInTheme } from '../server/themes.ts';
import type { Settings } from '../server/types.ts';

let source: Promise<string> | undefined;

/** Recolours the tab icon with the theme's accent, light and dark, by swapping in a tinted copy of the logo. */
export async function setFavicon(theme: string, custom?: Settings['customPalette']): Promise<void> {
  const colors = theme === 'custom' ? custom : isBuiltInTheme(theme) ? PALETTES[theme] : undefined;
  if (!colors) return;
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) return;
  try {
    source ??= fetch(orbit).then((response) => response.text());
    const { light, dark } = colors;
    const style = `<style>path{fill:${light.accent}}@media (prefers-color-scheme:dark){path{fill:${dark.accent}}}</style>`;
    const svg = (await source).replace(/<style>[\s\S]*?<\/style>/, style);
    link.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  } catch {
    source = undefined; // try again on the next change; the default icon stays meanwhile
  }
}
