import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateShortcuts } from '../shortcuts.ts';
import type { Store } from './db.ts';
import type { Bus } from './events.ts';
import { isAppearance, isBuiltInTheme, isTheme, resolveCustomPalette } from './themes.ts';
import {
  APPEARANCES, BACKGROUND_PANES, DEFAULT_CUSTOM_THEME, DEFAULT_FONT_SIZES, MIN_FONT_SIZE, MAX_FONT_SIZE, paneShowsEffects, DEFAULT_PANE_EFFECTS, MAX_BACKGROUND_BLUR, MAX_BACKGROUND_BYTES, THEMES, UI_FONTS, UPDATE_CHANNELS, WORKSPACE_UPDATES,
  type BackgroundPane, type CustomTheme, type PaneEffects, type Settings, type UIFont, type UpdateChannel,
} from './types.ts';

export class SettingsError extends Error {}
export const isBackgroundPane = (value: unknown): value is BackgroundPane => BACKGROUND_PANES.includes(value as BackgroundPane);
const isFont = (value: unknown): value is UIFont => UI_FONTS.includes(value as UIFont);
export const isUpdateChannel = (value: unknown): value is UpdateChannel => UPDATE_CHANNELS.includes(value as UpdateChannel);
const IMAGE_NAME = /^[a-f0-9-]{36}\.(png|jpg|gif|webp)$/;

function fields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SettingsError('Send settings as an object.');
  return value as Record<string, unknown>;
}

function wholeNumber(value: unknown, label: string, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
    throw new SettingsError(`${label} must be a whole number from 0 to ${max}.`);
  }
  return value;
}

function color(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) throw new SettingsError('Use a six-digit hex color, such as #7454a6.');
  return value.toLowerCase();
}

/** Sniff raster images rather than serving MIME types supplied by an upload or an agent. */
function imageExtension(bytes: Uint8Array): string | undefined {
  const header = Buffer.from(bytes.subarray(0, 16));
  if (header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && header.toString('ascii', 12, 16) === 'IHDR') return 'png';
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return 'jpg';
  if (['GIF87a', 'GIF89a'].includes(header.toString('ascii', 0, 6))) return 'gif';
  if (header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') return 'webp';
}

export class AppSettings {
  private readonly folder: string;
  /** Whether the licence allows the dev release channel (`Licence.devBuilds`). Without it, a saved dev reads as beta. */
  devBuilds: () => boolean = () => false;

  constructor(home: string, private readonly store: Store, private readonly bus: Bus) {
    this.folder = join(home, 'backgrounds');
  }

  get value(): Settings {
    const theme = this.store.setting('theme');
    const appearance = this.store.setting('appearance');
    const uiFont = this.store.setting('uiFont');
    const updateChannel = this.store.setting('updateChannel');
    const wrapCode = this.store.setting('wrapCode');
    const showRunsOn = this.store.setting('showRunsOn');
    const workspaceUpdates = this.store.setting('workspaceUpdates');
    const shortcuts = validateShortcuts(this.read('shortcuts', {}));
    const customTheme = this.read<CustomTheme>('customTheme', DEFAULT_CUSTOM_THEME);
    return {
      theme: isTheme(theme) ? theme : THEMES[0],
      appearance: isAppearance(appearance) ? appearance : APPEARANCES[0],
      uiFont: isFont(uiFont) ? uiFont : UI_FONTS[0],
      wrapCode: wrapCode !== 'false',
      showRunsOn: showRunsOn !== 'false',
      fontSizes: { ...DEFAULT_FONT_SIZES, ...this.read<Partial<Settings['fontSizes']>>('fontSizes', {}) },
      shortcuts: 'shortcuts' in shortcuts ? shortcuts.shortcuts : {},
      customTheme,
      customPalette: resolveCustomPalette(customTheme),
      background: this.image(),
      panes: Object.fromEntries(BACKGROUND_PANES.map((pane) => [pane, this.pane(pane)])) as Settings['panes'],
      workspaceUpdates: WORKSPACE_UPDATES.includes(workspaceUpdates as never) ? workspaceUpdates as Settings['workspaceUpdates'] : 'auto',
      updateChannel: !isUpdateChannel(updateChannel) ? UPDATE_CHANNELS[0] : updateChannel === 'dev' && !this.devBuilds() ? 'beta' : updateChannel,
      cursorUsage: this.store.setting('cursorUsage') === 'true',
    };
  }

  private read<T>(key: string, fallback: T): T {
    try {
      const stored = this.store.setting(key);
      return stored ? JSON.parse(stored) as T : fallback;
    } catch { return fallback; }
  }

  private pane(pane: BackgroundPane): PaneEffects {
    const { opacity, blur, glass, tint } = { ...DEFAULT_PANE_EFFECTS, ...this.read<Partial<PaneEffects>>(`pane:${pane}`, {}) };
    return { opacity, blur, glass, tint };
  }

  private image(): string | null {
    const image = this.store.setting('background');
    return image && IMAGE_NAME.test(image) ? image : null;
  }

  /** Validate the whole patch before writing any part of it. A pane patch changes its effects; the image is set with setBackground. */
  update(input: Record<string, unknown>): Settings {
    const previous = this.value;
    const writes: [string, string][] = [];
    if (input.theme !== undefined) {
      if (!isTheme(input.theme)) throw new SettingsError('Choose one of the listed themes.');
      writes.push(['theme', input.theme]);
    }
    if (input.appearance !== undefined) {
      if (!isAppearance(input.appearance)) throw new SettingsError('Choose system, light or dark.');
      writes.push(['appearance', input.appearance]);
    }
    if (input.uiFont !== undefined) {
      if (!isFont(input.uiFont)) throw new SettingsError('Choose one of the listed fonts.');
      writes.push(['uiFont', input.uiFont]);
    }
    if (input.wrapCode !== undefined) {
      if (typeof input.wrapCode !== 'boolean') throw new SettingsError('Code wrapping must be on or off.');
      writes.push(['wrapCode', String(input.wrapCode)]);
    }
    if (input.showRunsOn !== undefined) {
      if (typeof input.showRunsOn !== 'boolean') throw new SettingsError('Showing the provider and model must be on or off.');
      writes.push(['showRunsOn', String(input.showRunsOn)]);
    }
    if (input.workspaceUpdates !== undefined) {
      if (!WORKSPACE_UPDATES.includes(input.workspaceUpdates as never)) throw new SettingsError('Choose auto or manual Workspace updates.');
      writes.push(['workspaceUpdates', String(input.workspaceUpdates)]);
    }
    if (input.cursorUsage !== undefined) {
      if (typeof input.cursorUsage !== 'boolean') throw new SettingsError('Reading Cursor usage must be on or off.');
      writes.push(['cursorUsage', String(input.cursorUsage)]);
    }
    if (input.fontSizes !== undefined) {
      const sizes = { ...previous.fontSizes };
      for (const [pane, size] of Object.entries(fields(input.fontSizes))) {
        if (pane !== 'agents' && pane !== 'chat') throw new SettingsError('Choose the agent list or chat font size.');
        if (typeof size !== 'number' || !Number.isInteger(size) || size < MIN_FONT_SIZE || size > MAX_FONT_SIZE) {
          throw new SettingsError(`Font size must be a whole number from ${MIN_FONT_SIZE} to ${MAX_FONT_SIZE} percent.`);
        }
        sizes[pane] = size;
      }
      writes.push(['fontSizes', JSON.stringify(sizes)]);
    }
    if (input.updateChannel !== undefined) {
      if (!isUpdateChannel(input.updateChannel)) throw new SettingsError('Choose stable, beta or dev.');
      if (input.updateChannel === 'dev' && !this.devBuilds()) throw new SettingsError('Choose stable or beta.');
      writes.push(['updateChannel', input.updateChannel]);
    }
    if (input.shortcuts !== undefined) {
      const checked = validateShortcuts(input.shortcuts);
      if ('error' in checked) throw new SettingsError(checked.error);
      writes.push(['shortcuts', JSON.stringify(checked.shortcuts)]);
    }
    if (input.customTheme !== undefined) {
      const { base, accent, tint } = fields(input.customTheme);
      const custom = { ...previous.customTheme };
      if (base !== undefined) {
        if (!isBuiltInTheme(base)) throw new SettingsError('Choose a built-in theme as the base.');
        custom.base = base;
      }
      if (accent !== undefined) custom.accent = color(accent);
      if (tint !== undefined) custom.tint = color(tint);
      writes.push(['customTheme', JSON.stringify(custom)]);
    }
    if (input.panes !== undefined) {
      for (const [pane, patch] of Object.entries(fields(input.panes))) {
        if (!isBackgroundPane(pane)) throw new SettingsError('Choose the agent list, chat or Workspace.');
        writes.push([`pane:${pane}`, JSON.stringify(this.withEffects(previous.panes[pane], fields(patch)))]);
      }
    }
    this.store.db.transaction(() => {
      for (const [key, value] of writes) this.store.setSetting(key, value);
    })();
    const next = this.announce();
    if (previous.theme !== next.theme || previous.appearance !== next.appearance
        || (next.theme === 'custom' && JSON.stringify(previous.customTheme) !== JSON.stringify(next.customTheme))
        || paneShowsEffects(previous, 'workspace') !== paneShowsEffects(next, 'workspace')) {
      this.bus.emit('workspace.theme', {});
    }
    return next;
  }

  private withEffects(current: PaneEffects, { opacity, blur, glass, tint }: Record<string, unknown>): PaneEffects {
    const next = { ...current };
    if (opacity !== undefined) next.opacity = wholeNumber(opacity, 'Opacity', 100);
    if (blur !== undefined) next.blur = wholeNumber(blur, 'Blur', MAX_BACKGROUND_BLUR);
    if (glass !== undefined) {
      if (typeof glass !== 'boolean') throw new SettingsError('Glass must be on or off.');
      next.glass = glass;
    }
    if (tint !== undefined) next.tint = color(tint);
    return next;
  }

  /** Copy a new image before publishing it, then discard the previous file. Null removes the image. */
  async setBackground(source: Blob | null): Promise<Settings> {
    let bytes: Uint8Array | undefined;
    let image: string | null = null;
    if (source) {
      if (!source.size || source.size > MAX_BACKGROUND_BYTES) throw new SettingsError('Choose an image up to 10 MB.');
      bytes = new Uint8Array(await source.arrayBuffer());
      if (bytes.length > MAX_BACKGROUND_BYTES) throw new SettingsError('Choose an image up to 10 MB.');
      const extension = imageExtension(bytes);
      if (!extension) throw new SettingsError('Choose a PNG, JPEG, GIF or WebP image.');
      image = `${randomUUID()}.${extension}`;
    }
    const previous = this.value;
    const path = image && join(this.folder, image);
    try {
      if (path && bytes) {
        mkdirSync(this.folder, { recursive: true, mode: 0o700 });
        writeFileSync(path, bytes, { mode: 0o600 });
      }
      this.store.setSetting('background', image ?? '');
    } catch (error) {
      if (image) this.removeBackgroundFile(image);
      throw error;
    }
    if (previous.background) this.removeBackgroundFile(previous.background);
    const next = this.announce();
    if (paneShowsEffects(previous, 'workspace') !== paneShowsEffects(next, 'workspace')) this.bus.emit('workspace.theme', {});
    return next;
  }

  background(image: string): ReturnType<typeof Bun.file> | null {
    if (!IMAGE_NAME.test(image) || this.image() !== image) return null;
    return Bun.file(join(this.folder, image));
  }

  private removeBackgroundFile(image: string): void {
    try { rmSync(join(this.folder, image), { force: true }); }
    catch (error) { console.warn('Could not remove an unused background:', error); }
  }

  announce(): Settings {
    const settings = this.value;
    this.bus.emit('settings', settings);
    return settings;
  }
}
