import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AdapterInput, AdapterOutput } from '../adapters/base';
import { getAdapter } from '../adapters';
import { createWorkItem } from '../modules/work-items';
import { resolveWorkItemOutputDir } from '../modules/work-item-context';
import { runAgentLoop } from '../modules/loop-engine';
import { createWorkflow } from '../modules/workflow-engine';
import { loopCompletionGates } from '../modules/loop-output';
import type { WorkflowLoop } from '../types';

interface LoopTask {
  id: string;
  kind: 'regression' | 'capability';
  implementation: string;
  testing: string;
  review: string;
  seedFile?: string;
  fileExists?: string;
  expect: { loopStatus: string; reviewVerdict: string };
}

const tasks = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures/loop-tasks/tasks.json'), 'utf-8')
) as LoopTask[];

jest.setTimeout(60_000);

describe('loop task pack', () => {
  let active: LoopTask;
  let reviewPrompt = '';

  beforeEach(() => {
    reviewPrompt = '';
    jest.spyOn(getAdapter('mock'), 'execute').mockImplementation(async (input: AdapterInput): Promise<AdapterOutput> => {
      const capability = String(input.config?.capability ?? '');
      if (capability === 'review') reviewPrompt = input.prompt;
      const content =
        capability === 'review'
          ? active.review
          : capability === 'testing'
            ? active.testing
            : active.id === 'approved-with-pass'
              ? `${active.implementation}\n${'y'.repeat(520)}\nUNIQUE_TAIL_MARKER`
              : active.implementation;
      return { content, tokenCount: 12, metadata: { adapter: 'mock', tokenSource: 'estimate', capability } };
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps an unknown tester from counting as a pass in the artifact gates', () => {
    expect(
      loopCompletionGates({
        reviewVerdict: 'approved',
        testingVerdict: 'unknown',
        evalResults: [{ passed: true }],
      }).tester
    ).toBe(false);
  });

  it.each(tasks)('$kind $id', async (task) => {
    active = task;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-task-'));
    process.env.AGENTHUB_WORK_DIR = tmp;
    const item = createWorkItem({
      type: 'task',
      title: task.id,
      description: task.id,
      assignedAgentType: 'mock',
      status: 'todo',
    });
    const workDir = resolveWorkItemOutputDir(item)!;
    if (task.seedFile) {
      fs.writeFileSync(path.join(workDir, task.seedFile), `# ${task.seedFile}\nreference\n`);
    }

    const loop: WorkflowLoop = {
      id: 'pack',
      until: 'eval_pass',
      maxIterations: 1,
      onExhausted: 'escalate',
      steps: [
        { name: 'implement', agent: 'mock', capability: 'implementation' },
        { name: 'test', agent: 'mock', capability: 'testing' },
        { name: 'review', agent: 'mock', capability: 'review' },
      ],
      evals: [
        { id: 'verdict', type: 'verdict_parse' },
        ...(task.fileExists
          ? [{ id: 'file', type: 'file_exists' as const, config: { file: task.fileExists } }]
          : []),
      ],
    };
    const workflow = createWorkflow(task.id, { name: task.id, steps: [], loops: [loop] });
    const result = await runAgentLoop({
      loop,
      workflowId: workflow.id,
      workItemId: item.id,
      options: { maxIterations: 1, autoLoop: true },
    });

    expect(result.loopStatus).toBe(task.expect.loopStatus);
    expect(result.reviewVerdict).toBe(task.expect.reviewVerdict);
    if (task.id === 'approved-with-pass') {
      expect(reviewPrompt).toContain('Artifact:');
      expect(reviewPrompt).not.toContain('UNIQUE_TAIL_MARKER');
    }
  });
});
