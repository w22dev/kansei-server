/**
 * A tiny Agent Client Protocol agent for tests. It offers two models and efforts, and on each prompt:
 * asks permission (when the prompt says ASK-PERMISSION), a form question (ASK-QUESTION), a password (ASK-PASSWORD),
 * or, like Cursor, a multiple-choice question (CURSOR-QUESTION) or a plan to approve (CURSOR-PLAN),
 * reports a tool call and how full its context is, and answers with what it was told (sending it twice, like Hermes after a hook, on RESEND-FINAL). It writes every request it gets to $FAKE_ACP_LOG.
 * With $FAKE_ACP_HERMES it says it is Hermes: "steer" advertises Hermes' `/steer` command, which takes input into a
 * running turn, "refuse" advertises it but turns every steer down, and "nosteer" does not advertise it. HOLD-FOR-STEER
 * starts a turn (a tool call) and holds it until a steer arrives or the turn is cancelled; $FAKE_ACP_HOLD holds every turn so.
 * STEPS<json>STEPS does each step in turn in its working directory: {"sleep":ms}, {"edit":file} (an edit that names its
 * file), {"run":file} (a command that writes the file without naming it), {"grep":ms} (a search of that length).
 * With $FAKE_ACP_KEY it starts and opens a session without its API key, like Hermes, Goose and OpenCode, but a prompt
 * fails unless the variable of that name holds a key. Its answer then says which key it used, and any $FAKE_ACP_SEES it sees.
 * REPLAY:<name> ends the turn and then, like Hermes when a background job it started finishes, starts a turn of its
 * own: it sends the frames in fixtures/hermes/<name>.jsonl (written by hand in the shape Hermes sends; see its README), with no prompt open.
 * REPLAY:<name>:<pause>:<delay> holds for <pause> ms after the first of them, and starts <delay> ms (100) after the turn. STALE-UPDATE sends, after the turn, a reply for
 * another (older) session. LATER-ASK asks permission after the turn, with no prompt open; LATER-ASK-SILENT does too,
 * and then sends nothing more, whatever the answer. LATER-EDIT:<file>:<ms> edits the file after the turn, with no prompt
 * open, works on for <ms> ms and then says so. TOGETHER-TEXT, TOGETHER-ASK and TOGETHER-BOTH write the turn's end and
 * a reply of the agent's own in one piece: words, a permission request, or both. $FAKE_ACP_TOGETHER_LOAD (TEXT, ASK or
 * BOTH) does so with a saved session's history, the answer that it is loaded, and what comes after. With $FAKE_ACP_AFTER_LOAD set
 * to a recording's name, loading a saved session (as Kansei does when it starts) is followed by that recording.
 */
const log = process.env.FAKE_ACP_LOG;
let nextId = 1000;
const waiting = new Map<number, (result: any) => void>();
const sessions = new Set<string>();
const config: Record<string, string> = {};
let prompts = 0;
let calls = 0;
const hermes = process.env.FAKE_ACP_HERMES;
/** The turn HOLD-FOR-STEER holds, waiting for a steer or a cancel. */
let held = null as ((outcome: string) => void) | null;

const write = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
/** The authored frames in fixtures/hermes, sent with the gaps they give, to session `sessionId`. */
async function replay(sessionId: string, name: string, pause: number) {
  const frames = (await Bun.file(`${import.meta.dir}/hermes/${name}.jsonl`).text()).trim().split('\n').map((line) => JSON.parse(line) as { after: number; update: unknown });
  let at = frames[0]!.after;
  for (const [index, frame] of frames.entries()) {
    await Bun.sleep(Math.min(frame.after - at, 200));
    at = frame.after;
    update(sessionId, frame.update);
    if (index === 0 && pause) await Bun.sleep(pause);
  }
}
const ask = (method: string, params: unknown) => new Promise<any>((resolve) => { const id = nextId++; waiting.set(id, resolve); write({ jsonrpc: '2.0', id, method, params }); });
const update = (sessionId: string, update: unknown) => write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
const note = async (entry: unknown) => { if (log) await Bun.write(log, `${(await Bun.file(log).text().catch(() => ''))}${JSON.stringify(entry)}\n`); };

const options = (sessionId: string) => ({
  sessionId,
  configOptions: [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'fake:small', options: [{ value: 'fake:small', name: 'Small' }, { value: 'fake:large', name: 'Large' }] },
    { id: 'reasoning_effort', name: 'Effort', type: 'select', currentValue: 'medium', options: [{ value: 'low', name: 'low' }, { value: 'medium', name: 'medium' }, { value: 'high', name: 'high' }] },
  ],
  modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept_edits' }, { id: 'dont_ask' }] },
});

async function prompt(id: number, params: any) {
  const { sessionId } = params;
  const text: string = params.prompt.map((block: any) => block.text ?? block.uri ?? '').join('\n');
  if (hermes && text.startsWith('/steer ')) {
    if (hermes === 'refuse' || !held) return write({ jsonrpc: '2.0', id, error: { code: -32000, message: 'not_ready' } });
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `⏩ Steer queued for the active turn: ${text.slice(7, 87)}` } });
    write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    held(`steered:${text.slice(7)}`);
    return;
  }
  if (text.includes('HOLD-FOR-STEER') || process.env.FAKE_ACP_HOLD) {
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'hold-1', title: 'terminal: sleep', kind: 'execute', status: 'pending' });
    const outcome = await new Promise<string>((resolve) => { held = resolve; });
    held = null;
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: outcome.startsWith('steered:') ? `steered=${outcome.includes('Change of plan')}` : outcome } });
    return write({ jsonrpc: '2.0', id, result: { stopReason: outcome === 'cancelled' ? 'cancelled' : 'end_turn' } });
  }
  const steps = /STEPS(\[[^]*?\])STEPS/.exec(text)?.[1];
  if (steps) {
    for (const [index, step] of (JSON.parse(steps) as { sleep?: number; edit?: string; run?: string; grep?: number }[]).entries()) {
      if (step.sleep) { await Bun.sleep(step.sleep); continue; }
      const toolCallId = `step-${++calls}-${index}`;
      const call = step.edit ? { title: `patch: ${step.edit}`, kind: 'edit', locations: [{ path: step.edit }] }
        : step.run ? { title: 'terminal: build', kind: 'execute', rawInput: { command: './build.sh' } } : { title: 'search', kind: 'search' };
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId, status: 'in_progress', ...call });
      await Bun.sleep(step.grep ?? 30);
      const file = step.edit ?? step.run;
      if (file) {
        await Bun.write(file, `// ${Date.now()}`);
        await Bun.sleep(30);
      }
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' });
    }
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stepped' } });
    return write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
  const key = process.env.FAKE_ACP_KEY;
  if (key) {
    if (!process.env[key]) return write({ jsonrpc: '2.0', id, error: { code: -32000, message: `No API key: ${key} is not set.` } });
    const seen = (process.env.FAKE_ACP_SEES ?? '').split(' ').filter((name) => name && process.env[name]);
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${key}=${process.env[key]} sees=${seen.join(',')}` } });
    return write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
  const said: string[] = [`model=${config.model ?? 'default'} effort=${config.reasoning_effort ?? 'default'} mode=${config.mode ?? 'default'}`];
  if (text.includes('ASK-PERMISSION')) {
    const result = await ask('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: 'perm-1', title: 'Write to protected file AGENTS.md. Approval is always required.', kind: 'edit', status: 'pending', rawInput: { command: 'echo hi >> AGENTS.md' } },
      options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
    });
    said.push(`permission=${result.outcome.outcome === 'selected' ? result.outcome.optionId : 'cancelled'}`);
  }
  if (text.includes('ASK-QUESTION')) {
    const result = await ask('elicitation/create', {
      sessionId, mode: 'form', message: 'Red or blue?',
      requestedSchema: { type: 'object', properties: { answer: { type: 'string', enum: ['red', 'blue'] } }, required: ['answer'] },
    });
    said.push(`question=${result.action}:${result.content?.answer ?? ''}`);
  }
  if (text.includes('ASK-PASSWORD')) {
    const result = await ask('elicitation/create', {
      sessionId, mode: 'form', message: 'Your sudo password',
      requestedSchema: { type: 'object', properties: { password: { type: 'string', format: 'password' } }, required: ['password'] },
    });
    said.push(`password=${result.action}:${String(result.content?.password ?? '').length}chars`);
  }
  if (text.includes('CURSOR-QUESTION')) {
    // Like Cursor's cursor/ask_question.
    const result = await ask('cursor/ask_question', {
      toolCallId: 'q-1', title: 'Which framework?',
      questions: [{ id: 'fw', prompt: 'Which framework?', options: [{ id: 'react', label: 'React' }, { id: 'vue', label: 'Vue' }] }],
    });
    const outcome = result.outcome;
    said.push(`cursor-question=${outcome.outcome}:${(outcome.answers ?? []).map((a: any) => `${a.questionId}=${a.selectedOptionIds.join('+')}`).join(',')}`);
  }
  if (text.includes('CURSOR-PLAN')) {
    // Like Cursor's cursor/create_plan.
    const result = await ask('cursor/create_plan', {
      toolCallId: 'p-1', name: 'Add a login page', overview: 'A small login page.', plan: '## Steps\n1. Add the form.',
      todos: [{ id: 't1', content: 'Add the form', status: 'pending' }],
    });
    said.push(`cursor-plan=${result.outcome.outcome}${result.outcome.reason ? `:${result.outcome.reason}` : ''}`);
  }
  update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'terminal: ls', kind: 'execute', status: 'pending' });
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: said.join(' ') } });
  if (text.includes('RESEND-FINAL')) {
    // Like Hermes when a hook adds a footer: the streamed reply comes again in full, with the same message id.
    const reply = ' and the reply is long enough to count as one.';
    update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: reply.slice(0, 20) } });
    update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: reply.slice(20) } });
    update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: `${said.join(' ')}${reply}\n\nFOOTER` } });
  }
  if (text.includes('SHOW-HISTORY')) update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ` fresh=${text.includes('Earlier in this chat')}` } });
  if (text.includes('SHOW-MEMORY')) update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ` session=${sessionId} notes=${text.includes('Your handoff notes')} instructions=${text.includes('standing instructions have changed')}` } });
  // Like Hermes after each request to its model: how full the session's context is.
  update(sessionId, { sessionUpdate: 'usage_update', used: 1000 * (prompts += 1), size: 200_000 });
  const end = { jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } };
  const together = text.match(/TOGETHER-(TEXT|ASK|BOTH)/)?.[1];
  if (together) {
    const batch: unknown[] = [end];
    if (together !== 'ASK') batch.push({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'On its own. ' } } } });
    const askId = nextId++;
    if (together !== 'TEXT') batch.push({
      jsonrpc: '2.0', id: askId, method: 'session/request_permission', params: {
        sessionId, toolCall: { toolCallId: `perm-${askId}`, title: 'Deploy', kind: 'execute', status: 'pending', rawInput: { command: 'deploy' } },
        options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
      },
    });
    const answered = new Promise<any>((resolve) => { waiting.set(askId, resolve); });
    process.stdout.write(batch.map((message) => `${JSON.stringify(message)}\n`).join(''));
    if (together === 'TEXT') return;
    const result = await answered;
    await note({ answered: result.outcome });
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `permission=${result.outcome.optionId ?? 'cancelled'}` } });
    update(sessionId, { sessionUpdate: 'usage_update', used: 1000 * (prompts += 1), size: 200_000 });
    return;
  }
  write(end);
  // What the agent does after the turn, on its own.
  const later = text.match(/REPLAY:([\w-]+)(?::(\d+))?(?::(\d+))?/);
  if (later) setTimeout(() => void replay(sessionId, later[1]!, Number(later[2] ?? 0)), Number(later[3] ?? 100));
  if (text.includes('STALE-UPDATE')) setTimeout(() => update('s-old', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'From an old session.' } }), 100);
  const edit = text.match(/LATER-EDIT:([\w.-]+):(\d+)/);
  if (edit) {
    setTimeout(async () => {
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'edit-later', title: `patch: ${edit[1]}`, kind: 'edit', status: 'in_progress', locations: [{ path: edit[1] }] });
      await Bun.sleep(200);
      await Bun.write(edit[1]!, `// ${Date.now()}`);
      await Bun.sleep(30);
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'edit-later', status: 'completed' });
      await Bun.sleep(Number(edit[2]));
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'edited later' } });
      update(sessionId, { sessionUpdate: 'usage_update', used: 1000 * (prompts += 1), size: 200_000 });
    }, 100);
  }
  if (text.includes('LATER-ASK')) {
    setTimeout(async () => {
      const result = await ask('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'perm-later', title: 'Restart the deploy. It failed while you were away.', kind: 'execute', status: 'pending', rawInput: { command: 'deploy --again' } },
        options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
      });
      if (text.includes('LATER-ASK-SILENT')) return;
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `later-permission=${result.outcome.optionId ?? 'cancelled'}` } });
      update(sessionId, { sessionUpdate: 'usage_update', used: 1000 * (prompts += 1), size: 200_000 });
    }, 100);
  }
}

const decoder = new TextDecoder();
let buffer = '';
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  const lines = buffer.split('\n');
  buffer = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.method === undefined && waiting.has(message.id)) { waiting.get(message.id)!(message.result); waiting.delete(message.id); continue; }
    await note({ method: message.method, params: message.params });
    const { id, method, params } = message;
    switch (method) {
      case 'initialize':
        write({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentInfo: { name: hermes ? 'hermes-agent' : 'fake-acp', version: '1.0' }, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } } });
        break;
      case 'session/new': {
        const sessionId = `s${sessions.size + 1}`;
        sessions.add(sessionId);
        write({ jsonrpc: '2.0', id, result: options(sessionId) });
        // Like Hermes, the commands it takes come just after the session.
        if (hermes) update(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'help' }, ...(hermes === 'nosteer' ? [] : [{ name: 'steer' }])] });
        break;
      }
      case 'session/load':
        // Any session id from an earlier run is known: the agent keeps its sessions on disk.
      {
        const said = (text: string) => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
        const batch: unknown[] = [said('REPLAYED HISTORY'), { jsonrpc: '2.0', id, result: options(params.sessionId) }];
        const together = process.env.FAKE_ACP_TOGETHER_LOAD;
        const askId = nextId++;
        if (together === 'TEXT' || together === 'BOTH') batch.push(said('After the load. '));
        if (together === 'ASK' || together === 'BOTH') {
          batch.push({
            jsonrpc: '2.0', id: askId, method: 'session/request_permission', params: {
              sessionId: params.sessionId, toolCall: { toolCallId: 'perm-load', title: 'Deploy', kind: 'execute', status: 'pending' },
              options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
            },
          });
          waiting.set(askId, (result) => update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `permission=${result.outcome.optionId ?? 'cancelled'}` } }));
        }
        process.stdout.write(batch.map((message) => `${JSON.stringify(message)}\n`).join(''));
      }
        if (process.env.FAKE_ACP_AFTER_LOAD) setTimeout(() => void replay(params.sessionId, process.env.FAKE_ACP_AFTER_LOAD!, 0), 300);
        break;
      case 'session/set_config_option': config[params.configId] = params.value; write({ jsonrpc: '2.0', id, result: options(params.sessionId) }); break;
      case 'session/set_mode': config.mode = params.modeId; write({ jsonrpc: '2.0', id, result: {} }); break;
      case 'session/prompt': void prompt(id, params); break;
      case 'session/cancel': held?.('cancelled'); break;
      default: if (id !== undefined) write({ jsonrpc: '2.0', id, error: { code: -32601, message: `no ${method}` } });
    }
  }
}
export {};
