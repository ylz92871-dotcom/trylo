const fraction = { type: 'number', minimum: 0, maximum: 1 };
const size = { type: 'integer', minimum: 2, multipleOf: 2 };
const xy = { x: fraction, y: fraction };

export const cropPath = {
  type: 'array', minItems: 2,
  description: 'Dynamic cover crop replacing cropX and cropY. Ordered at=0..1 across first to last frame. x,y are offsets in available crop travel. Linear interpolation, cut jumps at the destination.',
  items: {
    type: 'object', additionalProperties: false, required: ['at', 'x', 'y'],
    properties: { at: fraction, ...xy, cut: { type: 'boolean' } },
  },
};

export const reframeTool = {
  name: 'video_reframe',
  description: '自动重构图、横转竖与主体跟随。Analyze local motion and visual contrast per shot. Returns editable video_edit arguments with a dynamic cover crop, source-time evidence and review flags. Defaults to 720×1280 at 30 fps. Use focus to lock a source position manually. Review cuts and low-confidence shots before export.',
  inputSchema: {
    type: 'object', required: ['path'], additionalProperties: false,
    properties: {
      path: { type: 'string', minLength: 1, description: 'Workspace-relative source video.' },
      start: { type: 'number', minimum: 0 }, duration: { type: 'number', exclusiveMinimum: 0 },
      width: size, height: size, fps: { type: 'integer', minimum: 1 },
      tracking: { type: 'string', enum: ['slow', 'normal', 'fast'], description: 'Slow favors stable framing, fast follows quick action.' },
      focus: { type: 'object', required: ['x', 'y'], additionalProperties: false, properties: xy,
        description: 'Optional fixed source focus in display fractions instead of automatic tracking.' },
    },
  },
};
