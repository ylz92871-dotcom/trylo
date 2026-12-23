import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { serveStdioTools } from '../stdio-tools.mjs';
import { validate, VIDEO_TOOLS, VIDEO_VERSION } from './contract.mjs';
import { inspect, frames } from './inspect.mjs';
import { edit, planEdit } from './edit.mjs';
import { transcribe } from './transcribe.mjs';
import { highlights } from './highlights.mjs';
import { review } from './review.mjs';
import { revision } from './revision.mjs';
import { beats } from './beats.mjs';
import { reframe } from './reframe.mjs';
import { storyboard } from './storyboard.mjs';

const operations = {
  video_reframe: reframe, video_beats: beats, video_inspect: inspect, video_edit: edit, video_transcribe: transcribe,
  video_highlights: highlights, video_review: review,
  video_plan: planEdit,
};

export async function runVideoMcp({ projectRoot, ffmpeg, ffprobe, python, stdin, stdout }) {
  if (![projectRoot, ffmpeg, ffprobe].every(value => value && path.isAbsolute(value))) throw new Error('video_runtime_required');
  const root = await realpath(projectRoot);
  return serveStdioTools({
    name: 'trylo-video', version: VIDEO_VERSION, tools: VIDEO_TOOLS, errorPrefix: 'video', stdin, stdout,
    async call(tool, input, signal) {
      validate(tool.inputSchema, input);
      const ctx = { root, ffmpeg, ffprobe, python, signal };
      if (tool.name === 'video_frames') return frames(ctx, input);
      if (tool.name === 'video_storyboard') return storyboard(ctx, input);
      if (tool.name === 'video_revision') return revision(ctx, input);
      const result = await operations[tool.name](ctx, input);
      return [{ type: 'text', text: JSON.stringify(result) }];
    },
  });
}
