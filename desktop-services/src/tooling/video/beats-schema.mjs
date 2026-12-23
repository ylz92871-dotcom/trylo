export const beatsTool = {
  name: 'video_beats',
  description: '音乐卡点、节拍、BPM 和声音瞬态。Find real audio attacks in local audio or video. Times are absolute source seconds. Frame numbers start at 0 at the scan start. Use beats for cuts, transients for accents. BPM is a 50–240 estimate and confidence measures regularity. Unclear rhythm returns no beats.',
  inputSchema: {
    type: 'object', required: ['path'], additionalProperties: false,
    properties: {
      path: { type: 'string', minLength: 1, description: 'Local workspace-relative audio or video.' },
      start: { type: 'number', minimum: 0, description: 'Start in source seconds. Default 0.' },
      duration: { type: 'number', exclusiveMinimum: 0, description: 'Seconds to scan. Use a range for long or tempo-changing tracks.' },
      fps: { type: 'integer', minimum: 1, description: 'Editing frame rate for cue placement. Default 30.' },
    },
  },
};
