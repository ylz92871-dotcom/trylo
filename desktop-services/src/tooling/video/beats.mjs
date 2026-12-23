import { setImmediate } from 'node:timers/promises';
import { inputArgs, mediaFile, run } from './runtime.mjs';

const rate = 16000, hop = rate / 100;
const size = 1024;
const round = value => Number(value.toFixed(4));

// A centered Hann window and a radix-2 FFT expose new notes over sustained
// chords. Only positive changes in magnitude contribute to onset strength.
function spectralFlux(pcm) {
  const re = new Float64Array(size), im = new Float64Array(size);
  const previous = new Float64Array(size / 2);
  const phase = Array.from({ length: size }, (_, i) => 2 * Math.PI * i / size);
  const cos = phase.map(Math.cos), sin = phase.map(Math.sin);
  return center => {
    const truncated = center + size / 2 > pcm.length / 2;
    let energyChange = 0;
    for (let i = 0, j = 0; i < size; i++) {
      const pos = center + i - size / 2;
      const value = pos >= 0 && pos < pcm.length / 2 ? pcm.readInt16LE(pos * 2) / 32768 : 0;
      if (truncated) energyChange += pos < center ? -(value ** 2) : value ** 2;
      re[j] = value * (1 - cos[i]) / size;
      im[j] = 0;
      let bit = size / 2;
      while (j & bit) {
        j ^= bit;
        bit >>= 1;
      }
      j ^= bit;
    }

    // Zero padding at EOF spreads a sustained note over adjacent bins.
    // Require rising energy there before reporting an attack.
    if (truncated && energyChange <= 0) return 0;
    for (let width = 2; width <= size; width *= 2) {
      for (let base = 0; base < size; base += width) {
        for (let k = 0; k < width / 2; k++) {
          const left = base + k, right = left + width / 2, p = k * size / width;
          const x = cos[p] * re[right] + sin[p] * im[right];
          const y = cos[p] * im[right] - sin[p] * re[right];
          re[right] = re[left] - x;
          im[right] = im[left] - y;
          re[left] += x;
          im[left] += y;
        }
      }
    }
    let flux = 0;
    for (let i = 1; i < previous.length; i++) {
      const value = Math.sqrt(re[i] ** 2 + im[i] ** 2);
      flux += Math.max(0, value - previous[i]);
      previous[i] = value;
    }
    return flux;
  };
}

function attacks(envelope, start, fps) {
  const peaks = [];
  const maximum = envelope.reduce((a, b) => Math.max(a, b), 0);
  for (let i = 0; i < envelope.length; i++) {
    const value = envelope[i];
    if (value < Math.max(0.0005, maximum * 0.045)) continue;
    if (value < (envelope[i - 1] ?? 0) || value <= (envelope[i + 1] ?? 0)) continue;
    const local = envelope.slice(Math.max(0, i - 20), i + 21);
    const average = local.reduce((a, b) => a + b, 0) / local.length;
    if (value < average * 2.5) continue;

    const time = Number((start + i / 100).toFixed(6));
    const strength = round(value / maximum);
    if (peaks.length && time - peaks.at(-1).time < 0.12) {
      if (strength <= peaks.at(-1).strength) continue;
      peaks.pop();
    }
    peaks.push({ time, strength, frame: Math.round(i * fps / 100) });
  }
  return peaks;
}

// Correlate observed attacks over candidate lags. The coarse histogram
// identifies the pulse family. Average the actual intervals within that
// peak to prevent phase drift from rounding every beat to a 10 ms step.
function candidatePeriods(events) {
  const lags = new Float64Array(121);
  const durations = new Float64Array(121), counts = new Float64Array(121);
  for (const [i, event] of events.entries()) {
    for (let j = i + 1; j < events.length; j++) {
      const interval = (events[j].time - event.time) * 100;
      const lag = Math.round(interval);
      if (lag > 122) break;
      for (let k = Math.max(25, lag - 2); k <= Math.min(120, lag + 2); k++) {
        lags[k] += (3 - Math.abs(k - lag)) * Math.sqrt(event.strength * events[j].strength);
        durations[k] += interval;
        counts[k]++;
      }
    }
  }
  const candidates = [];
  for (let k = 25; k < lags.length; k++) {
    if (lags[k] > lags[k - 1] && lags[k] >= (lags[k + 1] ?? 0)) {
      candidates.push({ period: durations[k] / counts[k], correlation: lags[k] });
    }
  }
  return candidates;
}

// Keep only audible attacks close to a supported phase. Missing pulses stay
// missing even when the tempo is clear.
function matchPhase(events, period) {
  const bins = Math.round(period);
  const phase = new Float64Array(bins);
  const offset = event => Math.round((event.time * 100 / period % 1) * bins) % bins;
  for (const event of events) {
    const center = offset(event);
    for (let j = -3; j <= 3; j++) phase[(center + j + bins) % bins] += event.strength * (4 - Math.abs(j));
  }
  const origin = phase.indexOf(Math.max(...phase));
  const beats = events.filter(event => {
    const distance = Math.abs(offset(event) - origin);
    return Math.min(distance, bins - distance) <= 3;
  });
  if (beats.length < 4) return null;
  const span = beats.at(-1).time - beats[0].time;
  const steps = Math.round(span * 100 / period);
  const bpm = round(60 * steps / span);
  const regularity = beats.length / (steps + 1);
  const support = beats.length / events.length;
  if (regularity < 0.65 || support < 0.55 || bpm < 50 || bpm > 240) return null;
  return { bpm, confidence: round(Math.sqrt(regularity * support)), beats };
}

// Strong accents can make a longer repeating pattern correlate better than
// the underlying beat. Check phase coverage before committing to a tempo.
export function trackPulses(events) {
  let best = { bpm: null, beats: [], confidence: 0 };
  let strongest = 0;
  if (events.length < 4) return best;
  for (const { period, correlation } of candidatePeriods(events)) {
    const match = matchPhase(events, period);
    if (match && correlation * match.confidence > strongest) {
      best = match;
      strongest = correlation * match.confidence;
    }
  }
  return best;
}

export async function beats(ctx, input) {
  const { path, start = 0, duration, fps = 30 } = input;
  const file = await mediaFile(ctx.root, path);
  const pcm = await run(ctx.ffmpeg, [
    '-nostdin', '-v', 'error', '-xerror', '-ss', String(start), ...(duration ? ['-t', String(duration)] : []),
    ...inputArgs(file), '-map', '0:a:0', '-af', `aresample=${rate}:async=1:first_pts=0`,
    '-ac', '1', '-ar', String(rate), '-f', 's16le', 'pipe:1',
  ], ctx);
  if (!pcm.length) throw new Error('video_empty_audio: check the source interval');
  const flux = spectralFlux(pcm);
  const envelope = [];
  for (let sample = 0; sample < pcm.length / 2; sample += hop) {
    if (sample % (rate * 5) === 0) await setImmediate(undefined, { signal: ctx.signal });
    envelope.push(flux(sample));
  }
  const transients = attacks(envelope, start, fps);
  const rhythm = trackPulses(transients);
  ctx.signal?.throwIfAborted();
  const status = rhythm.bpm ? 'steady' : envelope.some(v => v >= 0.0005) ? 'unclear' : 'silence';
  return { path, start, end: start + pcm.length / (rate * 2), fps, status, ...rhythm, transients };
}
