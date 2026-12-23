import fs from 'node:fs';
import path from 'node:path';
import { createRunner } from '../src/workflow.mjs';

const HEARTBEAT_INTERVAL_MS = 60_000;
const ERROR_RETRY_DELAY_MS = 5_000;
const QUOTA_RETRY_BASE_MS = 30_000;
const MAX_RETRY_DELAY_MS = 5 * 60_000;
const QUOTA_ERROR_PATTERN = /\b429\b|RESOURCE_EXHAUSTED/i;

function readJsonArtifact(filePath, fallback) {
  if (!fs.existsSync(filePath)) {
    return fallback;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`Could not parse ${filePath}: ${error.message}`, { cause: error });
  }
}

function lineCount(buffer) {
  if (buffer.length === 0 || buffer.includes(0)) {
    return 0;
  }
  const lines = buffer.toString('utf8').split(/\r\n|\n|\r/);
  if (lines.at(-1) === '') {
    lines.pop();
  }
  return lines.length;
}

function snapshotFiles(root) {
  const files = new Map();
  if (!fs.existsSync(root)) {
    return files;
  }
  function walk(directory, relativeDirectory = '') {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const relativePath = path.join(relativeDirectory, entry.name);
      const reportPath = relativePath.split(path.sep).join('/');
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(absolutePath, relativePath);
      } else if (entry.isFile()) {
        const content = fs.readFileSync(absolutePath);
        files.set(reportPath, { content, lines: lineCount(content) });
      }
    }
  }
  walk(root);
  return files;
}

function compareSnapshots(beforeRoot, afterRoot) {
  const before = snapshotFiles(beforeRoot);
  const after = snapshotFiles(afterRoot);
  const changed = [];
  const removed = [];
  const added = [];
  for (const [file, previous] of before) {
    const current = after.get(file);
    if (!current) {
      removed.push(file);
    } else if (!previous.content.equals(current.content)) {
      changed.push(file);
    }
  }
  for (const file of after.keys()) {
    if (!before.has(file)) {
      added.push(file);
    }
  }
  const locBefore = [...before.values()].reduce((total, file) => total + file.lines, 0);
  const locAfter = [...after.values()].reduce((total, file) => total + file.lines, 0);
  return {
    filesBefore: before.size,
    filesAfter: after.size,
    filesChanged: changed.sort(),
    filesRemoved: removed.sort(),
    filesAdded: added.sort(),
    locBefore,
    locAfter,
    locDelta: locAfter - locBefore
  };
}

function quotaErrorText(error) {
  if (typeof error === 'string') {
    return error;
  }
  if (error instanceof Error) {
    return `${error.message}\n${error.cause ? quotaErrorText(error.cause) : ''}`;
  }
  try {
    return JSON.stringify(error ?? '');
  } catch {
    return String(error);
  }
}

function parseRetryDelay(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value !== 'string') {
    return undefined;
  }
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i);
  if (!match) {
    return undefined;
  }
  const units = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
  return Number(match[1]) * units[(match[2] || 'ms').toLowerCase()];
}

export function getRetryDelayMs(error, attempt = 1) {
  const text = quotaErrorText(error);
  const quotaHit = QUOTA_ERROR_PATTERN.test(text);
  const directRetryDelay = parseRetryDelay(error?.retryDelay);
  const textRetryDelay = text.match(/["']?retryDelay["']?\s*:\s*["']?(\d+(?:\.\d+)?\s*(?:ms|s|m|h)?)/i)?.[1];
  const retryDelay = directRetryDelay ?? parseRetryDelay(textRetryDelay);
  if (retryDelay !== undefined) {
    return Math.min(MAX_RETRY_DELAY_MS, Math.max(1_000, retryDelay));
  }
  if (quotaHit) {
    const retryNumber = Math.max(1, Math.floor(Number(attempt) || 1));
    const exponentialDelay = QUOTA_RETRY_BASE_MS * (2 ** Math.min(retryNumber - 1, 20));
    return Math.min(MAX_RETRY_DELAY_MS, exponentialDelay);
  }
  return ERROR_RETRY_DELAY_MS;
}

function readRunLogRows(root) {
  const runsDir = path.join(root, 'runs');
  if (!fs.existsSync(runsDir)) {
    return { files: [], rows: [] };
  }
  const files = fs.readdirSync(runsDir)
    .filter((name) => /^night-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
    .sort();
  const rows = [];
  for (const file of files) {
    const filePath = path.join(runsDir, file);
    for (const [index, line] of fs.readFileSync(filePath, 'utf8').split(/\r\n|\n/).entries()) {
      if (!line.trim()) {
        continue;
      }
      try {
        rows.push({ ...JSON.parse(line), sourceFile: file });
      } catch (error) {
        throw new Error(`Could not parse ${filePath} line ${index + 1}: ${error.message}`, { cause: error });
      }
    }
  }
  return { files, rows };
}

function cycleRecordKey(record) {
  const id = record.itemId || record.id || '';
  const timestamp = record.timestamp || record.completedAt || '';
  return `${id}|${record.status || ''}|${timestamp}`;
}

function formatReportDuration(milliseconds) {
  const totalSeconds = Math.max(0, milliseconds / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = (totalSeconds % 60).toFixed(3).replace(/\.?0+$/, '');
  return `${hours}h ${minutes}m ${seconds}s`;
}

export function collectMorningReportMetrics({
  root = '.',
  targetRoot = 'target-repo',
  backupRoot = 'target-repo.bak'
} = {}) {
  const { files: runLogFiles, rows } = readRunLogRows(root);
  const stateDir = path.join(root, 'state');
  const results = readJsonArtifact(path.join(stateDir, 'results.json'), {});
  const checkpoint = readJsonArtifact(path.join(stateDir, 'checkpoint.json'), null);
  const pending = readJsonArtifact(path.join(stateDir, 'pending.json'), null);

  const cyclesByKey = new Map();
  for (const record of Array.isArray(results.cycles) ? results.cycles : []) {
    cyclesByKey.set(cycleRecordKey(record), record);
  }
  for (const row of rows) {
    if (Number.isInteger(row.cycle) && row.itemId && row.status) {
      const key = cycleRecordKey(row);
      cyclesByKey.set(key, { ...cyclesByKey.get(key), ...row });
    }
  }
  const cycles = [...cyclesByKey.values()];
  const succeeded = cycles.filter((record) => record.status === 'succeeded');
  const failed = cycles.filter((record) => record.status === 'failed');
  const quotaHits = failed.filter((record) => QUOTA_ERROR_PATTERN.test(quotaErrorText(record.error)));
  const elapsedRecords = cycles
    .filter((record) => Number.isFinite(record.elapsedMs) && record.timestamp)
    .map((record) => ({
      elapsedMs: record.elapsedMs,
      endedAt: Date.parse(record.timestamp)
    }));
  const totalElapsedMs = elapsedRecords.reduce((maximum, record) => Math.max(maximum, record.elapsedMs), 0);
  const endMs = elapsedRecords.length
    ? Math.max(...elapsedRecords.map((record) => record.endedAt))
    : undefined;
  const startMs = Number.isFinite(endMs) ? endMs - totalElapsedMs : undefined;

  const completedScanIds = new Set(
    (Array.isArray(results.completedIds) ? results.completedIds : [])
      .filter((id) => typeof id === 'string' && id.startsWith('scan-'))
  );
  for (const record of succeeded) {
    const id = record.itemId || record.id;
    if (typeof id === 'string' && id.startsWith('scan-')) {
      completedScanIds.add(id);
    }
  }

  const verificationEvents = rows.filter((row) => row.action === 'verify_and_guard');
  const rollbacks = verificationEvents.filter((row) => row.status === 'rolled_back').length;
  const verificationFailures = verificationEvents.filter(
    (row) => row.status !== 'passed' || Boolean(row.error)
  ).length;
  const pendingItems = Array.isArray(pending?.items) ? pending.items : [];
  const snapshots = compareSnapshots(
    path.join(root, backupRoot),
    path.join(root, targetRoot)
  );

  return {
    generatedAt: new Date().toISOString(),
    runLogFiles,
    totalElapsedMs,
    startedAt: Number.isFinite(startMs) ? new Date(startMs).toISOString() : null,
    endedAt: Number.isFinite(endMs) ? new Date(endMs).toISOString() : null,
    cyclesAttempted: cycles.length,
    cyclesSucceeded: succeeded.length,
    cyclesFailed: failed.length,
    quotaHits: quotaHits.length,
    completedScanIds: completedScanIds.size,
    rollbacks,
    verificationFailures,
    checkpoint: checkpoint
      ? { cycle: checkpoint.cycle ?? null, status: checkpoint.status ?? null, updatedAt: checkpoint.updatedAt ?? null }
      : null,
    pendingScans: pendingItems.length,
    snapshots
  };
}

export function generateMorningReport(targetRoot = 'target-repo', reportsDir = 'reports', root = '.') {
  const metrics = collectMorningReportMetrics({ root, targetRoot });
  const reportContent = `# TrimShift Morning Report

Generated: ${metrics.generatedAt}
Run logs: ${metrics.runLogFiles.length ? metrics.runLogFiles.map((file) => `\`${file}\``).join(', ') : 'None found'}

## Overnight Summary
- **Runtime / elapsed:** ${formatReportDuration(metrics.totalElapsedMs)}${metrics.startedAt && metrics.endedAt ? ` (${metrics.startedAt} to ${metrics.endedAt})` : ''}
- **Cycles attempted:** ${metrics.cyclesAttempted}
- **Cycles succeeded:** ${metrics.cyclesSucceeded}
- **Cycles failed:** ${metrics.cyclesFailed}
- **429 / RESOURCE_EXHAUSTED quota hits:** ${metrics.quotaHits}
- **Unique scan IDs completed:** ${metrics.completedScanIds}
- **Verification rollbacks:** ${metrics.rollbacks}
- **Verification failures:** ${metrics.verificationFailures}
- **Last checkpoint:** ${metrics.checkpoint ? `cycle ${metrics.checkpoint.cycle}, ${metrics.checkpoint.status}, updated ${metrics.checkpoint.updatedAt}` : 'not recorded'}
- **Pending scans:** ${metrics.pendingScans}

## Before vs. After Scorecard
- **Target repository:** \`${targetRoot}\`
- **Files before / after:** ${metrics.snapshots.filesBefore} / ${metrics.snapshots.filesAfter}
- **Files changed:** ${metrics.snapshots.filesChanged.length}${metrics.snapshots.filesChanged.length ? ` (${metrics.snapshots.filesChanged.map((file) => `\`${file}\``).join(', ')})` : ''}
- **Files removed:** ${metrics.snapshots.filesRemoved.length}${metrics.snapshots.filesRemoved.length ? ` (${metrics.snapshots.filesRemoved.map((file) => `\`${file}\``).join(', ')})` : ''}
- **Files added:** ${metrics.snapshots.filesAdded.length}${metrics.snapshots.filesAdded.length ? ` (${metrics.snapshots.filesAdded.map((file) => `\`${file}\``).join(', ')})` : ''}
- **Total LOC before:** ${metrics.snapshots.locBefore}
- **Total LOC after:** ${metrics.snapshots.locAfter}
- **LOC delta:** ${metrics.snapshots.locDelta > 0 ? '+' : ''}${metrics.snapshots.locDelta}

---
*Metrics are calculated from the run logs, persisted state, and target-repository snapshots.*
`;

  const reportPath = path.join(root, reportsDir, 'morning-report.md');
  const morningPath = path.join(root, 'MORNING.md');
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.mkdirSync(path.dirname(morningPath), { recursive: true });
  fs.writeFileSync(reportPath, reportContent, 'utf8');
  fs.writeFileSync(morningPath, reportContent, 'utf8');
  console.log(`Morning report generated successfully in ${reportPath} and ${morningPath}`);
  return metrics;
}

function writeJson(filePath, data) {
  const tempFile = `${filePath}.tmp`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tempFile, filePath);
}

export function persistCycleState(root, { pending, results, checkpoint, logEntry }) {
  const stateDir = path.join(root, 'state');
  writeJson(path.join(stateDir, 'checkpoint.json'), checkpoint);
  writeJson(path.join(stateDir, 'pending.json'), pending);
  writeJson(path.join(stateDir, 'results.json'), results);

  const timestamp = new Date(logEntry.timestamp).toISOString();
  const runDate = timestamp.split('T')[0];
  const runsDir = path.join(root, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.appendFileSync(
    path.join(runsDir, `night-${runDate}.jsonl`),
    `${JSON.stringify({ ...logEntry, timestamp })}\n`,
    'utf8'
  );
}

function readJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) {
    return fallback;
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function formatDuration(milliseconds) {
  const totalSeconds = Math.max(0, Math.ceil(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${hours}h ${minutes}m ${seconds}s`;
}

function statusLine(cycle, startedAt, endTime, action) {
  const now = Date.now();
  const elapsed = now - startedAt;
  const remaining = endTime - now;
  console.log(
    `[${new Date(now).toISOString()}] cycle=${cycle} elapsed=${formatDuration(elapsed)} remaining=${formatDuration(remaining)} action=${action}`
  );
}

function waitForDelay(milliseconds, isShuttingDown, getShutdownWaiter) {
  if (milliseconds <= 0 || isShuttingDown()) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const timer = setTimeout(finish, milliseconds);
    getShutdownWaiter(() => finish());

    function finish() {
      clearTimeout(timer);
      getShutdownWaiter(null);
      resolve();
    }
  });
}

function makeScanItem(cycle) {
  return {
    id: `scan-${cycle}-${Date.now()}`,
    action: 'Scan target-repo/ for bloat, dead code, or documentation drift',
    status: 'pending',
    attempts: 0
  };
}

async function main() {
  const hours = Number(process.env.NIGHT_SHIFT_HOURS || 6.15);
  console.log(`Starting TrimShift Night Shift Supervisor (duration: ${hours} hours)...`);

  const endTime = Date.now() + (Number(process.env.NIGHT_SHIFT_HOURS || 6.15) * 60 * 60 * 1000);
  if (!Number.isFinite(endTime)) {
    throw new Error('NIGHT_SHIFT_HOURS must be a finite number');
  }

  const stateDir = 'state';
  const pendingFile = path.join(stateDir, 'pending.json');
  const checkpointFile = path.join(stateDir, 'checkpoint.json');
  const resultsFile = path.join(stateDir, 'results.json');
  const pending = readJson(pendingFile, {
    target: 'target-repo',
    startedAt: new Date().toISOString(),
    items: []
  });
  pending.items = Array.isArray(pending.items) ? pending.items : [];
  const results = readJson(resultsFile, { completedIds: [] });
  results.completedIds = Array.isArray(results.completedIds) ? results.completedIds : [];
  results.cycles = Array.isArray(results.cycles) ? results.cycles : [];
  results.failedCycles = Array.isArray(results.failedCycles) ? results.failedCycles : [];

  let cycle = Number(pending.cycleCount) || 0;
  if (pending.items.length === 0 && cycle === 0) {
    pending.items.push(makeScanItem(cycle + 1));
  }
  let shutdownRequested = false;
  let activeController;
  let shutdownWaiter = null;
  const requestShutdown = (signal) => {
    if (!shutdownRequested) {
      shutdownRequested = true;
      console.log(`Received ${signal}; stopping the current workflow and generating the morning report.`);
      activeController?.abort(new Error(`Night shift interrupted by ${signal}`));
      shutdownWaiter?.();
    }
  };
  const onSigint = () => requestShutdown('SIGINT');
  const onSigterm = () => requestShutdown('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  const startedAt = Date.now();
  const heartbeatIntervalMs = Math.min(
    HEARTBEAT_INTERVAL_MS,
    Math.max(1_000, (endTime - startedAt) / 10)
  );

  try {
    while (Date.now() < endTime && !shutdownRequested) {
      if (pending.items.length === 0) {
        const waitMs = Math.min(heartbeatIntervalMs, endTime - Date.now());
        statusLine(cycle, startedAt, endTime, `heartbeat; rescanning target-repo/ in ${formatDuration(waitMs)}`);
        await waitForDelay(waitMs, () => shutdownRequested, (waiter) => {
          shutdownWaiter = waiter;
        });
        if (Date.now() >= endTime || shutdownRequested) {
          break;
        }
        pending.items.push(makeScanItem(cycle + 1));
        writeJson(pendingFile, pending);
        continue;
      }

      const item = pending.items[0];
      cycle += 1;
      pending.cycleCount = cycle;
      item.status = 'in_progress';
      item.attempts = (Number(item.attempts) || 0) + 1;
      item.startedAt = new Date().toISOString();
      writeJson(pendingFile, pending);
      statusLine(cycle, startedAt, endTime, `running Omega workflow for ${item.id}`);

      let runResult;
      let cycleError;
      const cycleStartedAt = Date.now();
      const controller = new AbortController();
      activeController = controller;
      const deadlineTimer = setTimeout(
        () => controller.abort(new Error('Night shift reached its end time')),
        Math.max(0, endTime - Date.now())
      );

      try {
        const { workflow, runner } = createRunner();
        runResult = await runner.run(workflow, {
          input: {
            target: 'target-repo',
            pendingItem: item
          },
          signal: controller.signal
        });
        if (runResult.status !== 'succeeded') {
          const failedStep = runResult.steps.find((step) => step.status === 'failed');
          const detail = runResult.statusReason || failedStep?.error;
          throw new Error(
            `Omega workflow ended with status "${runResult.status}"${detail ? `: ${detail}` : ''}`
          );
        }
      } catch (error) {
        cycleError = error;
      } finally {
        clearTimeout(deadlineTimer);
        activeController = undefined;
      }

      const persistedResults = readJson(resultsFile, { completedIds: [] });
      if (Array.isArray(persistedResults.completedIds)) {
        for (const id of persistedResults.completedIds) {
          if (!results.completedIds.includes(id)) {
            results.completedIds.push(id);
          }
        }
      }

      const completedAt = new Date().toISOString();
      const status = cycleError ? 'failed' : 'succeeded';
      const retryDelayMs = cycleError
        ? getRetryDelayMs(cycleError, item.attempts)
        : undefined;
      if (cycleError) {
        item.status = 'pending';
        item.lastError = cycleError.message || String(cycleError);
        item.lastAttemptAt = completedAt;
      } else {
        pending.items.shift();
        if (!results.completedIds.includes(item.id)) {
          results.completedIds.push(item.id);
        }
      }

      const cycleRecord = {
        id: item.id,
        status,
        startedAt: item.startedAt,
        completedAt,
        durationMs: Date.now() - cycleStartedAt,
        ...(cycleError ? { error: item.lastError } : { workflowRunId: runResult.id })
      };
      if (cycleError) {
        results.failedCycles.push(cycleRecord);
      }
      results.cycles.push(cycleRecord);

      const previousCheckpoint = readJson(checkpointFile, {});
      const checkpoint = {
        ...previousCheckpoint,
        cycle,
        itemId: item.id,
        status,
        updatedAt: completedAt,
        ...(runResult ? { workflowRunId: runResult.id, superstep: runResult.supersteps } : {}),
        ...(cycleError ? { error: item.lastError } : {})
      };
      const elapsedMs = Date.now() - startedAt;
      const remainingMs = Math.max(0, endTime - Date.now());
      const action = cycleError
        ? `workflow error; retrying ${item.id} after ${formatDuration(retryDelayMs)}`
        : `completed ${item.id}; surgeon -> verify_and_guard -> docs`;

      persistCycleState('.', {
        pending,
        results,
        checkpoint,
        logEntry: {
          timestamp: completedAt,
          cycle,
          itemId: item.id,
          status,
          elapsedMs,
          remainingMs,
          action,
          ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
          ...(cycleError ? { error: item.lastError } : { workflowRunId: runResult.id })
        }
      });
      statusLine(cycle, startedAt, endTime, action);

      if (cycleError) {
        console.error(`Cycle ${cycle} failed: ${item.lastError}`);
        await waitForDelay(
          Math.min(retryDelayMs, Math.max(0, endTime - Date.now())),
          () => shutdownRequested,
          (waiter) => {
            shutdownWaiter = waiter;
          }
        );
      }
    }
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  }

  generateMorningReport();
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main().catch((error) => {
    console.error('Night shift stopped unexpectedly:', error);
    process.exitCode = 1;
  });
}
