import { inputArgs } from './runtime.mjs';
import { trackedCrop, validateCropPath } from './reframe-crop.mjs';

const grades = {
  neutral: '', mono: 'hue=s=0', vivid: 'eq=contrast=1.075:saturation=1.22',
  warm: 'colorbalance=rm=0.065:bm=-0.06', cool: 'colorbalance=rm=-0.045:bm=0.08',
};

export function cameraPath(clip) {
  validateCropPath(clip);
  if (clip.camera) {
    if (clip.motion || clip.camera[0].at !== 0 || clip.camera.at(-1).at !== 1
      || clip.camera.some((point, i) => i && point.at <= clip.camera[i - 1].at)) {
      throw new Error('video_camera_needs_ordered_keyframes_from_0_to_1_without_motion');
    }
    return clip.camera;
  }
  if (clip.motion === 'push_in') return [{ at: 0, zoom: 1 }, { at: 1, zoom: 1.12 }];
  if (clip.motion === 'pull_out') return [{ at: 0, zoom: 1.12 }, { at: 1, zoom: 1 }];
}

// Each segment starts and settles at zero velocity, evaluated in output frames.
function curve(points, count, property) {
  const value = p => p[property] ?? 0.5;
  const t = `(on/${Math.max(1, count - 1)})`;
  let expression = String(value(points.at(-1)));
  for (let i = points.length - 2; i >= 0; i--) {
    const a = points[i], b = points[i + 1];
    const u = `((${t}-${a.at})/${b.at - a.at})`;
    const segment = value(a) === value(b) ? value(a) : `${value(a)}+(${value(b) - value(a)})*${u}*${u}*(3-2*${u})`;
    expression = `if(lt(${t},${b.at}),${segment},${expression})`;
  }
  return expression;
}

export async function picture(clip, i, index, plan, dir, signal) {
  const { width, height, fps } = plan;
  const { count, camera, source, speed } = clip;
  const size = `${width}x${height}`;
  const w = width * (camera ? 2 : 1), h = height * (camera ? 2 : 1);
  const filters = [];
  if (source) {
    const cover = clip.fit === 'cover';
    filters.push(`[${index}:${source.videoIndex}]setpts=(PTS-STARTPTS)/${speed}`);
    if (!source.still) filters.push(`fps=${fps}`);
    filters.push(`scale=${w}:${h}:force_original_aspect_ratio=${cover ? 'increase' : 'decrease'}:force_divisible_by=2`);
    if (clip.cropPath) filters.push(await trackedCrop(clip, i, w, h, fps, dir, signal));
    else filters.push(cover ? `crop=${w}:${h}:(iw-ow)*${clip.cropX ?? 0.5}:(ih-oh)*${clip.cropY ?? 0.5}`
      : `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`);
    filters.push('setsar=1');
  } else filters.push(`color=c=${clip.color}:s=${size}:r=${fps}:d=${count / fps}`);
  filters.push(`tpad=stop_mode=clone:stop=${count},trim=end_frame=${count},settb=1/${fps},setpts=N`);
  if (camera) {
    const zoom = curve(camera, count, 'zoom');
    const x = `clip(iw*(${curve(camera, count, 'x')})-iw/zoom/2,0,iw-iw/zoom)`;
    const y = `clip(ih*(${curve(camera, count, 'y')})-ih/zoom/2,0,ih-ih/zoom)`;
    filters.push(`zoompan=z='${zoom}':x='${x}':y='${y}':d=1:s=${size}:fps=${fps}`);
  }
  if (grades[clip.grade]) filters.push(grades[clip.grade]);
  filters.push(`format=yuv420p[v${i}]`);
  return filters.join(',');
}

export function composite(plan, graph, args, firstIndex, background) {
  let current = background;
  for (const [i, layer] of plan.overlays.entries()) {
    const { source, start, end, sourceStart = 0, opacity = 1, fade = 0, entrance, x = 0.5, y = 0.5 } = layer;
    const duration = end - start, fps = plan.fps;
    if (!source.still) args.push('-ss', String(sourceStart), '-t', String(duration));
    args.push(...inputArgs(source.file, fps));
    const width = Math.max(2, Math.round(layer.width * plan.width / 2) * 2);
    const filters = [
      `[${firstIndex + i}:${source.videoIndex}]scale=${width}:${plan.height}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
      'setsar=1', `fps=${fps}`, 'format=rgba', `colorchannelmixer=aa=${opacity}`,
      `tpad=stop_mode=clone:stop_duration=${duration},trim=duration=${duration},setpts=PTS-STARTPTS`,
    ];
    if (fade) filters.push(`fade=t=in:d=${fade}:alpha=1,fade=t=out:st=${duration - fade}:d=${fade}:alpha=1`);
    filters.push(`setpts=PTS+${start}/TB[layer${i}]`);
    graph.push(filters.join(','));
    const ramp = `pow(1-clip((t-${start})/${Math.min(0.42, duration / 2)},0,1),3)`;
    const xpos = `(W-w)*${x}` + (entrance === 'slide' ? `-W*${ramp}` : '');
    const ypos = `(H-h)*${y}` + (entrance === 'rise' ? `+H*${ramp}` : '');
    graph.push(`[${current}][layer${i}]overlay=x='${xpos}':y='${ypos}':eof_action=pass:enable='gte(t,${start})*lt(t,${end})'[stack${i}]`);
    current = `stack${i}`;
  }
  return current;
}
