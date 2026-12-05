import { ChevronRight, Lock } from 'lucide-react';
import type { ReactNode } from 'react';
import type { LicenceStatus, Settings, SettingsPatch } from './api.ts';

/** What only the Mac Kansei runs on may change or show: one look and one wording, wherever it applies. */
export function LockLine({ children }: { children: ReactNode }) {
  return <p className="locked"><Lock size={13} aria-hidden="true" /><span>{children}</span></p>;
}

/** Marks a section this browser keeps, not the Kansei. */
export function KeptHere() {
  return <span className="scope">Kept on this browser</span>;
}

/** A row of Settings that opens another page of it. */
export function GoesRow(props: { name: string; value: string; onOpen(): void }) {
  return (
    <li className="goes">
      <button type="button" onClick={props.onOpen}>
        <span className="name">{props.name}</span>
        <span className="meta">{props.value}</span>
        <ChevronRight size={15} aria-hidden="true" />
      </button>
    </li>
  );
}

/** Mirrors `WorkspaceUpdates` in Models.swift. */
const WORKSPACE_UPDATE_CHOICES: { id: Settings['workspaceUpdates']; name: string }[] = [
  { id: 'auto', name: 'Automatically' },
  { id: 'manual', name: 'When I click Reload' },
];

/**
 * When the Workspace reloads after an agent's turn: the Kansei's setting, the same on every device. A row of the
 * Workspace section, above Files. Mirrors `WorkspaceReloadRows` in `apple/Kansei/Views/GeneralSettings.swift`.
 */
function WorkspaceReload({ settings, busy, save }: { settings: Settings; busy: boolean; save(patch: SettingsPatch): void }) {
  return (
    <li className="with-sub reload">
      <span className="name" id="workspace-reload">Reload</span>
      <span className="meta">
        <span className="segmented" role="radiogroup" aria-labelledby="workspace-reload">
          {WORKSPACE_UPDATE_CHOICES.map(({ id, name }) => (
            <button type="button" role="radio" aria-checked={settings.workspaceUpdates === id} key={id} disabled={busy}
              className={settings.workspaceUpdates === id ? 'selected' : undefined} onClick={() => save({ workspaceUpdates: id })}>{name}</button>
          ))}
        </span>
      </span>
      <span className="sub">{settings.workspaceUpdates === 'auto'
        ? 'When an agent’s turn ends, the Workspace reloads by itself, unless you are using it: then it offers a reload, and reloads once you leave it alone.'
        : 'When an agent’s turn ends, the Workspace offers a reload and waits for you to click it.'}</span>
    </li>
  );
}

/**
 * Settings → General, where Settings opens: which Mac this Kansei runs on, and that its Workspace is there. A browser
 * never learns the folder, not even on that Mac: nothing a page or a request can show proves where it is. The Mac app,
 * which is told over a channel of its own, shows the folder (`apple/Kansei/Views/GeneralSettings.swift`).
 */
export function GeneralSection(props: {
  machine: string; platform: string; address: string; version: string; licence: LicenceStatus | null;
  settings: Settings; busy: boolean; save(patch: SettingsPatch): void;
  onOpen(tab: 'updates' | 'licence'): void;
}) {
  const { machine, platform } = props;
  return (
    <>
      <div className="field">
        <span className="field-label">This Kansei</span>
        <ul className="storage-list">
          <li className="with-sub">
            <span className="name">Runs on</span>
            <span className="meta">{machine}</span>
            <span className="sub">Kansei, its agents and its files are on {machine}.</span>
          </li>
          <li><span className="name">Address</span><span className="meta"><code>{props.address}</code></span></li>
          <GoesRow name="Version" value={`v${props.version}`} onOpen={() => props.onOpen('updates')} />
          {props.licence && <GoesRow name="Plan" value={planName(props.licence)} onOpen={() => props.onOpen('licence')} />}
        </ul>
      </div>
      <div className="field">
        <span className="field-label">Workspace</span>
        <ul className="storage-list">
          <WorkspaceReload settings={props.settings} busy={props.busy} save={props.save} />
          <li><span className="name">Files</span><span className="meta">On {machine}</span></li>
        </ul>
        {platform === 'darwin' && <LockLine>The folder is shown, and can be revealed in Finder, in the Kansei app on {machine} itself.</LockLine>}
        <small>The pages, widgets and data your agents build, with their version history, are files in a folder on {machine}. Chats and the files in them are kept apart: see Storage.</small>
      </div>
    </>
  );
}

export const planName = (licence: LicenceStatus) => licence.plan === 'pro' ? 'Kansei Pro' : 'Free version';
