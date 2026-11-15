import crypto from 'node:crypto';

/**
 * Stable canonical serialization used to fingerprint an action request.
 *
 * Two requests that differ in argument order must fingerprint identically,
 * and two requests that differ in any argument value must not. The fingerprint
 * is what binds a confirmation to one exact set of arguments.
 */
export function canonicalize(value: unknown): string {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') return Number.isFinite(value as number) ? String(value) : 'null';
  if (type === 'boolean') return String(value);
  if (type === 'bigint') return `"${String(value)}n"`;
  if (type === 'undefined' || type === 'function' || type === 'symbol') return 'undefined';

  if (Array.isArray(value)) {
    const items = value.map((item) => {
      const encoded = canonicalize(item);
      return encoded === 'undefined' ? 'null' : encoded;
    });
    return `[${items.join(',')}]`;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const encoded = canonicalize(record[key]);
    if (encoded === 'undefined') continue;
    parts.push(`${JSON.stringify(key)}:${encoded}`);
  }
  return `{${parts.join(',')}}`;
}

export function fingerprint(value: unknown): string {
  return crypto.createHash('sha256').update(canonicalize(value), 'utf8').digest('hex');
}

/** Binds skill identity, skill version and arguments into one immutable hash. */
export function requestFingerprint(skillId: string, skillVersion: string, input: unknown): string {
  return fingerprint({ skillId, skillVersion, input });
}

/**
 * Structural clone used so a caller cannot mutate an action's arguments after
 * the preview was shown. Unsupported values are dropped, matching
 * `canonicalize`, which keeps the clone and the fingerprint consistent.
 */
export function cloneInput<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => cloneInput(item)) as unknown as T;
  }
  const source = value as Record<string, unknown>;
  const target: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    const cloned = cloneInput(source[key]);
    if (typeof cloned === 'undefined') continue;
    target[key] = cloned;
  }
  return target as unknown as T;
}

export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}
