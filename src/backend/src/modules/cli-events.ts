/** A row the operator can tell apart from plain model text. Built only from events the CLI already emitted. */
export interface CliActionEvent {
  kind: 'edit' | 'command';
  label: string;
}

const EDIT_TOOLS = new Set([
  'edit',
  'write',
  'strreplace',
  'multiedit',
  'notebookedit',
  'apply_patch',
  'search_replace',
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function stringField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function labelForTool(name: string, input: Record<string, unknown> | null): CliActionEvent | null {
  const normalized = name.trim();
  if (!normalized) return null;
  const file = input ? stringField(input, 'file_path', 'path', 'file', 'notebook_path') : undefined;
  const command = input ? stringField(input, 'command', 'cmd') : undefined;
  const key = normalized.toLowerCase().replace(/[\s_-]+/g, '');

  if (EDIT_TOOLS.has(key) || /edit|write|patch/.test(key)) {
    return { kind: 'edit', label: file ? `edited ${file}` : 'edited file' };
  }

  if (command || /bash|shell|execute|command/.test(key)) {
    if (command && /\b(npm test|npm run test|jest|vitest|pytest|go test|cargo test|pnpm test)\b/i.test(command)) {
      return { kind: 'command', label: 'ran tests' };
    }
    if (command) {
      const short = command.replace(/\s+/g, ' ').slice(0, 80);
      return { kind: 'command', label: `ran ${short}` };
    }
    return { kind: 'command', label: 'ran command' };
  }

  return null;
}

function fromToolUse(name: unknown, input: unknown): CliActionEvent | null {
  if (typeof name !== 'string') return null;
  return labelForTool(name, asRecord(input));
}

/** Classify one JSON object from a Grok or Claude stream. Returns null for plain text. */
export function describeCliEventObject(value: unknown): CliActionEvent | null {
  const record = asRecord(value);
  if (!record) return null;

  const type = typeof record.type === 'string' ? record.type : '';
  if (type === 'tool_use' || type === 'tool_call' || type === 'tool') {
    const named = fromToolUse(record.name ?? record.tool, record.input ?? record.parameters ?? record.args);
    if (named) return named;
  }

  const message = asRecord(record.message);
  const content = message?.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      const item = asRecord(block);
      if (!item || item.type !== 'tool_use') continue;
      const named = fromToolUse(item.name, item.input);
      if (named) return named;
    }
  }

  return null;
}

/** Classify one stdout line. Non-JSON and text/thought events stay in the text ring. */
export function describeCliEventLine(line: string): CliActionEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    return describeCliEventObject(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

/** Pull assistant text out of one Claude stream-json line, if that is what the CLI sent. */
export function claudeStreamText(value: unknown): string {
  const record = asRecord(value);
  if (!record || record.type === 'result') return '';
  const message = asRecord(record.message);
  const content = message?.content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      const item = asRecord(block);
      if (!item || item.type !== 'text' || typeof item.text !== 'string') return '';
      return item.text;
    })
    .filter(Boolean)
    .join('');
}

/** Final assistant text from a Claude stream-json transcript. */
export function parseClaudeStreamStdout(stdout: string): string {
  const texts: string[] = [];
  let result = '';
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const value = JSON.parse(trimmed) as { type?: string; result?: string };
      if (value.type === 'result' && typeof value.result === 'string') result = value.result;
      const spoken = claudeStreamText(value);
      if (spoken) texts.push(spoken);
    } catch {
      /* not an event */
    }
  }
  return (result || texts.join('\n')).trim();
}
