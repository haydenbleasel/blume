import { needsPlaygroundProxy } from "../openapi/references.ts";
import type { ResolvedConfig } from "./schema.ts";

/**
 * List the enabled features that require Astro server output. Static builds
 * fail clearly when any of these are enabled.
 */
export const serverFeatures = (config: ResolvedConfig): string[] => {
  const features: string[] = [];

  if (config.ai.assistant?.enabled && !config.ai.assistant.endpoint) {
    features.push("Assistant");
  }

  // The hosted MCP server is a live JSON-RPC endpoint, so it needs a runtime.
  if (config.agents.mcp.enabled) {
    features.push("MCP server");
  }

  // The built-in playground proxy (`playground.proxy: true` on an `openapi()`
  // or `graphql()` adapter) is a live fetch endpoint at `/_api-proxy`; an
  // external proxy URL (string) or a proxy-less playground stays fully static.
  if (needsPlaygroundProxy(config)) {
    features.push("API playground proxy");
  }

  // A `server` adapter (Mixedbread) proxies queries through a secret server
  // endpoint, so it can't run on a static build.
  if (config.search.provider.mode === "server") {
    features.push(`Search (${config.search.provider.kind})`);
  }

  return features;
};
