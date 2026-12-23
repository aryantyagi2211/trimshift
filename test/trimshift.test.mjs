import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkpointSaver, createTrimShiftWorkflow, surgeonSpec, docsSpec, createRunner, resumeFromDisk } from '../src/workflow.mjs';
import { RoleModelRouter, classifyModelFailure, getRoleModelChain } from '../src/router.mjs';
import { verifyAndGuard, getLineCount, logAction, recordResultItem } from '../src/tools.mjs';
import {
  collectMorningReportMetrics,
  generateMorningReport,
  getRetryDelayMs,
  hasExhaustedScanAttempts,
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
  const modelRows = [
    {
      timestamp: '2026-12-22T18:00:02.100Z',
      action: 'model_call',
      role: 'surgeon',
      model: 'google:gemini-3.5-flash-lite',
      status: 'failed',
      fallback: false,
      reason: 'quota_exhausted'
    },
    {
      timestamp: '2026-12-22T18:00:02.110Z',
      action: 'model_cooldown',
      role: 'surgeon',
      model: 'google:gemini-3.5-flash-lite',
      reason: 'quota_exhausted'
    },
    {
      timestamp: '2026-12-22T18:00:02.120Z',
      action: 'model_fallback',
      role: 'surgeon',
      from_model: 'google:gemini-3.5-flash-lite',
      to_model: 'ollama:qwen2.5-coder:3b',
      reason: 'quota_exhausted'
    },
    {
      timestamp: '2026-12-22T18:00:02.130Z',
      action: 'model_call',
      role: 'surgeon',
      model: 'ollama:qwen2.5-coder:3b',
      status: 'succeeded',
      fallback: true
    }
  ];
  fs.writeFileSync(
    path.join(root, 'runs', 'night-2026-12-22.jsonl'),
    [...cycleRows, ...verificationRows, ...modelRows].map((row) => JSON.stringify(row)).join('\n') + '\n'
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

test('role model chains keep role order and omit Groq without a key', () => {
  const isolatedHome = path.join(os.tmpdir(), `trimshift-empty-omega-${process.pid}`);
  const withProviders = {
    GOOGLE_API_KEY: 'test-google-key',
    GROQ_API_KEY: 'test-groq-key',
    OLLAMA_BASE_URL: 'http://127.0.0.1:11434',
    OMEGA_HOME: isolatedHome
  };
  assert.deepStrictEqual(getRoleModelChain('surgeon', withProviders), [
    'google:gemini-3.5-flash-lite',
    'groq:llama-3.3-70b-versatile',
    'ollama:qwen2.5-coder:3b'
  ]);
  assert.deepStrictEqual(getRoleModelChain('docs', {
    GOOGLE_API_KEY: 'test-google-key',
    OMEGA_HOME: isolatedHome
  }), [
    'google:gemini-3.5-flash-lite',
    'ollama:phi4-mini'
  ]);
  assert.deepStrictEqual(getRoleModelChain('verify_and_guard', { OMEGA_HOME: isolatedHome }), [
    'ollama:llama3.2:3b'
  ]);
  assert.deepStrictEqual(getRoleModelChain('surgeon', {
    GOOGLE_API_KEY: 'test-google-key',
    OMEGA_HOME: isolatedHome,
    TRIMSHIFT_SURGEON_MODELS: 'ollama:custom-coder,google:custom-flash'
  }), ['ollama:custom-coder', 'google:custom-flash']);
  assert.deepStrictEqual(classifyModelFailure(Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 })), 'quota_exhausted');
  assert.strictEqual(classifyModelFailure(Object.assign(new Error('request'), { status: 429 })), 'rate_limited');
  assert.strictEqual(classifyModelFailure(Object.assign(new Error('request timed out'), { status: 504 })), 'timeout');
  assert.strictEqual(classifyModelFailure(Object.assign(new Error('network'), { cause: Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' }) })), 'connection_error');
  assert.strictEqual(classifyModelFailure(new Error('invalid request')), undefined);
  assert.throws(() => getRoleModelChain('missing_role', {}), /Unknown model role/);
});

test('role router constructs configured Omega providers without making model calls', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trimshift-router-config-'));
  try {
    fs.writeFileSync(
      path.join(home, 'connect.json'),
      JSON.stringify({ credentials: { google: { authMode: 'apiKey', secret: 'mock-google-key' } } })
    );
    const router = new RoleModelRouter({
      env: {
        OMEGA_HOME: home,
        GROQ_API_KEY: 'mock-groq-key',
        OLLAMA_BASE_URL: 'http://127.0.0.1:11434'
      }
    });
    const provider = router.providerFor('surgeon');
    assert.strictEqual(provider.id, 'trimshift:surgeon');
    assert.deepStrictEqual(router.modelsFor('surgeon'), [
      'google:gemini-3.5-flash-lite',
      'groq:llama-3.3-70b-versatile',
      'ollama:qwen2.5-coder:3b'
    ]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('role router falls through cloud models to Ollama and records fallback reasons', async () => {
  const calls = [];
  const events = [];
  const router = new RoleModelRouter({
    env: { GOOGLE_API_KEY: 'test-google-key', GROQ_API_KEY: 'test-groq-key' },
    onEvent: (event) => events.push(event),
    providerFactory: (model) => ({
      id: model,
      supports: ['text'],
      generate: async () => {
        calls.push(model);
        if (model.startsWith('google:')) {
          throw Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 });
        }
        if (model.startsWith('groq:')) {
          throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' });
        }
        return {
          message: { role: 'assistant', content: 'done' },
          usage: { inputTokens: 2, outputTokens: 3 }
        };
      },
      async *stream(request) {
        yield { kind: 'model.stream.completed', response: await this.generate(request) };
      }
    })
  });
  const result = await router.providerFor('surgeon').generate({
    agent: { id: 'surgeon', name: 'surgeon', instructions: 'test', model: 'trimshift:surgeon' },
    messages: [{ role: 'user', content: 'trim' }],
    tools: [],
    modalities: ['text']
  });

  assert.deepStrictEqual(calls, [
    'google:gemini-3.5-flash-lite',
    'groq:llama-3.3-70b-versatile',
    'ollama:qwen2.5-coder:3b'
  ]);
  assert.match(result.message.content, /done/);
  assert.deepStrictEqual(
    events.filter((event) => event.action === 'model_fallback').map((event) => [
      event.from_model,
      event.to_model,
      event.reason
    ]),
    [
      ['google:gemini-3.5-flash-lite', 'groq:llama-3.3-70b-versatile', 'quota_exhausted'],
      ['groq:llama-3.3-70b-versatile', 'ollama:qwen2.5-coder:3b', 'connection_error']
    ]
  );
  assert.strictEqual(events.filter((event) => event.action === 'model_cooldown').length, 1);
  const ollamaCall = events.find((event) => event.action === 'model_call' && event.status === 'succeeded');
  assert.strictEqual(ollamaCall.model, 'ollama:qwen2.5-coder:3b');
  assert.deepStrictEqual(ollamaCall.usage, { inputTokens: 2, outputTokens: 3 });
});

test('role router cools a quota-exhausted model for subsequent requests', async () => {
  const calls = [];
  const events = [];
  const router = new RoleModelRouter({
    env: { GOOGLE_API_KEY: 'test-google-key', GROQ_API_KEY: 'test-groq-key' },
    onEvent: (event) => events.push(event),
    providerFactory: (model) => ({
      id: model,
      supports: ['text'],
      generate: async () => {
        calls.push(model);
        if (model.startsWith('google:')) {
          throw new Error('RESOURCE_EXHAUSTED: daily quota');
        }
        return { message: { role: 'assistant', content: 'done' } };
      },
      async *stream(request) {
        yield { kind: 'model.stream.completed', response: await this.generate(request) };
      }
    })
  });
  const provider = router.providerFor('surgeon');
  const request = {
    agent: { id: 'surgeon', name: 'surgeon', instructions: 'test', model: provider.id },
    messages: [{ role: 'user', content: 'trim' }],
    tools: [],
    modalities: ['text']
  };

  await provider.generate(request);
  await provider.generate(request);

  assert.strictEqual(calls.filter((model) => model.startsWith('google:')).length, 1);
  assert.strictEqual(calls.filter((model) => model.startsWith('groq:')).length, 2);
  assert.strictEqual(events.filter((event) => event.action === 'model_cooldown').length, 1);
});

test('role router streams through the first available model', async () => {
  const events = [];
  const router = new RoleModelRouter({
    env: { OMEGA_HOME: path.join(os.tmpdir(), `trimshift-empty-omega-${process.pid}`) },
    onEvent: (event) => events.push(event),
    providerFactory: (model) => ({
      id: model,
      supports: ['text'],
      generate: async () => ({ message: { role: 'assistant', content: 'streamed' } }),
      async *stream(request) {
        yield {
          kind: 'model.stream.completed',
          response: await this.generate(request)
        };
      }
    })
  });
  const provider = router.providerFor('surgeon');
  const request = {
    agent: { id: 'surgeon', name: 'surgeon', instructions: 'test', model: provider.id },
    messages: [{ role: 'user', content: 'trim' }],
    tools: [],
    modalities: ['text']
  };
  const streamEvents = [];
  for await (const event of provider.stream(request)) {
    streamEvents.push(event);
  }

  assert.ok(streamEvents.some((event) => event.kind === 'model.stream.completed'));
  assert.strictEqual(events.filter((event) => event.action === 'model_call' && event.status === 'succeeded').length, 1);
});

test('role router honors provider retryDelay before cooling a rate-limited route', async () => {
  const events = [];
  const router = new RoleModelRouter({
    env: { GOOGLE_API_KEY: 'mock-google-key', GROQ_API_KEY: 'mock-groq-key' },
    onEvent: (event) => events.push(event),
    providerFactory: (model) => ({
      id: model,
      supports: ['text'],
      generate: async () => {
        if (model.startsWith('google:')) {
          throw Object.assign(new Error('rate limit'), { status: 429, retryDelay: '1.25s' });
        }
        return { message: { role: 'assistant', content: 'recovered' } };
      }
    })
  });
  const provider = router.providerFor('surgeon');
  await provider.generate({
    agent: { id: 'surgeon', name: 'surgeon', instructions: 'test', model: provider.id },
    messages: [{ role: 'user', content: 'trim' }],
    tools: [],
    modalities: ['text']
  });

  const cooldown = events.find((event) => event.action === 'model_cooldown');
  assert.strictEqual(cooldown.reason, 'rate_limited');
  assert.strictEqual(cooldown.retryDelayMs, 1250);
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
    assert.strictEqual(metrics.modelCallCount, 2);
    assert.strictEqual(metrics.fallbackCount, 1);
    assert.strictEqual(metrics.cooldownCount, 1);
    assert.strictEqual(metrics.ollamaFallbacksSucceeded, 1);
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
  assert.strictEqual(hasExhaustedScanAttempts({ attempts: 2 }), false);
  assert.strictEqual(hasExhaustedScanAttempts({ attempts: 3 }), true);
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
    assert.match(report, /Model Usage & Fallbacks/);
    assert.match(report, /Fallback events:\*\* 1/);
    assert.match(report, /Successful Ollama fallbacks:\*\* 1/);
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
