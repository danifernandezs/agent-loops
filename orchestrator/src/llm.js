const LLM_BASE_URL = process.env.LLM_BASE_URL || 'http://localhost:4000';
const LLM_API_KEY = process.env.LLM_API_KEY || process.env.ANTHROPIC_API_KEY || '';
const LLM_PROVIDER = (process.env.LLM_PROVIDER || 'openai').toLowerCase();

const ROLES = {
  decomposer: {
    model: process.env.DECOMPOSER_MODEL || 'claude-3-5-haiku-latest',
    maxTokens: parseInt(process.env.DECOMPOSER_MAX_TOKENS) || 2048,
    temperature: parseFloat(process.env.DECOMPOSER_TEMPERATURE) || 0.3,
  },
  maker: {
    model: process.env.MAKER_MODEL || 'claude-sonnet-4-20250514',
    maxTokens: parseInt(process.env.MAKER_MAX_TOKENS) || 16384,
    temperature: parseFloat(process.env.MAKER_TEMPERATURE) || 0.4,
  },
  checker: {
    model: process.env.CHECKER_MODEL || 'claude-3-5-haiku-latest',
    maxTokens: parseInt(process.env.CHECKER_MAX_TOKENS) || 8192,
    temperature: parseFloat(process.env.CHECKER_TEMPERATURE) || 0.2,
  },
};

export function getConfig() {
  return {
    baseUrl: LLM_BASE_URL,
    apiKey: LLM_API_KEY,
    provider: LLM_PROVIDER,
    roles: ROLES,
  };
}

export function getRoleConfig(role) {
  const checkerRoles = (process.env.CHECKER_ROLES || 'qa,security').split(',');
  if (role === 'decomposer') return ROLES.decomposer;
  return checkerRoles.includes(role) ? ROLES.checker : ROLES.maker;
}

export function getModelForRole(role) {
  return getRoleConfig(role).model;
}

export async function callLLM({ model, messages, maxTokens, temperature }) {
  if (!LLM_API_KEY) throw new Error('LLM_API_KEY (or ANTHROPIC_API_KEY) not set');

  const url = `${LLM_BASE_URL}/v1/chat/completions`;

  const body = {
    model,
    max_tokens: maxTokens,
    temperature,
    messages,
  };

  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${LLM_API_KEY}`,
  };

  const resp = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(parseInt(process.env.LLM_TIMEOUT_MS) || 120000),
  });

  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`LLM API error ${resp.status} from ${url}: ${err}`);
  }

  const data = await resp.json();

  if (data.choices && data.choices[0]) {
    return data.choices[0].message?.content || '';
  }

  return '';
}

export function getContainerEnv() {
  const env = [
    `LLM_BASE_URL=${LLM_BASE_URL}`,
    `LLM_API_KEY=${LLM_API_KEY}`,
    `LLM_PROVIDER=${LLM_PROVIDER}`,
    `ITERATR_PROVIDER_URL=${LLM_BASE_URL}/v1`,
    `ITERATR_PROVIDER_API_KEY=${LLM_API_KEY}`,
    `DEEPSEEK_API_KEY=${LLM_API_KEY}`,
  ];

  if (process.env.EXTRA_LLM_ENV) {
    for (const pair of process.env.EXTRA_LLM_ENV.split(',')) {
      const [k, ...rest] = pair.split('=');
      const v = rest.join('=');
      if (k && v) env.push(`${k}=${v}`);
    }
  }

  return env;
}
