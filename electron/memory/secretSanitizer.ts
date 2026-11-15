const GOOGLE_API_KEY_REGEX = /AIza[0-9A-Za-z-_]{30,45}/g;
const JWT_TOKEN_REGEX = /eyJ[a-zA-Z0-9_-]{10,}\.eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}/g;
const PRIVATE_KEY_REGEX = /-----BEGIN[ A-Z0-9_-]+PRIVATE KEY-----[\s\S]*?-----END[ A-Z0-9_-]+PRIVATE KEY-----/g;
const CREDIT_CARD_REGEX = /\b(?:\d[ -]*?){13,16}\b/g;
const PASSWORD_PATTERN_REGEX = /(?:password|parola|şifre|secret)\s*[:=]\s*([^\s,;]+)/gi;
const COOKIE_PATTERN_REGEX = /(?:cookie|session_id|sessionid|auth_token)\s*[:=]\s*([^\s,;]+)/gi;

export class SecretSanitizer {
  private static getEnvSecrets(): string[] {
    const secrets: string[] = [];
    for (const [key, value] of Object.entries(process.env)) {
      if (!value || typeof value !== 'string' || value.trim().length < 8) continue;
      const upperKey = key.toUpperCase();
      if (
        upperKey.includes('KEY') ||
        upperKey.includes('SECRET') ||
        upperKey.includes('TOKEN') ||
        upperKey.includes('PASS') ||
        upperKey.includes('AUTH')
      ) {
        secrets.push(value.trim());
      }
    }
    return secrets;
  }

  static sanitize(text: string): string {
    if (!text || typeof text !== 'string') return '';

    let clean = text;

    // 1. Redact specific configured env secrets
    for (const secret of this.getEnvSecrets()) {
      clean = clean.split(secret).join('[REDACTED_SECRET]');
    }

    // 2. Redact Google API keys
    clean = clean.replace(GOOGLE_API_KEY_REGEX, '[REDACTED_API_KEY]');

    // 3. Redact JWT tokens
    clean = clean.replace(JWT_TOKEN_REGEX, '[REDACTED_TOKEN]');

    // 4. Redact Private keys
    clean = clean.replace(PRIVATE_KEY_REGEX, '[REDACTED_PRIVATE_KEY]');

    // 5. Redact Passwords
    clean = clean.replace(PASSWORD_PATTERN_REGEX, (match, p1) => {
      return match.replace(p1, '[REDACTED_PASSWORD]');
    });

    // 6. Redact Cookies and session tokens
    clean = clean.replace(COOKIE_PATTERN_REGEX, (match, p1) => {
      return match.replace(p1, '[REDACTED_COOKIE]');
    });

    // 7. Redact potential credit card numbers
    clean = clean.replace(CREDIT_CARD_REGEX, (match) => {
      const digitsOnly = match.replace(/\D/g, '');
      if (digitsOnly.length >= 13 && digitsOnly.length <= 19) {
        return '[REDACTED_CREDIT_CARD]';
      }
      return match;
    });

    return clean;
  }

  static containsSecrets(text: string): boolean {
    if (!text) return false;
    const sanitized = this.sanitize(text);
    return sanitized !== text;
  }
}
