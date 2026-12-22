import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkpointSaver, createTrimShiftWorkflow, surgeonSpec, docsSpec, createRunner, resumeFromDisk } from '../src/workflow.mjs';
import { verifyAndGuard, getLineCount, logAction, recordResultItem } from '../src/tools.mjs';
import { generateMorningReport, persistCycleState } from '../scripts/shift.mjs';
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

test('persistCycleState writes state files and a timestamped run entry', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trimshift-cycle-state-'));
  const timestamp = new Date().toISOString();
  const logEntry = { timestamp, cycle: 1, status: 'succeeded' };

  try {
    persistCycleState(tmpRoot, {
      pending: { items: [] },
      results: { completedIds: ['scan-1'] },
      checkpoint: { cycle: 1 },
      logEntry
    });

    assert.deepStrictEqual(
      JSON.parse(fs.readFileSync(path.join(tmpRoot, 'state', 'pending.json'), 'utf8')),
      { items: [] }
    );
    assert.deepStrictEqual(
      JSON.parse(fs.readFileSync(path.join(tmpRoot, 'state', 'results.json'), 'utf8')),
      { completedIds: ['scan-1'] }
    );
    assert.deepStrictEqual(
      JSON.parse(fs.readFileSync(path.join(tmpRoot, 'state', 'checkpoint.json'), 'utf8')),
      { cycle: 1 }
    );
    const runLog = path.join(tmpRoot, 'runs', `night-${timestamp.split('T')[0]}.jsonl`);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(runLog, 'utf8').trim()), logEntry);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('createTrimShiftWorkflow creates workflow with specs', () => {
  const wf = createTrimShiftWorkflow('google:gemini-3.5-flash-lite');
  assert.ok(wf);
  assert.deepStrictEqual(wf.nodes.map((node) => node.kind), ['input', 'agent', 'tool', 'agent', 'output']);
  assert.strictEqual(wf.nodes[1].config.agent.id, 'surgeon');
  assert.strictEqual(wf.nodes[2].config.tool, 'verify_and_guard');
  assert.strictEqual(wf.nodes[3].config.agent.id, 'docs');
  const sSpec = surgeonSpec('google:gemini-3.5-flash-lite');
  assert.strictEqual(sSpec.name, 'surgeon');
  const dSpec = docsSpec('google:gemini-3.5-flash-lite');
  assert.strictEqual(dSpec.name, 'docs');
});

test('verifyAndGuard handles passing tests and line count delta', async () => {
  seedTargetRepo('target-repo-test');
  const res = await verifyAndGuard('target-repo-test', undefined, 'target-repo-test');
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
  const res = await verifyAndGuard('target-repo-fail', undefined, 'target-repo-fail');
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
  const repDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trimshift-report-'));
  const morningPath = path.resolve('MORNING.md');
  const hadMorningReport = fs.existsSync(morningPath);
  const previousMorningReport = hadMorningReport ? fs.readFileSync(morningPath) : null;

  try {
    generateMorningReport('target-repo', repDir);
    assert.strictEqual(fs.existsSync(path.join(repDir, 'morning-report.md')), true);
    assert.strictEqual(fs.existsSync(morningPath), true);
  } finally {
    fs.rmSync(repDir, { recursive: true, force: true });
    if (hadMorningReport) {
      fs.writeFileSync(morningPath, previousMorningReport);
    } else if (fs.existsSync(morningPath)) {
      fs.unlinkSync(morningPath);
    }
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
  
  logAction({ test: true }, tmpRoot);
  recordResultItem(tmpRoot);
  assert.ok(fs.existsSync(path.join(tmpRoot, 'runs')));
  assert.ok(fs.existsSync(path.join(tmpRoot, 'state', 'results.json')));
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('createRunner and resumeFromDisk cover runner functions', () => {
  const tmpRoot = 'test-tmp-resume';
  if (fs.existsSync(tmpRoot)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(tmpRoot, 'state'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'state', 'checkpoint.json'), JSON.stringify({ superstep: 1, completedNodes: ['input'] }));
  fs.writeFileSync(path.join(tmpRoot, 'state', 'pending.json'), JSON.stringify({ target: 'target-repo' }));

  const runner = createRunner(tmpRoot, 'google:gemini-3.5-flash-lite');
  assert.ok(runner.workflow);
  assert.ok(runner.runtime);
  assert.ok(runner.runner);
  assert.strictEqual(runner.runtime.providers.get('google:gemini-3.5-flash-lite').id, 'google:gemini-3.5-flash-lite');
  assert.strictEqual(runner.runtime.tools.get('verify_and_guard').name, 'verify_and_guard');

  const res = resumeFromDisk(tmpRoot, 'google:gemini-3.5-flash-lite');
  assert.ok(res.checkpoint);
  assert.ok(res.pending);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
