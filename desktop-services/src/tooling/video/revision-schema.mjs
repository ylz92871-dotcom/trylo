// Partial updates cannot change paths. New media enters only through the
// explicit sequence path shared with the host permission classifier.
export const projectFields = ['width', 'height', 'fps', 'transition', 'transitionDuration',
  'duckMusic', 'captionStyle', 'captionColor'];
export const layerFields = ['clips', 'titles', 'captions', 'graphics', 'overlays', 'audioTracks'];

const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const list = items => ({ type: 'array', items, minItems: 1 });
const positiveIndex = { type: 'integer', minimum: 1 };
const projectPath = { type: 'string', pattern: '\\.[jJ][sS][oO][nN]$', description: 'Workspace-relative edit project JSON.' };

function patch(properties, required = []) {
  const optional = Object.keys(properties).filter(field => !required.includes(field));
  return { set: object(properties), unset: list({ type: 'string', enum: optional }) };
}

export function revisionTool(editSchema) {
  const fields = editSchema.properties;
  const project = Object.fromEntries(projectFields.map(name => [name, fields[name]]));
  const changes = { project: object(patch(project)) };
  const sequence = list(object({
    index: { ...positiveIndex, description: 'Original clip number, one-based. May repeat.' },
    path: fields.clips.items.properties.path,
    from: { type: 'number', minimum: 0 },
    to: { type: 'number', exclusiveMinimum: 0 },
  }));
  const index = { ...positiveIndex, description: 'One-based position in the saved array.' };
  for (const target of layerFields) {
    const { properties, required } = fields[target].items;
    const { path, ...editable } = properties;
    changes[target] = list(object({ index, ...patch(editable, required) }, ['index']));
  }

  return {
    name: 'video_revision',
    description: '无损剪辑、重排、插入素材、版本比较与区间预览。Use sequence to trim, split, repeat, reorder or insert clips. Read a saved project and optionally update existing items by one-based index, e.g. changes: {titles:[{index:2,set:{text:"New"}}]}. Use unset to remove optional fields. Changing caption text drops old word timing unless replaced. Returns a timeline diff, edit for video_edit under a fresh name, and undo for video_revision. Only preview requests render JPEG samples. The original project stays unchanged.',
    inputSchema: object({
      path: projectPath,
      comparePath: { ...projectPath, description: 'Optional older project to compare against. Defaults to path.' },
      ranges: {
        ...list(object({
          start: { type: 'number', minimum: 0 }, duration: { type: 'number', exclusiveMinimum: 0 },
        }, ['start', 'duration'])),
        description: '播放器剪辑单。Select ranges in saved final timeline seconds instead of sequence. Round both endpoints to the nearest frame. May cross cuts, repeat or reorder. Hard cuts replace transitions with incoming footage during overlaps. Keep music anchored and move other layers with the picture. Apply changes by new clip index.',
      },
      sequence: {
        ...sequence,
        description: 'Replace the timeline with these hard cuts. Each item takes either index (original clip playback seconds) or path (new local source seconds), optional [from,to), default entire clip. Keep music anchored, move other layers with the picture. Transition overlaps belong to the incoming clip. Apply changes by new index after sequencing. Adjust speed, fps or transitions separately.',
      },
      changes: object(changes),
      preview: {
        ...object({
          start: { type: 'number', minimum: 0 }, end: { type: 'number', exclusiveMinimum: 0 },
          count: { ...positiveIndex, description: 'Distinct samples. Default up to 3. Choose a few per call.' },
        }, ['start', 'end']),
        description: 'Sample composed frames in final seconds [start,end). Returns JPEGs with exact timestamps, without audio.',
      },
    }, ['path']),
  };
}
