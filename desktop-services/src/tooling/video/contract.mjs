import { cropPath, reframeTool } from './reframe-schema.mjs';
import { motionFields } from './motion-schema.mjs';
import { beatsTool } from './beats-schema.mjs';
import { storyboardTool } from './storyboard-schema.mjs';
import { revisionTool } from './revision-schema.mjs';

export const VIDEO_VERSION = '4';
const seconds = { type: 'number', minimum: 0 };
const duration = { type: 'number', exclusiveMinimum: 0 };
const color = { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' };
const path = { type: 'string', minLength: 1, description: 'Local workspace-relative media path.' };
const choice = (...values) => ({ type: 'string', enum: values });
const fields = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const list = items => ({ type: 'array', items, minItems: 1 });
const size = { type: 'integer', minimum: 2, multipleOf: 2 };


const fraction = { type: 'number', minimum: 0, maximum: 1 };
const text = { type: 'string', minLength: 1 };
const flag = { type: 'boolean' };
const transition = choice('cut', 'fade', 'wipeleft', 'wiperight', 'slideleft', 'slideright', 'smoothleft',
  'smoothright', 'smoothup', 'smoothdown', 'dissolve', 'circleopen', 'circleclose', 'fadeblack', 'fadewhite', 'zoomin');
const transitionDuration = { ...duration, description: 'Overlap in seconds for a non-cut join. Default 0.4.' };
const cameraPoint = fields({
  at: { ...fraction, description: 'Fraction of clip duration. First 0, last 1, strictly increasing.' },
  zoom: { type: 'number', minimum: 1, maximum: 10 },
  x: { ...fraction, description: 'Normalized focal point. Defaults to center.' }, y: fraction,
}, ['at', 'zoom']);
const clip = fields({
  path, color: { ...color, description: 'Solid background instead of path. Supply duration.' },
  start: { ...seconds, description: 'Seconds into source video. Default 0.' },
  duration: { ...duration, description: 'Source seconds before speed change. Required for stills and colors.' },
  motion: choice('still', 'push_in', 'pull_out'),
  camera: { ...list(cameraPoint), minItems: 2, description: 'Smooth camera keyframes instead of motion for videos and stills.' },
  fit: choice('contain', 'cover'), cropX: fraction, cropY: fraction, cropPath,
  speed: { ...duration, description: 'Video playback multiplier. Audio follows at constant pitch.' },
  volume: { ...seconds, description: 'Original gain, 0 mutes.' },
  grade: choice('neutral', 'mono', 'warm', 'cool', 'vivid'),
  transition: { ...transition, description: 'Override incoming transition at this join.' }, transitionDuration,
});
const cue = fields({ start: seconds, end: duration, text }, ['text', 'start', 'end']);
const title = fields({
  ...cue.properties, position: choice('top', 'center', 'bottom'),
  effect: choice('rise', 'slide', 'pop', 'fade', 'none'),
  x: fraction, y: fraction, align: choice('left', 'center', 'right'),
  color, boxColor: color, shadow: flag, size: { type: 'integer', minimum: 1, description: 'Output pixels.' },
}, cue.required);
const overlay = fields({
  path, start: seconds, end: duration, sourceStart: seconds, opacity: fraction, fade: seconds,
  x: { ...fraction, description: 'Horizontal alignment inside free space: 0 left, 1 right.' },
  y: { ...fraction, description: 'Vertical alignment inside free space: 0 top, 1 bottom.' },
  width: { ...fraction, exclusiveMinimum: 0, description: 'Fraction of frame width. No audio.' },
  entrance: choice('none', 'rise', 'slide'),
}, ['path', 'start', 'end', 'width']);
const track = fields({
  path, role: choice('voice', 'music', 'effect'), sourceStart: seconds, start: seconds, duration, loop: flag,
  volume: seconds, fadeIn: seconds, fadeOut: seconds,
}, ['path']);
const subtitle = fields({ ...cue.properties, words: list(cue) }, cue.required);
const subtitles = {
  captions: { type: 'array', items: subtitle, description: 'Timed text in seconds, or supply subtitlePath.' },
  subtitlePath: { ...path, description: 'UTF-8 SRT in workspace.' },
};
export const editSchema = fields({
  ...motionFields,
  clips: list(clip), titles: { type: 'array', items: title },
  overlays: { type: 'array', items: overlay, description: 'B-roll, logos and picture-in-picture on final timeline.' },
  audioTracks: { type: 'array', items: track, description: 'Mix music, effects and narration on final timeline.' },
  duckMusic: { ...flag, description: 'Automatically lower music under original sound and voice.' },
  ...subtitles, captionStyle: choice('panel', 'outline', 'karaoke'), captionColor: color,
  transition, transitionDuration, width: size, height: size, fps: { type: 'integer', minimum: 1 },
  exportOtio: { ...flag, description: 'Requires saveProject=true. Include timeline.otio with original video cuts only. Use hard cuts, normal speed and frame-aligned trims. Check interchangeWarnings for omitted effects and sound.' },
  saveProject: { ...flag, description: 'Create a new edit folder with MP4, reusable project.json and captions.srt when captions exist.' },
  output: { type: 'string', pattern: '^[^/\\\\:]+\\.[mM][pP]4$', description: 'New filename under .trylo/out/media. Omit for unique name.' },
}, ['clips']);

export const VIDEO_TOOLS = [
  storyboardTool, reframeTool, beatsTool, revisionTool(editSchema),
  {
    name: 'video_inspect',
    description: '分析视频、场景切换与静音粗剪。Read local video timing and audio. Set analyze=true to find scene boundaries and suggest editable clips excluding quiet gaps. Loudness is not speech recognition. Review frames before deciding what to keep.',
    inputSchema: fields({
      path, analyze: { type: 'boolean' },
      silenceDb: { type: 'number', maximum: 0, description: 'Silence threshold in dB, default -35.' },
      minSilence: { ...duration, description: 'Minimum quiet gap in seconds, default 0.55.' },
      margin: { ...seconds, description: 'Seconds to keep around sound, default 0.12.' },
    }, ['path']),
  },
  {
    name: 'video_frames',
    description: '视频抽帧、分镜与成片检查。Return actual JPEG frames in requested order at seconds from the start. Defaults to four samples. Choose a few timestamps per call for visual review.',
    inputSchema: fields({ path, times: list(seconds) }, ['path']),
  },
  {
    name: 'video_transcribe',
    description: '离线语音识别与时间轴字幕。Transcribe local video or audio with an already cached faster-whisper model on CPU. No downloads. Times are absolute source seconds. Review names and errors before editing.',
    inputSchema: fields({
      path, start: seconds, duration,
      words: { ...flag, description: 'Include timed words in each caption for karaoke. Remove words if editing text manually.' },
      language: { type: 'string', pattern: '^(auto|[a-z]{2,3})$', description: 'auto, zh, en, etc.' },
      model: choice('tiny', 'base', 'small', 'medium', 'large-v3', 'large-v3-turbo'),
    }, ['path']),
  },
  {
    name: 'video_highlights',
    description: '按内容粗剪、关键词选段、时间预算与字幕重排。Select complete source captions by keywords and duration, or specify one-based cue numbers in the desired order. Check context and frames. Returns editable video_edit arguments without rendering.',
    inputSchema: fields({ path, ...subtitles, keywords: list(text), targetDuration: duration,
      select: list({ type: 'integer', minimum: 1 }), margin: seconds }, ['path']),
  },
  {
    name: 'video_plan',
    description: '预演时间线、检查剪点、graphics 动画与字幕。Validate the video_edit input and media without rendering. Returns exact clip offsets, joins, planned duration and retimed SRT. With exportOtio, check cut compatibility and return interchangeWarnings.',
    inputSchema: editSchema,
  },
  {
    name: 'video_edit',
    description: 'AI 剪辑、graphics 可编辑图形动画（路径、折线图、动态计数与文字）、关键帧运镜、变速、画中画、配音配乐、动效字幕和转场。Render H.264 MP4. Set saveProject and exportOtio for an OpenTimelineIO picture cut list. Clip times are in source seconds. Titles, overlays, captions and audioTracks use final seconds after overlaps. Defaults 1280x720, 30 fps, hard cuts. Check with video_review and video_frames.',
    inputSchema: editSchema,
  },
  {
    name: 'video_review',
    description: '成片质检。Decode a local video and flag black or frozen intervals, silence and peak audio level. Review suspected issues against intent. Static slides may be intentional.',
    inputSchema: fields({ path, minDuration: { ...duration, description: 'Shortest event in seconds, default 0.5.' } }, ['path']),
  },
];

// Validate the same subset of JSON Schema we publish, including every value
// interpolated into a filter. No filter expression or command comes from a caller.
export function validate(schema, value, key = 'arguments') {
  function invalid() { throw new Error(`video_invalid_input: ${key}`); }
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
    for (const name of schema.required) if (!Object.hasOwn(value, name)) throw new Error(`video_missing_input: ${key}.${name}`);
    for (const [name, item] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, name)) throw new Error(`video_unknown_field: ${key}.${name}`);
      validate(schema.properties[name], item, `${key}.${name}`);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < (schema.minItems ?? 0)) invalid();
    value.forEach((item, i) => validate(schema.items, item, `${key}[${i}]`));
  } else if (schema.type === 'number' || schema.type === 'integer') {
    if (!Number.isFinite(value) || (schema.type === 'integer' && !Number.isSafeInteger(value))
      || (schema.minimum !== undefined && value < schema.minimum)
      || (schema.maximum !== undefined && value > schema.maximum)
      || (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum)
      || (schema.multipleOf && value % schema.multipleOf)) invalid();
  } else if (typeof value !== schema.type || (schema.enum && !schema.enum.includes(value))
    || (schema.pattern && !new RegExp(schema.pattern).test(value))
    || (typeof value === 'string' && (value.includes('\0') || value.trim().length < (schema.minLength ?? 0)))) invalid();
}
