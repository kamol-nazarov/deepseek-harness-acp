import { spawn } from 'node:child_process';
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, userInfo } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RequestError } from '@agentclientprotocol/sdk/experimental/v2';
import { installation } from '../../installation.js';

const script = fileURLToPath(new URL('./dictation.ps1', import.meta.url));
export const pcmFormat = ['-f', 's16le', '-ar', '16000', '-ac', '1'];

// Windows calls this normal confidence. In recordings of real voices, over a third
// of the words below it were wrong.
const trusted = 0.5;

function contains(folder, path) {
  const rest = relative(folder, path);
  return rest === '' || (rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest));
}

// Windows looks for a bare program name in the current folder first, and a
// repository can ship its own ffmpeg.exe. Use only an absolute PATH entry that
// leads outside the workspace. A workspace that spans the user's whole profile is
// exempt, because it also holds the programs they installed.
export function ffmpeg(workspace) {
  if (workspace && contains(workspace, homedir())) workspace = undefined;
  for (const folder of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(folder)) continue;
    try {
      const path = realpathSync.native(join(folder, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'));
      if (statSync(path).isFile() && !(workspace && contains(realpathSync.native(workspace), path))) return path;
    } catch { /* Not in this folder. */ }
  }
}

function whisperModel() {
  let file;
  try {
    const path = process.env.DSH_ACP_WHISPER_MODEL || join(
      createRequire(installation())('@deepseek-ai/dsh-home-paths').resolveDshHome(), 'deepseek-harness-acp', 'whisper.bin');
    if (!isAbsolute(path)) return;
    file = openSync(path, 'r');
    const magic = Buffer.alloc(4);
    readSync(file, magic, 0, 4, 0);
    // whisper.cpp accepts a barely started download as an empty model and hears nothing.
    if (magic.toString('latin1') === 'lmgg' && fstatSync(file).size > 20_000_000) return path;
  } catch { /* No local model. */ } finally {
    if (file !== undefined) closeSync(file);
  }
}

// The recognizer and its language data are optional parts of Windows.
function dictationShell() {
  if (process.platform !== 'win32') return;
  const root = process.env.SystemRoot || 'C:\\Windows';
  const shell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    if (existsSync(shell) && existsSync(join(root, 'System32', 'Speech', 'Engines', 'SR', 'spsreng.dll')) &&
        readdirSync(join(root, 'Speech', 'Engines', 'SR'), { recursive: true }).some(file => file.endsWith('.am'))) return shell;
  } catch { /* Speech recognition is not installed. */ }
}

// Finding an engine only checks for files. Nothing starts until there is audio.
export function engine() {
  const model = whisperModel();
  if (model) return (pcm, options) => whisper(model, pcm, options);
  // A chosen model that is missing must not turn into a weaker engine unnoticed.
  if (process.env.DSH_ACP_WHISPER_MODEL) return;
  const shell = dictationShell();
  if (shell) return (pcm, options) => dictate(shell, pcm, options);
}

async function whisper(model, pcm, { ffmpeg, signal }) {
  // whisper.cpp opens only ASCII paths. Seen from ffmpeg's folder, where it runs, a
  // path can skip a shared part with other letters, such as the user's name. It
  // needs escaping once for the option and once for the filter graph.
  const path = (/^[\x20-\x7e]*$/.test(model) ? model : relative(dirname(ffmpeg), model))
    .replace(/[\\':]/g, '\\$&').replace(/[\\'[\],;]/g, '\\$&');
  // Whisper hears 30 seconds at a time. The CPU is fast enough.
  const { code, output } = await run(ffmpeg, ['-v', 'quiet', '-filter_threads', '4', ...pcmFormat, '-i', 'pipe:0',
    '-af', 'whisper=model=' + path + ':use_gpu=false:queue=30:destination=-', '-f', 'null', '-'],
  { input: pcm, signal });
  if (code) {
    throw new RequestError(-32603, 'The local Whisper model could not run. It needs a complete model file and an ffmpeg build with Whisper.');
  }
  const text = output.toString().replaceAll('[BLANK_AUDIO]', ' ');
  // Whisper describes other sounds in brackets, such as (music).
  return /[\p{L}\p{N}]/u.test(text.replace(/\[[^\]]*\]|\([^)]*\)/g, '')) ? text : '';
}

async function dictate(shell, pcm, { signal }) {
  const { code, output } = await run(shell, ['-NoLogo', '-NoProfile', '-NonInteractive',
    '-ExecutionPolicy', 'Bypass', '-File', script], { input: pcm, signal });
  if (code) throw new Error('Dictation failed');
  const phrases = output.toString().split('\n').filter(Boolean).map(line => {
    const [confidence, text] = line.split('\t');
    return { text, words: text.split(' ').length, clear: Number(confidence) >= trusted };
  });
  const words = list => list.reduce((sum, phrase) => sum + phrase.words, 0);
  if (words(phrases.filter(phrase => phrase.clear)) * 2 < words(phrases)) {
    throw RequestError.invalidParams(undefined,
      'Windows could not make out this speech reliably. docs/audio.md explains how to add a more accurate local model.');
  }
  return phrases.map(phrase => phrase.clear ? phrase.text : '[unclear]').join(' ');
}

// Settles only after the child has exited, so cancelling never leaves one behind.
export function run(file, args, { input, signal, limit = 64 * 1024 }) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    // Programs need these to start. API keys and the rest of the environment stay here.
    const env = {};
    for (const name of ['SystemRoot', 'TEMP', 'TMP']) if (process.env[name]) env[name] = process.env[name];
    // Windows keeps an account's speech settings in its registry, and the files they
    // name in its profile folder. Given another folder, Windows would create new
    // files there and point the settings at them.
    if (process.platform === 'win32') env.USERPROFILE = userInfo().homedir;
    // Otherwise whisper.cpp loads the graphics driver even when it computes on the CPU.
    env.GGML_DISABLE_VULKAN = '1';
    // Windows, and whisper.cpp for its plugins, load libraries from the current
    // folder. A program's own folder holds nothing it would not load anyway.
    const child = spawn(file, args, { cwd: dirname(file), env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const stop = () => child.kill();
    const chunks = [];
    let size = 0;
    signal.addEventListener('abort', stop, { once: true });
    child.on('error', error => { if (child.pid === undefined) finish(error); });
    child.stdin.on('error', () => { /* It can stop reading early. The exit code tells. */ });
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > limit) stop();
      else chunks.push(chunk);
    });
    child.on('close', code => finish(signal.aborted || size > limit ? new Error('Stopped') : undefined, code));
    child.stdin.end(input);
    function finish(error, code) {
      signal.removeEventListener('abort', stop);
      if (error) reject(error);
      else resolve({ code, output: Buffer.concat(chunks) });
    }
  });
}
