import { describeCliEventLine, parseClaudeStreamStdout } from '../modules/cli-events';
import { formatGrokStreamLine } from '../adapters/grok';
import { formatClaudeStreamChunk } from '../adapters/claude';

describe('cli stream events', () => {
  it('turns a Grok tool event into its own edited-file row', () => {
    const line = JSON.stringify({
      type: 'tool_call',
      name: 'Edit',
      input: { file_path: 'src/foo.ts' },
    });
    expect(describeCliEventLine(line)).toEqual({ kind: 'edit', label: 'edited src/foo.ts' });
    expect(formatGrokStreamLine(line)).toBe('edited src/foo.ts\n');
  });

  it('turns a test command into a ran-tests row', () => {
    const line = JSON.stringify({
      type: 'tool_use',
      name: 'Bash',
      input: { command: 'npm test -- loop-engine' },
    });
    expect(describeCliEventLine(line)?.label).toBe('ran tests');
  });

  it('keeps Claude stream-json text and splits tool rows', () => {
    const stdout = [
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: 'plan.md' } }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Plan written.' }] },
      }),
      JSON.stringify({ type: 'result', result: 'Plan written.' }),
    ].join('\n');
    const rows: string[] = [];
    formatClaudeStreamChunk(stdout, (row) => rows.push(row));
    expect(rows).toEqual(['edited plan.md\n', 'Plan written.\n']);
    expect(parseClaudeStreamStdout(stdout)).toBe('Plan written.');
  });
});
