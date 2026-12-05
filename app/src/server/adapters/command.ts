import type { Adapter } from './types.ts';
import { agentEnv, soleProgram } from './env.ts';
import { runProcess, transcript } from './util.ts';

/**
 * Any agent that has a command-line interface. Kansei runs the command inside the workspace folder,
 * passes the prompt on stdin and in $KANSEI_PROMPT, and shows whatever it prints as the reply.
 */
export const commandAdapter: Adapter = async (input) => {
  const command = input.agent.config.command?.trim();
  if (!command) throw new Error('This agent has no command. Edit the agent to set one.');
  const prompt = [input.system, transcript(input.history, input.agent.name, input.notes), input.prompt].filter(Boolean).join('\n\n');
  let produced = false;
  const result = await runProcess({
    cmd: ['/bin/sh', '-c', command], cwd: input.cwd, stdin: prompt, signal: input.signal,
    onChunk: (chunk) => { if (chunk) { produced = true; input.onText(chunk); } },
    env: {
      ...agentEnv(soleProgram(command)), KANSEI_PROMPT: prompt, KANSEI_MESSAGE: input.prompt, KANSEI_WORKSPACE: input.cwd,
      KANSEI_MCP_URL: input.mcpUrl, KANSEI_AGENT_NAME: input.agent.name,
      // Paths of the files attached to this message, one per line. The prompt lists them too.
      KANSEI_ATTACHMENTS: input.attachments.map((attachment) => attachment.path).join('\n'),
    },
  });
  if (input.signal.aborted) return;
  if (result.code !== 0) {
    // Hermes's one-shot mode exits with 3 when it stops to ask something. Only its ACP connection can show that question here.
    const asked = result.code === 3 && /input required|resume this session/i.test(result.stderr);
    if (asked && /\bhermes\b/.test(command)) {
      throw new Error(`${result.stderr} Kansei cannot show questions from a command line. Connect Hermes as an ACP agent (command "hermes acp") to answer them in this chat.`);
    }
    throw new Error(result.stderr || `The command exited with code ${result.code}.`);
  }
  if (!produced) throw new Error(result.stderr || 'The command printed nothing.');
};
