import { createHash } from "node:crypto";

// Cache each successful request, including halves of an adaptively split batch.
// A later failed sibling must not force the successful half to be paid for again.
export function createCachedAiClient(baseAi, getCheckpoint) {
  let hits = 0;
  const pending = new Map();
  async function run(route, options) {
    const key = createHash("sha256").update(JSON.stringify({ route, instructions: options.instructions, input: options.input, schema: options.schema, schemaName: options.schemaName, reasoningEffort: options.reasoningEffort })).digest("hex");
    const store = getCheckpoint();
    const entries = store?.get("request-cache") ?? {};
    if (Object.hasOwn(entries, key)) {
      const value = structuredClone(entries[key]);
      try { options.validate?.(value); hits++; return value; } catch { /* Discard malformed old cache entries. */ }
    }
    if (pending.has(key)) {
      const value = structuredClone(await pending.get(key));
      try { options.validate?.(value); } catch (error) {
        throw Object.assign(error, { outputFormat: true, retryable: true });
      }
      hits++;
      return value;
    }
    const promise = (async () => {
      const value = route === "auto" ? await baseAi.structuredResponse(options) : await baseAi.structuredResponseFor(route, options);
      try { options.validate?.(value); } catch (error) {
        throw Object.assign(error, { outputFormat: true, retryable: true });
      }
      if (store) await store.save("request-cache", { ...(store.get("request-cache") ?? {}), [key]: structuredClone(value) });
      return value;
    })();
    pending.set(key, promise);
    try { return await promise; } finally { pending.delete(key); }
  }
  return {
    structuredResponse: options => run("auto", options),
    ...(typeof baseAi.structuredResponseFor === "function" ? { structuredResponseFor: (provider, options) => run(provider, options) } : {}),
    summary: () => ({ ...baseAi.summary(), cachedRequests: hits })
  };
}
