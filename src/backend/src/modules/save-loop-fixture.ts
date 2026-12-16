import fs from 'fs';
import path from 'path';
import { getWorkItem } from './work-items';
import { listLoopRuns } from './loop-run';
import { readStepArtifactBody } from './loop-output';
import { resolveWorkItemOutputDir } from './work-item-context';

export interface SavedLoopTask {
  id: string;
  kind: 'regression';
  implementation: string;
  testing: string;
  review: string;
  expect: { loopStatus: string; reviewVerdict: string };
  sourceRunId?: string;
  note?: string;
}

function defaultPackPath(): string {
  return path.join(__dirname, '../__tests__/fixtures/loop-tasks/tasks.json');
}

export function resolveFixturePackPath(): string {
  return process.env.CREWTOPUS_FIXTURE_PACK || process.env.AGENTHUB_FIXTURE_PACK || defaultPackPath();
}

function artifactBody(outputDir: string, iteration: number, phase: string): string {
  const dir = path.join(outputDir, 'loop-artifacts');
  if (!fs.existsSync(dir)) return '';
  const match = fs
    .readdirSync(dir)
    .find((name) => name.startsWith(`iter-${iteration}-${phase}-`) && name.endsWith('.md'));
  if (!match) return '';
  try {
    return readStepArtifactBody(path.join(dir, match));
  } catch {
    return '';
  }
}

/** Append a failed or escalated loop run to the mock task pack. */
export function saveFailedRunAsFixture(
  workItemId: string,
  options: { note?: string; packPath?: string } = {}
): { id: string; path: string; task: SavedLoopTask } {
  const item = getWorkItem(workItemId);
  if (!item) throw new Error('Work item not found');

  const runs = listLoopRuns(workItemId);
  const run = runs.find((entry) => entry.loopStatus && entry.loopStatus !== 'approved' && entry.loopStatus !== 'running');
  if (!run) throw new Error('No failed or escalated loop run to save');

  const outputDir = resolveWorkItemOutputDir(item);
  const iteration = run.iteration || 1;
  const review = artifactBody(outputDir, iteration, 'review') || run.verdict || 'unknown';
  const testing =
    artifactBody(outputDir, iteration, 'testing') ||
    (run.testingVerdict && run.testingVerdict !== 'na' ? run.testingVerdict : 'unknown tester output');
  const implementation =
    artifactBody(outputDir, iteration, 'implementation') ||
    run.evalSummary ||
    `Saved from ${item.key} without an implementation artifact.`;

  const task: SavedLoopTask = {
    id: `saved-${item.key.toLowerCase()}-${run.id.slice(0, 8)}`,
    kind: 'regression',
    implementation,
    testing,
    review,
    expect: {
      loopStatus: run.loopStatus || 'escalated',
      reviewVerdict: run.verdict || 'unknown',
    },
    sourceRunId: run.id,
    note: options.note?.trim() || undefined,
  };

  const packPath = options.packPath || resolveFixturePackPath();
  fs.mkdirSync(path.dirname(packPath), { recursive: true });
  const existing = fs.existsSync(packPath)
    ? (JSON.parse(fs.readFileSync(packPath, 'utf-8')) as SavedLoopTask[])
    : [];
  if (!Array.isArray(existing)) throw new Error('Fixture pack is not a task list');
  const without = existing.filter((entry) => entry.id !== task.id);
  without.push(task);
  fs.writeFileSync(packPath, `${JSON.stringify(without, null, 2)}\n`, 'utf-8');

  const copyPath = path.join(outputDir, 'loop-artifacts', 'saved-fixture.json');
  fs.mkdirSync(path.dirname(copyPath), { recursive: true });
  fs.writeFileSync(copyPath, `${JSON.stringify(task, null, 2)}\n`, 'utf-8');

  return { id: task.id, path: packPath, task };
}
