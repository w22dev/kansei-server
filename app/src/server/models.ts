import { homedir } from 'node:os';
import { join } from 'node:path';
import { ACP_CLIENT_INFO, AcpConnection, choicesOf, effortOption, modelOption, type AcpSession } from './adapters/acp-client.ts';
import { listModels } from './adapters/openai.ts';
import { agentEnv, soleProgram } from './adapters/env.ts';
import { killTree } from './adapters/util.ts';
import { parseCommand } from './command-line.ts';
import type { AgentConfig, AgentKind } from './types.ts';

/** A model the agent can use. An empty id means "the runtime's default". */
export interface ModelOption {
  id: string; label: string; description?: string;
  /** Reasoning efforts the model accepts, lowest first. Missing when it has no such setting. */
  efforts?: string[];
}
/**
 * What a CLI runtime uses when an agent leaves the choice to it, read from the runtime's own settings.
 * Only the agent list shows this; runs never pass it on.
 */
export interface RuntimeDefaults {
  /** Display name of the default model. */
  model?: string;
  /** Effort set in the runtime's settings. It applies to any model. */
  effort?: string;
  /** Each model's own default effort, by model id, for when the settings name none. */
  modelEfforts?: Record<string, string>;
  /** Display names by model id, for agents saved with an id alone. */
  modelNames?: Record<string, string>;
}
export interface CheckResult { ok: boolean; detail: string; models: ModelOption[]; defaults?: RuntimeDefaults }

const CHECK_TIMEOUT = 20_000;

/**
 * Starts a program that speaks JSON lines, sends it `requests`, and waits until `pick` finds the answer it needs.
 * The program is stopped as soon as there is an answer, an exit, or a timeout.
 */
async function ask<T>(cmd: string[], cwd: string, requests: unknown[], pick: (message: Record<string, unknown>) => T | undefined): Promise<T> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(cmd, { cwd, env: agentEnv(cmd[0]!), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  } catch {
    throw new Error(`Could not start "${cmd[0]}". Is it installed and on your PATH?`);
  }
  const stdin = proc.stdin as import('bun').FileSink;
  for (const request of requests) stdin.write(`${JSON.stringify(request)}\n`);
  await stdin.flush();

  const read = async (): Promise<T> => {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        let message: Record<string, unknown>;
        try { message = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        const found = pick(message);
        if (found !== undefined) return found;
      }
    }
    const stderr = (await new Response(proc.stderr as ReadableStream<Uint8Array>).text()).trim();
    throw new Error(stderr.split('\n').slice(-3).join(' ').slice(0, 300) || `"${cmd[0]}" stopped before answering.`);
  };
  let timer: Timer | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`"${cmd[0]}" did not answer within ${CHECK_TIMEOUT / 1000} seconds.`)), CHECK_TIMEOUT);
  });
  try {
    return await Promise.race([read(), timeout]);
  } finally {
    clearTimeout(timer);
    try { stdin.end(); } catch { /* already closed */ }
    void killTree(proc.pid, 'TERM');
  }
}

/** Claude Code lists its models, and whether it is signed in, when a session starts. */
async function checkClaude(cwd: string): Promise<CheckResult> {
  interface InitModel { value?: string; resolvedModel?: string; displayName?: string; description?: string; supportsEffort?: boolean; supportedEffortLevels?: string[] }
  interface Init { models?: InitModel[]; account?: Record<string, unknown> }
  const init = await ask<Init>(
    ['claude', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config'],
    cwd,
    [{ type: 'control_request', request_id: 'kansei-check', request: { subtype: 'initialize' } }],
    (message) => {
      const response = message.type === 'control_response' ? message.response as { request_id?: string; subtype?: string; error?: string; response?: Init } : null;
      if (response?.request_id !== 'kansei-check') return undefined;
      if (response.subtype !== 'success') throw new Error(response.error ?? 'Claude Code could not start.');
      return response.response ?? {};
    },
  );
  const account = init.account ?? {};
  if (!account.subscriptionType && !account.email && !account.apiProvider) {
    return { ok: false, detail: 'Claude Code is not signed in. Run `claude` in a terminal and sign in, then try again.', models: [] };
  }
  const listed = (init.models ?? []).filter((model) => model.value);
  const models = listed.map((model): ModelOption => ({
    id: model.value === 'default' ? '' : model.value!,
    label: model.displayName ?? model.value!,
    ...(model.description ? { description: model.description } : {}),
    ...(model.supportsEffort && model.supportedEffortLevels?.length ? { efforts: model.supportedEffortLevels } : {}),
  }));
  if (!models.some((model) => model.id === '')) models.unshift({ id: '', label: 'Default' });
  const modelNames = Object.fromEntries(models.filter((model) => model.id).map((model) => [model.id, model.label]));
  return { ok: true, detail: 'Connected to Claude Code.', models, defaults: { ...await claudeDefaults(listed), modelNames } };
}

/**
 * Claude Code's own default model and effort: the environment first, then the user's settings file
 * (the same places the CLI reads). The model is named as the CLI lists it, e.g. "opus[1m]" becomes "Opus 5.5".
 */
async function claudeDefaults(listed: { value?: string; resolvedModel?: string; displayName?: string }[]): Promise<RuntimeDefaults> {
  const folder = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  const settings = await Bun.file(join(folder, 'settings.json')).json().catch(() => ({})) as { model?: unknown; effortLevel?: unknown };
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
  const chosen = (text(process.env.ANTHROPIC_MODEL) ?? text(settings.model) ?? 'default').replace(/\[.*\]$/, '');
  // "default" is listed as a choice, so name the model it stands for.
  const entry = listed.find((model) => model.value === chosen) ?? listed.find((model) => model.resolvedModel === chosen);
  const resolved = entry?.resolvedModel ?? chosen;
  const named = listed.find((model) => model.value !== 'default' && (model.value === entry?.value || model.resolvedModel === resolved)) ?? entry;
  const model = named && named.value !== 'default' ? named.displayName : undefined;
  const effort = text(process.env.CLAUDE_CODE_EFFORT_LEVEL) ?? text(settings.effortLevel);
  return { model: model ?? resolved, ...(effort ? { effort } : {}) };
}

/** Codex's app server answers questions about the account and the models it offers. */
async function checkCodex(cwd: string): Promise<CheckResult> {
  interface CodexModel {
    id?: string; model?: string; displayName?: string; description?: string; isDefault?: boolean; hidden?: boolean;
    supportedReasoningEfforts?: { reasoningEffort?: string }[]; defaultReasoningEffort?: string;
  }
  const answers: Record<number, Record<string, unknown>> = {};
  await ask(
    ['codex', 'app-server'],
    cwd,
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'kansei', version: '0.1' } } },
      { jsonrpc: '2.0', method: 'initialized' },
      { jsonrpc: '2.0', id: 2, method: 'account/read', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'model/list', params: {} },
      // The user's Codex settings: which model and effort it uses when none is passed.
      { jsonrpc: '2.0', id: 4, method: 'config/read', params: {} },
    ],
    (message) => {
      if (typeof message.id !== 'number') return undefined;
      const error = message.error as { message?: string } | undefined;
      // An older Codex without config/read still lists its models.
      if (error && message.id !== 4) throw new Error(error.message ?? 'Codex reported an error.');
      answers[message.id] = (message.result ?? {}) as Record<string, unknown>;
      return answers[2] && answers[3] && answers[4] ? true : undefined;
    },
  );
  const account = answers[2]!.account as Record<string, unknown> | null | undefined;
  if (!account && answers[2]!.requiresOpenaiAuth !== false) {
    return { ok: false, detail: 'Codex is not signed in. Run `codex login` in a terminal, then try again.', models: [] };
  }
  const listed = ((answers[3]!.data ?? []) as CodexModel[]).filter((model) => !model.hidden && (model.model ?? model.id));
  const idOf = (model: CodexModel) => (model.model ?? model.id)!;
  const effortsOf = (model: CodexModel | undefined) => {
    const efforts = (model?.supportedReasoningEfforts ?? []).map((option) => option.reasoningEffort).filter((effort): effort is string => Boolean(effort));
    return efforts.length ? { efforts } : {};
  };
  const config = (answers[4]?.config ?? {}) as { model?: unknown; model_reasoning_effort?: unknown };
  const configured = typeof config.model === 'string' ? config.model : undefined;
  // The settings' model wins over the one Codex marks as its default, as it does when Codex runs.
  const fallback = listed.find((model) => idOf(model) === configured) ?? listed.find((model) => model.isDefault);
  const fallbackName = fallback ? fallback.displayName ?? idOf(fallback) : configured;
  const models: ModelOption[] = [
    { id: '', label: 'Default', ...(fallbackName ? { description: fallbackName } : {}), ...effortsOf(fallback) },
    ...listed.map((model): ModelOption => ({
      id: idOf(model),
      label: model.displayName ?? idOf(model),
      ...(model.description ? { description: model.description } : {}),
      ...effortsOf(model),
    })),
  ];
  const modelEfforts = Object.fromEntries(listed.filter((model) => model.defaultReasoningEffort).map((model) => [idOf(model), model.defaultReasoningEffort!]));
  if (fallback?.defaultReasoningEffort) modelEfforts[''] = fallback.defaultReasoningEffort;
  const effort = typeof config.model_reasoning_effort === 'string' ? config.model_reasoning_effort : undefined;
  return {
    ok: true, detail: 'Connected to Codex.', models,
    defaults: {
      ...(fallbackName ? { model: fallbackName } : {}), ...(effort ? { effort } : {}), modelEfforts,
      modelNames: Object.fromEntries(models.filter((model) => model.id).map((model) => [model.id, model.label])),
    },
  };
}

/** The program a command starts, and the answer when it is not there. One only the shell can find is left to the shell. */
function findProgram(command: string, cwd: string): { program: string | null; missing?: CheckResult } {
  const { program, setsPath } = parseCommand(command);
  if (!program || setsPath || Bun.which(program, { cwd })) return { program };
  return { program, missing: { ok: false, detail: `"${program}" is not installed or not on your PATH.`, models: [] } };
}

/** An ACP agent answers `initialize`, and a new session lists the models and reasoning efforts it offers. */
async function checkAcp(command: string, cwd: string): Promise<CheckResult> {
  if (!command) return { ok: false, detail: 'Enter the command that starts the agent, e.g. "hermes acp".', models: [] };
  const { program, missing } = findProgram(command, cwd);
  if (missing) return missing;
  const connection = new AcpConnection(command, cwd, agentEnv(soleProgram(command)));
  let timer: Timer | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${program ? `"${program}"` : 'The command'} did not answer within ${CHECK_TIMEOUT / 1000} seconds. Is it an ACP agent?`)), CHECK_TIMEOUT);
  });
  try {
    const run = async (): Promise<CheckResult> => {
      const init = await connection.request<{ agentInfo?: { name?: string; title?: string; version?: string } }>('initialize', {
        protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: ACP_CLIENT_INFO,
      });
      const name = init.agentInfo?.title ?? init.agentInfo?.name ?? program ?? 'The agent';
      let session: AcpSession;
      try {
        session = await connection.request<AcpSession>('session/new', { cwd, mcpServers: [] });
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        return { ok: false, detail: `${name} answered but could not start a session${message ? `: ${message}` : ''}. Is it signed in?`, models: [] };
      }
      const efforts = choicesOf(effortOption(session)).map((choice) => choice.value);
      const model = modelOption(session);
      const listed = model
        ? choicesOf(model).map((choice) => ({ id: choice.value, label: choice.name, ...(choice.description ? { description: choice.description } : {}) }))
        : (session.models?.availableModels ?? []).map((entry) => ({ id: entry.modelId, label: entry.name ?? entry.modelId, ...(entry.description ? { description: entry.description } : {}) }));
      const current = model?.currentValue ?? session.models?.currentModelId;
      const currentName = listed.find((entry) => entry.id === current)?.label ?? current;
      const withEfforts = (option: ModelOption): ModelOption => (efforts.length ? { ...option, efforts } : option);
      const models: ModelOption[] = listed.length
        ? [withEfforts({ id: '', label: 'Default', ...(currentName ? { description: currentName } : {}) }), ...listed.map(withEfforts)]
        : [];
      const effort = effortOption(session)?.currentValue;
      return {
        ok: true, detail: `Connected to ${name}${init.agentInfo?.version ? ` ${init.agentInfo.version}` : ''}.`, models,
        defaults: { ...(currentName ? { model: currentName } : {}), ...(effort ? { effort } : {}), modelNames: Object.fromEntries(listed.map((entry) => [entry.id, entry.label])) },
      };
    };
    return await Promise.race([run(), timeout]);
  } finally {
    clearTimeout(timer);
    connection.close();
  }
}

/** Confirms an agent can be reached and lists the models it offers. Never throws: problems come back as `ok: false`. */
export async function checkAgent(kind: AgentKind, config: AgentConfig, cwd: string): Promise<CheckResult> {
  try {
    if (kind === 'claude-code') return await checkClaude(cwd);
    if (kind === 'codex') return await checkCodex(cwd);
    if (kind === 'openai') {
      const ids = await listModels(config.baseUrl, config.apiKey);
      if (!ids.length) return { ok: false, detail: 'The API answered but lists no models.', models: [] };
      return { ok: true, detail: `Connected. ${ids.length} model${ids.length === 1 ? '' : 's'} available.`, models: ids.map((id) => ({ id, label: id })) };
    }
    if (kind === 'acp') return await checkAcp((config.command ?? '').trim(), cwd);
    if (kind === 'command') {
      const command = (config.command ?? '').trim();
      if (!command) return { ok: false, detail: 'Enter the command to run.', models: [] };
      const { program, missing } = findProgram(command, cwd);
      if (missing) return missing;
      return { ok: true, detail: program && Bun.which(program, { cwd }) ? `Found ${program}.` : 'Saved. The command is checked when it first runs.', models: [] };
    }
    return { ok: true, detail: 'Nothing to check.', models: [] };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : 'Could not check the connection.', models: [] };
  }
}
