/**
 * Produces a deterministic canonical JSON string where object keys are sorted
 * at every nesting level. Used for duplicate vs PAYLOAD_MISMATCH detection.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const k of keys) {
    if (obj[k] !== undefined) {
      entries.push(`${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
    }
  }
  return '{' + entries.join(',') + '}';
}
