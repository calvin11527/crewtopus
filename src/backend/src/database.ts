import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { upgradeStoredGrokConfig } from './modules/grok-defaults';
import { envString } from './utils/env';

const DATA_DIR = path.join(__dirname, '..', 'data');

let db: Database.Database | null = null;

function getDbPath(): string {
  const explicit = envString('CREWTOPUS_DB_PATH', 'AGENTHUB_DB_PATH');
  if (explicit) return explicit;
  const crewtopus = path.join(DATA_DIR, 'crewtopus.db');
  const legacy = path.join(DATA_DIR, 'agenthub.db');
  if (fs.existsSync(crewtopus)) return crewtopus;
  if (fs.existsSync(legacy)) return legacy;
  return crewtopus;
}

const MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER PRIMARY KEY
  )`,

  `CREATE TABLE IF NOT EXISTS workspace (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    config TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS repository (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    remote_url TEXT,
    metadata TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (workspace_id) REFERENCES workspace(id) ON DELETE CASCADE
  )`,

  `CREATE TABLE IF NOT EXISTS agent (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'idle',
    config TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS capability (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    FOREIGN KEY (agent_id) REFERENCES agent(id) ON DELETE CASCADE
  )`,

  `CREATE TABLE IF NOT EXISTS workflow (
    id TEXT PRIMARY KEY,
    workspace_id TEXT,
    name TEXT NOT NULL,
    definition TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (workspace_id) REFERENCES workspace(id) ON DELETE SET NULL
  )`,

  `CREATE TABLE IF NOT EXISTS workflow_execution (
    id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    current_step INTEGER NOT NULL DEFAULT 0,
    result TEXT,
    started_at TEXT,
    completed_at TEXT,
    loop_results TEXT,
    FOREIGN KEY (workflow_id) REFERENCES workflow(id) ON DELETE CASCADE
  )`,

  `CREATE TABLE IF NOT EXISTS event (
    id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS audit_log (
    id TEXT PRIMARY KEY,
    agent_id TEXT,
    workflow_id TEXT,
    task TEXT,
    context_hash TEXT NOT NULL,
    files TEXT NOT NULL DEFAULT '[]',
    token_count INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    approval_status TEXT,
    response_metadata TEXT,
    timestamp TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS approval_request (
    id TEXT PRIMARY KEY,
    workflow_id TEXT,
    context_scope TEXT NOT NULL,
    sensitivity_level INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    resolved_at TEXT
  )`,

  `CREATE TABLE IF NOT EXISTS privacy_policy (
    id TEXT PRIMARY KEY,
    workspace_id TEXT,
    name TEXT NOT NULL,
    rules TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    FOREIGN KEY (workspace_id) REFERENCES workspace(id) ON DELETE CASCADE
  )`,

  `CREATE INDEX IF NOT EXISTS idx_repository_workspace ON repository(workspace_id)`,
  `CREATE INDEX IF NOT EXISTS idx_capability_agent ON capability(agent_id)`,
  `CREATE INDEX IF NOT EXISTS idx_workflow_workspace ON workflow(workspace_id)`,
  `CREATE INDEX IF NOT EXISTS idx_workflow_execution_workflow ON workflow_execution(workflow_id)`,
  `CREATE INDEX IF NOT EXISTS idx_audit_log_timestamp ON audit_log(timestamp)`,
  `CREATE INDEX IF NOT EXISTS idx_event_created_at ON event(created_at)`,

  `CREATE TABLE IF NOT EXISTS proactive_trigger (
    id TEXT PRIMARY KEY,
    workspace_id TEXT,
    trigger_type TEXT NOT NULL,
    workflow_id TEXT,
    config TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    FOREIGN KEY (workspace_id) REFERENCES workspace(id) ON DELETE CASCADE,
    FOREIGN KEY (workflow_id) REFERENCES workflow(id) ON DELETE SET NULL
  )`,

  `CREATE TABLE IF NOT EXISTS consensus_session (
    id TEXT PRIMARY KEY,
    workflow_id TEXT,
    mode TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    question TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    decision TEXT,
    decision_source TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT,
    FOREIGN KEY (workflow_id) REFERENCES workflow(id) ON DELETE SET NULL
  )`,

  `CREATE TABLE IF NOT EXISTS consensus_vote (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    agent_id TEXT,
    agent_type TEXT NOT NULL,
    opinion TEXT NOT NULL,
    weight REAL NOT NULL DEFAULT 1.0,
    created_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES consensus_session(id) ON DELETE CASCADE
  )`,

  `CREATE INDEX IF NOT EXISTS idx_proactive_trigger_workspace ON proactive_trigger(workspace_id)`,
  `CREATE INDEX IF NOT EXISTS idx_consensus_vote_session ON consensus_vote(session_id)`,

  `CREATE TABLE IF NOT EXISTS sprint (
    id TEXT PRIMARY KEY,
    workspace_id TEXT,
    name TEXT NOT NULL,
    goal TEXT,
    status TEXT NOT NULL DEFAULT 'planning',
    start_date TEXT,
    end_date TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (workspace_id) REFERENCES workspace(id) ON DELETE SET NULL
  )`,

  `CREATE TABLE IF NOT EXISTS work_item (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    workspace_id TEXT,
    sprint_id TEXT,
    parent_id TEXT,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'backlog',
    priority TEXT NOT NULL DEFAULT 'medium',
    story_points INTEGER,
    assigned_agent_id TEXT,
    assigned_agent_type TEXT,
    workflow_id TEXT,
    labels TEXT NOT NULL DEFAULT '[]',
    acceptance_criteria TEXT NOT NULL DEFAULT '[]',
    loop_iteration INTEGER NOT NULL DEFAULT 0,
    max_loop_iterations INTEGER NOT NULL DEFAULT 1,
    loop_status TEXT NOT NULL DEFAULT 'idle',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (workspace_id) REFERENCES workspace(id) ON DELETE SET NULL,
    FOREIGN KEY (sprint_id) REFERENCES sprint(id) ON DELETE SET NULL,
    FOREIGN KEY (parent_id) REFERENCES work_item(id) ON DELETE SET NULL,
    FOREIGN KEY (workflow_id) REFERENCES workflow(id) ON DELETE SET NULL
  )`,

  `CREATE TABLE IF NOT EXISTS work_item_activity (
    id TEXT PRIMARY KEY,
    work_item_id TEXT NOT NULL,
    agent_id TEXT,
    agent_type TEXT,
    activity_type TEXT NOT NULL,
    summary TEXT NOT NULL,
    audit_id TEXT,
    metadata TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (work_item_id) REFERENCES work_item(id) ON DELETE CASCADE
  )`,

  `CREATE TABLE IF NOT EXISTS work_item_counter (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    next_number INTEGER NOT NULL DEFAULT 1
  )`,

  `CREATE INDEX IF NOT EXISTS idx_work_item_sprint ON work_item(sprint_id)`,
  `CREATE INDEX IF NOT EXISTS idx_work_item_status ON work_item(status)`,
  `CREATE INDEX IF NOT EXISTS idx_work_item_parent ON work_item(parent_id)`,
  `CREATE INDEX IF NOT EXISTS idx_work_item_activity_item ON work_item_activity(work_item_id)`,

  `CREATE TABLE IF NOT EXISTS supervisor_task (
    id TEXT PRIMARY KEY,
    description TEXT NOT NULL,
    capability TEXT NOT NULL,
    workspace_id TEXT,
    assigned_agent_id TEXT,
    assigned_agent_type TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    result TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS loop_run (
    id TEXT PRIMARY KEY,
    work_item_id TEXT,
    workflow_execution_id TEXT,
    loop_id TEXT NOT NULL,
    iteration INTEGER NOT NULL DEFAULT 0,
    max_iterations INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'running',
    verdict TEXT,
    loop_status TEXT,
    job_id TEXT,
    error TEXT,
    started_at TEXT NOT NULL,
    completed_at TEXT,
    FOREIGN KEY (work_item_id) REFERENCES work_item(id) ON DELETE SET NULL
  )`,

  `CREATE TABLE IF NOT EXISTS loop_job (
    id TEXT PRIMARY KEY,
    work_item_id TEXT,
    workflow_id TEXT,
    job_type TEXT NOT NULL DEFAULT 'work_item_pipeline',
    status TEXT NOT NULL DEFAULT 'pending',
    payload TEXT NOT NULL DEFAULT '{}',
    result TEXT,
    error TEXT,
    loop_run_id TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    completed_at TEXT,
    FOREIGN KEY (work_item_id) REFERENCES work_item(id) ON DELETE SET NULL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_supervisor_task_status ON supervisor_task(status)`,
  `CREATE INDEX IF NOT EXISTS idx_loop_run_work_item ON loop_run(work_item_id)`,
  `CREATE INDEX IF NOT EXISTS idx_loop_job_status ON loop_job(status)`,
];

/** Initialize SQLite database and run migrations. */
export function initDatabase(): Database.Database {
  if (db) return db;

  const dbPath = getDbPath();
  if (dbPath !== ':memory:') {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  const migrate = db.transaction(() => {
    for (const sql of MIGRATIONS) {
      db!.exec(sql);
    }
    const row = db!.prepare('SELECT version FROM schema_version LIMIT 1').get() as
      | { version: number }
      | undefined;
    let version = row?.version ?? 0;
    if (!version) {
      db!.prepare('INSERT INTO schema_version (version) VALUES (?)').run(1);
      version = 1;
    }

    if (version < 2) {
      const cols = db!.prepare('PRAGMA table_info(work_item)').all() as { name: string }[];
      const names = new Set(cols.map((c) => c.name));
      if (!names.has('loop_iteration')) {
        db!.exec('ALTER TABLE work_item ADD COLUMN loop_iteration INTEGER NOT NULL DEFAULT 0');
      }
      if (!names.has('max_loop_iterations')) {
        db!.exec('ALTER TABLE work_item ADD COLUMN max_loop_iterations INTEGER NOT NULL DEFAULT 1');
      }
      if (!names.has('loop_status')) {
        db!.exec("ALTER TABLE work_item ADD COLUMN loop_status TEXT NOT NULL DEFAULT 'idle'");
      }
      db!.prepare('UPDATE schema_version SET version = ?').run(2);
      version = 2;
    }

    if (version < 3) {
      const execCols = db!.prepare('PRAGMA table_info(workflow_execution)').all() as { name: string }[];
      if (!new Set(execCols.map((c) => c.name)).has('loop_results')) {
        db!.exec('ALTER TABLE workflow_execution ADD COLUMN loop_results TEXT');
      }
      db!.prepare('UPDATE schema_version SET version = ?').run(3);
      version = 3;
    }

    if (version < 4) {
      db!.exec(`CREATE TABLE IF NOT EXISTS supervisor_task (
        id TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        capability TEXT NOT NULL,
        workspace_id TEXT,
        assigned_agent_id TEXT,
        assigned_agent_type TEXT,
        status TEXT NOT NULL DEFAULT 'queued',
        result TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      db!.exec(`CREATE TABLE IF NOT EXISTS loop_run (
        id TEXT PRIMARY KEY,
        work_item_id TEXT,
        workflow_execution_id TEXT,
        loop_id TEXT NOT NULL,
        iteration INTEGER NOT NULL DEFAULT 0,
        max_iterations INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'running',
        verdict TEXT,
        loop_status TEXT,
        job_id TEXT,
        error TEXT,
        started_at TEXT NOT NULL,
        completed_at TEXT
      )`);
      db!.exec(`CREATE TABLE IF NOT EXISTS loop_job (
        id TEXT PRIMARY KEY,
        work_item_id TEXT,
        workflow_id TEXT,
        job_type TEXT NOT NULL DEFAULT 'work_item_pipeline',
        status TEXT NOT NULL DEFAULT 'pending',
        payload TEXT NOT NULL DEFAULT '{}',
        result TEXT,
        error TEXT,
        loop_run_id TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT
      )`);
      db!.exec('CREATE INDEX IF NOT EXISTS idx_supervisor_task_status ON supervisor_task(status)');
      db!.exec('CREATE INDEX IF NOT EXISTS idx_loop_run_work_item ON loop_run(work_item_id)');
      db!.exec('CREATE INDEX IF NOT EXISTS idx_loop_job_status ON loop_job(status)');
      db!.prepare('UPDATE schema_version SET version = ?').run(4);
      version = 4;
    }

    if (version < 5) {
      const auditCols = db!.prepare('PRAGMA table_info(audit_log)').all() as { name: string }[];
      const auditNames = new Set(auditCols.map((c) => c.name));
      if (!auditNames.has('work_item_id')) {
        db!.exec('ALTER TABLE audit_log ADD COLUMN work_item_id TEXT');
      }
      if (!auditNames.has('loop_iteration')) {
        db!.exec('ALTER TABLE audit_log ADD COLUMN loop_iteration INTEGER');
      }
      if (!auditNames.has('pipeline_phase')) {
        db!.exec('ALTER TABLE audit_log ADD COLUMN pipeline_phase TEXT');
      }
      if (!auditNames.has('agent_type')) {
        db!.exec('ALTER TABLE audit_log ADD COLUMN agent_type TEXT');
      }
      db!.exec('CREATE INDEX IF NOT EXISTS idx_audit_log_work_item ON audit_log(work_item_id)');

      const approvalCols = db!.prepare('PRAGMA table_info(approval_request)').all() as { name: string }[];
      const approvalNames = new Set(approvalCols.map((c) => c.name));
      if (!approvalNames.has('work_item_id')) {
        db!.exec('ALTER TABLE approval_request ADD COLUMN work_item_id TEXT');
      }
      if (!approvalNames.has('loop_run_id')) {
        db!.exec('ALTER TABLE approval_request ADD COLUMN loop_run_id TEXT');
      }
      if (!approvalNames.has('summary')) {
        db!.exec('ALTER TABLE approval_request ADD COLUMN summary TEXT');
      }
      db!.prepare('UPDATE schema_version SET version = ?').run(5);
      version = 5;
    }

    if (version < 6) {
      const jobCols = db!.prepare('PRAGMA table_info(loop_job)').all() as { name: string }[];
      if (!new Set(jobCols.map((c) => c.name)).has('worker_pid')) {
        db!.exec('ALTER TABLE loop_job ADD COLUMN worker_pid INTEGER');
      }
      db!.prepare('UPDATE schema_version SET version = ?').run(6);
      version = 6;
    }

    if (version < 7) {
      db!.exec(`CREATE TABLE IF NOT EXISTS agent_employment (
        agent_id TEXT PRIMARY KEY,
        display_title TEXT,
        role TEXT NOT NULL,
        employment_status TEXT NOT NULL DEFAULT 'active',
        timezone TEXT NOT NULL DEFAULT 'UTC',
        working_hours TEXT NOT NULL DEFAULT '[]',
        hired_at TEXT NOT NULL,
        notes TEXT,
        FOREIGN KEY (agent_id) REFERENCES agent(id) ON DELETE CASCADE
      )`);
      db!.exec(`CREATE TABLE IF NOT EXISTS sprint_team_member (
        id TEXT PRIMARY KEY,
        sprint_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        role TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        automation_enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        FOREIGN KEY (sprint_id) REFERENCES sprint(id) ON DELETE CASCADE,
        FOREIGN KEY (agent_id) REFERENCES agent(id) ON DELETE CASCADE,
        UNIQUE(sprint_id, role)
      )`);
      db!.exec(`CREATE TABLE IF NOT EXISTS sprint_automation (
        sprint_id TEXT PRIMARY KEY,
        mode TEXT NOT NULL DEFAULT 'paused',
        last_tick_at TEXT,
        paused_reason TEXT,
        active_queue_id TEXT,
        FOREIGN KEY (sprint_id) REFERENCES sprint(id) ON DELETE CASCADE
      )`);
      db!.exec('CREATE INDEX IF NOT EXISTS idx_sprint_team_agent ON sprint_team_member(agent_id)');
      const jobCols = db!.prepare('PRAGMA table_info(loop_job)').all() as { name: string }[];
      const jobNames = new Set(jobCols.map((c) => c.name));
      if (!jobNames.has('sprint_id')) {
        db!.exec('ALTER TABLE loop_job ADD COLUMN sprint_id TEXT');
      }
      if (!jobNames.has('assigned_agent_id')) {
        db!.exec('ALTER TABLE loop_job ADD COLUMN assigned_agent_id TEXT');
      }
      if (!jobNames.has('scheduled_for')) {
        db!.exec('ALTER TABLE loop_job ADD COLUMN scheduled_for TEXT');
      }
      db!.prepare('UPDATE schema_version SET version = ?').run(7);
      version = 7;
    }

    if (version < 8) {
      const empCols = db!.prepare('PRAGMA table_info(agent_employment)').all() as { name: string }[];
      const empNames = new Set(empCols.map((c) => c.name));
      if (!empNames.has('profile_description')) {
        db!.exec('ALTER TABLE agent_employment ADD COLUMN profile_description TEXT');
      }
      if (!empNames.has('skills')) {
        db!.exec("ALTER TABLE agent_employment ADD COLUMN skills TEXT NOT NULL DEFAULT '[]'");
      }
      if (!empNames.has('custom_role_label')) {
        db!.exec('ALTER TABLE agent_employment ADD COLUMN custom_role_label TEXT');
      }
      db!.prepare('UPDATE schema_version SET version = ?').run(8);
      version = 8;
    }

    if (version < 9) {
      db!.exec(`CREATE TABLE IF NOT EXISTS log_event (
        id TEXT PRIMARY KEY,
        agent_id TEXT,
        agent_type TEXT,
        severity TEXT NOT NULL,
        message TEXT NOT NULL,
        source TEXT,
        work_item_id TEXT,
        metadata TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (agent_id) REFERENCES agent(id) ON DELETE SET NULL
      )`);
      db!.exec('CREATE INDEX IF NOT EXISTS idx_log_event_agent_id ON log_event(agent_id)');
      db!.exec('CREATE INDEX IF NOT EXISTS idx_log_event_severity ON log_event(severity)');
      db!.exec('CREATE INDEX IF NOT EXISTS idx_log_event_created_at ON log_event(created_at)');
      db!.exec('CREATE INDEX IF NOT EXISTS idx_log_event_work_item ON log_event(work_item_id)');
      db!.prepare('UPDATE schema_version SET version = ?').run(9);
      version = 9;
    }

    if (version < 10) {
      db!.exec(`CREATE TABLE IF NOT EXISTS agent_capability_fact (
        id TEXT PRIMARY KEY,
        agent_type TEXT NOT NULL,
        fact_key TEXT NOT NULL,
        fact_value TEXT NOT NULL DEFAULT 'null',
        confidence REAL NOT NULL DEFAULT 0.7,
        source TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        last_confirmed_at TEXT NOT NULL,
        UNIQUE(agent_type, fact_key)
      )`);
      db!.exec(`CREATE TABLE IF NOT EXISTS agent_improvement_suggestion (
        id TEXT PRIMARY KEY,
        agent_type TEXT,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        status TEXT NOT NULL DEFAULT 'open',
        evidence TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      db!.exec(
        'CREATE INDEX IF NOT EXISTS idx_capability_fact_type ON agent_capability_fact(agent_type)'
      );
      db!.exec(
        'CREATE INDEX IF NOT EXISTS idx_improvement_status ON agent_improvement_suggestion(status)'
      );
      db!.prepare('UPDATE schema_version SET version = ?').run(10);
      version = 10;
    }

    if (version < 11) {
      const approvalCols = db!.prepare('PRAGMA table_info(approval_request)').all() as { name: string }[];
      const approvalNames = new Set(approvalCols.map((c) => c.name));
      if (!approvalNames.has('context_hash')) {
        db!.exec('ALTER TABLE approval_request ADD COLUMN context_hash TEXT');
      }
      if (!approvalNames.has('consumed_at')) {
        db!.exec('ALTER TABLE approval_request ADD COLUMN consumed_at TEXT');
      }
      db!.exec(
        'CREATE INDEX IF NOT EXISTS idx_approval_consumed ON approval_request(status, consumed_at)'
      );
      db!.prepare('UPDATE schema_version SET version = ?').run(11);
      version = 11;
    }

    if (version < 12) {
      // The old default of 3 automatic passes is what kept each task in the crew loop.
      // Reset that default once. A later edit to 2 or 3 is stored as-is and is not touched again.
      db!.exec('UPDATE work_item SET max_loop_iterations = 1 WHERE max_loop_iterations = 3');
      db!.exec('UPDATE work_item SET max_loop_iterations = 3 WHERE max_loop_iterations > 3');
      db!.exec('UPDATE work_item SET max_loop_iterations = 1 WHERE max_loop_iterations < 1');

      const pendingJobs = db!.prepare(
        `SELECT id, payload FROM loop_job WHERE status IN ('pending', 'awaiting_approval')`
      ).all() as { id: string; payload: string }[];
      const updateJob = db!.prepare('UPDATE loop_job SET payload = ? WHERE id = ?');
      for (const job of pendingJobs) {
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(job.payload || '{}') as Record<string, unknown>;
        } catch {
          continue;
        }
        let changed = false;
        for (const key of ['maxIterations', 'maxLoopIterations'] as const) {
          const raw = payload[key];
          if (raw === 2 || raw === 3) {
            delete payload[key];
            changed = true;
          } else if (typeof raw === 'number' && raw > 3) {
            payload[key] = 3;
            changed = true;
          } else if (typeof raw === 'number' && raw < 1) {
            payload[key] = 1;
            changed = true;
          }
        }
        if (changed) updateJob.run(JSON.stringify(payload), job.id);
      }

      const workflows = db!.prepare('SELECT id, definition FROM workflow').all() as {
        id: string;
        definition: string;
      }[];
      const updateWorkflowRow = db!.prepare('UPDATE workflow SET definition = ? WHERE id = ?');
      for (const workflow of workflows) {
        let definition: { loops?: Array<{ maxIterations?: number }> };
        try {
          definition = JSON.parse(workflow.definition) as { loops?: Array<{ maxIterations?: number }> };
        } catch {
          continue;
        }
        let changed = false;
        for (const loop of definition.loops ?? []) {
          if (loop.maxIterations === 3) {
            loop.maxIterations = 1;
            changed = true;
          } else if (typeof loop.maxIterations === 'number' && loop.maxIterations > 3) {
            loop.maxIterations = 3;
            changed = true;
          }
        }
        if (changed) updateWorkflowRow.run(JSON.stringify(definition), workflow.id);
      }

      db!.prepare('UPDATE schema_version SET version = ?').run(12);
      version = 12;
    }

    if (version < 13) {
      // Stored Grok agents still point at grok-4.5 / grok-4.6 or have no effort.
      // Move those defaults forward once. A chosen fast or custom model, and any
      // explicit effort, stay as the person set them.
      const grokAgents = db!.prepare(
        `SELECT id, config FROM agent WHERE type = 'grok'`
      ).all() as { id: string; config: string }[];
      const updateAgent = db!.prepare('UPDATE agent SET config = ? WHERE id = ?');
      for (const agent of grokAgents) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(agent.config || '{}');
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const upgraded = upgradeStoredGrokConfig(parsed as Record<string, unknown>);
        if (upgraded.changed) updateAgent.run(JSON.stringify(upgraded.config), agent.id);
      }
      db!.prepare('UPDATE schema_version SET version = ?').run(13);
      version = 13;
    }

    if (version < 14) {
      const loopRunCols = db!.prepare('PRAGMA table_info(loop_run)').all() as { name: string }[];
      const loopRunNames = new Set(loopRunCols.map((c) => c.name));
      if (!loopRunNames.has('eval_summary')) {
        db!.exec('ALTER TABLE loop_run ADD COLUMN eval_summary TEXT');
      }
      if (!loopRunNames.has('testing_verdict')) {
        db!.exec('ALTER TABLE loop_run ADD COLUMN testing_verdict TEXT');
      }
      db!.prepare('UPDATE schema_version SET version = ?').run(14);
      version = 14;
    }

    if (version < 15) {
      const loopRunCols = db!.prepare('PRAGMA table_info(loop_run)').all() as { name: string }[];
      const loopRunNames = new Set(loopRunCols.map((c) => c.name));
      if (!loopRunNames.has('phase')) {
        db!.exec('ALTER TABLE loop_run ADD COLUMN phase TEXT');
      }
      if (!loopRunNames.has('last_step_file')) {
        db!.exec('ALTER TABLE loop_run ADD COLUMN last_step_file TEXT');
      }
      db!.exec(`CREATE TABLE IF NOT EXISTS loop_step_trace (
        id TEXT PRIMARY KEY,
        work_item_id TEXT,
        loop_run_id TEXT,
        iteration INTEGER NOT NULL,
        phase TEXT NOT NULL,
        step_name TEXT,
        agent_type TEXT,
        eval_ids TEXT,
        artifact_path TEXT,
        token_count INTEGER,
        token_source TEXT,
        created_at TEXT NOT NULL
      )`);
      db!.exec(
        'CREATE INDEX IF NOT EXISTS idx_loop_step_trace_work_item ON loop_step_trace(work_item_id)'
      );
      db!.prepare('UPDATE schema_version SET version = ?').run(15);
      version = 15;
    }
  });

  migrate();
  return db;
}

/** Get the active database connection. */
export function getDatabase(): Database.Database {
  if (!db) return initDatabase();
  return db;
}

/** Check database connectivity. */
export function isDatabaseHealthy(): boolean {
  try {
    getDatabase().prepare('SELECT 1').get();
    return true;
  } catch {
    return false;
  }
}

/** Close the database connection. */
export function closeDatabase(): void {
  if (db) {
    db.close();
    db = null;
  }
}