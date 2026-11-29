/**
 * Podcast split: VoxCPM Gradio API client (openbmb-voxcpm-demo Space).
 *
 * Flow per line:
 *   1. POST {base}/gradio_api/call/generate   { data: [8 params] }  -> { event_id }
 *   2. GET  {base}/gradio_api/call/generate/{event_id}  (server-sent events) -> `complete` with file data
 *   3. GET  the wav file -> Blob
 */

export const DEFAULT_TTS_BASE = 'https://openbmb-voxcpm-demo.hf.space';
export const DEFAULT_TIMEOUT_MS = 180000;

const FILE_DATA_TYPE = 'gradio.FileData';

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
  return {
    data: [
      String(text ?? ''),
      String(prompt ?? ''),
      cloning ? refFile : null,
      cloning ? !!usePromptText : false,
      cloning && usePromptText && String(promptText || '').trim() ? String(promptText) : '.',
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
  if (!res.ok) throw new Error(`${what} failed (HTTP ${res.status})`);
  try {
    return await res.json();
  } catch {
    throw new Error(`${what}: invalid response`);
  }
}

/** Upload a reference wav; resolves to Gradio FileData for the payload. */
export async function uploadReferenceAudio({ base, blob, name = 'reference.wav', signal }) {
  const form = new FormData();
  form.append('files', blob, name);
  const res = await fetch(`${base}/gradio_api/upload`, { method: 'POST', body: form, signal });
  const paths = await readJson(res, 'Reference upload');
  const path = Array.isArray(paths) ? paths[0] : null;
  if (!path || typeof path !== 'string') throw new Error('Reference upload returned no file path');
  return { ...fileDataFromPath(path), orig_name: name };
}

/** Wait for the SSE result of a queued call and return the audio URL. */
async function waitForResult({ base, eventId, signal }) {
  const res = await fetch(`${base}/gradio_api/call/generate/${encodeURIComponent(eventId)}`, {
    method: 'GET',
    headers: { Accept: 'text/event-stream' },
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
 * Generate one line of speech. Resolves to { blob }.
 * @param {object} opts
 * @param {string} opts.base       API base URL
 * @param {object} opts.payload    result of buildVoxCpmPayload()
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.timeoutMs]
 */
export async function generateSpeech({ base, payload, signal, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const link = linkedAbort(signal, timeoutMs);
  try {
    const start = await fetch(`${base}/gradio_api/call/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: link.signal,
    });
    const started = await readJson(start, 'Start generation');
    if (!started?.event_id) throw new Error('Server did not return an event id');

    const audioUrl = await waitForResult({ base, eventId: started.event_id, signal: link.signal });

    const fileRes = await fetch(audioUrl, { signal: link.signal });
    if (!fileRes.ok) throw new Error(`Audio download failed (HTTP ${fileRes.status})`);
    const blob = await fileRes.blob();
    if (!blob.size) throw new Error('Downloaded audio is empty');
    return { blob };
  } catch (err) {
    if (link.wasTimeout()) throw new Error('Timed out waiting for audio');
    if (signal?.aborted) throw new Error('Cancelled');
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    link.done();
  }
}
