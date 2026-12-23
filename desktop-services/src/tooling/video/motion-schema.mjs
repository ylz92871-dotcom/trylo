// Video tools publish this same data-only schema for planning, editing and revisions.
const number = { type: 'number' };
const nonnegative = { ...number, minimum: 0 };
const positive = { ...number, exclusiveMinimum: 0 };
const fraction = { ...nonnegative, maximum: 1 };
const color = { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' };
const choice = (...values) => ({ type: 'string', enum: values });
const object = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const list = (items, minItems) => ({ type: 'array', items, minItems });

const point = object({ x: number, y: number }, ['x', 'y']);
const handles = { c1: point, c2: point };
const transform = {
  x: number, y: number, scale: nonnegative, rotation: number, opacity: fraction,
  progress: fraction, value: number,
};
const keyframe = object({
  at: { ...fraction, description: 'Fraction of the layer lifespan, never seconds. Example 0, 0.2, 0.84, 1. Strictly increasing. Unspecified values hold.' },
  ...transform, ...handles,
  ease: { ...choice('linear', 'smooth', 'inCubic', 'outCubic', 'spring', 'hold'),
    description: 'Easing into this keyframe, default smooth. Optional pair c1,c2 bends travel to x,y.' },
}, ['at']);

const layer = object({
  type: choice('text', 'counter', 'rect', 'ellipse', 'path', 'lineChart'),
  start: nonnegative, end: positive, color,
  ...transform,
  keyframes: list(keyframe, 1),
  width: { ...positive, description: 'Box width as fraction of frame, or wrapping width for text and counters.' },
  height: { ...positive, description: 'Frame fraction for shapes and charts only. Omit for text and counters.' },
  radius: { ...nonnegative, description: 'Rect corner radius in pixels. For ellipse use width and height in frame fractions.' },
  text: { type: 'string', minLength: 1 }, size: positive, align: choice('left', 'center', 'right'),
  bold: { type: 'boolean' }, prefix: { type: 'string' }, suffix: { type: 'string' },
  decimals: { type: 'integer', minimum: 0, maximum: 100, description: 'Counter decimal places, default 0.' },
  points: { ...list(object({ ...point.properties, ...handles }, ['x', 'y']), 2),
    description: 'First point only x,y. On later points supply both c1 and c2 for cubic Bézier segments. All coordinates are local box fractions.' },
  series: { ...list(object({ values: list(number, 2), color }, ['values']), 1),
    description: 'lineChart series on a common y scale. Supply equal-length values, optional min and max.' },
  min: number, max: number, strokeWidth: positive, markerRadius: nonnegative,
}, ['type', 'start', 'end']);

export const motionFields = {
  graphics: { type: 'array', items: layer,
    description: 'Back-to-front layers above overlays, below titles and captions. Use final [start,end) seconds. Anchor x,y (center default) and width,height are frame fractions. Rotation is clockwise degrees. Text/size, rect/radius, counter/value, path/points and lineChart/series use pixels for fonts, radii and strokeWidth. Animate progress 0→1 to draw a path or chart. Keyframes can change x,y,scale,rotation,opacity,progress,value.' },
};
