import { BUILTIN_EXPERTS } from "../../subagent/experts/builtin.js";
import { executeExpertCommand } from "../../subagent/experts/command-handler.js";
import { ExpertLibrary } from "../../subagent/experts/library.js";
import { ExpertLibraryError } from "../../subagent/experts/contracts.js";
import type { ExpertActionContext } from "../../subagent/experts/contracts.js";
import type { ExpertCommand } from "../../subagent/experts/commands.js";
import { createFileExpertStore } from "./store.js";

const READ_ONLY_OPERATIONS: ReadonlySet<ExpertCommand["operation"]> = new Set(["query", "get", "requests", "request"]);

/**
 * Catalog-only composition for read paths: profile store plus immutable built-ins.
 * It deliberately opens no provider, MCP, skills, web, or tool runtime, because a
 * catalog refresh must not pay for systems that only creation or dispatch needs.
 */
export function createExpertCatalogHost(options: { readonly rootDir: string }) {
  const unavailable = (): never => {
    throw new ExpertLibraryError("resource_unavailable", "Read-only expert catalog host cannot create or modify experts");
  };
  const library = new ExpertLibrary({
    store: createFileExpertStore(options.rootDir),
    authorization: { authorize: async () => unavailable() },
    builder: { build: async () => unavailable() },
    builtins: BUILTIN_EXPERTS,
  });

  return {
    library,
    execute(command: ExpertCommand, context?: ExpertActionContext) {
      if (!READ_ONLY_OPERATIONS.has(command.operation)) {
        throw new ExpertLibraryError("invalid_input", "Read-only expert catalog host accepts catalog reads only");
      }
      return executeExpertCommand(library, command, context);
    },
  };
}