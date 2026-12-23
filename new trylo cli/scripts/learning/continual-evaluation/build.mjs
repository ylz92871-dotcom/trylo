// Run from the CLI root. Use the installed compiler and an isolated ESM build.
import { mkdirSync, existsSync, symlinkSync, writeFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { execPath } from "node:process";

if (resolve(".") !== resolve("../new trylo cli")) throw new Error("run from new trylo cli");
const tmp = "../_workspace/tmp/trylo-pro-10-20261212";
mkdirSync(tmp, { recursive: true });
if (!existsSync(tmp + "/package.json")) writeFileSync(tmp + "/package.json", '{"type":"module"}\n', { flag: "wx" });
const deps = tmp + "/node_modules";
if (!existsSync(deps)) symlinkSync(resolve("node_modules"), deps, "junction");
if (realpathSync(deps) !== realpathSync("node_modules")) throw new Error("unexpected dependency resolution");
execFileSync(execPath, ["node_modules/typescript/bin/tsc", "-p", "scripts/learning/continual-evaluation",
  "--strict", "--pretty", "false", "--extendedDiagnostics"], { stdio: "inherit" });
