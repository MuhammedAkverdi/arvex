import { createHash } from 'node:crypto';
import { SecretSanitizer } from './memory/secretSanitizer';

export function isDevelopmentDiagnosticsEnabled(): boolean {
  return Boolean(process.env.VITE_DEV_SERVER_URL) || process.env.NODE_ENV === 'development';
}

export function developmentPreview(text: string, maxLength: number = 420): string {
  const sanitized = SecretSanitizer.sanitize(text || '')
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/\s{2,}/gu, ' ')
    .trim()
    .slice(0, maxLength);
  return JSON.stringify(sanitized);
}

export function diagnosticTextHash(text: string): string {
  return createHash('sha256')
    .update((text || '').normalize('NFC').trim(), 'utf8')
    .digest('hex')
    .slice(0, 16);
}

export function temporarilyHideDeveloperApiKeys<T>(operation: () => T): T {
  const hiddenKeys = ['GEMINI_API_KEY', 'GOOGLE_API_KEY'] as const;
  const saved = new Map<string, string>();

  for (const key of hiddenKeys) {
    const value = process.env[key];
    if (value !== undefined) {
      saved.set(key, value);
      delete process.env[key];
    }
  }

  try {
    return operation();
  } finally {
    for (const key of hiddenKeys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
