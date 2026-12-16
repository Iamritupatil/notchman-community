#!/usr/bin/env node
'use strict';

// Notchman Community setup, in the terminal: asks for your API keys and saves
// them to .env in this folder. The app itself never asks for keys.
//
//   npm install        runs it once (when the terminal can take input)
//   npm start          runs it first if Notchman isn't set up yet
//   npm run setup      change your keys any time
//
// Also works without it: put the keys in .env yourself (see .env.example), or
// set them as environment variables.

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const folder = path.join(__dirname, '..');
const envFile = path.join(folder, '.env');
const mode = process.argv[2] || 'setup'; // --install, --check or setup

const { createKeyStore } = require('../src/key-store');
const { resolveLlm } = require('../src/core/byok');

const keyStore = () => createKeyStore({ dotEnv: envFile });
const isSetUp = (keys) => Boolean(keys.get('GROQ_API_KEY') || keys.get('LLM_BASE_URL'));

/** Writes the given values into .env, keeping everything else in it. */
function saveEnv(changes) {
  let lines = [];
  try { lines = fs.readFileSync(envFile, 'utf8').split(/\r?\n/); } catch {
    try { lines = fs.readFileSync(path.join(folder, '.env.example'), 'utf8').split(/\r?\n/); } catch { /* start empty */ }
  }
  for (const [name, value] of Object.entries(changes)) {
    const index = lines.findIndex((line) => new RegExp(`^\\s*#?\\s*${name}\\s*=`).test(line));
    if (index >= 0) lines[index] = `${name}=${value}`;
    else lines.push(`${name}=${value}`);
  }
  fs.writeFileSync(envFile, `${lines.join('\n').replace(/\n+$/, '')}\n`, { mode: 0o600 });
}

/** Asks a question; the answer isn't shown on screen (it's a key). */
function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let asked = false;
    rl._writeToOutput = (text) => {
      if (!asked) { process.stdout.write(text); return; }
      if (text.includes('\n')) process.stdout.write('\n');
    };
    rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); });
    asked = true;
  });
}

// A short, read-only check: never send document content or buy a completion.
async function validateModels(keys, { fetch: fetchImpl = fetch, warn = console.warn } = {}) {
  const provider = resolveLlm(keys);
  if (!provider.models.length) {
    warn('Notchman: no TL;DR model is configured. Set LLM_MODEL in .env and rerun npm run setup.');
    return 'unconfigured';
  }
  if (!provider.key && !provider.local) {
    warn('Notchman: the configured AI provider needs a key. Run npm run setup or set LLM_API_KEY for a custom provider.');
    return 'auth';
  }
  try {
    const response = await fetchImpl(provider.base + '/models', {
      headers: provider.key ? { Authorization: 'Bearer ' + provider.key } : {},
      signal: AbortSignal.timeout(2500),
    });
    if (response.status === 401 || response.status === 403) {
      warn('Notchman: ' + provider.name + ' refused access to its model list. Check your key or model permissions.');
      return 'auth';
    }
    if (response.ok) {
      const { data } = await response.json();
      if (Array.isArray(data) && data.every((item) => typeof item?.id === 'string')) {
        const available = new Set(data.map(({ id }) => id));
        const missing = provider.models.filter((model) => !available.has(model));
        if (!missing.length) return 'available';
        warn('Notchman: model(s) unavailable in the provider’s model list: ' + missing.join(', ')
          + '. Update LLM_MODEL or LLM_FALLBACK_MODELS in .env and rerun npm run setup.');
        return 'unavailable';
      }
    }
  } catch {
    // Offline, timed out, or a response that could not be read.
  }
  warn('Notchman: couldn’t verify the model list (offline or unsupported). Continuing without blocking startup.');
  return 'unverified';
}

async function setup(keys, validation) {
  if (keys.get('LLM_BASE_URL')) {
    await validateModels(keys, validation);
    console.log('Custom provider configured. Edit LLM_BASE_URL, LLM_API_KEY and the model list in .env or your environment.');
    return;
  }
  console.log('\nNotchman Community setup');
  console.log('Get a free Groq API key at https://console.groq.com/keys (sign in, then Create API Key).\n');
  let groq = '';
  for (;;) {
    groq = await askHidden('Groq API key (hidden while you paste, then press Enter): ');
    if (!groq) { console.log('A Groq API key is needed to make TL;DRs.'); continue; }
    const result = await validateModels({ get: (name) => (name === 'GROQ_API_KEY' ? groq : keys.get(name)) }, validation);
    if (result === 'auth') { console.log("Groq didn't accept that key or its permissions. Check it and try again.\n"); continue; }
    break;
  }
  console.log('\nOptional: an ElevenLabs API key for natural voices (https://elevenlabs.io).');
  console.log('Without it, a free voice runs on your computer.');
  const eleven = await askHidden('ElevenLabs API key (or just press Enter to skip): ');
  saveEnv({ GROQ_API_KEY: groq, ...(eleven ? { ELEVENLABS_API_KEY: eleven } : {}) });
  console.log('\nSaved to .env in this folder. Change it any time with: npm run setup\n');
}

async function main(mode, { keys = keyStore(), fetch: fetchImpl = fetch,
  warn = console.warn, interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) } = {}) {
  if (mode === '--install') {
    // Never fails an install. Asks only when the terminal can answer.
    if (isSetUp(keys)) return;
    if (interactive) await setup(keys, { fetch: fetchImpl, warn });
    else console.log('\nNext: npm start (it asks for your free Groq API key the first time).\n');
    return;
  }
  if (mode === '--check') {
    if (isSetUp(keys)) { await validateModels(keys, { fetch: fetchImpl, warn }); return; }
    if (!interactive) {
      console.error('\nNotchman isn\'t set up yet. Run "npm run setup" in this folder first.\n');
      process.exit(1);
    }
    await setup(keys, { fetch: fetchImpl, warn });
    return;
  }
  if (!interactive) {
    console.error('Run "npm run setup" in a terminal (it asks for your keys).');
    process.exit(1);
  }
  await setup(keys, { fetch: fetchImpl, warn });
}

if (require.main === module) main(mode).catch((error) => {
  console.error('Notchman setup failed: ' + (error.code || error.name));
  process.exitCode = 1;
});

module.exports = { main, validateModels };
