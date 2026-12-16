import fs from 'fs';
import path from 'path';
import { getWorkItem } from './work-items';
import { listLoopRuns } from './loop-run';
import { readStepArtifactBody } from './loop-output';
import { resolveWorkItemOutputDir } from './work-item-context';
import { resolveWithinRoot } from '../utils/safe-path';

export interface SavedLoopTask {
  id: string;
  kind: 'regression';
  implementation: string;
  testing: string;
  review: string;
  expect: { loopStatus: string; reviewVerdict: string };
}

function defaultPackPath(): string {
  return path.join(__dirname, '../__tests__/fixtures/loop-tasks/tasks.json');
}

export function resolveFixturePackPath(): string {
  return process.env.CREWTOPUS_FIXTURE_PACK || process.env.AGENTHUB_FIXTURE_PACK || defaultPackPath();
}

/** CodeQL path barrier: resolved path must stay under root. */
function pathInside(root: string, ...segments: string[]): string {
  return resolveWithinRoot(root, ...segments);
}

function readIfPresent(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function writeReplacing(filePath: string, contents: string): void {
  const dir = path.dirname(path.resolve(filePath));
  const rootResolved = path.resolve(dir);
  const candidate = path.resolve(rootResolved, path.basename(filePath));
  const prefix = rootResolved.endsWith(path.sep) ? rootResolved : `${rootResolved}${path.sep}`;
  if (candidate !== rootResolved && !candidate.startsWith(prefix)) {
    throw new Error('Path escapes allowed root');
  }
  fs.mkdirSync(rootResolved, { recursive: true });
  const tmp = path.resolve(rootResolved, `.${path.basename(candidate)}.${process.pid}.tmp`);
  if (!tmp.startsWith(prefix)) {
    throw new Error('Path escapes allowed root');
  }
  fs.writeFileSync(tmp, contents, { encoding: 'utf-8', flag: 'w' });
  fs.renameSync(tmp, candidate);
}

function artifactBody(outputDir: string, iteration: number, phase: string): string {
  const dir = pathInside(outputDir, 'loop-artifacts');
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
  const prefix = `iter-${iteration}-${phase}-`;
  const match = names.find(
    (name) =>
      name.startsWith(prefix) &&
      name.endsWith('.md') &&
      !name.includes('/') &&
      !name.includes('\\') &&
      !name.includes('..')
  );
  if (!match) return '';
  const filePath = pathInside(dir, match);
  try {
    return readStepArtifactBody(filePath);
  } catch {
    return '';
  }
}

function fixtureLoopStatus(value: string | undefined): string {
  if (value === 'failed') return 'failed';
  if (value === 'cancelled') return 'cancelled';
  return 'escalated';
}

function fixtureVerdict(value: string | undefined): string {
  if (value === 'approved') return 'approved';
  if (value === 'changes_requested') return 'changes_requested';
  return 'unknown';
}

function fixtureTesting(value: string | undefined): string {
  if (value === 'fail') return 'fail';
  if (value === 'pass') return 'pass';
  if (value === 'unknown') return 'unknown';
  return 'unknown tester output';
}

function clipText(value: string): string {
  return value.replace(/\u0000/g, '').slice(0, 8_000);
}

/** Append a failed or escalated loop run to the mock task pack. */
export function saveFailedRunAsFixture(
  workItemId: string,
  options: { packPath?: string } = {}
): { id: string; path: string; task: SavedLoopTask } {
  const item = getWorkItem(workItemId);
  if (!item) throw new Error('Work item not found');

  const runs = listLoopRuns(workItemId);
  const run = runs.find((entry) => entry.loopStatus && entry.loopStatus !== 'approved' && entry.loopStatus !== 'running');
  if (!run) throw new Error('No failed or escalated loop run to save');

  const outputDir = resolveWorkItemOutputDir(item);
  const iteration = run.iteration || 1;
  const review = clipText(artifactBody(outputDir, iteration, 'review') || fixtureVerdict(run.verdict));
  const testing = clipText(artifactBody(outputDir, iteration, 'testing') || fixtureTesting(run.testingVerdict));
  const implementation = clipText(
    artifactBody(outputDir, iteration, 'implementation') || 'Saved without an implementation artifact.'
  );

  const packPath = path.resolve(options.packPath || resolveFixturePackPath());
  const packDir = path.dirname(packPath);
  const packFile = pathInside(packDir, path.basename(packPath));
  const existingRaw = readIfPresent(packFile);
  const existing = existingRaw === null ? [] : (JSON.parse(existingRaw) as SavedLoopTask[]);
  if (!Array.isArray(existing)) throw new Error('Fixture pack is not a task list');

  const task: SavedLoopTask = {
    id: `saved-${existing.length + 1}`,
    kind: 'regression',
    implementation,
    testing,
    review,
    expect: {
      loopStatus: fixtureLoopStatus(run.loopStatus),
      reviewVerdict: fixtureVerdict(run.verdict),
    },
  };

  const without = existing.filter((entry) => entry.id !== task.id);
  without.push(task);
  const body = `${JSON.stringify(without, null, 2)}\n`;
  writeReplacing(packFile, body);

  const copyPath = pathInside(outputDir, 'loop-artifacts', 'saved-fixture.json');
  const copyRoot = path.resolve(outputDir);
  const copyPrefix = copyRoot.endsWith(path.sep) ? copyRoot : `${copyRoot}${path.sep}`;
  if (copyPath !== copyRoot && !copyPath.startsWith(copyPrefix)) {
    throw new Error('Path escapes allowed root');
  }
  writeReplacing(copyPath, `${JSON.stringify(task, null, 2)}\n`);

  return { id: task.id, path: packFile, task };
}
