[← Back to Documentation Hub](README.md) · [User Guide](guide.md)

# Audio Transcription Guide

The adapter transcribes voice clips locally on your machine. It pipes audio to local tools and sends only the transcript text to the model. T3 can still keep the original recording as an attachment and include its saved path in the prompt.

## Contents

- [How It Works](#how-it-works)
- [Set Up Whisper (Recommended)](#set-up-whisper-recommended)
- [Windows Speech Recognition Fallback](#windows-speech-recognition-fallback)
- [Measured Accuracy](#measured-accuracy)
- [Supported Formats & Limits](#supported-formats--limits)
- [Error Reference](#error-reference)
- [Privacy & Safety](#privacy--safety)
- [For Developers](#for-developers)

---

## How It Works

1. Before a prompt is queued, the adapter validates the clip's MIME type, base64 encoding, size, and file signature.
2. `ffmpeg` decodes the clip into 16 kHz mono audio in memory.
3. A level check screens out silence, steady noise, and pure tones (very quiet or unusually steady speech may also be rejected).
4. A local speech engine transcribes the audio and passes the text to the model labeled as a user-provided audio transcription.

Engines are selected per clip in this order:

| Priority | Engine | Used When | Languages |
| --- | --- | --- | --- |
| 1 | [Whisper (`whisper.cpp`)](https://github.com/ggml-org/whisper.cpp) via `ffmpeg` | `DSH_ACP_WHISPER_MODEL` points to a valid model file, or `whisper.bin` exists in the adapter folder under your Harness home | English (default model) or ~99 languages (multilingual model) |
| 2 | Windows Speech Recognition | No Whisper model is configured and the built-in Windows recognizer is available | System default Windows speech language (e.g. English) |

ACP v2 advertises `prompt.audio` when it finds `ffmpeg` on `PATH` and at least one usable engine. If `DSH_ACP_WHISPER_MODEL` is set to a missing, relative, or incomplete file, audio is marked unavailable — the adapter never silently falls back to Windows recognition in that case.

---

## Set Up Whisper (Recommended)

Whisper is dramatically more accurate than Windows speech recognition. It requires an `ffmpeg` build compiled with the `whisper` filter (for example, FFmpeg 9.0.2 `full_build` from gyan.dev, installed via WinGet as `Gyan.FFmpeg`).

### 1. Verify `ffmpeg` includes the `whisper` filter

```bash
ffmpeg -hide_banner -h filter=whisper
```

The first line should read `Filter whisper`.

### 2. Download and verify a model

**Windows (PowerShell):**

```powershell
$ProgressPreference = 'SilentlyContinue'
$folder = Join-Path $HOME '.dsh\deepseek-harness-acp'
New-Item -ItemType Directory -Force $folder | Out-Null
$part = Join-Path $folder 'whisper.part'
Invoke-WebRequest 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en-q5_1.bin' -OutFile $part
if ((Get-FileHash $part).Hash -ne '4BAF70DD0D7C4247BA2B81FAFD9C01005AC77C2F9EF064E00DCF195D0E2FDD2F') {
  Remove-Item $part
  throw 'The download is damaged. Try again.'
}
Move-Item $part (Join-Path $folder 'whisper.bin') -Force
```

**macOS / Linux:**

```bash
folder="${DSH_HOME:-$HOME/.dsh}/deepseek-harness-acp"
mkdir -p "$folder"
curl -fL "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en-q5_1.bin" -o "$folder/whisper.part"
echo "4baf70dd0d7c4247ba2b81fafd9c01005ac77c2f9ef064e00dcf195d0e2fdd2f  $folder/whisper.part" | sha256sum -c - || { rm -f "$folder/whisper.part"; exit 1; }
mv -f "$folder/whisper.part" "$folder/whisper.bin"
```

- If you use a custom `DSH_HOME`, place `whisper.bin` under `$DSH_HOME/deepseek-harness-acp/`.
- To store the model anywhere else, set `DSH_ACP_WHISPER_MODEL` to its absolute path.
- If audio was unavailable before adding the model, open a new T3 thread so the client re-negotiates capabilities.

### Models & SHA-256 Checksums

Published by [whisper.cpp on Hugging Face](https://huggingface.co/ggerganov/whisper.cpp). Speeds below were measured on a Windows x64 desktop (CPU):

| Model File | Size | Languages | Speed | SHA-256 |
| --- | --- | --- | --- | --- |
| `ggml-base.en-q5_1.bin` *(recommended)* | 59.7 MB | English | 1–2s short clip · 28s for 290s speech | `4baf70dd0d7c4247ba2b81fafd9c01005ac77c2f9ef064e00dcf195d0e2fdd2f` |
| `ggml-small.en-q5_1.bin` | 190.1 MB | English | 2.4–5.4s short clip · 88s for 290s speech | `bfdff4894dcb76bbf647d56263ea2a96645423f1669176f4844a1bf8e478ad30` |
| `ggml-base-q5_1.bin` | 59.7 MB | ~99 (auto-detect) | Not benchmarked | `422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898` |

> **Path note:** `whisper.cpp` only opens ASCII paths shorter than 260 characters (non-ASCII segments only work if `ffmpeg` shares that prefix). If your username contains non-ASCII characters, place the model in a plain path such as `C:\Models\whisper.bin` and set `DSH_ACP_WHISPER_MODEL`.

---

## Windows Speech Recognition Fallback

When no Whisper model is configured on Windows, the adapter falls back to the built-in Windows dictation recognizer:

- Requires no download, but has substantially higher error rates.
- Marks phrases below `0.5` confidence as `[unclear]`, and refuses clips when doubtful words outnumber confident ones.
- Runs with adaptation disabled using your Windows account's speech profile (Windows may initialize profile files/registry keys on first use; configure Whisper to avoid invoking it).

---

## Measured Accuracy

Word error rates measured on a Windows x64 test machine across 24 public LibriSpeech human recordings and 10 synthetic Microsoft David sentences:

| Engine | Human Speech (LibriSpeech) | Synthetic Voice (Microsoft David) |
| --- | --- | --- |
| Whisper `base.en` | 6.4% | 0% |
| Whisper `small.en` | 5.0% | 0% |
| Windows Speech Recognition | 33% *(refused 20/24 clips)* | 20% |

Treat every transcript as approximate — background noise, music, and crosstalk increase errors, and transcripts do not capture tone of voice.

---

## Supported Formats & Limits

| Format | Accepted MIME Types |
| --- | --- |
| WAV | `audio/wav`, `audio/x-wav`, `audio/wave`, `audio/vnd.wave` |
| MP3 | `audio/mpeg`, `audio/mp3` |
| M4A / MP4 audio | `audio/mp4`, `audio/m4a`, `audio/x-m4a` |
| AAC (ADTS) | `audio/aac` |
| Ogg | `audio/ogg`, `audio/opus` |
| WebM | `audio/webm` |
| FLAC | `audio/flac`, `audio/x-flac` |

- MIME parameters such as `;codecs=opus` are ignored. Payload bytes must match the declared format's magic signature.
- Supported codecs: AAC, ALAC, FLAC, MP3, Opus, Vorbis, and PCM (including A-law and μ-law), decoded from the first audio track via pipe.
- **Size:** 20 MiB per clip (shared 20 MiB decoded budget across all images and audio in one prompt).
- **Duration:** 5 minutes max per clip.
- **Processing timeout:** 3 minutes max per clip.
- **Concurrency:** Clips are transcribed sequentially across the adapter; cancelling a turn stops its active clip immediately and removes it from the queue.

---

## Error Reference

Errors return fixed messages with no file paths, raw diagnostics, or recording details (the ACP SDK prefixes `-32602` errors with `Invalid params: `):

| Code | Message | Cause |
| --- | --- | --- |
| `-32602` | `Send audio as WAV, MP3, M4A, AAC, Ogg, WebM or FLAC.` | Missing or unsupported MIME type |
| `-32602` | `Audio is limited to 20 MiB.` | Clip exceeds size limit |
| `-32602` | `Audio data must be base64.` | Empty or malformed base64 payload |
| `-32602` | `The audio data does not match its MIME type.` | File signature does not match declared MIME type |
| `-32602` | `Audio transcription is unavailable on this computer.` | Missing `ffmpeg` or no usable local engine |
| `-32602` | `This audio could not be decoded.` | Corrupted file or unsupported codec |
| `-32602` | `Audio is limited to 5 minutes.` | Audio exceeds 5-minute limit |
| `-32602` | `No speech was found in this audio.` | Silence, steady noise, tone, or non-speech audio |
| `-32602` | `Windows could not make out this speech reliably. …` | Windows recognizer doubted more than half the words |
| `-32603` | `The local Whisper model could not run. …` | `ffmpeg` lacks `whisper` filter, or model file/path failed to load |
| `-32603` | `Transcribing this audio took too long.` | Transcription exceeded 3 minutes |
| `-32603` | `This audio could not be transcribed.` | Other local engine failure |
| `-32800` | `Request cancelled` | Turn was cancelled during transcription |

---

## Privacy & Safety

- Audio is transcribed strictly locally; raw audio bytes are echoed to the ACP client in the live user message, never sent to DeepSeek, and never stored in the adapter's SQLite index.
- Helper processes receive only `SystemRoot`, `TEMP`/`TMP` (if set), `GGML_DISABLE_VULKAN`, and on Windows the account profile folder — never API keys.
- `ffmpeg` is resolved strictly from absolute `PATH` entries outside the session workspace (unless the workspace is the entire user home directory), preventing untrusted repositories from hijacking `ffmpeg`.
- Whisper runs on CPU with Vulkan disabled. Cancelling terminates helper processes immediately before settling the request.

---

## For Developers

[`src/v2/audio.js`](../src/v2/audio.js) exports three functions used by [`src/v2/content.js`](../src/v2/content.js):

| Function | Contract |
| --- | --- |
| `audioReady()` | Synchronous fast file-existence check used during `initialize` to advertise `prompt.audio`. |
| `validateAudio(block)` | Synchronous validator; throws `RequestError(-32602)` for invalid input or unavailable audio. |
| `transcribeAudio(block, { signal, cwd })` | Resolves to a non-empty single-line transcript or rejects only with the fixed errors above. |

Run the audio test suite with:

```bash
npm test -- test/v2-audio.test.js
```

Set `DSH_ACP_WHISPER_MODEL` to an absolute model path to include the local Whisper test (the isolated test launcher does not inspect your normal Harness home). Note that Windows dictation tests exercise your Windows account's speech profile (with adaptation disabled) even when Whisper is installed.
