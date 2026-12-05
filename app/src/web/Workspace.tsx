import { X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api, timeAgo, type AppInfo, type Commit, type PublicAgent } from './api.ts';

/** The side panel open beside the Workspace page, if any. */
export type Panel = 'history' | 'logs' | null;
const FILE_STATUS: Record<string, string> = { A: 'Added', M: 'Changed', D: 'Removed', R: 'Renamed' };

function DiffView({ commit, onClose }: { commit: Commit; onClose(): void }) {
  const [diff, setDiff] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    api.diff(commit.hash).then((result) => { if (current) setDiff(result.diff); }, (cause: Error) => { if (current) setError(cause.message); });
    return () => { current = false; };
  }, [commit.hash]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="modal wide" role="dialog" aria-modal="true" aria-label={`Changes in ${commit.subject}`}>
        <header className="modal-header">
          <div><h2>{commit.subject}</h2><span className="meta">{commit.author} · {timeAgo(commit.date)} · {commit.hash.slice(0, 7)}</span></div>
          <button type="button" className="icon-button" aria-label="Close" onClick={onClose}><X size={16} /></button>
        </header>
        {error && <div className="notice error">{error}</div>}
        {diff === null && !error ? <p className="meta pad">Loading changes…</p> : (
          <pre className="diff">
            {(diff ?? '').split('\n').map((line, index) => {
              const kind = line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') ? 'file'
                : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : line.startsWith('@@') ? 'hunk' : '';
              return <span key={index} className={kind}>{line}{'\n'}</span>;
            })}
          </pre>
        )}
      </div>
    </div>
  );
}

function HistoryPanel(props: { agents: PublicAgent[]; latestCommit: Commit | null; focus: string | null; onRestored(): void }) {
  const [commits, setCommits] = useState<Commit[] | null>(null);
  const [open, setOpen] = useState<string | null>(props.focus);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [viewing, setViewing] = useState<Commit | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api.history().then((result) => setCommits(result.commits), (cause: Error) => setError(cause.message));
  }, []);
  useEffect(load, [load, props.latestCommit?.hash]);
  useEffect(() => { if (props.focus) setOpen(props.focus); }, [props.focus]);
  useEffect(() => {
    if (open) document.getElementById(`version-${open}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, commits]);

  const restore = async (commit: Commit) => {
    setBusy(true);
    setError(null);
    try { await api.restore(commit.hash); setConfirm(null); props.onRestored(); load(); } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not restore.'); }
    setBusy(false);
  };

  if (!commits) return <p className="meta pad">{error ?? 'Loading versions…'}</p>;
  return (
    <>
      {error && <div className="notice error">{error}</div>}
      <p className="panel-hint">Every change an agent makes is saved as a version. Restoring one adds a new version, so nothing is lost.</p>
      <ol className="versions">
        {commits.map((commit, index) => {
          const author = props.agents.find((agent) => agent.name === commit.author);
          const expanded = open === commit.hash;
          return (
            <li key={commit.hash} id={`version-${commit.hash}`} className={expanded ? 'open' : ''}>
              <button type="button" className="version" aria-expanded={expanded} onClick={() => { setOpen(expanded ? null : commit.hash); setConfirm(null); }}>
                <span className="dot" style={{ background: author?.color ?? 'var(--faint)' }} />
                <span className="version-text">
                  <span className="subject">{commit.subject}</span>
                  <span className="meta">{commit.author} · {timeAgo(commit.date)}{index === 0 ? ' · Current' : ''}</span>
                </span>
              </button>
              {expanded && (
                <div className="version-detail">
                  <ul className="files">
                    {commit.files.slice(0, 12).map((file) => <li key={file.path}><span className={`status ${file.status}`}>{FILE_STATUS[file.status] ?? 'Changed'}</span> <code>{file.path}</code></li>)}
                    {commit.files.length > 12 && <li className="meta">and {commit.files.length - 12} more</li>}
                  </ul>
                  <div className="row">
                    <button type="button" className="button small" onClick={() => setViewing(commit)}>View changes</button>
                    {index > 0 && (confirm === commit.hash
                      ? <button type="button" className="button small primary" disabled={busy} onClick={() => void restore(commit)}>{busy ? 'Restoring…' : 'Confirm restore'}</button>
                      : <button type="button" className="button small" onClick={() => setConfirm(commit.hash)}>Restore this version</button>)}
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {viewing && <DiffView commit={viewing} onClose={() => setViewing(null)} />}
    </>
  );
}

function LogsPanel({ backendState }: { backendState: string }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof api.logs>> | null>(null);
  useEffect(() => {
    let current = true;
    const load = () => { api.logs().then((result) => { if (current) setData(result); }, () => {}); };
    load();
    const timer = setInterval(load, 3000);
    return () => { current = false; clearInterval(timer); };
  }, [backendState]);
  if (!data) return <p className="meta pad">Loading…</p>;
  return (
    <>
      <p className="panel-hint">
        {data.backend.state === 'none'
          ? 'This workspace has no backend. An agent can add one by creating server.ts.'
          : `Backend ${data.backend.entry} is ${data.backend.state === 'running' ? 'running' : data.backend.state === 'starting' ? 'starting' : 'not running'}.`}
      </p>
      {data.pageErrors.length > 0 && (
        <>
          <h3 className="panel-title">Page errors</h3>
          <pre className="log">{data.pageErrors.map((error) => `${error.message}${error.source ? `  (${error.source})` : ''}${error.page ? `  [in frame ${error.page}]` : ''}`).join('\n')}</pre>
        </>
      )}
      <h3 className="panel-title">Backend output</h3>
      <pre className="log">{data.logs.join('\n') || 'Nothing yet.'}</pre>
    </>
  );
}

/** What the Workspace page (another origin) may use. Permissions Policy keeps a cross-origin frame from the clipboard
 *  and the owner's location unless the frame is allowed them here; the browser still asks before a page gets the
 *  location, and only when the page calls `navigator.geolocation`. Same-origin frames inside the page (a canvas's
 *  widget frames) inherit both. */
export const WORKSPACE_ALLOW = 'clipboard-write; geolocation';

export function WorkspacePane(props: {
  workspace: AppInfo['workspace']; agents: PublicAgent[]; latestCommit: Commit | null;
  focusCommit: { hash: string; at: number } | null;
  /** The panel to show. Its controls live in the agent list, so nothing floats over the page. */
  panel: Panel; onPanel(panel: Panel): void;
  /** Changes to load the page afresh. */
  reloads: number; onReload(): void;
  /** The page's frame, for passing keyboard shortcuts in and out. */
  frame: React.RefObject<HTMLIFrameElement | null>; onFrameLoad(): void;
}) {
  const { workspace, panel } = props;
  return (
    <section className="workspace" aria-label="Workspace">
      <div className="workspace-body">
        <iframe
          key={props.reloads} ref={props.frame} onLoad={props.onFrameLoad} className="canvas" title="Workspace" src={workspace.url}
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads" allow={WORKSPACE_ALLOW}
        />
        {panel && (
          <aside className="panel" aria-label={panel === 'history' ? 'Version history' : 'Logs'}>
            <header className="panel-header">
              <h2>{panel === 'history' ? 'Version history' : 'Logs'}</h2>
              <button type="button" className="icon-button" aria-label="Close panel" onClick={() => props.onPanel(null)}><X size={16} /></button>
            </header>
            <div className="panel-body">
              {panel === 'history'
                ? <HistoryPanel agents={props.agents} latestCommit={props.latestCommit} focus={props.focusCommit?.hash ?? null} onRestored={props.onReload} />
                : <LogsPanel backendState={workspace.backend.state} />}
            </div>
          </aside>
        )}
      </div>
    </section>
  );
}
