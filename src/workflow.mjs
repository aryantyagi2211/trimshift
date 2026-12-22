import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { 
  AgentWorkflowRunner, 
  OmegaRuntime, 
  agentStep,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  ProviderRegistry,
  tool,
  ToolRegistry,
  toolStep
} from '@future-agi/omega-core';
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

function createConfiguredProvider(model) {
  const vendor = model.split(':', 1)[0];
  if (vendor === 'google') {
    let apiKey = process.env.GOOGLE_API_KEY;
    if (!apiKey) {
      const connection = readOmegaConfig('connect.json');
      const credential = connection.credentials?.google;
      apiKey = credential?.authMode === 'apiKey' ? credential.secret : undefined;
    }
    if (typeof apiKey !== 'string' || !apiKey) {
      return undefined;
    }
    return createProviderFromModel(model, { apiKey });
  }
  return createProviderFromModel(model);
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

export function createVerifyAndGuardTool(targetRoot = 'target-repo') {
  return tool({
    name: 'verify_and_guard',
    description: 'Run the target repository tests and restore its backup if verification fails.',
    execute: async () => await verifyAndGuard(targetRoot)
  });
}

export function createTrimShiftWorkflow(model, verifyTool = createVerifyAndGuardTool()) {
  const result = defineWorkflow({
    name: "trimshift-workflow",
    steps: [
      inputStep("input"),
      agentStep("surgeon", surgeonSpec(model), { inline: true }),
      toolStep("verify", verifyTool),
      agentStep("docs", docsSpec(model), { inline: true }),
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

export function createRunner(root = '.', model) {
  const resolvedModel = resolveOmegaModel(model);
  const verifyTool = createVerifyAndGuardTool();
  const workflow = createTrimShiftWorkflow(resolvedModel, verifyTool);
  const provider = createConfiguredProvider(resolvedModel);
  const tools = new ToolRegistry().register(verifyTool);
  const runtime = new OmegaRuntime({
    tools,
    ...(provider ? { providers: new ProviderRegistry().register(provider) } : {})
  });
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
