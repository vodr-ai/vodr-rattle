import fs from 'node:fs';

const RUNTIME_BUNDLE_URL = new URL('./runtime.bundle.js', import.meta.url);

let cachedRuntimeBundle: string | null = null;

/**
 * Lazily reads and caches the pre-compiled browser runtime IIFE (`dist/runtime.bundle.js`)
 * built from `src/runtime/*.ts` by `scripts/build-runtime.mjs`.
 */
export function getRuntimeBundleSource(): string {
  if (cachedRuntimeBundle !== null) {
    return cachedRuntimeBundle;
  }
  try {
    cachedRuntimeBundle = fs.readFileSync(RUNTIME_BUNDLE_URL, 'utf8').trim();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Compiled browser runtime bundle missing at ${RUNTIME_BUNDLE_URL.pathname}. Run "npm run build" first (${detail}).`,
    );
  }
  return cachedRuntimeBundle;
}

/**
 * Wraps a `window.__rattle.<callExpr>` invocation with an idempotent lazy bootstrap so
 * callers work even on fresh documents where the runtime has not been mounted yet.
 */
export function wrapRuntimeCall(callExpr: string): string {
  return `(() => { if (!window.__rattle) { ${getRuntimeBundleSource()} } return window.__rattle.${callExpr}; })()`;
}

/**
 * Lightweight fast-path RPC expression (~45 B) for documents where `window.__rattle`
 * is already mounted (avoids re-shipping the compiled runtime bundle on every CDP call).
 */
export function callRuntimeExpr(callExpr: string): string {
  return `window.__rattle.${callExpr}`;
}
