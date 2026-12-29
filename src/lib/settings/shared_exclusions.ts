import type { SyncRule } from "../utils/helpers";

export const SHARED_EXCLUSIONS_FORMAT = "fns-exclusions-v1";
export const MAX_SHARED_EXCLUSIONS_RULES = 256;
export const MAX_SHARED_EXCLUSIONS_BYTES = 65536;

export interface SharedExclusions {
  format: typeof SHARED_EXCLUSIONS_FORMAT;
  folders: SyncRule[];
  extensions: SyncRule[];
}

export type ExportExclusionsStatus = "ok" | "empty" | "too_many_rules" | "too_large";

export interface ExportExclusionsResult {
  status: ExportExclusionsStatus;
  text: string;
  bundle: SharedExclusions;
  exportedCount: number;
  omittedCount: number;
  duplicateCount: number;
  byteLength: number;
}

function exclusionKey(rule: SyncRule, extension: boolean): string {
  if (extension) {
    return "e:" + rule.pattern.replace(/^\./, "").toLowerCase();
  }
  return rule.caseSensitive ? "s:" + rule.pattern : "i:" + rule.pattern.toLowerCase();
}

// The regular matcher also interprets patterns as anchored regular expressions.
// Portable bundles deliberately accept only literal paths (with optional trailing `/`)
// and plain extensions (with optional leading `.`, normalized to lowercase without `.`).
function normalizePortableRule(rule: unknown, extension: boolean, configDir: string): SyncRule | null {
  if (!rule || typeof rule !== "object" || Array.isArray(rule) || Object.keys(rule).length !== 2) {
    return null;
  }
  const { pattern, caseSensitive } = rule as Partial<SyncRule>;
  if (typeof pattern !== "string" || typeof caseSensitive !== "boolean" || pattern.length > 256) {
    return null;
  }

  if (extension) {
    const rawExt = pattern.startsWith(".") ? pattern.slice(1) : pattern;
    if (!/^[\p{L}\p{N}_-]{1,32}$/u.test(rawExt)) return null;
    return { pattern: rawExt.toLowerCase(), caseSensitive: false };
  }

  if (!pattern || pattern.trim() !== pattern || !/^[\p{L}\p{M}\p{N}_ /-]+$/u.test(pattern)) {
    return null;
  }
  const body = pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
  if (!body || body.trim() !== body) return null;
  if (body.split("/").some(part => !part.trim())) return null;

  const config = configDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
  if (config) {
    const lower = pattern.toLowerCase();
    const lowerBare = lower.endsWith("/") ? lower.slice(0, -1) : lower;
    const overlapsConfig = lower.endsWith("/")
      ? config === lowerBare || config.startsWith(lower)
      : config.startsWith(lower);
    const insideConfig = lowerBare === config || lowerBare.startsWith(config + "/");
    if (overlapsConfig || insideConfig) return null;
  }

  return { pattern, caseSensitive };
}

export function buildExclusionsExport(
  folders: SyncRule[],
  extensions: SyncRule[],
  configDir: string,
): ExportExclusionsResult {
  const portableFolders: SyncRule[] = [];
  const portableExtensions: SyncRule[] = [];
  const seenFolders = new Set<string>();
  const seenExtensions = new Set<string>();
  let omittedCount = 0;
  let duplicateCount = 0;

  for (const rule of folders) {
    const normalized = normalizePortableRule(rule, false, configDir);
    if (!normalized) {
      omittedCount++;
      continue;
    }
    const key = exclusionKey(normalized, false);
    if (seenFolders.has(key)) {
      duplicateCount++;
      continue;
    }
    seenFolders.add(key);
    portableFolders.push(normalized);
  }

  for (const rule of extensions) {
    const normalized = normalizePortableRule(rule, true, configDir);
    if (!normalized) {
      omittedCount++;
      continue;
    }
    const key = exclusionKey(normalized, true);
    if (seenExtensions.has(key)) {
      duplicateCount++;
      continue;
    }
    seenExtensions.add(key);
    portableExtensions.push(normalized);
  }

  const bundle: SharedExclusions = {
    format: SHARED_EXCLUSIONS_FORMAT,
    folders: portableFolders,
    extensions: portableExtensions,
  };
  const exportedCount = portableFolders.length + portableExtensions.length;

  if (exportedCount === 0) {
    return {
      status: "empty",
      text: "",
      bundle,
      exportedCount: 0,
      omittedCount,
      duplicateCount,
      byteLength: 0,
    };
  }

  if (exportedCount > MAX_SHARED_EXCLUSIONS_RULES) {
    return {
      status: "too_many_rules",
      text: "",
      bundle,
      exportedCount,
      omittedCount,
      duplicateCount,
      byteLength: 0,
    };
  }

  const text = JSON.stringify(bundle, null, 2);
  const byteLength = new TextEncoder().encode(text).length;
  if (text.length > MAX_SHARED_EXCLUSIONS_BYTES || byteLength > MAX_SHARED_EXCLUSIONS_BYTES) {
    return {
      status: "too_large",
      text: "",
      bundle,
      exportedCount,
      omittedCount,
      duplicateCount,
      byteLength,
    };
  }

  return {
    status: "ok",
    text,
    bundle,
    exportedCount,
    omittedCount,
    duplicateCount,
    byteLength,
  };
}

export function exportExclusions(folders: SyncRule[], extensions: SyncRule[], configDir: string): string {
  const { bundle } = buildExclusionsExport(folders, extensions, configDir);
  return JSON.stringify(bundle, null, 2);
}

export function readExclusions(text: string, configDir: string): SharedExclusions | null {
  if (text.length > MAX_SHARED_EXCLUSIONS_BYTES || new TextEncoder().encode(text).length > MAX_SHARED_EXCLUSIONS_BYTES) {
    return null;
  }
  try {
    const raw = JSON.parse(text) as Partial<SharedExclusions> | null;
    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      raw.format !== SHARED_EXCLUSIONS_FORMAT ||
      Object.keys(raw).length !== 3 ||
      !Array.isArray(raw.folders) ||
      !Array.isArray(raw.extensions) ||
      raw.folders.length + raw.extensions.length > MAX_SHARED_EXCLUSIONS_RULES
    ) {
      return null;
    }

    const folders: SyncRule[] = [];
    for (const rule of raw.folders) {
      const normalized = normalizePortableRule(rule, false, configDir);
      if (!normalized) return null;
      folders.push(normalized);
    }

    const extensions: SyncRule[] = [];
    for (const rule of raw.extensions) {
      const normalized = normalizePortableRule(rule, true, configDir);
      if (!normalized) return null;
      extensions.push(normalized);
    }

    return { format: SHARED_EXCLUSIONS_FORMAT, folders, extensions };
  } catch {
    return null;
  }
}

export function newExclusions(current: SyncRule[], offered: SyncRule[], isExtension: boolean = false): SyncRule[] {
  const seen = new Set(current.map(rule => exclusionKey(rule, isExtension)));
  return offered.filter(rule => {
    const key = exclusionKey(rule, isExtension);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
