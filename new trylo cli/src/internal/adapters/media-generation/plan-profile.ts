import path from "node:path";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { MediaFailure } from "./http.js";

// Only the credential bound to the Windows user can be unprotected. The file
// contents enter via stdin, never a command, URL or environment variable.
const unlock = [
  "$ErrorActionPreference='Stop'",
  "Add-Type -AssemblyName System.Security",
  "$blob=[Convert]::FromBase64String([Console]::In.ReadToEnd())",
  "$bytes=[Security.Cryptography.ProtectedData]::Unprotect($blob,$null,'CurrentUser')",
  "$profileData=[Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json",
  "if ([DateTimeOffset]::Parse($profileData.expires) -le [DateTimeOffset]::UtcNow) { exit 2 }",
  "[Console]::Out.Write($profileData.apiKey)",
].join("; ");

export function localPlanKey(env: Readonly<Record<string, string | undefined>>): string {
  const file = env.TRYLO_ARK_PLAN_PROFILE;
  const windows = env.SystemRoot ?? env.SYSTEMROOT;
  if (!file || !windows || !/^[a-z]:[\\/]/i.test(file) || path.basename(file) !== "plan.dpapi"
    || !/^[a-z]:[\\/]Windows$/i.test(windows)) throw new MediaFailure("ark_plan_key_required");
  try {
    const executable = path.join(windows, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const child = spawnSync(executable, ["-NoProfile", "-NonInteractive", "-Command", unlock], {
      windowsHide: true, encoding: "utf8", input: readFileSync(file).toString("base64"),
    });
    if (child.status === 2) throw new MediaFailure("ark_plan_profile_expired");
    if (child.status !== 0 || !child.stdout.trim()) throw new MediaFailure("ark_plan_profile_unavailable");
    return child.stdout.trim();
  } catch (error) {
    if (error instanceof MediaFailure) throw error;
    throw new MediaFailure("ark_plan_profile_unavailable");
  }
}
