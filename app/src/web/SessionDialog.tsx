import { AlertCircle, Check, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { CONTEXT_FULL, api, contextFill, tokenCount, type PublicAgent } from './api.ts';

/** The agent's session's context as a number: "62%", or the tokens in use when its limit is unknown. */
export function sessionReading(agent: PublicAgent): string | null {
  const { context } = agent;
  if (!context) return null;
  const fill = contextFill(context);
  return fill === null ? `${tokenCount(context.used)} tokens` : `${Math.round(fill * 100)}%`;
}

/**
 * How full the session's context is, as a ring. A dashed ring means Kansei has no reading: a new session, or a
 * kind of agent that does not report one.
 */
export function SessionRing({ agent, size = 18 }: { agent: PublicAgent; size?: number }) {
  const fill = contextFill(agent.context);
  const round = 2 * Math.PI * 7;
  return (
    <svg className={`session-ring${fill === null ? ' unknown' : fill >= CONTEXT_FULL ? ' full' : ''}`} viewBox="0 0 20 20" width={size} height={size} aria-hidden="true">
      <circle className="track" cx="10" cy="10" r="7" />
      {fill !== null && <circle className="value" cx="10" cy="10" r="7" strokeDasharray={`${Math.max(fill, 0.02) * round} ${round}`} transform="rotate(-90 10 10)" />}
    </svg>
  );
}

/** What the session button and the dialog say about the session, in a sentence. */
export function sessionSummary(agent: PublicAgent): string {
  const { context } = agent;
  const fill = contextFill(context);
  if (context && fill !== null) return `${Math.round(fill * 100)}% of ${agent.name}’s context is in use (${tokenCount(context.used)} of ${tokenCount(context.window!)} tokens).`;
  if (context) return `${agent.name}’s session holds ${tokenCount(context.used)} tokens.`;
  if (agent.kind === 'mcp') return `${agent.name} keeps its own memory in its app.`;
  if (agent.kind === 'openai' || agent.kind === 'command') return `${agent.name} is handed the recent messages of this session with every message.`;
  return `Kansei has no reading of ${agent.name}’s session yet. It gets one after the next reply.`;
}

/**
 * An agent's session: how full it is, starting a new one (the chat stays), and clearing the chat (it does not).
 * A new session with handoff notes has the agent write down what the next session needs first.
 */
export function SessionDialog(props: { agent: PublicAgent; onClose(): void }) {
  const { agent } = props;
  const [notes, setNotes] = useState(true);
  const [confirmClear, setConfirmClear] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fill = contextFill(agent.context);
  /** An external app's memory is its own: Kansei can only clear what it shows of the chat. */
  const restartable = agent.kind !== 'mcp';

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') props.onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.onClose]);

  const run = async (task: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await task(); props.onClose(); } catch (cause) { setError(cause instanceof Error ? cause.message : 'That did not work.'); setBusy(false); }
  };
  const choices = [
    { notes: true, title: 'With handoff notes', detail: `${agent.name} first writes down what it needs to remember, and the new session starts from those notes.` },
    { notes: false, title: 'Blank', detail: `The new session knows nothing of this chat. Good for a new topic.` },
  ];

  return (
    <div className="overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) props.onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={`${agent.name}’s session`}>
        <header className="modal-header">
          <div><h2>{agent.name}’s session</h2></div>
          <button type="button" className="icon-button" aria-label="Close" onClick={props.onClose}><X size={16} /></button>
        </header>
        <div className="form">
          <div className="session-meter">
            {fill !== null && <div className={`meter${fill >= CONTEXT_FULL ? ' full' : ''}`} role="img" aria-label={`${Math.round(fill * 100)}% full`}><i style={{ width: `${Math.max(fill * 100, 2)}%` }} /></div>}
            <p>{sessionSummary(agent)}</p>
            {fill !== null && fill >= CONTEXT_FULL && <small>A session this full gets slower, and its early details start to be dropped to make room.</small>}
          </div>
          {restartable && (
            <div className="field">
              <span className="field-label">Start a new session</span>
              <div className="models" role="radiogroup" aria-label="Start a new session">
                {choices.map((choice) => (
                  <button type="button" role="radio" aria-checked={notes === choice.notes} key={choice.title} className={`model-option${notes === choice.notes ? ' selected' : ''}`} onClick={() => setNotes(choice.notes)}>
                    <span className="model-text"><strong>{choice.title}</strong><small>{choice.detail}</small></span>
                    {notes === choice.notes && <Check size={15} />}
                  </button>
                ))}
              </div>
              <small>The chat stays here. {agent.name} remembers it only from the new session on, and whatever is in the Workspace.</small>
            </div>
          )}
          {error && <div className="notice error" role="alert"><AlertCircle size={14} /><span>{error}</span></div>}
          <footer className="form-actions">
            {confirmClear
              ? <button type="button" className="button danger" disabled={busy} onClick={() => void run(() => api.clearChat(agent.id))}>Delete every message and file in this chat</button>
              : <button type="button" className="button quiet-danger" onClick={() => setConfirmClear(true)}>Clear chat…</button>}
            <span className="spacer" />
            {restartable && (
              <button type="button" className="button primary" disabled={busy || agent.busy} title={agent.busy ? `${agent.name} is working` : undefined} onClick={() => void run(() => api.newSession(agent.id, notes))}>
                Start new session
              </button>
            )}
          </footer>
        </div>
      </div>
    </div>
  );
}
