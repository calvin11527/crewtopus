import { blockingReason, gatesFromLoopRun, harnessGateFromSummary } from './loop-gates';

describe('loop gates', () => {
  it('parses harness summaries', () => {
    expect(harnessGateFromSummary('3/3 passed')).toBe('pass');
    expect(harnessGateFromSummary('1/3 passed — git_diff: working tree clean')).toBe('fail');
    expect(harnessGateFromSummary('no evals')).toBe('na');
  });

  it('does not treat an unknown tester as a pass', () => {
    const gates = gatesFromLoopRun({
      verdict: 'approved',
      testingVerdict: 'unknown',
      evalSummary: '1/1 passed',
    });
    expect(gates.reviewer).toBe('pass');
    expect(gates.tester).toBe('unknown');
    expect(gates.harness).toBe('pass');
    expect(blockingReason({ verdict: 'approved', testingVerdict: 'unknown', evalSummary: '1/1 passed' })).toBe(
      'tests'
    );
  });

  it('names review and no-diff blocks', () => {
    expect(blockingReason({ verdict: 'changes_requested', testingVerdict: 'pass', evalSummary: '1/1 passed' })).toBe(
      'review'
    );
    expect(
      blockingReason({
        verdict: 'approved',
        testingVerdict: 'na',
        evalSummary: '0/1 passed — git_diff: working tree clean',
      })
    ).toBe('no diff');
  });
});