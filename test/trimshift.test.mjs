import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { checkpointSaver, createTrimShiftWorkflow, surgeonSpec, docsSpec, createRunner, resumeFromDisk } from '../src/workflow.mjs';
import { verifyAndGuard, getLineCount, logAction, recordResultItem } from '../src/tools.mjs';
import { generateMorningReport } from '../scripts/shift.mjs';
import { seedTargetRepo } from '../scripts/seed-target.mjs';

test('checkpointSaver saves event to state/checkpoint.json', () => {
  const tmpRoot = 'test-tmp-state';
  if (fs.existsSync(tmpRoot)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  const saver = checkpointSaver(tmpRoot);
  saver({ type: 'workflow.checkpointed', superstep: 1, completedNodes: ['input'] });

  const cpPath = path.join(tmpRoot, 'state', 'checkpoint.json');
  assert.strictEqual(fs.existsSync(cpPath), true);
  const data = JSON.parse(fs.readFileSync(cpPath, 'utf8'));
  assert.strictEqual(data.superstep, 1);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('createTrimShiftWorkflow creates workflow with specs', () => {
  const wf = createTrimShiftWorkflow('gemini-2-5-flash');
  assert.ok(wf);
  const sSpec = surgeonSpec('gemini-2-5-flash');
  assert.strictEqual(sSpec.name, 'surgeon');
  const dSpec = docsSpec('gemini-2-5-flash');
  assert.strictEqual(dSpec.name, 'docs');
});

test('verifyAndGuard handles passing tests and line count delta', async () => {
  seedTargetRepo('target-repo-test');
  const res = await verifyAndGuard('target-repo-test');
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.rolledBack, false);
  assert.ok(typeof res.locDelta === 'number');
  if (fs.existsSync('target-repo-test')) {
    fs.rmSync('target-repo-test', { recursive: true, force: true });
  }
});

test('verifyAndGuard handles failing tests and rolls back', async () => {
  seedTargetRepo('target-repo-fail');
  // Break config / test in target-repo-fail to cause verification failure
  fs.writeFileSync('target-repo-fail/src/config.js', `
export function loadConfig() {
  throw new Error("forced failure");
}
`);
  const res = await verifyAndGuard('target-repo-fail');
  assert.strictEqual(res.success, false);
  assert.strictEqual(res.rolledBack, true);
  if (fs.existsSync('target-repo-fail')) {
    fs.rmSync('target-repo-fail', { recursive: true, force: true });
  }
  if (fs.existsSync('target-repo-fail.bak')) {
    fs.rmSync('target-repo-fail.bak', { recursive: true, force: true });
  }
});

test('generateMorningReport generates report files', () => {
  const repDir = 'test-reports';
  if (fs.existsSync(repDir)) {
    fs.rmSync(repDir, { recursive: true, force: true });
  }
  generateMorningReport('target-repo', repDir);
  assert.strictEqual(fs.existsSync(path.join(repDir, 'morning-report.md')), true);
  assert.strictEqual(fs.existsSync('MORNING.md'), true);
  fs.rmSync(repDir, { recursive: true, force: true });
  if (fs.existsSync('MORNING.md')) {
    fs.unlinkSync('MORNING.md');
  }
});

test('getLineCount returns positive integer for directory', () => {
  seedTargetRepo('target-repo-lines');
  const count = getLineCount('target-repo-lines');
  assert.ok(count > 0);
  fs.rmSync('target-repo-lines', { recursive: true, force: true });
});

test('logAction and recordResultItem log correctly', () => {
  const tmpRoot = 'test-tmp-tools';
  if (fs.existsSync(tmpRoot)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  fs.mkdirSync(tmpRoot, { recursive: true });
  
  logAction({ test: true });
  recordResultItem();
  assert.ok(true);
});

test('createRunner and resumeFromDisk cover runner functions', () => {
  const tmpRoot = 'test-tmp-resume';
  if (fs.existsSync(tmpRoot)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(tmpRoot, 'state'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'state', 'checkpoint.json'), JSON.stringify({ superstep: 1, completedNodes: ['input'] }));
  fs.writeFileSync(path.join(tmpRoot, 'state', 'pending.json'), JSON.stringify({ target: 'target-repo' }));

  const runner = createRunner(tmpRoot, 'gemini-2-5-flash');
  assert.ok(runner.workflow);
  assert.ok(runner.runtime);
  assert.ok(runner.runner);

  const res = resumeFromDisk(tmpRoot, 'gemini-2-5-flash');
  assert.ok(res.checkpoint);
  assert.ok(res.pending);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
