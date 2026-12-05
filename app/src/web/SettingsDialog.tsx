import { AlertCircle, ArrowUpCircle, BadgeCheck, Bell, Check, ChevronLeft, ChevronRight, Download, ExternalLink, Gauge, HardDrive, HeartPulse, Info, Keyboard, KeyRound, Palette, Plus, RotateCcw, Search, Settings as Gear, Trash2, X } from 'lucide-react';
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { DEFAULT_SHORTCUTS, isWorkspaceShortcut, resolveShortcuts, SHORTCUT_ACTIONS, shortcutLabel, shortcutOf, validateShortcuts, type ShortcutMap } from '../shortcuts.ts';
import { APPLE } from './keys.ts';
import { api, formatSize, HEALTH_NAMES, STORAGE_CATEGORIES, STORAGE_NAMES, timeAgo, type BackgroundPane, type HealthStatus, type LicenceStatus, type PaneEffects, type PublicAgent, type PushResult, type PushStatus, type SecretInfo, type Settings, type SettingsPatch, type StorageBreakdown, type StorageInfo, type UpdateChannel, type UpdateInfo } from './api.ts';
import { AppearanceSettings, THEME_NAME } from './AppearanceSettings.tsx';
import { GeneralSection, GoesRow, KeptHere, LockLine, planName } from './GeneralSettings.tsx';
import { browserNotificationsOn, browserPermission, disableBrowserNotifications, enableBrowserNotifications } from './notifications.ts';
import { HEALTH_EVENT, PUSH_EVENT } from './store.ts';
import { useMedia } from './viewport.ts';

export type SettingsTab = 'general' | 'appearance' | 'notifications' | 'shortcuts' | 'secrets' | 'health' | 'usage' | 'storage' | 'updates' | 'licence';

interface Tab { id: SettingsTab; name: string; icon: typeof Palette; group?: 'Data' | 'System'; keywords: string[] }
/**
 * The tabs, in their order and groups, and words the search finds each by beside its name.
 * Mirrors `SettingsTab` in `apple/Kansei/Model/KanseiStore.swift`, which also has the apps' own.
 */
export const TABS: Tab[] = [
  { id: 'general', name: 'General', icon: Gear, keywords: ['about', 'this kansei', 'mac', 'version', 'workspace', 'folder', 'files', 'location', 'path', 'finder', 'reveal', 'reload', 'refresh'] },
  { id: 'appearance', name: 'Appearance', icon: Palette, keywords: ['theme', 'light', 'dark', 'colour', 'color', 'accent', 'font', 'text size', 'background', 'image', 'glass', 'blur', 'transparency', 'panes', 'workspace', 'provider', 'model', 'agent list'] },
  { id: 'notifications', name: 'Notifications', icon: Bell, keywords: ['notify', 'alerts', 'push', 'apns', 'iphone', 'ipad', 'devices', 'previews', 'browser'] },
  { id: 'shortcuts', name: 'Shortcuts', icon: Keyboard, keywords: ['keyboard', 'keys', 'hotkeys', 'keybindings'] },
  { id: 'secrets', name: 'Secrets', icon: KeyRound, group: 'Data', keywords: ['api key', 'password', 'token', 'credentials'] },
  { id: 'health', name: 'Apple Health', icon: HeartPulse, group: 'Data', keywords: ['healthkit', 'steps', 'sleep', 'workouts', 'heart'] },
  { id: 'usage', name: 'Usage limits', icon: Gauge, group: 'Data', keywords: ['cursor', 'quota', 'plan', 'subscription', 'rate'] },
  { id: 'storage', name: 'Storage', icon: HardDrive, group: 'Data', keywords: ['disk', 'space', 'files', 'attachments', 'clean up', 'remove'] },
  { id: 'updates', name: 'Updates', icon: ArrowUpCircle, group: 'System', keywords: ['version', 'channel', 'beta', 'release', 'upgrade'] },
  { id: 'licence', name: 'Licence', icon: BadgeCheck, group: 'System', keywords: ['license', 'pro', 'key', 'purchase', 'activate'] },
];

/** The tabs a search finds, in their order: each word of it is in the tab's name or keywords. All of them for an empty search. */
export function matchingTabs(query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return TABS.filter((item) => {
    const text = [item.name, ...item.keywords].join(' ').toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export const SAVE_REFUSED = 'Another change is still being saved, so this one was not. Try again when it is done.';

export interface SaverState {
  /** The setting with the server now, if any. */
  saving: string | null;
  /** Why a setting's last save did not happen, by setting; each stays until that setting saves again. */
  errors: Record<string, string>;
}

/**
 * How Settings saves the server's settings. Mirrors the invariant at the top of apple/Kansei/Model/SettingsSaves.swift.
 *
 * One save with the server at a time, per connection: here the page's one connection to its own Kansei, so one saver
 * for the page, owned by the App (`useSettingsSaver`), never by the dialog. Closing and opening Settings again finds the
 * save still on its way, its controls still disabled.
 *  - A change is admitted or refused when the owner makes it, never queued: an edit built from what is shown (a whole
 *    shortcut map) would undo one still on its way. A refusal is shown, so it is made again by hand.
 *  - No save outlives its connection without being settled: each ends when its request does (the browser ends a request
 *    whose connection is lost), with the server's settings or its error.
 *  - No edit is dropped or overwritten without a word: a failure stays shown under its setting until that setting is
 *    saved again.
 * The one exception to "admitted or refused" is a pane's slider: its latest value is shown at once and sent when
 * nothing else is on its way (`whenFree`), laid over any reply that comes before it is sent.
 */
export type SettingsSaver = ReturnType<typeof settingsSaver>;

/**
 * `saved` applies a reply to the page's settings. A slider's values are drafts kept here, never put into the page's
 * settings: the page shows `shown(settings)`, its settings with the drafts over them, so an event cannot wipe one out
 * and a value the server refused is simply no longer shown.
 */
export function settingsSaver(hooks: { state(state: SaverState): void; saved(settings: Settings): void }) {
  let saving: string | null = null;
  const errors: Record<string, string> = {};
  const waiting = new Map<string, () => Promise<Settings>>();
  /** Pane values shown but not saved yet: moving, waiting, or with the server. */
  const drafts = new Map<string, (settings: Settings) => Settings>();
  const publish = () => hooks.state({ saving, errors: { ...errors } });
  const message = (cause: unknown) => cause instanceof Error ? cause.message : 'Could not save the setting.';

  const begin = (key: string, request: () => Promise<Settings>): Promise<boolean> => {
    // A slider's value sent now; a newer one may replace it while this is on its way, and is kept when this ends.
    const sentDraft = drafts.get(key);
    const settled = () => { if (sentDraft && drafts.get(key) === sentDraft) drafts.delete(key); };
    saving = key;
    delete errors[key];
    publish();
    return request().then(
      (settings) => { settled(); hooks.saved(settings); return true; },
      (cause) => { settled(); errors[key] = message(cause); return false; },
    ).then((ok) => {
      saving = null;
      publish();
      next();
      return ok;
    });
  };
  const next = () => {
    if (saving !== null) return;
    const first = waiting.entries().next();
    if (first.done) return;
    const [key, request] = first.value;
    waiting.delete(key);
    void begin(key, request);
  };

  return {
    get busy() { return saving !== null; },
    /** The page's settings with the sliders' values not yet saved over them. */
    shown(settings: Settings): Settings { return [...drafts.values()].reduce((value, draft) => draft(value), settings); },
    /** Sends a change now, or refuses it at once (false) and says why under its setting. */
    start(key: string, request: () => Promise<Settings>): Promise<boolean> | false {
      if (saving !== null) {
        errors[key] = SAVE_REFUSED;
        publish();
        return false;
      }
      return begin(key, request);
    },
    /** Shows a slider's value at once, before it is saved. */
    draft(key: string, shows: (settings: Settings) => Settings) {
      drafts.set(key, shows);
      publish();
    },
    /** Saves a slider's value once nothing else is with the server; a later value of the same pane replaces it. */
    whenFree(key: string, shows: (settings: Settings) => Settings, request: () => Promise<Settings>) {
      drafts.set(key, shows);
      waiting.delete(key);
      waiting.set(key, request);
      publish();
      next();
    },
  };
}

/** The page's one saver and what it says, for the App to hand to Settings each time it opens. */
export function useSettingsSaver(onSaved: (settings: Settings) => void) {
  const [state, setState] = useState<SaverState>({ saving: null, errors: {} });
  const saved = useRef(onSaved);
  saved.current = onSaved;
  const saver = useRef<SettingsSaver | null>(null);
  saver.current ??= settingsSaver({ state: setState, saved: (settings) => saved.current(settings) });
  return { saver: saver.current, state };
}

const withPane = (pane: BackgroundPane, effects: PaneEffects) => (settings: Settings): Settings =>
  ({ ...settings, panes: { ...settings.panes, [pane]: { ...settings.panes[pane], ...effects } } });

/** What Settings' pages save with, built from the page's saver each time Settings opens. */
export function settingsHandlers(saver: SettingsSaver, requests: Pick<typeof api, 'updateSettings'> = api) {
  const keyOf = (patch: SettingsPatch) => Object.keys(patch).sort().join(',');
  /** Starts a save now, or refuses it (false) while another is with the server. */
  const commit = (key: string, request: () => Promise<Settings>) => saver.start(key, request);
  return {
    commit,
    /** False when it was refused. */
    save: (patch: SettingsPatch) => commit(keyOf(patch), () => requests.updateSettings(patch)) !== false,
    /** Shows a pane's effects at once, as its slider moves. */
    preview: (pane: BackgroundPane, effects: PaneEffects) => saver.draft(`panes.${pane}`, withPane(pane, effects)),
    persist: (pane: BackgroundPane, effects: PaneEffects) =>
      saver.whenFree(`panes.${pane}`, withPane(pane, effects), () => requests.updateSettings({ panes: { [pane]: effects } })),
  };
}

/** Typing into a field, where "/" is a character rather than the way to the search. */
function isTyping(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));
}

/**
 * The secrets agents asked for or shared with each other (and any the owner added): names only. Values never come back from the server,
 * so this can only add, replace and remove them.
 */
function SecretsSection() {
  const [secrets, setSecrets] = useState<SecretInfo[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api.secrets().then((result) => setSecrets(result.secrets), () => setSecrets([])); }, []);

  const run = async (task: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await task(); setSecrets((await api.secrets()).secrets); return true; } catch (cause) { setError(cause instanceof Error ? cause.message : 'That did not work.'); return false; } finally { setBusy(false); }
  };
  const add = async () => {
    if (await run(() => api.saveSecret(name.trim(), value))) { setAdding(false); setName(''); setValue(''); }
  };

  return (
    <div className="field">
      {secrets && secrets.length > 0 && (
        <ul className="secret-list">
          {secrets.map((secret) => (
            <li key={secret.name}>
              <KeyRound size={14} />
              <span className="secret-text">
                <code>{secret.name}</code>
                <small>{[secret.savedBy ? `${secret.shared ? 'Shared' : 'Asked for'} by ${secret.savedBy}` : 'Added by you', timeAgo(secret.updatedAt)].join(' · ')}</small>
              </span>
              <button type="button" className="icon-button" title={`Remove ${secret.name}`} aria-label={`Remove ${secret.name}`} disabled={busy}
                onClick={() => { if (confirm(`Remove ${secret.name}? Agents and the Workspace backend will no longer have it.`)) void run(() => api.removeSecret(secret.name)); }}>
                <Trash2 size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {secrets?.length === 0 && !adding && <small>None yet. When an agent needs an API key or password, it asks for it in the chat and it is saved here. So is a sensitive value one agent hands to another.</small>}
      {adding ? (
        <form className="secret-add" onSubmit={(event) => { event.preventDefault(); void add(); }}>
          <input required value={name} placeholder="NAME_LIKE_THIS" spellCheck={false} autoCapitalize="characters" onChange={(event) => setName(event.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))} />
          <input required type="password" value={value} placeholder="Value" autoComplete="off" data-1p-ignore="true" data-lpignore="true" onChange={(event) => setValue(event.target.value)} />
          <div className="secret-add-actions">
            <button type="submit" className="button primary small" disabled={busy || !name || !value}>Save</button>
            <button type="button" className="button small" onClick={() => { setAdding(false); setValue(''); setError(null); }}>Cancel</button>
          </div>
        </form>
      ) : (
        <button type="button" className="button small secret-add-button" onClick={() => setAdding(true)}><Plus size={13} /> Add a secret</button>
      )}
      {error && <div className="notice error" role="alert"><AlertCircle size={14} /><span>{error}</span></div>}
      <small>Kept on this Mac, outside the Workspace and its history. Agents on this Mac read them from files, other agents ask Kansei for them, and the Workspace backend gets them as environment variables. They never appear in a chat.</small>
    </div>
  );
}

/**
 * Push notifications to the Kansei app on the owner's iPhone and iPad: what they say, which devices get them, and,
 * on the Mac Kansei runs on, the APNs key it signs them with. A device turns them on itself, in the app's settings.
 * The native app's Settings → Notifications shows the same (`apple/Kansei/Views/NotificationSettings.swift`).
 */
function NotificationsSection({ local, machine }: { local: boolean; machine: string }) {
  const [push, setPush] = useState<PushStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<PushResult[] | null>(null);
  const [keyId, setKeyId] = useState('');
  const [teamId, setTeamId] = useState('');
  const [key, setKey] = useState<string | null>(null);
  const [here, setHere] = useState(browserNotificationsOn);
  const [permission, setPermission] = useState(browserPermission);
  const notifyHere = async (on: boolean) => {
    if (!on) { disableBrowserNotifications(); setHere(false); return; }
    const allowed = await enableBrowserNotifications();
    setPermission(allowed);
    setHere(allowed === 'granted');
  };
  useEffect(() => {
    api.push().then(setPush, (cause) => setError(cause instanceof Error ? cause.message : 'Could not read it.'));
    const changed = (event: Event) => setPush((event as CustomEvent<PushStatus>).detail);
    window.addEventListener(PUSH_EVENT, changed);
    return () => window.removeEventListener(PUSH_EVENT, changed);
  }, []);
  const run = async (task: () => Promise<PushStatus>) => {
    setBusy(true);
    setError(null);
    try { setPush(await task()); return true; } catch (cause) { setError(cause instanceof Error ? cause.message : 'That did not work.'); return false; } finally { setBusy(false); }
  };
  const choose = async (file: File | undefined) => {
    if (!file) return;
    const text = file.size < 10_000 ? await file.text() : '';
    if (!text.includes('PRIVATE KEY')) { setKey(null); setError('That is not an APNs key. Choose the AuthKey_….p8 file from your Apple Developer account.'); return; }
    setKey(text);
    setError(null);
    // Apple names the file after the key: AuthKey_ABCDE12345.p8.
    const named = file.name.match(/AuthKey_([A-Z0-9]{10})/);
    if (named) setKeyId(named[1]!);
  };
  const save = async () => {
    if (key && await run(() => api.setPushKey(keyId.trim(), teamId.trim(), key))) { setKey(null); setKeyId(''); setTeamId(''); }
  };
  if (!push) return error ? <div className="notice error" role="alert"><AlertCircle size={14} /><span>{error}</span></div> : <small>Loading…</small>;

  return (
    <>
      <div className="field">
        <span className="field-label">This browser <KeptHere /></span>
        <label className="check">
          <input type="checkbox" checked={here} disabled={permission === 'unsupported'} onChange={(event) => void notifyHere(event.target.checked)} />
          <span>
            Notify me in this browser
            <small>When an agent asks you something, finishes a reply or fails, and you are not looking at its chat. Only while a Kansei tab is open in this browser.</small>
          </span>
        </label>
        {permission === 'denied' && <div className="notice error" role="alert"><AlertCircle size={14} /><span>Notifications are blocked for this address in the browser's own settings. Allow them there, then turn this on.</span></div>}
        {permission === 'unsupported' && <small>This browser cannot show notifications from a page.</small>}
      </div>
      <div className="field">
        <span className="field-label">iPhone and iPad</span>
        <small>The Kansei app on your iPhone or iPad can tell you the same while you are not using Kansei on any of your devices, even with the app closed. Turn it on in the app there: Settings → Notifications. The Mac app shows its own while it is open.</small>
        <label className="check">
          <input type="checkbox" checked={push.previews} disabled={busy} onChange={(event) => void run(() => api.setPushPreviews(event.target.checked))} />
          <span>
            Show what was said
            <small>Off, a notification names the agent and says no more. On, it carries the first words of a reply, which pass through Apple's push service on their way to an iPhone or iPad. What an agent asks you is never in a notification, only that it is waiting for your decision.</small>
          </span>
        </label>
      </div>
      <div className="field">
        <span className="field-label">iPhones and iPads</span>
        {push.devices.length > 0 ? (
          <ul className="storage-list">
            {push.devices.map((device) => (
              <li key={device.id}>
                <span className="name">{device.name}</span>
                <span className="meta">{timeAgo(device.lastSeen)}</span>
                <button type="button" className="icon-button" title={`Stop notifying ${device.name}`} aria-label={`Stop notifying ${device.name}`} disabled={busy}
                  onClick={() => void run(() => api.removePushDevice(device.id))}>
                  <Trash2 size={14} />
                </button>
              </li>
            ))}
          </ul>
        ) : <small>None yet.</small>}
        {push.devices.length > 0 && push.key && (
          <div className="storage-action">
            <button type="button" className="button small" disabled={busy}
              onClick={() => void run(async () => { const sent = await api.testPush(); setResults(sent.results); return sent.status; })}>
              Send a test notification
            </button>
          </div>
        )}
        {results?.map((result) => (
          <div className={`notice ${result.ok ? 'ok' : 'error'}`} role="status" key={result.device}>{result.ok ? <Check size={14} /> : <AlertCircle size={14} />}<span>{result.device}: {result.detail}</span></div>
        ))}
        {!results && push.lastError && <div className="notice error" role="alert"><AlertCircle size={14} /><span>The last notification did not arrive. {push.lastError}</span></div>}
      </div>
      <div className="field">
        <span className="field-label">APNs key</span>
        {push.key ? (
          <>
            <ul className="storage-list">
              <li><span className="name">Key ID</span><span className="meta">{push.key.keyId}</span></li>
              <li><span className="name">Team ID</span><span className="meta">{push.key.teamId}</span></li>
            </ul>
            {local ? (
              <div className="storage-action">
                <button type="button" className="button small" disabled={busy}
                  onClick={() => { if (confirm('Remove the APNs key? Kansei stops sending notifications to iPhones and iPads until it has a key again.')) void run(() => api.removePushKey()); }}>
                  <Trash2 size={13} /> Remove the key
                </button>
              </div>
            ) : <LockLine>Added and removed in Kansei on {machine}.</LockLine>}
            <small>Kansei signs each notification with this key and sends it straight to Apple's push service. The key stays on the Mac Kansei runs on.</small>
          </>
        ) : local ? (
          <form className="secret-add" onSubmit={(event) => { event.preventDefault(); void save(); }}>
            <input type="file" accept=".p8" aria-label="The AuthKey_….p8 file" onChange={(event) => void choose(event.target.files?.[0])} />
            <input required value={keyId} placeholder="Key ID, such as ABCDE12345" spellCheck={false} autoCapitalize="characters" maxLength={10} onChange={(event) => setKeyId(event.target.value.toUpperCase())} />
            <input required value={teamId} placeholder="Team ID, such as ABCDE12345" spellCheck={false} autoCapitalize="characters" maxLength={10} onChange={(event) => setTeamId(event.target.value.toUpperCase())} />
            <div className="secret-add-actions">
              <button type="submit" className="button primary small" disabled={busy || !key || !keyId || !teamId}>Save</button>
            </div>
            <small>Kansei sends notifications itself, through Apple's push service, which wants them signed with a key from the Apple Developer account that built the Kansei app. Make one at developer.apple.com: Certificates, IDs &amp; Profiles → Keys → +, with Apple Push Notifications service (APNs) ticked, and download it. The Key ID is on that page, the Team ID under Membership details.</small>
          </form>
        ) : (
          <>
            <small>None yet, so nothing is sent.</small>
            <LockLine>Added and removed in Kansei on {machine}.</LockLine>
          </>
        )}
        {error && <div className="notice error" role="alert"><AlertCircle size={14} /><span>{error}</span></div>}
      </div>
    </>
  );
}

/**
 * The Apple Health data Kansei holds. Only the iPhone and iPad app can send it (HealthKit is not on a Mac), so here
 * it can only be seen and deleted. Which agents may read it is set in each agent's settings.
 */
function HealthSection() {
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.health().then(setHealth, (cause) => setError(cause instanceof Error ? cause.message : 'Could not read it.'));
    const changed = (event: Event) => setHealth((event as CustomEvent<HealthStatus>).detail);
    window.addEventListener(HEALTH_EVENT, changed);
    return () => window.removeEventListener(HEALTH_EVENT, changed);
  }, []);
  const remove = async () => {
    if (!confirm('Delete all Apple Health data Kansei holds? Agents can no longer read it. A device that still has it turned on sends it again.')) return;
    setBusy(true);
    setError(null);
    try { setHealth(await api.deleteHealth()); } catch (cause) { setError(cause instanceof Error ? cause.message : 'That did not work.'); } finally { setBusy(false); }
  };
  const day = (iso: string) => new Date(iso).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' });
  if (!health) return error ? <div className="notice error" role="alert"><AlertCircle size={14} /><span>{error}</span></div> : <small>Loading…</small>;

  return (
    <>
      <div className="field">
        <span className="field-label">Sent from</span>
        {health.devices.length > 0 ? (
          <ul className="storage-list">
            {health.devices.map((device) => (
              <li key={device.id}><span className="name">{device.name}</span><span className="meta">{timeAgo(device.lastSync)}</span></li>
            ))}
          </ul>
        ) : <small>Nothing yet. Turn it on in Kansei on your iPhone or iPad: Settings → Apple Health.</small>}
      </div>
      {health.types.length > 0 && (
        <div className="field">
          <span className="field-label">What Kansei has</span>
          <ul className="storage-list">
            {health.types.map((info) => (
              <li key={info.type}><span className="name">{HEALTH_NAMES[info.type]}</span><span className="meta">{day(info.first)} – {day(info.last)}</span></li>
            ))}
          </ul>
        </div>
      )}
      <div className="field">
        <small>The iPhone or iPad sends the kinds you allow there to this Kansei, and keeps them up to date. Only agents you allow in their settings (Apple Health) can read it, and what an agent reads goes to its model's provider.</small>
        {health.devices.length > 0 && (
          <div className="storage-action">
            <button type="button" className="button small" disabled={busy} onClick={() => void remove()}><Trash2 size={13} /> Delete Apple Health data</button>
          </div>
        )}
        {error && <div className="notice error" role="alert"><AlertCircle size={14} /><span>{error}</span></div>}
      </div>
    </>
  );
}

/** The ages offered for removing old chat files, in days. The server accepts the same ones. */
const FILE_AGES: { days: number; name: string }[] = [{ days: 30, name: '30 days' }, { days: 90, name: '3 months' }, { days: 180, name: '6 months' }, { days: 365, name: '1 year' }];

/**
 * Kansei's data folder as one bar split by category, like the Mac's own storage bar, with a legend of the sizes.
 * Mirrored by `StorageBar` in apple/Kansei/Views/SettingsView.swift.
 */
export function StorageBar({ breakdown }: { breakdown: StorageBreakdown }) {
  const parts = STORAGE_CATEGORIES.filter((category) => breakdown.bytes[category] > 0);
  // Said once for the whole figure: the total, the free space, then each part. Mirrors `accessibilityLabel` in Models.swift.
  const free = breakdown.free === null ? '' : `, ${formatSize(breakdown.free)} free`;
  const label = `Kansei uses ${formatSize(breakdown.total)}${free}: ${parts.map((category) => `${STORAGE_NAMES[category]} ${formatSize(breakdown.bytes[category])}`).join(', ')}`;
  return (
    <div className="field storage-overview">
      <div className="storage-total" aria-hidden="true">
        <span className="field-label">Kansei</span>
        <span className="meta">{formatSize(breakdown.total)} used{breakdown.free !== null && <span className="free"> · {formatSize(breakdown.free)} free</span>}</span>
      </div>
      <div className="storage-bar" role="img" aria-label={label}>
        {parts.map((category) => (
          <i key={category} data-category={category} style={{ flexGrow: breakdown.bytes[category] }} title={`${STORAGE_NAMES[category]}: ${formatSize(breakdown.bytes[category])}`} />
        ))}
      </div>
      <ul className="storage-legend" aria-hidden="true">
        {parts.map((category) => (
          <li key={category} data-category={category}>
            <span className="name">{STORAGE_NAMES[category]}</span>
            <span className="size">{formatSize(breakdown.bytes[category])}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * What Kansei keeps on disk: the bar of everything, then the chats and the files in them. Old files can be removed to save space; the messages
 * stay, and say which file is gone.
 */
function StorageSection({ agents, onOpen }: { agents: PublicAgent[]; onOpen(tab: 'general'): void }) {
  const [days, setDays] = useState(90);
  const [storage, setStorage] = useState<StorageInfo | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let stale = false;
    setConfirming(false);
    api.storage(days).then((result) => { if (!stale) setStorage(result); }, (cause) => { if (!stale) setError(cause instanceof Error ? cause.message : 'Could not read the storage.'); });
    return () => { stale = true; };
  }, [days]);

  const files = (count: number) => `${count} file${count === 1 ? '' : 's'}`;
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.pruneFiles(days);
      setStorage(result.storage);
      setDone(`Removed ${files(result.removed.count)}, ${formatSize(result.removed.bytes)}.`);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'That did not work.'); } finally { setBusy(false); setConfirming(false); }
  };
  if (!storage) return error ? <div className="notice error" role="alert"><AlertCircle size={14} /><span>{error}</span></div> : <small>Measuring…</small>;
  const chats = storage.chats.filter((chat) => chat.messages > 0 || chat.files > 0);
  const age = FILE_AGES.find((entry) => entry.days === days)!.name;

  return (
    <>
      {storage.breakdown && <StorageBar breakdown={storage.breakdown} />}
      <div className="field">
        <span className="field-label">Chats</span>
        {chats.length > 0 ? (
          <ul className="storage-list">
            {chats.map((chat) => (
              <li key={chat.agentId}>
                <span className="name">{agents.find((agent) => agent.id === chat.agentId)?.name ?? 'An agent'}</span>
                <span className="meta">{chat.messages} message{chat.messages === 1 ? '' : 's'}{chat.files > 0 && ` · ${files(chat.files)}, ${formatSize(chat.bytes)}`}</span>
              </li>
            ))}
          </ul>
        ) : <small>No chats yet.</small>}
      </div>
      <div className="field">
        <span className="field-label">Workspace</span>
        <ul className="storage-list"><GoesRow name="Workspace folder" value="General" onOpen={() => onOpen('general')} /></ul>
      </div>
      <div className="field">
        <span className="field-label">Remove old files</span>
        <div className="segmented" role="radiogroup" aria-label="Files older than">
          {FILE_AGES.map((entry) => (
            <button type="button" role="radio" aria-checked={entry.days === days} key={entry.days} className={entry.days === days ? 'selected' : undefined} onClick={() => { setDays(entry.days); setDone(null); }}>{entry.name}</button>
          ))}
        </div>
        <div className="storage-action">
          {storage.removable.count === 0
            ? <small>No file in a chat is older than {age}.</small>
            : confirming
              ? <button type="button" className="button danger small" disabled={busy} onClick={() => void remove()}>Delete {files(storage.removable.count)} for good</button>
              : <button type="button" className="button small" onClick={() => { setConfirming(true); setDone(null); }}><Trash2 size={13} /> Remove {files(storage.removable.count)}, {formatSize(storage.removable.bytes)}</button>}
          {confirming && <button type="button" className="button small" onClick={() => setConfirming(false)}>Cancel</button>}
        </div>
        {done && <div className="notice ok" role="status"><Check size={14} /><span>{done}</span></div>}
        {error && <div className="notice error" role="alert"><AlertCircle size={14} /><span>{error}</span></div>}
        <small>Deletes attachments, and pictures and files agents showed, from messages older than this. The messages stay and name each file as removed. Agents can no longer open those files.</small>
      </div>
    </>
  );
}

const MODIFIER_KEYS = ['Meta', 'Control', 'Alt', 'Shift', 'CapsLock', 'Fn', 'OS'];

/**
 * Every shortcut, each changed by clicking it and pressing new keys. Backspace removes one, Escape keeps it as it was.
 * Only changes from the defaults are saved, so later defaults still reach shortcuts the owner never touched. Each change
 * is the whole map built from what is shown, so nothing can be changed while a save is with the server.
 */
export function ShortcutsSection(props: { overrides: ShortcutMap; busy: boolean; onSave(overrides: ShortcutMap): boolean }) {
  const [recording, setRecording] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = resolveShortcuts(props.overrides);
  const changed = Object.keys(props.overrides).length > 0;
  const mod = APPLE ? '⌘' : 'Ctrl';

  const assign = (id: string, shortcut: string | null) => {
    const checked = validateShortcuts({ ...props.overrides, [id]: shortcut });
    if ('error' in checked) { setError(checked.error); return; }
    setError(null);
    setRecording(null);
    // Refused while another save is with the server: the dialog says so, and nothing is changed.
    props.onSave(checked.shortcuts);
  };
  const reset = (id: string) => {
    const { [id]: _dropped, ...rest } = props.overrides;
    const checked = validateShortcuts(rest);
    if ('error' in checked) { setError(`${checked.error} Change that one first.`); return; }
    setError(null);
    props.onSave(checked.shortcuts);
  };

  const onKeyDown = (id: string) => (event: React.KeyboardEvent) => {
    if (recording !== id) return;
    event.preventDefault();
    event.stopPropagation();
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    if (plain && event.key === 'Escape') { setRecording(null); setError(null); return; }
    if (plain && (event.key === 'Backspace' || event.key === 'Delete')) { assign(id, null); return; }
    if (MODIFIER_KEYS.includes(event.key)) return; // still choosing
    const shortcut = shortcutOf(event.nativeEvent, APPLE);
    if (!shortcut) { setError(`Hold ${APPLE ? '⌘, ⌃ or ⌥' : 'Ctrl or Alt'} with the key.`); return; }
    if (isWorkspaceShortcut(shortcut)) { setError(`${mod}${APPLE ? '⇧' : '+Shift'} shortcuts are kept for the Workspace. Choose another.`); return; }
    const taken = Object.entries(current).find(([other, value]) => other !== id && value === shortcut);
    if (taken) {
      setError(`${shortcutLabel(shortcut, APPLE)} is already ${SHORTCUT_ACTIONS.find((action) => action.id === taken[0])?.label}. Change or remove that one first.`);
      return;
    }
    assign(id, shortcut);
  };

  let lastGroup = '';
  return (
    <div className="field">
      <ul className="shortcut-list">
        {SHORTCUT_ACTIONS.map((action) => {
          const value = current[action.id];
          const heading = action.group !== lastGroup ? action.group : null;
          lastGroup = action.group;
          const isRecording = recording === action.id;
          const custom = action.id in props.overrides;
          return (
            <li key={action.id}>
              {heading && <span className="shortcut-group">{heading}</span>}
              <span className="shortcut-row">
                <span className="shortcut-name">{action.label}</span>
                {custom && (
                  <button type="button" className="icon-button" title={`Back to ${DEFAULT_SHORTCUTS[action.id] ? shortcutLabel(DEFAULT_SHORTCUTS[action.id]!, APPLE) : 'none'}`}
                    aria-label={`Reset ${action.label}`} disabled={props.busy} onClick={() => reset(action.id)}>
                    <RotateCcw size={13} />
                  </button>
                )}
                <button
                  type="button" className={`keycap${isRecording ? ' recording' : ''}${value ? '' : ' empty'}`} disabled={props.busy}
                  aria-label={`${action.label}: ${value ? shortcutLabel(value, APPLE) : 'no shortcut'}. ${isRecording ? 'Press the new keys.' : 'Change.'}`}
                  onClick={() => { setError(null); setRecording(isRecording ? null : action.id); }}
                  onKeyDown={onKeyDown(action.id)} onBlur={() => { if (isRecording) setRecording(null); }}
                >
                  {isRecording ? 'Press keys…' : value ? shortcutLabel(value, APPLE) : 'None'}
                </button>
              </span>
            </li>
          );
        })}
      </ul>
      {error && <div className="notice error" role="alert"><AlertCircle size={14} /><span>{error}</span></div>}
      <small>
        Click a shortcut and press new keys. Backspace removes it, Escape keeps it. {mod}{APPLE ? '⇧' : '+Shift+'} with any other key belongs to the Workspace:
        agents can give what they build its own shortcuts, and they show in the command palette.
      </small>
      {changed && <button type="button" className="button small secret-add-button" disabled={props.busy} onClick={() => { setError(null); props.onSave({}); }}>Reset all shortcuts</button>}
    </div>
  );
}

const UPDATE_CHANNEL_OPTIONS: { id: UpdateChannel; name: string; note: string }[] = [
  { id: 'stable', name: 'Stable', note: 'Tested public releases.' },
  { id: 'beta', name: 'Beta', note: 'Pre-releases before public rollout, plus stable updates.' },
  { id: 'dev', name: 'Dev', note: 'Early development builds, plus beta and stable updates.' },
];

/**
 * Where the server is, as Settings → Updates names it: "this Mac" in a browser on that Mac, otherwise the computer's
 * name ("studio"). The native app's Settings → Updates says the same (`apple/Kansei/Views/SettingsView.swift`).
 */
function serverPlace(local: boolean, platform: string, machine: string): string {
  if (local) return platform === 'darwin' ? 'this Mac' : 'this computer';
  return machine || window.location.hostname;
}

/**
 * Shows the running version, release channel, any newer release in the update feed, and a manual Check for updates
 * button. A server run from source (no build) has no release to update to, so it is never called up to date.
 */
function UpdatesSection(props: {
  version: string; service: boolean; fromSource: boolean; where: string; channel: UpdateChannel; saving: boolean; devBuilds: boolean;
  update: UpdateInfo | null; onChannel(channel: UpdateChannel): void; onUpdate(update: UpdateInfo): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const check = async () => {
    setBusy(true);
    setError(null);
    try {
      props.onUpdate(await api.checkUpdates());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not check for updates.');
    } finally {
      setBusy(false);
    }
  };

  const { update, channel, where } = props;
  const available = !props.fromSource && Boolean(update?.available && update.latest);
  // Dev builds are only for Kansei's own licence keys (licence.ts).
  const channels = UPDATE_CHANNEL_OPTIONS.filter((option) => option.id !== 'dev' || props.devBuilds);
  const activeChannel = UPDATE_CHANNEL_OPTIONS.find((option) => option.id === channel) ?? UPDATE_CHANNEL_OPTIONS[0]!;
  const prereleaseOnStable = channel === 'stable' && props.version.includes('-');
  const latestBadge = update?.latestChannel && update.latestChannel !== 'stable'
    ? (update.latestChannel === 'beta' ? 'Beta' : 'Dev')
    : null;

  return (
    <>
      <div className="field">
        <div className="update-summary">
          <span className="field-label">Connected server ({where})</span>
          <span>{props.fromSource ? `Kansei ${props.version} (dev, from source)` : `Kansei v${props.version}`}</span>
          {props.fromSource
            ? <small>Release updates don’t apply to a server run from source. Pull the latest code and restart it to update it.</small>
            : props.service && <small>Runs inside the Kansei app on {where}. Updating that app updates this server.</small>}
        </div>
      </div>
      <div className="field">
        <span className="field-label">Release channel</span>
        <div className="segmented" role="radiogroup" aria-label="Release channel">
          {channels.map((option) => (
            <button
              type="button" role="radio" aria-checked={option.id === channel} key={option.id}
              className={option.id === channel ? 'selected' : undefined}
              disabled={props.saving}
              onClick={() => props.onChannel(option.id)}
            >
              {option.name}
            </button>
          ))}
        </div>
        <small>
          {activeChannel.note}
          {prereleaseOnStable && ' You will stay on this prerelease until a newer stable release is published.'}
        </small>
      </div>
      <div className="field">
        {available && update?.latest && (
          <div className="update-card">
            <div className="update-card-head">
              <ArrowUpCircle size={16} />
              <strong>Kansei v{update.latest} is available</strong>
              {latestBadge && <span className="update-badge">{latestBadge}</span>}
              {update.publishedAt && <span className="meta">Published {timeAgo(update.publishedAt)}</span>}
            </div>
            <small>{props.service ? `In the Kansei app on ${where}, choose Check for Updates… to install it.` : `Update the Kansei app on ${where} to install it.`}</small>
            {(update.notesUrl || update.downloadUrl) && (
              <div className="update-actions">
                {update.notesUrl && (
                  <a className="button small" href={update.notesUrl} target="_blank" rel="noreferrer">
                    <ExternalLink size={13} /> Release notes
                  </a>
                )}
                {update.downloadUrl && (
                  <a className="button small primary" href={update.downloadUrl} target="_blank" rel="noreferrer">
                    <Download size={13} /> Download for Mac
                  </a>
                )}
              </div>
            )}
          </div>
        )}
        {props.fromSource && update?.latest && (
          <div className="notice" role="status">
            <Info size={14} />
            <span>Newest release: Kansei v{update.latest}{latestBadge ? ` (${latestBadge})` : ''}.</span>
          </div>
        )}
        {!props.fromSource && !available && update?.checkedAt && (
          <div className="notice ok" role="status">
            <Check size={14} />
            <span>{channel === 'stable' ? 'This server is up to date.' : `This server is up to date on the ${activeChannel.name} channel.`}</span>
          </div>
        )}
        <div className="storage-action">
          <button type="button" className="button small" disabled={busy} onClick={() => void check()}>
            {busy ? 'Checking…' : 'Check for updates'}
          </button>
          {update?.checkedAt && <small>Checked {timeAgo(update.checkedAt)}</small>}
        </div>
        {error && <div className="notice error" role="alert"><AlertCircle size={14} /><span>{error}</span></div>}
      </div>
    </>
  );
}

/**
 * Kansei Pro: which version this Kansei is, the key that makes it Pro, and where to buy one. The key is activated
 * for the Mac Kansei runs on, whichever device this is (licence.ts). The native app's Settings → Licence shows the
 * same (`apple/Kansei/Views/LicenceSettings.swift`).
 */
export function LicenceSection(props: { licence: LicenceStatus | null; onChange(licence: LicenceStatus): void }) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { licence } = props;
  const run = async (task: () => Promise<LicenceStatus>) => {
    setBusy(true);
    setError(null);
    try { props.onChange(await task()); setKey(''); } catch (cause) { setError(cause instanceof Error ? cause.message : 'That did not work.'); } finally { setBusy(false); }
  };
  if (!licence) return <small>This Kansei is older than licences. Update it to see its licence here.</small>;
  const pro = licence.plan === 'pro';

  return (
    <>
      <div className="field">
        <span className="field-label">This Kansei</span>
        <div className={`licence-card${pro ? ' pro' : ''}`}>
          <div className="licence-card-head">
            <BadgeCheck size={16} />
            <strong>{pro ? 'Kansei Pro' : 'Free version'}</strong>
          </div>
          {pro
            ? <small>{licence.email ? `Licensed to ${licence.email}.` : 'Licensed.'} No limits on agents or environments.</small>
            : <small>Up to {licence.limits.agents} agents, and one environment in the Kansei app for iPhone, iPad and Mac. Kansei Pro lifts both limits, with one payment.</small>}
          {!pro && (
            <div className="update-actions">
              <a className="button small primary" href={licence.upgradeUrl} target="_blank" rel="noreferrer"><ExternalLink size={13} /> Upgrade to Pro</a>
            </div>
          )}
        </div>
        {licence.problem && <div className="notice error" role="alert"><AlertCircle size={14} /><span>{licence.problem}</span></div>}
      </div>
      {licence.keyEnding && (
        <div className="field">
          <span className="field-label">Licence key</span>
          <ul className="storage-list">
            <li><span className="name">Key</span><span className="meta">ending {licence.keyEnding}</span></li>
            {licence.checkedAt && <li><span className="name">Last checked</span><span className="meta">{timeAgo(licence.checkedAt)}</span></li>}
          </ul>
          <div className="storage-action">
            <button type="button" className="button small" disabled={busy}
              onClick={() => { if (confirm('Deactivate Kansei Pro on this Mac? The key is freed for another Mac, and this Kansei goes back to the free version. Agents you have stay.')) void run(() => api.deactivateLicence()); }}>
              Deactivate this Mac
            </button>
          </div>
          <small>Kansei checks the key online about once a day, and keeps Kansei Pro on for 30 days between checks, so it works offline.</small>
        </div>
      )}
      {!pro && (
        <div className="field">
          <span className="field-label">{licence.keyEnding ? 'Activate a key' : 'Have a key?'}</span>
          <form className="secret-add" onSubmit={(event) => { event.preventDefault(); void run(() => api.activateLicence(key.trim())); }}>
            <input required value={key} placeholder="Paste your licence key" spellCheck={false} autoComplete="off" autoCapitalize="characters" data-1p-ignore="true" data-lpignore="true"
              aria-label="Licence key" onChange={(event) => setKey(event.target.value)} />
            <div className="secret-add-actions">
              <button type="submit" className="button primary small" disabled={busy || !key.trim()}>{busy ? 'Activating…' : 'Activate'}</button>
            </div>
          </form>
          <small>The key is in your receipt from Polar. Activating it needs the internet once, and uses one of the Macs it allows: the Mac Kansei runs on.</small>
        </div>
      )}
      {error && <div className="notice error" role="alert"><AlertCircle size={14} /><span>{error}</span></div>}
    </>
  );
}

/** What Kansei reads the usage limits (⌘U) from, where the owner has a say. */
export function UsageSection({ settings, busy, save }: { settings: Settings; busy: boolean; save(patch: SettingsPatch): void }) {
  return (
    <div className="field">
      <label className="check"><input type="checkbox" checked={settings.cursorUsage} disabled={busy}
        onChange={(event) => save({ cursorUsage: event.currentTarget.checked })} /><span>Read Cursor usage (opens Cursor’s /usage screen)</span></label>
      <small>With this on, Kansei opens <code>cursor-agent</code> in the background, types /usage and reads what the screen shows. Cursor’s terms do not allow automated scraping, so this is off unless you turn it on. Turning it off also deletes the last reading.</small>
    </div>
  );
}

/** A window too narrow for the list beside the page (as `.modal.settings` fills it, styles.css). */
const NARROW = '(max-width: 600px)';

/** What a tab is set to, beside its name in a narrow window's list. Nothing until it is known. */
function TabValue(props: { tab: SettingsTab; machine: string; settings: Settings; version: string; licence: LicenceStatus | null }) {
  const { tab } = props;
  const [value, setValue] = useState('');
  useEffect(() => {
    let stale = false;
    const read: Partial<Record<SettingsTab, () => Promise<string>>> = {
      secrets: async () => String((await api.secrets()).secrets.length || 'None'),
      health: async () => { const count = (await api.health()).devices.length; return count ? `${count} device${count === 1 ? '' : 's'}` : 'None'; },
      storage: async () => { const { breakdown } = await api.storage(90); return breakdown ? formatSize(breakdown.total) : ''; },
    };
    read[tab]?.().then((text) => { if (!stale) setValue(text); }, () => {});
    return () => { stale = true; };
  }, [tab]);
  switch (tab) {
    case 'general': return props.machine;
    case 'appearance': return THEME_NAME[props.settings.theme];
    case 'notifications': return browserNotificationsOn() ? 'On' : 'Off';
    case 'updates': return `v${props.version}`;
    case 'licence': return props.licence ? planName(props.licence) : '';
    default: return value;
  }
}

export function SettingsDialog(props: {
  settings: Settings; agents: PublicAgent[]; tab?: SettingsTab;
  /** True in a browser on the Mac Kansei runs on, where the APNs key can be set. */
  local: boolean;
  update: UpdateInfo | null; serverVersion: string; serverService: boolean;
  serverBuild: string | null; serverMachine: string; platform: string;
  licence: LicenceStatus | null; onLicence(licence: LicenceStatus): void;
  onUpdate(update: UpdateInfo): void; onChange(settings: Settings): void; onClose(): void;
  /** The page's saver (`useSettingsSaver`), which outlives the dialog, and what it says. */
  saver: SettingsSaver; saves: SaverState;
}) {
  const [tab, setTab] = useState<SettingsTab>(props.tab ?? 'general');
  // A narrow window has the list of tabs first, then a page: the list when Settings is opened plainly, else the page.
  const narrow = useMedia(NARROW);
  const [listing, setListing] = useState(tab === 'general');
  const inList = narrow && listing;
  const dialog = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const open = (id: SettingsTab) => { setTab(id); setListing(false); };
  const machine = props.serverMachine || window.location.hostname;
  const tabs = useRef<HTMLDivElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const shown = matchingTabs(query);
  const current = TABS.find((item) => item.id === tab)!;
  useEffect(() => { if (props.tab) { setTab(props.tab); setListing(props.tab === 'general'); } }, [props.tab]);

  // Focus starts in the dialog and goes back to what opened it.
  useEffect(() => {
    const opener = document.activeElement;
    (narrow && !listing ? heading.current : dialog.current)?.focus({ preventScroll: true });
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true }); };
  }, []);
  // In a narrow window, opening a page moves focus to its heading, and Back to that tab's row.
  const wasInList = useRef(inList);
  useLayoutEffect(() => {
    if (wasInList.current === inList) return;
    wasInList.current = inList;
    if (!narrow) return;
    const row = inList ? list.current?.querySelector<HTMLElement>(`[data-tab="${tab}"]`) : null;
    (row ?? heading.current)?.focus();
  }, [inList]);
  // Going from one page to another keeps focus on a heading too: the row that was pressed is gone.
  const goTo = (id: SettingsTab) => {
    setQuery('');
    open(id);
    requestAnimationFrame(() => heading.current?.focus());
  };

  /** The page beside the list is always one the list shows. */
  const search = (text: string) => {
    setQuery(text);
    const found = matchingTabs(text);
    if (found.length > 0 && !found.some((item) => item.id === tab)) setTab(found[0]!.id);
  };

  // Esc clears the search first, then closes; "/" outside a field goes to the search.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (searchField.current?.value) search('');
        else props.onClose();
      } else if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey && !isTyping(event.target)) {
        event.preventDefault();
        searchField.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const busy = props.saves.saving !== null;
  const { commit, save, preview, persist } = settingsHandlers(props.saver);
  const problems = [...new Set(Object.values(props.saves.errors))];

  /** Arrow keys, Home and End move between tabs, as in any tab list (up and down in the list, left and right where it runs across a phone). */
  const onTabKey = (event: React.KeyboardEvent) => {
    if (shown.length === 0) return;
    const index = shown.findIndex((item) => item.id === tab);
    const next = { ArrowDown: index + 1, ArrowRight: index + 1, ArrowUp: index - 1, ArrowLeft: index - 1, Home: 0, End: shown.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const target = shown[(next + shown.length) % shown.length]!;
    open(target.id);
    tabs.current?.querySelector<HTMLButtonElement>(`#settings-tab-${target.id}`)?.focus();
  };

  const searchBox = (
    <label className="settings-search">
      <Search size={14} />
      <input
        ref={searchField} type="search" value={query} placeholder="Search" aria-label="Search settings" spellCheck={false}
        onChange={(event) => search(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter' && shown[0]) open(shown[0].id); }}
      />
      {query ? (
        <button type="button" className="icon-button" aria-label="Clear the search" onClick={() => { search(''); searchField.current?.focus(); }}><X size={13} /></button>
      ) : <kbd>/</kbd>}
    </label>
  );
  const none = shown.length === 0 && <small className="settings-none">No settings match.</small>;
  const close = <button type="button" className="icon-button" aria-label="Close" onClick={props.onClose}><X size={16} /></button>;
  /** The heading over the first tab of a group. */
  const groupOver = (item: Tab, index: number) => item.group && item.group !== shown[index - 1]?.group ? item.group : null;

  return (
    <div className="overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) props.onClose(); }}>
      <div className="modal settings" role="dialog" aria-modal="true" aria-label="Settings" ref={dialog} tabIndex={-1}>
        <div className={`settings-body${narrow ? ' narrow' : ''}`}>
          {inList ? (
            <>
              <header className="modal-header settings-header">
                <div><h2 ref={heading} tabIndex={-1}>Settings</h2></div>
                {close}
              </header>
              <nav className="settings-list" aria-label="Settings" ref={list}>
                {searchBox}
                {shown.map((item, index) => (
                  <Fragment key={item.id}>
                    {groupOver(item, index) && <h3 className="tab-group">{groupOver(item, index)}</h3>}
                    <button type="button" className="settings-row" data-tab={item.id} onClick={() => open(item.id)}>
                      <item.icon size={16} aria-hidden="true" />
                      <span className="name">{item.name}</span>
                      <span className="value"><TabValue tab={item.id} machine={machine} settings={props.settings} version={props.serverVersion} licence={props.licence} /></span>
                      <ChevronRight size={15} aria-hidden="true" />
                    </button>
                  </Fragment>
                ))}
                {none}
              </nav>
            </>
          ) : narrow ? (
            <header className="modal-header settings-header paged">
              <button type="button" className="settings-back" aria-label="Back to Settings" onClick={() => setListing(true)}><ChevronLeft size={16} aria-hidden="true" />Settings</button>
              <div><h2 ref={heading} tabIndex={-1} id="settings-heading">{current.name}</h2></div>
              {close}
            </header>
          ) : (
            <>
              <nav className="settings-nav">
                {searchBox}
                <div className="tabs" role="tablist" aria-label="Settings" aria-orientation="vertical" ref={tabs} onKeyDown={onTabKey}>
                  {shown.map((item, index) => (
                    <Fragment key={item.id}>
                      {groupOver(item, index) && <div className="tab-group" role="presentation">{groupOver(item, index)}</div>}
                      <button
                        type="button" role="tab" id={`settings-tab-${item.id}`} aria-selected={tab === item.id} aria-controls="settings-panel"
                        tabIndex={tab === item.id ? 0 : -1} className={tab === item.id ? 'selected' : undefined} onClick={() => open(item.id)}
                      >
                        <item.icon size={14} />{item.name}
                      </button>
                    </Fragment>
                  ))}
                  {none}
                </div>
              </nav>
              <header className="modal-header settings-header">
                <div><h2 ref={heading} tabIndex={-1}><span className="crumb">Settings</span><span className="crumb-sep">/</span>{current.name}</h2></div>
                {close}
              </header>
            </>
          )}
          {!inList && (
          <div className="form" role={narrow ? 'region' : 'tabpanel'} id="settings-panel" aria-labelledby={narrow ? 'settings-heading' : `settings-tab-${tab}`} key={tab}>
            {problems.map((problem) => <div className="notice error settings-error" role="alert" key={problem}><AlertCircle size={14} /><span>{problem}</span></div>)}
            {busy && <small className="settings-saving" role="status">Saving…</small>}
            {tab === 'general' && (
              <GeneralSection machine={machine} platform={props.platform}
                address={window.location.origin} version={props.serverVersion} licence={props.licence}
                settings={props.settings} busy={busy} save={save} onOpen={goTo} />
            )}
            {tab === 'appearance' && <AppearanceSettings settings={props.settings} busy={busy} save={save} commit={commit} preview={preview} persist={persist} />}
            {tab === 'secrets' && <SecretsSection />}
            {tab === 'notifications' && <NotificationsSection local={props.local} machine={machine} />}
            {tab === 'health' && <HealthSection />}
            {tab === 'shortcuts' && <ShortcutsSection overrides={props.settings.shortcuts} busy={busy} onSave={(shortcuts) => save({ shortcuts })} />}
            {tab === 'usage' && <UsageSection settings={props.settings} busy={busy} save={save} />}
            {tab === 'storage' && <StorageSection agents={props.agents} onOpen={goTo} />}
            {tab === 'updates' && (
              <UpdatesSection
                version={props.serverVersion}
                service={props.serverService}
                fromSource={props.serverBuild === null}
                where={serverPlace(props.local, props.platform, props.serverMachine)}
                channel={props.settings.updateChannel}
                saving={busy}
                devBuilds={props.licence?.devBuilds ?? false}
                update={props.update}
                onChannel={(updateChannel) => save({ updateChannel })}
                onUpdate={props.onUpdate}
              />
            )}
            {tab === 'licence' && <LicenceSection licence={props.licence} onChange={props.onLicence} />}
          </div>
          )}
        </div>
      </div>
    </div>
  );
}
