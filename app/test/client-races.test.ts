import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { replayWeb, type Race } from './client-replay.ts';

/**
 * The web UI shows a chat the way the server saved it, from the server's events alone, in the races QA found on
 * 1272b59: an agent's own reply and the answer to the owner's queued message are two messages, in order, and a
 * queued message is answered after a question the agent asked on its own is dismissed. The events were recorded
 * from the server (agent-started.test.ts, with KANSEI_RECORD_RACES=1). The native app replays the same file.
 */
const races = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'agent-started-races.json'), 'utf8')) as Race[];

describe('the web UI replays the recorded races', () => {
  test('every race is recorded', () => {
    expect(races.map((race) => race.name)).toEqual(['queued-while-streaming', 'held-save', 'prompt-gap', 'dismissed-question']);
  });

  for (const race of races) {
    test(race.name, () => {
      const { thread, unread } = replayWeb(race);
      expect(thread).toEqual(race.saved);
      // Every reply is finished, and no message is left waiting.
      expect(thread.filter((message) => message.status === 'queued' || message.status === 'streaming')).toEqual([]);
      // Replies in a chat that is not open leave it unread.
      expect(unread).toBe(true);
    });
  }

  test('the agent\'s own reply and the answer to the queued message are separate messages, in order', () => {
    for (const name of ['held-save', 'prompt-gap']) {
      const { thread } = replayWeb(races.find((race) => race.name === name)!);
      expect(thread.map((message) => message.role)).toEqual(['user', 'agent', 'agent', 'user', 'agent']);
      expect(thread[2]!.text).toBe('Follow-up: the background job finished and printed done.');
      expect(thread[4]!.text).toBe('model=default effort=default mode=accept_edits fresh=false');
    }
  });

  test('a dismissed question the agent asked on its own ends its reply, and the queued message is answered', () => {
    const { thread } = replayWeb(races.find((race) => race.name === 'dismissed-question')!);
    expect(thread.map((message) => [message.role, message.status, message.prompts])).toEqual([
      ['user', 'done', []], ['agent', 'done', []], ['agent', 'done', ['dismissed']], ['user', 'done', []], ['agent', 'done', []],
    ]);
  });
});
