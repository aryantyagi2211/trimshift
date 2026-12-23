import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkpointSaver, createTrimShiftWorkflow, surgeonSpec, docsSpec, createRunner, resumeFromDisk } from '../src/workflow.mjs';
import { verifyAndGuard, getLineCount, logAction, recordResultItem } from '../src/tools.mjs';
import {
  collectMorningReportMetrics,
  generateMorningReport,
  getRetryDelayMs,
  persistCycleState
} from '../scripts/shift.mjs';
import { seedTargetRepo } from '../scripts/seed-target.mjs';

function seedMorningReportArtifacts(root) {
  const paths = ['runs', 'state', 'target-repo.bak/src', 'target-repo/src', 'target-repo'];
  for (const directory of paths) {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
  }
  const cycleRows = [
    {
      timestamp: '2026-12-22T18:00:01.000Z',
      cycle: 1,
      itemId: 'scan-1',
      status: 'succeeded',
      elapsedMs: 1000
    },
    {
      timestamp: '2026-12-22T18:00:02.000Z',
      cycle: 2,
      itemId: 'scan-2',
      status: 'failed',
      elapsedMs: 2000,
      error: '429 RESOURCE_EXHAUSTED {"retryDelay":"40300s"}'
    },
    {
      timestamp: '2026-12-22T18:00:03.000Z',
      cycle: 3,
      itemId: 'scan-2',
      status: 'failed',
      elapsedMs: 3000,
      error: 'temporary network error'
    }
  ];
  const verificationRows = [
    { timestamp: '2026-12-22T18:00:01.500Z', action: 'verify_and_guard', status: 'passed' },
    {
      timestamp: '2026-12-22T18:00:02.500Z',
      action: 'verify_and_guard',
      status: 'rolled_back',
      error: 'target tests failed'
    }
  ];
  fs.writeFileSync(
    path.join(root, 'runs', 'night-2026-12-22.jsonl'),
    [...cycleRows, ...verificationRows].map((row) => JSON.stringify(row)).join('\n') + '\n'
  );
  fs.writeFileSync(path.join(root, 'state', 'results.json'), JSON.stringify({
    completedIds: ['legacy-item', 'scan-1', 'scan-1'],
    cycles: cycleRows.map((row) => ({
      id: row.itemId,
      status: row.status,
      completedAt: row.timestamp,
      startedAt: new Date(Date.parse(row.timestamp) - row.elapsedMs).toISOString(),
      elapsedMs: row.elapsedMs,
      ...(row.error ? { error: row.error } : {})
    }))
  }));
  fs.writeFileSync(path.join(root, 'state', 'checkpoint.json'), JSON.stringify({
    cycle: 3,
    status: 'failed',
    updatedAt: cycleRows[2].timestamp
  }));
  fs.writeFileSync(path.join(root, 'state', 'pending.json'), JSON.stringify({
    items: [{ id: 'scan-2', status: 'pending' }]
  }));

  fs.writeFileSync(path.join(root, 'target-repo.bak', 'src', 'app.js'), 'const app = 1;\n');
  fs.writeFileSync(path.join(root, 'target-repo.bak', 'README.md'), 'before\nsnapshot');
  fs.writeFileSync(path.join(root, 'target-repo.bak', 'unused.js'), 'unused\n');
  fs.writeFileSync(path.join(root, 'target-repo', 'src', 'app.js'), 'const app = 2;\n');
  fs.writeFileSync(path.join(root, 'target-repo', 'README.md'), 'before\nsnapshot');
  fs.writeFileSync(path.join(root, 'target-repo', 'new.md'), 'new file\n');
}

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

test('collectMorningReportMetrics counts real run, state, and snapshot metrics', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trimshift-morning-metrics-'));
  try {
    seedMorningReportArtifacts(root);
    const metrics = collectMorningReportMetrics({ root });

    assert.strictEqual(metrics.cyclesAttempted, 3);
    assert.strictEqual(metrics.cyclesSucceeded, 1);
    assert.strictEqual(metrics.cyclesFailed, 2);
    assert.strictEqual(metrics.quotaHits, 1);
    assert.strictEqual(metrics.completedScanIds, 1);
    assert.strictEqual(metrics.rollbacks, 1);
    assert.strictEqual(metrics.verificationFailures, 1);
    assert.strictEqual(metrics.totalElapsedMs, 3000);
    assert.strictEqual(metrics.startedAt, '2026-12-22T18:00:00.000Z');
    assert.strictEqual(metrics.endedAt, '2026-12-22T18:00:03.000Z');
    assert.strictEqual(metrics.pendingScans, 1);
    assert.strictEqual(metrics.checkpoint.status, 'failed');
    assert.deepStrictEqual(metrics.snapshots.filesChanged, ['src/app.js']);
    assert.deepStrictEqual(metrics.snapshots.filesRemoved, ['unused.js']);
    assert.deepStrictEqual(metrics.snapshots.filesAdded, ['new.md']);
    assert.strictEqual(metrics.snapshots.locBefore, 4);
    assert.strictEqual(metrics.snapshots.locAfter, 4);
    assert.strictEqual(metrics.snapshots.locDelta, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getRetryDelayMs honors retryDelay, caps it, and backs off quota retries', () => {
  assert.strictEqual(getRetryDelayMs(new Error('429 RESOURCE_EXHAUSTED {"retryDelay":"1.25s"}')), 1250);
  assert.strictEqual(getRetryDelayMs({ message: '429 RESOURCE_EXHAUSTED', retryDelay: '40300s' }), 300_000);
  assert.strictEqual(getRetryDelayMs(new Error('429 RESOURCE_EXHAUSTED'), 1), 30_000);
  assert.strictEqual(getRetryDelayMs(new Error('429 RESOURCE_EXHAUSTED'), 4), 240_000);
  assert.strictEqual(getRetryDelayMs(new Error('temporary error'), 1), 5_000);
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

test('generateMorningReport writes metrics to both report files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trimshift-report-'));
  try {
    seedMorningReportArtifacts(root);
    generateMorningReport('target-repo', 'reports', root);
    const morningReport = fs.readFileSync(path.join(root, 'MORNING.md'), 'utf8');
    const report = fs.readFileSync(path.join(root, 'reports', 'morning-report.md'), 'utf8');
    assert.strictEqual(morningReport, report);
    assert.match(report, /Cycles attempted:\*\* 3/);
    assert.match(report, /429 \/ RESOURCE_EXHAUSTED quota hits:\*\* 1/);
    assert.match(report, /Total LOC before:\*\* 4/);
    assert.match(report, /Total LOC after:\*\* 4/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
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
  const previousOmegaHome = process.env.OMEGA_HOME;
  if (fs.existsSync(tmpRoot)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(tmpRoot, 'state'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'state', 'checkpoint.json'), JSON.stringify({ superstep: 1, completedNodes: ['input'] }));
  fs.writeFileSync(path.join(tmpRoot, 'state', 'pending.json'), JSON.stringify({ target: 'target-repo' }));

  process.env.OMEGA_HOME = tmpRoot;
  try {
    const runner = createRunner(tmpRoot, 'google:gemini-3.5-flash-lite');
    assert.ok(runner.workflow);
    assert.ok(runner.runtime);
    assert.ok(runner.runner);
    assert.strictEqual(runner.runtime.tools.get('verify_and_guard').name, 'verify_and_guard');

    const res = resumeFromDisk(tmpRoot, 'google:gemini-3.5-flash-lite');
    assert.ok(res.checkpoint);
    assert.ok(res.pending);
  } finally {
    if (previousOmegaHome === undefined) {
      delete process.env.OMEGA_HOME;
    } else {
      process.env.OMEGA_HOME = previousOmegaHome;
    }

    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
