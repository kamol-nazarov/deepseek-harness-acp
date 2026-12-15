import { RequestError } from '@agentclientprotocol/sdk/experimental/v2';
import { engine, ffmpeg, pcmFormat, run } from './audio/engines.js';
import { formats, streamable } from './audio/formats.js';

// Harness models take no audio. Speech becomes text on this computer instead.
// Recordings go from memory through pipes to local programs, never to a file,
// a log or the network.

// As base64 this still fits in the SDK's 32 MiB message limit.
const maxBytes = 20 * 1024 * 1024;
const maxSeconds = 300;
const maxWait = 180_000;
const bytesPerSecond = 32_000;
const codecs = 'aac,alac,flac,libopus,opus,vorbis,mp3,mp3float,pcm_u8,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_f64le,pcm_alaw,pcm_mulaw';

const invalid = message => RequestError.invalidParams(undefined, message);
const unavailable = () => invalid('Audio transcription is unavailable on this computer.');

// Checks for files only, so it is cheap enough for initialize.
export function audioReady() {
  return !!ffmpeg() && !!engine();
}

export function validateAudio(block) {
  inspect(block);
  if (!audioReady()) throw unavailable();
}

function inspect(block) {
  const { data, mimeType } = block ?? {};
  const format = formats.get(String(mimeType).split(';', 1)[0].trim().toLowerCase());
  if (!format) throw invalid('Send audio as WAV, MP3, M4A, AAC, Ogg, WebM or FLAC.');
  if (typeof data === 'string' && data.length > Math.ceil(maxBytes / 3) * 4) throw invalid('Audio is limited to 20 MiB.');
  // Decoding skips characters it does not know. Only an exact round trip proves the input valid.
  const bytes = Buffer.from(typeof data === 'string' ? data : '', 'base64');
  if (!bytes.length || bytes.toString('base64') !== data) throw invalid('Audio data must be base64.');
  if (!format.matches(bytes)) throw invalid('The audio data does not match its MIME type.');
  return { bytes, reader: format.reader };
}

async function decode({ bytes, reader }, { ffmpeg, signal }) {
  const unreadable = () => invalid('This audio could not be decoded.');
  let input = bytes;
  if (reader === 'mp4') {
    try { input = streamable(bytes); } catch { throw unreadable(); }
  }
  const { code, output } = await run(ffmpeg, ['-v', 'quiet', '-protocol_whitelist', 'pipe', '-codec_whitelist', codecs,
    '-f', reader, '-i', 'pipe:0', '-map', '0:a:0', '-t', String(maxSeconds + 1), ...pcmFormat, 'pipe:1'],
  { input, signal, limit: (maxSeconds + 2) * bytesPerSecond });
  // Some damaged files produce nothing and still exit with success.
  if (code || !output.length) throw unreadable();
  if (output.length > maxSeconds * bytesPerSecond) throw invalid('Audio is limited to 5 minutes.');
  return output;
}

// Speech rises and falls by more than 11 dB even in loud noise. Hiss and tones stay
// within 7 dB, and a recognizer can still invent words for them. A level under 30
// (-60 dBFS) is silence.
function hasSpeech(pcm) {
  const frame = 0.03 * bytesPerSecond;
  const levels = [];
  for (let start = 0; start + frame <= pcm.length; start += frame) {
    let energy = 0;
    for (let at = start; at < start + frame; at += 2) energy += pcm.readInt16LE(at) ** 2;
    levels.push(10 * Math.log10(energy / (frame / 2) + 1));
  }
  levels.sort((a, b) => a - b);
  const [quiet, loud] = [0.1, 0.99].map(share => levels[Math.floor(share * levels.length)]);
  return loud > 30 && loud - quiet > 9;
}

let queue = Promise.resolve();

// One recording at a time, so a prompt full of audio cannot start a process for each.
// Cancelling while waiting gives up the place immediately.
async function inTurn(signal, work) {
  const { promise: done, resolve: leave } = Promise.withResolvers();
  const { promise: cancelled, reject: cancel } = Promise.withResolvers();
  const ahead = queue;
  queue = ahead.then(() => done);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    await Promise.race([ahead, cancelled]);
    return await work();
  } finally {
    signal?.removeEventListener('abort', cancel);
    leave();
  }
}

export async function transcribeAudio(block, { signal, cwd } = {}) {
  let timer;
  try {
    const audio = inspect(block);
    const program = ffmpeg(cwd);
    const transcribe = engine();
    if (!program || !transcribe) throw unavailable();
    signal?.throwIfAborted();
    return await inTurn(signal, async () => {
      timer = AbortSignal.timeout(maxWait);
      const options = { ffmpeg: program, signal: signal ? AbortSignal.any([signal, timer]) : timer };
      const pcm = await decode(audio, options);
      const text = hasSpeech(pcm) ? (await transcribe(pcm, options)).replace(/\s+/g, ' ').trim() : '';
      if (!text) throw invalid('No speech was found in this audio.');
      return text;
    });
  } catch (error) {
    // Anything unexpected could carry a path or a detail of the recording.
    if (signal?.aborted) throw RequestError.requestCancelled();
    if (timer?.aborted) throw new RequestError(-32603, 'Transcribing this audio took too long.');
    if (error instanceof RequestError) throw error;
    throw new RequestError(-32603, 'This audio could not be transcribed.');
  }
}
