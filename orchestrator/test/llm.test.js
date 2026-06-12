import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

process.env.LLM_BASE_URL = 'http://test-host:1234';
process.env.LLM_API_KEY = 'test-key-123';
process.env.LLM_PROVIDER = 'openai';
process.env.CHECKER_ROLES = 'qa,security';

const {
  getConfig,
  getRoleConfig,
  getModelForRole,
  callLLM,
  getContainerEnv,
} = await import('../src/llm.js');

describe('getConfig', () => {
  it('returns correct structure with defaults', () => {
    const config = getConfig();
    assert.equal(config.baseUrl, 'http://test-host:1234');
    assert.equal(config.apiKey, 'test-key-123');
    assert.equal(config.provider, 'openai');
    assert.ok(config.roles);
    assert.ok(config.roles.decomposer);
    assert.ok(config.roles.maker);
    assert.ok(config.roles.checker);
  });
});

describe('getRoleConfig', () => {
  it('returns decomposer config for decomposer', () => {
    const cfg = getRoleConfig('decomposer');
    assert.equal(cfg.model, process.env.DECOMPOSER_MODEL || 'claude-3-5-haiku-latest');
    assert.ok(cfg.maxTokens);
    assert.ok(cfg.temperature);
  });

  it('returns checker config for qa', () => {
    const cfg = getRoleConfig('qa');
    assert.equal(cfg.model, process.env.CHECKER_MODEL || 'claude-3-5-haiku-latest');
  });

  it('returns checker config for security', () => {
    const cfg = getRoleConfig('security');
    assert.equal(cfg.model, process.env.CHECKER_MODEL || 'claude-3-5-haiku-latest');
  });

  it('returns maker config for backend', () => {
    const cfg = getRoleConfig('backend');
    assert.equal(cfg.model, process.env.MAKER_MODEL || 'claude-sonnet-4-20250514');
  });

  it('returns maker config for frontend', () => {
    const cfg = getRoleConfig('frontend');
    assert.equal(cfg.model, process.env.MAKER_MODEL || 'claude-sonnet-4-20250514');
  });

  it('returns maker config for devops', () => {
    const cfg = getRoleConfig('devops');
    assert.equal(cfg.model, process.env.MAKER_MODEL || 'claude-sonnet-4-20250514');
  });

  it('returns maker config for sre', () => {
    const cfg = getRoleConfig('sre');
    assert.equal(cfg.model, process.env.MAKER_MODEL || 'claude-sonnet-4-20250514');
  });
});

describe('getModelForRole', () => {
  it('returns decomposer model', () => {
    assert.equal(getModelForRole('decomposer'), process.env.DECOMPOSER_MODEL || 'claude-3-5-haiku-latest');
  });

  it('returns maker model for backend', () => {
    assert.equal(getModelForRole('backend'), process.env.MAKER_MODEL || 'claude-sonnet-4-20250514');
  });

  it('returns checker model for qa', () => {
    assert.equal(getModelForRole('qa'), process.env.CHECKER_MODEL || 'claude-3-5-haiku-latest');
  });
});

describe('callLLM', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = originalFetch;
  });

  it('throws if no API key', () => {
    const result = execFileSync(
      process.execPath,
      ['-e', `
        import('../src/llm.js').then(m => {
          return m.callLLM({ model: 'x', messages: [], maxTokens: 1, temperature: 0 });
        }).then(() => {
          console.log('NO_THROW');
        }).catch(e => {
          if (e.message.includes('not set')) {
            console.log('OK');
          } else {
            console.log('WRONG:' + e.message);
          }
        });
      `],
      { cwd: import.meta.dirname, encoding: 'utf8', env: { ...process.env, LLM_API_KEY: '', ANTHROPIC_API_KEY: '' } },
    ).trim();
    assert.equal(result, 'OK');
  });

  it('makes correct POST request with headers', async () => {
    let capturedUrl;
    let capturedOptions;
    global.fetch = async (url, options) => {
      capturedUrl = url;
      capturedOptions = options;
      return {
        ok: true,
        json: async () => ({ choices: [{ message: { content: 'hello' } }] }),
      };
    };

    await callLLM({
      model: 'test-model',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 100,
      temperature: 0.5,
    });

    assert.equal(capturedUrl, 'http://test-host:1234/v1/chat/completions');
    assert.equal(capturedOptions.method, 'POST');
    assert.equal(capturedOptions.headers['Content-Type'], 'application/json');
    assert.equal(capturedOptions.headers['Authorization'], 'Bearer test-key-123');

    const body = JSON.parse(capturedOptions.body);
    assert.equal(body.model, 'test-model');
    assert.equal(body.max_tokens, 100);
    assert.equal(body.temperature, 0.5);
    assert.deepEqual(body.messages, [{ role: 'user', content: 'hi' }]);
  });

  it('returns content from response', async () => {
    global.fetch = async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'the answer is 42' } }] }),
    });

    const result = await callLLM({
      model: 'm',
      messages: [],
      maxTokens: 10,
      temperature: 0,
    });

    assert.equal(result, 'the answer is 42');
  });

  it('throws on non-ok response with status', async () => {
    global.fetch = async () => ({
      ok: false,
      status: 429,
      text: async () => 'rate limited',
    });

    await assert.rejects(
      () => callLLM({ model: 'm', messages: [], maxTokens: 1, temperature: 0 }),
      (err) => {
        assert.ok(err.message.includes('429'));
        return true;
      },
    );
  });
});

describe('getContainerEnv', () => {
  it('returns array with required vars', () => {
    const env = getContainerEnv();
    assert.ok(env.some(e => e.startsWith('LLM_BASE_URL=')));
    assert.ok(env.some(e => e.startsWith('LLM_API_KEY=')));
    assert.ok(env.some(e => e.startsWith('LLM_PROVIDER=')));
  });

  it('includes EXTRA_LLM_ENV pairs', () => {
    process.env.EXTRA_LLM_ENV = 'MY_VAR=my-value,OTHER_VAR=other-val';
    const env = getContainerEnv();
    assert.ok(env.includes('MY_VAR=my-value'));
    assert.ok(env.includes('OTHER_VAR=other-val'));
    delete process.env.EXTRA_LLM_ENV;
  });
});
