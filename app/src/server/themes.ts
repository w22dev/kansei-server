import { APPEARANCES, paneShowsEffects, THEMES, type Appearance, type BuiltInTheme, type CustomTheme, type Settings, type Theme } from './types.ts';

/** The colours a theme sets. The UI uses them as `--<name>`; Workspace pages get the shared ones as `--kansei-<name>`. */
const TOKENS = ['bg', 'rail', 'panel', 'surface', 'ink', 'muted', 'faint', 'line', 'line-soft', 'hover', 'accent', 'accent-ink', 'accent-wash', 'ok'] as const;
type Palette = Record<(typeof TOKENS)[number], string>;

const palette = (values: string[]): Palette => Object.fromEntries(TOKENS.map((token, index) => [token, values[index]!])) as Palette;

/** Light and dark palettes for each theme. Monotone is neutral grey; the others tint backgrounds and accents. */
export const PALETTES: Record<BuiltInTheme, { light: Palette; dark: Palette }> = {
  mono: {
    light: palette(['#f5f5f4', '#ededec', '#fafafa', '#ffffff', '#1b1b1b', '#6b6b6b', '#9d9d9d', '#dcdcdb', '#e8e8e7', '#e5e5e4', '#1f1f1f', '#ffffff', '#ebebea', '#3f7d4e']),
    dark: palette(['#141414', '#111111', '#191919', '#202020', '#e8e8e8', '#a0a0a0', '#6e6e6e', '#2e2e2e', '#262626', '#282828', '#ececec', '#141414', '#2b2b2b', '#8fc59a']),
  },
  forest: {
    light: palette(['#f4f3ee', '#ecebe4', '#faf9f6', '#ffffff', '#1c201b', '#667062', '#9aa195', '#dddcd3', '#e8e7df', '#e4e3db', '#2f6b3a', '#ffffff', '#e2ecde', '#2f6b3a']),
    dark: palette(['#131714', '#111411', '#181c19', '#1f2520', '#e3e8e0', '#9ba697', '#6b7568', '#2d352d', '#252c25', '#262e27', '#a9ce99', '#13200f', '#253424', '#a9ce99']),
  },
  ocean: {
    light: palette(['#f2f4f6', '#e9edf1', '#f9fafb', '#ffffff', '#1a1f26', '#5f6b78', '#95a0ab', '#d8dee5', '#e5e9ee', '#e1e6ec', '#2457a6', '#ffffff', '#e1e9f6', '#2f7a4a']),
    dark: palette(['#12161b', '#0f1317', '#171c22', '#1e252d', '#e1e7ee', '#98a4b1', '#67727e', '#2a333d', '#232b34', '#252e38', '#9cbcf0', '#0f1a2b', '#1f2b3d', '#8fc59a']),
  },
  ember: {
    light: palette(['#f6f3ef', '#eee9e3', '#fbf9f6', '#ffffff', '#221c17', '#75685c', '#a99d91', '#e0d8cf', '#ebe5de', '#e7e0d8', '#b4532a', '#ffffff', '#f6e3d8', '#3f7d4e']),
    dark: palette(['#181411', '#14110e', '#1d1915', '#25201b', '#ece4dc', '#ab9d90', '#75695e', '#362e27', '#2c2520', '#2e2721', '#f0a77f', '#2a140a', '#3a2a20', '#8fc59a']),
  },
  plum: {
    light: palette(['#f5f3f6', '#ece9ef', '#faf9fb', '#ffffff', '#1f1a24', '#6c6377', '#a199ab', '#ddd8e3', '#e8e4ec', '#e4dfe9', '#6b3fa0', '#ffffff', '#ebe2f5', '#3f7d4e']),
    dark: palette(['#161319', '#121015', '#1b181f', '#231f28', '#e8e2ee', '#a69eb0', '#706879', '#322c39', '#29242f', '#2b2531', '#c7a6ef', '#1e1230', '#2f2540', '#8fc59a']),
  },
};

/**
 * One theme for `selector`, each colour as `light-dark(light, dark)`. Which half applies follows the element's
 * `color-scheme`, so forcing light or dark is one property (see `appearanceCss`) rather than a second set of rules.
 */
function themeBlock(selector: string, { light, dark }: Settings['customPalette'], prefix = '', tokens: readonly string[] = TOKENS): string {
  const lines = tokens.map((token) => `  --${prefix}${token}: light-dark(${light[token]}, ${dark[token]});`);
  return `${selector} {\n${lines.join('\n')}\n}\n`;
}

/** The `color-scheme` for an appearance: both (the system picks), or only one. */
export const colorScheme = (appearance: Appearance): string => appearance === 'system' ? 'light dark' : appearance;

/**
 * The app UI's theme CSS. Monotone (the default) is on :root; every theme also works as [data-theme="…"]
 * on any element, so the settings dialog can preview themes in their own colours. The appearance is
 * `data-appearance` on the root element.
 */
export function appThemeCss(): string {
  return THEMES.map((theme) => themeBlock(theme === THEMES[0] ? `:root, [data-theme="${theme}"]` : `[data-theme="${theme}"]`, PALETTES[theme])).join('')
    + APPEARANCES.map((appearance) => `:root[data-appearance="${appearance}"] { color-scheme: ${colorScheme(appearance)}; }\n`).join('');
}

/** The colours Workspace pages may build on. Sidebar-only colours are left out. */
const WORKSPACE_TOKENS = ['bg', 'panel', 'surface', 'ink', 'muted', 'faint', 'line', 'accent', 'accent-ink', 'accent-wash'] as const;

/** The chosen theme for Workspace pages, as `--kansei-*` variables they can use with their own fallbacks. */
type WorkspaceLook = Pick<Settings, 'theme' | 'appearance' | 'customPalette' | 'background' | 'panes'>;
export function workspaceThemeCss(settings: WorkspaceLook): string {
  const { theme, appearance, customPalette } = settings;
  // Over the window background (or its own tint), Kansei paints the Workspace pane, so the page's own canvas is clear.
  const seeThrough = paneShowsEffects(settings, 'workspace')
    ? '/* Kansei shows its window background behind this page. */\n:root { --kansei-see-through: 1; }\nhtml, body { background-color: transparent !important; }\n'
    : '';
  return `/* Kansei theme: ${theme}, ${appearance}. Use these through var(--kansei-…, fallback). */\n`
    + `:root { color-scheme: ${colorScheme(appearance)}; }\n${themeBlock(':root', theme === 'custom' ? customPalette : PALETTES[theme], 'kansei-', WORKSPACE_TOKENS)}${seeThrough}`;
}

export const customThemeCss = (colors: Settings['customPalette']): string => themeBlock('[data-theme="custom"]', colors);
export const isBuiltInTheme = (value: unknown): value is BuiltInTheme => THEMES.includes(value as BuiltInTheme);
export const isTheme = (value: unknown): value is Theme => value === 'custom' || isBuiltInTheme(value);
export const isAppearance = (value: unknown): value is Appearance => APPEARANCES.includes(value as Appearance);

const rgb = (hex: string) => [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16));
function mix(from: string, to: string, amount: number): string {
  const target = rgb(to);
  return '#' + rgb(from).map((channel, i) => Math.round(channel + (target[i]! - channel) * amount).toString(16).padStart(2, '0')).join('');
}
function luminance(color: string): number {
  const [r, g, b] = rgb(color).map((value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return r! * 0.2126 + g! * 0.7152 + b! * 0.0722;
}
function contrast(a: string, b: string): number {
  const x = luminance(a) + 0.05, y = luminance(b) + 0.05;
  return Math.max(x, y) / Math.min(x, y);
}

/** Keep the preset's typography and status colours, with a tint on surfaces and a readable accent in both modes. */
export function resolveCustomPalette({ base, accent, tint }: CustomTheme): Settings['customPalette'] {
  const adapt = (preset: Palette): Palette => {
    const colors = { ...preset };
    if (tint) {
      for (const token of ['bg', 'rail', 'panel', 'surface', 'line', 'line-soft', 'hover'] as const) {
        colors[token] = mix(preset[token], tint, token === 'surface' ? 0.06 : 0.12);
      }
    }
    if (accent || tint) {
      // The accent is also used as link text and for focus rings.
      const chosen = accent ?? preset.accent;
      const surfaces = [colors.bg, colors.rail, colors.panel, colors.surface, colors.hover];
      for (let step = 0; step <= 20; step++) {
        const candidate = mix(chosen, colors.ink, step / 20);
        if (surfaces.every((surface) => contrast(candidate, surface) >= 4.5)) {
          colors.accent = candidate;
          break;
        }
      }
      colors['accent-ink'] = contrast(colors.accent, '#ffffff') >= 4.5 ? '#ffffff' : '#000000';
      colors['accent-wash'] = mix(colors.panel, colors.accent, 0.14);
    }
    return colors;
  };
  return { light: adapt(PALETTES[base].light), dark: adapt(PALETTES[base].dark) };
}
