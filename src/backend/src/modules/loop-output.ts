import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import type { WorkItem } from '../types';
import type { EvalResult, ReviewVerdict } from './eval-harness';
import { resolveWorkItemOutputDir, resolveWorkItemWorkDir, hasLinkedRepository } from './work-item-context';
import { logWorkItemActivity } from './work-item-activity';

const GIT_TIMEOUT_MS = 15_000;
const DIFF_PREVIEW_CHARS = 8_000;

export interface GitDiffSnapshot {
  repoRoot: string;
  hasRepo: boolean;
  dirty: boolean;
  stat: string;
  diffPreview: string;
  changedFiles: string[];
}

function git(repoRoot: string, args: string[]): string {
  return execFileSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf-8',
    timeout: GIT_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString();
}

function resolveGitRoot(start: string): string | null {
  if (!start || !fs.existsSync(start)) return null;
  try {
    const top = git(start, ['rev-parse', '--show-toplevel']).trim();
    return top || null;
  } catch {
    return null;
  }
}

/** Capture `git status` / `git diff` for a work item or directory. */
export function collectGitDiff(root?: string): GitDiffSnapshot {
  const repoRoot = root ? resolveGitRoot(root) : null;
  if (!repoRoot) {
    return {
      repoRoot: root ?? '',
      hasRepo: false,
      dirty: false,
      stat: '',
      diffPreview: '',
      changedFiles: [],
    };
  }

  let stat = '';
  let diff = '';
  let nameOnly = '';
  try {
    stat = git(repoRoot, ['diff', '--stat', 'HEAD']).trim();
    nameOnly = git(repoRoot, ['diff', '--name-only', 'HEAD']).trim();
    diff = git(repoRoot, ['diff', 'HEAD']).trim();
  } catch {
    /* unborn HEAD or empty repo */
  }

  if (!stat && !nameOnly) {
    try {
      const porcelain = git(repoRoot, ['status', '--porcelain']).trim();
      if (porcelain) {
        nameOnly = porcelain
          .split('\n')
          .map((line) => line.slice(3).trim())
          .filter(Boolean)
          .join('\n');
        stat = porcelain;
      }
    } catch {
      /* ignore */
    }
  }

  const changedFiles = nameOnly ? nameOnly.split('\n').map((l) => l.trim()).filter(Boolean) : [];
  return {
    repoRoot,
    hasRepo: true,
    dirty: changedFiles.length > 0 || Boolean(stat),
    stat,
    diffPreview: diff.slice(0, DIFF_PREVIEW_CHARS),
    changedFiles,
  };
}

export interface LoopOutputArtifact {
  outputPath: string;
  diff: GitDiffSnapshot;
  prUrl?: string;
}

function writeArtifact(outputDir: string, item: WorkItem, diff: GitDiffSnapshot, evals?: EvalResult[]): string {
  const lines = [
    `# Loop output — ${item.key}`,
    '',
    `Title: ${item.title}`,
    `Status: ${item.status} / ${item.loopStatus}`,
    '',
    '## Git diff',
  ];
  if (!diff.hasRepo) {
    lines.push('No git repository at the work item root.');
  } else if (!diff.dirty) {
    lines.push(`Repo: ${diff.repoRoot}`, 'Working tree clean (no diff vs HEAD).');
  } else {
    lines.push(`Repo: ${diff.repoRoot}`, '', '### Stat', '```', diff.stat || '(no --stat output)', '```');
    if (diff.changedFiles.length) {
      lines.push('', '### Files', ...diff.changedFiles.map((f) => `- ${f}`));
    }
    if (diff.diffPreview) {
      lines.push('', '### Diff (truncated)', '```diff', diff.diffPreview, '```');
    }
  }

  if (evals && evals.length > 0) {
    lines.push('', '## Evals');
    for (const ev of evals) {
      lines.push(`- ${ev.passed ? 'PASS' : 'FAIL'} ${ev.evalId} (${ev.type}): ${ev.details}`);
    }
  }

  const outputPath = path.join(outputDir, 'LOOP_OUTPUT.md');
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(outputPath, `${lines.join('\n')}\n`, 'utf-8');
  return outputPath;
}

function maybeCreatePullRequest(item: WorkItem, diff: GitDiffSnapshot): string | undefined {
  if (process.env.CREWTOPUS_CREATE_PR !== 'true' && process.env.AGENTHUB_CREATE_PR !== 'true') {
    return undefined;
  }
  if (!diff.hasRepo || !diff.dirty) return undefined;

  try {
    const title = `${item.key}: ${item.title}`.slice(0, 80);
    const body = `Automated Crewtopus loop output for ${item.key}.\n`;
    const stdout = execFileSync(
      'gh',
      ['pr', 'create', '--title', title, '--body', body],
      {
        cwd: diff.repoRoot,
        encoding: 'utf-8',
        timeout: 30_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    ).toString();
    const url = stdout.trim().split('\n').filter(Boolean).at(-1);
    return url;
  } catch {
    return undefined;
  }
}

function resolveArtifactDir(item: WorkItem, workDir?: string): string {
  return resolveWorkItemOutputDir(item) || workDir || resolveWorkDirFallback(item);
}

function resolveWorkDirFallback(item: WorkItem): string {
  return resolveWorkItemWorkDir(item) || process.cwd();
}

/** Persist a single loop step transcript under the work-item output dir. */
export function writeLoopStepArtifact(input: {
  item: WorkItem;
  workDir?: string;
  iteration: number;
  phase: string;
  stepName: string;
  content: string;
  auditId?: string;
}): string {
  const dir = path.join(resolveArtifactDir(input.item, input.workDir), 'loop-artifacts');
  fs.mkdirSync(dir, { recursive: true });
  const safeStep = input.stepName.replace(/[^\w.-]+/g, '_').slice(0, 64);
  const file = path.join(dir, `iter-${input.iteration}-${input.phase}-${safeStep}.md`);
  const body = [
    `# ${input.item.key} · iteration ${input.iteration} · ${input.phase}/${input.stepName}`,
    '',
    input.auditId ? `Audit: ${input.auditId}` : null,
    '',
    input.content || '(empty)',
    '',
  ]
    .filter((line) => line !== null)
    .join('\n');
  fs.writeFileSync(file, body, 'utf-8');
  return file;
}

/** Reviewer / tester / harness booleans. Unknown tester output is not a pass. */
export function loopCompletionGates(input: {
  reviewVerdict: ReviewVerdict;
  testingVerdict?: string;
  evalResults: Array<{ passed: boolean }>;
}): { reviewer: boolean; tester: boolean; harness: boolean } {
  return {
    reviewer: input.reviewVerdict === 'approved',
    tester: input.testingVerdict === 'pass',
    harness: input.evalResults.every((e) => e.passed),
  };
}

/** First paragraph, collapsed, for prompts that cite an artifact instead of pasting it. */
export function oneParagraphSummary(content: string, max = 480): string {
  const flat = content.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max).trimEnd()}…`;
}

/** Drop the artifact header so a resumed phase can re-parse the step body. */
export function readStepArtifactBody(file: string): string {
  const raw = fs.readFileSync(file, 'utf-8').replace(/\s+$/, '');
  const marker = raw.indexOf('\n\n');
  if (marker < 0) return raw;
  let body = raw.slice(marker + 2);
  if (body.startsWith('Audit:')) {
    const next = body.indexOf('\n\n');
    body = next >= 0 ? body.slice(next + 2) : body;
  }
  return body.trim();
}

export interface LoopResumePoint {
  phase: 'review' | 'evals';
  iteration: number;
  implementFile?: string;
  reviewFile?: string;
  testingFile?: string;
}

/** Latest iteration that already has an implementation or review artifact on disk. */
export function findLoopResumePoint(outputDir: string, sinceMs?: number): LoopResumePoint | null {
  const dir = path.join(outputDir, 'loop-artifacts');
  if (!outputDir || !fs.existsSync(dir)) return null;
  const byIter = new Map<number, { impl?: string; review?: string; testing?: string }>();
  let best = 0;
  for (const name of fs.readdirSync(dir)) {
    const match = name.match(/^iter-(\d+)-(implementation|review|testing)-.+\.md$/);
    if (!match) continue;
    const fullPath = path.join(dir, name);
    if (sinceMs != null) {
      try {
        if (fs.statSync(fullPath).mtimeMs + 2_000 < sinceMs) continue;
      } catch {
        continue;
      }
    }
    const iteration = Number(match[1]);
    const entry = byIter.get(iteration) ?? {};
    const full = fullPath;
    if (match[2] === 'implementation') entry.impl = full;
    if (match[2] === 'review') entry.review = full;
    if (match[2] === 'testing') entry.testing = full;
    byIter.set(iteration, entry);
    if (iteration > best) best = iteration;
  }
  const entry = byIter.get(best);
  if (!entry) return null;
  if (entry.review) {
    return {
      phase: 'evals',
      iteration: best,
      implementFile: entry.impl,
      reviewFile: entry.review,
      testingFile: entry.testing,
    };
  }
  if (entry.impl) {
    return { phase: 'review', iteration: best, implementFile: entry.impl, testingFile: entry.testing };
  }
  return null;
}

const SCRATCHPAD_NAME = 'scratchpad.md';

export function scratchpadFilePath(outputDir: string): string {
  return path.join(outputDir, SCRATCHPAD_NAME);
}

/** Rewrite the harness-owned scratchpad at the end of a phase. Opt-in callers only. */
export function writePhaseScratchpad(input: {
  outputDir: string;
  phase: string;
  iteration: number;
  content: string;
  filesTouched: string[];
}): string {
  const decision = oneParagraphSummary(input.content, 280) || '(none)';
  const questionLine = input.content
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.includes('?'));
  const openQuestion = questionLine ? oneParagraphSummary(questionLine, 200) : 'None recorded.';
  const files =
    input.filesTouched.length > 0 ? input.filesTouched.map((f) => `- ${f}`).join('\n') : '- (none)';
  const body = [
    '# Scratchpad',
    '',
    `Phase: ${input.phase}`,
    `Iteration: ${input.iteration}`,
    '',
    '## Decision',
    decision,
    '',
    '## Open question',
    openQuestion,
    '',
    '## Files touched',
    files,
    '',
  ].join('\n');
  fs.mkdirSync(input.outputDir, { recursive: true });
  const file = scratchpadFilePath(input.outputDir);
  fs.writeFileSync(file, body, 'utf-8');
  return file;
}

/** Persist eval + gate summary for an iteration (artifact-first memory). */
export function writeLoopEvalArtifact(input: {
  item: WorkItem;
  workDir?: string;
  iteration: number;
  evalResults: EvalResult[];
  reviewVerdict: ReviewVerdict;
  testingVerdict?: string;
}): string {
  const dir = path.join(resolveArtifactDir(input.item, input.workDir), 'loop-artifacts');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `iter-${input.iteration}-evals.json`);
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        workItemKey: input.item.key,
        iteration: input.iteration,
        reviewVerdict: input.reviewVerdict,
        testingVerdict: input.testingVerdict ?? 'unknown',
        gates: loopCompletionGates({
          reviewVerdict: input.reviewVerdict,
          testingVerdict: input.testingVerdict,
          evalResults: input.evalResults,
        }),
        evals: input.evalResults,
      },
      null,
      2
    ),
    'utf-8'
  );
  return file;
}

/** Persist git diff (and optional PR) after a successful implement/review loop. */
export function publishLoopOutput(
  item: WorkItem,
  evals?: EvalResult[]
): LoopOutputArtifact | null {
  const repoRoot = hasLinkedRepository(item) ? resolveWorkItemWorkDir(item) : resolveWorkItemWorkDir(item);
  const diff = collectGitDiff(repoRoot);
  const outputDir = resolveWorkItemOutputDir(item);
  const outputPath = writeArtifact(outputDir, item, diff, evals);
  const prUrl = maybeCreatePullRequest(item, diff);

  logWorkItemActivity({
    workItemId: item.id,
    activityType: 'comment',
    summary: prUrl
      ? `Loop output published (${diff.changedFiles.length} file(s)) — PR ${prUrl}`
      : diff.dirty
        ? `Loop output published: ${diff.changedFiles.length} changed file(s) in ${path.basename(outputPath)}`
        : `Loop output published: working tree clean (${path.basename(outputPath)})`,
    metadata: {
      event: 'loop_output_published',
      outputPath,
      changedFiles: diff.changedFiles.slice(0, 40),
      dirty: diff.dirty,
      hasRepo: diff.hasRepo,
      prUrl,
    },
  });

  return { outputPath, diff, prUrl };
}
