import type { Core } from './core.ts';
import type { Agent, Message } from './types.ts';

const TIMEOUT = 15_000;
const RETRY_AFTER = 3_000;

/** What an external app's wake-up webhook receives. It carries the message, but the app should still collect it with read_inbox. */
export function wakePayload(core: Core, agent: Agent, message: Message) {
  const from = message.fromAgentId ? core.store.agent(message.fromAgentId)?.name ?? 'another agent' : 'owner';
  return {
    type: 'kansei.message',
    agent: agent.name,
    message: { id: message.id, from, text: message.text, attachments: message.attachments, createdAt: message.createdAt },
    waiting: core.store.waitingMessages(agent.id).length,
    instructions: 'Call read_inbox on your Kansei connector to collect your waiting messages, then answer with post_reply.',
  };
}

async function post(url: string, key: string | undefined, body: unknown): Promise<{ ok: boolean; detail: string; retry: boolean }> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'Kansei', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT),
      redirect: 'error',
    });
    await response.body?.cancel();
    if (response.ok) return { ok: true, detail: `answered ${response.status}`, retry: false };
    const hint = response.status === 401 || response.status === 403 ? ' (check the key)' : response.status === 404 ? ' (check the URL)' : '';
    return { ok: false, detail: `answered ${response.status}${hint}`, retry: response.status >= 500 || response.status === 429 };
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    return { ok: false, detail: timedOut ? `did not answer within ${TIMEOUT / 1000} seconds` : 'could not be reached', retry: true };
  }
}

/**
 * Tells an external app that a message is waiting, by calling the webhook set in its settings.
 * The outcome is shown under the message, so a broken webhook is visible in the chat.
 */
export async function wake(core: Core, agent: Agent, message: Message): Promise<void> {
  const url = agent.config.webhookUrl;
  if (!url) return;
  const body = wakePayload(core, agent, message);
  let result = await post(url, agent.config.webhookKey, body);
  if (!result.ok && result.retry) {
    await Bun.sleep(RETRY_AFTER);
    result = await post(url, agent.config.webhookKey, body);
  }
  // The app may already have collected the message; keep its status and only record the wake-up.
  const current = core.store.message(message.id);
  if (!current) return;
  const updated = result.ok
    ? core.store.updateMessage(message.id, { activity: [...current.activity, { label: `Woke ${agent.name}`, detail: `webhook ${result.detail}` }], error: null })
    : core.store.updateMessage(message.id, { error: `Could not wake ${agent.name}: the webhook ${result.detail}.` });
  if (updated) core.bus.emit('message.upsert', updated);
}
