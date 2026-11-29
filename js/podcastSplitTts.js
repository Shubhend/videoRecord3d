/**
 * Podcast split: VoxCPM Gradio API client (openbmb-voxcpm-demo Space).
 *
 * Flow per line:
 *   1. POST {base}/gradio_api/call/generate   { data: [8 params] }  -> { event_id }
 *   2. GET  {base}/gradio_api/call/generate/{event_id}  (server-sent events) -> `complete` with file data
 *   3. GET  the wav file -> Blob
 */

export const DEFAULT_TTS_BASE = 'https://openbmb-voxcpm-demo.hf.space';
/** Per attempt while waiting on Gradio SSE (queue + inference). */
export const DEFAULT_TIMEOUT_MS = 420000;
export const DEFAULT_MAX_QUEUE_RETRIES = 15;

/** Hugging Face / Gradio messages that should trigger a wait-and-retry. */
export const QUEUE_BUSY_RE =
  /backend is busy|queue is full|wait for your turn|please try again|queue_full|503/i;

const FILE_DATA_TYPE = 'gradio.FileData';

function optionalAuthHeaders() {
  let token = '';
  try {
    token = String(import.meta.env?.VITE_HF_TOKEN || '').trim();
  } catch {
    /* not under Vite */
  }
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function isRetryableQueueError(err) {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return QUEUE_BUSY_RE.test(msg);
}

async function sleepMs(ms, signal) {
  if (signal?.aborted) throw new Error('Cancelled');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Cancelled'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Base URL: explicit value, else VITE_TTS_BASE_URL, else the public Space. No trailing slash. */
export function resolveTtsBase(explicit = '') {
  let fromEnv = '';
  try {
    fromEnv = import.meta.env?.VITE_TTS_BASE_URL || '';
  } catch {
    /* not running under Vite */
  }
  const raw = String(explicit || fromEnv || DEFAULT_TTS_BASE).trim();
  return raw.replace(/\/+$/, '');
}

export function fileDataFromPath(path) {
  return { path, meta: { _type: FILE_DATA_TYPE } };
}

/** Gradio FileData pointing at a public URL (Space may fetch server-side). */
export function fileDataFromPublicUrl(url, name = 'reference.wav') {
  const href = String(url || '').trim();
  return {
    path: href,
    url: href,
    orig_name: name,
    meta: { _type: FILE_DATA_TYPE },
  };
}

function looksLikeAudio(bytes, contentType) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('audio') || ct.includes('octet-stream')) return true;
  if (bytes.byteLength >= 4) {
    const h = new Uint8Array(bytes, 0, 4);
    if (h[0] === 0x52 && h[1] === 0x49 && h[2] === 0x46 && h[3] === 0x46) return true;
  }
  return bytes.byteLength > 128;
}

/**
 * Resolve reference audio for VoxCPM: upload wav to Gradio, or pass a public URL as FileData.
 * @param {object} opts
 * @param {string} opts.base
 * @param {Blob} [opts.blob]
 * @param {string} [opts.url]
 * @param {string} [opts.name]
 * @param {(rawUrl:string)=>string} [opts.mapFetchUrl]
 * @param {AbortSignal} [opts.signal]
 */
export async function prepareReferenceFileData({
  base,
  blob = null,
  url = '',
  name = 'reference.wav',
  mapFetchUrl = (u) => u,
  signal,
} = {}) {
  if (blob?.size > 0) {
    return uploadReferenceAudio({ base, blob, name, signal });
  }

  const rawUrl = String(url || '').trim();
  if (!rawUrl) return null;

  const fetchUrl = mapFetchUrl(rawUrl);
  try {
    const res = await fetch(fetchUrl, { signal, credentials: 'omit', mode: 'cors' });
    if (!res.ok) {
      throw new Error(`Reference fetch HTTP ${res.status}`);
    }
    const buf = await res.arrayBuffer();
    if (!looksLikeAudio(buf, res.headers.get('content-type'))) {
      throw new Error('Reference URL did not return audio data');
    }
    const wav = new Blob([buf], {
      type: res.headers.get('content-type')?.includes('audio')
        ? res.headers.get('content-type')
        : 'audio/wav',
    });
    return uploadReferenceAudio({ base, blob: wav, name, signal });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Reference audio could not be loaded for cloning (${detail}). Use a reachable WAV URL, upload a file, or set API base to /tts-proxy in local dev.`
    );
  }
}

/**
 * Fixed 8-item `data` array expected by the Space's generate function:
 * [text, control_instruction, reference_wav, use_prompt_text, prompt_text, cfg, normalize, denoise]
 */
export function buildVoxCpmPayload({
  text,
  prompt = '',
  refFile = null,
  usePromptText = false,
  promptText = '.',
  cfg = 2,
  normalize = false,
  denoise = false,
}) {
  const cfgValue = Number.isFinite(Number(cfg)) ? Number(cfg) : 2;
  const cloning = !!refFile;
  const promptTrim = String(promptText || '').trim();
  const usePrompt = cloning ? !!usePromptText || !!promptTrim : false;
  return {
    data: [
      String(text ?? ''),
      String(prompt ?? ''),
      cloning ? refFile : null,
      usePrompt,
      usePrompt && promptTrim ? promptTrim : '.',
      cfgValue,
      !!normalize,
      !!denoise,
    ],
  };
}

/**
 * Incremental server-sent-events parser.
 * Returns the complete events found in `buffer` and the unparsed remainder.
 */
export function parseSseBuffer(buffer) {
  const events = [];
  const normalized = buffer.replace(/\r\n/g, '\n');
  const blocks = normalized.split('\n\n');
  const rest = blocks.pop() ?? '';
  for (const block of blocks) {
    let event = 'message';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (block.trim()) events.push({ event, data: dataLines.join('\n') });
  }
  return { events, rest };
}

function describeErrorData(data) {
  const text = String(data ?? '').trim();
  if (!text || text === 'null') return 'Generation failed (no details from server)';
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed === 'string') return parsed || 'Generation failed';
    if (parsed && typeof parsed === 'object') {
      return String(parsed.error || parsed.message || JSON.stringify(parsed)).slice(0, 300);
    }
  } catch {
    /* plain text */
  }
  return text.slice(0, 300);
}

/** Extract the audio file URL from a `complete` event payload. */
export function audioUrlFromComplete(data, base) {
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new Error('Unexpected response from server');
  }
  const file = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!file || typeof file !== 'object') throw new Error('Server returned no audio');
  if (file.path) return `${base}/gradio_api/file=${file.path}`;
  if (file.url) return String(file.url);
  throw new Error('Server returned no audio file');
}

/** AbortController that aborts on an external signal or after `timeoutMs`. */
function linkedAbort(signal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    wasTimeout: () => timedOut,
    done: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

async function readJson(res, what) {
  const text = await res.text();
  if (!res.ok) {
    let detail = text.trim().slice(0, 400);
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === 'string') detail = parsed;
      else if (parsed && typeof parsed === 'object') {
        const d = parsed.detail ?? parsed.error ?? parsed.message;
        if (typeof d === 'string') detail = d;
        else if (Array.isArray(d)) detail = d.map((x) => String(x)).join(' ');
        else if (d) detail = String(d);
      }
    } catch {
      /* plain text body */
    }
    if (res.status === 503 || isRetryableQueueError(new Error(detail))) {
      throw new Error(detail || `${what}: server queue busy (HTTP 503)`);
    }
    throw new Error(
      detail ? `${what} failed (HTTP ${res.status}): ${detail}` : `${what} failed (HTTP ${res.status})`
    );
  }
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${what}: invalid response`);
  }
}

/** @param {unknown} payload Gradio `/upload` JSON (string path or FileData-ish object). */
export function uploadPathFromResponse(payload) {
  if (!Array.isArray(payload) || !payload.length) return null;
  const first = payload[0];
  if (typeof first === 'string' && first.trim()) return first.trim();
  if (first && typeof first === 'object' && typeof first.path === 'string' && first.path.trim()) {
    return first.path.trim();
  }
  return null;
}

/** Upload a reference wav; resolves to Gradio FileData for the payload. */
export async function uploadReferenceAudio({ base, blob, name = 'reference.wav', signal }) {
  const form = new FormData();
  form.append('files', blob, name);
  const res = await fetch(`${base}/gradio_api/upload`, {
    method: 'POST',
    headers: { ...optionalAuthHeaders() },
    body: form,
    signal,
  });
  const paths = await readJson(res, 'Reference upload');
  const path = uploadPathFromResponse(paths);
  if (!path) throw new Error('Reference upload returned no file path');
  return { ...fileDataFromPath(path), orig_name: name };
}

/** Wait for the SSE result of a queued call and return the audio URL. */
async function waitForResult({ base, eventId, signal }) {
  const res = await fetch(`${base}/gradio_api/call/generate/${encodeURIComponent(eventId)}`, {
    method: 'GET',
    headers: { Accept: 'text/event-stream', ...optionalAuthHeaders() },
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`Result stream failed (HTTP ${res.status})`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: !done });
      const parsed = parseSseBuffer(done ? `${buffer}\n\n` : buffer);
      buffer = parsed.rest;
      for (const ev of parsed.events) {
        if (ev.event === 'complete') return audioUrlFromComplete(ev.data, base);
        if (ev.event === 'error') throw new Error(describeErrorData(ev.data));
      }
      if (done) break;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
  }
  throw new Error('Server closed the stream before audio was ready');
}

/**
 * One VoxCPM attempt (POST + SSE + download). Queue waits happen inside the SSE stream.
 */
async function generateSpeechOnce({ base, payload, signal, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const link = linkedAbort(signal, timeoutMs);
  try {
    const start = await fetch(`${base}/gradio_api/call/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...optionalAuthHeaders() },
      body: JSON.stringify(payload),
      signal: link.signal,
    });
    const started = await readJson(start, 'Start generation');
    if (!started?.event_id) throw new Error('Server did not return an event id');

    const audioUrl = await waitForResult({ base, eventId: started.event_id, signal: link.signal });

    const fileRes = await fetch(audioUrl, { signal: link.signal, headers: { ...optionalAuthHeaders() } });
    if (!fileRes.ok) throw new Error(`Audio download failed (HTTP ${fileRes.status})`);
    const blob = await fileRes.blob();
    if (!blob.size) throw new Error('Downloaded audio is empty');
    return { blob };
  } catch (err) {
    if (link.wasTimeout()) {
      throw new Error(
        'Timed out waiting for audio (Space may still be in queue — increase timeout per line or retry)'
      );
    }
    if (signal?.aborted) throw new Error('Cancelled');
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    link.done();
  }
}

/**
 * Generate one line of speech. Resolves to { blob }.
 * Retries when the Hugging Face Space queue reports busy / full.
 * @param {object} opts
 * @param {string} opts.base       API base URL
 * @param {object} opts.payload    result of buildVoxCpmPayload()
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.maxQueueRetries]
 * @param {(info: { attempt: number, maxRetries: number, waitMs: number, message: string }) => void} [opts.onQueueWait]
 */
export async function generateSpeech({
  base,
  payload,
  signal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxQueueRetries = DEFAULT_MAX_QUEUE_RETRIES,
  onQueueWait,
} = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return await generateSpeechOnce({ base, payload, signal, timeoutMs });
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.message === 'Cancelled')) {
        throw err instanceof Error ? err : new Error('Cancelled');
      }
      if (!isRetryableQueueError(err) || attempt >= maxQueueRetries) {
        throw err instanceof Error ? err : new Error(String(err));
      }
      attempt += 1;
      const waitMs = Math.min(90_000, Math.round(2500 * 1.55 ** (attempt - 1)));
      onQueueWait?.({
        attempt,
        maxRetries: maxQueueRetries,
        waitMs,
        message: err instanceof Error ? err.message : String(err),
      });
      await sleepMs(waitMs, signal);
    }
  }
}
