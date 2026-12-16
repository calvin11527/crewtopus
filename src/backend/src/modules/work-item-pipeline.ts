import type { LoopStatus, WorkflowDefinition, WorkflowLoop, WorkItem } from '../types';
import { resolveSprintAgent } from './sprint-team';
import { createWorkflow, getWorkflow, listWorkflows, updateWorkflow } from './workflow-engine';
import { createWorkItem, getWorkItem } from './work-items';
import { listWorkItemActivity } from './work-item-activity';
import { parseReviewVerdict, type ReviewVerdict } from './eval-harness';
import {
  runAgentLoop,
  type AgentLoopStepResult,
  type PipelineOptions,
} from './loop-engine';
import {
  buildLoopRetryPayload,
  enqueueLoopRetry,
  type LoopRetryPayload,
  type LoopRetryMode,
} from './loop-retry';

export const GROK_COPILOT_WORKFLOW_NAME = 'Grok implement → Copilot review';
export const MOCK_DEMO_WORKFLOW_NAME = 'Mock implement → Mock review (demo)';
const LEGACY_GROK_CLAUDE_WORKFLOW_NAME = 'Grok implement → Claude review';
export const PIPELINE_REVIEWER_AGENT = 'copilot' as const;

export type { AgentLoopStepResult as PipelineStepResult, ReviewVerdict, PipelineOptions };
export type { LoopRetryPayload, LoopRetryMode };
export { parseReviewVerdict, enqueueLoopRetry, buildLoopRetryPayload };

export interface PipelineResult {
  item: WorkItem;
  steps: AgentLoopStepResult[];
  reviewVerdict: ReviewVerdict;
  iterations: number;
  loopStatus: LoopStatus;
  evalResults?: import('./eval-harness').EvalResult[];
  loopRunId?: string;
}

export interface LoopIterationRecord {
  id: string;
  iteration: number;
  verdict?: ReviewVerdict;
  implementAuditId?: string;
  reviewAuditId?: string;
  startedAt: string;
  completedAt?: string;
}

export interface WorkItemLoopHistory {
  workItemId: string;
  loopIteration: number;
  maxLoopIterations: number;
  loopStatus: LoopStatus;
  iterations: LoopIterationRecord[];
}

function grokCopilotWorkflowDefinition(): WorkflowDefinition {
  return {
    name: GROK_COPILOT_WORKFLOW_NAME,
    steps: [],
    loops: [
      {
        id: 'grok-copilot',
        until: 'eval_pass',
        maxIterations: 1,
        onExhausted: 'escalate',
        verdictParser: 'approved_changes_requested',
        evals: [
          { id: 'verdict', type: 'verdict_parse', config: { required: 'approved' } },
          { id: 'tests', type: 'test_command', config: { detect: true, useRepoRoot: true, skipIfNoRepo: true } },
          { id: 'git_diff', type: 'git_diff', config: { skipIfNoRepo: true } },
        ],
        steps: [
          {
            name: 'grok_implementation',
            agent: 'grok',
            capability: 'implementation',
            config: {
              prompt:
                'Implement the requested improvements. Write all files to the working directory. ' +
                'Do not only describe changes — apply them with file tools.',
            },
          },
          {
            name: 'test_validation',
            agent: 'copilot',
            capability: 'testing',
            config: {
              prompt:
                'Run or write tests for the implementation in the prior step. ' +
                'Start your response with exactly PASS or FAIL on the first line, then a short summary. ' +
                'The harness treats FAIL as a hard gate (same as CHANGES_REQUESTED).',
            },
          },
          {
            name: 'copilot_review',
            agent: 'copilot',
            capability: 'review',
            config: {
              prompt:
                'Review the implementation in the prior step output and any files in context. ' +
                'Start with APPROVED or CHANGES_REQUESTED, then give detailed feedback.',
            },
          },
        ],
      },
    ],
  };
}

function mockDemoWorkflowDefinition(): WorkflowDefinition {
  // Verdict-only success path: mock review always returns APPROVED, so first-run
  // demos finish as loopStatus=approved / status=done (not escalated by AC evals).
  return {
    name: MOCK_DEMO_WORKFLOW_NAME,
    steps: [],
    loops: [
      {
        id: 'mock-demo',
        until: 'verdict_approved',
        maxIterations: 1,
        onExhausted: 'escalate',
        verdictParser: 'approved_changes_requested',
        evals: [{ id: 'verdict', type: 'verdict_parse', config: { required: 'approved' } }],
        steps: [
          {
            name: 'mock_implementation',
            agent: 'mock',
            capability: 'implementation',
            config: {
              prompt:
                'Implement the requested improvements. Write all files to the working directory. ' +
                'Do not only describe changes — apply them with file tools.',
            },
          },
          {
            name: 'mock_testing',
            agent: 'mock',
            capability: 'testing',
            config: {
              prompt:
                'Run or write tests for the implementation in the prior step. ' +
                'Start your response with exactly PASS or FAIL on the first line, then a short summary. ' +
                'The harness treats FAIL as a hard gate (same as CHANGES_REQUESTED).',
            },
          },
          {
            name: 'mock_review',
            agent: 'mock',
            capability: 'review',
            config: {
              prompt:
                'Review the implementation in the prior step output and any files in context. ' +
                'Start with APPROVED or CHANGES_REQUESTED, then give detailed feedback.',
            },
          },
        ],
      },
    ],
  };
}

function getGrokCopilotLoop() {
  const workflowId = ensureGrokCopilotWorkflow();
  const workflow = getWorkflow(workflowId);
  const loop = workflow?.definition.loops?.[0];
  if (!loop) throw new Error('Grok → Copilot workflow loop not configured');
  return { workflowId, loop };
}

function getMockDemoLoop() {
  const workflows = listWorkflows();
  const definition = mockDemoWorkflowDefinition();
  const existing = workflows.find((w) => w.name === MOCK_DEMO_WORKFLOW_NAME);
  const workflowId = existing
    ? (updateWorkflow(existing.id, { definition }), existing.id)
    : createWorkflow(MOCK_DEMO_WORKFLOW_NAME, definition).id;
  const loop = getWorkflow(workflowId)?.definition.loops?.[0];
  if (!loop) throw new Error('Mock demo workflow loop not configured');
  return { workflowId, loop };
}

/** Apply sprint team staffing to workflow loop agent types. */
export function applySprintTeamToLoop(loop: WorkflowLoop, sprintId?: string): WorkflowLoop {
  if (!sprintId) return loop;

  const developer = resolveSprintAgent(sprintId, 'developer');
  const reviewer = resolveSprintAgent(sprintId, 'reviewer');
  const tester = resolveSprintAgent(sprintId, 'tester');

  const steps = loop.steps.map((step) => {
    const cap = step.capability ?? '';
    if (cap === 'implementation' && developer) {
      return { ...step, agent: developer.type, config: { ...step.config, agentId: developer.id } };
    }
    if (cap === 'review' && reviewer) {
      return { ...step, agent: reviewer.type, config: { ...step.config, agentId: reviewer.id } };
    }
    if (cap === 'testing' && tester) {
      return { ...step, agent: tester.type, config: { ...step.config, agentId: tester.id } };
    }
    return step;
  });

  return { ...loop, steps };
}

function resolvePipelineLoopOptions(
  options: PipelineOptions & LoopRetryPayload & { demo?: boolean }
): PipelineOptions & { demo?: boolean } {
  const reviewOnly = options.retryMode === 'review_only' || options.reviewOnly;
  return {
    ...options,
    reviewOnly,
    escalationContext: options.escalationContext,
    maxIterations: options.maxIterations,
    autoLoop: options.autoLoop,
    demo: options.demo,
  };
}

/** Run Grok implementation → Copilot review loop via the shared loop engine. */
export async function runWorkItemPipeline(
  id: string,
  options: PipelineOptions & LoopRetryPayload & { demo?: boolean } = {}
): Promise<PipelineResult> {
  const item = getWorkItem(id);
  const { workflowId, loop: baseLoop } = options.demo ? getMockDemoLoop() : getGrokCopilotLoop();
  // Demo mode keeps pure mock agents so quota/CLI issues never block first-run.
  const loop = options.demo ? baseLoop : applySprintTeamToLoop(baseLoop, item?.sprintId);
  const loopOptions = resolvePipelineLoopOptions(options);
  if (options.approvalId && !loopOptions.planApproved) {
    const { getApprovalRequest } = await import('./approval-gate');
    const approval = getApprovalRequest(options.approvalId);
    if (approval?.summary?.startsWith('Plan review')) {
      loopOptions.planApproved = true;
    }
  }
  const result = await runAgentLoop({
    loop,
    workflowId,
    workItemId: id,
    workDir: options.workDir,
    options: loopOptions,
    jobId: options.jobId,
    executionLabel: options.demo ? 'mock-demo' : 'grok-copilot',
  });

  return {
    item: result.workItem!,
    steps: result.steps,
    reviewVerdict: result.reviewVerdict,
    iterations: result.iterations,
    loopStatus: result.loopStatus,
    evalResults: result.evalResults,
    loopRunId: result.loopRunId,
  };
}

/** Reviewer harness pass on escalated deliverables; chains into implement loop when still blocked. */
export async function runWorkItemReviewRetry(
  id: string,
  options: { jobId?: string; autoChainFix?: boolean } = {}
): Promise<PipelineResult & { chainedJobId?: string }> {
  const item = getWorkItem(id);
  if (!item) throw new Error('Work item not found');

  const priorLoopStatus = item.loopStatus;
  const { workflowId } = getGrokCopilotLoop();
  const payload = buildLoopRetryPayload(id, priorLoopStatus, {
    retryMode: 'review_only',
    autoLoop: false,
    maxIterations: 1,
    autoChainFix: options.autoChainFix,
  });

  const result = await runWorkItemPipeline(id, {
    ...payload,
    jobId: options.jobId,
  });

  const evalsBlocked = (result.evalResults ?? []).some((e) => !e.passed);
  const shouldChain =
    payload.autoChainFix !== false &&
    result.loopStatus !== 'approved' &&
    (result.reviewVerdict === 'changes_requested' ||
      result.loopStatus === 'escalated' ||
      result.loopStatus === 'failed' ||
      evalsBlocked);

  if (shouldChain) {
    const summary =
      result.reviewVerdict === 'approved' && evalsBlocked
        ? `${item.key}: reviewer APPROVED but harness evals failed — developer fix loop auto-queued`
        : `${item.key}: review requested changes — developer fix loop auto-queued`;
    const chained = enqueueLoopRetry(id, workflowId, {
      retryMode: 'escalation_continue',
      orchestrator: 'review_retry_chain',
      summary,
    });
    return { ...result, chainedJobId: chained.job.id };
  }

  return result;
}

export { enqueueWorkItemPipeline, getLoopJob } from './job-queue';

/** Summarize loop iteration history from work item activity. */
export function getWorkItemLoopHistory(workItemId: string): WorkItemLoopHistory {
  const item = getWorkItem(workItemId);
  if (!item) throw new Error('Work item not found');

  const activity = listWorkItemActivity(workItemId, 200);
  const iterations: LoopIterationRecord[] = [];

  for (const entry of activity) {
    if (entry.metadata?.event !== 'loop_iteration_completed') continue;
    const iter = entry.metadata.loopIteration ?? entry.metadata.iteration;
    if (typeof iter !== 'number') continue;

    iterations.push({
      id: entry.id,
      iteration: iter,
      verdict: entry.metadata.verdict as ReviewVerdict | undefined,
      implementAuditId: entry.metadata.implementAuditId as string | undefined,
      reviewAuditId: entry.metadata.reviewAuditId as string | undefined,
      startedAt: (entry.metadata.startedAt as string) || entry.createdAt,
      completedAt: entry.metadata.completedAt as string | undefined,
    });
  }

  return {
    workItemId,
    loopIteration: item.loopIteration,
    maxLoopIterations: item.maxLoopIterations,
    loopStatus: item.loopStatus,
    iterations: iterations.sort((a, b) => a.iteration - b.iteration),
  };
}

/** Ensure the Grok → Copilot workflow template exists (migrates legacy Claude workflow). */
export function ensureGrokCopilotWorkflow(): string {
  const workflows = listWorkflows();
  const definition = grokCopilotWorkflowDefinition();

  const current = workflows.find((w) => w.name === GROK_COPILOT_WORKFLOW_NAME);
  if (current) {
    updateWorkflow(current.id, { definition });
    return current.id;
  }

  const legacy = workflows.find((w) => w.name === LEGACY_GROK_CLAUDE_WORKFLOW_NAME);
  if (legacy) {
    updateWorkflow(legacy.id, { name: GROK_COPILOT_WORKFLOW_NAME, definition });
    return legacy.id;
  }

  return createWorkflow(GROK_COPILOT_WORKFLOW_NAME, definition).id;
}

/** @deprecated Use ensureGrokCopilotWorkflow */
export const ensureGrokClaudeWorkflow = ensureGrokCopilotWorkflow;

/** Create a demo work item for the multi-agent (mock-friendly) pipeline. */
export function createAgentHubImprovementTask(sprintId?: string): WorkItem {
  return createWorkItem({
    type: 'task',
    title: 'Demo: mock crew suggests project improvements',
    description:
      'Welcome multi-agent demo. In mock mode, implement → test → review runs without paid CLIs. ' +
      'With real adapters, review the codebase and document findings in `improvements.md` ' +
      '(bugs, UX, multi-agent orchestration, tests). Keep changes scoped and safe.',
    assignedAgentType: 'mock',
    sprintId,
    status: 'todo',
    acceptanceCriteria: [
      'Mock or real implementation step completes',
      'Test step reports PASS (or equivalent)',
      'Review returns APPROVED or clear CHANGES_REQUESTED',
    ],
  });
}