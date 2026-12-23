import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { sha256Hex } from "../../../src/internal/learning/control/hash.js";
import type { Design } from "./protocol.js";

export function roots(design: Design = "original") {
  if (resolve(".") !== resolve("../new trylo cli") || !existsSync("AGENTS.md")) throw new Error("run from new trylo cli");
  const job = design === "equal-rework" ? "central-astra-20261212" : "trylo-pro-10-20261212";
  const evidence = resolve("../_workspace/tasks", job), scratch = resolve("../_workspace/tmp", job);
  mkdirSync(evidence, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  return { evidence, scratch };
}

export function createRun(design: Design = "original") {
  const { evidence, scratch } = roots(design);
  const dir = mkdtempSync(join(evidence, "run-"));
  const workspace = join(scratch, basename(dir));
  mkdirSync(workspace);
  return { dir, workspace };
}

export function saveText(dir: string, file: string, text: string) {
  const path = join(dir, file);
  if (existsSync(path)) throw new Error("duplicate checkpoint " + file);
  writeFileSync(path + ".part", text, { flag: "wx", flush: true });
  renameSync(path + ".part", path);
  if (readFileSync(path, "utf8") !== text) throw new Error("evidence mismatch: " + file);
  return sha256Hex(text);
}

export function save(dir: string, name: string, value: unknown) {
  return saveText(dir, name + ".json", JSON.stringify(value, null, 2) + "\n");
}
