import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

function inside(root, file) {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// Snapshot executable paths in the desktop host, before the MCP child starts
// in an untrusted workspace. Never search the child's current directory.
export async function findVideoRuntime(projectRoot, search = process.env.PATH ?? '') {
  const root = await realpath(projectRoot);
  const extension = process.platform === 'win32' ? '.exe' : '';
  const dirs = search.split(path.delimiter).map(dir => dir.replace(/^"|"$/g, '')).filter(path.isAbsolute);
  async function executable(name) {
    for (const dir of dirs) {
      const file = path.join(dir, name + extension);
      if (inside(root, file) || (name === 'python' && path.basename(dir).toLowerCase() === 'windowsapps')) continue;
      try {
        const resolved = await realpath(file);
        if (inside(root, resolved) || !(await stat(resolved)).isFile()) continue;
        await access(resolved, constants.X_OK);
        return resolved;
      } catch (error) {
        if (!['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM', 'ELOOP'].includes(error.code)) throw error;
      }
    }
  }
  const [ffmpeg, ffprobe, python] = await Promise.all([
    executable('ffmpeg'), executable('ffprobe'), executable(process.platform === 'win32' ? 'python' : 'python3'),
  ]);
  return ffmpeg && ffprobe ? { ffmpeg, ffprobe, python } : undefined;
}

export async function mediaFile(root, requested) {
  if (/^[\\/]|[:\0-\x1f]/.test(requested) || requested.split(/[\\/]/).includes('..')) {
    throw new Error('video_workspace_relative_path_required');
  }
  const absolute = path.resolve(root, requested);
  if (!inside(root, absolute)) throw new Error('video_outside_workspace');
  const file = await realpath(absolute);
  if (!inside(root, file)) throw new Error('video_outside_workspace');
  if (!(await stat(file)).isFile()) throw new Error('video_regular_file_required');
  return file;
}

// No playlists, nested URLs, concat scripts, or network protocols. Still images
// use pipe demuxers so filenames with numeric sequences stay single files.
export function inputArgs(file, fps = 25) {
  const ext = path.extname(file).toLowerCase();
  const still = ext === '.png' ? 'png_pipe' : ['.jpg', '.jpeg'].includes(ext) ? 'jpeg_pipe' : null;
  return [...(still ? ['-f', still, '-framerate', String(fps)] : []), '-protocol_whitelist', 'file', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts,flv,png_pipe,jpeg_pipe,wav,mp3,aac,ogg,flac,aiff', '-i', file];
}

export async function run(binary, args, { signal, cwd, onLine, stdin } = {}) {
  signal?.throwIfAborted();
  const child = spawn(binary, args, { cwd, windowsHide: true, stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  let inputError;
  if (stdin) {
    child.stdin.on('error', error => { inputError = error; });
    child.stdin.end(stdin);
  }
  const abort = () => child.kill();
  signal?.addEventListener('abort', abort, { once: true });
  const data = [];
  let tail = '', partial = '';
  child.stdout.on('data', chunk => data.push(chunk));
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    tail = (tail + chunk).slice(-2048);
    if (onLine) {
      const lines = (partial + chunk).split(/\r?\n/);
      partial = lines.pop();
      lines.forEach(onLine);
    }
  });
  try {
    // Wait for file handles to close before removing a cancelled render.
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    signal?.throwIfAborted();
    if (code !== 0) throw new Error(`video_process_failed: ${path.basename(binary)} (${code}) ${tail.trim()}`);
    if (inputError) throw inputError;
    if (partial) onLine?.(partial);
    return Buffer.concat(data);
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
