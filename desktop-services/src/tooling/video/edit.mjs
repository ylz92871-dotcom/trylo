import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { toSrt } from './captions.mjs';
import { interchange } from './interchange.mjs';
import { probe } from './inspect.mjs';
import { run } from './runtime.mjs';
import { describePlan, timeline, renderArgs } from './timeline.mjs';

export async function workspaceDirectory(root, ...segments) {
  let dir = root;
  for (const segment of ['.trylo', ...segments]) {
    dir = path.join(dir, segment);
    try { await mkdir(dir); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!(await lstat(dir)).isDirectory() || path.relative(dir, await realpath(dir))) {
      throw new Error('video_unsafe_output_directory');
    }
  }
  return dir;
}

async function prepareEdit(ctx, input, name) {
  if (input.exportOtio && !input.saveProject) throw new Error('video_otio_save_project_required');
  const plan = await timeline(ctx, input);
  const folder = input.saveProject ? name.slice(0, -4) + '.edit' : undefined;
  const otio = input.exportOtio ? interchange(plan, folder) : undefined;
  return { plan, folder, otio };
}

export async function planEdit(ctx, input) {
  // A folder name fixes the depth for relative OTIO URLs. Planning never
  // allocates the actual output name or creates a project directory.
  const { plan, otio } = await prepareEdit(ctx, input, input.output ?? 'preview.mp4');
  return { ...describePlan(plan), ...(otio ? { interchangeWarnings: otio.warnings } : {}) };
}

export async function edit(ctx, input) {
  const name = input.output ?? `${randomUUID()}.mp4`;
  if (/[<>|"?*\x00-\x1f]/.test(name) || /^(con|prn|aux|nul|com\d|lpt\d)\./i.test(name)) {
    throw new Error('video_invalid_filename');
  }
  const { plan, folder, otio } = await prepareEdit(ctx, input, name);
  const dir = await workspaceDirectory(ctx.root, 'out', 'media');
  const target = path.join(dir, folder ?? name);
  if (await lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  })) throw new Error('video_output_exists_choose_new_name');
  const scratch = await workspaceDirectory(ctx.root, 'tmp');
  const cwd = await mkdtemp(path.join(scratch, 'video-'));
  try {
    const args = await renderArgs(plan, cwd, ctx.signal);
    await run(ctx.ffmpeg, args, { ...ctx, cwd });
    const rendered = path.join(cwd, 'render.mp4');
    const info = await probe(ctx, rendered);
    if (info.width !== plan.width || info.height !== plan.height || info.frames !== plan.frames
      || Boolean(info.audio) !== plan.audio || info.video !== 'h264') {
      throw new Error(`video_output_mismatch: expected ${plan.width}x${plan.height} H.264, ${plan.frames} frames, audio=${plan.audio}. Got ${JSON.stringify(info)}`);
    }
    ctx.signal?.throwIfAborted();
    if (folder) {
      // Stage all related files together. A published project contains only
      // relative media references, never the resolved runtime or scratch paths.
      const staged = path.join(cwd, 'project');
      await mkdir(staged);
      const project = { ...input, output: name, captions: plan.captions, subtitlePath: undefined };
      await writeFile(path.join(staged, 'project.json'), JSON.stringify(project, null, 2) + '\n');
      if (otio) await writeFile(path.join(staged, 'timeline.otio'), JSON.stringify(otio.timeline, null, 2) + '\n');
      const base = `.trylo/out/media/${folder}`;
      if (plan.captions.length) await writeFile(path.join(staged, 'captions.srt'), toSrt(plan.captions));
      await rename(rendered, path.join(staged, name));
      ctx.signal?.throwIfAborted();
      await rename(staged, target);
      return { path: `${base}/${name}`, project: `${base}/project.json`,
        ...(otio ? { otio: `${base}/timeline.otio`, interchangeWarnings: otio.warnings } : {}),
        ...(plan.captions.length ? { subtitles: `${base}/captions.srt` } : {}), ...info };
    }
    // Same-volume atomic publication with exclusive creation, including two
    // concurrent edits that chose the same name. Never replace an existing file.
    await link(rendered, target);
    return { path: `.trylo/out/media/${name}`, ...info };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
