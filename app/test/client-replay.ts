import type { Message } from '../src/server/types.ts';
import { initial, messageAction, reducer, type AppState } from '../src/web/store.ts';

/**
 * A chat's events as the server sent them, and the chat it saved. Each client must end up showing what was saved,
 * from the events alone: the web UI here, the native app in apple/KanseiTests (StoreTests.replaysRecordedRaces), from
 * the same recording (fixtures/agent-started-races.json).
 */
export interface Race {
  name: string;
  agentId: string;
  events: { type: string; id: number; data: unknown }[];
  saved: Shown[];
}

/** What the owner sees of a message. */
export interface Shown { id: string; role: string; status: string; text: string; activity: number; prompts: string[] }

export const shown = (message: Message): Shown => ({
  id: message.id, role: message.role, status: message.status, text: message.text, activity: message.activity.length,
  prompts: message.parts.flatMap((part) => (part.type === 'prompt' ? [part.state] : [])),
});

const MESSAGE_EVENTS = new Set(['message.upsert', 'message.changed', 'message.delta', 'message.activity', 'message.part', 'message.remove']);

/** The events about one agent's messages, out of everything the server sent. */
export const messageEvents = (events: Race['events'], agentId: string) =>
  events.filter((event) => MESSAGE_EVENTS.has(event.type) && (event.data as { agentId?: string }).agentId === agentId);

/** The web UI's state after the race's events, with the chat loaded (empty) before they came and another chat open. */
export function replayWeb(race: Race): { thread: Shown[]; unread: boolean } {
  let state: AppState = { ...initial, status: 'ready', selectedId: 'elsewhere', threads: { [race.agentId]: [] } };
  for (const event of race.events) state = reducer(state, messageAction(event.type as Parameters<typeof messageAction>[0], event.data));
  return { thread: (state.threads[race.agentId] ?? []).map(shown), unread: Boolean(state.unread[race.agentId]) };
}
