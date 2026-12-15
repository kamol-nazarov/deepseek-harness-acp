# Transcribes 16 kHz mono PCM16 from stdin with the recognizer built into Windows.
# Prints a "confidence<TAB>text" line per phrase. Runs offline and writes no files.
$ErrorActionPreference = 'Stop'
[void][Reflection.Assembly]::Load('System.Speech, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
$engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new()
# Otherwise Windows learns from the recording and keeps that in the user's speech profile.
$engine.UpdateRecognizerSetting('AdaptationOn', 0)
$engine.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())

$audio = [IO.MemoryStream]::new()
[Console]::OpenStandardInput().CopyTo($audio)
$audio.Position = 0
$engine.SetInputToAudioStream($audio, [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000, 'Sixteen', 'Mono'))

$lines = [Text.StringBuilder]::new()
while ($true) {
  # The recognizer reports the end of the recording as missing input.
  try { $phrase = $engine.Recognize() } catch [InvalidOperationException] { break }
  if ($phrase) { [void]$lines.Append("$($phrase.Confidence)`t$($phrase.Text)`n") }
}
$bytes = [Text.Encoding]::UTF8.GetBytes($lines.ToString())
[Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)
