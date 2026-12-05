import { AlertCircle, ArrowDown, ArrowUp, ChevronDown, ChevronUp, Clock, Crown, FileText, FileX, GitCommitHorizontal, KeyboardOff, LoaderCircle, Paperclip, Pencil, Redo2, Reply, RotateCcw, Search, Square, TextQuote, X } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { CONTEXT_FULL, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE, api, canEditQueued, canResend, FOLLOW_UP_FAILED, canSendNow, contextFill, formatSize, isImage, timeAgo, type Attachment, type Message, type PublicAgent, type Quote } from './api.ts';
import { listEdit, listMarkdown } from '../list-typing.ts';
import { holdWindow, landAnchor, newestRedraws, readerActs, showEarlier, showMessage, windowStart, type Anchor, type ReaderAction, type Reading } from './chat-window.ts';
import { MapPreview, marksOf, type Mark } from './MapPreview.tsx';
import * as outbox from './outbox.ts';
import type { Outgoing } from './outbox.ts';
import { Markdown, MessageIdContext } from './Markdown.tsx';
import { ImagePreview, ImagePreviewContext } from './ImagePreview.tsx';
import { HeldUrls, galleryFor, pendingGallery, pictureClicks, previewsOnClick, type Gallery } from './image-gallery.ts';
import { CopyButton, MessageBoxContext, ReplyBody } from './Parts.tsx';
import { BrailleSpinner } from './BrailleSpinner.tsx';
import { SessionRing, sessionReading } from './SessionDialog.tsx';
import { softKeyboardOpen, touchFirst } from './viewport.ts';

const SUGGESTIONS = ['Add a clock with today\'s date to the workspace', 'Build a to-do list that saves my items', 'What can you see in the workspace right now?'];

/** When a message was sent; the full date and time on hover. */
function SentAt({ iso }: { iso: string }) {
  return <time className="meta" dateTime={iso} title={new Date(iso).toLocaleString()}>{timeAgo(iso)}</time>;
}

function RetryButton({ onRetry }: { onRetry(): void }) {
  return <button type="button" className="chip retry" onClick={onRetry}><RotateCcw size={13} /> Retry</button>;
}

/** What the agent did during a turn: the step it is on while it works, then a list to open. */
export function ActivityList({ message }: { message: Message }) {
  const { activity } = message;
  if (!activity.length) return null;
  const last = activity[activity.length - 1]!;
  const line = (item: (typeof activity)[number]) => <>{item.label}{item.detail && <> <code>{item.detail}</code></>}</>;
  if (message.status === 'streaming') {
    return (
      <div className="activity live">
        <BrailleSpinner />
        <span className="activity-body">{line(last)}{activity.length > 1 && <span className="count"> · step {activity.length}</span>}</span>
      </div>
    );
  }
  return (
    <details className="activity">
      <summary>{activity.length === 1 ? line(last) : `${activity.length} steps`}</summary>
      {activity.length > 1 && <ol>{activity.map((item, index) => <li key={index}>{line(item)}</li>)}</ol>}
    </details>
  );
}

/** Who wrote a message, as a reply to it is labelled. */
function authorOf(quote: Pick<Quote, 'role' | 'fromAgentId'>, agent: PublicAgent, agents: PublicAgent[]): string {
  if (quote.role === 'agent') return agent.name;
  if (quote.role === 'peer') return agents.find((other) => other.id === quote.fromAgentId)?.name ?? 'Another agent';
  return 'You';
}

/** The text selected inside `root`, if the selection lies wholly within it. */
function selectionIn(root: HTMLElement | null): string {
  const selection = window.getSelection();
  if (!root || !selection || selection.isCollapsed || !selection.rangeCount) return '';
  const range = selection.getRangeAt(0);
  return root.contains(range.startContainer) && root.contains(range.endContainer) ? selection.toString().trim() : '';
}

/**
 * Starts a reply to a message. A passage selected in the message is quoted on its own; otherwise the whole message is.
 * The selection is read on pointer down, before the click can clear it.
 */
function ReplyButton({ root, label, icon, onReply }: { root: React.RefObject<HTMLDivElement | null>; label: string; icon: React.ReactNode; onReply(selected: string): void }) {
  const selected = useRef('');
  return (
    <button
      type="button" className="icon-button" title={label} aria-label={label}
      onPointerDown={() => { selected.current = selectionIn(root.current); }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => { onReply(selected.current || selectionIn(root.current)); selected.current = ''; }}
    >
      {icon}
    </button>
  );
}

/** What the composer says it is replying to. */
function composerQuoteLabel(quote: Quote, author: string): string {
  if (quote.role === 'user') return quote.excerpt ? 'Quoting part of your message' : 'Quoting your message';
  return quote.excerpt ? `Replying to part of ${author}'s ${quote.role === 'agent' ? 'reply' : 'message'}` : `Replying to ${author}`;
}

/** The earlier message a message replies to. Clicking it scrolls back to that message. */
function QuoteView({ quote, author, onJump }: { quote: Quote; author: string; onJump(id: string): void }) {
  return (
    <button type="button" className="quote" onClick={() => onJump(quote.id)} title="Show the message this replies to">
      <span className="who"><Reply size={12} /> {author}</span>
      <span className="text">{quote.text}</span>
    </button>
  );
}

/** Scrolls a short way smoothly; a long smooth scroll is slow, so a far jump is made at once. */
const glide = (element: HTMLElement, distance: number): ScrollBehavior => (distance > element.clientHeight * 2 ? 'instant' : 'smooth');

/** How long a finger must rest on the outline before it scrubs, so a stray tap or swipe never moves the chat. */
const HOLD_MS = 250;
/** How far a resting finger may drift before the hold counts as a swipe and is dropped. */
const HOLD_SLOP = 10;

/**
 * An outline of the chat down its left edge: a line for each of the owner's messages. Hovering one previews when the
 * message was sent, the message and the reply to it; clicking scrolls there. The line for the part of the chat in view is drawn longer.
 * On a touch screen the lines are too small to tap one by one, and the strip sits where a thumb lands by accident,
 * so a tap does nothing: hold a finger still on the outline for a moment until it opens, then drag, and the chat
 * follows the message under it.
 */
const MessageMap = memo(function MessageMap(props: { marks: Mark[]; current: string | null; agentName: string; onJump(id: string): void; onScrub(id: string): void }) {
  const { marks, current, agentName } = props;
  const [hover, setHover] = useState<{ mark: Mark; top: number } | null>(null);
  /** A finger is resting on the outline, waiting for the hold to finish. */
  const [holding, setHolding] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  /** The message the finger is on while scrubbing. */
  const under = useRef<string | null>(null);
  /** The pending hold: where the finger came down, where it is now, and the timer that starts the scrub. */
  const hold = useRef<{ timer: number; x: number; y: number; lastY: number } | null>(null);
  /** The last press came from a finger or pen, whose clicks on a line are ignored. */
  const touched = useRef(false);
  const show = (mark: Mark, element: HTMLElement) => setHover({ mark, top: element.offsetTop + element.offsetHeight / 2 });
  /** Previews and scrolls to the line nearest the finger. */
  const scrubTo = (nav: HTMLElement, y: number) => {
    const lines = Array.from(nav.querySelectorAll<HTMLElement>('.mark'));
    let nearest = 0;
    let gap = Infinity;
    lines.forEach((line, index) => {
      const box = line.getBoundingClientRect();
      const distance = Math.abs(box.top + box.height / 2 - y);
      if (distance < gap) { gap = distance; nearest = index; }
    });
    const mark = marks[nearest];
    if (!mark || !lines[nearest]) return;
    show(mark, lines[nearest]!);
    if (under.current !== mark.id) { under.current = mark.id; props.onScrub(mark.id); }
  };
  const dropHold = () => {
    if (hold.current) window.clearTimeout(hold.current.timer);
    hold.current = null;
    setHolding(false);
  };
  useEffect(() => () => { if (hold.current) window.clearTimeout(hold.current.timer); }, []);
  const endScrub = () => {
    dropHold();
    if (!scrubbing) return;
    setScrubbing(false);
    setHover(null);
    // Pointer up and the loss of capture both end a scrub; only the first jumps.
    if (under.current) props.onJump(under.current);
    under.current = null;
  };
  return (
    <nav
      className={`message-map${holding ? ' holding' : ''}${scrubbing ? ' scrubbing' : ''}`} aria-label="Your messages"
      style={{ '--hold': `${HOLD_MS}ms` } as React.CSSProperties}
      onMouseLeave={() => { if (!scrubbing) setHover(null); }}
      onPointerDown={(event) => {
        touched.current = event.pointerType !== 'mouse';
        if (!touched.current) return;
        event.preventDefault();
        const nav = event.currentTarget;
        nav.setPointerCapture(event.pointerId);
        under.current = null;
        dropHold();
        const timer = window.setTimeout(() => {
          const y = hold.current?.lastY ?? event.clientY;
          hold.current = null;
          setHolding(false);
          setScrubbing(true);
          navigator.vibrate?.(10);
          scrubTo(nav, y);
        }, HOLD_MS);
        hold.current = { timer, x: event.clientX, y: event.clientY, lastY: event.clientY };
        setHolding(true);
      }}
      onPointerMove={(event) => {
        if (scrubbing) { scrubTo(event.currentTarget, event.clientY); return; }
        const pending = hold.current;
        if (!pending) return;
        pending.lastY = event.clientY;
        if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) > HOLD_SLOP) dropHold();
      }}
      onPointerUp={endScrub} onPointerCancel={endScrub} onLostPointerCapture={endScrub}
    >
      {marks.map((mark) => (
        <button
          key={mark.id} type="button" className={`mark${mark.id === current ? ' current' : ''}${scrubbing && mark.id === hover?.mark.id ? ' touched' : ''}`} aria-label={`Go to your message: ${mark.text.slice(0, 80)}`}
          aria-current={mark.id === current ? 'location' : undefined}
          onMouseEnter={(event) => show(mark, event.currentTarget)} onFocus={(event) => show(mark, event.currentTarget)} onBlur={() => setHover(null)}
          onClick={(event) => { if (touched.current && event.detail !== 0) return; setHover(null); props.onJump(mark.id); }}
        />
      ))}
      {hover && <MapPreview mark={hover.mark} agentName={agentName} top={hover.top} />}
    </nav>
  );
});

/** A file being attached to the message in the composer. It uploads straight away and is sent by id. */
interface Pending { key: string; name: string; size: number; preview: string | null; attachment: Attachment | null }
let pendingKey = 0;
/** Numbers the messages sent from this page, so a failed one is told apart from the others (`outbox.ts`). */
let outgoingKey = 0;

/** The files sent with a message: images as thumbnails, everything else as a download. */
function AttachmentList({ attachments, onLoad }: { attachments: Attachment[]; onLoad(): void }) {
  return (
    <div className="attachments">
      {attachments.map((attachment) => (attachment.removed ? (
        <span key={attachment.id} className="attachment-file removed" title="This file was removed to save space">
          <FileX size={15} /><span className="name">{attachment.name}</span><span className="meta">Removed</span>
        </span>
      ) : isImage(attachment) ? (
        <a key={attachment.id} className="attachment-image" href={api.attachmentUrl(attachment.id)} target="_blank" rel="noreferrer" title={attachment.name}>
          <img src={api.attachmentUrl(attachment.id)} alt={attachment.name} loading="lazy" onLoad={onLoad} />
        </a>
      ) : (
        <a key={attachment.id} className="attachment-file" href={api.attachmentUrl(attachment.id)} download={attachment.name} title={`Download ${attachment.name}`}>
          <FileText size={15} /><span className="name">{attachment.name}</span><span className="meta">{formatSize(attachment.size)}</span>
        </a>
      )))}
    </div>
  );
}

/** Roughly how many lines a message takes in the chat, counting long lines as wrapped. */
function estimateLines(text: string): number {
  return text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 72)), 0);
}

/** Past this many lines, a message between agents starts collapsed to a short preview. */
const PEER_COLLAPSE_LINES = 10;

/** A message one agent sent another. Long ones (reports, data dumps) start collapsed. */
function PeerText(props: { text: string; color?: string }) {
  const lines = useMemo(() => estimateLines(props.text), [props.text]);
  const long = lines > PEER_COLLAPSE_LINES;
  const [open, setOpen] = useState(false);
  const collapsed = long && !open;
  return (
    <div className={`bubble${long ? ' collapsible' : ''}${collapsed ? ' collapsed' : ''}`} style={props.color ? { borderColor: props.color } : undefined}>
      <div className="bubble-text">{props.text}</div>
      {long && (
        <button type="button" className="expand" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? <><ChevronUp size={13} /> Show less</> : <><ChevronDown size={13} /> Show all</>}
        </button>
      )}
    </div>
  );
}

/**
 * Where a new session began. The agent remembers the chat only from here on: from the handoff notes the old session
 * wrote (shown folded), or from nothing when it started blank.
 */
export function SessionMark({ message, agent }: { message: Message; agent: PublicAgent }) {
  const writing = message.status === 'streaming';
  const failed = message.status === 'error' || message.status === 'stopped';
  return (
    <div className="session-mark" data-message-id={message.id} role="separator" aria-label="New session">
      <div className="session-line">
        {writing
          ? <span className="session-writing"><BrailleSpinner /> {agent.name} is writing handoff notes…</span>
          : <span>New session · <SentAt iso={message.createdAt} /></span>}
      </div>
      {writing && message.text && <div className="session-notes"><Markdown text={message.text} /></div>}
      {!writing && message.text && (
        <details className="session-notes">
          <summary>Handoff notes</summary>
          <Markdown text={message.text} />
        </details>
      )}
      {!writing && !failed && !message.text && <p className="meta">{agent.name} started blank and remembers nothing from before this point.</p>}
      {failed && (
        <p className="meta">
          {message.status === 'stopped' ? 'The handoff notes were stopped.' : `The handoff notes could not be written${message.error ? `: ${message.error}` : '.'}`}
          {' '}{agent.name} was given the last messages of this chat instead.
        </p>
      )}
    </div>
  );
}

/** The name the browser paints search matches under (see `::highlight` in styles.css). */
const SEARCH_MARK = 'kansei-search';

/**
 * Marks every place `query` is written inside `root`, without changing the page, and returns the first one.
 * Words split across Markdown (half of them bold, say) are found by the server but not marked here.
 */
function markWords(root: HTMLElement | null, query: string): Range | null {
  const highlights = typeof CSS !== 'undefined' && 'highlights' in CSS ? CSS.highlights : null;
  highlights?.delete(SEARCH_MARK);
  const needle = query.trim().toLowerCase();
  if (!root || !needle || !highlights || typeof Highlight === 'undefined') return null;
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = (node.nodeValue ?? '').toLowerCase();
    for (let index = text.indexOf(needle); index !== -1; index = text.indexOf(needle, index + needle.length)) {
      const range = new Range();
      range.setStart(node, index);
      range.setEnd(node, index + needle.length);
      ranges.push(range);
    }
  }
  if (ranges.length) highlights.set(SEARCH_MARK, new Highlight(...ranges));
  return ranges[0] ?? null;
}

/**
 * What a message row can ask the chat to do. One object for the whole chat that keeps its identity and always holds
 * the chat's latest functions, so a row is drawn again only when its own message changes, not each time the chat is
 * (a resize, a keystroke in the message box, a reply streaming in below). Rows call these when clicked, never keep them.
 */
interface RowActions {
  retry(message: Message): void;
  resend(message: Message): void;
  cancel(message: Message): void;
  edit(message: Message): void;
  sendNow(message: Message): void;
  reply(message: Message, selected: string): void;
  jump(id: string, block?: ScrollLogicalPosition, mark?: boolean): void;
  showCommit(hash: string): void;
  mediaLoad(): void;
}

const MessageRow = memo(function MessageRow(props: {
  message: Message; agent: PublicAgent; agents: PublicAgent[]; leadAgentId: string | null; actions: RowActions;
  /** This message failed and can be run again. */
  retryable: boolean;
  /** This message of the owner's was not delivered and can be sent again. */
  resendable: boolean;
  /** This message still waits for the agent, which has not picked it up, and can be taken back. */
  cancellable: boolean;
  /** Set when taking the message back loses it: what the row asks before it does. */
  cancelQuestion?: string;
  /** One of the owner's own waiting messages, which can go back into the message box to change and send again. */
  editable: boolean;
  /** This message is queued behind the agent's running turn and the turn can take it now. */
  sendNow: boolean;
}) {
  const { message, agent, actions } = props;
  const root = useRef<HTMLDivElement>(null);
  /** Asking whether to take the message back (`cancelQuestion`), in place of its footer. */
  const [confirming, setConfirming] = useState(false);
  const onRetry = props.retryable ? () => actions.retry(message) : undefined;
  const onResend = props.resendable ? () => actions.resend(message) : undefined;
  const onCancel = props.cancellable ? () => actions.cancel(message) : undefined;
  const onEdit = props.editable ? () => actions.edit(message) : undefined;
  const onSendNow = props.sendNow ? () => actions.sendNow(message) : undefined;
  const onReply = (selected: string) => actions.reply(message, selected);
  const onMediaLoad = () => actions.mediaLoad();
  const quote = message.quote && <QuoteView quote={message.quote} author={authorOf(message.quote, agent, props.agents)} onJump={(id) => actions.jump(id)} />;
  if (message.role !== 'agent') {
    const from = message.role === 'peer' ? props.agents.find((other) => other.id === message.fromAgentId) : null;
    return (
      <MessageIdContext.Provider value={message.id}>
      <div className={`message outgoing${message.role === 'peer' ? ' peer' : ''}${message.status === 'queued' ? ' queued' : ''}`} ref={root} data-message-id={message.id}>
        {message.role === 'peer' && (
          <div className="from">
            {from && from.id === props.leadAgentId
              ? <><Crown size={11} /> {from.name} asked {agent.name}</>
              : <>{from?.name ?? 'Another agent'} wrote to {agent.name}</>}
          </div>
        )}
        {quote}
        {message.attachments.length > 0 && <AttachmentList attachments={message.attachments} onLoad={onMediaLoad} />}
        {message.text && (message.role === 'peer'
          ? <PeerText text={message.text} color={from?.color} />
          : <div className="bubble rich"><Markdown text={message.text} /></div>)}
        {message.status === 'waiting' && <div className="meta">Waiting for {agent.name} to check in</div>}
        {message.activity.map((step, index) => <div className="meta" key={index}>{step.label}{step.detail ? ` (${step.detail})` : ''}</div>)}
        {message.error && <div className="meta error-text">{message.error}</div>}
        {onRetry && <RetryButton onRetry={onRetry} />}
        {onResend && <button type="button" className="chip retry" onClick={onResend}><RotateCcw size={13} /> Resend</button>}
        {confirming && onCancel && props.cancelQuestion ? (
          <div className="queued-confirm" role="alertdialog" aria-label={props.cancelQuestion} onKeyDown={(event) => { if (event.key === 'Escape') setConfirming(false); }}>
            <span>{props.cancelQuestion}</span>
            <button type="button" className="button small" autoFocus onClick={() => setConfirming(false)}>Keep</button>
            <button type="button" className="button small danger" onClick={() => { setConfirming(false); onCancel(); }}>Remove</button>
          </div>
        ) : <div className="message-footer">
          {/* Handed to the agent's running turn: it says so until the agent has read it. */}
          {message.status === 'unread' && <span className="meta queued-note" role="status" title={`${agent.name} will read this at its next step`}><Redo2 size={12} /> Waiting to be read</span>}
          {message.text && <ReplyButton root={root} label="Quote this message" icon={<TextQuote size={14} />} onReply={onReply} />}
          {message.text && <CopyButton text={message.text} label="Copy message" />}
          {/* What can still be done with a message the agent has not picked up, beside the time so nothing in the chat moves when it does. */}
          {onSendNow && (
            <button type="button" className="queued-action send-now" title={`Queued until ${agent.name} is free. Send it into what ${agent.name} is doing now`} onClick={onSendNow}>
              <ArrowUp size={13} /> Send now
            </button>
          )}
          {message.status === 'queued' && !onSendNow && <span className="meta queued-note" role="status" title={`Waiting until ${agent.name} is free`}><Clock size={12} /> Queued</span>}
          {onEdit && <button type="button" className="icon-button queued-action" title="Edit this message" aria-label="Edit this message" onClick={onEdit}><Pencil size={14} /></button>}
          {onCancel && <button type="button" className="icon-button queued-action" title="Cancel this message" aria-label="Cancel this message" onClick={() => (props.cancelQuestion ? setConfirming(true) : onCancel())}><X size={14} /></button>}
          <SentAt iso={message.createdAt} />
        </div>}
      </div>
      </MessageIdContext.Provider>
    );
  }
  const streaming = message.status === 'streaming';
  return (
    <MessageIdContext.Provider value={message.id}>
    <div className="message incoming" ref={root} data-message-id={message.id}>
      {quote}
      {!streaming && <ActivityList message={message} />}
      <ReplyBody message={message} agentName={agent.name} onMediaLoad={onMediaLoad} />
      {/* While the agent works, the step it is on sits under what it has written so far, at the bottom of the chat. */}
      {streaming && <ActivityList message={message} />}
      {streaming && !message.text && !message.activity.length && !message.parts.length && <div className="thinking"><span /><span /><span /></div>}
      {message.status === 'error' && (
        <div className="notice error" role="alert">
          <AlertCircle size={14} /><span>{message.error ?? 'Something went wrong.'}</span>
          {onRetry && <RetryButton onRetry={onRetry} />}
        </div>
      )}
      {message.status === 'stopped' && <div className="meta">Stopped</div>}
      {!streaming && (
        <div className="reply-footer">
          {message.commit && (
            <button type="button" className="chip" onClick={() => actions.showCommit(message.commit!)} title="Show this version in the workspace history">
              <GitCommitHorizontal size={13} /> Workspace updated
            </button>
          )}
          <SentAt iso={message.createdAt} />
          {message.text && <CopyButton text={message.text} label="Copy reply" />}
          {message.text && <ReplyButton root={root} label="Reply to this" icon={<Reply size={14} />} onReply={onReply} />}
        </div>
      )}
    </div>
    </MessageIdContext.Provider>
  );
});

function ExternalSetup({ agent }: { agent: PublicAgent }) {
  // Kansei tells the address only to its owner: on the Mac it runs on, and on paired devices.
  if (!agent.mcpUrl) {
    return (
      <div className="setup">
        <p><strong>{agent.name} connects from its own app.</strong> Its address works like a password, so it is not shown here. To copy it, open this chat on the Mac Kansei runs on, or in the Kansei app on a paired device.</p>
        <p>Messages you send here wait until {agent.name} checks in. Ask it to “read my Kansei inbox” to collect them.</p>
      </div>
    );
  }
  return (
    <div className="setup">
      <p><strong>{agent.name} connects from its own app.</strong> Add this address as a custom MCP connector (Streamable HTTP) in {agent.name}:</p>
      <div className="copy-row"><code>{agent.mcpUrl}</code><CopyButton text={agent.mcpUrl} label="Copy address" /></div>
      <p>Messages you send here wait until {agent.name} checks in. Ask it to “read my Kansei inbox” to collect them. Treat the address like a password: it gives access to your workspace.</p>
    </div>
  );
}

export function Chat(props: {
  fontSize: number;
  agent: PublicAgent | null; isLead: boolean; leadAgent: PublicAgent | null; agents: PublicAgent[]; messages: Message[] | undefined;
  /** The chat has older messages that are not loaded. */
  more: boolean;
  /** Loads the page of messages before the one with this `seq`. */
  onLoadEarlier(agentId: string, before: number): Promise<void>;
  /** Loads the chat from the message with this `seq` on. */
  onLoadSince(agentId: string, seq: number): Promise<void>;
  /** Goes up each time the owner asks to search this chat. */
  searchRequests: number;
  onConnect(): void; onShowCommit(hash: string): void; onSession(agent: PublicAgent): void;
}) {
  const { agent, messages } = props;
  /**
   * Each chat's message box: its text, the earlier message it replies to, its files, the messages waiting above it and
   * why the one back in it was not sent (`outbox.ts`). Every change goes through `composer.change`, which starts from
   * the boxes as they are then, so an upload or a send that ends late never writes back an older copy.
   */
  const [composer] = useState(() => new outbox.Boxes<Pending>());
  const boxes = useSyncExternalStore(composer.subscribe, composer.get);
  /** Puts a note typed in a question card into this chat's message box, if that is empty. It is not sent. */
  const boxOf = agent?.id ?? null;
  const putInBox = useCallback((text: string) => {
    const next = boxOf ? outbox.note(composer.box(boxOf), text) : null;
    if (boxOf && next) composer.change(boxOf, () => next);
    return next !== null;
  }, [composer, boxOf]);
  /** Files removed from the composer while still uploading, so the finished upload can be taken back. */
  const cancelled = useRef(new Set<string>());
  const [dropping, setDropping] = useState(false);
  /** The pictures shown large over the chat, if any. */
  const [gallery, setGallery] = useState<Gallery | null>(null);
  /** Opening or closing a preview ends any click on a picture link still waiting for the server (LatestClick). */
  const showGallery = useCallback((next: Gallery | null) => { pictureClicks.end(); setGallery(next); }, []);
  // Switching chats or leaving the chat closes the preview and ends a waiting click.
  useEffect(() => showGallery(null), [agent?.id, showGallery]);
  useEffect(() => () => pictureClicks.end(), []);
  /** The message box's object URLs, kept while the preview shows them (HeldUrls). */
  const [heldUrls] = useState(() => new HeldUrls());
  useEffect(() => heldUrls.show(gallery), [gallery, heldUrls]);
  useEffect(() => () => heldUrls.dispose(), [heldUrls]);
  const endPictureClick = () => pictureClicks.end();
  const [error, setError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  /** Where the caret goes once a bullet typed in the message box is drawn (see `list-typing.ts`). */
  const caretAfter = useRef<number | null>(null);
  const pinned = useRef(true);
  /** False once the owner scrolls up from the newest message: shows the button that goes back down. */
  const [atBottom, setAtBottom] = useState(true);
  /** The owner's message whose part of the chat is in view, marked in the outline. */
  const [current, setCurrent] = useState<string | null>(null);
  const agentId = agent?.id ?? null;
  const draft = agentId ? boxes[agentId]?.draft ?? '' : '';
  const marks = useMemo(() => marksOf(messages ?? []), [messages]);
  /**
   * Which of the loaded messages are drawn (see chat-window.ts): a long chat draws its newest messages, and more as the
   * owner asks. Kept with the chat it is for, so opening another chat starts from its newest messages.
   */
  const [chatWindow, setChatWindow] = useState<{ agentId: string | null; from: number | null }>({ agentId: null, from: null });
  const from = chatWindow.agentId === agentId ? chatWindow.from : null;
  const setFrom = (next: number | null) => setChatWindow({ agentId, from: next });
  const start = messages ? windowStart(messages, from) : 0;
  const shown = useMemo(() => messages?.slice(start), [messages, start]);
  const firstShown = shown?.[0]?.id ?? null;
  const newest = messages?.[messages.length - 1]?.id ?? null;
  const lastNewest = useRef(newest);
  /** A jump to a message that was not drawn: made once the window has been opened up to it. */
  const pendingJump = useRef<{ id: string; block: ScrollLogicalPosition; mark: boolean } | null>(null);
  /** What the message rows can do (see `RowActions`): the same object throughout, given the latest functions each time. */
  const [actions] = useState(() => ({}) as RowActions);
  /** The outline's jumps, kept the same so the outline is drawn again only when it changes. */
  const [mapJumps] = useState(() => ({ jump: (id: string) => actions.jump(id, 'start'), scrub: (id: string) => actions.jump(id, 'start', false) }));
  /**
   * While earlier messages are on their way: the message the owner reads and where, kept up to date with what they do
   * meanwhile, to put it back once the messages are drawn above it (see `Anchor`).
   */
  const anchor = useRef<Anchor | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  /** The chat's search bar: what is typed, the matches the server found for it (oldest first), and the one shown. */
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<{ query: string; matches: { id: string; seq: number }[] } | null>(null);
  const [at, setAt] = useState(0);
  const searchInput = useRef<HTMLInputElement>(null);
  /** Agents whose "session is full" note the owner closed. */
  const [hushed, setHushed] = useState<Record<string, boolean>>({});

  /** Notes whether the list is at the bottom, and which of the owner's messages is the latest one at or above the top of the view. */
  const followScroll = () => {
    const element = scroller.current;
    if (!element) return;
    const bottom = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
    pinned.current = bottom;
    setAtBottom(bottom);
    // Scrolled up from the newest messages: hold the window where it is, so new messages do not move what is read.
    if (!bottom && messages && from === null) setFrom(holdWindow(messages, null));
    const line = element.getBoundingClientRect().top + 48;
    const rows = new Map<string, HTMLElement>();
    for (const row of element.querySelectorAll<HTMLElement>('[data-message-id]')) rows.set(row.dataset.messageId!, row);
    let seen: string | null = marks[0]?.id ?? null;
    for (const mark of marks) {
      const row = rows.get(mark.id);
      // Not drawn: above the window, so above the view.
      if (!row) { seen = mark.id; continue; }
      if (row.getBoundingClientRect().top > line) break;
      seen = mark.id;
    }
    setCurrent(bottom ? marks[marks.length - 1]?.id ?? null : seen);
  };

  // Stay at the bottom while a reply streams, unless the owner scrolled up to read.
  /** How far a message's row is from the top of the chat's view; null when it is not drawn. */
  const rowOffset = (id: string) => {
    const element = scroller.current;
    const row = element?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
    return element && row ? row.getBoundingClientRect().top - element.getBoundingClientRect().top : null;
  };
  /** The message the owner reads: the first row with any of it in view. */
  const readingNow = (): Reading | null => {
    const element = scroller.current;
    if (!element) return null;
    const view = element.getBoundingClientRect().top;
    for (const row of element.querySelectorAll<HTMLElement>('[data-message-id]')) {
      const box = row.getBoundingClientRect();
      if (box.bottom > view) return { id: row.dataset.messageId!, offset: box.top - view };
    }
    return null;
  };
  /** Tells a pending anchor what the owner did (`readerActs`). */
  const tellAnchor = (action: ReaderAction) => { if (anchor.current) anchor.current = readerActs(anchor.current, action); };
  /** The owner goes to the end of the chat: going to the newest message, or sending (retrying, resending) one. */
  const goToEnd = (kind: 'newest' | 'send') => { pinned.current = true; tellAnchor({ kind }); };
  const stayPinned = () => {
    const element = scroller.current;
    if (element && pinned.current) element.scrollTop = element.scrollHeight;
  };
  useLayoutEffect(() => {
    const element = scroller.current;
    const held = anchor.current;
    const arrived = newest !== lastNewest.current;
    lastNewest.current = newest;
    // Earlier messages were drawn above: put the message the owner reads back where it was. By that message alone,
    // not by how much taller the list grew, which also counts anything that arrived below meanwhile.
    const landed = element && held ? landAnchor(held, { agentId, firstShown, firstLoaded: messages?.[0]?.id ?? null }, element.scrollTop, rowOffset(held.id)) : null;
    if (element && landed?.done) {
      if (landed.scrollTop !== null) element.scrollTop = landed.scrollTop;
      anchor.current = null;
    } else if (!held) {
      // A new message at the end while the owner is there: draw only the newest messages again.
      if (arrived && pinned.current && !held && from !== null) setFrom(null);
      stayPinned();
    }
    followScroll();
  }, [messages, props.fontSize, firstShown]);
  // A jump to a message that was not drawn, now that it is.
  useLayoutEffect(() => {
    const jump = pendingJump.current;
    if (!jump || !scroller.current?.querySelector(`[data-message-id="${CSS.escape(jump.id)}"]`)) return;
    pendingJump.current = null;
    jumpTo(jump.id, jump.block, jump.mark);
  }, [firstShown]);
  useLayoutEffect(() => {
    pinned.current = true;
    setAtBottom(true);
    const element = scroller.current;
    if (element) element.scrollTop = element.scrollHeight;
    setError(null);
    // On a touch screen this would raise the keyboard over the chat that was just opened.
    if (!touchFirst()) input.current?.focus();
  }, [agentId]);
  // The list changes height when the keyboard opens or the message box grows: keep the newest message in view.
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const observer = new ResizeObserver(stayPinned);
    observer.observe(element);
    return () => observer.disconnect();
  }, [agentId]);
  // The message box grows with its text, up to the stylesheet's max-height.
  useLayoutEffect(() => {
    const element = input.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${element.scrollHeight}px`;
    // Measuring collapses the box for a moment, which lets the list slip down a line. Put it back.
    stayPinned();
  }, [draft, agentId, props.fontSize]);

  /** Scrolls to an earlier message and briefly marks it, drawing the messages down to it first when it is not drawn. */
  function jumpTo(id: string, block: ScrollLogicalPosition = 'center', mark = true) {
    const widened = messages ? showMessage(messages, from, id) : from;
    if (widened !== from) {
      pinned.current = false;
      pendingJump.current = { id, block, mark };
      setFrom(widened);
      return;
    }
    const element = scroller.current;
    const target = element?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
    if (!element || !target) return;
    const distance = Math.abs(target.getBoundingClientRect().top - element.getBoundingClientRect().top);
    // While scrubbing, the chat keeps up with the finger rather than gliding behind it.
    target.scrollIntoView({ behavior: mark ? glide(element, distance) : 'instant', block });
    // Earlier messages on their way keep the owner here, not where they were. (A glide goes on telling as it scrolls.)
    tellAnchor({ kind: 'jump', reading: readingNow() });
    if (!mark) return;
    target.classList.remove('flash');
    void target.offsetWidth;
    target.classList.add('flash');
  }

  // Search. The bar opens when asked, and closes with the chat it searches.
  useEffect(() => {
    if (!props.searchRequests) return;
    setSearching(true);
    requestAnimationFrame(() => { searchInput.current?.focus(); searchInput.current?.select(); });
  }, [props.searchRequests]);
  useEffect(() => { setSearching(false); setQuery(''); setFound(null); setLoadingEarlier(false); tellAnchor({ kind: 'switch' }); pendingJump.current = null; }, [agentId]);
  // The server looks through the whole chat, not only the messages loaded here.
  const wanted = searching ? query.trim() : '';
  useEffect(() => {
    if (!wanted || !agentId) { setFound(null); return; }
    let stale = false;
    const timer = window.setTimeout(() => {
      api.search(agentId, wanted).then(({ matches }) => matches, () => []).then((matches) => {
        if (stale) return;
        setFound({ query: wanted, matches });
        // Newest first: the last match is the one the owner most likely means.
        setAt(matches.length - 1);
      });
    }, 180);
    return () => { stale = true; window.clearTimeout(timer); };
  }, [wanted, agentId]);
  const match = found?.matches[at] ?? null;
  const matchIndex = match && messages ? messages.findIndex((message) => message.id === match.id) : -1;
  const matchLoaded = matchIndex !== -1;
  const matchShown = matchLoaded && matchIndex >= start;
  const { onLoadSince } = props;
  // A match from before the loaded part of the chat: load the chat from there on, then show it.
  useEffect(() => {
    if (!match || matchLoaded || !agentId || !messages) return;
    pinned.current = false;
    void onLoadSince(agentId, match.seq).catch(() => {});
  }, [match?.id, matchLoaded, agentId, messages === undefined, onLoadSince]);
  // A match that is loaded but not drawn: draw the chat from it on.
  useLayoutEffect(() => {
    if (!match || !matchLoaded || matchShown || !messages) return;
    pinned.current = false;
    setFrom(showMessage(messages, from, match.id));
  }, [match?.id, matchLoaded, matchShown]);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!match || !matchShown || !element || !found) { markWords(null, ''); return; }
    pinned.current = false;
    const row = element.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(match.id)}"]`);
    row?.scrollIntoView({ behavior: 'instant', block: 'start' });
    // In a long message, bring the words themselves into view rather than the message's first line.
    const first = markWords(row, found.query);
    const box = first?.getBoundingClientRect();
    if (box && box.height) element.scrollTop += box.top - element.getBoundingClientRect().top - element.clientHeight / 3;
    // Earlier messages on their way keep the owner here, not where they were.
    tellAnchor({ kind: 'jump', reading: readingNow() });
    return () => { markWords(null, ''); };
  }, [match?.id, matchShown, found?.query]);

  useLayoutEffect(() => {
    if (caretAfter.current === null) return;
    input.current?.setSelectionRange(caretAfter.current, caretAfter.current);
    caretAfter.current = null;
  });

  if (!agent) {
    return (
      <section className="chat empty-chat">
        <div className="welcome">
          <h1>Add your first agent</h1>
          <p>Kansei brings your agents into one place. Each gets its own chat here, and they all share the Workspace on the right.</p>
          <button type="button" className="button primary" onClick={props.onConnect}>Add agent</button>
        </div>
      </section>
    );
  }

  const box = boxes[agent.id] ?? outbox.emptyBox;
  const setDraft = (text: string) => composer.change(agent.id, (now) => ({ ...now, draft: text }));
  const quote = box.quote;
  const setQuote = (next: Quote | null) => composer.change(agent.id, (now) => ({ ...now, quote: next }));
  const replyTo = (message: Message, selected: string) => {
    setQuote({ id: message.id, role: message.role, fromAgentId: message.fromAgentId, text: selected || message.text.trim(), excerpt: !!selected });
    window.getSelection()?.removeAllRanges();
    input.current?.focus();
  };
  const files = box.files;
  const uploading = files.some((file) => !file.attachment);
  const setFiles = (id: string, change: (files: Pending[]) => Pending[]) => composer.change(id, (now) => ({ ...now, files: change(now.files) }));

  const attach = (chosen: File[]) => {
    if (!chosen.length) return;
    setError(null);
    const room = MAX_ATTACHMENTS_PER_MESSAGE - files.length;
    if (chosen.length > room) setError(`Attach at most ${MAX_ATTACHMENTS_PER_MESSAGE} files to one message.`);
    const chatId = agent.id;
    for (const file of chosen.slice(0, Math.max(0, room))) {
      if (file.size > MAX_ATTACHMENT_BYTES) { setError(`${file.name} is ${formatSize(file.size)}. The limit is ${formatSize(MAX_ATTACHMENT_BYTES)}.`); continue; }
      const key = `file-${pendingKey += 1}`;
      const preview = isImage(file) ? URL.createObjectURL(file) : null;
      setFiles(chatId, (current) => [...current, { key, name: file.name, size: file.size, preview, attachment: null }]);
      api.upload(chatId, file).then((attachment) => {
        if (cancelled.current.delete(key)) { void api.removeAttachment(attachment.id).catch(() => {}); return; }
        setFiles(chatId, (current) => current.map((item) => (item.key === key ? { ...item, attachment } : item)));
      }, (cause) => {
        if (preview) heldUrls.release(preview);
        if (cancelled.current.delete(key)) return;
        setFiles(chatId, (current) => current.filter((item) => item.key !== key));
        setError(`Could not attach ${file.name}. ${cause instanceof Error ? cause.message : ''}`.trim());
      });
    }
  };
  /**
   * Shows a picture in the message box large, with the box's other pictures, from the copy in this browser. From the
   * box as it is now, not as it was drawn: a file removed or failed since does not open.
   */
  const previewPending = (file: Pending) => {
    const next = pendingGallery(composer.box(agent.id).files, file.key);
    if (next) showGallery(next);
  };
  const detach = (file: Pending) => {
    if (file.preview) heldUrls.release(file.preview);
    if (file.attachment) void api.removeAttachment(file.attachment.id).catch(() => {});
    else cancelled.current.add(file.key);
    setFiles(agent.id, (current) => current.filter((item) => item.key !== file.key));
  };

  /** Sends one message. If it does not reach Kansei it goes back into an empty box, or waits above one in use. */
  const deliver = async (chatId: string, message: Outgoing<Pending>) => {
    try {
      await api.send(
        chatId, listMarkdown(message.text), message.files.map((file) => file.attachment!.id),
        message.quote ? { id: message.quote.id, text: message.quote.excerpt ? message.quote.text : undefined } : undefined, message.queue,
      );
      for (const file of message.files) if (file.preview) heldUrls.release(file.preview);
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : 'Could not send.';
      // Into the chat's box as it is now; the error stays with that chat's box, wherever the owner is.
      composer.change(chatId, (now) => outbox.failed(now, message, reason).box);
    }
  };
  /** Sends the message box's text, quote and files, emptying it at once. */
  const send = (queue = false) => {
    if (uploading) return;
    const chatId = agent.id;
    const taken = outbox.take(composer.box(chatId), queue, `out-${outgoingKey += 1}`);
    if (!taken) return;
    if (softKeyboardOpen() || touchFirst()) input.current?.blur();
    composer.change(chatId, () => taken.box);
    setError(null);
    goToEnd('send');
    void deliver(chatId, taken.message);
  };
  /** Sends a starter suggestion on its own: the message box (text, quote and files) stays as it is. */
  const sendSuggestion = (text: string) => {
    const message = outbox.suggestion<Pending>(text, `out-${outgoingKey += 1}`);
    if (!message) return;
    if (softKeyboardOpen() || touchFirst()) input.current?.blur();
    composer.change(agent.id, (now) => (now.error ? { ...now, error: null } : now));
    setError(null);
    goToEnd('send');
    void deliver(agent.id, message);
  };
  /** Sends again, as it was, a message that did not reach Kansei. */
  const resendUnsent = (id: string) => {
    const chatId = agent.id;
    const again = outbox.resend(composer.box(chatId), id);
    if (!again) return;
    composer.change(chatId, () => again.box);
    setError(null);
    goToEnd('send');
    void deliver(chatId, again.message);
  };
  /** Puts a message that did not reach Kansei back into the (empty) message box, with its quote and files. */
  const editUnsent = (id: string) => {
    const chatId = agent.id;
    const now = composer.box(chatId);
    const next = outbox.edit(now, id);
    if (next === now) return;
    composer.change(chatId, () => next);
    input.current?.focus();
  };
  /**
   * Takes a message the agent has not picked up back into the message box, with its quote and files, to change and
   * send again. Its text goes above anything already typed, and a quote already there stays.
   */
  const editQueued = async (message: Message) => {
    const { message: taken } = await api.cancelMessage(message.id, true);
    const chatId = taken.agentId;
    composer.change(chatId, (now) => {
      const typed = now.draft.trim();
      return { ...now, draft: typed ? `${taken.text}\n\n${typed}` : taken.text, quote: now.quote ?? taken.quote ?? null };
    });
    const restored = taken.attachments.filter((attachment) => !attachment.removed).map((attachment): Pending => ({
      key: `file-${pendingKey += 1}`, name: attachment.name, size: attachment.size, attachment,
      preview: isImage(attachment) ? api.attachmentUrl(attachment.id) : null,
    }));
    if (restored.length) setFiles(chatId, (current) => [...restored, ...current]);
    input.current?.focus();
  };
  /** What cancelling a queued message asks first, when it would lose the message: none when its text comes back to the box. */
  const cancelQuestion = (message: Message): string | undefined => {
    if (!canEditQueued(message)) {
      const from = props.agents.find((other) => other.id === message.fromAgentId);
      return `Remove this message from ${from?.name ?? 'another agent'}? It won’t be delivered.`;
    }
    return draft.trim() || files.length ? 'Remove this message? It won’t be sent, and with the message box in use its text won’t go back there.' : undefined;
  };
  /**
   * Draws earlier messages above the oldest one drawn, keeping what the owner was reading where it was: the next of the
   * loaded ones, or, once all of them are drawn, the page before them from the server.
   */
  const loadEarlier = async () => {
    const element = scroller.current;
    const first = messages?.[0];
    if (!element || !first || !firstShown || loadingEarlier) return;
    pinned.current = false;
    const read = readingNow() ?? { id: firstShown, offset: rowOffset(firstShown) ?? 0 };
    const next = showEarlier(messages!, from);
    if (next !== null) {
      anchor.current = { ...read, agentId, until: 'shown', first: firstShown };
      setFrom(next);
      return;
    }
    anchor.current = { ...read, agentId, until: 'page', first: first.id };
    // All of the page drawn as it arrives.
    setFrom(0);
    setLoadingEarlier(true);
    try { await props.onLoadEarlier(agent.id, first.seq); } catch (cause) {
      anchor.current = null;
      setError(cause instanceof Error ? cause.message : 'Could not load earlier messages.');
    } finally { setLoadingEarlier(false); }
  };
  const closeSearch = () => { setSearching(false); setQuery(''); input.current?.focus(); };
  /** Moves to the match before (older) or after (newer) the one shown, going round at the ends. */
  const step = (by: number) => { const count = found?.matches.length ?? 0; if (count) setAt((index) => (index + by + count) % count); };
  const fill = contextFill(agent.context);
  const reading = sessionReading(agent);
  const carriesFiles = (event: React.DragEvent) => event.dataTransfer.types.includes('Files');
  const act = async (task: () => Promise<unknown>) => {
    setError(null);
    try { await task(); } catch (cause) { setError(cause instanceof Error ? cause.message : 'That did not work.'); }
  };
  Object.assign(actions, {
    retry: (message) => { goToEnd('send'); void act(() => api.retry(message.id)); },
    resend: (message) => { goToEnd('send'); void act(() => api.resend(message.id)); },
    // Into an empty message box, cancelling hands the owner's text back to change; with something there, or for
    // another agent's message, which cannot be edited, it just goes, once the owner says so.
    cancel: (message) => void act(() => (canEditQueued(message) && !draft.trim() && !files.length ? editQueued(message) : api.cancelMessage(message.id))),
    edit: (message) => void act(() => editQueued(message)),
    sendNow: (message) => void act(() => api.sendNow(message.id)),
    reply: replyTo,
    jump: jumpTo,
    showCommit: props.onShowCommit,
    mediaLoad: stayPinned,
  } satisfies RowActions);

  return (
    <section
      className="chat" aria-label={`Chat with ${agent.name}`}
      // Anything the owner does in the chat (any click, a modifier or middle click, a context menu, a key) ends a click
      // on a picture link still waiting for the server, before that action does its own thing (LatestClick). A new
      // picture click starts its own afterwards, in Markdown's click handler.
      onPointerDownCapture={endPictureClick} onClickCapture={endPictureClick} onAuxClickCapture={endPictureClick}
      onContextMenuCapture={endPictureClick} onKeyDownCapture={endPictureClick}
      onDragOver={(event) => { if (carriesFiles(event)) { event.preventDefault(); setDropping(true); } }}
      onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false); }}
      onDrop={(event) => { if (carriesFiles(event)) { event.preventDefault(); setDropping(false); attach(Array.from(event.dataTransfer.files)); } }}
    >
      <ImagePreviewContext.Provider value={showGallery}>
      {gallery && <ImagePreview gallery={gallery} onChange={setGallery} onClose={() => showGallery(null)} />}
      {dropping && <div className="drop-hint"><Paperclip size={18} /> Drop files to attach them</div>}
      {searching && (
        <div className="chat-search" role="search">
          <Search size={14} aria-hidden="true" />
          <input
            ref={searchInput} value={query} placeholder={`Search ${agent.name}’s chat`} aria-label={`Search ${agent.name}’s chat`} spellCheck={false} autoComplete="off"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Escape') { event.preventDefault(); closeSearch(); }
              // Enter goes back through the chat, as the matches start at the newest.
              if (event.key === 'Enter') { event.preventDefault(); step(event.shiftKey ? 1 : -1); }
            }}
          />
          <span className="meta" role="status">{!found || found.query !== wanted ? '' : found.matches.length ? `${at + 1} of ${found.matches.length}` : 'No matches'}</span>
          <button type="button" className="icon-button" title="Older match (Enter)" aria-label="Older match" disabled={!found?.matches.length} onClick={() => step(-1)}><ChevronUp size={15} /></button>
          <button type="button" className="icon-button" title="Newer match (Shift+Enter)" aria-label="Newer match" disabled={!found?.matches.length} onClick={() => step(1)}><ChevronDown size={15} /></button>
          <button type="button" className="icon-button" title="Close search" aria-label="Close search" onClick={closeSearch}><X size={15} /></button>
        </div>
      )}
      <div className={`messages-frame${marks.length > 1 ? ' has-map' : ''}`}>
      <div
        className="messages" ref={scroller}
        onScroll={() => {
          // However the owner scrolls (wheel, trackpad, keys, scroll bar), earlier messages on their way keep them
          // where they read now.
          if (anchor.current) tellAnchor({ kind: 'scroll', reading: readingNow() });
          followScroll();
        }}
        onClick={(event) => {
          // A plain click on a picture shows it large; Cmd/Ctrl-click still opens it in a new tab.
          const picture = (event.target as Element | null)?.closest('img');
          if (picture && previewsOnClick(picture, event)) {
            event.preventDefault();
            showGallery(galleryFor(picture));
            return;
          }
          if (!softKeyboardOpen()) return;
          if ((event.target as Element | null)?.closest('a, button, input, textarea, select, summary, details, [contenteditable]')) return;
          if (window.getSelection()?.toString()) return;
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        }}
      >
        {agent.kind === 'mcp' && !props.more && start === 0 && <ExternalSetup agent={agent} />}
        {(props.more || start > 0) && messages && messages.length > 0 && (
          <button type="button" className="chip earlier" disabled={loadingEarlier} onClick={() => void loadEarlier()}>
            {loadingEarlier ? <LoaderCircle size={13} className="spin" /> : <ChevronUp size={13} />} Show earlier messages
          </button>
        )}
        {messages?.length === 0 && agent.kind !== 'mcp' && (
          <div className="starter">
            <p>
              {props.isLead
                ? `${agent.name} is your lead agent: it can read your other agents' chats and hand work to them, and they can write back to it here.`
                : `Chat with ${agent.name}. ${props.leadAgent ? `${props.leadAgent.name}, your lead agent, can see this chat too.` : ''}`}
            </p>
            {SUGGESTIONS.map((suggestion) => (
              <button type="button" key={suggestion} className="suggestion" onClick={() => sendSuggestion(suggestion)}>{suggestion}</button>
            ))}
          </div>
        )}
        <MessageBoxContext.Provider value={putInBox}>
        {shown?.map((message, index) => {
          // Only the newest message can be run again, and only once the agent has stopped working.
          const failed = agent.kind === 'mcp' ? message.role !== 'agent' && !!message.error : message.role === 'agent' && message.status === 'error' && message.error !== FOLLOW_UP_FAILED;
          // Not picked up yet: queued behind the agent's turn, or not collected by an external app.
          const waits = message.status === 'queued' || message.status === 'waiting';
          const retryable = failed && start + index === messages!.length - 1 && !agent.busy;
          if (message.role === 'session') return <SessionMark key={message.id} message={message} agent={agent} />;
          return (
            <MessageRow
              key={message.id} message={message} agent={agent} agents={props.agents} leadAgentId={props.leadAgent?.id ?? null} actions={actions}
              retryable={retryable}
              // Not delivered (its turn ended, or Kansei stopped, before the agent read it): it goes again at the end of the chat.
              resendable={canResend(message) && agent.kind !== 'mcp'}
              cancellable={waits} cancelQuestion={waits ? cancelQuestion(message) : undefined}
              editable={waits && canEditQueued(message)}
              // Only when the server says the running turn can take this message now: it changes as the turn goes on.
              sendNow={canSendNow(agent, message)}
            />
          );
        })}
        </MessageBoxContext.Provider>
      </div>
      {marks.length > 1 && <MessageMap marks={marks} current={current} agentName={agent.name} onJump={mapJumps.jump} onScrub={mapJumps.scrub} />}
      {!searching && messages && messages.length > 0 && (
        <button type="button" className="round search-chat" title="Search this chat" aria-label="Search this chat" onClick={() => { setSearching(true); requestAnimationFrame(() => searchInput.current?.focus()); }}>
          <Search size={14} />
        </button>
      )}
      {!atBottom && (
        <button
          type="button" className="round to-bottom" title="Go to the newest message" aria-label="Go to the newest message"
          onClick={() => {
            const element = scroller.current;
            if (!element) return;
            goToEnd('newest');
            // Earlier messages drawn: draw only the newest again, and go straight to the end once they are (the
            // layout effect does). A window that was only held draws the same messages, so go there now.
            const redraws = !!messages && newestRedraws(messages, from);
            if (from !== null) setFrom(null);
            if (redraws) return;
            element.scrollTo({ top: element.scrollHeight, behavior: glide(element, element.scrollHeight - element.scrollTop - element.clientHeight) });
          }}
        >
          <ArrowDown size={16} />
        </button>
      )}
      <button
        type="button" className="round hide-keyboard" title="Hide keyboard" aria-label="Hide keyboard"
        onClick={() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); }}
      >
        <KeyboardOff size={15} />
      </button>
      </div>

      <form className="composer" onSubmit={(event) => { event.preventDefault(); send(); }}>
        {error && <div className="notice error" role="alert"><AlertCircle size={14} /><span>{error}</span></div>}
        {/* Why the message back in this chat's box was not sent, also when it failed while another chat was open. */}
        {box.error && box.error !== error && <div className="notice error" role="alert"><AlertCircle size={14} /><span>{box.error}</span></div>}
        {/* Messages that failed while the box was in use: each keeps its own text, quote and files. */}
        {box.unsent.map((message) => {
          const clear = outbox.isClear(box);
          const more = outbox.extras(message);
          return (
            <div key={message.id} className="notice error unsent" role="group" aria-label="Not sent">
              <div className="unsent-head"><AlertCircle size={14} /><span>{message.error ? `Not sent: ${message.error}` : 'Not sent'}</span></div>
              {message.text && <p className="unsent-text">{message.text}</p>}
              {more && <p className="unsent-extras">{more}</p>}
              <div className="unsent-actions">
                <button type="button" className="chip retry" onClick={() => resendUnsent(message.id)}><RotateCcw size={13} /> Resend</button>
                <button
                  type="button" className="chip" aria-disabled={!clear}
                  title={clear ? 'Put it back in the message box' : 'Send or clear the message box first'}
                  onClick={() => { if (clear) editUnsent(message.id); }}
                ><Pencil size={13} /> Edit</button>
              </div>
            </div>
          );
        })}
        {fill !== null && fill >= CONTEXT_FULL && !agent.busy && !hushed[agent.id] && (
          <div className="notice session-full" role="status">
            <SessionRing agent={agent} size={16} />
            <span>{agent.name}’s session is {Math.round(fill * 100)}% full. Its early details will start to slip.</span>
            <button type="button" className="chip" onClick={() => props.onSession(agent)}>New session</button>
            <button type="button" className="icon-button" title="Not now" aria-label="Not now" onClick={() => setHushed((current) => ({ ...current, [agent.id]: true }))}><X size={13} /></button>
          </div>
        )}
        <div className="composer-box">
          {quote && (
            <div className="composer-quote">
              <button type="button" className="quote" onClick={() => jumpTo(quote.id)} title="Show the message you are replying to">
                <span className="who"><Reply size={12} /> {composerQuoteLabel(quote, authorOf(quote, agent, props.agents))}</span>
                <span className="text">{quote.text}</span>
              </button>
              <button type="button" className="icon-button" title="Don't reply to this" aria-label="Don't reply to this" onClick={() => { setQuote(null); input.current?.focus(); }}><X size={14} /></button>
            </div>
          )}
          {files.length > 0 && (
            <ul className="pending" aria-label="Attached files">
              {files.map((file) => (
                <li key={file.key} className={`pending-file${file.preview ? ' image' : ''}${file.attachment ? '' : ' uploading'}`} title={file.name}>
                  {file.preview
                    ? (
                      <button type="button" className="pending-open" title={`Preview ${file.name}`} aria-label={`Preview ${file.name}`} onClick={() => previewPending(file)}>
                        <img src={file.preview} alt="" />
                      </button>
                    )
                    : <><FileText size={15} /><span className="name">{file.name}</span><span className="meta">{formatSize(file.size)}</span></>}
                  {!file.attachment && <span className="pending-busy" role="status" aria-label={`Uploading ${file.name}`}><LoaderCircle size={14} className="spin" /></span>}
                  <button type="button" className="pending-remove" title={`Remove ${file.name}`} aria-label={`Remove ${file.name}`} onClick={() => detach(file)}><X size={12} /></button>
                </li>
              ))}
            </ul>
          )}
          <div className="composer-row">
            <input
              ref={picker} type="file" multiple hidden
              onChange={(event) => { attach(Array.from(event.target.files ?? [])); event.target.value = ''; }}
            />
            <button type="button" className="icon-button" title="Attach files" aria-label="Attach files" onClick={() => picker.current?.click()}>
              <Paperclip size={16} />
            </button>
            <textarea
              ref={input} rows={1} value={draft} placeholder={`Message ${agent.name}`} aria-label={`Message ${agent.name}`}
              onChange={(event) => {
                const field = event.target;
                // "- " becomes a bullet, Enter continues the list, Backspace takes a bullet away.
                const edit = field.selectionStart === field.selectionEnd ? listEdit(draft, field.value, field.selectionStart) : null;
                if (edit) caretAfter.current = edit.caret;
                setDraft(edit ? edit.text : field.value);
              }}
              onPaste={(event) => {
                // A pasted screenshot or copied file becomes an attachment; pasted text is left alone.
                const pasted = Array.from(event.clipboardData.files);
                if (pasted.length) { event.preventDefault(); attach(pasted); }
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && quote) { event.preventDefault(); setQuote(null); return; }
                // A software keyboard has no Shift+Enter, so there Enter starts a new line and the button sends.
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !softKeyboardOpen()) { event.preventDefault(); send(); }
              }}
            />
            <button
              type="button" className="icon-button session-button" onClick={() => props.onSession(agent)}
              title={reading ? `Session: ${reading}${fill === null ? '' : ' of context used'}` : 'Session'} aria-label={reading ? `Session, ${reading}${fill === null ? '' : ' of context used'}` : 'Session'}
            >
              <SessionRing agent={agent} />
            </button>
            {agent.busy && (
              <button type="button" className="round stop" title="Stop" aria-label="Stop" onClick={() => void act(() => api.stop(agent.id))}>
                <Square size={12} fill="currentColor" />
              </button>
            )}
            {agent.busy && ['codex', 'claude-code', 'acp'].includes(agent.kind) && (
              <button
                type="button" className="icon-button" title="Queue for later" aria-label="Queue for later"
                disabled={uploading || (!draft.trim() && !files.length)}
                onClick={() => send(true)}
                onMouseDown={(event) => { if (!softKeyboardOpen() && !touchFirst()) event.preventDefault(); }}
              >
                <Clock size={16} />
              </button>
            )}
            {/* On desktop, pressing Send leaves focus in the message box; on touch/mobile, send() blurs it to dismiss the keyboard. */}
            <button
              type="submit" className="round send" title={uploading ? 'Waiting for the files to upload' : 'Send'} aria-label="Send"
              disabled={uploading || (!draft.trim() && !files.length)}
              onMouseDown={(event) => { if (!softKeyboardOpen() && !touchFirst()) event.preventDefault(); }}
            >
              <ArrowUp size={16} />
            </button>
          </div>
        </div>
      </form>
      </ImagePreviewContext.Provider>
    </section>
  );
}
