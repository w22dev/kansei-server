import { AlertCircle, ArrowLeft, ArrowUpCircle, Check, CheckCircle2, Crown, ExternalLink, Loader2, RefreshCw, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, effortLabel, KIND_LABEL, licenceLimit, type AgentDraft, type AgentKind, type AppInfo, type LicenceStatus, type ModelOption, type PublicAgent, type RuntimeVersion } from './api.ts';
import { touchFirst } from './viewport.ts';

interface Preset {
  id: string;
  title: string;
  blurb: string;
  draft: AgentDraft;
  /** Which local program this needs, if any. */
  needs?: keyof AppInfo['installed'];
}

const PRESETS: Preset[] = [
  {
    id: 'claude', title: 'Claude', blurb: 'Claude Code on this Mac, using your Claude subscription.', needs: 'claude',
    draft: { name: 'Claude', kind: 'claude-code', config: {} },
  },
  {
    id: 'codex', title: 'OpenAI Codex', blurb: 'Codex on this Mac, using your ChatGPT subscription.', needs: 'codex',
    draft: { name: 'Codex', kind: 'codex', config: {} },
  },
  {
    id: 'antigravity', title: 'Antigravity', blurb: 'Antigravity on this Mac over ACP (agy acp), using your Google subscription.', needs: 'antigravity',
    draft: { name: 'Antigravity', kind: 'acp', config: { command: 'agy acp' } },
  },
  {
    id: 'cursor', title: 'Cursor', blurb: 'The Cursor CLI on this Mac over ACP (cursor-agent acp), using your Cursor plan. Sign in first with "cursor-agent login".', needs: 'cursor',
    draft: { name: 'Cursor', kind: 'acp', config: { command: 'cursor-agent acp' } },
  },
  {
    id: 'hermes', title: 'Hermes', blurb: 'Your Hermes agent, connected over ACP so it can ask you for approval and questions in the chat.', needs: 'hermes',
    draft: { name: 'Hermes', kind: 'acp', config: { command: 'hermes acp' } },
  },
  {
    id: 'api', title: 'Use an API key', blurb: 'Connect to OpenAI, Claude, xAI, Ollama, a Hermes server, or another model or agent through an OpenAI-compatible API.',
    draft: { name: '', kind: 'openai', config: { baseUrl: '', tools: true } },
  },
  {
    id: 'acp', title: 'ACP agent', blurb: 'Any agent that speaks the Agent Client Protocol (Antigravity, Cursor, Hermes, Gemini CLI, Goose and others). It can ask you for approval in the chat.',
    draft: { name: '', kind: 'acp', config: { command: '' } },
  },
  {
    id: 'command', title: 'Command line', blurb: 'Any agent you can run in a terminal. It cannot ask you anything while it runs.',
    draft: { name: '', kind: 'command', config: { command: '' } },
  },
  {
    id: 'mcp', title: 'External app', blurb: 'Dots, Grokbot, Muse, Hark or any app that accepts a custom MCP connector. It connects to Kansei itself.',
    draft: { name: '', kind: 'mcp', config: {} },
  },
];

/** Kinds whose model can be chosen. Their models are listed by checking the connection, never typed in. */
const HAS_MODELS = new Set<AgentKind>(['claude-code', 'codex', 'openai', 'acp']);

type ModelList = { state: 'loading' } | { state: 'error'; detail: string } | { state: 'ready'; models: ModelOption[] };

const draftOf = (agent: PublicAgent): AgentDraft => {
  const { apiKeySet: _apiKey, webhookKeySet: _webhookKey, look: _look, lookHealth: _lookHealth, ...config } = agent.config;
  return { name: agent.name, kind: agent.kind, config };
};

const errorText = (cause: unknown, fallback: string) => cause instanceof Error ? cause.message : fallback;

/** The models an agent offers, as a list to pick one from. */
function ModelPicker(props: { list: ModelList; value: string; onChange(model: ModelOption): void }) {
  const { list } = props;
  if (list.state === 'loading') return <div className="models-status"><Loader2 size={14} className="spin" /> Checking which models are available…</div>;
  if (list.state === 'error') return <div className="notice error"><AlertCircle size={14} /><span>Could not list models: {list.detail}</span></div>;
  // A model saved earlier that the runtime no longer lists stays visible, so the choice is never silently lost.
  const models = props.value && !list.models.some((model) => model.id === props.value)
    ? [...list.models, { id: props.value, label: props.value, description: 'Not in the current list' }]
    : list.models;
  return (
    <div className="models" role="radiogroup" aria-label="Model">
      {models.map((model) => {
        const selected = model.id === props.value;
        return (
          <button type="button" role="radio" aria-checked={selected} key={model.id || 'default'} className={`model-option${selected ? ' selected' : ''}`} onClick={() => props.onChange(model)}>
            <span className="model-text">
              <strong>{model.label}</strong>
              {model.description && <small>{model.description}</small>}
            </span>
            {selected && <Check size={15} />}
          </button>
        );
      })}
    </div>
  );
}

/** Reasoning effort, from the levels the chosen model accepts. "Default" leaves it to the runtime. */
function EffortPicker(props: { efforts: string[]; value: string; fallback?: string; onChange(effort: string): void }) {
  const options = ['', ...props.efforts];
  return (
    <div className="efforts" role="radiogroup" aria-label="Reasoning effort">
      {options.map((effort) => {
        const selected = effort === props.value;
        const label = effort ? effortLabel(effort) : props.fallback ? `Default · ${effortLabel(props.fallback)}` : 'Default';
        return (
          <button
            type="button" role="radio" aria-checked={selected} key={effort || 'default'} className={`effort-option${selected ? ' selected' : ''}`}
            title={effort ? undefined : 'Whatever the runtime\'s own settings say'}
            onClick={() => props.onChange(effort)}
          >{label}</button>
        );
      })}
    </div>
  );
}

/** Kinds that run a CLI on this Mac, whose version Kansei can read. */
const HAS_RUNTIME = new Set<AgentKind>(['claude-code', 'codex', 'acp', 'command']);

type RuntimeState = { state: 'loading' } | { state: 'error'; detail: string } | { state: 'ready'; runtime: RuntimeVersion | null };

/**
 * The version of the CLI an agent runs on, whether a newer one is out, and a button that runs the
 * runtime's own updater. Mirrored by `RuntimeSection` in the Apple app's AgentEditor.swift.
 */
function RuntimeInfo(props: { agentId: string }) {
  const [info, setInfo] = useState<RuntimeState>({ state: 'loading' });
  const [updating, setUpdating] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; output: string } | null>(null);

  const load = (refresh: boolean) => {
    let live = true;
    setInfo({ state: 'loading' });
    api.runtime(props.agentId, refresh)
      .then(({ runtime }) => { if (live) setInfo({ state: 'ready', runtime }); })
      .catch((cause) => { if (live) setInfo({ state: 'error', detail: errorText(cause, 'Could not check.') }); });
    return () => { live = false; };
  };
  useEffect(() => load(false), [props.agentId]);

  const update = async () => {
    setUpdating(true);
    setResult(null);
    try {
      const answer = await api.updateRuntime(props.agentId);
      setResult({ ok: answer.ok, output: answer.output });
      setInfo({ state: 'ready', runtime: answer.runtime });
    } catch (cause) {
      setResult({ ok: false, output: errorText(cause, 'Could not update.') });
    } finally {
      setUpdating(false);
    }
  };

  if (info.state === 'ready' && !info.runtime) return null;
  const runtime = info.state === 'ready' ? info.runtime : null;
  return (
    <div className="field">
      <span className="field-label">Version</span>
      <div className="runtime">
        {info.state === 'loading' ? (
          <span className="runtime-status"><Loader2 size={14} className="spin" /> Checking for updates…</span>
        ) : info.state === 'error' ? (
          <span className="runtime-status error"><AlertCircle size={14} /> {info.detail}</span>
        ) : runtime && (
          <>
            <span className="runtime-name">
              <strong>{runtime.name}</strong>
              <span>{runtime.installed ?? 'Version unknown'}</span>
            </span>
            {runtime.available ? (
              <span className="runtime-status available"><ArrowUpCircle size={14} /> {runtime.latest ? `${runtime.latest} available` : 'Update available'}</span>
            ) : runtime.latest && runtime.installed ? (
              <span className="runtime-status ok"><CheckCircle2 size={14} /> Up to date</span>
            ) : null}
            {runtime.updateCommand && runtime.installed && (runtime.available || !runtime.latest) && (
              <button
                type="button" className={`button small${runtime.available ? ' primary' : ''}`} disabled={updating}
                title={`Runs ${runtime.updateCommand}`} onClick={() => void update()}
              >{updating ? <><Loader2 size={13} className="spin" /> Updating…</> : 'Update'}</button>
            )}
          </>
        )}
        <button
          type="button" className="icon-button" aria-label="Check for updates" title="Check for updates"
          disabled={info.state === 'loading' || updating} onClick={() => { setResult(null); load(true); }}
        ><RefreshCw size={14} /></button>
      </div>
      {runtime?.detail && <small>{runtime.detail}</small>}
      {result && (result.ok
        ? <small className="runtime-done">Update finished.</small>
        : <div className="notice error" role="alert"><AlertCircle size={14} /><span>The update did not finish{result.output ? ':' : '.'}{result.output && <pre className="runtime-output">{result.output}</pre>}</span></div>)}
    </div>
  );
}

/** The free version's limit: its plain words, where to upgrade, and the way to a key already bought. */
function LicenceLimit(props: { message: string; upgradeUrl: string; onLicence?(): void }) {
  return (
    <div className="licence-limit" role="alert">
      <div className="notice error"><AlertCircle size={14} /><span>{props.message}</span></div>
      <div className="update-actions">
        <a className="button small primary" href={props.upgradeUrl} target="_blank" rel="noreferrer"><ExternalLink size={13} /> Upgrade to Pro</a>
        {props.onLicence && <button type="button" className="button small" onClick={props.onLicence}>Enter a licence key</button>}
      </div>
    </div>
  );
}

export function AgentDialog(props: {
  agent: PublicAgent | null; installed: AppInfo['installed']; isLead: boolean;
  /** How many agents there are, and the licence, to say up front when the free version has no room for another. */
  agentCount: number; licence: LicenceStatus | null;
  onClose(): void; onSaved(agent: PublicAgent): void;
  /** Opens Settings → Licence. */
  onLicence?(): void;
}) {
  const editing = props.agent;
  const [draft, setDraft] = useState<AgentDraft | null>(editing ? draftOf(editing) : null);
  /** Set once a new agent is connected: the dialog then asks which model it should use. */
  const [connected, setConnected] = useState<{ agent: PublicAgent; detail: string } | null>(null);
  const [models, setModels] = useState<ModelList | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The server refused a new agent for the free version's limit. */
  const [limit, setLimit] = useState<{ message: string; upgradeUrl: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [makeLead, setMakeLead] = useState(false);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') props.onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.onClose]);

  // An existing agent's settings list its models straight away.
  useEffect(() => {
    if (!editing || !HAS_MODELS.has(editing.kind)) return;
    let live = true;
    setModels({ state: 'loading' });
    api.models(editing.id)
      .then((check) => { if (live) setModels(check.ok ? { state: 'ready', models: check.models } : { state: 'error', detail: check.detail }); })
      .catch((cause) => { if (live) setModels({ state: 'error', detail: errorText(cause, 'Could not check.') }); });
    return () => { live = false; };
  }, [editing?.id]);

  const set = (patch: Partial<AgentDraft['config']>) => setDraft((current) => current && { ...current, config: { ...current.config, ...patch } });
  const kind: AgentKind | null = draft?.kind ?? null;
  /** A new model keeps the chosen effort only if it accepts it. */
  const chooseModel = (model: ModelOption) => set({
    model: model.id, modelLabel: model.id ? model.label : '',
    effort: draft?.config.effort && model.efforts?.includes(draft.config.effort) ? draft.config.effort : undefined,
  });
  const chosenModel = models?.state === 'ready' ? models.models.find((model) => model.id === (draft?.config.model ?? '')) : undefined;
  const efforts = (kind === 'claude-code' || kind === 'codex' || kind === 'acp') && chosenModel?.efforts?.length ? chosenModel.efforts : null;
  const effortField = efforts && draft && (
    <div className="field">
      <span className="field-label">Reasoning effort</span>
      <EffortPicker
        efforts={efforts} value={draft.config.effort ?? ''} onChange={(effort) => set({ effort: effort || undefined })}
        fallback={editing && !editing.config.effort ? editing.runsOn.effort : undefined}
      />
    </div>
  );

  const connect = async () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      const { agent, check } = await api.createAgent(draft);
      if (!check.models.length) { props.onSaved(agent); return; }
      setConnected({ agent, detail: check.detail });
      setModels({ state: 'ready', models: check.models });
      setDraft(draftOf(agent));
    } catch (cause) {
      const refused = licenceLimit(cause);
      if (refused) setLimit(refused);
      else setError(errorText(cause, 'Could not add the agent.'));
    } finally {
      setBusy(false);
    }
  };
  const save = async (agent: PublicAgent) => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await api.updateAgent(agent.id, { name: draft.name, config: draft.config });
      if (makeLead) await api.setLead(agent.id);
      props.onSaved(saved);
    } catch (cause) {
      setError(errorText(cause, 'Could not save.'));
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!editing) return;
    try { await api.removeAgent(editing.id); props.onClose(); } catch (cause) { setError(errorText(cause, 'Could not remove.')); }
  };

  const title = connected
    ? `Choose a model for ${connected.agent.name}`
    : editing ? `${editing.name} settings` : draft ? `Add ${draft.name || KIND_LABEL[draft.kind]}` : 'Add an agent';
  const notices = limit
    ? <LicenceLimit {...limit} onLicence={props.onLicence} />
    : error && <div className="notice error" role="alert"><AlertCircle size={14} /><span>{error}</span></div>;
  const { licence } = props;
  // Said before the owner picks a kind and fills in the form, not after.
  const full = !editing && licence?.limits.agents != null && props.agentCount >= licence.limits.agents;
  // An API agent has no default model, so one must be picked before it can chat.
  const needsModel = kind === 'openai' && !draft?.config.model;

  return (
    <div className="overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) props.onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <header className="modal-header">
          {!editing && !connected && draft && <button type="button" className="icon-button" aria-label="Back" onClick={() => { setDraft(null); setError(null); }}><ArrowLeft size={16} /></button>}
          <div><h2>{title}</h2></div>
          <button type="button" className="icon-button" aria-label="Close" onClick={props.onClose}><X size={16} /></button>
        </header>

        {full && licence ? (
          <div className="presets-body">
            <LicenceLimit message={`The free version has up to ${licence.limits.agents} agents. Upgrade to Kansei Pro for more.`} upgradeUrl={licence.upgradeUrl} onLicence={props.onLicence} />
          </div>
        ) : !draft ? (
          <div className="presets-body">
            <p className="form-note">
              Subscriptions connect through each agent's official CLI or ACP (such as <code>claude</code>, <code>codex</code>, or <code>agy acp</code>). <strong>ACP is allowed; OAuth tokens are not</strong> — Kansei never asks for or extracts OAuth login tokens.
            </p>
            <div className="presets">
              {PRESETS.map((preset) => {
                const missing = preset.needs ? !props.installed[preset.needs] : false;
                return (
                  <button type="button" key={preset.id} className="preset" onClick={() => setDraft(structuredClone(preset.draft))}>
                    <strong>{preset.title}</strong>
                    <span>{preset.blurb}</span>
                    {preset.needs && <em className={missing ? 'missing' : 'found'}>{missing ? 'Not found on this Mac' : 'Installed'}</em>}
                  </button>
                );
              })}
            </div>
          </div>
        ) : connected ? (
          <form className="form" onSubmit={(event) => { event.preventDefault(); void save(connected.agent); }}>
            <div className="notice ok"><CheckCircle2 size={14} /><span>{connected.detail}</span></div>
            {HAS_RUNTIME.has(connected.agent.kind) && <RuntimeInfo agentId={connected.agent.id} />}
            {models && <ModelPicker list={models} value={draft.config.model ?? ''} onChange={chooseModel} />}
            {needsModel && <small className="hint">Pick the model {connected.agent.name} should use.</small>}
            {effortField}
            {notices}
            <footer className="form-actions">
              <span className="spacer" />
              <button type="submit" className="button primary" disabled={busy || needsModel}>{busy ? 'Saving…' : 'Done'}</button>
            </footer>
          </form>
        ) : (
          <form className="form" onSubmit={(event) => { event.preventDefault(); void (editing ? save(editing) : connect()); }}>
            <label>
              <span>Name</span>
              <input autoFocus={!touchFirst()} required maxLength={40} value={draft.name} placeholder="What you call this agent" onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            </label>

            {kind === 'openai' && (
              <>
                <label>
                  <span>API address</span>
                  <input required type="url" value={draft.config.baseUrl ?? ''} placeholder="https://api.example.com/v1" onChange={(event) => set({ baseUrl: event.target.value })} />
                  <small>The base URL of an OpenAI-compatible API, usually ending in /v1. For Ollama: http://127.0.0.1:11434/v1</small>
                </label>
                <label>
                  <span>API key</span>
                  <input type="password" autoComplete="off" value={draft.config.apiKey ?? ''} placeholder={editing?.config.apiKeySet ? 'Saved. Type to replace it.' : 'Leave empty if the API needs none'} onChange={(event) => set({ apiKey: event.target.value })} />
                  <small>Use an official API key, not a consumer OAuth token. Stored only on this Mac, in Kansei's data folder.</small>
                </label>
              </>
            )}

            {kind === 'command' && (
              <label>
                <span>Command</span>
                <textarea required rows={2} spellCheck={false} value={draft.config.command ?? ''} placeholder={'my-agent --prompt "$KANSEI_PROMPT"'} onChange={(event) => set({ command: event.target.value })} />
                <small>Runs inside the workspace folder. The message arrives on standard input and in <code>$KANSEI_PROMPT</code>; whatever the command prints becomes the reply.</small>
              </label>
            )}

            {kind === 'acp' && (
              <label>
                <span>Command</span>
                <input required spellCheck={false} value={draft.config.command ?? ''} placeholder="agy acp or hermes acp" onChange={(event) => set({ command: event.target.value })} />
                <small>Starts the agent's ACP server inside the workspace folder and talks to Kansei over standard input and output. ACP is the allowed way to connect subscription agents such as Antigravity (<code>agy acp</code>) — Kansei never uses OAuth tokens directly.</small>
              </label>
            )}

            {editing && HAS_RUNTIME.has(editing.kind) && <RuntimeInfo agentId={editing.id} />}

            {editing && models && (
              <div className="field">
                <span className="field-label">Model</span>
                <ModelPicker list={models} value={draft.config.model ?? ''} onChange={chooseModel} />
              </div>
            )}
            {editing && effortField}

            {(kind === 'claude-code' || kind === 'codex' || kind === 'acp') && (
              <label className="check">
                <input type="checkbox" checked={draft.config.shell === true} onChange={(event) => set({ shell: event.target.checked })} />
                <span>
                  Full access
                  <small>{kind === 'claude-code'
                    ? 'Off: it reads and edits workspace files and searches the web freely, and asks you in the chat before running a command or touching files outside the workspace. On: it does all of that without asking.'
                    : kind === 'acp'
                      ? 'Off: edits inside the workspace go ahead, and anything riskier is asked in the chat. On: the agent\'s least-asking mode.'
                      : 'Off: its commands can only write inside the workspace. On: no sandbox, so it can change anything you can.'}</small>
                </span>
              </label>
            )}

            {kind === 'openai' && (
              <label className="check">
                <input type="checkbox" checked={draft.config.tools !== false} onChange={(event) => set({ tools: event.target.checked })} />
                <span>
                  Give it Kansei's workspace tools
                  <small>Lets a plain model read and edit the workspace. Turn off for an agent that brings its own tools, or a model without tool calling.</small>
                </span>
              </label>
            )}

            <label className="check">
              <input type="checkbox" checked={draft.config.health === true} onChange={(event) => set({ health: event.target.checked })} />
              <span>
                Apple Health
                <small>Can read the Apple Health data your iPhone or iPad sends to Kansei. What it reads goes to its model's provider.</small>
              </span>
            </label>

            {editing && (
              <label className="check">
                <input type="checkbox" checked={editing.config.look === true} disabled />
                <span>
                  Can see the Workspace
                  <small>Can look at a picture of the Workspace as you see it, to check its own changes. It cannot click or type in it. Each look shows in its chat, and the picture goes to its model's provider. Needs the Mac app open.</small>
                  <small>Change this in the Kansei app on the Mac Kansei runs on, or on a paired device. A browser cannot prove it is you.</small>
                </span>
              </label>
            )}

            {editing?.config.look === true && (
              <label className="check sub">
                <input type="checkbox" checked={editing.config.lookHealth === true} disabled />
                <span>
                  Including Health
                  <small>Off: Health is hidden in what it sees. On: it sees your Health space too.</small>
                </span>
              </label>
            )}

            {editing && (
              <label className="check">
                <input type="checkbox" checked={props.isLead || makeLead} disabled={props.isLead} onChange={(event) => setMakeLead(event.target.checked)} />
                <span>
                  <span className="with-icon"><Crown size={13} className="lead-mark" /> Lead agent</span>
                  <small>{props.isLead
                    ? 'It can read every other agent\'s chat and send them messages. To change this, make another agent the lead.'
                    : 'The lead can read every other agent\'s chat and send them messages. There is one lead at a time.'}</small>
                </span>
              </label>
            )}

            {kind === 'mcp' && !editing && (
              <p className="form-note">After you add it, Kansei shows an address to paste into the app as a custom MCP connector. The app reads its messages and answers through that connection.</p>
            )}

            {kind === 'mcp' && (
              <>
                <label>
                  <span>Wake-up webhook (optional)</span>
                  <input type="url" value={draft.config.webhookUrl ?? ''} placeholder="https://…" onChange={(event) => set({ webhookUrl: event.target.value })} />
                  <small>If the app gives you a webhook, Kansei calls it whenever a message is waiting, so the app checks its inbox right away instead of when it next happens to.</small>
                </label>
                {draft.config.webhookUrl && (
                  <label>
                    <span>Webhook key</span>
                    <input type="password" autoComplete="off" value={draft.config.webhookKey ?? ''} placeholder={editing?.config.webhookKeySet ? 'Saved. Type to replace it.' : 'The key or secret the app shows with the webhook'} onChange={(event) => set({ webhookKey: event.target.value })} />
                    <small>Sent as <code>Authorization: Bearer …</code>. Stored only on this Mac.</small>
                  </label>
                )}
              </>
            )}

            {notices}

            <footer className="form-actions">
              {editing && (confirmRemove
                ? <button type="button" className="button danger" onClick={() => void remove()}>Remove {editing.name} and its chat</button>
                : <button type="button" className="button quiet-danger" onClick={() => setConfirmRemove(true)}>Remove agent</button>)}
              <span className="spacer" />
              <button type="submit" className="button primary" disabled={busy}>
                {busy ? (editing ? 'Saving…' : 'Checking the agent…') : editing ? 'Save' : 'Add'}
              </button>
            </footer>
          </form>
        )}
      </div>
    </div>
  );
}
