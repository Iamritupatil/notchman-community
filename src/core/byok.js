'use strict';

// Community edition: TL;DRs and voice with your own API keys, straight from
// this computer to the provider. No Notchman server, no account, no limits
// beyond your provider's.
//
//  - Summaries: Groq (free key at console.groq.com), or any OpenAI-compatible
//    API via LLM_BASE_URL / LLM_API_KEY / LLM_MODEL (OpenAI, OpenRouter, a
//    local Ollama at http://localhost:11434/v1, ...).
//  - Voice: ElevenLabs with ELEVENLABS_API_KEY; without it, the free Kokoro
//    voice that runs on this computer.

const { setTimeout: delay } = require('node:timers/promises');

const GROQ = 'https://api.groq.com/openai/v1';
const DEFAULT_MODEL = 'openai/gpt-oss-120b';
const GROQ_FALLBACK_MODELS = ['openai/gpt-oss-20b'];
const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);
const MODEL_UNAVAILABLE_CODES = new Set(['model_not_found', 'model_decommissioned', 'model_retired', 'model_deprecated']);
const MAX_RETRIES = 2;
const MAX_INPUT_CHARACTERS = 20_000;
/** TL;DRs of texts up to this long (about 1,300 words); Notchman Pro takes long ones. */
const MAX_TLDR_CHARACTERS = 8_000;

class ApiError extends Error {
  constructor(message, status = 0, reason) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.reason = reason;
  }
}

const INSTRUCTIONS = [
  'You turn text into a short TL;DR that will be read aloud, like a smart friend who just read it for the listener.',
  'Read all of it first. Open with the context and the bottom line in one or two plain sentences (what this is and what it comes down to), then explain what matters in the easiest order to follow, with why it matters, and end with where it leaves the listener: what they need to do or decide next, or the one thing to remember. For a report on work that was done (from an AI agent or a teammate): is it done, what changed, what is still open, and each decision waiting for the listener with the recommendation. Translate jargon, file names and commands into what they mean.',
  'Keep every material detail exactly: numbers, dates, names, prices, conditions, and who needs to do what, but at most two numbers in a sentence.',
  'Sound like a person talking: warm, plain words, contractions, short sentences of varied length.',
  'Never say "the text", "the author", "it discusses" or "it mentions", never "Additionally", "Furthermore" or "In conclusion": just say the thing itself.',
  'No lists, no markdown, no emojis. Use the language of the text. Reply with only the TL;DR.',
].join(' ');

/** What a TL;DR in another language than the text's own should sound like. */
const LANGUAGE_RULES = {
  en: 'Answer in plain, everyday English, whatever language the text is in.',
  hi: 'Answer in everyday spoken Hindi, the way people in India really talk, whatever language the text is in: Hindi sentences in Devanagari, '
    + 'but keep the common English words people use every day in English letters ("ये बहुत common है", "meeting कल shift हो गई है"). '
    + 'Write those English words in English letters, never spelled out in Devanagari ("launch", "update", not "लॉन्च", "अपडेट"). '
    + 'Never use formal or shuddh Hindi words nobody says in conversation. Keep names, brands, technical terms and numbers as written.',
};

function wordLimit(text) {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(40, Math.min(120, Math.round(words / 3)));
}

function modelList(value) {
  return String(value || '').split(',').map((name) => name.trim()).filter(Boolean);
}

function resolveLlm(keys) {
  const custom = (keys.get('LLM_BASE_URL') || '').trim();
  const base = (custom || GROQ).replace(/\/+$/, '');
  let url;
  try { url = new URL(base); } catch { /* invalid setup */ }
  const isGroq = url?.href === GROQ;
  const local = ['http:', 'https:'].includes(url?.protocol)
    && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const primary = modelList(keys.get('LLM_MODEL'));
  return {
    base,
    key: custom ? keys.get('LLM_API_KEY') || (isGroq ? keys.get('GROQ_API_KEY') : '') : keys.get('GROQ_API_KEY'),
    models: [...new Set([
      ...(primary.length ? primary : isGroq ? [DEFAULT_MODEL] : []),
      ...modelList(keys.get('LLM_FALLBACK_MODELS')),
      ...(isGroq ? GROQ_FALLBACK_MODELS : []),
    ])],
    name: isGroq ? 'Groq' : 'your AI provider',
    local,
  };
}

function modelUnavailable(status, error) {
  if (status !== 400 && status !== 404 && status !== 410) return false;
  if (MODEL_UNAVAILABLE_CODES.has(error?.code) || MODEL_UNAVAILABLE_CODES.has(error?.type)) return true;
  const message = typeof error === 'string' ? error : error?.message;
  return typeof message === 'string'
    && /\bmodel\b[^.!?\n]{0,180}\b(?:not found|does not exist|doesn't exist|no longer (?:supported|available)|retired|decommissioned)\b/i.test(message);
}

function failureFor(provider, status, data) {
  const { name } = provider;
  if (status === 401 || status === 403) return { status, reason: 'auth', message: name + ' turned down Notchman’s setup.' };
  if (status === 413 || (status === 400 && data?.error?.code === 'context_length_exceeded')) {
    return { status, reason: 'too_long', message: name + ' rejected the input as too long. Try a shorter selection.' };
  }
  if (status === 429) return { status, reason: 'rate_limit', message: name + '’s rate limit is reached. Try again in a minute.', retry: true };
  if (modelUnavailable(status, data?.error)) return { status, reason: 'model_unavailable', message: name + ' no longer has the requested model available.', next: true };
  if (!status) return { status, message: 'Couldn’t reach ' + name + '. Check your connection.', retry: true };
  if (status < 400) return { status: 502, message: name + ' returned an empty answer. Try again.' };
  return { status, message: name + ' returned HTTP ' + status + '.', retry: TRANSIENT_STATUSES.has(status) };
}

function attemptsError(failure, triedModels) {
  const tried = triedModels.length ? ' Tried models: ' + triedModels.join(', ') + '.' : '';
  const error = new ApiError(failure.message + tried + ' To check your settings or switch models, run: npm run setup', failure.status, failure.reason);
  error.triedModels = triedModels;
  return error;
}

function createClient({ keys, fetch: fetchImpl = fetch, wait = delay, random = Math.random }) {
  const llm = () => resolveLlm(keys);

  async function complete(text, language, signal) {
    signal?.throwIfAborted();
    const provider = llm();
    const tried = [];
    if (!provider.key && !provider.local) {
      throw attemptsError({ message: 'Notchman isn’t set up yet.', status: 401, reason: 'auth' }, tried);
    }
    if (!provider.models.length) {
      throw attemptsError({ message: 'No TL;DR model is configured. Set LLM_MODEL.', status: 400 }, tried);
    }
    const messages = [
      { role: 'system', content: LANGUAGE_RULES[language] ? INSTRUCTIONS.replace('Use the language of the text.', LANGUAGE_RULES[language]) : INSTRUCTIONS },
      { role: 'user', content: 'Make a TL;DR of this in ' + wordLimit(text) + ' words at most.\n\nTEXT:\n' + text.slice(0, MAX_INPUT_CHARACTERS) },
    ];
    let retries = 0;
    let failure;
    for (const model of provider.models) {
      tried.push(model);
      for (;;) {
        signal?.throwIfAborted();
        // Each attempt has its own deadline; caller cancellation also covers backoff.
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 45_000);
        const abort = () => controller.abort(signal.reason);
        signal?.addEventListener('abort', abort, { once: true });
        let status = 0;
        let data;
        try {
          const response = await fetchImpl(provider.base + '/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(provider.key ? { Authorization: 'Bearer ' + provider.key } : {}) },
            body: JSON.stringify({
              model,
              temperature: 0.3,
              // Groq GPT-OSS counts reasoning tokens against the output budget.
              ...(model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low', max_tokens: 2000 } : { max_tokens: 700 }),
              messages,
            }),
            signal: controller.signal,
          });
          status = response.status;
          try {
            data = await response.json();
          } catch (error) {
            // Preserve HTTP errors even if a proxy responds with non-JSON.
            if (response.ok && !(error instanceof SyntaxError)) status = 0;
          }
        } catch {
          // Do not surface provider payloads, exceptions, or credentials.
        } finally {
          clearTimeout(timeout);
          signal?.removeEventListener('abort', abort);
        }
        signal?.throwIfAborted();
        const summary = data?.choices?.[0]?.message?.content;
        if (status >= 200 && status < 300 && typeof summary === 'string' && summary.trim()) {
          return { summary: summary.trim(), model: typeof data.model === 'string' && data.model.trim() ? data.model.trim() : model };
        }
        failure = failureFor(provider, status, data);
        if (failure.retry && retries < MAX_RETRIES) {
          const cap = 250 * (2 ** retries++);
          try {
            await wait(Math.floor(cap / 2 + random() * cap / 2), undefined, { signal });
          } catch (error) {
            signal?.throwIfAborted();
            throw error;
          }
          continue;
        }
        if (failure.next || failure.retry) break;
        throw attemptsError(failure, tried);
      }
    }
    throw attemptsError(failure, tried);
  }

  return {
    community: true,

    /** True once a summary can be made (a key, or a local model). */
    ready: () => {
      const provider = llm();
      return Boolean(provider.models.length && (provider.key || provider.local));
    },

    /** True when the ElevenLabs voice can be used (otherwise the free computer voice reads). */
    hasCloudVoice: () => keys.has('ELEVENLABS_API_KEY'),

    async usage() {
      return { plan: 'community', voiceUsed: 0, voiceLimit: 0 };
    },

    async checkout() {
      throw new ApiError('Notchman Pro is at notchman.app.', 400);
    },

    /** @returns {Promise<{summary: string, model: string}>} summary text and model metadata */
    async tldr(text, language = 'auto', { signal } = {}) {
      if (text.length > MAX_TLDR_CHARACTERS) {
        throw new ApiError("That's over 8,000 characters, the limit in Notchman Community. "
          + 'Notchman Pro makes TL;DRs of long texts too, like reports and research papers.', 413, 'too_long');
      }
      return complete(text, language, signal);
    },

    /** @returns {Promise<Buffer>} MP3 audio of one piece (ElevenLabs). */
    async speak({ text, previousText, nextText, voiceId }) {
      const key = keys.get('ELEVENLABS_API_KEY');
      if (!key) throw new ApiError('Natural voices aren\'t set up. In Notchman\'s folder, run: npm run setup', 401);
      let response;
      try {
        response = await fetchImpl(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`, {
          method: 'POST',
          headers: { 'xi-api-key': key, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
          body: JSON.stringify({
            text,
            model_id: 'eleven_flash_v2_5',
            ...(previousText ? { previous_text: previousText } : {}),
            ...(nextText ? { next_text: nextText } : {}),
          }),
          signal: AbortSignal.timeout(30_000),
        });
      } catch {
        throw new ApiError("Couldn't reach ElevenLabs. Check your connection.", 0);
      }
      if (!response.ok) {
        const reason = response.status === 401 ? "ElevenLabs turned down Notchman's setup. In its folder, run: npm run setup" : `ElevenLabs returned ${response.status}.`;
        throw new ApiError(reason, response.status);
      }
      return Buffer.from(await response.arrayBuffer());
    },
  };
}

module.exports = { createClient, ApiError, wordLimit, resolveLlm };
