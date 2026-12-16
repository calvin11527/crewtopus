import type { GateState } from '../../utils/loop-gates';

const MARK: Record<GateState, string> = {
  pass: '✓',
  fail: '✗',
  na: '–',
  unknown: '?',
};

export default function LoopGateLights({
  reviewer,
  tester,
  harness,
  compact = false,
}: {
  reviewer: GateState;
  tester: GateState;
  harness: GateState;
  compact?: boolean;
}) {
  const lights: Array<{ id: string; label: string; state: GateState }> = [
    { id: 'reviewer', label: 'Reviewer', state: reviewer },
    { id: 'tester', label: 'Tester', state: tester },
    { id: 'harness', label: 'Harness', state: harness },
  ];

  return (
    <ul className={`loop-gate-lights${compact ? ' loop-gate-lights--compact' : ''}`} aria-label="Completion gates">
      {lights.map((g) => (
        <li key={g.id} className={`loop-gate-light loop-gate-light--${g.state}`}>
          <span className="loop-gate-light-mark" aria-hidden>
            {MARK[g.state]}
          </span>
          <span>{g.label}</span>
        </li>
      ))}
    </ul>
  );
}
