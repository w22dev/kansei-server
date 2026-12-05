import { sentLabel, type Message } from './api.ts';

/** One of the owner's messages in the chat's outline, with when it was sent and the start of the agent's answer to it. */
export interface Mark { id: string; text: string; reply: string; sentAt: string }

/** Markdown reduced to plain words for a short preview. */
const plain = (text: string) => text.replace(/```[\s\S]*?```/g, ' [code] ').replace(/[*_`#>]+/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim();

/** The owner's messages, each with the first agent reply that followed it. */
export function marksOf(messages: Message[]): Mark[] {
  const marks: Mark[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      const files = message.attachments.length;
      marks.push({ id: message.id, text: plain(message.text) || `${files} file${files === 1 ? '' : 's'}`, reply: '', sentAt: message.createdAt });
    } else if (message.role === 'agent') {
      const last = marks[marks.length - 1];
      if (last && !last.reply) last.reply = plain(message.text);
    }
  }
  return marks;
}

/**
 * The card beside the chat's outline for the message pointed at: when it was sent, the message, and the start of the
 * reply. The date is always one line, so the card keeps its height for it from one message to the next.
 */
export function MapPreview({ mark, agentName, top, now }: { mark: Mark; agentName: string; top: number; now?: number }) {
  return (
    <div className="map-preview" style={{ top }} aria-hidden="true">
      <time className="sent" dateTime={mark.sentAt}>{sentLabel(mark.sentAt, now)}</time>
      <p className="asked">{mark.text}</p>
      {mark.reply && <p className="answered"><strong>{agentName}:</strong> {mark.reply}</p>}
    </div>
  );
}
