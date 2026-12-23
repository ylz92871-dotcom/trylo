import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { frameAtOrAfter } from './motion.mjs';

export function validateCropPath(clip) {
  const keys = clip.cropPath;
  if (!keys) return;
  if (!clip.path || clip.fit !== 'cover' || clip.cropX !== undefined || clip.cropY !== undefined) {
    throw new Error('video_crop_path_requires_cover_source_without_cropX_cropY');
  }
  if (keys[0]?.at !== 0 || keys.at(-1)?.at !== 1 || keys.some((key, i) =>
    ![key.at, key.x, key.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1) || (i && key.at <= keys[i - 1].at))) {
    throw new Error('video_crop_path_requires_ordered_points_from_0_to_1');
  }
}

// Keep each expression constant in size. At every knot sendcmd switches to
// the next linear segment. A shot boundary holds the old crop until the cut.
function segment(keys, i, last, axis) {
  const a = keys[i], b = keys[i + 1];
  if (!b || b.cut || a[axis] === b[axis] || !last) return String(a[axis]);
  return `(${a[axis]}+(${b[axis]}-${a[axis]})*(n/${last}-${a.at})/(${b.at}-${a.at}))`;
}

export async function trackedCrop(clip, index, w, h, fps, dir, signal) {
  const { cropPath: keys, count } = clip;
  const target = `crop@track${index}`;
  const name = `crop-${index}.txt`;
  const commands = [];
  for (const [i, key] of keys.entries()) {
    const frame = count === 1 ? 0 : frameAtOrAfter(key.at, count - 1);
    if (!i || frame === 0) continue;
    // Half-frame lead keeps the event on the intended frame after µs rounding.
    const at = ((frame - 0.5) / fps).toFixed(6);
    const x = segment(keys, i, count - 1, 'x');
    const y = segment(keys, i, count - 1, 'y');
    commands.push(`${at} ${target} x (iw-ow)*${x}, ${target} y (ih-oh)*${y};`);
  }
  if (commands.length) await writeFile(path.join(dir, name), commands.join('\n'), { flag: 'wx', signal });
  const send = commands.length ? `sendcmd=f=${name},` : '';
  const x = segment(keys, 0, count - 1, 'x'), y = segment(keys, 0, count - 1, 'y');
  return `${send}${target}=${w}:${h}:(iw-ow)*${x}:(ih-oh)*${y}`;
}
