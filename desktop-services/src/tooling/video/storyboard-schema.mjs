const positive = { type: 'number', exclusiveMinimum: 0 };
const index = { type: 'integer', minimum: 1 };
const videoPath = { type: 'string', minLength: 1, description: 'Local workspace-relative video path.' };

export const storyboardTool = {
  name: 'video_storyboard',
  description: '读懂单条或多条视频、看图选镜、去重粗剪。Supply exactly one of path or paths. Scan real visual changes and return numbered JPEG contact sheets, source times and quality cues. For paths, S1, S2 etc identify sources in order, # numbers span all files, duplicateOf marks similar views. Inspect pictures for meaning, then pass select in story order. Send edit to video_plan. Check dialogue with video_transcribe as visual cuts may split speech.',
  inputSchema: {
    type: 'object', required: [], additionalProperties: false,
    properties: {
      path: videoPath,
      paths: { type: 'array', minItems: 1, items: videoPath, description: 'Use instead of path. Apply start, duration and interval to each video. Keep file order and scan settings fixed across pages and selections.' },
      start: { type: 'number', minimum: 0, description: 'Analyze from this source second. Default 0.' },
      duration: { ...positive, description: 'Seconds to scan. Defaults to the rest of the video.' },
      interval: { ...positive, description: 'Index long takes in roughly this many seconds per view. Default 8.' },
      page: { ...index, description: 'One-based page of shots to show. Defaults to 1.' },
      pageSize: { ...index, description: 'Shots per page. Default 12. Follow nextPage with the same scan parameters.' },
      images: { type: 'boolean', description: 'Include contact sheets. Default true. Use false for index or edit only.' },
      select: { type: 'array', minItems: 1, items: index, description: 'Shot numbers in playback order, across pages. Keep start, duration and interval unchanged.' },
      beatSync: {
        type: 'object', additionalProperties: false, required: ['times'],
        description: 'Optional music sync for visual cuts. Supply video_beats times mapped to output seconds in order. Retimes clips, including their sound. Keeps total frames. Does not add music or change source ranges.',
        properties: {
          times: { type: 'array', minItems: 1, items: { type: 'number', minimum: 0 } },
          maxSpeedChange: { type: 'number', minimum: 0, description: 'Max fractional change from normal playback speed, default 0.25. Unmatched cuts may remain.' },
        },
      },
      targetDuration: { ...positive, description: 'Output seconds at most. Trim explicit picks around previews or auto-pick distinct views across the scan, prioritizing source coverage. Without select or budget, suggest this page for path or one distinct view per available source for paths.' },
    },
  },
};
