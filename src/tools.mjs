import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';

export function getLineCount(dir) {
  let count = 0;
  function walk(currentDir) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== '.git' && entry.name !== 'state' && entry.name !== 'runs') {
          walk(fullPath);
        }
      } else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.md') || entry.name.endsWith('.json'))) {
        const content = fs.readFileSync(fullPath, 'utf8');
        count += content.split('\n').length;
      }
    }
  }
  walk(dir);
  return count;
}

export function backupTargetRepo(targetRoot = 'target-repo', backupDir = 'target-repo.bak') {
  if (fs.existsSync(backupDir)) {
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
  fs.cpSync(targetRoot, backupDir, { recursive: true });
}

export function restoreTargetRepo(targetRoot = 'target-repo', backupDir = 'target-repo.bak') {
  if (fs.existsSync(backupDir)) {
    fs.rmSync(targetRoot, { recursive: true, force: true });
    fs.cpSync(backupDir, targetRoot, { recursive: true });
  }
}

export async function verifyAndGuard(
  targetRoot = 'target-repo',
  backupDir = path.join(os.tmpdir(), `trimshift-${path.basename(targetRoot)}-${process.pid}-${Date.now()}.bak`),
  stateRoot = '.'
) {
  backupTargetRepo(targetRoot, backupDir);
  const beforeLines = getLineCount(targetRoot);

  let success = false;
  let errorMsg = '';
  try {
    // Run tests in targetRoot
    execSync('npm test', { cwd: targetRoot, stdio: 'pipe', timeout: 15000 });

    // Check config/env-var handling or crash safety checks
    const configPath = path.join(targetRoot, 'src', 'config.js');
    if (fs.existsSync(configPath)) {
      // Try running config loader with required env vars
      execSync(`node -e "import('./src/config.js').then(m => { process.env.DATABASE_URL='postgres://'; process.env.API_KEY='secret'; process.env.TIMEOUT='1000'; process.env.LOG_LEVEL='info'; m.loadConfig(); })"`, {
        cwd: targetRoot,
        stdio: 'pipe',
        timeout: 10000
      });
    }

    success = true;
  } catch (err) {
    success = false;
    errorMsg = err.message || String(err);
  }

  const afterLines = getLineCount(targetRoot);
  const locDelta = afterLines - beforeLines;

  if (!success) {
    // Rollback
    restoreTargetRepo(targetRoot, backupDir);
    if (fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
    logAction({
      action: 'verify_and_guard',
      status: 'rolled_back',
      error: errorMsg,
      locDelta
    }, stateRoot);
    return { success: false, rolledBack: true, locDelta, error: errorMsg };
  } else {
    // Keep change, clean up backup
    if (fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
    logAction({
      action: 'verify_and_guard',
      status: 'passed',
      locDelta
    }, stateRoot);
    recordResultItem(stateRoot);
    return { success: true, rolledBack: false, locDelta };
  }
}

export function logAction(data, root = '.') {
  const runsDir = path.join(root, 'runs');
  if (!fs.existsSync(runsDir)) {
    fs.mkdirSync(runsDir, { recursive: true });
  }
  const dateStr = new Date().toISOString().split('T')[0];
  const logFile = path.join(runsDir, `night-${dateStr}.jsonl`);
  const record = {
    timestamp: new Date().toISOString(),
    ...data
  };
  fs.appendFileSync(logFile, JSON.stringify(record) + '\n');
}

export function recordResultItem(root = '.') {
  const stateDir = path.join(root, 'state');
  if (!fs.existsSync(stateDir)) {
    fs.mkdirSync(stateDir, { recursive: true });
  }
  const resultsFile = path.join(stateDir, 'results.json');
  let results = { completedIds: [] };
  if (fs.existsSync(resultsFile)) {
    try {
      results = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
    } catch (e) {}
  }
  const itemId = 'item-' + Date.now();
  if (!results.completedIds.includes(itemId)) {
    results.completedIds.push(itemId);
  }
  fs.writeFileSync(resultsFile, JSON.stringify(results, null, 2));
}
