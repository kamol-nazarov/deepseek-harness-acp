import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { link, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { RequestError } from '@agentclientprotocol/sdk/experimental/v2';
import { encode, speak, wave } from '../fixtures/audio-speech.js';
import { audioReady, transcribeAudio, validateAudio } from '../src/v2/audio.js';
import { ffmpeg, run } from '../src/v2/audio/engines.js';
import { streamable } from '../src/v2/audio/formats.js';

const root = process.platform === 'win32' ? join(userInfo().homedir, '.cache', 'deepseek-harness-acp-audio') : tmpdir();
await mkdir(root, { recursive: true });
const scratch = await realpath(await mkdtemp(join(root, 'test-')));
after(() => rm(scratch, { recursive: true, force: true, maxRetries: 3 }));

// An isolated Harness home, so a model set up on this computer cannot change the
// results. Programs under test see an empty temporary folder that must stay empty.
const temporary = join(scratch, 'temp');
await mkdir(temporary);
const model = process.env.DSH_ACP_WHISPER_MODEL;
delete process.env.DSH_ACP_WHISPER_MODEL;
Object.assign(process.env, { DSH_HOME: join(scratch, 'home'), TEMP: temporary, TMP: temporary });

const sentence = 'Please rename the configuration file and run all of the tests again.';
const ready = audioReady();
const speech = ready && process.platform === 'win32' ? await speak(sentence).catch(() => undefined) : undefined;
const noEngine = !ready && 'needs ffmpeg and a local speech engine';
const noVoice = !speech && 'needs ffmpeg, the Windows speech recognizer and the Microsoft David voice';

const tone = t => 0.3 * Math.sin(2 * Math.PI * 440 * t);
const audio = (sound, mimeType = 'audio/wav') => ({ type: 'audio', mimeType, data: sound.toString('base64') });

// Errors reach the client, so they hold a fixed sentence and nothing about the
// recording or this computer.
const refusal = (reason, code = -32602) => error => {
  assert.ok(error instanceof RequestError, String(error));
  assert.equal(error.code, code);
  assert.match(error.message, reason);
  assert.equal(error.data, undefined);
  assert.equal(error.cause, undefined);
  assert.doesNotMatch(error.message, /\\|\.exe|\/(?:home|Users|tmp)\b/i);
  return true;
};

async function withEnv(changes, work) {
  const before = Object.fromEntries(Object.keys(changes).map(name => [name, process.env[name]]));
  Object.assign(process.env, changes);
  try { return await work(); } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test('invalid audio is refused with a fixed reason', async () => {
  const valid = audio(wave(1, tone));
  for (const [change, reason] of [
    [{ mimeType: 'audio/midi' }, /Send audio as WAV/],
    [{ mimeType: 'constructor' }, /Send audio as WAV/],
    [{ mimeType: undefined }, /Send audio as WAV/],
    [{ data: undefined }, /must be base64/],
    [{ data: '' }, /must be base64/],
    [{ data: valid.data + '\n' }, /must be base64/],
    [{ data: 'data:audio/wav;base64,' + valid.data }, /must be base64/],
    [{ data: 'A'.repeat(28_000_000) }, /limited to 20 MiB/],
    [{ mimeType: 'audio/mpeg' }, /does not match its MIME type/],
    [{ data: Buffer.from('#EXTM3U\nhttp://127.0.0.1/secret').toString('base64') }, /does not match its MIME type/],
  ]) {
    const block = { ...valid, ...change };
    assert.throws(() => validateAudio(block), refusal(reason));
    await assert.rejects(transcribeAudio(block), refusal(reason));
  }
  assert.throws(() => validateAudio(null), refusal(/Send audio as WAV/));
});

test('availability follows what is installed', async () => {
  assert.equal(typeof ready, 'boolean');
  const block = audio(wave(1, tone), 'audio/wav; codecs=1');
  if (ready) validateAudio(block);
  const unavailable = async () => {
    assert.equal(audioReady(), false);
    assert.throws(() => validateAudio(block), refusal(/unavailable on this computer/));
    await assert.rejects(transcribeAudio(block), refusal(/unavailable on this computer/));
  };
  await withEnv({ PATH: '' }, unavailable);
  if (process.platform === 'win32') await withEnv({ SystemRoot: join(scratch, 'no-windows') }, unavailable);
  // A chosen model that cannot work is never swapped for a weaker engine.
  const unusable = join(scratch, 'unusable.bin');
  await writeFile(unusable, 'lmgg and then the download stopped');
  for (const path of [join(scratch, 'missing.bin'), 'relative.bin', unusable]) {
    await withEnv({ DSH_ACP_WHISPER_MODEL: path }, unavailable);
  }
});

test('an ffmpeg that belongs to the workspace is never used', async () => {
  const name = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const workspace = join(scratch, 'workspace');
  const planted = join(workspace, 'bin');
  const nearby = join(scratch, 'nearby');
  const installed = join(scratch, 'installed');
  const disguised = join(scratch, 'disguised');
  for (const folder of [planted, nearby, installed]) {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, name), '');
  }
  await symlink(planted, disguised, 'junction');
  // Relative entries lead somewhere else in every folder, even when a program is there.
  // Work from scratch: across drives, as on CI's D: checkout, relative() returns an
  // absolute path, and this entry must really be relative.
  const cwd = process.cwd();
  process.chdir(scratch);
  try {
    const loose = relative(scratch, nearby);
    assert.ok(!isAbsolute(loose));
    await stat(join(loose, name));
    await withEnv({ PATH: ['', '.', loose, planted, disguised, installed].join(delimiter) }, async () => {
      assert.equal(ffmpeg(workspace), join(installed, name));
      // It is only an ordinary program to a session somewhere else.
      assert.equal(ffmpeg(installed), join(planted, name));
      await withEnv({ PATH: [planted, disguised].join(delimiter) }, () => assert.equal(ffmpeg(workspace), undefined));
      // A session on the user's whole folder can still use the programs installed there.
      await withEnv({ USERPROFILE: workspace, HOME: workspace }, () => assert.equal(ffmpeg(workspace), join(planted, name)));
    });
  } finally {
    process.chdir(cwd);
  }
});

test('an M4A index moves ahead of the sound and still points at it', () => {
  const box = (type, ...body) => {
    const bytes = Buffer.concat([Buffer.alloc(8), ...body]);
    bytes.writeUInt32BE(bytes.length);
    bytes.write(type, 4, 'latin1');
    return bytes;
  };
  const start = box('ftyp', Buffer.from('M4A '));
  const sound = box('mdat', Buffer.from('first chunk|second chunk'));
  const positions = [start.length + 8, start.length + 8 + 'first chunk|'.length];
  const table = (type, width) => {
    const bytes = Buffer.alloc(8 + positions.length * width);
    bytes.writeUInt32BE(positions.length, 4);
    positions.forEach((position, i) => bytes.writeUInt32BE(position, 8 + (i + 1) * width - 4));
    return box(type, bytes);
  };
  for (const [type, width] of [['stco', 4], ['co64', 8]]) {
    const index = box('moov', box('mvhd'), box('trak', box('mdia', box('minf', box('stbl', box('stsz'), table(type, width))))));
    const moved = streamable(Buffer.concat([start, sound, index, box('free')]));
    assert.ok(moved.indexOf('moov') < moved.indexOf('mdat'));
    const at = moved.indexOf(type) + 12;
    const read = [0, 1].map(i => moved.readUInt32BE(at + (i + 1) * width - 4));
    assert.equal(moved.toString('latin1', read[0], read[0] + 11), 'first chunk');
    assert.equal(moved.toString('latin1', read[1], read[1] + 12), 'second chunk');
    const streaming = Buffer.concat([start, index, sound]);
    assert.equal(streamable(streaming), streaming);
    assert.throws(() => streamable(Buffer.concat([start, sound, index.subarray(0, -6)])), RangeError);
  }
});

test('real speech in every supported format becomes text', { skip: noVoice, timeout: 60_000 }, async () => {
  const program = ffmpeg();
  // Phones write this kind, with the index at the end. It needs a file that can rewind.
  const phone = join(scratch, 'phone.m4a');
  await encode(program, speech, ['-c:a', 'alac', '-f', 'ipod'], phone);
  const recording = await readFile(phone);
  assert.ok(recording.indexOf('moov') > recording.indexOf('mdat'));
  const recordings = [audio(speech), audio(recording, 'audio/x-m4a')];
  for (const [mimeType, ...options] of [
    ['audio/mpeg', '-f', 'mp3'],
    ['audio/mp4', '-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4'],
    ['audio/aac', '-c:a', 'aac', '-f', 'adts'],
    ['audio/ogg', '-c:a', 'libopus', '-f', 'ogg'],
    ['audio/webm;codecs=opus', '-c:a', 'libopus', '-f', 'webm'],
    ['audio/flac', '-ar', '48000', '-ac', '2', '-f', 'flac'],
  ]) recordings.push(audio(await encode(program, speech, options), mimeType));
  for (const block of recordings) {
    validateAudio(block);
    const text = await transcribeAudio(block, { signal: new AbortController().signal, cwd: scratch });
    assert.match(text, /^please rename the configuration file \w+ run all of the tests again$/i, block.mimeType);
  }
});

test('sound without clear speech is an error and never a guess', { skip: noVoice, timeout: 30_000 }, async () => {
  // Left alone, Windows confidently hears a word in this steady noise.
  const fan = await encode(ffmpeg(), speech, ['-filter_complex', 'anoisesrc=color=pink:amplitude=0.1:r=16000:seed=11:d=6[fan]',
    '-map', '[fan]', '-f', 'flac']);
  for (const block of [audio(wave(3, () => 0)), audio(wave(3, tone)), audio(fan, 'audio/flac')]) {
    await assert.rejects(transcribeAudio(block), refusal(/No speech was found/));
  }
  // Windows does hear words in reversed speech. It is just not confident in them.
  const reversed = await encode(ffmpeg(), speech, ['-af', 'areverse', '-f', 'flac']);
  await assert.rejects(transcribeAudio(audio(reversed, 'audio/flac')), refusal(/could not make out this speech/));
});

test('damaged and overlong recordings are refused', { skip: noEngine, timeout: 30_000 }, async () => {
  const noise = Buffer.from(Array.from({ length: 4000 }, (_, i) => i * 7919 % 251));
  for (const [mimeType, signature] of [['audio/wav', 'RIFF\0\0\0\0WAVE'], ['audio/mpeg', 'ID3'], ['audio/mp4', '\0\0\0\x18ftypM4A '],
    ['audio/ogg', 'OggS'], ['audio/webm', '\x1a\x45\xdf\xa3'], ['audio/flac', 'fLaC'], ['audio/aac', '\xff\xf1']]) {
    const block = audio(Buffer.concat([Buffer.from(signature, 'latin1'), noise]), mimeType);
    validateAudio(block);
    await assert.rejects(transcribeAudio(block), refusal(/could not be decoded/), mimeType);
  }
  const long = await encode(ffmpeg(), wave(10, tone), ['-af', 'aloop=-1:160000', '-t', '301', '-f', 'flac']);
  await assert.rejects(transcribeAudio(audio(long, 'audio/flac')), refusal(/limited to 5 minutes/));
});

// What Windows keeps for an account's speech recognition: its settings, and the
// files in the folders the recognizer finds the way it does.
const profile = `
$ErrorActionPreference = 'Stop'
foreach ($key in 'RecoProfiles', 'CurrentUserLexicon', 'CurrentUserShortcut') {
  $path = 'HKCU:\\Software\\Microsoft\\Speech\\' + $key
  if (Test-Path $path) {
    foreach ($k in @(Get-Item $path) + @(Get-ChildItem $path -Recurse)) {
      foreach ($name in $k.GetValueNames()) { "$($k.Name) [$name] $($k.GetValue($name, $null, 'DoNotExpandEnvironmentNames'))" }
    }
  }
}
foreach ($folder in 'LocalApplicationData', 'ApplicationData') {
  $speech = Join-Path ([Environment]::GetFolderPath($folder)) 'Microsoft\\Speech'
  if (Test-Path $speech) { Get-ChildItem $speech -Recurse -File -Force | ForEach-Object { "$($_.FullName) $($_.Length) $($_.LastWriteTimeUtc.Ticks)" } }
}`;

test('cancelling stops at once and leaves nothing behind', { skip: noVoice, timeout: 60_000 }, async () => {
  // Windows would keep what it learned from a recording in the account's profile.
  const kept = async () => {
    const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { code, output } = await run(shell, ['-NoProfile', '-NonInteractive', '-Command', profile],
      { input: '', signal: AbortSignal.timeout(30_000), limit: 1024 * 1024 });
    assert.equal(code, 0);
    return output.toString();
  };
  const long = audio(await encode(ffmpeg(), speech, ['-af', 'aloop=19:200000', '-f', 'flac']), 'audio/flac');
  // Windows sets up an account's speech profile the first time a program recognizes speech.
  await transcribeAudio(audio(speech));
  const before = await kept();
  assert.match(before, /RecoProfiles/);
  await transcribeAudio(audio(speech));
  await assert.rejects(transcribeAudio(long, { signal: AbortSignal.abort() }), refusal(/cancelled/, -32800));
  for (const wait of [1, 60, 500, 2000]) {
    const controller = new AbortController();
    const result = assert.rejects(transcribeAudio(long, { signal: controller.signal }), refusal(/cancelled/, -32800));
    await delay(wait);
    const cancelled = performance.now();
    controller.abort(new Error('private reason'));
    await result;
    assert.ok(performance.now() - cancelled < 1000, 'Cancelled ' + wait + ' ms in');
  }
  const { stdout } = await promisify(execFile)(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_Process -Filter "ParentProcessId=' + process.pid +
    '" | Where-Object ProcessId -ne $PID).Name'], { env: { ...process.env, TEMP: tmpdir(), TMP: tmpdir() } });
  assert.equal(stdout.trim(), '');
  assert.equal(await kept(), before);
  assert.deepEqual(await readdir(temporary), []);
});

test('a recording that takes too long is stopped', { skip: noVoice, timeout: 30_000 }, async t => {
  const { timeout } = AbortSignal;
  t.mock.method(AbortSignal, 'timeout', () => timeout.call(AbortSignal, 400));
  await assert.rejects(transcribeAudio(audio(speech)), refusal(/took too long/, -32603));
});

test('local programs start in their own folder, with no secrets and a short leash', async () => {
  const start = (code, limit) => run(process.execPath, ['-e', code], { input: 'recording', signal: AbortSignal.timeout(10_000), limit });
  const { code, output } = await withEnv({ DEEPSEEK_API_KEY: 'private-value', USERPROFILE: scratch }, () =>
    start('process.stdout.write(JSON.stringify({ folder: process.cwd(), env: process.env })); process.exitCode = 3'));
  assert.equal(code, 3);
  const { folder, env } = JSON.parse(output);
  // Windows, and whisper.cpp for its plugins, load libraries from the current folder.
  assert.equal(folder, dirname(process.execPath));
  assert.doesNotMatch(JSON.stringify(env), /DEEPSEEK_API_KEY|private-value/);
  assert.equal(env.GGML_DISABLE_VULKAN, '1');
  // Windows speech settings name files in the account's own folder, wherever tests point USERPROFILE.
  if (process.platform === 'win32') assert.equal(env.USERPROFILE, userInfo().homedir);
  await assert.rejects(start('setInterval(() => process.stdout.write("x".repeat(5000)), 1)', 20_000), /Stopped/);
  await assert.rejects(run(join(scratch, 'missing.exe'), [], { input: '', signal: AbortSignal.timeout(10_000) }), { code: 'ENOENT' });
});

test('recordings take turns and can leave the line', { skip: noVoice, timeout: 30_000 }, async () => {
  const controller = new AbortController();
  const finished = [];
  const note = name => () => finished.push(name);
  const jobs = [
    transcribeAudio(audio(speech)).then(note('first')),
    transcribeAudio(audio(speech), { signal: controller.signal }).catch(note('cancelled')),
    transcribeAudio(audio(wave(1, tone))).catch(note('last')),
  ];
  controller.abort();
  await Promise.all(jobs);
  assert.deepEqual(finished, ['cancelled', 'first', 'last']);
});

test('a crashing recognizer is reported without details', { skip: noVoice, timeout: 30_000 }, async () => {
  // Enough of Windows to look installed. Its powershell.exe is Node, which rejects the arguments.
  const windows = join(scratch, 'windows');
  const shell = join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  for (const file of [shell, join(windows, 'System32', 'Speech', 'Engines', 'SR', 'spsreng.dll'), join(windows, 'Speech', 'Engines', 'SR', 'en-US', 'voice.am')]) {
    await mkdir(dirname(file), { recursive: true });
    if (file !== shell) await writeFile(file, '');
  }
  await link(process.execPath, shell);
  await withEnv({ SystemRoot: windows }, async () => {
    assert.equal(audioReady(), true);
    await assert.rejects(transcribeAudio(audio(speech)), refusal(/This audio could not be transcribed/, -32603));
  });
});

test('a broken Whisper model is reported without details', { skip: !ffmpeg() && 'needs ffmpeg', timeout: 30_000 }, async () => {
  // Found in the Harness home with no setting at all.
  const folder = join(process.env.DSH_HOME, 'deepseek-harness-acp');
  const path = join(folder, 'whisper.bin');
  await mkdir(folder, { recursive: true });
  const file = await open(path, 'w');
  await file.write(Buffer.from('lmgg' + 'x'.repeat(4096)));
  await file.truncate(21_000_000);
  await file.close();
  try {
    assert.equal(audioReady(), true);
    const loud = wave(2, t => tone(t) * (t % 0.5 < 0.25));
    await assert.rejects(transcribeAudio(audio(loud)), refusal(/local Whisper model could not run/, -32603));
  } finally { await rm(path); }
});

test('a local Whisper model transcribes real speech', {
  skip: noVoice || (!model && 'set DSH_ACP_WHISPER_MODEL to a whisper.cpp model file'), timeout: 60_000,
}, async () => {
  await withEnv({ DSH_ACP_WHISPER_MODEL: model }, async () => {
    const text = await transcribeAudio(audio(await encode(ffmpeg(), speech, ['-c:a', 'libopus', '-f', 'webm']), 'audio/webm'));
    assert.equal(text, sentence);
    const music = wave(3, t => 0.3 * Math.sin(2 * Math.PI * (262 + 60 * Math.floor(t * 4 % 4)) * t) * Math.exp(-9 * (t % 0.25)));
    await assert.rejects(transcribeAudio(audio(music)), refusal(/No speech was found/));
  });
});
