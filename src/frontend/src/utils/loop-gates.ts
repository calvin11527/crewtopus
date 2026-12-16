export type GateState = 'pass' | 'fail' | 'unknown' | 'na';

export interface LoopRunGates {
  id?: string;
  verdict?: string;
  testingVerdict?: string;
  evalSummary?: string;
  loopStatus?: string;
}

/** Harness light from `loop_run.eval_summary` (`2/3 passed — …`). */
export function harnessGateFromSummary(summary?: string): GateState {
  if (!summary || summary === 'no evals') return 'na';
  const match = summary.match(/^(\d+)\/(\d+) passed/);
  if (!match) return 'unknown';
  const passed = Number(match[1]);
  const total = Number(match[2]);
  if (!total) return 'na';
  return passed === total ? 'pass' : 'fail';
}

export function reviewerGate(verdict?: string): GateState {
  if (verdict === 'approved') return 'pass';
  if (verdict === 'changes_requested') return 'fail';
  return 'unknown';
}

export function testerGate(verdict?: string): GateState {
  if (!verdict || verdict === 'na') return 'na';
  if (verdict === 'pass') return 'pass';
  if (verdict === 'fail') return 'fail';
  return 'unknown';
}

export function gatesFromLoopRun(run: LoopRunGates): {
  reviewer: GateState;
  tester: GateState;
  harness: GateState;
} {
  return {
    reviewer: reviewerGate(run.verdict),
    tester: testerGate(run.testingVerdict),
    harness: harnessGateFromSummary(run.evalSummary),
  };
}

/**
 * Name the failed check for the card: tests, review, or no diff.
 * `na` tester means no testing step ran and is not a block.
 */
export function blockingReason(run?: LoopRunGates | null): string | null {
  if (!run) return null;
  const tester = testerGate(run.testingVerdict);
  if (tester === 'fail' || tester === 'unknown') return 'tests';
  const summary = run.evalSummary ?? '';
  const harness = harnessGateFromSummary(summary);
  if (harness === 'fail' && /git_diff|no diff|working tree clean/i.test(summary)) return 'no diff';
  if (run.verdict === 'changes_requested') return 'review';
  if (harness === 'fail') {
    const named = summary.split('—')[1]?.split(':')[0]?.trim();
    return named || 'harness';
  }
  if (run.verdict && run.verdict !== 'approved' && run.loopStatus && run.loopStatus !== 'approved') {
    return 'review';
  }
  return null;
}
