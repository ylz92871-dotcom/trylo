import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { validate, editSchema } from './contract.mjs';
import { layerFields, projectFields } from './revision-schema.mjs';
import { recut } from './revision-sequence.mjs';
import { previewFrames } from './revision-preview.mjs';
import { mediaFile } from './runtime.mjs';
import { describePlan, timeline } from './timeline.mjs';

async function loadProject(ctx, requested) {
  const file = await mediaFile(ctx.root, requested);
  if (!/\.json$/i.test(file)) throw new Error('video_project_json_required');
  const bytes = await readFile(file, { signal: ctx.signal });
  let project;
  try {
    project = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    throw new Error(`video_invalid_project_json: ${requested}`, { cause: error });
  }
  validate(editSchema, project, requested);

  // The planner resolves every nested media path against the workspace and
  // imports external SRT cues. Re-export embeds those cues under a fresh name.
  const plan = await timeline(ctx, project);
  // An earlier export format must not constrain a new speed or transition.
  const { output, exportOtio, subtitlePath, ...input } = project;
  return { edit: { ...input, captions: plan.captions, saveProject: true }, plan };
}

function applyPatch(original, { set = {}, unset = [] }, target) {
  if (!Object.keys(set).length && !unset.length) throw new Error(`video_empty_change: ${target}`);
  const item = { ...original, ...set };
  for (const field of unset) {
    if (Object.hasOwn(set, field)) throw new Error(`video_change_conflict: ${target}.${field}`);
    delete item[field];
  }
  // Word timing is only meaningful for the exact original text.
  if (target === 'captions' && item.text !== original.text && !set.words) delete item.words;
  return item;
}

async function update(ctx, source, changes) {
  let edit = structuredClone(source.edit);
  if (changes.project) edit = applyPatch(edit, changes.project, 'project');
  for (const target of layerFields) {
    for (const patch of changes[target] ?? []) {
      const item = edit[target]?.[patch.index - 1];
      if (!item) throw new Error(`video_index_out_of_range: ${target}[${patch.index}]`);
      edit[target][patch.index - 1] = applyPatch(item, patch, target);
    }
  }
  validate(editSchema, edit, 'edit');
  return { edit, plan: await timeline(ctx, edit) };
}

function range({ edit, plan }, target, index) {
  const item = edit[target]?.[index];
  if (!item) return null;
  if (target === 'clips') {
    const { offset, count } = plan.clips[index];
    return { start: offset / plan.fps, end: (offset + count) / plan.fps };
  }
  if (target === 'audioTracks') {
    const { start, duration } = plan.tracks[index];
    return { start, end: start + duration };
  }
  return { start: item.start, end: item.end };
}

function changedFields(before = {}, after = {}, keys = new Set([...Object.keys(before), ...Object.keys(after)])) {
  const result = {};
  for (const key of keys) {
    if (!isDeepStrictEqual(before[key], after[key])) {
      result[key] = { before: before[key] ?? null, after: after[key] ?? null };
    }
  }
  return result;
}

// Saved arrays use position as identity. Report downstream timing shifts even
// when the corresponding source clip and its local settings are unchanged.
function compare(previous, current) {
  const changes = [];
  const fields = changedFields(previous.edit, current.edit, projectFields);
  if (Object.keys(fields).length) changes.push({ target: 'project', fields });

  for (const target of layerFields) {
    const left = previous.edit[target] ?? [], right = current.edit[target] ?? [];
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      const before = range(previous, target, i), after = range(current, target, i);
      const fields = changedFields(left[i], right[i]);
      if (Object.keys(fields).length || !isDeepStrictEqual(before, after)) {
        changes.push({ target, index: i + 1, before, after, fields });
      }
    }
  }
  const duration = plan => plan.frames / plan.fps;
  return { beforeDuration: duration(previous.plan), afterDuration: duration(current.plan), changes };
}

export async function revision(ctx, input) {
  const { path, comparePath = path, ranges, changes, preview } = input;
  if (ranges && input.sequence) throw new Error('video_sequence_ranges_conflict: choose ranges or sequence');
  const source = await loadProject(ctx, path);
  const previous = comparePath === path ? source : await loadProject(ctx, comparePath);
  const recutProject = ranges || input.sequence ? await recut(ctx, source, input) : undefined;
  const base = recutProject ?? source;
  const current = changes ? await update(ctx, base, changes) : base;
  const result = {
    path, comparePath, diff: compare(previous, current), plan: describePlan(current.plan),
    ...(recutProject ? { sequence: recutProject.sequence } : {}),
    edit: current.edit, undo: { path: comparePath },
  };

  let images = [];
  if (preview) {
    const { times, frames } = await previewFrames(ctx, current.plan, preview);
    result.preview = { start: preview.start, end: preview.end, times };
    images = frames;
  }
  ctx.signal?.throwIfAborted();
  return [{ type: 'text', text: JSON.stringify(result) }, ...images];
}
