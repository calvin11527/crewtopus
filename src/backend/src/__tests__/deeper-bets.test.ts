import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AdapterInput, AdapterOutput } from '../adapters/base';
import { getAdapter } from '../adapters';
import { ApprovalRequiredError } from '../modules/approval-gate';
import { createWorkItem, buildWorkItemAgentPrompt, getWorkItem } from '../modules/work-items';
import { resolveWorkItemOutputDir } from '../modules/work-item-context';
import { runAgentLoop } from '../modules/loop-engine';
import { createWorkflow, restoreWorkflowStepResults } from '../modules/workflow-engine';
import { saveFailedRunAsFixture } from '../modules/save-loop-fixture';
import { writeRoleHandoff } from '../modules/story-lifecycle';
import { completeLoopRun, createLoopRun } from '../modules/loop-run';
import { enqueueWorkflowExecution, claimNextPendingJob, getLoopJob, recoverStaleLoopJobs } from '../modules/job-queue';
import { getDatabase } from '../database';
import { now } from '../utils/helpers';
import type { WorkflowLoop } from '../types';

const loop: WorkflowLoop = {
  id: 'plan',
  until: 'verdict_approved',
  maxIterations: 1,
  onExhausted: 'escalate',
  steps: [
    { name: 'implement', agent: 'mock', capability: 'implementation' },
    { name: 'review', agent: 'mock', capability: 'review' },
  ],
};

describe('deeper harness bets', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.AGENTHUB_WORK_DIR;
  });

  it('pauses an ambiguous story for plan review before implement', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-review-'));
    process.env.AGENTHUB_WORK_DIR = tmp;
    jest.spyOn(getAdapter('mock'), 'execute').mockImplementation(async (input: AdapterInput): Promise<AdapterOutput> => {
      if (String(input.prompt).includes('AGENTHUB_PLAN_PHASE')) {
        return { content: '# Plan\n\n1. Add the flag\n', tokenCount: 8, metadata: { adapter: 'mock' } };
      }
      return { content: 'APPROVED\nshould not run yet', tokenCount: 4, metadata: { adapter: 'mock' } };
    });

    const item = createWorkItem({
      type: 'story',
      title: 'Ambiguous story',
      labels: ['plan-review'],
      assignedAgentType: 'mock',
    });
    const workflow = createWorkflow('plan review', { name: 'plan review', steps: [], loops: [loop] });

    await expect(
      runAgentLoop({ loop, workflowId: workflow.id, workItemId: item.id, options: { maxIterations: 1 } })
    ).rejects.toBeInstanceOf(ApprovalRequiredError);

    const updated = getWorkItem(item.id)!;
    expect(updated.loopStatus).toBe('awaiting_approval');
    const plan = fs.readFileSync(path.join(resolveWorkItemOutputDir(item), 'plan.md'), 'utf-8');
    expect(plan).toContain('# Plan');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('implements after the plan is approved', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-approved-'));
    process.env.AGENTHUB_WORK_DIR = tmp;
    const prompts: string[] = [];
    jest.spyOn(getAdapter('mock'), 'execute').mockImplementation(async (input: AdapterInput): Promise<AdapterOutput> => {
      prompts.push(String(input.prompt));
      const capability = String(input.config?.capability ?? '');
      if (capability === 'review') {
        return { content: 'APPROVED\nship', tokenCount: 4, metadata: { adapter: 'mock' } };
      }
      return { content: 'implemented from the plan', tokenCount: 4, metadata: { adapter: 'mock' } };
    });

    const item = createWorkItem({
      type: 'story',
      title: 'Approved plan',
      labels: ['needs-plan'],
      assignedAgentType: 'mock',
    });
    fs.writeFileSync(path.join(resolveWorkItemOutputDir(item), 'plan.md'), '# Plan\n\n1. Ship\n');
    const workflow = createWorkflow('plan approved', { name: 'plan approved', steps: [], loops: [loop] });
    const result = await runAgentLoop({
      loop,
      workflowId: workflow.id,
      workItemId: item.id,
      options: { maxIterations: 1, planApproved: true },
    });
    expect(result.loopStatus).toBe('approved');
    expect(prompts.some((prompt) => prompt.includes('AGENTHUB_PLAN_PHASE'))).toBe(false);
    expect(prompts.some((prompt) => prompt.includes('plan.md'))).toBe(true);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('appends a failed run to the fixture pack', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-save-'));
    process.env.AGENTHUB_WORK_DIR = tmp;
    const item = createWorkItem({ type: 'task', title: 'Save me', assignedAgentType: 'mock' });
    const runId = createLoopRun({ workItemId: item.id, loopId: 'pack', maxIterations: 1 });
    completeLoopRun(runId, {
      iteration: 1,
      verdict: 'changes_requested',
      loopStatus: 'escalated',
      testingVerdict: 'fail',
      evalSummary: '0/1 passed — git_diff: clean',
    });
    const pack = path.join(tmp, 'tasks.json');
    fs.writeFileSync(pack, '[]\n');
    const saved = saveFailedRunAsFixture(item.id, { packPath: pack, note: 'from the board' });
    const tasks = JSON.parse(fs.readFileSync(pack, 'utf-8')) as Array<{ id: string; expect: { loopStatus: string } }>;
    expect(tasks.map((task) => task.id)).toContain(saved.id);
    expect(tasks[0].expect.loopStatus).toBe('escalated');
    expect(saved.task.note).toBe('from the board');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('writes a short role handoff and cites the path', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
    const file = writeRoleHandoff(tmp, 'business analyst', 'A'.repeat(800), ['requirements.md']);
    const body = fs.readFileSync(file, 'utf-8');
    expect(body.length).toBeLessThan(800);
    expect(body).toContain('requirements.md');
    const item = createWorkItem({
      type: 'task',
      title: 'Next role',
      description: 'B'.repeat(800),
      assignedAgentType: 'mock',
    });
    const prompt = buildWorkItemAgentPrompt(item, '', tmp);
    expect(prompt).toContain('handoff.md');
    expect(prompt).not.toContain('B'.repeat(800));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('restores a workflow execution cursor from SQLite', () => {
    expect(restoreWorkflowStepResults(JSON.stringify({ steps: ['first'] }))).toEqual(['first']);
    expect(restoreWorkflowStepResults('plain transcript')).toEqual([]);

    const workflow = createWorkflow('cursor', {
      name: 'cursor',
      steps: [
        { name: 'one', agent: 'mock' },
        { name: 'two', agent: 'mock' },
      ],
    });
    const executionId = 'exec-resume-1';
    getDatabase()
      .prepare(
        `INSERT INTO workflow_execution (id, workflow_id, status, current_step, result, started_at)
         VALUES (?, ?, 'active', 1, ?, ?)`
      )
      .run(executionId, workflow.id, JSON.stringify({ steps: ['step one done'] }), now());
    const job = enqueueWorkflowExecution(workflow.id, { executionId });
    claimNextPendingJob();
    getDatabase().prepare('UPDATE loop_job SET worker_pid = ? WHERE id = ?').run(999_999, job.id);

    expect(recoverStaleLoopJobs()).toBeGreaterThanOrEqual(1);
    expect(getLoopJob(job.id)?.status).toBe('pending');
    expect(getLoopJob(job.id)?.payload.executionId).toBe(executionId);
  });
});
