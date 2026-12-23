// At each cut consider the two adjacent beats and the original frame. Keep
// the most aligned joins, then minimize the sum of squared playback changes.
// Keeping the original boundaries guarantees a feasible edit even for speech
// fragments and sparse music. There are at most three states per cut.
function better(a, b) {
  return !b || a.matches > b.matches || (a.matches === b.matches && a.cost < b.cost);
}

export function alignCuts(counts, fps, { times, maxSpeedChange = 0.25 }) {
  const beats = [...new Set(times.map(time => Math.round(time * fps)))];
  if (times.some((time, i) => i && time < times[i - 1])) throw new Error('video_beat_times_out_of_order');
  const grid = new Set(beats);
  let pos = 0, end = 0;
  let states = [{ end: 0, matches: 0, cost: 0 }];
  for (const [i, count] of counts.entries()) {
    end += count;
    const last = i === counts.length - 1;
    while (pos < beats.length && beats[pos] < end) pos++;
    const options = last ? [end] : new Set([end, beats[pos - 1], beats[pos]]);
    const next = [];
    for (const boundary of options) {
      if (boundary === undefined) continue;
      let best;
      for (const previous of states) {
        const length = boundary - previous.end;
        if (length <= 0 || Math.abs(count - length) > length * maxSpeedChange) continue;
        const matches = previous.matches + Number(!last && grid.has(boundary));
        const cost = previous.cost + (count / length - 1) ** 2;
        const step = { end: boundary, matches, cost, previous };
        if (better(step, best)) best = step;
      }
      if (best) next.push(best);
    }
    states = next;
  }
  const result = [];
  for (let node = states[0]; node.previous; node = node.previous) result.push(node.end - node.previous.end);
  return { lengths: result.reverse(), aligned: states[0].matches };
}
