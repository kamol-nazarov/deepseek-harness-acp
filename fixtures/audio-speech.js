// Sound for tests, made on this computer. speak() uses the voice built into
// Windows, so the recognizer hears real synthetic speech and not a stub.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { run } from '../src/v2/audio/engines.js';

const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const script = `
$ErrorActionPreference = 'Stop'
[void][Reflection.Assembly]::Load('System.Speech, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
$voice = [System.Speech.Synthesis.SpeechSynthesizer]::new()
$voice.SelectVoice('Microsoft David Desktop')
$sound = [IO.MemoryStream]::new()
$voice.SetOutputToWaveStream($sound)
$voice.Speak([Console]::In.ReadToEnd())
$voice.SetOutputToNull()
$bytes = $sound.ToArray()
[Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)`;

const local = input => ({ input, signal: AbortSignal.timeout(30_000), limit: 32 * 1024 * 1024 });

export async function speak(text) {
  const { code, output } = await run(shell, ['-NoProfile', '-NonInteractive', '-Command', script], local(text));
  assert.equal(code, 0, 'The Microsoft David voice is missing');
  return output;
}

// Converts a WAV with the given ffmpeg output options. Writes to a file when one is named.
export async function encode(ffmpeg, sound, options, file = 'pipe:1') {
  const { code, output } = await run(ffmpeg, ['-v', 'quiet', '-f', 'wav', '-i', 'pipe:0', ...options, file], local(sound));
  assert.equal(code, 0, 'ffmpeg could not write ' + options.join(' '));
  return output;
}

// A 16 kHz mono WAV from a function of time that returns -1 to 1.
export function wave(seconds, sample) {
  const rate = 16_000;
  const sound = Buffer.alloc(44 + seconds * rate * 2);
  sound.write('RIFF');
  sound.writeUInt32LE(sound.length - 8, 4);
  sound.write('WAVEfmt ', 8);
  sound.writeUInt32LE(16, 16);
  sound.writeUInt16LE(1, 20);
  sound.writeUInt16LE(1, 22);
  sound.writeUInt32LE(rate, 24);
  sound.writeUInt32LE(rate * 2, 28);
  sound.writeUInt16LE(2, 32);
  sound.writeUInt16LE(16, 34);
  sound.write('data', 36);
  sound.writeUInt32LE(sound.length - 44, 40);
  for (let i = 0; i < seconds * rate; i++) sound.writeInt16LE(Math.round(sample(i / rate) * 32767), 44 + i * 2);
  return sound;
}
