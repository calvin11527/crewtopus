import fs from 'fs';
import path from 'path';
import type {
  AgentType,
  LoopStatus,
  WorkflowLoop,
  WorkflowStep,
  WorkItem,
  WorkItemStatus,
} from '../types';
import { resolveLoopIterations } from '../types';
import { broadcast } from '../websocket';
import { now } from '../utils/helpers';
import {
  buildWorkItemContextScope,
  resolveWorkItemOutputDir,
  resolveWorkItemWorkDir,
} from './work-item-context';
import {
  getWorkItem,
  updateWorkItem,
  resolveWorkDir,
  listFilesInDir,
  buildWorkItemAgentPrompt,
  buildAgentSkillsPromptSection,
} from './work-items';
import { logWorkItemActivity } from './work-item-activity';
import {
  runLoopEvals,
  allEvalsPassed,
  defaultWorkItemLoopEvals,
  parseReviewVerdict,
  parseTestingVerdict,
  type ReviewVerdict,
  type EvalResult,
  type LoopEval,
} from './eval-harness';
import {
  createLoopRun,
  updateLoopRun,
  completeLoopRun,
  failLoopRun,
  cancelLoopRun,
  recordLoopStepTrace,
} from './loop-run';
import { incrementCounter } from '../metrics';
import {
  publishLoopOutput,
  writeLoopStepArtifact,
  writeLoopEvalArtifact,
  oneParagraphSummary,
  collectGitDiff,
  readStepArtifactBody,
  writePhaseScratchpad,
} from './loop-output';
import { getWorkspace } from './workspace';
import { persistLogEvent } from './log-events';
import { isLoopCancelled as isLoopCancelRequested, clearLoopCancel } from './loop-cancel';
import { updateAgentStatus } from './agent-registry';
import { ApprovalRequiredError, createApprovalRequest } from './approval-gate';
import { workItemRequestsPlan } from './outbound-pipeline';
import { assertLoopContract } from './loop-contract';

export type { ReviewVerdict };

export type LoopStepPhase = 'implementation' | 'review' | string;

export interface AgentLoopStepResult {
  phase: LoopStepPhase;
  stepName: string;
  agentType: AgentType;
  content: string;
  auditId: string;
  filesCreated: string[];
  loopIteration: number;
}

export interface EscalationRetryContext {
  priorImplementation: string;
  reviewFeedback: string;
  implementAuditId?: string;
  reviewAuditId?: string;
}

export interface AgentLoopOptions {
  maxIterations?: number;
  autoLoop?: boolean;
  jobId?: string;
  workDir?: string;
  maxTokensPerLoop?: number;
  maxDurationMs?: number;
  /** When true, skip heavyweight evals (e.g. test_command) for mock/demo runs. */
  demo?: boolean;
  /** Re-assess existing deliverables without re-implementing. */
  reviewOnly?: boolean;
  /** Seed iteration 1 implement step with prior escalation feedback. */
  escalationContext?: EscalationRetryContext;
  /** Redeem a previously approved high-sensitivity request. */
  approvalId?: string;
  /** The operator already approved the plan for this run. Implement may start. */
  planApproved?: boolean;
  /** Continue a restarted loop from the phase that already has an artifact. */
  resume?: {
    phase: 'review' | 'evals';
    iteration: number;
    implementFile?: string;
    reviewFile?: string;
    testingFile?: string;
  };
}

/** @alias AgentLoopOptions — used by work-item pipeline API */
export type PipelineOptions = AgentLoopOptions;

export interface AgentLoopResult {
  steps: AgentLoopStepResult[];
  reviewVerdict: ReviewVerdict;
  iterations: number;
  loopStatus: LoopStatus;
  workItem?: WorkItem;
  evalResults?: EvalResult[];
  loopRunId?: string;
}

export { parseReviewVerdict };

function emitLoopUpdate(
  workItemId: string,
  loopIteration: number,
  maxLoopIterations: number,
  loopStatus: LoopStatus
): void {
  broadcast({
    type: 'work_item:loop_update',
    payload: { workItemId, loopIteration, maxLoopIterations, loopStatus },
    timestamp: now(),
  });
}

function citeStep(input: { label: string; content: string; artifact?: string; diffStat?: string }): string {
  const lines = [
    input.artifact ? `Artifact: ${input.artifact}` : 'Artifact: (not on disk)',
    `Summary: ${oneParagraphSummary(input.content) || '(empty)'}`,
  ];
  if (input.diffStat) lines.push(`Diff stat:\n${input.diffStat}`);
  return `## ${input.label}\n${lines.join('\n')}`;
}

function buildReviewPrompt(
  item: WorkItem,
  implementOutput: string,
  workDir?: string,
  filesCreated: string[] = [],
  agentId?: string,
  implementArtifact?: string
): string {
  const criteria =
    item.acceptanceCriteria.length > 0
      ? `\nAcceptance criteria:\n${item.acceptanceCriteria.map((c) => `- ${c}`).join('\n')}`
      : '';

  const filesSection =
    workDir && filesCreated.length > 0
      ? `\nFiles created in ${workDir}: ${filesCreated.join(', ')}`
      : workDir
        ? `\nWorking directory: ${workDir}`
        : '';

  const skillsSection = buildAgentSkillsPromptSection(agentId ?? item.assignedAgentId, workDir);
  const diffStat = workDir ? collectGitDiff(workDir).stat : '';

  return (
    `Work item ${item.key}: Review the implementation.\n\n` +
    `## Original task\n${item.title}\n${item.description || ''}${criteria}${skillsSection}\n\n` +
    `${citeStep({
      label: 'Implementation',
      content: implementOutput,
      artifact: implementArtifact,
      diffStat,
    })}${filesSection}\n\n` +
    'The full implementation markdown stays on disk at the artifact path. Do not expect it pasted here.\n' +
    'Review for correctness, security, code quality, and acceptance criteria.\n' +
    'Start your response with exactly APPROVED or CHANGES_REQUESTED on the first line, then detailed feedback.'
  );
}

function buildFixPrompt(
  item: WorkItem,
  priorImplementation: string,
  reviewFeedback: string,
  iteration: number,
  workDir?: string,
  filesInWorkDir: string[] = [],
  agentId?: string,
  artifacts?: { implement?: string; review?: string }
): string {
  const criteria =
    item.acceptanceCriteria.length > 0
      ? `\nAcceptance criteria:\n${item.acceptanceCriteria.map((c) => `- ${c}`).join('\n')}`
      : '';

  const filesSection =
    workDir && filesInWorkDir.length > 0
      ? `\nFiles in ${workDir}: ${filesInWorkDir.join(', ')}`
      : workDir
        ? `\nWorking directory: ${workDir}`
        : '';

  const skillsSection = buildAgentSkillsPromptSection(agentId ?? item.assignedAgentId, workDir);
  const diffStat = workDir ? collectGitDiff(workDir).stat : '';

  return (
    `Work item ${item.key} — iteration ${iteration}: Address reviewer feedback from the previous pass.\n\n` +
    `## Original task\n${item.title}\n${item.description || ''}${criteria}${skillsSection}\n\n` +
    `${citeStep({
      label: 'Prior implementation',
      content: priorImplementation,
      artifact: artifacts?.implement,
      diffStat,
    })}\n\n` +
    `${citeStep({
      label: 'Reviewer feedback',
      content: reviewFeedback,
      artifact: artifacts?.review,
    })}\n\n` +
    `${filesSection}\n\n` +
    'Apply the requested changes in the working directory. The full transcripts stay on disk. Do not only describe fixes — write or update the files.'
  );
}

function buildGenericLoopPrompt(stepPrompt: string, priorResults: string[]): string {
  const prior =
    priorResults.length > 0
      ? `\n\n## Prior step output\n${priorResults.join('\n\n---\n\n')}`
      : '';
  return `${stepPrompt}${prior}`;
}

function resolveStepPhase(step: WorkflowStep, index: number, total: number): LoopStepPhase {
  const configured = step.config?.phase as string | undefined;
  if (configured) return configured;
  if (step.capability === 'review') return 'review';
  if (step.capability === 'testing') return 'testing';
  if (index === total - 1 && total >= 2) return 'review';
  return 'implementation';
}

function checkLoopCancelled(workItemId: string): boolean {
  if (isLoopCancelRequested(workItemId)) return true;
  const item = getWorkItem(workItemId);
  return item?.loopStatus === 'cancelled';
}

function recordIterationDuration(loopId: string, durationMs: number, stepCount: number): void {
  incrementCounter(
    'agenthub_loop_iteration_duration_ms_total',
    'Cumulative loop iteration duration in milliseconds',
    { loop_id: loopId, step_count: String(stepCount) },
    durationMs
  );
}

function checkLoopBudgets(input: {
  loop: WorkflowLoop;
  options: AgentLoopOptions;
  tokensUsed: number;
  startedAtMs: number;
}): { exceeded: boolean; reason?: string } {
  const maxTokens = input.options.maxTokensPerLoop ?? input.loop.maxTokensPerLoop;
  if (maxTokens != null && input.tokensUsed >= maxTokens) {
    return { exceeded: true, reason: `Token budget exhausted (${input.tokensUsed}/${maxTokens})` };
  }
  const maxDuration = input.options.maxDurationMs ?? input.loop.maxDurationMs;
  if (maxDuration != null && Date.now() - input.startedAtMs >= maxDuration) {
    return { exceeded: true, reason: `Duration budget exhausted (${maxDuration}ms)` };
  }
  return { exceeded: false };
}

function resolveFinalState(
  reviewVerdict: ReviewVerdict,
  iteration: number,
  maxIterations: number,
  autoLoop: boolean,
  onExhausted: WorkflowLoop['onExhausted'],
  options?: { evalBlocked?: boolean }
): { status: WorkItemStatus; loopStatus: LoopStatus; needsHumanApproval?: boolean } {
  if (reviewVerdict === 'approved' && !options?.evalBlocked) {
    return { status: 'done', loopStatus: 'approved' };
  }

  // Harness evals failed (eval_pass) — never report done/approved, and never leave
  // review-only runs as misleading idle/todo after a reviewer "APPROVED".
  if (options?.evalBlocked) {
    if (autoLoop && iteration < maxIterations) {
      return { status: 'in_progress', loopStatus: 'running' };
    }
    if (onExhausted === 'fail') {
      return { status: 'todo', loopStatus: 'failed' };
    }
    if (onExhausted === 'human_approval') {
      return { status: 'in_review', loopStatus: 'escalated', needsHumanApproval: true };
    }
    return { status: 'in_review', loopStatus: 'escalated' };
  }

  if (reviewVerdict === 'changes_requested') {
    if (autoLoop && iteration >= maxIterations) {
      if (onExhausted === 'fail') {
        return { status: 'todo', loopStatus: 'failed' };
      }
      if (onExhausted === 'human_approval') {
        return { status: 'in_review', loopStatus: 'escalated', needsHumanApproval: true };
      }
      return { status: 'in_review', loopStatus: 'escalated' };
    }
    if (autoLoop && iteration < maxIterations) {
      return { status: 'in_progress', loopStatus: 'running' };
    }
    // Single-pass / review-only with explicit CHANGES_REQUESTED → escalate so
    // auto-chain can queue a fix loop (idle dead-ends look like "stuck success").
    return { status: 'in_review', loopStatus: 'escalated' };
  }

  return { status: 'in_review', loopStatus: 'idle' };
}

function formatEvalBlockSummary(evalResults: EvalResult[]): string {
  if (evalResults.length === 0) return 'no evals';
  const passed = evalResults.filter((e) => e.passed).length;
  const failed = evalResults.filter((e) => !e.passed);
  const failBits = failed
    .slice(0, 3)
    .map((e) => `${e.evalId}: ${e.details.slice(0, 120)}`)
    .join(' | ');
  return `${passed}/${evalResults.length} passed${failBits ? ` — ${failBits}` : ''}`;
}

function appendEvalFailuresToFeedback(reviewFeedback: string, evalResults: EvalResult[]): string {
  const failed = evalResults.filter((e) => !e.passed);
  if (failed.length === 0) return reviewFeedback;
  const block = [
    '',
    '## Harness eval failures (must fix before the loop can complete)',
    ...failed.map((e) => `- ${e.evalId} (${e.type}): ${e.details}`),
  ].join('\n');
  return `${reviewFeedback || 'Reviewer feedback unavailable.'}${block}`;
}

/** Build a synthetic context scope from loop transcript for human approval. */
function buildLoopEscalationScope(
  item: WorkItem,
  steps: AgentLoopStepResult[],
  evalResults?: EvalResult[]
): import('../types').ContextScope {
  const transcript = steps
    .map((s) => `## ${s.phase} (iter ${s.loopIteration}, ${s.agentType})\n${s.content}`)
    .join('\n\n');
  const evalSection =
    evalResults && evalResults.length > 0
      ? `\n\n## Eval results\n${evalResults.map((e) => `- ${e.evalId}: ${e.passed ? 'PASS' : 'FAIL'} — ${e.details}`).join('\n')}`
      : '';

  return {
    files: [`// loop-transcript.md\n${transcript}${evalSection}`],
    diffs: [],
    symbols: [],
    maxTokens: 8000,
    sensitivityLevel: 1,
  };
}

async function runLoopAgentStep(input: {
  workItemId?: string;
  item?: WorkItem;
  workflowId?: string;
  agentType: AgentType;
  agentId?: string;
  phase: LoopStepPhase;
  stepName: string;
  prompt: string;
  capability: string;
  workDir?: string;
  filesBefore: Set<string>;
  loopIteration: number;
  executionLabel: string;
  deltaSinceMs?: number;
  demo?: boolean;
  approvalId?: string;
}): Promise<{ pipeline: Awaited<ReturnType<typeof import('./outbound-pipeline').executeOutboundPipeline>>; filesCreated: string[] }> {
  const { executeOutboundPipeline } = await import('./outbound-pipeline');
  const resolvedAgentId = input.agentId ?? input.item?.assignedAgentId;

  if (input.workItemId && input.item) {
    logWorkItemActivity({
      workItemId: input.workItemId,
      activityType: 'agent_started',
      summary:
        input.phase === 'review'
          ? `Iteration ${input.loopIteration}: ${input.agentType} review started (auto-triggered after implementation on ${input.item.key})`
          : `Iteration ${input.loopIteration}: ${input.agentType} started ${input.stepName} on ${input.item.key}`,
      agentType: input.agentType,
      agentId: resolvedAgentId,
      metadata: { pipelinePhase: input.phase, loopIteration: input.loopIteration },
    });
  }

  const broadcastPayload: Record<string, unknown> = {
    workItemId: input.workItemId,
    phase: input.phase,
    agentType: input.agentType,
    status: 'started',
    loopIteration: input.loopIteration,
  };

  broadcast({
    type: input.workItemId ? 'work_item:pipeline_step' : 'workflow:step',
    payload: input.workItemId
      ? broadcastPayload
      : {
          stepName: `${input.executionLabel}/${input.phase}`,
          status: 'running',
          loopIteration: input.loopIteration,
        },
    timestamp: now(),
  });

  let contextScope;
  let auditFilePaths: string[] = [];
  let basePath = input.workDir;

  let contextSummary;

  if (input.item) {
    const contextRoot = resolveWorkItemWorkDir(input.item) ?? input.workDir;
    const ctx = buildWorkItemContextScope(input.item, contextRoot, {
      includeDiffs: true,
      loopIteration: input.loopIteration,
      deltaSinceMs: input.deltaSinceMs,
    });
    contextScope = ctx.scope;
    auditFilePaths = ctx.auditFilePaths;
    basePath = ctx.basePath;
    contextSummary = ctx.contextSummary;

    if (ctx.workDirSecretIssues?.length && input.workItemId) {
      logWorkItemActivity({
        workItemId: input.workItemId,
        activityType: 'comment',
        summary: `Pre-outbound secret scan: ${ctx.workDirSecretIssues.length} issue(s) in work dir`,
        metadata: {
          loopIteration: input.loopIteration,
          event: 'work_dir_secret_scan',
          issues: ctx.workDirSecretIssues,
        },
      });
    }
  } else {
    const { buildContextScope } = await import('./context-scope');
    contextScope = buildContextScope({
      filePaths: [],
      basePath: input.workDir,
      includeDiffs: false,
      sensitivityLevel: 0,
    });
  }

  if (resolvedAgentId) updateAgentStatus(resolvedAgentId, 'running');

  let pipeline: Awaited<ReturnType<typeof executeOutboundPipeline>>;
  try {
    pipeline = await executeOutboundPipeline({
      agentType: input.agentType,
      prompt: input.prompt,
      contextScope,
      capability: input.capability,
      agentId: resolvedAgentId,
      workflowId: input.workflowId ?? input.item?.workflowId,
      task: `${input.executionLabel}/${input.phase}/iter${input.loopIteration}`,
      workItemId: input.workItemId,
      pipelinePhase: input.phase,
      loopIteration: input.loopIteration,
      basePath,
      outputDir: input.workDir,
      filePaths: auditFilePaths,
      workspaceId: input.item?.workspaceId,
      contextSummary,
      demo: input.demo,
      allowMockFallback: input.demo === true,
      approvalId: input.approvalId,
    });
    if (resolvedAgentId) updateAgentStatus(resolvedAgentId, 'idle');
  } catch (err) {
    if (resolvedAgentId) {
      updateAgentStatus(resolvedAgentId, err instanceof ApprovalRequiredError ? 'idle' : 'error');
    }
    throw err;
  }

  const filesAfter = listFilesInDir(input.workDir);
  const filesCreated = filesAfter.filter((f) => !input.filesBefore.has(f));
  for (const f of filesCreated) input.filesBefore.add(f);

  if (input.workItemId && input.item) {
    const completedSummary =
      input.phase === 'review'
        ? `Iteration ${input.loopIteration}: ${pipeline.agentType} completed review of ${input.item.key}`
        : filesCreated.length > 0
          ? `Iteration ${input.loopIteration}: ${pipeline.agentType} completed ${input.item.key} — created ${filesCreated.join(', ')}`
          : `Iteration ${input.loopIteration}: ${pipeline.agentType} completed work on ${input.item.key}`;

    logWorkItemActivity({
      workItemId: input.workItemId,
      activityType: 'agent_completed',
      summary: completedSummary,
      agentType: pipeline.fallbackFrom ?? pipeline.agentType,
      agentId: resolvedAgentId,
      auditId: pipeline.auditId,
      metadata: {
        pipelinePhase: input.phase,
        contentLength: pipeline.content.length,
        agentType: pipeline.agentType,
        tokenCount: pipeline.tokenCount,
        workDir: input.workDir ?? null,
        filesCreated,
        autoTriggered: input.phase === 'review',
        loopIteration: input.loopIteration,
        contextFiles: auditFilePaths,
        contextSummary,
      },
    });
  }

  broadcast({
    type: input.workItemId ? 'work_item:pipeline_step' : 'workflow:step',
    payload: input.workItemId
      ? {
          workItemId: input.workItemId,
          phase: input.phase,
          agentType: pipeline.agentType,
          status: 'completed',
          auditId: pipeline.auditId,
          loopIteration: input.loopIteration,
        }
      : {
          stepName: `${input.executionLabel}/${input.phase}`,
          status: 'completed',
          loopIteration: input.loopIteration,
        },
    timestamp: now(),
  });

  return { pipeline, filesCreated };
}

/**
 * Run an implement → review agent loop (WorkflowLoop with until: verdict_approved).
 * Used by work-item pipeline and workflow engine.
 */
export async function runAgentLoop(input: {
  loop: WorkflowLoop;
  workflowId?: string;
  workItemId?: string;
  workDir?: string;
  options?: AgentLoopOptions;
  executionLabel?: string;
  jobId?: string;
  workflowExecutionId?: string;
}): Promise<AgentLoopResult> {
  const { loop, workflowId, workItemId, options = {} } = input;
  const autoLoop = options.autoLoop !== false;
  const executionLabel = input.executionLabel ?? loop.id;

  if (loop.steps.length < 1) {
    throw new Error('Agent loop requires at least one step');
  }

  assertLoopContract(loop);

  const reviewStepIndex = loop.steps.findIndex(
    (s, i) => resolveStepPhase(s, i, loop.steps.length) === 'review'
  );
  const hasReviewStep = reviewStepIndex >= 0;

  const item = workItemId ? getWorkItem(workItemId) : null;
  if (workItemId && !item) throw new Error('Work item not found');

  const maxIterations = resolveLoopIterations({
    explicit: options.maxIterations,
    workItemMax: item?.maxLoopIterations,
    loopMax: loop.maxIterations,
  });

  const workDir =
    input.workDir ??
    input.options?.workDir ??
    (item ? resolveWorkItemOutputDir(item) ?? resolveWorkItemWorkDir(item) : resolveWorkDir());

  const filesBefore = new Set(listFilesInDir(workDir));
  const criteria =
    item && item.acceptanceCriteria.length > 0
      ? `\n\nAcceptance criteria:\n${item.acceptanceCriteria.map((c) => `- ${c}`).join('\n')}`
      : '';

  if (item) {
    updateWorkItem(workItemId!, {
      status: 'in_progress',
      loopStatus: 'running',
      loopIteration: 0,
      maxLoopIterations: maxIterations,
      workflowId: workflowId ?? item.workflowId,
    });
    emitLoopUpdate(workItemId!, 0, maxIterations, 'running');
  }

  const allSteps: AgentLoopStepResult[] = [];
  let iteration = 0;
  let reviewVerdict: ReviewVerdict = 'unknown';
  let loopStatus: LoopStatus = 'running';
  let lastImplementOutput = '';
  let lastReviewFeedback = '';
  let lastImplementArtifact: string | undefined;
  let lastReviewArtifact: string | undefined;
  let lastEvalResults: EvalResult[] = [];
  const scratchpadOn = item?.workspaceId
    ? getWorkspace(item.workspaceId)?.config?.scratchpad === true
    : false;

  const loopRunId = createLoopRun({
    workItemId,
    workflowExecutionId: input.workflowExecutionId,
    loopId: loop.id,
    maxIterations,
    jobId: input.jobId ?? options.jobId,
  });

  const loopStartedAtMs = Date.now();
  let previousIterationStartMs = loopStartedAtMs;
  let tokensUsed = 0;
  let pendingApprovalId = options.approvalId;

  try {
    while (iteration < maxIterations) {
      iteration++;

      const budgetCheck = checkLoopBudgets({ loop, options, tokensUsed, startedAtMs: loopStartedAtMs });
      if (budgetCheck.exceeded) {
        loopStatus = 'escalated';
        incrementCounter('agenthub_loop_escalations_total', 'Loop escalations to human review', {
          loop_id: loop.id,
          reason: 'budget',
        });
        if (workItemId) {
          logWorkItemActivity({
            workItemId,
            activityType: 'comment',
            summary: `Loop budget exceeded: ${budgetCheck.reason}`,
            metadata: { loopId: loop.id, tokensUsed, reason: budgetCheck.reason },
          });
          updateWorkItem(workItemId, { status: 'in_review', loopStatus: 'escalated', loopIteration: iteration });
          emitLoopUpdate(workItemId, iteration, maxIterations, 'escalated');
        }
        completeLoopRun(loopRunId, { iteration, verdict: reviewVerdict, loopStatus: 'escalated' });
        if (workItemId) clearLoopCancel(workItemId);
        return {
          steps: allSteps,
          reviewVerdict,
          iterations: iteration,
          loopStatus,
          workItem: workItemId ? getWorkItem(workItemId)! : undefined,
          evalResults: lastEvalResults,
          loopRunId,
        };
      }

      if (workItemId && checkLoopCancelled(workItemId)) {
        loopStatus = 'cancelled';
        cancelLoopRun(loopRunId);
        if (item) {
          updateWorkItem(workItemId, { status: 'todo', loopStatus: 'cancelled', loopIteration: iteration });
          emitLoopUpdate(workItemId, iteration, maxIterations, 'cancelled');
        }
        clearLoopCancel(workItemId);
        return {
          steps: allSteps,
          reviewVerdict,
          iterations: iteration,
          loopStatus,
          workItem: workItemId ? getWorkItem(workItemId)! : undefined,
          evalResults: lastEvalResults,
          loopRunId,
        };
      }

      if (item) {
        updateWorkItem(workItemId!, { loopIteration: iteration });
        emitLoopUpdate(workItemId!, iteration, maxIterations, 'running');
      }

      const iterationStartedAt = now();
      const iterationStartMs = Date.now();
      const deltaSinceMs = iteration === 1 ? loopStartedAtMs : previousIterationStartMs;
      previousIterationStartMs = iterationStartMs;
      if (workItemId) {
        logWorkItemActivity({
          workItemId,
          activityType: 'comment',
          summary: `Loop iteration ${iteration}/${maxIterations} started`,
          metadata: {
            loopIteration: iteration,
            maxLoopIterations: maxIterations,
            event: 'loop_iteration_started',
            loopId: loop.id,
          },
        });
      }

      const currentItem = item ? getWorkItem(workItemId!)! : undefined;
      const iterationPriorOutputs: string[] = [];
      let iterationImplementOutput = '';
      let iterationImplementFiles: string[] = [];
      let iterationReviewOutput = '';
      let iterationReviewAuditId: string | undefined;
      let iterationImplementAuditId: string | undefined;
      let iterationTestingOutput = '';
      let iterationTestingVerdict = 'na';
      const iterationStepOutputs = new Map<string, string>();

      const resumeHere =
        options.resume && options.resume.iteration === iteration ? options.resume : undefined;
      if (resumeHere?.phase === 'evals') {
        if (resumeHere.implementFile) {
          iterationImplementOutput = readStepArtifactBody(resumeHere.implementFile);
          lastImplementOutput = iterationImplementOutput;
          lastImplementArtifact = resumeHere.implementFile;
        }
        if (resumeHere.reviewFile) {
          iterationReviewOutput = readStepArtifactBody(resumeHere.reviewFile);
          reviewVerdict = parseReviewVerdict(iterationReviewOutput, {
            parser: loop.verdictParser,
            onUnknownVerdict: loop.onUnknownVerdict,
            customRegex: loop.verdictRegex,
          });
          lastReviewFeedback = iterationReviewOutput;
          lastReviewArtifact = resumeHere.reviewFile;
        }
        if (resumeHere.testingFile) {
          iterationTestingOutput = readStepArtifactBody(resumeHere.testingFile);
          iterationTestingVerdict = parseTestingVerdict(iterationTestingOutput);
        }
      }

      for (let stepIdx = 0; stepIdx < loop.steps.length; stepIdx++) {
        if (resumeHere?.phase === 'evals') break;
        if (workItemId && checkLoopCancelled(workItemId)) {
          loopStatus = 'cancelled';
          cancelLoopRun(loopRunId);
          if (item) {
            updateWorkItem(workItemId, { status: 'todo', loopStatus: 'cancelled', loopIteration: iteration });
            emitLoopUpdate(workItemId, iteration, maxIterations, 'cancelled');
          }
          clearLoopCancel(workItemId);
          return {
            steps: allSteps,
            reviewVerdict,
            iterations: iteration,
            loopStatus,
            workItem: workItemId ? getWorkItem(workItemId)! : undefined,
            evalResults: lastEvalResults,
            loopRunId,
          };
        }

        const step = loop.steps[stepIdx];
        const phase = resolveStepPhase(step, stepIdx, loop.steps.length);
        const isPrimaryImplement =
          phase === 'implementation' &&
          (stepIdx === 0 || step.capability === 'implementation' || !hasReviewStep);

        const stepAgentId =
          typeof step.config?.agentId === 'string' ? step.config.agentId : currentItem?.assignedAgentId;

        if (
          resumeHere?.phase === 'review' &&
          phase !== 'review'
        ) {
          if (phase === 'implementation' || isPrimaryImplement) {
            const seeded = resumeHere.implementFile
              ? readStepArtifactBody(resumeHere.implementFile)
              : lastImplementOutput;
            iterationImplementOutput = seeded;
            lastImplementOutput = seeded;
            iterationImplementFiles = listFilesInDir(workDir);
            if (resumeHere.implementFile) lastImplementArtifact = resumeHere.implementFile;
          }
          if (phase === 'testing' && resumeHere.testingFile) {
            iterationTestingOutput = readStepArtifactBody(resumeHere.testingFile);
            iterationTestingVerdict = parseTestingVerdict(iterationTestingOutput);
          }
          continue;
        }

        if (
          currentItem &&
          isPrimaryImplement &&
          iteration === 1 &&
          !options.planApproved &&
          !options.reviewOnly &&
          !resumeHere &&
          workItemRequestsPlan(currentItem.id)
        ) {
          const planPrompt =
            `AGENTHUB_PLAN_PHASE\n\n` +
            `Work item ${currentItem.key}: ${currentItem.title}\n\n` +
            `${currentItem.description || ''}\n\n` +
            'Write a short implementation plan and stop. Do not edit project files yet.\n' +
            'Start the plan with the heading "# Plan".';
          const { pipeline: planResult } = await runLoopAgentStep({
            workItemId,
            item: currentItem,
            workflowId,
            agentType: step.agent,
            agentId: stepAgentId,
            phase: 'plan',
            stepName: 'plan',
            prompt: planPrompt,
            capability: 'plan',
            workDir,
            filesBefore,
            loopIteration: iteration,
            executionLabel,
            deltaSinceMs,
            demo: options.demo,
            approvalId: pendingApprovalId,
          });
          pendingApprovalId = undefined;
          let planFile = workDir ? path.join(workDir, 'plan.md') : undefined;
          if (workDir) {
            fs.mkdirSync(workDir, { recursive: true });
            fs.writeFileSync(path.join(workDir, 'plan.md'), `${planResult.content}\n`, 'utf-8');
            try {
              planFile = writeLoopStepArtifact({
                item: currentItem,
                workDir,
                iteration,
                phase: 'plan',
                stepName: 'plan',
                content: planResult.content,
                auditId: planResult.auditId,
              });
            } catch {
              /* artifact is best-effort; plan.md is the review copy */
            }
          }
          const approval = createApprovalRequest(
            {
              files: [`// plan.md\n${planResult.content}`],
              diffs: [],
              symbols: planFile ? [planFile] : [],
              maxTokens: 8000,
              sensitivityLevel: 1,
            },
            workflowId,
            {
              workItemId,
              loopRunId,
              summary: `Plan review for ${currentItem.key}`,
            }
          );
          throw new ApprovalRequiredError(approval);
        }

        if (options.reviewOnly && phase !== 'review') {
          if (phase === 'implementation') {
            const seeded =
              options.escalationContext?.priorImplementation ||
              lastImplementOutput ||
              iterationPriorOutputs.at(-1) ||
              '';
            iterationImplementOutput = seeded;
            lastImplementOutput = seeded;
            iterationImplementFiles = listFilesInDir(workDir);
          }
          continue;
        }

        let stepPrompt: string;
        if (currentItem) {
          if (phase === 'review') {
            stepPrompt = buildReviewPrompt(
              currentItem,
              iterationImplementOutput || iterationPriorOutputs.at(-1) || '',
              workDir,
              iterationImplementFiles,
              stepAgentId,
              lastImplementArtifact
            );
          } else if (
            isPrimaryImplement &&
            iteration === 1 &&
            options.escalationContext &&
            (options.reviewOnly === false || options.reviewOnly === undefined)
          ) {
            stepPrompt = buildFixPrompt(
              currentItem,
              options.escalationContext.priorImplementation,
              options.escalationContext.reviewFeedback,
              iteration,
              workDir,
              listFilesInDir(workDir),
              stepAgentId,
              { implement: lastImplementArtifact, review: lastReviewArtifact }
            );
          } else if (isPrimaryImplement && iteration === 1) {
            const planPath = workDir ? path.join(workDir, 'plan.md') : '';
            const planNote =
              options.planApproved && planPath && fs.existsSync(planPath)
                ? `\n\nThe operator approved the plan. Read ${planPath} and implement it. Do not paste the plan back.`
                : '';
            stepPrompt = buildWorkItemAgentPrompt(currentItem, criteria, workDir) + planNote;
          } else if (isPrimaryImplement && iteration > 1) {
            stepPrompt = buildFixPrompt(
              currentItem,
              lastImplementOutput,
              lastReviewFeedback,
              iteration,
              workDir,
              listFilesInDir(workDir),
              stepAgentId,
              { implement: lastImplementArtifact, review: lastReviewArtifact }
            );
          } else {
            const basePrompt =
              (step.config?.prompt as string) || `Execute the "${step.name}" step.`;
            stepPrompt =
              buildGenericLoopPrompt(basePrompt, iterationPriorOutputs) +
              buildAgentSkillsPromptSection(stepAgentId, workDir);
          }
        } else {
          stepPrompt = buildGenericLoopPrompt(
            (step.config?.prompt as string) ||
              (phase === 'review'
                ? 'Review the prior output. Start with APPROVED or CHANGES_REQUESTED.'
                : `Execute the "${step.name}" step.`),
            phase === 'review'
              ? [iterationImplementOutput || iterationPriorOutputs.at(-1) || '']
              : iterationPriorOutputs
          );
        }

        const { pipeline: stepResult, filesCreated: stepFiles } = await runLoopAgentStep({
          workItemId,
          item: currentItem,
          workflowId,
          agentType: step.agent,
          agentId: stepAgentId,
          phase,
          stepName: step.name,
          prompt: stepPrompt,
          capability: step.capability || (phase === 'review' ? 'review' : step.name),
          workDir,
          filesBefore,
          loopIteration: iteration,
          executionLabel,
          deltaSinceMs,
          demo: options.demo,
          approvalId: pendingApprovalId,
        });
        pendingApprovalId = undefined;

        iterationPriorOutputs.push(stepResult.content);
        tokensUsed += stepResult.tokenCount ?? 0;

        const stepBudget = checkLoopBudgets({ loop, options, tokensUsed, startedAtMs: loopStartedAtMs });
        if (stepBudget.exceeded) {
          loopStatus = 'escalated';
          incrementCounter('agenthub_loop_escalations_total', 'Loop escalations to human review', {
            loop_id: loop.id,
            reason: 'budget',
          });
          if (workItemId) {
            logWorkItemActivity({
              workItemId,
              activityType: 'comment',
              summary: `Loop budget exceeded mid-iteration: ${stepBudget.reason}`,
              metadata: { loopId: loop.id, tokensUsed, reason: stepBudget.reason, loopIteration: iteration },
            });
            updateWorkItem(workItemId, { status: 'in_review', loopStatus: 'escalated', loopIteration: iteration });
            emitLoopUpdate(workItemId, iteration, maxIterations, 'escalated');
          }
          completeLoopRun(loopRunId, { iteration, verdict: reviewVerdict, loopStatus: 'escalated' });
          if (workItemId) clearLoopCancel(workItemId);
          return {
            steps: allSteps,
            reviewVerdict,
            iterations: iteration,
            loopStatus,
            workItem: workItemId ? getWorkItem(workItemId)! : undefined,
            evalResults: lastEvalResults,
            loopRunId,
          };
        }

        if (phase === 'review') {
          iterationReviewOutput = stepResult.content;
          iterationReviewAuditId = stepResult.auditId;
          reviewVerdict = parseReviewVerdict(stepResult.content, {
            parser: loop.verdictParser,
            onUnknownVerdict: loop.onUnknownVerdict,
            customRegex: loop.verdictRegex,
          });
          lastReviewFeedback = stepResult.content;
        } else if (phase === 'testing') {
          iterationTestingOutput = stepResult.content;
          iterationTestingVerdict = parseTestingVerdict(stepResult.content);
        } else if (isPrimaryImplement) {
          iterationImplementOutput = stepResult.content;
          lastImplementOutput = stepResult.content;
          iterationImplementFiles = stepFiles;
          iterationImplementAuditId = stepResult.auditId;
        }

        iterationStepOutputs.set(step.name, stepResult.content);

        allSteps.push({
          phase,
          stepName: step.name,
          agentType: stepResult.agentType,
          content: stepResult.content,
          auditId: stepResult.auditId,
          filesCreated: stepFiles,
          loopIteration: iteration,
        });

        let stepArtifact: string | undefined;
        if (currentItem && workDir) {
          try {
            stepArtifact = writeLoopStepArtifact({
              item: currentItem,
              workDir,
              iteration,
              phase,
              stepName: step.name,
              content: stepResult.content,
              auditId: stepResult.auditId,
            });
            if (phase === 'review') lastReviewArtifact = stepArtifact;
            else if (isPrimaryImplement || phase === 'implementation') lastImplementArtifact = stepArtifact;
            updateLoopRun(loopRunId, { phase, lastStepFile: stepArtifact, iteration });
            if (scratchpadOn) {
              writePhaseScratchpad({
                outputDir: resolveWorkItemOutputDir(currentItem) || workDir,
                phase,
                iteration,
                content: stepResult.content,
                filesTouched: stepFiles,
              });
            }
          } catch {
            /* artifact write is best-effort */
          }
        }

        try {
          recordLoopStepTrace({
            workItemId,
            loopRunId,
            iteration,
            phase,
            stepName: step.name,
            agentType: stepResult.agentType,
            artifactPath: stepArtifact,
            tokenCount: stepResult.tokenCount,
            tokenSource: stepResult.tokenSource ?? 'estimate',
          });
          if (workItemId) {
            persistLogEvent({
              workItemId,
              agentType: stepResult.agentType,
              severity: 'info',
              source: 'loop-step',
              message: `${currentItem?.key ?? workItemId} iter ${iteration} ${phase}/${step.name}`,
              metadata: {
                iteration,
                phase,
                stepName: step.name,
                artifactPath: stepArtifact,
                tokenCount: stepResult.tokenCount,
                tokenSource: stepResult.tokenSource ?? 'estimate',
                auditId: stepResult.auditId,
              },
            });
          }
        } catch {
          /* trace is best-effort */
        }
      }

      if (!hasReviewStep && loop.until === 'verdict_approved') {
        reviewVerdict = 'unknown';
      }

      const hasTestingStep = loop.steps.some(
        (s, i) => resolveStepPhase(s, i, loop.steps.length) === 'testing'
      );
      const testingBlocked =
        hasTestingStep &&
        !options.reviewOnly &&
        (iterationTestingVerdict === 'fail' || iterationTestingVerdict === 'unknown');

      const evals: LoopEval[] =
        loop.evals ??
        (loop.until === 'eval_pass' && currentItem
          ? defaultWorkItemLoopEvals(currentItem, { demo: options.demo })
          : []);

      const matchStepName =
        loop.untilMatchStep ??
        (loop.until === 'step_output_match' ? loop.steps[loop.steps.length - 1]?.name : undefined);
      const matchContent = matchStepName ? iterationStepOutputs.get(matchStepName) ?? '' : '';

      lastEvalResults =
        evals.length > 0
          ? runLoopEvals(
              evals.map((e) =>
                e.type === 'step_output_match'
                  ? {
                      ...e,
                      config: {
                        ...e.config,
                        content:
                          (typeof e.config?.step === 'string'
                            ? iterationStepOutputs.get(e.config.step)
                            : undefined) ??
                          matchContent ??
                          iterationReviewOutput,
                      },
                    }
                  : e
              ),
              {
                workItem: currentItem,
                workDir,
                reviewContent: iterationReviewOutput,
                reviewVerdict,
              }
            )
          : [];

      for (const ev of lastEvalResults) {
        incrementCounter('agenthub_loop_eval_total', 'Loop harness eval outcomes', {
          loop_id: loop.id,
          eval_id: ev.evalId,
          type: ev.type,
          passed: ev.passed ? 'true' : 'false',
        });
      }

      if (workItemId && lastEvalResults.length > 0) {
        logWorkItemActivity({
          workItemId,
          activityType: 'comment',
          summary: `Evals: ${lastEvalResults.filter((e) => e.passed).length}/${lastEvalResults.length} passed`,
          metadata: {
            loopIteration: iteration,
            event: 'loop_eval_completed',
            evalResults: lastEvalResults,
            loopId: loop.id,
            testingVerdict: iterationTestingVerdict,
          },
        });
      }

      if (currentItem && workDir && lastEvalResults.length > 0) {
        try {
          const evalArtifact = writeLoopEvalArtifact({
            item: currentItem,
            workDir,
            iteration,
            evalResults: lastEvalResults,
            reviewVerdict,
            testingVerdict: iterationTestingVerdict,
          });
          recordLoopStepTrace({
            workItemId,
            loopRunId,
            iteration,
            phase: 'evals',
            stepName: 'evals',
            evalIds: lastEvalResults.map((e) => e.evalId),
            artifactPath: evalArtifact,
            tokenSource: 'estimate',
          });
        } catch {
          /* best-effort */
        }
      }

      updateLoopRun(loopRunId, {
        iteration,
        verdict: reviewVerdict,
        loopStatus: 'running',
        evalSummary: formatEvalBlockSummary(lastEvalResults),
        testingVerdict: iterationTestingVerdict,
      });

      const iterationDurationMs = Date.now() - iterationStartMs;
      recordIterationDuration(loop.id, iterationDurationMs, loop.steps.length);

      const evalsPassed = evals.length === 0 || allEvalsPassed(lastEvalResults);
      const stepOutputMatched =
        loop.until !== 'step_output_match' ||
        (typeof loop.untilMatchPattern === 'string' &&
          (() => {
            try {
              return new RegExp(loop.untilMatchPattern, 'im').test(matchContent);
            } catch {
              return false;
            }
          })());

      const evalBlocked =
        (loop.until === 'eval_pass' && !evalsPassed) ||
        (loop.until === 'step_output_match' && !stepOutputMatched) ||
        testingBlocked;
      const evalSummary = formatEvalBlockSummary(lastEvalResults);

      if (workItemId) {
        const iterationOutcome = evalBlocked
          ? testingBlocked
            ? `${reviewVerdict} (tester ${iterationTestingVerdict === 'unknown' ? 'UNKNOWN' : 'FAIL'})`
            : `${reviewVerdict} (evals blocked: ${evalSummary})`
          : reviewVerdict;
        logWorkItemActivity({
          workItemId,
          activityType: 'comment',
          summary: `Loop iteration ${iteration}/${maxIterations} finished → ${iterationOutcome}`,
          metadata: {
            loopIteration: iteration,
            maxLoopIterations: maxIterations,
            verdict: reviewVerdict,
            testingVerdict: iterationTestingVerdict,
            evalsPassed,
            evalBlocked,
            testingBlocked,
            event: 'loop_iteration_completed',
            implementAuditId: iterationImplementAuditId,
            reviewAuditId: iterationReviewAuditId,
            startedAt: iterationStartedAt,
            completedAt: now(),
            loopId: loop.id,
            evalResults: lastEvalResults,
            stepCount: loop.steps.length,
            tokensUsed,
            durationMs: iterationDurationMs,
          },
        });
      }

      const loopSucceeded =
        !testingBlocked &&
        (loop.until === 'eval_pass'
          ? evalsPassed
          : loop.until === 'step_output_match'
            ? stepOutputMatched
            : loop.until === 'verdict_approved' && reviewVerdict === 'approved');

      if (loopSucceeded) {
        loopStatus = 'approved';
        incrementCounter('agenthub_loop_iterations_total', 'Total loop iterations completed', {
          loop_id: loop.id,
          outcome: 'approved',
        });
        if (item) {
          updateWorkItem(workItemId!, { status: 'done', loopStatus: 'approved', loopIteration: iteration });
          emitLoopUpdate(workItemId!, iteration, maxIterations, 'approved');
          try {
            publishLoopOutput(getWorkItem(workItemId!) ?? item, lastEvalResults);
          } catch {
            /* artifact publish is best-effort */
          }
        }
        completeLoopRun(loopRunId, {
          iteration,
          verdict: reviewVerdict,
          loopStatus: 'approved',
          evalSummary,
          testingVerdict: iterationTestingVerdict,
        });
        break;
      }

      // Surface harness / tester failures to the next implement pass even when review said APPROVED.
      if (evalBlocked) {
        lastReviewFeedback = appendEvalFailuresToFeedback(
          lastReviewFeedback || iterationReviewOutput,
          lastEvalResults
        );
        if (testingBlocked) {
          const unknown = iterationTestingVerdict === 'unknown';
          lastReviewFeedback = [
            lastReviewFeedback,
            '',
            unknown
              ? '## Tester step did not report PASS or FAIL (unknown is not a pass)'
              : '## Tester step failed (must PASS before the loop can complete)',
            iterationTestingOutput.slice(0, 400) || (unknown ? 'Tester output had no PASS/FAIL.' : 'Tester reported FAIL.'),
          ].join('\n');
        }
        if (loop.until === 'step_output_match' && !stepOutputMatched) {
          lastReviewFeedback = [
            lastReviewFeedback,
            '',
            `## Step output did not match /${loop.untilMatchPattern}/`,
            `Step: ${matchStepName ?? '(last)'}`,
            matchContent.slice(0, 800) || '(empty)',
          ].join('\n');
        }
      }

      const needsAnotherPass =
        testingBlocked ||
        (loop.until === 'eval_pass'
          ? !evalsPassed
          : loop.until === 'step_output_match'
            ? !stepOutputMatched
            : reviewVerdict === 'changes_requested');

      const shouldContinue = autoLoop && needsAnotherPass && iteration < maxIterations;

      if (!shouldContinue) {
        const effectiveVerdict: ReviewVerdict =
          evalBlocked && reviewVerdict === 'approved'
            ? 'changes_requested'
            : reviewVerdict;

        const final = item
          ? resolveFinalState(effectiveVerdict, iteration, maxIterations, autoLoop, loop.onExhausted, {
              evalBlocked,
            })
          : {
              status: 'in_review' as WorkItemStatus,
              loopStatus:
                evalBlocked || reviewVerdict === 'changes_requested'
                  ? loop.onExhausted === 'fail'
                    ? ('failed' as LoopStatus)
                    : ('escalated' as LoopStatus)
                  : ('idle' as LoopStatus),
            };

        loopStatus = final.loopStatus;
        if (final.loopStatus === 'escalated') {
          incrementCounter('agenthub_loop_escalations_total', 'Loop escalations to human review', {
            loop_id: loop.id,
          });
        }
        if (item && evalBlocked) {
          logWorkItemActivity({
            workItemId: workItemId!,
            activityType: 'comment',
            summary:
              reviewVerdict === 'approved'
                ? `Blocked: reviewer APPROVED but harness evals failed (${evalSummary}) — loop ${final.loopStatus}`
                : `Blocked on harness evals (${evalSummary}) — loop ${final.loopStatus}`,
            metadata: {
              event: 'loop_eval_blocked',
              loopRunId,
              loopId: loop.id,
              reviewVerdict,
              loopStatus: final.loopStatus,
              evalResults: lastEvalResults,
              evalsPassed: false,
            },
          });
        }
        if (item && final.needsHumanApproval) {
          const { createApprovalRequest } = await import('./approval-gate');
          createApprovalRequest(
            buildLoopEscalationScope(item, allSteps, lastEvalResults),
            item.workflowId,
            {
              workItemId: workItemId!,
              loopRunId: loopRunId,
              summary: evalBlocked
                ? `Harness evals blocked ${item.key} after ${iteration} iteration(s) — human review required`
                : `Loop exhausted after ${iteration} iteration(s) on ${item.key} — human review required`,
            }
          );
          logWorkItemActivity({
            workItemId: workItemId!,
            activityType: 'comment',
            summary: `Loop escalated to human approval after ${iteration} iteration(s)`,
            metadata: { loopRunId, loopId: loop.id, reviewVerdict, evalBlocked },
          });
        }
        if (item) {
          updateWorkItem(workItemId!, {
            status: final.status,
            loopStatus: final.loopStatus,
            loopIteration: iteration,
          });
          emitLoopUpdate(workItemId!, iteration, maxIterations, final.loopStatus);
        }
        completeLoopRun(loopRunId, { iteration, verdict: reviewVerdict, loopStatus: final.loopStatus });
        break;
      }
    }

    if (workItemId) {
      const finishedSummary =
        loopStatus === 'approved'
          ? `Pipeline finished after ${iteration} iteration(s): approved (loop: approved)`
          : `Pipeline finished after ${iteration} iteration(s): review=${reviewVerdict}, loop=${loopStatus}` +
            (lastEvalResults.length
              ? `, evals ${formatEvalBlockSummary(lastEvalResults)}`
              : '');
      logWorkItemActivity({
        workItemId,
        activityType: 'comment',
        summary: finishedSummary,
        metadata: {
          reviewVerdict,
          loopStatus,
          iterations: iteration,
          loopId: loop.id,
          tokensUsed,
          evalResults: lastEvalResults,
          event: 'pipeline_finished',
        },
      });
      clearLoopCancel(workItemId);
    }

    return {
      steps: allSteps,
      reviewVerdict,
      iterations: iteration,
      loopStatus,
      workItem: workItemId ? getWorkItem(workItemId)! : undefined,
      evalResults: lastEvalResults,
      loopRunId,
    };
  } catch (err) {
    if (err instanceof ApprovalRequiredError) {
      if (workItemId) clearLoopCancel(workItemId);
      if (workItemId && item) {
        logWorkItemActivity({
          workItemId,
          activityType: 'comment',
          summary: `Awaiting approval for ${item.key} (sensitivity ${err.approvalRequest.sensitivityLevel})`,
          metadata: {
            event: 'approval_required',
            approvalId: err.approvalRequest.id,
            loopId: loop.id,
            loopIteration: iteration,
            sensitivityLevel: err.approvalRequest.sensitivityLevel,
          },
        });
        updateWorkItem(workItemId, {
          status: 'in_review',
          loopStatus: 'awaiting_approval',
          loopIteration: iteration,
        });
        emitLoopUpdate(workItemId, iteration, maxIterations, 'awaiting_approval');
      }
      completeLoopRun(loopRunId, {
        iteration,
        verdict: reviewVerdict,
        loopStatus: 'awaiting_approval',
      });
      throw err;
    }
    failLoopRun(loopRunId, (err as Error).message);
    if (workItemId) clearLoopCancel(workItemId);
    if (workItemId && item) {
      logWorkItemActivity({
        workItemId,
        activityType: 'agent_failed',
        summary: `Pipeline failed on ${item.key}: ${(err as Error).message}`,
        metadata: { loopId: loop.id, error: (err as Error).message, loopIteration: iteration },
      });
      updateWorkItem(workItemId, { status: 'todo', loopStatus: 'failed', loopIteration: iteration });
      emitLoopUpdate(workItemId, iteration, maxIterations, 'failed');
    }
    throw err;
  }
}