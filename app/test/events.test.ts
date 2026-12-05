import { describe, expect, test } from 'bun:test';
import { Bus } from '../src/server/events.ts';

describe('event bus', () => {
  test('numbers events in order and sends the number as the stream\'s id', async () => {
    const bus = new Bus();
    const heard: number[] = [];
    bus.subscribe((event) => { heard.push(event.id); });
    expect(bus.last).toBe(0);
    const abort = new AbortController();
    const reader = bus.sse(abort.signal, undefined, true).body!.getReader();
    const plain = bus.sse(abort.signal).body!.getReader();
    bus.emit('lead', { leadAgentId: 'a' });
    bus.emit('message.delta', { id: 'm', agentId: 'a', delta: 'Hi' });
    expect(heard).toEqual([1, 2]);
    expect(bus.last).toBe(2);
    let text = '';
    while (!text.includes('event: message.delta')) text += new TextDecoder().decode((await reader.read()).value);
    let unnumbered = '';
    while (!unnumbered.includes('event: message.delta')) unnumbered += new TextDecoder().decode((await plain.read()).value);
    abort.abort();
    expect(text).toContain('id: 1\nevent: lead\ndata: {"leadAgentId":"a"}\n\n');
    expect(text).toContain('id: 2\nevent: message.delta\n');
    // Without `numbered` (the Workspace page's stream), the same events as before.
    expect(unnumbered).toContain('\n\nevent: lead\ndata: {"leadAgentId":"a"}\n\n');
    expect(unnumbered).not.toContain('id:');
  });
});
