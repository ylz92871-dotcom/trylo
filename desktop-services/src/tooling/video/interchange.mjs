import path from 'node:path';

// OTIO stores the source trim on each Clip. Track positions are implicit in
// child order, so only emit edits whose duration and parent offset agree.
function range(start, count, fps) {
  const time = value => ({ OTIO_SCHEMA: 'RationalTime.1', value, rate: fps });
  return { OTIO_SCHEMA: 'TimeRange.1', start_time: time(start), duration: time(count) };
}

function item(schema, name, sourceRange = null) {
  return {
    OTIO_SCHEMA: schema, name, metadata: {}, source_range: sourceRange,
    enabled: true, markers: [], effects: [],
  };
}

function frame(seconds, fps, index) {
  const value = Math.round(seconds * fps);
  // ffprobe reports seconds to microsecond precision.
  if (!Number.isSafeInteger(value) || value < 0 || Math.abs(value / fps - seconds) > 1e-6) {
    throw new Error(`video_otio_frame_boundary_required: clips[${index}]`);
  }
  return value;
}

function externalReference(clip, folder, fps, index) {
  // Use only the workspace-relative spelling. The probe's source.file can
  // contain the current user's absolute filesystem path.
  const file = clip.path.replaceAll('\\', '/');
  if (/^\/|[:\0-\x1f]/.test(file) || file.split('/').includes('..')) throw new Error('video_otio_relative_media_required');
  const relative = path.posix.relative(`/.trylo/out/media/${folder}`, '/' + file);
  const target = relative.split('/').map(encodeURIComponent).join('/');
  const { source } = clip;
  const [numerator, denominator = 1] = String(source.frameRate).split('/').map(Number);
  const rate = numerator / denominator;
  if (!(rate > 0 && Number.isFinite(rate))) throw new Error(`video_otio_frame_rate_required: clips[${index}]`);

  // Source ranges use media frames, even when e.g. a 60 fps original
  // contributes a 30 fps cut. The elapsed durations must still be identical.
  const start = frame(clip.start, rate, index);
  const duration = frame(clip.duration, rate, index);
  // MP4 edit lists can round the last packet to the container's millisecond
  // time base. Prefer a matching sample count only for the available range.
  // Never snap a user's trim or infer frames for inconsistent media.
  const available = Number.isSafeInteger(source.frames) && source.frames > 0 &&
    Math.abs(source.frames / rate - source.duration) <= Math.min(0.001, 0.1 / rate)
    ? source.frames : frame(source.duration, rate, index);
  if (Math.abs(duration / rate - clip.count / fps) > 1e-6) {
    throw new Error(`video_otio_project_frame_mismatch: clips[${index}] choose a duration aligned to both ${rate} and ${fps} fps`);
  }
  if (start + duration > available || (source.frames !== undefined && source.frames !== available)) {
    throw new Error(`video_otio_source_range_mismatch: clips[${index}]`);
  }
  return {
    ...item('Clip.2', path.posix.basename(file), range(start, duration, rate)),
    active_media_reference_key: 'DEFAULT_MEDIA',
    media_references: {
      DEFAULT_MEDIA: {
        OTIO_SCHEMA: 'ExternalReference.1', name: '', metadata: {}, target_url: target,
        available_range: range(0, available, rate), available_image_bounds: null,
      },
    },
  };
}

function omissions(plan) {
  const warnings = [];
  if (plan.titles.length || plan.graphics.length || plan.overlays.length || plan.captions.length) {
    warnings.push('OTIO 只保留主画面剪点，不包含标题、动效图层、画中画或字幕。');
  }
  if (plan.clips.some(c => c.camera || c.cropPath || c.fit === 'cover' || c.grade && c.grade !== 'neutral'
      || c.source.rotation || c.source.width !== plan.width || c.source.height !== plan.height)) {
    warnings.push('OTIO 未还原裁切、运镜、调色、旋转或缩放。请在接收软件中核对构图。');
  }
  if (plan.audio || plan.tracks.length || plan.clips.some(c => c.source.audio)) {
    warnings.push('OTIO 不含音频轨道、原声剪辑、独立配音配乐或混音。请在接收软件中核对声音。');
  }
  return warnings;
}

export function interchange(plan, folder) {
  if (typeof folder !== 'string' || !/^[^/\\:\0-\x1f]+\.edit$/.test(folder)) throw new Error('video_otio_project_folder_required');
  const { fps, frames, clips } = plan;
  let cursor = 0;
  const children = clips.map((clip, i) => {
    const index = i + 1;
    if (!clip.path || !clip.source || clip.source.still) throw new Error(`video_otio_video_source_required: clips[${index}]`);
    if (clip.speed !== 1) throw new Error(`video_otio_speed_unsupported: clips[${index}]`);
    if (clip.overlap || clip.transition !== 'cut') throw new Error(`video_otio_transition_unsupported: clips[${index}]`);
    if (clip.offset !== cursor) throw new Error(`video_otio_timeline_discontinuity: clips[${index}]`);
    const result = externalReference(clip, folder, fps, index);
    cursor += clip.count;
    return result;
  });
  if (cursor !== frames) throw new Error('video_otio_timeline_duration_mismatch');

  const warnings = omissions(plan);
  const video = { ...item('Track.1', 'V1'), kind: 'Video', children };
  return {
    timeline: {
      OTIO_SCHEMA: 'Timeline.1', name: folder.slice(0, -5),
      global_start_time: { OTIO_SCHEMA: 'RationalTime.1', rate: fps, value: 0 },
      metadata: { Trylo: { warnings } },
      tracks: { ...item('Stack.1', 'tracks'), children: [video] },
    },
    warnings,
  };
}
