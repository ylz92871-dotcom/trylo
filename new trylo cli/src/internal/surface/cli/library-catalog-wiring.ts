import path from "node:path";
import { createExpertCatalogHost } from "../../adapters/expert-library/catalog-host.js";
import { tryloHome } from "./session-paths.js";
import type { CliContext } from "./context.js";
import type { CliLibraryCommandHosts, CliLibraryHostFactory } from "./library-command-ports.js";

/** Catalog-only opener: keeps provider/MCP/tool runtime modules off the read path. */
export async function openCliExpertCatalogHosts(ctx: CliContext,
  input: Parameters<CliLibraryHostFactory>[0]): Promise<CliLibraryCommandHosts> {
  input.signal.throwIfAborted();
  const catalog = createExpertCatalogHost({ rootDir: path.join(tryloHome(ctx.homeDir, ctx.env), "experts") });
  return {
    expert: {
      async execute(command, context) {
        const signal = context?.signal ?? input.signal;
        signal.throwIfAborted();
        return catalog.execute(command, { signal });
      },
    },
    close: async () => {},
  };
}
