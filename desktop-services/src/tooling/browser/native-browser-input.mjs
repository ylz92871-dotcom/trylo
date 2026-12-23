import fs from 'node:fs/promises';
import path from 'node:path';

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

async function realDestination(file) {
  try { return await fs.realpath(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = path.dirname(file);
    if (parent === file) throw error;
    const existing = await fs.lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (existing) throw new Error('浏览器文件路径链接不可用');
    return path.join(await realDestination(parent), path.basename(file));
  }
}

// Recheck paths in the process with filesystem access before the browser or
// MCP child opens them. The Desktop classifier only has lexical information.
export async function nativeBrowserFiles(projectRoot, files, write = false) {
  if (!Array.isArray(files) || files.some(file => typeof file !== 'string' || !file
    || /[\x00-\x1f\x7f]/.test(file) || /^[\\/]{2}/.test(file) || /^[a-z]:(?![\\/])/i.test(file)
    || file.replace(/^[a-z]:/i, '').includes(':')
    || file.split(/[\\/]/).some(part => part.trimEnd() === '..'
      || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part.trimEnd())))) {
    throw new Error('浏览器文件路径无效');
  }
  if (!files.length) return [];
  const root = await fs.realpath(projectRoot);
  return Promise.all(files.map(async file => {
    const absolute = path.resolve(projectRoot, file);
    if (!inside(projectRoot, absolute)) throw new Error('浏览器文件必须位于当前工作区');
    const resolved = write ? await realDestination(absolute) : await fs.realpath(absolute);
    if (!inside(root, resolved)) throw new Error('浏览器文件必须位于当前工作区');
    return resolved;
  }));
}

// MCPs address the logical CSS page; Chromium input addresses the scaled
// display surface. The native view itself already maps the user's OS input.
export function nativeDisplayInput(message, viewport) {
  const scale = viewport?.mode === 'fixed' ? viewport.scale : 1;
  if (scale === 1 || !message.method.startsWith('Input.')) return message;
  const params = { ...message.params };
  const position = value => Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, ['x', 'y', 'radiusX', 'radiusY'].includes(key) && Number.isFinite(item) ? item * scale : item]));
  if (['Input.dispatchMouseEvent', 'Input.synthesizeTapGesture', 'Input.synthesizePinchGesture', 'Input.synthesizeScrollGesture'].includes(message.method)) {
    Object.assign(params, position(params));
    if (message.method === 'Input.synthesizeScrollGesture') for (const key of ['xDistance', 'yDistance', 'xOverscroll', 'yOverscroll', 'speed']) if (Number.isFinite(params[key])) params[key] *= scale;
  } else if (message.method === 'Input.dispatchTouchEvent' && Array.isArray(params.touchPoints)) params.touchPoints = params.touchPoints.map(position);
  else return message;
  return { ...message, params };
}
