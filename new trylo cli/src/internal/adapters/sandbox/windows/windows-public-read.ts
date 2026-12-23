import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { hostProcessEnvironment } from "../executable.js";

type AccessRule = { readonly sid: string; readonly mask: number; readonly deny: boolean; readonly inheritOnly: boolean };

const COMMON = new Set(["S-1-1-0", "S-1-5-11", "S-1-5-32-545"]);
const READ_EXECUTE = 0x1200a9;

/** Conservative optimization only: the restricted logon's kernel check is final. */
export function hasCommonReadExecute(rules: readonly AccessRule[]): boolean {
  // Unknown group membership may make any deny relevant. Never guess through it.
  if (rules.some(rule => rule.deny && !rule.inheritOnly)) return false;
  const allowed = rules.filter(rule => !rule.inheritOnly && COMMON.has(rule.sid)).reduce((mask, rule) => mask | rule.mask, 0);
  return (allowed & READ_EXECUTE) === READ_EXECUTE;
}

/** Read existing ACLs; do not try to add an ACE to protected system directories. */
export function hasPublicExecutableRead(program: string): boolean {
  const env = { ...hostProcessEnvironment() };
  const systemRoot = env["SystemRoot"] ?? env["SYSTEMROOT"];
  if (systemRoot === undefined) return false;

  // Windows PowerShell 5 cannot load a PowerShell 7 module path inherited by a host.
  for (const key of Object.keys(env)) if (key.toUpperCase() === "PSMODULEPATH") delete env[key];

  const paths = [program, dirname(program)].map(path => `'${path.replaceAll("'", "''")}'`).join(",");
  // This fixed ACL report needs no JSON serializer or System.Web assembly in each verifier process.
  const script = `$ErrorActionPreference='Stop'; $index=0; @(${paths}) | ForEach-Object {
    'path:{0}' -f $index; $index+=1;
    foreach ($rule in (Get-Acl -LiteralPath $_).GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])) {
      '{0},{1},{2},{3}' -f $rule.IdentityReference.Value,([int]$rule.FileSystemRights),
        ([int]($rule.AccessControlType -eq 'Deny')),([int](($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0));
    }
  }`;

  try {
    const output = execFileSync(join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", script], { env, encoding: "utf8", windowsHide: true, timeout: 10000 });
    return readPublicExecutableAclReport(output);
  } catch {
    // A failed observation supplies no proof to skip the ordinary read grant.
    return false;
  }
}

export function readPublicExecutableAclReport(output: string): boolean {
  const paths: AccessRule[][] = [];
  let current: AccessRule[] | undefined;

  for (const line of output.trim().split(/\r?\n/u)) {
    if (paths.length < 2 && line === `path:${paths.length}`) {
      current = [];
      paths.push(current);
      continue;
    }

    const rule = /^(S-\d+(?:-\d+)+),(-?\d+),([01]),([01])$/u.exec(line);
    if (current === undefined || rule === null) return false;

    const mask = Number(rule[2]);
    if (!Number.isInteger(mask) || mask < -0x80000000 || mask > 0x7fffffff) return false;
    current.push({ sid: rule[1]!, mask, deny: rule[3] === "1", inheritOnly: rule[4] === "1" });
  }

  return paths.length === 2 && paths.every(hasCommonReadExecute);
}
