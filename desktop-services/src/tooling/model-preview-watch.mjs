import fs from 'node:fs';
import path from 'node:path';

const RESOURCES = new Set(['.glb', '.gltf', '.obj', '.stl', '.3mf', '.step', '.stp', '.iges', '.igs', '.brep', '.brp', '.mtl', '.bin', '.png', '.jpg', '.jpeg', '.webp']);
function relevant(filename) {
  const parts = String(filename ?? '').replaceAll('\\', '/').split('/').filter(Boolean);
  if (!parts.length || !RESOURCES.has(path.extname(parts.at(-1)).toLowerCase())) return false;
  if (parts.some(part => ['node_modules', 'target', '.git', '.cache'].includes(part.toLowerCase()))) return false;
  return parts.every((part, index) => !part.startsWith('.') || part === '.trylo' && parts[index + 1] === 'out');
}

/** One recursive watcher and one in-flight refresh per project. */
export function createModelPreviewWatch({ changed, watch = fs.watch, schedule = (callback, delay) => setTimeout(callback, delay), cancel = clearTimeout } = {}) {
  const projects = new Map();
  async function notify(sessions, generation, error, files) {
    await Promise.allSettled(sessions.map(async session => changed(session, generation, error, files)));
  }
  function release(root, project) {
    projects.delete(root);
    if (project.timer !== undefined) cancel(project.timer);
    project.files.clear();
    project.watcher.close();
  }
  function queue(root, project) {
    if (projects.get(root) !== project || project.running || project.timer !== undefined || !project.files.size) return;
    project.timer = schedule(async () => {
      if (projects.get(root) !== project) return;
      project.timer = undefined;
      project.running = true;
      const files = [...project.files];
      project.files.clear();
      try { await notify([...project.sessions.values()], ++project.generation, undefined, files); }
      finally {
        project.running = false;
        queue(root, project);
      }
    }, 120);
    project.timer?.unref?.();
  }
  return {
    open(session) {
      const root = session.projectRoot;
      let project = projects.get(root);
      if (!project) {
        project = { sessions: new Map(), files: new Set(), generation: 0, timer: undefined, running: false };
        project.watcher = watch(root, { recursive: true }, (_event, filename) => {
          if (projects.get(root) !== project || !relevant(filename)) return;
          project.files.add(String(filename));
          // Keep the first deadline so sustained writes still refresh the model.
          queue(root, project);
        });
        project.watcher.on?.('error', error => {
          if (projects.get(root) !== project) return;
          const affected = [...project.sessions.values()];
          release(root, project);
          void notify(affected, ++project.generation, error, []);
        });
        project.watcher.unref?.();
        projects.set(root, project);
      }
      project.sessions.set(session.scope, session);
    },
    close(session) {
      const root = session.projectRoot;
      const project = projects.get(root);
      if (!project) return;
      project.sessions.delete(session.scope);
      if (!project.sessions.size) release(root, project);
    },
    dispose() {
      for (const [root, project] of projects) release(root, project);
    },
  };
}
