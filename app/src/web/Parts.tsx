import { Check, Copy, Eye, EyeOff, ExternalLink, FileText, FileX, KeyRound, MessageCircleQuestion, ShieldQuestion, X } from 'lucide-react';
import { createContext, useContext, useState, useSyncExternalStore, type ReactNode } from 'react';
import { api, formatSize, isAudio, isImage, isVideo, type Attachment, type CardPart, type CodePart, type MediaPart, type Message, type PlacedPart, type PromptAnswer, type PromptPart, type PromptQuestion } from './api.ts';
import { Markdown } from './Markdown.tsx';
import { isHeldNotice, takesNote, takesText } from '../server/prompt-rules.ts';
import { noteKey, notes, noteText, promptAnswers, showsDismissedCard, togglePick, typedText } from './prompts.ts';

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button" className="icon-button" title={label} aria-label={label}
      onClick={() => { void navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); }}
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}

/** A file an agent showed: a picture, a player for video and sound, or a download. */
function FileView({ file, onLoad }: { file: Attachment; onLoad(): void }) {
  if (file.removed) {
    return (
      <span className="attachment-file removed" title="This file was removed to save space">
        <FileX size={15} /><span className="name">{file.name}</span><span className="meta">Removed</span>
      </span>
    );
  }
  const url = api.attachmentUrl(file.id);
  if (isImage(file)) {
    return (
      <a className="part-image" href={url} target="_blank" rel="noreferrer" title={file.name}>
        <img src={url} alt={file.name} loading="lazy" onLoad={onLoad} />
      </a>
    );
  }
  if (isVideo(file)) return <video className="part-video" src={url} controls preload="metadata" onLoadedMetadata={onLoad} />;
  if (isAudio(file)) return <audio className="part-audio" src={url} controls preload="metadata" />;
  return (
    <a className="attachment-file" href={url} download={file.name} title={`Download ${file.name}`}>
      <FileText size={15} /><span className="name">{file.name}</span><span className="meta">{formatSize(file.size)}</span>
    </a>
  );
}

function MediaView({ part, onLoad }: { part: MediaPart; onLoad(): void }) {
  return (
    <figure className="part-media">
      <FileView file={part.file} onLoad={onLoad} />
      {part.caption && <figcaption className="meta">{part.caption}</figcaption>}
    </figure>
  );
}

function CardView({ part, onLoad }: { part: CardPart; onLoad(): void }) {
  return (
    <section className={`part-card${part.tone ? ` ${part.tone}` : ''}`}>
      {part.image && <FileView file={part.image} onLoad={onLoad} />}
      <div className="part-card-body">
        {part.title && <h3>{part.title}</h3>}
        {part.body && <Markdown text={part.body} />}
        {part.fields && part.fields.length > 0 && (
          <dl className="part-fields">
            {part.fields.map((field, index) => <div key={index}><dt>{field.label}</dt><dd>{field.value}</dd></div>)}
          </dl>
        )}
        {part.url && (
          <a className="part-link" href={part.url} target="_blank" rel="noopener noreferrer">
            <ExternalLink size={13} /> {(() => { try { return new URL(part.url).host; } catch { return part.url; } })()}
          </a>
        )}
      </div>
    </section>
  );
}

function CodeView({ part }: { part: CodePart }) {
  return (
    <div className="part-code">
      <div className="part-code-head">
        <span>{part.title ?? part.language ?? 'Code'}</span>
        <CopyButton text={part.code} label="Copy code" />
      </div>
      <pre><code>{part.code}</code></pre>
    </div>
  );
}

/**
 * A masked box for a secret. Password managers are told to leave it alone, and nothing the owner types is kept
 * in the page once it is sent.
 */
function SecretInput(props: { value: string; placeholder?: string; disabled: boolean; onChange(value: string): void; autoFocus?: boolean }) {
  const [shown, setShown] = useState(false);
  return (
    <span className="secret-input">
      <input
        type={shown ? 'text' : 'password'} className="part-prompt-input" value={props.value} placeholder={props.placeholder ?? 'Paste the value'}
        disabled={props.disabled} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} autoFocus={props.autoFocus}
        data-1p-ignore="true" data-lpignore="true" data-bwignore="true" data-form-type="other"
        onChange={(event) => props.onChange(event.target.value)}
      />
      <button type="button" className="icon-button" title={shown ? 'Hide' : 'Show'} aria-label={shown ? 'Hide the value' : 'Show the value'} onClick={() => setShown(!shown)}>
        {shown ? <EyeOff size={14} /> : <Eye size={14} />}
      </button>
    </span>
  );
}

/** What the owner answered, in a few words. */
function answerSummary(part: PromptPart): string {
  if (part.state === 'dismissed') return 'Dismissed';
  if (part.state === 'expired') return 'No answer';
  if (part.state === 'open') return '';
  if (part.kind === 'secret') return 'Saved';
  return part.questions.map((question) => {
    const given = part.answers?.[question.id];
    if (given?.secret) return part.questions.length > 1 ? `${question.question}: given` : 'Given';
    const picked = (given?.options ?? []).map((id) => question.options.find((option) => option.id === id)?.label ?? id);
    const answer = [...picked, ...(given?.text ? [`“${given.text}”`] : [])].join(', ') || '—';
    return part.questions.length > 1 ? `${question.question}: ${answer}` : answer;
  }).join(' · ');
}

/** Puts text in the chat's message box when that is empty, without sending it. False when it is in use. */
export const MessageBoxContext = createContext<(text: string) => boolean>(() => false);

/**
 * A note for the chat next to a question whose answer can only be a choice. It is no part of the answer: the owner puts
 * it in the message box (only an empty one) or copies it, and nothing is sent from here. `kept` is one left over once
 * the question closed.
 */
function NoteBox({ about, text, disabled, kept, onChange }: { about: PromptQuestion; text: string; disabled?: boolean; kept?: boolean; onChange(text: string): void }) {
  const putInBox = useContext(MessageBoxContext);
  const [said, setSaid] = useState('');
  const full = noteText(about, text);
  const empty = !text.trim();
  return (
    <div className="part-prompt-note" role="group" aria-label={`Note for the chat: ${about.question}`}>
      <span className="part-prompt-note-label">{kept ? `Not sent: your words about “${about.question}”` : 'Note for the chat. Not part of this answer, and not sent with it.'}</span>
      <textarea
        className="part-prompt-input" rows={1} aria-label={`Note for the chat, not part of the answer: ${about.question}`}
        value={text} placeholder={disabled ? '' : 'Anything the choices cannot say'} disabled={disabled} onChange={(event) => { setSaid(''); onChange(event.target.value); }}
      />
      <div className="part-prompt-note-actions">
        <button
          type="button" className="chip" disabled={disabled || empty} title="Puts the note in the message box below. It is not sent until you send it."
          onClick={() => {
            if (putInBox(full)) { onChange(''); setSaid('Now in the message box. Not sent yet.'); } else setSaid('The message box is in use, so the note stays here. Copy it instead.');
          }}
        >
          Put in message box
        </button>
        <button
          type="button" className="chip" disabled={disabled || empty}
          onClick={() => { void (navigator.clipboard?.writeText(full) ?? Promise.reject(new Error())).then(() => setSaid('Copied. The note stays here.'), () => setSaid('Could not copy. Select the note and copy it by hand.')); }}
        >
          Copy
        </button>
        {kept && <button type="button" className="chip" onClick={() => onChange('')}>Discard</button>}
        <span className="part-prompt-note-said" role="status">{said}</span>
      </div>
    </div>
  );
}

/**
 * Something the agent needs from the owner. An approval's button decides with one click. Questions are a small form:
 * options to pick, a text box each, and Send.
 */
function PromptView({ part, messageId, agentName }: { part: PromptPart; messageId: string; agentName: string }) {
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noted = useSyncExternalStore(notes.subscribe, notes.get, notes.get);
  const noteOf = (question: PromptQuestion) => noted[noteKey(part, question)] ?? '';
  const Icon = part.kind === 'approval' ? ShieldQuestion : part.kind === 'secret' ? KeyRound : MessageCircleQuestion;
  const repeatsTitle = part.questions.length === 1 && part.questions[0]!.question === part.title;

  /** Sends the answers. Null dismisses, and then nothing picked or typed is sent. */
  const submit = async (answers: Record<string, PromptAnswer> | null) => {
    setBusy(true);
    setError(null);
    try {
      await api.answerPrompt(messageId, part.id, answers);
      // What was sent is not kept: a secret least of all. A dismissal drops what was typed, notes too.
      setTexts({});
      setPicked({});
      if (!answers) for (const question of part.questions) notes.set(noteKey(part, question), '');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'That did not work.');
    } finally {
      setBusy(false);
    }
  };

  // A dismissed question stays as a card that can only be read. It shows none of what was picked or typed and not sent.
  const dismissed = showsDismissedCard(part);
  if (part.state !== 'open' && !dismissed) {
    const answered = part.state === 'answered';
    const denied = answered && part.kind === 'approval' && part.questions[0]?.options.find((option) => part.answers?.[part.questions[0]!.id]?.options.includes(option.id))?.tone === 'danger';
    const line = (
      <div className={`part-prompt settled${denied ? ' denied' : ''}`}>
        <Icon size={14} />
        <span className="part-prompt-title">{part.title}</span>
        <span className={`part-prompt-answer${answered ? '' : ' none'}`}>{answerSummary(part)}</span>
      </div>
    );
    // Typed and not sent: a note, or an answer to a question that closed first (it expired, or was answered elsewhere).
    const left = part.kind !== 'question' || part.state === 'dismissed' ? [] : part.questions.filter((question) => !question.secret && (noteOf(question) || (!busy && texts[question.id])));
    if (!left.length) return line;
    return (
      <>
        {line}
        {left.map((question) => (
          noteOf(question)
            ? <NoteBox key={question.id} kept about={question} text={noteOf(question)} onChange={(value) => notes.set(noteKey(part, question), value)} />
            : <NoteBox key={question.id} kept about={question} text={texts[question.id] ?? ''} onChange={(value) => setTexts((current) => ({ ...current, [question.id]: value }))} />
        ))}
      </>
    );
  }

  const only = part.questions.length === 1 ? part.questions[0]! : null;
  // An approval's button decides at once. A question is answered with Send, so what was picked can be added to first.
  const oneClick = (part.kind === 'approval' || isHeldNotice(part)) && only && only.options.length > 0 && !only.multiple;
  const off = busy || dismissed;
  const answers = promptAnswers(part, picked, texts);
  const text = (id: string) => typedText(texts, id);
  const typed = (id: string) => (dismissed ? '' : texts[id] ?? '');
  const type = (id: string, value: string) => setTexts((current) => ({ ...current, [id]: value }));

  return (
    <section className={`part-prompt ${dismissed ? 'dismissed' : 'open'} ${part.kind}`} aria-label={part.kind === 'approval' ? `${agentName} asks for approval` : dismissed ? `${agentName} asked: dismissed` : `${agentName} asks`}>
      <header>
        <Icon size={16} />
        <h3>{part.title}</h3>
        {dismissed && <span className="part-prompt-state"><X size={12} /> Dismissed</span>}
      </header>
      {part.detail && <Markdown text={part.detail} />}
      {part.code && <pre className="part-prompt-code"><code>{part.code}</code></pre>}

      {oneClick ? (
        <div className="part-prompt-question">
          {!repeatsTitle && <p className="part-prompt-q">{only.question}</p>}
          {/* The note goes with the button pressed. */}
          {only.text && (
            <input
              type="text" className="part-prompt-input" value={texts[only.id] ?? ''} placeholder={only.placeholder ?? 'Add a note (optional)'} disabled={busy}
              onChange={(event) => type(only.id, event.target.value)}
            />
          )}
          <div className="part-prompt-options">
            {only.options.map((option) => (
              <button
                key={option.id} type="button" disabled={busy} title={option.description}
                className={`button${option.tone === 'primary' ? ' primary' : option.tone === 'danger' ? ' danger' : ''}`}
                onClick={() => void submit({ [only.id]: { options: [option.id], ...(text(only.id) ? { text: text(only.id) } : {}) } })}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <form className="part-prompt-form" onSubmit={(event) => { event.preventDefault(); if (answers && !off) void submit(answers); }}>
          {part.questions.map((question) => (
            <fieldset key={question.id} className="part-prompt-question" aria-label={question.question}>
              {!(repeatsTitle && part.questions.length === 1) && (
                <legend className="part-prompt-q">{question.question}{question.optional && <span className="meta"> (optional)</span>}</legend>
              )}
              {question.options.length > 0 && (
                <div className="part-prompt-options" role={question.multiple ? 'group' : 'radiogroup'} aria-label={question.question}>
                  {question.options.map((option) => {
                    const on = !dismissed && (picked[question.id]?.includes(option.id) ?? false);
                    return (
                      <button
                        key={option.id} type="button" disabled={off} title={option.description}
                        role={question.multiple ? 'checkbox' : 'radio'} aria-checked={on}
                        className={`choice${on ? ' on' : ''}`} onClick={() => setPicked((current) => togglePick(current, question, option.id))}
                      >
                        {question.multiple && <span className="tick">{on && <Check size={11} />}</span>}
                        {option.label}
                      </button>
                    );
                  })}
                </div>
              )}
              {question.text && question.secret && !dismissed && (
                <SecretInput value={texts[question.id] ?? ''} placeholder={question.placeholder} disabled={busy} autoFocus={part.kind === 'secret'} onChange={(value) => type(question.id, value)} />
              )}
              {takesNote(part, question) && <NoteBox about={question} text={dismissed ? '' : noteOf(question)} disabled={off} onChange={(value) => notes.set(noteKey(part, question), value)} />}
              {takesText(part, question) && !question.secret && (
                question.options.length
                  ? <input type="text" className="part-prompt-input" aria-label={`Your own words: ${question.question}`} value={typed(question.id)} placeholder={question.placeholder ?? 'Add details, or another answer'} disabled={off} onChange={(event) => type(question.id, event.target.value)} />
                  : <textarea className="part-prompt-input" rows={2} aria-label={`Your answer: ${question.question}`} value={typed(question.id)} placeholder={question.placeholder ?? 'Type your answer'} disabled={off} onChange={(event) => type(question.id, event.target.value)} />
              )}
            </fieldset>
          ))}
          <div className="part-prompt-actions">
            <button type="submit" className="button primary" disabled={off || !answers}>{part.kind === 'secret' ? 'Save' : 'Send'}</button>
            {part.kind === 'secret' && <span className="meta">Saved in Kansei on your Mac. It never appears in the chat.</span>}
          </div>
        </form>
      )}
      {!dismissed && (
        <div className="part-prompt-footer">
          {error && <span className="error-text">{error}</span>}
          <button type="button" className="chip" disabled={busy} title="Close this without answering. Nothing picked or typed here is sent." onClick={() => void submit(null)}><X size={12} /> Dismiss</button>
        </div>
      )}
    </section>
  );
}

function PartView({ part, message, agentName, onMediaLoad }: { part: PlacedPart; message: Message; agentName: string; onMediaLoad(): void }) {
  switch (part.type) {
    case 'prompt': return <PromptView part={part} messageId={message.id} agentName={agentName} />;
    case 'card': return <CardView part={part} onLoad={onMediaLoad} />;
    case 'code': return <CodeView part={part} />;
    case 'media': return <MediaView part={part} onLoad={onMediaLoad} />;
  }
}

/** An agent's reply: its text, with each part where the agent added it. */
export function ReplyBody({ message, agentName, onMediaLoad }: { message: Message; agentName: string; onMediaLoad(): void }) {
  const { text, parts } = message;
  const streaming = message.status === 'streaming';
  if (!parts.length) return text ? <Markdown text={text} streaming={streaming} /> : null;
  const pieces: ReactNode[] = [];
  let from = 0;
  const flush = (to: number) => {
    const segment = text.slice(from, to);
    if (segment.trim()) pieces.push(<Markdown key={`text-${from}`} text={segment} streaming={streaming} />);
    from = Math.max(from, to);
  };
  for (const part of parts) {
    flush(Math.min(Math.max(part.at, from), text.length));
    pieces.push(<PartView key={part.id} part={part} message={message} agentName={agentName} onMediaLoad={onMediaLoad} />);
  }
  flush(text.length);
  return <>{pieces}</>;
}

/** Whether a reply is waiting for the owner. */
export const hasOpenPrompt = (message: Message) => message.parts.some((part) => part.type === 'prompt' && part.state === 'open');
