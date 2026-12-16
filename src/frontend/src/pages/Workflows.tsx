import { useState } from 'react';
import { GitBranch, Play, Plus, ChevronRight, Pencil } from 'lucide-react';
import { useWorkflows, useCreateWorkflow, useUpdateWorkflow, useExecuteWorkflow } from '../api/hooks';
import { useAppStore } from '../stores/useAppStore';
import type { AgentType, Workflow, WorkflowLoopUntil, WorkflowStep } from '../types';
import Modal from '../components/Modal';
import StatusBadge from '../components/StatusBadge';
import CodeEditor from '../components/CodeEditor';
import TerminalOutput from '../components/TerminalOutput';

const AGENT_TYPES: AgentType[] = ['mock', 'claude', 'grok', 'copilot', 'antigravity', 'ollama'];
const UNTIL_OPTIONS: WorkflowLoopUntil[] = ['eval_pass', 'verdict_approved', 'step_output_match'];

const DEFAULT_STEPS: WorkflowStep[] = [
  { name: 'implementation', agent: 'mock', capability: 'implementation' },
  { name: 'testing', agent: 'mock', capability: 'testing' },
  { name: 'review', agent: 'mock', capability: 'review' },
];

export default function Workflows() {
  const { data: workflows, isLoading } = useWorkflows();
  const createWf = useCreateWorkflow();
  const updateWf = useUpdateWorkflow();
  const executeWf = useExecuteWorkflow();
  const terminalOutput = useAppStore((s) => s.terminalOutput);
  const selectedCode = useAppStore((s) => s.selectedCode);
  const setSelectedCode = useAppStore((s) => s.setSelectedCode);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [wfName, setWfName] = useState('');
  const [steps, setSteps] = useState<WorkflowStep[]>(DEFAULT_STEPS);
  const [includeLoop, setIncludeLoop] = useState(true);
  const [until, setUntil] = useState<WorkflowLoopUntil>('eval_pass');
  const [maxIterations, setMaxIterations] = useState(1);
  const [untilPattern, setUntilPattern] = useState('APPROVED');
  const [evalVerdict, setEvalVerdict] = useState(true);
  const [evalDiff, setEvalDiff] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);

  const addStep = () => setSteps([...steps, { name: 'step', agent: 'mock' }]);
  const updateStep = (i: number, field: keyof WorkflowStep, value: string) => {
    const next = [...steps];
    next[i] = { ...next[i], [field]: value };
    setSteps(next);
  };

  const resetForm = () => {
    setEditingId(null);
    setWfName('');
    setSteps(DEFAULT_STEPS);
    setIncludeLoop(true);
    setUntil('eval_pass');
    setMaxIterations(1);
    setUntilPattern('APPROVED');
    setEvalVerdict(true);
    setEvalDiff(true);
    setFormError(null);
  };

  const openCreate = () => {
    resetForm();
    setModalOpen(true);
  };

  const openEdit = (wf: Workflow) => {
    const loop = wf.definition.loops?.[0];
    setEditingId(wf.id);
    setWfName(wf.name);
    setSteps(loop?.steps?.length ? loop.steps : wf.definition.steps);
    setIncludeLoop(Boolean(loop));
    setUntil(loop?.until ?? 'eval_pass');
    setMaxIterations(Math.min(3, Math.max(1, loop?.maxIterations ?? 1)));
    setUntilPattern(loop?.untilMatchPattern ?? 'APPROVED');
    const evals = loop?.evals ?? [];
    setEvalVerdict(evals.some((e) => e.type === 'verdict_parse') || evals.length === 0);
    setEvalDiff(evals.some((e) => e.type === 'git_diff'));
    setFormError(null);
    setModalOpen(true);
  };

  const buildDefinition = () => {
    const evals = [
      evalVerdict ? { id: 'verdict', type: 'verdict_parse' as const } : null,
      evalDiff ? { id: 'git_diff', type: 'git_diff' as const } : null,
    ].filter((e): e is { id: string; type: 'verdict_parse' | 'git_diff' } => e !== null);

    const loops = includeLoop
      ? [
          {
            id: 'crew',
            steps,
            until,
            maxIterations: Math.min(3, Math.max(1, maxIterations)),
            onExhausted: 'escalate' as const,
            ...(until === 'step_output_match' ? { untilMatchPattern: untilPattern } : {}),
            ...(until === 'eval_pass' ? { evals } : {}),
          },
        ]
      : undefined;

    return { name: wfName, steps, loops };
  };

  const handleSave = async () => {
    if (!wfName.trim()) return;
    setFormError(null);
    const definition = buildDefinition();
    try {
      if (editingId) {
        await updateWf.mutateAsync({ id: editingId, name: wfName, definition });
      } else {
        await createWf.mutateAsync({ name: wfName, definition });
      }
      resetForm();
      setModalOpen(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not save workflow');
    }
  };

  const handleExecute = async (id: string) => {
    setSelectedCode('// Executing workflow...\n');
    const result = await executeWf.mutateAsync({ id });
    if (result.result) setSelectedCode(result.result);
  };

  const saving = createWf.isPending || updateWf.isPending;

  return (
    <div id="page-workflows" className="page page--wide">
      <header className="page-header page-header--row">
        <div>
          <h2>Workflow Designer</h2>
          <p className="page-subtitle">Create and execute multi-agent workflows</p>
        </div>
        <button id="btn-create-workflow" type="button" className="btn btn--primary" onClick={openCreate}>
          <Plus size={16} /> Create Workflow
        </button>
      </header>

      {isLoading ? (
        <p className="loading-text">Loading workflows...</p>
      ) : workflows?.length === 0 ? (
        <div className="card empty-state">
          <GitBranch size={40} className="empty-icon" />
          <p>No workflows defined. Design your first multi-agent pipeline.</p>
        </div>
      ) : (
        <div className="workflow-layout">
          <div className="workflow-list">
            {workflows?.map((wf) => (
              <div key={wf.id} id={`workflow-${wf.id}`} className="card workflow-card">
                <div className="workflow-card-header">
                  <h4>{wf.name}</h4>
                  <StatusBadge status={wf.status} id={`workflow-status-${wf.id}`} />
                </div>
                <div className="workflow-steps-preview">
                  {wf.definition.steps.map((step, i) => (
                    <span key={i} className="step-chip">
                      {i > 0 && <ChevronRight size={12} />}
                      {step.name} <em>({step.agent})</em>
                    </span>
                  ))}
                  {wf.definition.loops?.map((loop) => (
                    <span key={loop.id} className="step-chip step-chip--loop">
                      <GitBranch size={12} />
                      loop:{loop.id} <em>({loop.maxIterations}× {loop.until})</em>
                      {loop.steps.map((step, i) => (
                        <span key={step.name}>
                          {i > 0 && <ChevronRight size={10} />}
                          {step.agent}
                        </span>
                      ))}
                    </span>
                  ))}
                </div>
                <div className="workflow-card-actions">
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => openEdit(wf)}
                  >
                    <Pencil size={14} /> Edit loop
                  </button>
                  <button
                    id={`btn-execute-${wf.id}`}
                    type="button"
                    className="btn btn--primary btn--sm"
                    onClick={() => handleExecute(wf.id)}
                    disabled={executeWf.isPending}
                  >
                    <Play size={14} /> {executeWf.isPending ? 'Running...' : 'Execute'}
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div className="workflow-output">
            <div className="card">
              <h3>Output</h3>
              <CodeEditor id="workflow-code-output" value={selectedCode} language="markdown" height="240px" />
            </div>
            <div className="card">
              <h3>Terminal</h3>
              <TerminalOutput id="workflow-terminal" lines={terminalOutput} />
            </div>
          </div>
        </div>
      )}

      <Modal
        id="modal-create-workflow"
        title={editingId ? 'Edit workflow loop' : 'Create Workflow'}
        open={modalOpen}
        onClose={() => {
          setModalOpen(false);
          resetForm();
        }}
      >
        <div className="form-stack">
          <label htmlFor="input-wf-name">Workflow Name</label>
          <input id="input-wf-name" className="input" value={wfName} onChange={(e) => setWfName(e.target.value)} placeholder="feature-development" />

          <label>Steps</label>
          {steps.map((step, i) => (
            <div key={i} id={`step-editor-${i}`} className="step-editor">
              <input className="input" placeholder="Step name" value={step.name} onChange={(e) => updateStep(i, 'name', e.target.value)} />
              <select className="input" value={step.agent} onChange={(e) => updateStep(i, 'agent', e.target.value)}>
                {AGENT_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
              <input className="input" placeholder="Capability" value={step.capability || ''} onChange={(e) => updateStep(i, 'capability', e.target.value)} />
            </div>
          ))}
          <button type="button" className="btn btn--ghost btn--sm" onClick={addStep}>+ Add Step</button>

          <label className="workflow-loop-toggle">
            <input type="checkbox" checked={includeLoop} onChange={(e) => setIncludeLoop(e.target.checked)} />
            Crew loop (the contract the board runs)
          </label>

          {includeLoop && (
            <div className="workflow-loop-fields">
              <label htmlFor="input-loop-until">Stop when</label>
              <select id="input-loop-until" className="input" value={until} onChange={(e) => setUntil(e.target.value as WorkflowLoopUntil)}>
                {UNTIL_OPTIONS.map((option) => (
                  <option key={option} value={option}>{option}</option>
                ))}
              </select>

              <label htmlFor="input-loop-iters">Automatic passes (1–3)</label>
              <input
                id="input-loop-iters"
                className="input"
                type="number"
                min={1}
                max={3}
                value={maxIterations}
                onChange={(e) => setMaxIterations(Number(e.target.value) || 1)}
              />

              {until === 'step_output_match' && (
                <>
                  <label htmlFor="input-loop-pattern">Match pattern</label>
                  <input id="input-loop-pattern" className="input" value={untilPattern} onChange={(e) => setUntilPattern(e.target.value)} />
                </>
              )}

              {until === 'eval_pass' && (
                <fieldset className="workflow-loop-evals">
                  <legend>Evals</legend>
                  <label>
                    <input type="checkbox" checked={evalVerdict} onChange={(e) => setEvalVerdict(e.target.checked)} />
                    verdict_parse
                  </label>
                  <label>
                    <input type="checkbox" checked={evalDiff} onChange={(e) => setEvalDiff(e.target.checked)} />
                    git_diff
                  </label>
                </fieldset>
              )}
            </div>
          )}

          {formError && <p className="form-error">{formError}</p>}

          <button id="btn-submit-workflow" type="button" className="btn btn--primary" onClick={handleSave} disabled={saving}>
            {saving ? 'Saving...' : editingId ? 'Save workflow' : 'Create Workflow'}
          </button>
        </div>
      </Modal>
    </div>
  );
}
