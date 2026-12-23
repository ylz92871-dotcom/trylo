import { inputArgs, mediaFile, run } from './runtime.mjs';

// Isolated Python receives only PCM and validated arguments. Never import a
// workspace module, auto-install a package or fetch a missing model.
const worker = String.raw`
import json, os, sys
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
try:
    import numpy as np
    from faster_whisper import WhisperModel
except ImportError:
    sys.exit("video_speech_runtime_missing: faster-whisper unavailable. Supply existing SRT or timed captions.")
model_name, language, offset = sys.argv[1:]
samples = np.frombuffer(sys.stdin.buffer.read(), dtype="<i2").astype(np.float32) / 32768.0
try:
    model = WhisperModel(model_name, device="cpu", compute_type="int8", local_files_only=True)
except (OSError, ValueError, RuntimeError) as error:
    sys.exit("video_offline_model_unavailable: check the local faster-whisper " + model_name + " cache or supply SRT. " + type(error).__name__)
segments, info = model.transcribe(samples, language=None if language == "auto" else language,
                                  word_timestamps=True, vad_filter=True, condition_on_previous_text=False)
def seconds(t):
    return round(float(offset) + min(len(samples) / 16000, max(0, t)), 3)
tokens = []
for segment in segments:
    for w in (segment.words or [segment]):
        text = getattr(w, "word", None) or getattr(w, "text", "")
        start, end = seconds(w.start), seconds(w.end)
        if text.strip() and end > start:
            tokens.append(dict(start=start, end=end, text=text))
result = dict(language=info.language, model=model_name, tokens=tokens)
print(json.dumps(result, ensure_ascii=False))
`;

export async function transcribe(ctx, input) {
  if (!ctx.python) throw new Error('video_speech_python_missing: supply local SRT or timed captions');
  const { start = 0, duration, language = 'auto', model = 'base' } = input;
  const file = await mediaFile(ctx.root, input.path);
  const pcm = await run(ctx.ffmpeg, [
    '-nostdin', '-v', 'error', '-ss', String(start), ...(duration ? ['-t', String(duration)] : []),
    ...inputArgs(file), '-map', '0:a:0', '-ar', '16000', '-ac', '1', '-f', 's16le', 'pipe:1',
  ], ctx);
  if (!pcm.length) throw new Error('video_empty_audio');
  const result = await run(ctx.python, [
    '-I', '-B', '-X', 'utf8', '-c', worker, model, language, String(start),
  ], { ...ctx, stdin: pcm });
  const { language: detected, tokens } = JSON.parse(result);
  return { path: input.path, language: detected, model, captions: speechCaptions(tokens, input.words) };
}

// Decoder segment boundaries vary with the container. Prefer sentence endings
// and speech pauses. Split a long passage at its strongest internal pause.
export function speechCaptions(tokens, timed = false) {
  const cues = [];
  let group = [];
  function emit(count = group.length) {
    const words = group.splice(0, count);
    const text = words.map(word => word.text).join('').trim();
    cues.push({ start: words[0].start, end: words.at(-1).end, text, ...(timed ? { words } : {}) });
  }
  for (const token of tokens) {
    const previous = group.at(-1);
    if (previous && (token.start - previous.end >= 0.55 || /[。！？.!?；;]$/u.test(previous.text.trim()))) emit();
    if (group.length && token.end - group[0].start > 6) {
      let cut = group.length, best = 0;
      for (let i = 1; i < group.length; i++) {
        const left = group[i - 1];
        const score = group[i].start - left.end + (/[，,]$/.test(left.text.trim()) ? 0.3 : 0);
        if (score > best && left.end - group[0].start >= 1) { best = score; cut = i; }
      }
      emit(cut);
    }
    group.push(token);
  }
  if (group.length) emit();
  return cues;
}
