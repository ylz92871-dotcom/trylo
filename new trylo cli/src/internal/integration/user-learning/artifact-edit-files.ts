import { closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { MAX_EDIT_BYTES } from "../../learning/domains/user/artifact-edit.js";

/** Read only a small UTF-8 artifact inside the actual workspace. */
export function readEditArtifact(root: string, relative: string): string | undefined {
  try {
    const canonicalRoot = realpathSync(root);
    const canonicalFile = realpathSync(path.resolve(canonicalRoot, relative));
    const inside = path.relative(canonicalRoot, canonicalFile);
    if (!inside || inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) return undefined;

    const fd = openSync(canonicalFile, "r");
    try {
      const first = fstatSync(fd);
      if (!first.isFile() || first.size > MAX_EDIT_BYTES) return undefined;
      const bytes = Buffer.alloc(first.size);
      const count = readSync(fd, bytes);
      const last = fstatSync(fd);
      if (count !== first.size || first.size !== last.size || first.mtimeMs !== last.mtimeMs) return undefined;

      const content = bytes.toString("utf8");
      return bytes.equals(Buffer.from(content)) && !content.includes("\0") ? content : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    // Missing, unreadable or racing files cannot be tied to a specific version.
    return undefined;
  }
}
