import fs from 'node:fs';
import path from 'node:path';
import { 
  AgentWorkflowRunner, 
  OmegaRuntime, 
  defineWorkflow
} from '@future-agi/omega-core';
import { verifyAndGuard } from './tools.mjs';

export function surgeonSpec(model) {
  return {
    name: "surgeon",
    model: model || "gemini-2-5-flash",
    prompt: "You are an AI-bloat and dead-code surgeon. Your task is to inspect target-repo/src/ and remove 1 dead export/file OR simplify 1 bloated function while keeping behavior identical. Make direct file edits in target-repo/."
  };
}

export function docsSpec(model) {
  return {
    name: "docs",
    model: model || "gemini-2-5-flash",
    prompt: "You are a technical documentation surgeon. Update target-repo/.env.example and humanize target-repo/README.md based on real changes made in the repo."
  };
}

export function createTrimShiftWorkflow(model) {
  const result = defineWorkflow({
    name: "trimshift-workflow",
    steps: [
      { id: "input", kind: "input" },
      { id: "surgeon", kind: "agent", agent: surgeonSpec(model) },
      { id: "verify", kind: "tool", execute: async (ctx) => await verifyAndGuard('target-repo') },
      { id: "docs", kind: "agent", agent: docsSpec(model) },
      { id: "final", kind: "output" }
    ]
  });
  return result.workflow;
}

export function checkpointSaver(root = '.') {
  return (event) => {
    if (event.type === 'workflow.checkpointed' || event.checkpoint) {
      const stateDir = path.join(root, 'state');
      if (!fs.existsSync(stateDir)) {
        fs.mkdirSync(stateDir, { recursive: true });
      }
      const tempFile = path.join(stateDir, 'checkpoint.json.tmp');
      const targetFile = path.join(stateDir, 'checkpoint.json');
      const data = JSON.stringify(event, null, 2);
      fs.writeFileSync(tempFile, data, 'utf8');
      fs.renameSync(tempFile, targetFile);
    }
  };
}

export function createRunner(root = '.', model) {
  const workflow = createTrimShiftWorkflow(model);
  const runtime = new OmegaRuntime();
  const runner = new AgentWorkflowRunner({
    runtime,
    onEvent: checkpointSaver(root)
  });
  return { workflow, runtime, runner };
}

export function resumeFromDisk(root = '.', model) {
  const stateDir = path.join(root, 'state');
  const checkpointFile = path.join(stateDir, 'checkpoint.json');
  const pendingFile = path.join(stateDir, 'pending.json');

  if (!fs.existsSync(checkpointFile) || !fs.existsSync(pendingFile)) {
    throw new Error("Checkpoint or pending state not found for resume");
  }

  const checkpointData = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'));
  const pendingData = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));

  const { workflow, runtime, runner } = createRunner(root, model);

  console.log(`omega.resume: superstep=${checkpointData.superstep || 0}, completedNodes=${JSON.stringify(checkpointData.completedNodes || [])}, nextNodes=${JSON.stringify(checkpointData.nextNodes || [])}`);

  return { workflow, runtime, runner, checkpoint: checkpointData, pending: pendingData };
}
