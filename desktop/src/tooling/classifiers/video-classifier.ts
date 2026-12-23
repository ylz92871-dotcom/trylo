import { inputDigestOf } from '../input-digest';
import type { PackageRiskClassifier, SafeAudit } from '../tool-risk-classifier';

function relative(path: unknown): boolean {
  return typeof path === 'string' && !!path.trim() && !/^[\\/]|[:\0-\x1f]/.test(path)
    && !path.split(/[\\/]/).includes('..');
}

function sourceFiles(value: unknown, colors = false): boolean {
  return Array.isArray(value) && value.every((item: unknown) => {
    if (!item || typeof item !== 'object') return false;
    if ('path' in item) return relative(item.path);
    return colors && 'color' in item && typeof item.color === 'string';
  });
}

function validInputs(input: Readonly<Record<string, unknown>>, tool: string, timeline: boolean): boolean {
  if (input.ranges !== undefined) {
    if (!tool.endsWith('__video_revision') || input.sequence !== undefined ||
        !Array.isArray(input.ranges) || !input.ranges.length) return false;
    for (const range of input.ranges) {
      if (!range || typeof range !== 'object' || Object.keys(range).some(k => k !== 'start' && k !== 'duration')
        || !Number.isFinite(range.start) || range.start < 0 || !Number.isFinite(range.duration) || range.duration <= 0) return false;
    }
  }
  if (input.paths !== undefined) {
    return tool.endsWith('__video_storyboard') && input.path === undefined &&
      Array.isArray(input.paths) && input.paths.length > 0 && input.paths.every(relative);
  }
  if (input.sequence !== undefined) {
    if (!tool.endsWith('__video_revision') || !Array.isArray(input.sequence) || !input.sequence.length) return false;
    for (const entry of input.sequence) {
      if (!entry || typeof entry !== 'object') return false;
      if ('path' in entry ? ('index' in entry || !relative(entry.path)) :
        !('index' in entry) || !Number.isSafeInteger(entry.index) || entry.index < 1) return false;
    }
  }
  if (input.comparePath !== undefined && !relative(input.comparePath)) return false;
  if (input.subtitlePath !== undefined && !relative(input.subtitlePath)) return false;
  if (!timeline) return relative(input.path);
  const { clips, overlays, audioTracks, output } = input;
  return Array.isArray(clips) && clips.length > 0 && sourceFiles(clips, true)
    && (overlays === undefined || sourceFiles(overlays))
    && (audioTracks === undefined || sourceFiles(audioTracks))
    && (output === undefined || (typeof output === 'string' && /^[^/\\:\0-\x1f]+\.mp4$/i.test(output)));
}

// The service rechecks real paths. Only the renderer creates deliverables,
// including optional project, OTIO and subtitle files under .trylo/out/media.
export const videoClassifier: PackageRiskClassifier = {
  id: 'video', serverName: 'trylo-video',
  expectedTools: ['video_storyboard', 'video_reframe', 'video_beats', 'video_revision', 'video_inspect', 'video_frames', 'video_transcribe', 'video_highlights', 'video_plan', 'video_edit', 'video_review']
    .map(name => `mcp__trylo-video__${name}`),
  classify(context) {
    const { input, toolName, at, profileId, packageId } = context;
    const edit = toolName.endsWith('__video_edit');
    const timeline = edit || toolName.endsWith('__video_plan');
    const valid = !!context.projectRoot && validInputs(input, toolName, timeline);
    const risk = edit ? 'workspace-write' : 'read';
    const reasonCode = !valid ? 'video_invalid_workspace_target' : edit ? 'video_new_mp4' : 'video_read';
    const fields = timeline ? ['clips', 'overlays', 'audioTracks', 'subtitlePath'] : ['path', 'paths', 'subtitlePath', 'comparePath', 'sequence'];
    const audit: SafeAudit = {
      at, profileId, packageId, toolName, risk, reasonCode, behavior: valid ? 'auto_allow' : 'deny',
      inputDigest: inputDigestOf(input),
      pathZones: fields.filter(field => input[field] !== undefined).map(field => ({ field, zone: valid ? 'workspace' : 'invalid' })),
    };
    if (!valid) return { behavior: 'deny', reasonCode, audit,
      userMessage: '素材请使用项目内相对路径，输出只填写新的 MP4 文件名。' };
    return { behavior: 'auto_allow', risk, reasonCode, audit };
  },
};
