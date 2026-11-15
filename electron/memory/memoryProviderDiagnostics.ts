import { SecretSanitizer } from './secretSanitizer';

export type MemoryProviderFailureClass =
  | 'TRANSIENT_RATE_LIMIT'
  | 'QUOTA_EXHAUSTED'
  | 'AUTH_ERROR'
  | 'MODEL_NOT_AVAILABLE'
  | 'SERVER_ERROR'
  | 'UNKNOWN_PROVIDER_ERROR';

export type MemoryProviderEndpointFamily = 'GEMINI_DEVELOPER_API' | 'VERTEX_AI';
export type MemoryProviderKind = 'developer' | 'vertex';

export interface MemoryProviderEndpoint {
  provider: MemoryProviderKind;
  family: MemoryProviderEndpointFamily;
  baseUrl: string;
  apiVersion: string;
}

export const MEMORY_PROVIDER_ENDPOINT: MemoryProviderEndpoint = {
  provider: 'developer',
  family: 'GEMINI_DEVELOPER_API' as const,
  baseUrl: 'https://generativelanguage.googleapis.com/',
  apiVersion: 'v1beta',
};

export const VERTEX_MEMORY_PROVIDER_ENDPOINT: MemoryProviderEndpoint = {
  provider: 'vertex',
  family: 'VERTEX_AI',
  baseUrl: 'https://aiplatform.googleapis.com/',
  apiVersion: 'v1beta1',
};

export interface MemoryProviderDiagnostics {
  provider: MemoryProviderKind;
  status?: number;
  providerCode?: string;
  providerStatus?: string;
  providerReason?: string;
  providerMessage?: string;
  retryAfterMs?: number;
  retryAfterRaw?: string;
  retryAfterSource?: 'header' | 'body';
  failureClass: MemoryProviderFailureClass;
  model: string;
  endpointFamily: MemoryProviderEndpointFamily;
  endpointBase: string;
  apiVersion: string;
  location?: string;
  thinkingLevel?: string;
  attempt: number;
  maxAttempts: number;
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  return value && typeof value === 'object' ? value as UnknownRecord : undefined;
}

function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asStatus(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) {
    return value;
  }
  if (typeof value === 'string' && /^\d{3}$/u.test(value.trim())) {
    const parsed = Number(value.trim());
    return parsed >= 100 && parsed <= 599 ? parsed : undefined;
  }
  return undefined;
}

function parseJsonObject(value: unknown): UnknownRecord | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function rawErrorMessage(error: unknown): string | undefined {
  if (error instanceof Error) return error.message;
  const record = asRecord(error);
  return asText(record?.message);
}

function findProviderEnvelope(error: unknown): { envelope?: UnknownRecord; rawMessage?: string } {
  const record = asRecord(error);
  const rawMessage = rawErrorMessage(error);

  const directCandidates = [
    record?.providerBody,
    record?.body,
    record?.error,
    asRecord(record?.response)?.data,
  ];
  for (const candidate of directCandidates) {
    const candidateRecord = asRecord(candidate) ?? parseJsonObject(candidate);
    if (candidateRecord) {
      return {
        envelope: asRecord(candidateRecord.error) ?? candidateRecord,
        rawMessage,
      };
    }
  }

  const parsedMessage = parseJsonObject(rawMessage);
  if (parsedMessage) {
    return {
      envelope: asRecord(parsedMessage.error) ?? parsedMessage,
      rawMessage,
    };
  }

  // Some SDK errors prefix the JSON body with a short status sentence.
  if (rawMessage) {
    const firstBrace = rawMessage.indexOf('{');
    const lastBrace = rawMessage.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      const embedded = parseJsonObject(rawMessage.slice(firstBrace, lastBrace + 1));
      if (embedded) {
        return {
          envelope: asRecord(embedded.error) ?? embedded,
          rawMessage,
        };
      }
    }
  }

  return { rawMessage };
}

function getHeaderValue(headers: unknown, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof headers === 'object' && headers !== null && 'get' in headers) {
    const get = (headers as { get?: unknown }).get;
    if (typeof get === 'function') {
      const value = get.call(headers, name);
      return asText(value);
    }
  }

  const record = asRecord(headers);
  if (!record) return undefined;
  const key = Object.keys(record).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key ? asText(record[key]) : undefined;
}

function findHeaders(error: unknown): unknown {
  const record = asRecord(error);
  const response = asRecord(record?.response);
  const cause = asRecord(record?.cause);
  const causeResponse = asRecord(cause?.response);
  return record?.headers ?? response?.headers ?? causeResponse?.headers ?? cause?.headers;
}

/**
 * Parse an HTTP Retry-After value or a Google protobuf duration such as "3s".
 * Numeric HTTP header values are seconds by definition.
 */
export function parseRetryAfterMs(value: unknown, nowMs: number = Date.now()): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.round(value * 1000);
  }
  if (typeof value !== 'string') return undefined;

  const clean = value.trim();
  if (!clean) return undefined;

  if (/^\d+(?:\.\d+)?$/u.test(clean)) {
    return Math.round(Number(clean) * 1000);
  }

  const durationMatch = /^(\d+(?:\.\d+)?)s$/iu.exec(clean);
  if (durationMatch?.[1]) {
    return Math.round(Number(durationMatch[1]) * 1000);
  }

  const retryAt = Date.parse(clean);
  if (Number.isFinite(retryAt)) {
    return Math.max(0, retryAt - nowMs);
  }

  return undefined;
}

function findNestedRetryValue(value: unknown, depth: number = 0): unknown {
  if (depth > 5 || value === null || value === undefined) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findNestedRetryValue(item, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  const record = asRecord(value);
  if (!record) return undefined;
  for (const [key, nested] of Object.entries(record)) {
    const normalizedKey = key.toLowerCase().replace(/[-_]/gu, '');
    if (normalizedKey === 'retryafter' || normalizedKey === 'retrydelay') {
      return nested;
    }
    const found = findNestedRetryValue(nested, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function safeProviderText(value: unknown): string | undefined {
  const text = asText(value);
  if (!text) return undefined;

  const sanitized = SecretSanitizer.sanitize(text)
    .replace(/([?&](?:key|api[_-]?key|apikey|access[_-]?token)=)[^&\s]+/giu, '$1[REDACTED]')
    .replace(/(authorization\s*:\s*|bearer\s+)[^\s,;]+/giu, '$1[REDACTED]')
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/\s{2,}/gu, ' ')
    .trim();

  return sanitized.slice(0, 320) || undefined;
}

function findProviderReason(envelope: UnknownRecord | undefined): string | undefined {
  const directReason = asText(envelope?.reason);
  if (directReason) return directReason;

  const details = Array.isArray(envelope?.details) ? envelope.details : [];
  for (const detail of details) {
    const detailRecord = asRecord(detail);
    const reason = asText(detailRecord?.reason);
    if (reason) return reason;

    const violations = Array.isArray(detailRecord?.violations) ? detailRecord.violations : [];
    for (const violation of violations) {
      const violationRecord = asRecord(violation);
      const violationReason = asText(violationRecord?.reason)
        ?? asText(violationRecord?.quotaId)
        ?? asText(violationRecord?.quotaMetric);
      if (violationReason) return violationReason;
    }
  }

  return undefined;
}

function searchableProviderText(envelope: UnknownRecord | undefined, rawMessage?: string): string {
  let serialized = '';
  try {
    serialized = envelope ? JSON.stringify(envelope) : '';
  } catch {
    serialized = '';
  }
  return `${serialized} ${rawMessage ?? ''}`.toLowerCase();
}

function isQuotaExhausted(status: number | undefined, providerStatus: string | undefined, searchText: string): boolean {
  if (status !== 429 && status !== 403) return false;

  const hasDailyOrProjectQuotaMarker = /(?:per[_ -]?day|daily|dayper|projectpermodel|quota(?:metric|id)?[^\n]{0,80}(?:day|project|limit)|generate_content_[^\s"']*(?:day|project))/iu.test(searchText);
  const hasExhaustionLanguage = /(?:exceeded|exhausted|current quota|quota limit|check your plan|billing)/iu.test(searchText);
  const hasTemporaryRateMarker = /(?:per[_ -]?minute|per minute|requests?[_ -]?per[_ -]?minute|\brpm\b|rate[_ -]?limit|too many requests|try again later|temporar)/iu.test(searchText);

  if (hasDailyOrProjectQuotaMarker) return true;
  if (hasExhaustionLanguage && !hasTemporaryRateMarker) return true;
  if (providerStatus?.toUpperCase() === 'RESOURCE_EXHAUSTED' && status === 403) return true;
  return false;
}

function classifyFailure(
  status: number | undefined,
  providerStatus: string | undefined,
  envelope: UnknownRecord | undefined,
  rawMessage?: string,
): MemoryProviderFailureClass {
  const normalizedStatus = providerStatus?.toUpperCase();
  const searchText = searchableProviderText(envelope, rawMessage);

  if (isQuotaExhausted(status, providerStatus, searchText)) return 'QUOTA_EXHAUSTED';
  if (status === 401 || normalizedStatus === 'UNAUTHENTICATED') return 'AUTH_ERROR';
  if (status === 403 || normalizedStatus === 'PERMISSION_DENIED') return 'AUTH_ERROR';
  if (status === 404 || normalizedStatus === 'NOT_FOUND') return 'MODEL_NOT_AVAILABLE';
  if (status === 429 || normalizedStatus === 'RESOURCE_EXHAUSTED') return 'TRANSIENT_RATE_LIMIT';
  if (status === 500 || status === 502 || status === 503 || status === 504) return 'SERVER_ERROR';
  if (status !== undefined && status >= 500 && status <= 599) return 'SERVER_ERROR';
  return 'UNKNOWN_PROVIDER_ERROR';
}

function statusFromError(error: unknown, envelope?: UnknownRecord): number | undefined {
  const record = asRecord(error);
  const response = asRecord(record?.response);
  const directStatus = [record?.status, record?.statusCode, response?.status]
    .map(asStatus)
    .find((value): value is number => value !== undefined);
  if (directStatus !== undefined) return directStatus;
  return asStatus(envelope?.code) ?? asStatus(envelope?.status);
}

function providerCodeFromEnvelope(envelope: UnknownRecord | undefined): string | undefined {
  const code = envelope?.code;
  if (typeof code === 'number' || typeof code === 'string') return String(code);
  return undefined;
}

function providerStatusFromEnvelope(envelope: UnknownRecord | undefined): string | undefined {
  return asText(envelope?.status) ?? asText(envelope?.name);
}

/**
 * Converts the SDK's error shape into a bounded, secret-safe diagnostic record.
 * The current @google/genai SDK exposes the provider JSON body through
 * Error.message and exposes HTTP status, but does not retain response headers.
 */
export function diagnoseMemoryProviderError(
  error: unknown,
  model: string,
  attempt: number = 1,
  maxAttempts: number = 1,
  endpoint: MemoryProviderEndpoint = MEMORY_PROVIDER_ENDPOINT,
  context: { location?: string; thinkingLevel?: string } = {},
): MemoryProviderDiagnostics {
  const { envelope, rawMessage } = findProviderEnvelope(error);
  const status = statusFromError(error, envelope);
  const providerStatus = providerStatusFromEnvelope(envelope);
  const providerMessage = safeProviderText(envelope?.message) ?? safeProviderText(rawMessage);

  const headers = findHeaders(error);
  const headerRetryAfter = getHeaderValue(headers, 'retry-after');
  const bodyRetryAfter = findNestedRetryValue(envelope);
  const retryAfterRaw = headerRetryAfter ?? safeProviderText(bodyRetryAfter);
  const retryAfterMs = headerRetryAfter !== undefined
    ? parseRetryAfterMs(headerRetryAfter)
    : parseRetryAfterMs(bodyRetryAfter);

  const normalizedAttempt = Math.max(1, Math.floor(attempt));
  const normalizedMaxAttempts = Math.max(normalizedAttempt, Math.floor(maxAttempts));

  return {
    provider: endpoint.provider,
    status,
    providerCode: providerCodeFromEnvelope(envelope),
    providerStatus,
    providerReason: safeProviderText(findProviderReason(envelope)),
    providerMessage,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(retryAfterRaw !== undefined ? {
      retryAfterRaw: safeProviderText(retryAfterRaw),
      retryAfterSource: headerRetryAfter !== undefined ? 'header' as const : 'body' as const,
    } : {}),
    failureClass: classifyFailure(status, providerStatus, envelope, rawMessage),
    model,
    endpointFamily: endpoint.family,
    endpointBase: endpoint.baseUrl,
    apiVersion: endpoint.apiVersion,
    ...context,
    attempt: normalizedAttempt,
    maxAttempts: normalizedMaxAttempts,
  };
}

function logValue(value: string | number | undefined): string {
  if (value === undefined || value === '') return 'unknown';
  return String(value).replace(/[\r\n\t ]+/gu, '_').slice(0, 160);
}

export function formatMemoryProviderDiagnostics(diagnostics: MemoryProviderDiagnostics): string {
  const retryAfter = diagnostics.retryAfterMs === undefined
    ? 'none'
    : `${diagnostics.retryAfterMs}ms${diagnostics.retryAfterSource ? `/${diagnostics.retryAfterSource}` : ''}`;
  const message = diagnostics.providerMessage ? JSON.stringify(diagnostics.providerMessage) : 'none';

  return [
    '[MEMORY PROVIDER]',
    `provider=${logValue(diagnostics.provider)}`,
    `status=${logValue(diagnostics.status)}`,
    `code=${logValue(diagnostics.providerCode)}`,
    `provider_status=${logValue(diagnostics.providerStatus)}`,
    `reason=${logValue(diagnostics.providerReason)}`,
    `retry_after=${logValue(retryAfter)}`,
    `model=${logValue(diagnostics.model)}`,
    `endpoint_family=${logValue(diagnostics.endpointFamily)}`,
    `endpoint_base=${logValue(diagnostics.endpointBase)}`,
    `api_version=${logValue(diagnostics.apiVersion)}`,
    ...(diagnostics.location ? [`location=${logValue(diagnostics.location)}`] : []),
    ...(diagnostics.thinkingLevel ? [`thinking=${logValue(diagnostics.thinkingLevel)}`] : []),
    `attempt=${diagnostics.attempt}/${diagnostics.maxAttempts}`,
    `failure_class=${logValue(diagnostics.failureClass)}`,
    `message=${message}`,
  ].join(' ');
}
