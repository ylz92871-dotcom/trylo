import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { env, platform } from "node:process";
import { win32 } from "node:path";
import { WINDOWS_JOB_SCRIPT } from "./windows-job-script.js";

type ProcessHost = {
  readonly platform: NodeJS.Platform;
  readonly systemRoot: string | undefined;
  readonly env: NodeJS.ProcessEnv;
};

/** Windows gives each launch a private kill-on-close job. The returned process
 * is its lifetime owner, so an exit/kill also releases orphan descendants.
 * Authorization and the target environment remain with the caller.
 */
export function spawnOwnedProcess(
  command: string,
  args: ReadonlyArray<string>,
  options: SpawnOptions,
  host: ProcessHost = { platform, systemRoot: env["SystemRoot"], env },
): ChildProcess {
  if (host.platform !== "win32") return spawn(command, [...args], { ...options, detached: true });

  const launch = ownedProcessLaunch(command, args, options.env ?? host.env,
    { verbatim: options.windowsVerbatimArguments === true }, host);
  return spawn(launch.program, [...launch.args], {
    ...options,
    shell: false,
    windowsVerbatimArguments: false,
    env: launch.env,
  });
}

export function ownedProcessLaunch(
  command: string,
  args: ReadonlyArray<string>,
  targetEnv: NodeJS.ProcessEnv,
  options: { readonly verbatim?: boolean; readonly console?: "inherit" } = {},
  host: ProcessHost = { platform, systemRoot: env["SystemRoot"], env },
): { readonly program: string; readonly args: ReadonlyArray<string>; readonly env: NodeJS.ProcessEnv } {
  if (host.platform !== "win32") return { program: command, args, env: targetEnv };
  if (host.systemRoot === undefined || !win32.isAbsolute(host.systemRoot)) {
    throw new Error("process_job_host_missing: Windows SystemRoot is unavailable");
  }
  const spec = JSON.stringify({ command, args, verbatim: options.verbatim === true, console: options.console,
    environment: windowsEnvironmentBlock(targetEnv) });
  const powershell = win32.join(host.systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return { program: powershell, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(WINDOWS_JOB_SCRIPT, "utf16le").toString("base64")],
    env: { ...targetEnv, TRYLO_PROCESS_JOB_SPEC: spec } };
}

/** Match Node's Windows key ordering and duplicate selection before encoding.
 * The target receives the caller's environment, independent of PowerShell.
 */
function windowsEnvironmentBlock(targetEnv: NodeJS.ProcessEnv): string {
  const keys: string[] = [];
  for (const key in targetEnv) keys.push(key);

  const seen = new Set<string>();
  const entries: string[] = [];
  for (const key of keys.sort()) {
    const uppercase = key.toUpperCase();
    if (seen.has(uppercase)) continue;
    seen.add(uppercase);
    const value = targetEnv[key];
    if (value !== undefined) entries.push(`${key}=${value}`);
  }
  return `${entries.join("\0")}\0\0`;
}
