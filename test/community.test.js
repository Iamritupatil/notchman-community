'use strict';

// The Community edition's own pieces: your API keys and the direct client.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createKeyStore, readDotEnv } = require('../src/key-store');
const { createClient, ApiError, wordLimit } = require('../src/core/byok');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'notchman-keys-'));

test('keys come only from the environment or a .env file (never the app); values are never described', () => {
  const dir = tmp();
  const dotEnv = path.join(dir, '.env');
  fs.writeFileSync(dotEnv, '# comment\nGROQ_API_KEY="gsk_from_env_file"\nELEVENLABS_API_KEY=el_file\n');
  const keys = createKeyStore({ dotEnv, env: { ELEVENLABS_API_KEY: 'el_env' } });
  assert.equal(keys.get('GROQ_API_KEY'), 'gsk_from_env_file');
  assert.equal(keys.get('ELEVENLABS_API_KEY'), 'el_env');
  assert.equal(keys.set, undefined, 'there is no way to save a key from the app');
  const described = keys.describe();
  assert.deepEqual([described.GROQ_API_KEY, described.ELEVENLABS_API_KEY, described.LLM_MODEL], ['.env file', 'environment', null]);
  assert.ok(!JSON.stringify(described).includes('gsk_from_env_file'));
  // Editing .env takes effect without a restart.
  fs.writeFileSync(dotEnv, 'GROQ_API_KEY=gsk_edited\n');
  assert.equal(keys.get('GROQ_API_KEY'), 'gsk_edited');
  assert.deepEqual(readDotEnv(path.join(dir, 'missing')), {});
});

test('a TL;DR goes straight to Groq with your key', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'The short version.' } }] }));
  };
  const keys = createKeyStore({ env: { GROQ_API_KEY: 'gsk_test' } });
  const client = createClient({ keys, fetch });
  assert.equal(client.ready(), true);
  assert.deepEqual(await client.tldr('Lunch moved to Friday at one. Bring the slides and the budget numbers.'),
    { summary: 'The short version.', model: 'openai/gpt-oss-120b' });
  assert.equal(calls[0].url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer gsk_test');
  assert.equal(JSON.parse(calls[0].init.body).model, 'openai/gpt-oss-120b');
  assert.equal(JSON.parse(calls[0].init.body).reasoning_effort, 'low');
});

test('texts over 8,000 characters point to Notchman Pro, without calling the AI service', async () => {
  const client = createClient({ keys: createKeyStore({ env: { GROQ_API_KEY: 'gsk_test' } }), fetch: async () => { throw new Error('no call'); } });
  await assert.rejects(client.tldr('word '.repeat(1700)), (e) => e instanceof ApiError && e.reason === 'too_long' && /8,000 characters.*Pro/.test(e.message));
});

test('without a key, or with a wrong one, the message says what to do', async () => {
  const none = createClient({ keys: createKeyStore({ env: {} }), fetch: async () => { throw new Error('no call'); } });
  assert.equal(none.ready(), false);
  await assert.rejects(none.tldr('text'), (e) => e instanceof ApiError && /npm run setup/.test(e.message));
  const wrong = createClient({
    keys: createKeyStore({ env: { GROQ_API_KEY: 'bad' } }),
    fetch: async () => new Response('{}', { status: 401 }),
  });
  await assert.rejects(wrong.tldr('text'), /npm run setup/);
  await assert.rejects(none.speak({ text: 'hi', voiceId: 'x' }), /npm run setup/);
  assert.equal(none.hasCloudVoice(), false);
});

test('a local OpenAI-compatible model needs no key', async () => {
  const calls = [];
  const keys = createKeyStore({ env: { LLM_BASE_URL: 'http://localhost:11434/v1/', LLM_MODEL: 'llama3.1' } });
  const client = createClient({
    keys,
    fetch: async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })); },
  });
  assert.equal(client.ready(), true);
  assert.deepEqual(await client.tldr('Some text worth a summary, long enough to matter.'), { summary: 'ok', model: 'llama3.1' });
  assert.equal(calls[0].url, 'http://localhost:11434/v1/chat/completions');
  assert.equal(calls[0].init.headers.Authorization, undefined);
});

test('TL;DR length follows the text: a third of it, between 40 and 120 words', () => {
  assert.equal(wordLimit('word '.repeat(30)), 40);
  assert.equal(wordLimit('word '.repeat(300)), 100);
  assert.equal(wordLimit('word '.repeat(3000)), 120);
});

const { main: runSetup, validateModels } = require('../scripts/setup');

function json(status, body = {}) {
  return new Response(JSON.stringify(body), { status });
}

function scripted(replies, env = { GROQ_API_KEY: 'test-key' }) {
  const calls = [];
  const waits = [];
  const client = createClient({
    keys: createKeyStore({ env }),
    random: () => 0.5,
    wait: async (ms) => { waits.push(ms); },
    fetch: async (url, init) => {
      calls.push({ url, model: JSON.parse(init.body).model });
      const reply = replies.shift();
      if (!reply) throw new Error('Unexpected fetch');
      if (reply instanceof Error) throw reply;
      return reply;
    },
  });
  return { client, calls, waits };
}

const success = (model) => json(200, { model, choices: [{ message: { content: ' Summary text. ' } }] });

for (const initial of [503, 429, 'network']) {
  test('recovers from ' + initial + ' without switching models', async () => {
    const { client, calls, waits } = scripted([initial === 'network' ? new TypeError('offline') : json(initial), success()]);
    assert.deepEqual(await client.tldr('text'), { summary: 'Summary text.', model: 'openai/gpt-oss-120b' });
    assert.deepEqual(calls.map(({ model }) => model), Array(2).fill('openai/gpt-oss-120b'));
    assert.deepEqual(waits, [187]);
  });
}

test('a retired Groq model falls back without retry; playback text contains no metadata', async () => {
  const { client, calls, waits } = scripted([json(400, { error: { code: 'model_decommissioned' } }), success('openai/gpt-oss-20b')]);
  assert.deepEqual(await client.tldr('text'), { summary: 'Summary text.', model: 'openai/gpt-oss-20b' });
  assert.deepEqual(calls.map(({ model }) => model), ['openai/gpt-oss-120b', 'openai/gpt-oss-20b']);
  assert.deepEqual(waits, []);
});

test('custom model list preserves order, removes duplicates and never appends Groq models', async () => {
  const missing = () => json(404, { error: { message: 'model named unavailable was not found' } });
  const { client, calls } = scripted([missing(), missing(), missing()], {
    LLM_BASE_URL: 'https://models.example/v1', LLM_API_KEY: 'test-key',
    LLM_MODEL: ' alpha, beta,alpha, ', LLM_FALLBACK_MODELS: 'beta, gamma',
  });
  await assert.rejects(client.tldr('text'), (e) => {
    assert.ok(e instanceof ApiError);
    assert.equal(e.reason, 'model_unavailable');
    assert.deepEqual(e.triedModels, ['alpha', 'beta', 'gamma']);
    assert.match(e.message, /Tried models: alpha, beta, gamma.*npm run setup/);
    return true;
  });
  assert.deepEqual(calls.map(({ model }) => model), ['alpha', 'beta', 'gamma']);
  assert.ok(calls.every(({ url }) => url === 'https://models.example/v1/chat/completions'));
});

test('exhausted rate limits are aggregated and the retry budget is global', async () => {
  const { client, calls, waits } = scripted(Array.from({ length: 4 }, () => json(429, { error: { message: 'test-key' } })));
  await assert.rejects(client.tldr('text'), (e) => {
    assert.equal(e.status, 429);
    assert.equal(e.reason, 'rate_limit');
    assert.deepEqual(e.triedModels, ['openai/gpt-oss-120b', 'openai/gpt-oss-20b']);
    assert.match(e.message, /rate limit.*npm run setup/);
    assert.doesNotMatch(e.message, /test-key/);
    return true;
  });
  assert.equal(calls.length, 4);
  assert.deepEqual(waits, [187, 375]);
});

for (const [status, reason] of [[400, undefined], [401, 'auth'], [403, 'auth'], [413, 'too_long']]) {
  test('HTTP ' + status + ' stops without retry or fallback', async () => {
    const { client, calls, waits } = scripted([json(status)]);
    await assert.rejects(client.tldr('text'), (e) => e instanceof ApiError && e.status === status && e.reason === reason);
    assert.equal(calls.length, 1);
    assert.deepEqual(waits, []);
  });
}

test('cancellation aborts an in-flight request and prevents further attempts', async () => {
  const controller = new AbortController();
  let calls = 0;
  const client = createClient({
    keys: createKeyStore({ env: { GROQ_API_KEY: 'test-key' } }),
    fetch: async (_url, { signal }) => {
      calls++;
      controller.abort(new Error('cancel test'));
      assert.ok(signal.aborted);
      signal.throwIfAborted();
    },
  });
  await assert.rejects(client.tldr('text', 'auto', { signal: controller.signal }), /cancel test/);
  assert.equal(calls, 1);
});

test('cancellation during real backoff prevents another fetch', async () => {
  const controller = new AbortController();
  let calls = 0;
  const client = createClient({
    keys: createKeyStore({ env: { GROQ_API_KEY: 'test-key' } }),
    fetch: async () => {
      calls++;
      setImmediate(() => controller.abort(new Error('cancel backoff')));
      return json(503);
    },
  });
  await assert.rejects(client.tldr('text', 'auto', { signal: controller.signal }), /cancel backoff/);
  assert.equal(calls, 1);
});

test('setup verifies an online model list and warns for a missing configured model', async () => {
  const keys = createKeyStore({ env: { LLM_BASE_URL: 'https://models.example/v1', LLM_API_KEY: 'test-key', LLM_MODEL: 'alpha', LLM_FALLBACK_MODELS: 'beta' } });
  const logs = [];
  const probe = (ids) => ({
    fetch: async (url, init) => {
      assert.equal(url, 'https://models.example/v1/models');
      assert.equal(init.headers.Authorization, 'Bearer test-key');
      assert.equal(init.body, undefined);
      assert.ok(init.signal instanceof AbortSignal);
      return json(200, { data: ids.map((id) => ({ id })) });
    },
    warn: (line) => logs.push(line),
  });
  assert.equal(await validateModels(keys, probe(['alpha', 'beta'])), 'available');
  assert.deepEqual(logs, []);
  await runSetup('--check', { keys, ...probe(['beta']), interactive: false });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /unavailable.*alpha.*LLM_MODEL/);
  assert.doesNotMatch(logs[0], /test-key/);
});

test('prestart continues when offline or when a model list is unsupported', async () => {
  const keys = createKeyStore({ env: { GROQ_API_KEY: 'test-key' } });
  for (const fetch of [async () => { throw new TypeError('offline'); }, async () => json(404)]) {
    const logs = [];
    await runSetup('--check', { keys, fetch, interactive: false, warn: (line) => logs.push(line) });
    assert.equal(logs.length, 1);
    assert.match(logs[0], /couldn’t verify.*Continuing/);
  }
});
