import { realpath, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { checkImageBytes } from "../media/image-guard.js";
import { MAX_IMAGE_BYTES } from "../../ports/media.js";
import { MediaFailure } from "./http.js";

const frame = { type: "string", minLength: 1, description: "Workspace-relative PNG/JPEG to send to Seedance. Only use images authorized by the user." };
const ratios = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "adaptive"];
export const planProperties = {
  ratio: { type: "string", enum: ratios },
  generate_audio: { type: "boolean", description: "Generate a synchronized soundtrack with the video." },
  first_frame: frame,
  last_frame: { ...frame, description: "Optional end frame, requires first_frame." },
  reference_images: { type: "array", minItems: 1, maxItems: 9, items: frame,
    description: "Use instead of first/last frames. Refer to the numbered images in the prompt, in input order." },
};

async function uploadImage(root: string, name: unknown, role: string, signal: AbortSignal) {
  if (typeof name !== "string" || !name || /^[\\/]|[:\x00-\x1f]/.test(name) || name.split(/[\\/]/).includes("..")) {
    throw new MediaFailure("invalid_plan_frame_path");
  }
  const file = await realpath(path.resolve(root, name));
  const relative = path.relative(root, file);
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) {
    throw new MediaFailure("plan_frame_outside_workspace");
  }
  const meta = await stat(file);
  if (!meta.isFile() || meta.size > MAX_IMAGE_BYTES) throw new MediaFailure("invalid_plan_frame_file");
  const bytes = await readFile(file, { signal });
  const image = checkImageBytes({ bytes });
  if (!image.ok || !["image/png", "image/jpeg"].includes(image.attachment.mediaType)) throw new MediaFailure("invalid_plan_frame_image");
  return { type: "image_url", role, image_url: { url: `data:${image.attachment.mediaType};base64,${bytes.toString("base64")}` } };
}

/** Prepare the payload while the operation is still known to be local. No
 * image bytes or URLs are written into the job receipt or returned to the model. */
export async function planOptions(root: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal) {
  const { ratio, generate_audio: audio, first_frame: first, last_frame: last, reference_images: refs } = args;
  if (ratio !== undefined && (typeof ratio !== "string" || !ratios.includes(ratio))
    || audio !== undefined && typeof audio !== "boolean"
    || last !== undefined && first === undefined
    || refs !== undefined && (first !== undefined || !Array.isArray(refs) || !refs.length || refs.length > 9)) {
    throw new MediaFailure("invalid_plan_video_options");
  }
  const images = [];
  if (first !== undefined) images.push(await uploadImage(root, first, "first_frame", signal));
  if (last !== undefined) images.push(await uploadImage(root, last, "last_frame", signal));
  if (Array.isArray(refs)) for (const ref of refs) images.push(await uploadImage(root, ref, "reference_image", signal));
  return { images, options: { ...(ratio === undefined ? {} : { ratio }), ...(audio === undefined ? {} : { generate_audio: audio }) } };
}
