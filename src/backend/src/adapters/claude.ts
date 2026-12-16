import type { AgentAdapter, AdapterInput, AdapterOutput } from './base';
import { buildFullPrompt, commandExists, estimateTokens, resolveCliStreamOptions, spawnCli } from './base';
import { appendClaudePermissionArgs } from './cli-permissions';
import { endCliStream, type CliStreamContext } from '../modules/cli-stream';
import { claudeStreamText, describeCliEventLine, parseClaudeStreamStdout } from '../modules/cli-events';
import type { SpawnCliOptions } from './base';

/** Keep Claude stream-json tool rows as their own console lines. Text stays the adapter result. */
export function formatClaudeStreamChunk(chunk: string, onLine: (line: string) => void): string {
  const lines = chunk.split('\n');
  const text: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const action = describeCliEventLine(trimmed);
    if (action) {
      onLine(`${action.label}\n`);
      continue;
    }
    if (trimmed.startsWith('{')) {
      try {
        const spoken = claudeStreamText(JSON.parse(trimmed));
        if (spoken) {
          text.push(spoken);
          onLine(spoken.endsWith('\n') ? spoken : `${spoken}\n`);
        }
        continue;
      } catch {
        /* plain text */
      }
    }
    text.push(line);
    onLine(line.endsWith('\n') ? line : `${line}\n`);
  }
  return text.join('\n');
}

function wrapClaudeStreamHandlers(opts: SpawnCliOptions): SpawnCliOptions {
  const prev = opts.onStdout;
  return {
    ...opts,
    onStdout: (chunk) => {
      formatClaudeStreamChunk(chunk, (line) => prev?.(line));
    },
  };
}

/** Adapter for Claude Code CLI. */
export class ClaudeAdapter implements AgentAdapter {
  readonly type = 'claude' as const;
  private command = 'claude';

  async isAvailable(): Promise<boolean> {
    return commandExists(this.command);
  }

  async execute(input: AdapterInput): Promise<AdapterOutput> {
    const prompt = buildFullPrompt(input);
    const args = appendClaudePermissionArgs(['-p', prompt], input);
    const model = input.config?.model as string | undefined;
    if (model) args.push('--model', model);
    const effort = typeof input.config?.effort === 'string' ? input.config.effort.trim() : '';
    if (effort) args.push('--effort', effort);
    const cwd = input.config?.cwd as string | undefined;
    const streamCtx = input.config?.cliStream as CliStreamContext | undefined;
    const streamOpts = resolveCliStreamOptions(input, 'claude');
    const streaming = Boolean(streamOpts?.onStdout);
    if (streaming) args.push('--output-format', 'stream-json');
    const effectiveStreamOpts = streaming && streamOpts ? wrapClaudeStreamHandlers(streamOpts) : streamOpts;

    try {
      const result = await spawnCli(this.command, args, undefined, 180_000, effectiveStreamOpts);

      if (result.exitCode !== 0) {
        throw new Error(`Claude CLI failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
      }

      const content = (streaming ? parseClaudeStreamStdout(result.stdout) || result.stdout : result.stdout).trim();
      return {
        content,
        tokenCount: estimateTokens(prompt) + estimateTokens(content),
        metadata: {
          adapter: 'claude',
          exitCode: result.exitCode,
          model: model ?? null,
          cwd: cwd ?? null,
          tokenSource: 'estimate',
        },
      };
    } finally {
      if (streamCtx?.workItemId) {
        endCliStream(streamCtx.workItemId, {
          agentType: 'claude',
          phase: streamCtx.phase,
          loopIteration: streamCtx.loopIteration,
        });
      }
    }
  }

  shutdown(): void {
    /* no-op */
  }
}