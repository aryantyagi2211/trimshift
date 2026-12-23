import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createOllamaChatProvider,
  createProviderFromModel,
  modelRouter
} from '@future-agi/omega-core';

const ROLE_MODEL_DEFAULTS = {
  surgeon: [
    'google:gemini-3.5-flash-lite',
    'groq:llama-3.3-70b-versatile',
    'ollama:qwen2.5-coder:3b'
  ],
  docs: [
    'groq:llama-3.3-70b-versatile',
    'google:gemini-3.5-flash-lite',
    'ollama:phi4-mini'
  ],
  verify_and_guard: [
    'google:gemini-3.5-flash-lite',
    'ollama:llama3.2:3b'
  ]
};

const DAILY_QUOTA_PATTERN = /RESOURCE_EXHAUSTED|(?:daily|billing|account).{0,30}quota|quota.{0,30}(?:exhaust|exceed|limit)/i;
const RATE_LIMIT_PATTERN = /\b429\b|rate.?limit/i;
const TIMEOUT_PATTERN = /\btimeout\b|\btimed out\b|ETIMEDOUT|ESOCKETTIMEDOUT/i;
const CONNECTION_PATTERN = /ECONN(?:REFUSED|RESET|ABORTED)|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|fetch failed|socket hang up|connection (?:refused|reset|closed)/i;

function omegaConfigFile(fileName, env) {
  const home = env.OMEGA_HOME || path.join(os.homedir(), '.omega');
  return path.join(home, fileName);
}

function googleApiKey(env) {
  const environmentKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY;
  if (environmentKey) {
    return environmentKey;
  }
  const file = omegaConfigFile('connect.json', env);
  if (!fs.existsSync(file)) {
    return undefined;
  }
  const connection = JSON.parse(fs.readFileSync(file, 'utf8'));
  const credential = connection.credentials?.google;
  return credential?.authMode === 'apiKey' && typeof credential.secret === 'string'
    ? credential.secret
    : undefined;
}

function roleEnvName(role) {
  return `TRIMSHIFT_${role.toUpperCase()}_MODELS`;
}

export function getRoleModelChain(role, env = process.env) {
  const defaults = ROLE_MODEL_DEFAULTS[role];
  if (!defaults) {
    throw new Error(`Unknown model role: ${role}`);
  }
  const configured = env[roleEnvName(role)];
  const models = configured
    ? configured.split(',').map((model) => model.trim()).filter(Boolean)
    : defaults;
  const hasGoogleKey = Boolean(env.GEMINI_API_KEY || env.GOOGLE_API_KEY || googleApiKey(env));
  return [...new Set(models)].filter((model) => {
    const vendor = model.split(':', 1)[0];
    if (vendor === 'google') {
      return hasGoogleKey;
    }
    if (vendor === 'groq') {
      return Boolean(env.GROQ_API_KEY);
    }
    return true;
  });
}

export function classifyModelFailure(error) {
  const text = errorText(error);
  if (DAILY_QUOTA_PATTERN.test(text)) {
    return 'quota_exhausted';
  }
  if (RATE_LIMIT_PATTERN.test(text) || errorStatus(error) === 429) {
    return 'rate_limited';
  }
  if (TIMEOUT_PATTERN.test(text) || [408, 504].includes(errorStatus(error))) {
    return 'timeout';
  }
  if (CONNECTION_PATTERN.test(text)) {
    return 'connection_error';
  }
  return undefined;
}

function errorText(error, seen = new Set()) {
  if (error === null || error === undefined || seen.has(error)) {
    return '';
  }
  if (typeof error === 'string') {
    return error;
  }
  if (typeof error !== 'object') {
    return String(error);
  }
  seen.add(error);
  return [
    error.message,
    error.code,
    error.status,
    error.statusCode,
    error.cause ? errorText(error.cause, seen) : ''
  ].filter(Boolean).join('\n');
}

function errorStatus(error, seen = new Set()) {
  if (!error || typeof error !== 'object' || seen.has(error)) {
    return undefined;
  }
  seen.add(error);
  return Number(error.status ?? error.statusCode) || errorStatus(error.cause, seen);
}

function retryDelayMs(error) {
  const direct = error?.retryAfterMs ?? error?.retryDelay;
  const directNumber = Number(direct);
  if (Number.isFinite(directNumber) && directNumber >= 0) {
    return directNumber;
  }
  if (typeof direct === 'string') {
    const directMatch = direct.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i);
    if (directMatch) {
      const scale = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
      return Number(directMatch[1]) * scale[(directMatch[2] || 'ms').toLowerCase()];
    }
  }
  const match = errorText(error).match(/["']?retryDelay["']?\s*:\s*["']?(\d+(?:\.\d+)?)\s*(ms|s|m|h)?/i);
  if (!match) {
    return undefined;
  }
  const scale = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
  return Number(match[1]) * scale[(match[2] || 'ms').toLowerCase()];
}

function providerFromModel(model, env) {
  if (model.startsWith('ollama:')) {
    return createOllamaChatProvider({
      id: model,
      model: model.slice('ollama:'.length),
      baseUrl: env.OLLAMA_BASE_URL || env.OLLAMA_HOST || 'http://127.0.0.1:11434',
      ...(env.OLLAMA_API_KEY ? { apiKey: env.OLLAMA_API_KEY } : {})
    });
  }
  if (model.startsWith('google:')) {
    const apiKey = googleApiKey(env);
    return apiKey ? createProviderFromModel(model, { apiKey }) : undefined;
  }
  if (model.startsWith('groq:')) {
    return env.GROQ_API_KEY
      ? createProviderFromModel(model, { apiKey: env.GROQ_API_KEY })
      : undefined;
  }
  return createProviderFromModel(model);
}

function modelUsage(response) {
  const usage = response?.usage;
  if (!usage) {
    return undefined;
  }
  return {
    ...(Number.isFinite(usage.inputTokens) ? { inputTokens: usage.inputTokens } : {}),
    ...(Number.isFinite(usage.outputTokens) ? { outputTokens: usage.outputTokens } : {})
  };
}

function trackProvider(provider, role, isFallback, onEvent) {
  const tracked = Object.create(provider);
  const methods = {
    generate: {
      value: async (request) => {
        try {
          const response = await provider.generate(request);
          onEvent({
            action: 'model_call',
            role,
            model: provider.id,
            status: 'succeeded',
            fallback: isFallback,
            ...(modelUsage(response) ? { usage: modelUsage(response) } : {})
          });
          return response;
        } catch (error) {
          onEvent({
            action: 'model_call',
            role,
            model: provider.id,
            status: 'failed',
            fallback: isFallback,
            reason: classifyModelFailure(error) || 'provider_error'
          });
          throw error;
        }
      }
    }
  };
  if (typeof provider.stream === 'function') {
    methods.stream = {
      value: async function* (request) {
        try {
          let usage;
          for await (const event of provider.stream(request)) {
            if (event.kind === 'model.stream.completed') {
              usage = modelUsage(event.response);
            }
            yield event;
          }
          onEvent({
            action: 'model_call',
            role,
            model: provider.id,
            status: 'succeeded',
            fallback: isFallback,
            ...(usage ? { usage } : {})
          });
        } catch (error) {
          onEvent({
            action: 'model_call',
            role,
            model: provider.id,
            status: 'failed',
            fallback: isFallback,
            reason: classifyModelFailure(error) || 'provider_error'
          });
          throw error;
        }
      }
    };
  }
  Object.defineProperties(tracked, methods);
  return tracked;
}

export class RoleModelRouter {
  constructor({
    env = process.env,
    providerFactory = providerFromModel,
    onEvent = () => {},
    modelOverrides = {}
  } = {}) {
    this.env = env;
    this.providerFactory = providerFactory;
    this.onEvent = onEvent;
    this.modelOverrides = modelOverrides;
    this.providers = new Map();
    this.cooldowns = new Map();
    this.roleProviders = new Map();
  }

  modelsFor(role) {
    if (!this.modelOverrides[role]) {
      return getRoleModelChain(role, this.env);
    }
    const preferred = getRoleModelChain(role, {
      ...this.env,
      [roleEnvName(role)]: this.modelOverrides[role]
    });
    const defaults = getRoleModelChain(role, this.env);
    return [...new Set([...preferred, ...defaults])];
  }

  modelIdFor(role) {
    if (!ROLE_MODEL_DEFAULTS[role]) {
      throw new Error(`Unknown model role: ${role}`);
    }
    return `trimshift:${role}`;
  }

  providerFor(role) {
    if (this.roleProviders.has(role)) {
      return this.roleProviders.get(role);
    }
    const models = this.modelsFor(role);
    const available = models
      .map((model, index) => ({ model, index, provider: this.getProvider(model) }))
      .filter((entry) => entry.provider);
    if (available.length === 0) {
      throw new Error(`No configured model providers are available for role "${role}".`);
    }

    const supported = [...new Set(available.flatMap((entry) => entry.provider.supports))];
    const roleProvider = {
      id: this.modelIdFor(role),
      supports: supported,
      generate: async (request) => {
        const router = this.createRequestRouter(role, models);
        return router.generate(request);
      },
      stream: async function* (request) {
        const router = this.createRequestRouter(role, models);
        yield* router.stream(request);
      }.bind(this)
    };
    this.roleProviders.set(role, roleProvider);
    return roleProvider;
  }

  recordDeterministicOutcome(result) {
    this.emit({
      action: 'model_call',
      role: 'verify_and_guard',
      model: 'deterministic',
      status: result.success ? 'succeeded' : 'failed',
      fallback: false,
      usage: { inputTokens: 0, outputTokens: 0 }
    });
  }

  emit(event) {
    this.onEvent({ timestamp: new Date().toISOString(), ...event });
  }

  getProvider(model) {
    if (this.providers.has(model)) {
      return this.providers.get(model);
    }
    const provider = this.providerFactory(model, this.env);
    this.providers.set(model, provider);
    return provider;
  }

  isCooledDown(model) {
    if (!this.cooldowns.has(model)) {
      return false;
    }
    const until = this.cooldowns.get(model);
    if (until === Infinity || until > Date.now()) {
      return true;
    }
    this.cooldowns.delete(model);
    return false;
  }

  coolDown(role, model, error, reason) {
    const duration = retryDelayMs(error);
    const until = duration !== undefined
      ? Date.now() + duration
      : reason === 'quota_exhausted'
        ? Infinity
        : Date.now() + 30_000;
    this.cooldowns.set(model, until);
    this.emit({
      action: 'model_cooldown',
      role,
      model,
      reason,
      cooldownUntil: Number.isFinite(until) ? new Date(until).toISOString() : 'rest_of_shift',
      ...(duration !== undefined ? { retryDelayMs: duration } : {})
    });
  }

  createRequestRouter(role, models) {
    const active = models
      .map((model, index) => ({ model, index, provider: this.getProvider(model) }))
      .filter((entry) => entry.provider && !this.isCooledDown(entry.model));
    if (active.length === 0) {
      throw new Error(`All configured model providers for role "${role}" are cooling down.`);
    }
    const providers = active.map(({ model, index, provider }) =>
      trackProvider(provider, role, index > 0, this.emit.bind(this))
    );

    return modelRouter({
      id: this.modelIdFor(role),
      providers,
      policy: 'ordered',
      fallbackOnError: (error, context) => {
        const reason = classifyModelFailure(error);
        if (!reason) {
          return false;
        }
        const current = active.find((entry) => entry.model === context.routeId);
        if (reason === 'quota_exhausted' || reason === 'rate_limited') {
          this.coolDown(role, context.routeId, error, reason);
        }
        const next = current ? active.find((entry) => entry.index > current.index) : undefined;
        if (!next) {
          return false;
        }
        this.emit({
          action: 'model_fallback',
          role,
          from_model: context.routeId,
          to_model: next.model,
          reason
        });
        return true;
      }
    });
  }
}

export function createRoleModelRouter(options) {
  return new RoleModelRouter(options);
}

export const MODEL_ROLE_NAMES = Object.freeze(Object.keys(ROLE_MODEL_DEFAULTS));
