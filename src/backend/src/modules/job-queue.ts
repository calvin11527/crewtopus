import { getDatabase } from '../database';
import { generateId, now, parseJson } from '../utils/helpers';
import { setGauge, incrementCounter } from '../metrics';
import type { WorkItemStatus } from '../types';
import { getWorkItem, updateWorkItem } from './work-items';
import { findLoopResumePoint } from './loop-output';
import { resolveWorkItemOutputDir } from './work-item-context';
import { logWorkItemActivity } from './work-item-activity';
import { envString } from '../utils/env';
import { broadcast } from '../websocket';


export type LoopJobStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'awaiting_approval';
export type LoopJobType =
  | 'work_item_pipeline'
  | 'work_item_agent'
  | 'story_ba'
  | 'story_pm'
  | 'workflow_execution'
  | 'supervisor_task';

export interface LoopJob {
  id: string;
  workItemId?: string;
  workflowId?: string;
  jobType: LoopJobType;
  status: LoopJobStatus;
  payload: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: string;
  loopRunId?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
}

interface LoopJobRow {
  id: string;
  work_item_id: string | null;
  workflow_id: string | null;
  job_type: string;
  status: string;
  payload: string;
  result: string | null;
  error: string | null;
  loop_run_id: string | null;
  worker_pid: number | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

function isWorkerProcessAlive(pid: number | null | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function mapJob(row: LoopJobRow): LoopJob {
  return {
    id: row.id,
    workItemId: row.work_item_id ?? undefined,
    workflowId: row.workflow_id ?? undefined,
    jobType: row.job_type as LoopJobType,
    status: row.status as LoopJobStatus,
    payload: parseJson(row.payload, {}),
    result: row.result ? parseJson<Record<string, unknown>>(row.result, {}) : undefined,
    error: row.error ?? undefined,
    loopRunId: row.loop_run_id ?? undefined,
    createdAt: row.created_at,
    startedAt: row.started_at ?? undefined,
    completedAt: row.completed_at ?? undefined,
  };
}

function countJobsByStatus(status: LoopJobStatus): number {
  const row = getDatabase()
    .prepare('SELECT COUNT(*) AS c FROM loop_job WHERE status = ?')
    .get(status) as { c: number };
  return row.c;
}

export function updateQueueDepthGauge(): void {
  setGauge('agenthub_queue_depth', 'Pending loop jobs in queue', countJobsByStatus('pending'));
}

function insertLoopJob(
  jobType: LoopJobType,
  workItemId: string | null,
  workflowId: string | null,
  payload: Record<string, unknown>
): LoopJob {
  const id = generateId();
  const timestamp = now();
  getDatabase()
    .prepare(
      `INSERT INTO loop_job (id, work_item_id, workflow_id, job_type, status, payload, created_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?)`
    )
    .run(id, workItemId, workflowId, jobType, JSON.stringify(payload), timestamp);

  incrementCounter('agenthub_loop_jobs_enqueued_total', 'Loop jobs enqueued', { type: jobType });
  updateQueueDepthGauge();
  pushToRedis(id).catch(() => {
    /* optional redis */
  });
  const job = getLoopJob(id)!;
  broadcast({
    type: 'loop:job',
    payload: {
      jobId: job.id,
      workItemId: job.workItemId,
      status: 'pending',
      jobType: job.jobType,
    },
    timestamp: timestamp,
  });
  return job;
}

/** Enqueue a saved workflow definition to run through the same worker as board loops. */
export function enqueueWorkflowExecution(
  workflowId: string,
  payload: {
    executionId: string;
    filePaths?: string[];
    basePath?: string;
    maxTokens?: number;
    workItemId?: string;
    maxLoopIterations?: number;
    autoLoop?: boolean;
  }
): LoopJob {
  return insertLoopJob('workflow_execution', payload.workItemId ?? null, workflowId, payload);
}

/** Enqueue a frozen supervisor task so it still executes via the loop worker. */
export function enqueueSupervisorTask(
  taskId: string,
  payload: {
    filePaths?: string[];
    basePath?: string;
    maxTokens?: number;
    approvalId?: string;
  } = {}
): LoopJob {
  return insertLoopJob('supervisor_task', null, null, { taskId, ...payload });
}

/** Enqueue a work-item pipeline job (durable SQLite queue). */
export function enqueueWorkItemPipeline(
  workItemId: string,
  workflowId: string,
  options: {
    maxIterations?: number;
    autoLoop?: boolean;
    demo?: boolean;
    retryMode?: string;
    escalationContext?: {
      priorImplementation: string;
      reviewFeedback: string;
      implementAuditId?: string;
      reviewAuditId?: string;
    };
    autoChainFix?: boolean;
    approvalId?: string;
  } = {}
): LoopJob {
  return insertLoopJob('work_item_pipeline', workItemId, workflowId, options);
}

/** Enqueue BA or PM lifecycle phase for a story. */
export function enqueueStoryLifecycleJob(
  workItemId: string,
  jobType: 'story_ba' | 'story_pm',
  payload: {
    sprintId: string;
    chainFullLifecycle?: boolean;
    storyId?: string;
    maxIterations?: number;
    autoLoop?: boolean;
    orchestrator?: string;
    approvalId?: string;
  }
): LoopJob {
  return insertLoopJob(jobType, workItemId, null, payload);
}

/** Enqueue a single-agent run (durable SQLite queue). */
export function enqueueWorkItemAgent(
  workItemId: string,
  payload: { approvalId?: string } = {}
): LoopJob {
  return insertLoopJob('work_item_agent', workItemId, null, payload);
}

/** Re-queue an existing job with a payload patch (used after approval). */
export function requeueLoopJob(job: LoopJob, payloadPatch: Record<string, unknown> = {}): LoopJob {
  return insertLoopJob(job.jobType, job.workItemId ?? null, job.workflowId ?? null, {
    ...job.payload,
    ...payloadPatch,
  });
}

export function getLoopJob(id: string): LoopJob | null {
  const row = getDatabase().prepare('SELECT * FROM loop_job WHERE id = ?').get(id) as LoopJobRow | undefined;
  return row ? mapJob(row) : null;
}

/** Latest job for a work item (any status). */
export function getLatestJobForWorkItem(workItemId: string): LoopJob | null {
  const row = getDatabase()
    .prepare(
      `SELECT * FROM loop_job
       WHERE work_item_id = ?
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(workItemId) as LoopJobRow | undefined;
  return row ? mapJob(row) : null;
}

/**
 * Job the UI should show as "now": open (pending/running/awaiting_approval)
 * or the latest failure so Stopped is visible.
 */
export function getWorkItemLiveJob(workItemId: string): LoopJob | null {
  const latest = getLatestJobForWorkItem(workItemId);
  if (!latest) return null;
  if (
    latest.status === 'pending' ||
    latest.status === 'running' ||
    latest.status === 'awaiting_approval' ||
    latest.status === 'failed'
  ) {
    return latest;
  }
  return null;
}

/** Pending or running job for a work item (at most one active run). */
export function getActiveJobForWorkItem(workItemId: string): LoopJob | null {
  const row = getDatabase()
    .prepare(
      `SELECT * FROM loop_job
       WHERE work_item_id = ? AND status IN ('pending', 'running')
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(workItemId) as LoopJobRow | undefined;
  return row ? mapJob(row) : null;
}

/** True when a work item already has a pending or running loop job. */
export function hasActiveLoopJobForWorkItem(workItemId: string): boolean {
  const row = getDatabase()
    .prepare(
      `SELECT COUNT(*) AS c FROM loop_job
       WHERE work_item_id = ? AND status IN ('pending', 'running')`
    )
    .get(workItemId) as { c: number };
  return row.c > 0;
}

export function claimNextPendingJob(): LoopJob | null {
  const db = getDatabase();
  const claim = db.transaction(() => {
    const row = db
      .prepare(
        `SELECT * FROM loop_job j
         WHERE j.status = 'pending'
           AND (
             j.work_item_id IS NULL
             OR NOT EXISTS (
               SELECT 1 FROM loop_job r
               WHERE r.status = 'running'
                 AND r.work_item_id IS NOT NULL
                 AND r.work_item_id = j.work_item_id
             )
           )
         ORDER BY j.created_at ASC
         LIMIT 1`
      )
      .get() as LoopJobRow | undefined;
    if (!row) return null;

    const timestamp = now();
    const updated = db
      .prepare(
        `UPDATE loop_job SET status = 'running', started_at = ?, worker_pid = ? WHERE id = ? AND status = 'pending'`
      )
      .run(timestamp, process.pid, row.id);
    if (updated.changes === 0) return null;
    return getLoopJob(row.id);
  });

  const claimed = claim.immediate();
  if (claimed) updateQueueDepthGauge();
  return claimed;
}

export function completeLoopJob(
  id: string,
  result: Record<string, unknown>,
  loopRunId?: string
): LoopJob | null {
  getDatabase()
    .prepare(
      `UPDATE loop_job SET status = 'completed', result = ?, loop_run_id = ?, completed_at = ? WHERE id = ?`
    )
    .run(JSON.stringify(result), loopRunId ?? null, now(), id);

  updateQueueDepthGauge();
  return getLoopJob(id);
}

export function failLoopJob(id: string, error: string, loopRunId?: string): LoopJob | null {
  getDatabase()
    .prepare(
      `UPDATE loop_job SET status = 'failed', error = ?, loop_run_id = ?, completed_at = ? WHERE id = ?`
    )
    .run(error, loopRunId ?? null, now(), id);

  updateQueueDepthGauge();
  return getLoopJob(id);
}

/** Pause a running job until a human approval is resolved. */
export function pauseLoopJob(
  id: string,
  approval: { id: string; sensitivityLevel: number },
  loopRunId?: string
): LoopJob | null {
  getDatabase()
    .prepare(
      `UPDATE loop_job SET status = 'awaiting_approval', result = ?, error = ?, loop_run_id = ? WHERE id = ? AND status = 'running'`
    )
    .run(
      JSON.stringify({
        awaitingApproval: true,
        approvalRequestId: approval.id,
        sensitivityLevel: approval.sensitivityLevel,
      }),
      `Approval required for sensitivity level ${approval.sensitivityLevel}. Request ID: ${approval.id}`,
      loopRunId ?? null,
      id
    );

  updateQueueDepthGauge();
  return getLoopJob(id);
}

/** Latest failed or approval-paused job for a work item (used to resume after approve). */
export function getLatestResumableJobForWorkItem(workItemId: string): LoopJob | null {
  const row = getDatabase()
    .prepare(
      `SELECT * FROM loop_job
       WHERE work_item_id = ? AND status IN ('awaiting_approval', 'failed')
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(workItemId) as LoopJobRow | undefined;
  return row ? mapJob(row) : null;
}

function resetLoopJobPending(id: string, payloadPatch: Record<string, unknown>): void {
  const job = getLoopJob(id);
  if (!job) return;
  const payload = { ...job.payload, ...payloadPatch, resumedAfterRestart: true };
  getDatabase()
    .prepare(
      `UPDATE loop_job
       SET status = 'pending', error = NULL, started_at = NULL, completed_at = NULL, worker_pid = NULL, payload = ?
       WHERE id = ?`
    )
    .run(JSON.stringify(payload), id);
  updateQueueDepthGauge();
}

/** Recover jobs stuck in running state after crash (skip jobs owned by live workers). */
export function recoverStaleLoopJobs(): number {
  const running = getDatabase()
    .prepare(`SELECT id, work_item_id, worker_pid, job_type FROM loop_job WHERE status = 'running'`)
    .all() as Array<{
    id: string;
    work_item_id: string | null;
    worker_pid: number | null;
    job_type: string;
  }>;

  let recovered = 0;
  for (const row of running) {
    if (isWorkerProcessAlive(row.worker_pid)) continue;

    if (row.job_type === 'workflow_execution') {
      const job = getLoopJob(row.id);
      const executionId = typeof job?.payload.executionId === 'string' ? job.payload.executionId : '';
      const execution = executionId
        ? (getDatabase()
            .prepare(`SELECT status, current_step FROM workflow_execution WHERE id = ?`)
            .get(executionId) as { status: string; current_step: number } | undefined)
        : undefined;
      if (execution && (execution.status === 'active' || execution.status === 'paused')) {
        resetLoopJobPending(row.id, {});
        recovered++;
        continue;
      }
    }

    const item = row.work_item_id ? getWorkItem(row.work_item_id) : null;
    const outputDir = item ? resolveWorkItemOutputDir(item) : '';
    const run = getDatabase()
      .prepare(
        `SELECT started_at FROM loop_run WHERE job_id = ? ORDER BY started_at DESC LIMIT 1`
      )
      .get(row.id) as { started_at: string } | undefined;
    const sinceMs = run ? new Date(run.started_at).getTime() : undefined;
    const resume =
      row.job_type === 'work_item_pipeline' && outputDir && run
        ? findLoopResumePoint(outputDir, sinceMs)
        : null;

    if (resume && item) {
      resetLoopJobPending(row.id, { resume });
      updateWorkItem(item.id, { status: 'in_progress', loopStatus: 'running' });
      logWorkItemActivity({
        workItemId: item.id,
        activityType: 'comment',
        summary:
          resume.phase === 'evals'
            ? `Resuming evals on ${item.key} after restart (review artifact kept)`
            : `Resuming review on ${item.key} after restart (implementation artifact kept)`,
        agentType: item.assignedAgentType,
        metadata: { event: 'loop_resume', phase: resume.phase, iteration: resume.iteration, jobId: row.id },
      });
      recovered++;
      continue;
    }

    failLoopJob(row.id, 'Interrupted by server restart');
    recovered++;

    if (!row.work_item_id || !item || item.status !== 'in_progress') continue;
    updateWorkItem(row.work_item_id, {
      status: 'todo',
      loopStatus: item.loopStatus === 'running' ? 'failed' : 'idle',
    });
    logWorkItemActivity({
      workItemId: row.work_item_id,
      activityType: 'agent_failed',
      summary: `Agent run interrupted on ${item.key} (server restart)`,
      agentType: item.assignedAgentType,
      metadata: { error: 'Interrupted by server restart' },
    });
  }

  updateQueueDepthGauge();
  return recovered;
}

/** Reset work items left in loop_status=running with no active job or loop run. */
export function recoverOrphanedWorkItemLoops(): number {
  const rows = getDatabase()
    .prepare(`SELECT id, key, status FROM work_item WHERE loop_status = 'running'`)
    .all() as Array<{ id: string; key: string; status: string }>;

  let recovered = 0;
  for (const row of rows) {
    if (getActiveJobForWorkItem(row.id)) continue;

    const activeRun = getDatabase()
      .prepare(`SELECT id FROM loop_run WHERE work_item_id = ? AND status = 'running' LIMIT 1`)
      .get(row.id);
    if (activeRun) continue;

    updateWorkItem(row.id, {
      status: row.status === 'in_progress' ? 'todo' : (row.status as WorkItemStatus),
      loopStatus: 'failed',
    });
    logWorkItemActivity({
      workItemId: row.id,
      activityType: 'agent_failed',
      summary: `Loop on ${row.key} was interrupted (no active job)`,
      metadata: { event: 'orphan_loop_recovery' },
    });
    recovered++;
  }

  return recovered;
}

/** Reset work items left in status=in_progress with no active job or running loop. */
export function recoverOrphanedInProgressWorkItems(): number {
  const rows = getDatabase()
    .prepare(`SELECT id, key FROM work_item WHERE status = 'in_progress' AND loop_status != 'running'`)
    .all() as Array<{ id: string; key: string }>;

  let recovered = 0;
  for (const row of rows) {
    if (getActiveJobForWorkItem(row.id)) continue;

    const activeRun = getDatabase()
      .prepare(`SELECT id FROM loop_run WHERE work_item_id = ? AND status = 'running' LIMIT 1`)
      .get(row.id);
    if (activeRun) continue;

    updateWorkItem(row.id, { status: 'todo' });
    logWorkItemActivity({
      workItemId: row.id,
      activityType: 'agent_failed',
      summary: `Work on ${row.key} was interrupted (no active run)`,
      metadata: { event: 'orphan_in_progress_recovery' },
    });
    recovered++;
  }

  return recovered;
}

interface RedisNotifyClient {
  lPush(key: string, value: string): Promise<unknown>;
  quit(): Promise<unknown>;
}

let redisClientPromise: Promise<RedisNotifyClient | null> | null = null;

async function getRedisClient(): Promise<RedisNotifyClient | null> {
  const url = envString('CREWTOPUS_REDIS_URL', 'AGENTHUB_REDIS_URL', 'REDIS_URL');
  if (!url) return null;

  if (!redisClientPromise) {
    redisClientPromise = (async () => {
      try {
        const { createClient } = await import('redis');
        const client = createClient({ url });
        client.on('error', () => {
          /* handled on reconnect attempts */
        });
        await client.connect();
        return client as unknown as RedisNotifyClient;
      } catch {
        redisClientPromise = null;
        return null;
      }
    })();
  }

  return redisClientPromise;
}

/** Optional Redis notify (LPUSH) when AGENTHUB_REDIS_URL is set. */
async function pushToRedis(jobId: string): Promise<void> {
  try {
    const client = await getRedisClient();
    if (!client) return;
    await client.lPush('agenthub:loop:jobs', jobId);
  } catch {
    redisClientPromise = null;
    // Redis is optional; SQLite queue remains source of truth
  }
}

export async function closeRedisClient(): Promise<void> {
  const client = redisClientPromise ? await redisClientPromise.catch(() => null) : null;
  redisClientPromise = null;
  if (client) {
    try {
      await client.quit();
    } catch {
      /* best-effort */
    }
  }
}