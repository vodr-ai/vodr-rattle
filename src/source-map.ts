import { getRuntimeBundleSource } from './runtime-loader.js';
import type { SourceAttribution } from './types.js';

/**
 * Formats a SourceAttribution into a compact developer-readable label.
 */
export function formatSourceLocation(source?: SourceAttribution): string {
  if (!source) return '';
  const parts: string[] = [];
  if (source.componentName) {
    parts.push(`<${source.componentName}>`);
  }
  if (source.sourceFile) {
    const file = source.sourceLine ? `${source.sourceFile}:${source.sourceLine}` : source.sourceFile;
    parts.push(file);
  }
  if (parts.length > 0) {
    return parts.join(' ');
  }
  return source.selector;
}

/**
 * Returns the compiled browser runtime bundle, which idempotently installs
 * `window.__vodrRattleSourceMap` alongside `window.__rattle` and `window.__vodrRattleProbe`.
 */
export function buildSourceMapScript(): string {
  return getRuntimeBundleSource();
}
