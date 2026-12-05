import { Check, Minus, Monitor, Moon, Plus, Sun } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { PALETTES } from '../server/themes.ts';
import { DEFAULT_FONT_SIZES, FONT_SIZE_STEP, MAX_FONT_SIZE, MIN_FONT_SIZE } from '../server/types.ts';
import {
  APPEARANCES, api, BACKGROUND_PANES, DEFAULT_PANE_EFFECTS, MAX_BACKGROUND_BLUR, THEMES, UI_FONTS,
  type Appearance, type BackgroundPane, type CustomTheme, type PaneEffects, type Settings, type SettingsPatch, type Theme, type UIFont,
} from './api.ts';

const APPEARANCE: Record<Appearance, { name: string; icon: typeof Sun }> = {
  system: { name: 'System', icon: Monitor }, light: { name: 'Light', icon: Sun }, dark: { name: 'Dark', icon: Moon },
};
export const THEME_NAME: Record<Theme, string> = {
  mono: 'Monotone', forest: 'Forest', ocean: 'Ocean', ember: 'Ember', plum: 'Plum', custom: 'Custom',
};
const FONT_NAME: Record<UIFont, string> = {
  system: 'System', rounded: 'Rounded', serif: 'Serif', monospaced: 'Monospaced',
};
const PANE_NAME: Record<BackgroundPane, string> = { agents: 'Agent list', chat: 'Chat', workspace: 'Workspace' };
const PANE_TOKEN = { agents: 'rail', chat: 'panel', workspace: 'bg' } as const;
/** The theme's colour for a pane, as the colour picker's starting point. */
function themeColor(settings: Settings, pane: BackgroundPane): string {
  const palettes = settings.theme === 'custom' ? settings.customPalette : PALETTES[settings.theme];
  const dark = settings.appearance === 'dark' || (settings.appearance === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  return palettes[dark ? 'dark' : 'light'][PANE_TOKEN[pane]] ?? '#808080';
}

type Save = (patch: SettingsPatch) => void;
/** Starts a save now, or refuses it (false) while another is with the server. */
type Commit = (key: string, request: () => Promise<Settings>) => Promise<boolean> | false;
/** Shows pane effects at once, before they are saved. */
type Preview = (pane: BackgroundPane, effects: PaneEffects) => void;
/** Saves a pane's effects once nothing else is with the server, so a slider keeps working meanwhile. */
type Persist = (pane: BackgroundPane, effects: PaneEffects) => void;

function CustomThemeFields({ theme, save }: { theme: CustomTheme; save: Save }) {
  const [draft, setDraft] = useState(theme);
  const base = PALETTES[draft.base].light;
  const dirty = draft.base !== theme.base || draft.accent !== theme.accent || draft.tint !== theme.tint;

  return (
    <div className="look-editor">
      <label className="look-row"><span>Base theme</span>
        <select value={draft.base} onChange={(event) => setDraft({ ...draft, base: event.currentTarget.value as CustomTheme['base'] })}>
          {THEMES.map((theme) => <option key={theme} value={theme}>{THEME_NAME[theme]}</option>)}
        </select>
      </label>
      {(['accent', 'tint'] as const).map((field) => (
        <div className="look-row" key={field}>
          <label htmlFor={`custom-${field}`}>{field === 'accent' ? 'Accent' : 'Surface tint'}</label>
          <div className="look-actions">
            <input id={`custom-${field}`} type="color" value={draft[field] ?? base[field === 'accent' ? 'accent' : 'bg']}
              onChange={(event) => setDraft({ ...draft, [field]: event.currentTarget.value })} />
            <button type="button" className="pill" disabled={!draft[field]} onClick={() => setDraft({ ...draft, [field]: null })}>Use base</button>
          </div>
        </div>
      ))}
      <button type="button" className="pill" disabled={!dirty} onClick={() => save({ customTheme: draft })}>Save custom theme</button>
    </div>
  );
}

/** The one image behind every pane. */
function BackgroundField({ image, commit }: { image: string | null; commit: Commit }) {
  return (
    <div className="look-row">
      {image ? <img className="background-thumbnail" alt="" src={api.backgroundUrl(image)} /> : <small>No image</small>}
      <div className="look-actions">
        <label className="pill file-button">
          {image ? 'Replace image' : 'Choose image'}
          <input type="file" aria-label="Choose window background image" accept="image/png,image/jpeg,image/gif,image/webp"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void commit('background', () => api.uploadBackground(file));
            }} />
        </label>
        {image && <button type="button" className="pill" onClick={() => void commit('background', () => api.removeBackground())}>Remove</button>}
      </div>
    </div>
  );
}

/** Effects apply as you drag and save a moment after you stop, so there is no Apply step. */
function PaneFields({ pane, effects, fallbackTint, preview, persist }: {
  pane: BackgroundPane; effects: PaneEffects; fallbackTint: string; preview: Preview; persist: Persist;
}) {
  const { opacity, blur, glass, tint } = effects;
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; effects: PaneEffects } | null>(null);
  const flush = useRef(() => {});
  flush.current = () => {
    if (!pending.current) return;
    clearTimeout(pending.current.timer);
    persist(pane, pending.current.effects);
    pending.current = null;
  };
  useEffect(() => () => flush.current(), []);
  const change = (patch: Partial<PaneEffects>) => {
    const next = { ...effects, ...patch };
    preview(pane, next);
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = { effects: next, timer: setTimeout(() => flush.current(), 350) };
  };
  const isDefault = (Object.keys(DEFAULT_PANE_EFFECTS) as (keyof PaneEffects)[]).every((key) => effects[key] === DEFAULT_PANE_EFFECTS[key]);

  return (
    <div className="look-editor">
      <div className="look-row">
        <label htmlFor={`tint-${pane}`}>Tint</label>
        <div className="look-actions">
          <input id={`tint-${pane}`} type="color" value={tint ?? fallbackTint} onChange={(event) => change({ tint: event.currentTarget.value })} />
          <button type="button" className="pill" disabled={!tint} onClick={() => change({ tint: null })}>Use theme</button>
        </div>
      </div>
      <label className="look-row range"><span>Tint opacity</span>
        <input type="range" min={0} max={100} value={opacity} aria-valuetext={`${opacity}%`}
          onChange={(event) => change({ opacity: event.currentTarget.valueAsNumber })} />
        <output aria-hidden="true">{opacity}%</output>
      </label>
      <label className="look-row range"><span>Background blur</span>
        <input type="range" min={0} max={MAX_BACKGROUND_BLUR} value={blur} aria-valuetext={`${blur} pixels`}
          onChange={(event) => change({ blur: event.currentTarget.valueAsNumber })} />
        <output aria-hidden="true">{blur} px</output>
      </label>
      <label className="check"><input type="checkbox" checked={glass}
        onChange={(event) => change({ glass: event.currentTarget.checked })} /><span>Frosted glass</span></label>
      <button type="button" className="pill" disabled={isDefault} onClick={() => change(DEFAULT_PANE_EFFECTS)}>Reset</button>
    </div>
  );
}

export function AppearanceSettings({ settings, busy, save, commit, preview, persist }: {
  settings: Settings; busy: boolean; save: Save; commit: Commit; preview: Preview; persist: Persist;
}) {
  const custom = settings.customTheme;
  // Everything but the panes waits while a save is with the server; a pane's slider keeps moving and saves after it.
  return (
    <div className="appearance-controls">
    <fieldset className="appearance-controls" disabled={busy}>
      <div className="field">
        <span className="field-label">Appearance</span>
        <div className="segmented fill" role="radiogroup" aria-label="Appearance">
          {APPEARANCES.map((appearance) => {
            const selected = appearance === settings.appearance;
            const { name, icon: Icon } = APPEARANCE[appearance];
            return <button type="button" role="radio" aria-checked={selected} key={appearance} className={selected ? 'selected' : undefined}
              onClick={() => save({ appearance })}><Icon size={14} />{name}</button>;
          })}
        </div>
      </div>
      <div className="field">
        <span className="field-label">Theme</span>
        <div className="themes" role="radiogroup" aria-label="Theme">
          {([...THEMES, 'custom'] as const).map((theme) => {
            const selected = theme === settings.theme;
            return (
              <button type="button" role="radio" aria-checked={selected} key={theme} className={`theme-option${selected ? ' selected' : ''}`} onClick={() => save({ theme })}>
                <span className="theme-preview" data-theme={theme} aria-hidden="true">
                  <span className="preview-rail"><i /><i /><i /></span>
                  <span className="preview-chat"><i /><b /></span>
                  <span className="preview-canvas"><i /><i /></span>
                </span>
                <span className="theme-name">{THEME_NAME[theme]}{selected && <Check size={14} />}</span>
              </button>
            );
          })}
        </div>
        {settings.theme === 'custom' && <CustomThemeFields key={JSON.stringify(custom)} theme={custom} save={save} />}
        <small>The theme and light or dark mode also apply to the Workspace.</small>
      </div>
      <label className="look-row"><span>UI font</span>
        <select value={settings.uiFont} onChange={(event) => save({ uiFont: event.currentTarget.value as UIFont })}>
          {UI_FONTS.map((font) => <option key={font} value={font}>{FONT_NAME[font]}</option>)}
        </select>
      </label>
      <div className="field">
        <span className="field-label">Font size</span>
        {(['agents', 'chat'] as const).map((pane) => {
          const size = settings.fontSizes[pane];
          const change = (value: number) => save({ fontSizes: { [pane]: value } });
          return (
            <div className="look-row" key={pane}>
              <span id={`font-size-${pane}`}>{PANE_NAME[pane]}</span>
              <div className="look-actions font-size-control" role="group" aria-labelledby={`font-size-${pane}`}>
                <button type="button" className="icon-button" aria-label={`Decrease ${PANE_NAME[pane].toLowerCase()} font size`}
                  disabled={size <= MIN_FONT_SIZE} onClick={() => change(Math.max(MIN_FONT_SIZE, size - FONT_SIZE_STEP))}><Minus size={14} /></button>
                <output aria-live="polite">{size}%</output>
                <button type="button" className="icon-button" aria-label={`Increase ${PANE_NAME[pane].toLowerCase()} font size`}
                  disabled={size >= MAX_FONT_SIZE} onClick={() => change(Math.min(MAX_FONT_SIZE, size + FONT_SIZE_STEP))}><Plus size={14} /></button>
                <button type="button" className="pill" aria-label={`Reset ${PANE_NAME[pane].toLowerCase()} font size`}
                  disabled={size === DEFAULT_FONT_SIZES[pane]} onClick={() => change(DEFAULT_FONT_SIZES[pane])}>Reset</button>
              </div>
            </div>
          );
        })}
      </div>
      <label className="check"><input type="checkbox" checked={settings.wrapCode}
        onChange={(event) => save({ wrapCode: event.currentTarget.checked })} /><span>Wrap long lines in code blocks</span></label>
      <label className="check"><input type="checkbox" checked={settings.showRunsOn}
        onChange={(event) => save({ showRunsOn: event.currentTarget.checked })} /><span>Show provider and model in the agent list</span></label>
      <div className="field">
        <span className="field-label">Background</span>
        <BackgroundField image={settings.background} commit={commit} />
        <small>One image behind the agent list, chat and Workspace. Each pane below covers it with its own tint, blur and glass.</small>
      </div>
    </fieldset>
      <div className="field">
        <span className="field-label">Panes</span>
        {BACKGROUND_PANES.map((pane) => (
          <details className="pane-settings" key={pane}>
            <summary>{PANE_NAME[pane]}</summary>
            <PaneFields pane={pane} effects={settings.panes[pane]} fallbackTint={themeColor(settings, pane)} preview={preview} persist={persist} />
          </details>
        ))}
        {!settings.background && <small>Without a background image, a pane changes only once you pick its own tint.</small>}
      </div>
    </div>
  );
}
