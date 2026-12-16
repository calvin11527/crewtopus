import fs from 'fs';
import os from 'os';
import path from 'path';
import { closeDatabase, initDatabase } from '../database';
import { seedDefaultAgents } from '../modules/agent-registry';
import { seedDefaultCapabilities } from '../modules/capability-registry';
import { seedDefaultPolicies } from '../modules/seed-policies';

let scratchDir: string | undefined;

beforeEach(() => {
  closeDatabase();
  process.env.AGENTHUB_DB_PATH = ':memory:';
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crewtopus-work-'));
  process.env.AGENTHUB_WORK_DIR = scratchDir;
  initDatabase();
  seedDefaultAgents();
  seedDefaultCapabilities();
  seedDefaultPolicies();
});

afterEach(() => {
  if (scratchDir) {
    fs.rmSync(scratchDir, { recursive: true, force: true });
    scratchDir = undefined;
  }
});

afterAll(() => {
  closeDatabase();
  delete process.env.AGENTHUB_DB_PATH;
});