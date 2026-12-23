import registry from '../../toolchain/software-workspace/registry.json' with { type: 'json' };
import { createToolCatalog } from './tool-catalog.mjs';

const catalog = createToolCatalog();
export const SOFTWARE_PACKAGE_IDS = Object.freeze(Object.keys(registry));

export function softwarePackage(packageId, server) {
  const application = Object.hasOwn(registry, packageId) ? registry[packageId] : undefined;
  const manifest = catalog.get(packageId);
  if (!application || !manifest || typeof server?.command !== 'string' || !server.command
    || server.command.includes('\0') || !Array.isArray(server.args) || !server.args.every(arg => typeof arg === 'string' && !arg.includes('\0'))) {
    throw new Error('software_invalid_api_package');
  }
  const env = server.env ?? {};
  if (typeof env !== 'object' || Array.isArray(env)) {
    throw new Error('software_invalid_api_environment');
  }
  const normalized = new Map();
  for (const [key, value] of Object.entries(env)) {
    const canonical = key.toUpperCase();
    if (!key || key.includes('=') || key.includes('\0') || typeof value !== 'string' || value.includes('\0')
      || (normalized.has(canonical) && normalized.get(canonical) !== value)) throw new Error('software_invalid_api_environment');
    normalized.set(canonical, value);
  }
  return { application, server: { command: server.command, args: [...server.args], env: Object.fromEntries(normalized) }, tools: new Set(manifest.mcp.expectedTools) };
}

export function validateSoftwareApiBinding({ application, server }) {
  const name = application.progIdEnv;
  const configured = name && (server.env[name] ?? process.env[name]);
  if (name && configured !== undefined && configured.toLowerCase() !== application.progId.toLowerCase()) {
    throw new Error('software_unsupported_cad_progid: 自定义 CAD_PROGID 尚无独立进程绑定。');
  }
}
