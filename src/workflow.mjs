import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { 
  AgentWorkflowRunner, 
  OmegaRuntime, 
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  ProviderRegistry,
  tool,
  ToolRegistry,
  toolStep
} from '@future-agi/omega-core';
import { createRoleModelRouter, MODEL_ROLE_NAMES } from './router.mjs';
import { verifyAndGuard } from './tools.mjs';

function omegaConfigPath(fileName) {
  const omegaHome = process.env.OMEGA_HOME || path.join(os.homedir(), '.omega');
  return path.join(omegaHome, fileName);
}

function readOmegaConfig(fileName) {
  const configPath = omegaConfigPath(fileName);
  if (!fs.existsSync(configPath)) {
    return {};
  }
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

export function resolveOmegaModel(model) {
  const config = readOmegaConfig('config.json');
  const configuredModel = model || process.env.OMEGA_MODEL || config.model || 'gemini-flash-lite-latest';
  if (configuredModel.includes(':')) {
    return configuredModel;
  }
  return `${config.backend || 'google'}:${configuredModel}`;
}

export function surgeonSpec(model) {
  return {
    id: 'surgeon',
    name: "surgeon",
    model: resolveOmegaModel(model),
    instructions: "You are an AI-bloat and dead-code surgeon. Your task is to inspect target-repo/src/ and remove 1 dead export/file OR simplify 1 bloated function while keeping behavior identical. Make direct file edits in target-repo/."
  };
}

export function docsSpec(model) {
  return {
    id: 'docs',
    name: "docs",
    model: resolveOmegaModel(model),
    instructions: "You are a technical documentation surgeon. Update target-repo/.env.example and humanize target-repo/README.md based on real changes made in the repo."
  };
}

export function createVerifyAndGuardTool(targetRoot = 'target-repo', roleRouter) {
  return tool({
    name: 'verify_and_guard',
    description: 'Run the target repository tests and restore its backup if verification fails.',
    execute: async () => {
      const result = await verifyAndGuard(targetRoot);
      roleRouter?.recordDeterministicOutcome(result);
      return result;
    }
  });
}

export function createTrimShiftWorkflow(model, verifyTool, roleRouter) {
  const resolvedVerifyTool = verifyTool || createVerifyAndGuardTool('target-repo', roleRouter);
  const surgeonModel = roleRouter?.modelIdFor('surgeon') || resolveOmegaModel(model);
  const docsModel = roleRouter?.modelIdFor('docs') || resolveOmegaModel(model);
  const result = defineWorkflow({
    name: "trimshift-workflow",
    steps: [
      inputStep("input"),
      agentStep("surgeon", surgeonSpec(surgeonModel), { inline: true }),
      toolStep("verify", resolvedVerifyTool),
      agentStep("docs", docsSpec(docsModel), { inline: true }),
      outputStep("final")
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

export function createRunner(root = '.', model, roleRouter) {
  const resolvedModel = model ? resolveOmegaModel(model) : undefined;
  const router = roleRouter || createRoleModelRouter({
    ...(resolvedModel ? {
      modelOverrides: {
        surgeon: resolvedModel,
        docs: resolvedModel,
        verify_and_guard: resolvedModel
      }
    } : {})
  });
  const verifyTool = createVerifyAndGuardTool('target-repo', router);
  const workflow = createTrimShiftWorkflow(undefined, verifyTool, router);
  const tools = new ToolRegistry().register(verifyTool);
  const providers = new ProviderRegistry();
  for (const role of MODEL_ROLE_NAMES) {
    providers.register(router.providerFor(role));
  }
  const runtime = new OmegaRuntime({
    tools,
    providers
  });
  const runner = new AgentWorkflowRunner({
    runtime,
    onEvent: checkpointSaver(root)
  });
  return { workflow, runtime, runner };
}

export function resumeFromDisk(root = '.', model, roleRouter) {
  const stateDir = path.join(root, 'state');
  const checkpointFile = path.join(stateDir, 'checkpoint.json');
  const pendingFile = path.join(stateDir, 'pending.json');

  if (!fs.existsSync(checkpointFile) || !fs.existsSync(pendingFile)) {
    throw new Error("Checkpoint or pending state not found for resume");
  }

  const checkpointData = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'));
  const pendingData = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));

  const { workflow, runtime, runner } = createRunner(root, model, roleRouter);

  console.log(`omega.resume: superstep=${checkpointData.superstep || 0}, completedNodes=${JSON.stringify(checkpointData.completedNodes || [])}, nextNodes=${JSON.stringify(checkpointData.nextNodes || [])}`);

  return { workflow, runtime, runner, checkpoint: checkpointData, pending: pendingData };
}
