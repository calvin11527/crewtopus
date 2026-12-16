import type { AdapterInput, AdapterOutput } from '../adapters/base';
import { getAdapter } from '../adapters';
import { createWorkItem, getWorkItem, updateWorkItem } from '../modules/work-items';
import { ensureGrokCopilotWorkflow } from '../modules/work-item-pipeline';
import { getDatabase } from '../database';
import {
  enqueueWorkItemPipeline,
  enqueueWorkItemAgent,
  enqueueWorkflowExecution,
  getLoopJob,
  getWorkItemLiveJob,
  claimNextPendingJob,
  completeLoopJob,
  recoverStaleLoopJobs,
  recoverOrphanedWorkItemLoops,
  recoverOrphanedInProgressWorkItems,
} from '../modules/job-queue';
import { runWorkItemAgent } from '../modules/work-items';
import { createLoopRun, getLoopRun } from '../modules/loop-run';
import { runWorkItemPipeline } from '../modules/work-item-pipeline';
import { resolveJobConcurrency } from '../modules/loop-worker';
import { resolveWorkItemOutputDir } from '../modules/work-item-context';
import { writeLoopStepArtifact } from '../modules/loop-output';
import fs from 'fs';
import os from 'os';
import path from 'path';

describe('Job Queue (M4)', () => {
  beforeEach(() => {
    const fakeExecute = async (input: AdapterInput): Promise<AdapterOutput> => {
      const capability = (input.config?.capability as string) || '';
      if (capability === 'review') {
        return { content: 'APPROVED\nLooks good.', tokenCount: 20, metadata: { adapter: 'mock' } };
      }
      return { content: '## Implementation', tokenCount: 15, metadata: { adapter: 'mock' } };
    };
    for (const type of ['mock', 'grok', 'copilot'] as const) {
      jest.spyOn(getAdapter(type), 'isAvailable').mockResolvedValue(true);
      jest.spyOn(getAdapter(type), 'execute').mockImplementation(fakeExecute);
    }
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.AGENTHUB_WORK_DIR;
  });

  it('should enqueue and process a pipeline job', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'job-q-'));
    process.env.AGENTHUB_WORK_DIR = tmp;
    fs.writeFileSync(path.join(tmp, 'improvements.md'), '# Improvements\n- a\n- b\n- c\n');

    const item = createWorkItem({
      type: 'task',
      title: 'Queue test',
      assignedAgentType: 'mock',
      status: 'todo',
      acceptanceCriteria: ['improvements.md created in work directory', 'At least 3 actionable recommendations'],
    });

    const workflowId = ensureGrokCopilotWorkflow();
    const job = enqueueWorkItemPipeline(item.id, workflowId, { maxIterations: 1, autoLoop: false });

    expect(job.status).toBe('pending');
    expect(getLoopJob(job.id)?.id).toBe(job.id);

    const claimed = claimNextPendingJob();
    expect(claimed?.id).toBe(job.id);

    const result = await runWorkItemPipeline(item.id, { maxIterations: 1, autoLoop: false, jobId: job.id });
    completeLoopJob(job.id, result as unknown as Record<string, unknown>, result.loopRunId);

    const completed = getLoopJob(job.id);
    expect(completed?.status).toBe('completed');
    expect(completed?.loopRunId).toBeDefined();

    const run = getLoopRun(result.loopRunId!);
    expect(run?.status).toBe('completed');

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('should enqueue and complete a single-agent job', async () => {
    const item = createWorkItem({
      type: 'task',
      title: 'Agent queue test',
      assignedAgentType: 'mock',
      status: 'todo',
    });

    const job = enqueueWorkItemAgent(item.id);
    expect(job.status).toBe('pending');
    expect(job.jobType).toBe('work_item_agent');
    expect(getWorkItemLiveJob(item.id)?.id).toBe(job.id);

    const claimed = claimNextPendingJob();
    expect(claimed?.id).toBe(job.id);

    const result = await runWorkItemAgent(item.id);
    completeLoopJob(job.id, result as unknown as Record<string, unknown>);

    expect(getLoopJob(job.id)?.status).toBe('completed');
  });

  it('should recover stale running jobs on restart', () => {
    const item = createWorkItem({ type: 'task', title: 'Stale job', assignedAgentType: 'mock' });
    const workflowId = ensureGrokCopilotWorkflow();
    const job = enqueueWorkItemPipeline(item.id, workflowId);
    const claimed = claimNextPendingJob();
    expect(claimed?.status).toBe('running');

    getDatabase().prepare('UPDATE loop_job SET worker_pid = ? WHERE id = ?').run(999_999, job.id);

    const recovered = recoverStaleLoopJobs();
    expect(recovered).toBeGreaterThanOrEqual(1);
    expect(getLoopJob(job.id)?.status).toBe('failed');
  });

  it('requeues a stale pipeline at review when the implementation artifact exists', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-resume-'));
    const previous = process.env.AGENTHUB_WORK_DIR;
    process.env.AGENTHUB_WORK_DIR = tmp;
    const item = createWorkItem({ type: 'task', title: 'Resume review', assignedAgentType: 'mock' });
    updateWorkItem(item.id, { status: 'in_progress', loopStatus: 'running' });
    const workflowId = ensureGrokCopilotWorkflow();
    const job = enqueueWorkItemPipeline(item.id, workflowId);
    claimNextPendingJob();
    createLoopRun({ workItemId: item.id, loopId: 'resume', maxIterations: 1, jobId: job.id });
    writeLoopStepArtifact({
      item: getWorkItem(item.id)!,
      workDir: resolveWorkItemOutputDir(item),
      iteration: 1,
      phase: 'implementation',
      stepName: 'implement',
      content: 'Wrote the feature.',
    });
    getDatabase().prepare('UPDATE loop_job SET worker_pid = ? WHERE id = ?').run(999_999, job.id);

    recoverStaleLoopJobs();

    const resumed = getLoopJob(job.id);
    expect(resumed?.status).toBe('pending');
    expect(resumed?.payload.resume).toMatchObject({ phase: 'review', iteration: 1 });
    expect(getWorkItem(item.id)?.loopStatus).toBe('running');
    if (previous === undefined) delete process.env.AGENTHUB_WORK_DIR;
    else process.env.AGENTHUB_WORK_DIR = previous;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('should recover work items stuck in running loop with no active job', () => {
    const item = createWorkItem({ type: 'task', title: 'Orphan loop', assignedAgentType: 'mock' });
    updateWorkItem(item.id, { status: 'in_progress', loopStatus: 'running' });

    const recovered = recoverOrphanedWorkItemLoops();
    expect(recovered).toBeGreaterThanOrEqual(1);

    const updated = getWorkItem(item.id)!;
    expect(updated.loopStatus).toBe('failed');
    expect(updated.status).toBe('todo');
  });

  it('should recover work items stuck in in_progress with no active job', () => {
    const item = createWorkItem({ type: 'task', title: 'Orphan in progress', assignedAgentType: 'mock' });
    updateWorkItem(item.id, { status: 'in_progress', loopStatus: 'idle' });

    const recovered = recoverOrphanedInProgressWorkItems();
    expect(recovered).toBeGreaterThanOrEqual(1);

    const updated = getWorkItem(item.id)!;
    expect(updated.status).toBe('todo');
    expect(updated.loopStatus).toBe('idle');
  });

  it('enqueues workflow executions on the same loop_job table', () => {
    const job = enqueueWorkflowExecution('wf-1', { executionId: 'ex-1', autoLoop: true });
    expect(job.jobType).toBe('workflow_execution');
    expect(job.status).toBe('pending');
    expect(job.payload.executionId).toBe('ex-1');
    expect(claimNextPendingJob()?.id).toBe(job.id);
  });

  it('clamps worker concurrency to 1–4', () => {
    const prev = process.env.AGENTHUB_JOB_CONCURRENCY;
    process.env.AGENTHUB_JOB_CONCURRENCY = '99';
    expect(resolveJobConcurrency()).toBe(4);
    process.env.AGENTHUB_JOB_CONCURRENCY = '0';
    expect(resolveJobConcurrency()).toBe(1);
    if (prev === undefined) delete process.env.AGENTHUB_JOB_CONCURRENCY;
    else process.env.AGENTHUB_JOB_CONCURRENCY = prev;
  });

  it('does not claim a second job for a work item that already has a running job', () => {
    const item = createWorkItem({ type: 'task', title: 'Busy item', assignedAgentType: 'mock' });
    const other = createWorkItem({ type: 'task', title: 'Free item', assignedAgentType: 'mock' });
    const first = enqueueWorkItemAgent(item.id);
    enqueueWorkItemAgent(item.id);
    const otherJob = enqueueWorkItemAgent(other.id);

    const claimed = claimNextPendingJob();
    expect(claimed?.id).toBe(first.id);

    const next = claimNextPendingJob();
    expect(next?.id).toBe(otherJob.id);
    expect(claimNextPendingJob()).toBeNull();
  });
});