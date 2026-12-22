import type { TargetRow } from './types';

export type CheckStage = 'fetch' | 'identity_validation' | 'extraction' | 'comparison' | 'persistence' | 'notification';
export class CheckError extends Error {
  constructor(readonly code: string, readonly httpStatus: number | null = null, readonly transient = false, readonly stage: CheckStage = 'fetch') { super(code); }
}

export function checkError(error: unknown, stage: CheckStage = 'fetch'): CheckError {
  if (error instanceof CheckError) return error;
  if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) return new CheckError('FETCH_TIMEOUT', null, true, stage);
  if (error instanceof TypeError) return new CheckError('FETCH_CONNECTION_FAILED', null, true, stage);
  const known = /^(?:URL_(?:SCHEME|CREDENTIALS|PORT|PRIVATE_HOST)|MIXI_(?:API_(?:ORIGIN_INVALID|REDIRECT_UNEXPECTED|RESPONSE_TOO_LARGE|INVALID_RESPONSE)|CATEGORY_MAP_(?:UNAVAILABLE|INVALID)|JOB_(?:LINK_INVALID|ID_INVALID|COUNT_LIMIT))|ROBOTS_(?:DISALLOWED|POLICY_UNVERIFIABLE)|INSUFFICIENT_PUBLIC_CONTENT|UNSUPPORTED_CONTENT_TYPE|REDIRECT_WITHOUT_LOCATION|TOO_MANY_REDIRECTS|LOGIN_REQUIRED|ACCESS_RESTRICTED|FETCH_(?:TIMEOUT|CONNECTION_FAILED)|DNS_CHECK_FAILED|RATE_LIMITED|HTTP_\d{3})$/;
  const code = error instanceof Error && known.test(error.message) ? error.message : 'CHECK_FAILED';
  return new CheckError(code, /^HTTP_\d{3}$/.test(code) ? Number(code.slice(5)) : null, /^(FETCH_TIMEOUT|FETCH_CONNECTION_FAILED|DNS_CHECK_FAILED|ROBOTS_POLICY_UNVERIFIABLE|RATE_LIMITED|HTTP_(429|502|503|504))$/.test(code), stage);
}

export type RunBudget = {
  deadline: number; retriesLeft: number; requests: number; retries: number;
  dns: Map<string, Promise<void>>; robots: Map<string, Promise<string | null>>;
  /** Sources of this run whose own page has not been read yet. */
  waiting: number;
  /** Whether an extra page may be read: every waiting source must still get its DNS, robots and page requests. */
  hasRoom(): boolean;
};
/** Workers Free allows 50 outgoing requests per invocation; two are kept back for a retry. */
export const MAX_RUN_REQUESTS = 48;
export function runBudget(durationMs = 90_000, retries = 3): RunBudget {
  return {
    deadline: Date.now() + durationMs, retriesLeft: retries, requests: 0, retries: 0, dns: new Map(), robots: new Map(), waiting: 0,
    hasRoom() { return this.requests + this.waiting * 3 + 3 <= MAX_RUN_REQUESTS; },
  };
}
export class SourceTrace {
  readonly started = Date.now();
  readonly deadline: number;
  stage: CheckStage = 'fetch';
  requestMs = 0; extractionMs = 0; requests = 0; retries = 0;
  httpStatus: number | null = null;
  completed = false;
  constructor(readonly target: Pick<TargetRow, 'id' | 'company_id' | 'source_type'>, readonly runId: string, readonly budget = runBudget(), readonly natural = false) {
    this.deadline = Math.min(budget.deadline, this.started + 45_000);
  }
  log(event: string, fields: { errorCode?: string | null; healthStatus?: string; completed?: boolean; decision?: string; requestKind?: string; elapsedMs?: number; attempt?: number; httpStatus?: number | null } = {}) {
    if (fields.completed !== undefined) this.completed = fields.completed;
    // Whitelisted fields only: never serialize exceptions, HTML, headers or URLs.
    console.info({ event, sourceId: this.target.id, companyId: this.target.company_id, sourceType: this.target.source_type, runId: this.runId, stage: this.stage,
      httpStatus: this.httpStatus, requestMs: this.requestMs, extractionMs: this.extractionMs, totalMs: Date.now() - this.started,
      requests: this.requests, retries: this.retries, ...fields });
  }
}

/** Charset from the Content-Type header, else a BOM, else an HTML <meta> declaration in the first 4 KB. */
export function detectCharset(body: Uint8Array, contentType: string | null): string {
  const header = contentType?.match(/charset\s*=\s*["']?([\w.:-]+)/i)?.[1];
  if (header) return header.toLowerCase();
  if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) return 'utf-8';
  // One byte per code unit keeps ASCII markup readable whatever the real encoding is.
  const head = String.fromCharCode(...body.subarray(0, 4096));
  const meta = head.match(/<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i)?.[1];
  return (meta || 'utf-8').toLowerCase();
}

export function decodeBody(body: Uint8Array, contentType: string | null): string {
  try { return new TextDecoder(detectCharset(body, contentType)).decode(body); }
  catch { return new TextDecoder().decode(body); } // Unknown label: keep the previous UTF-8 behaviour.
}

const TRANSIENT_HTTP = new Set([429, 502, 503, 504]);
export const MAX_REQUEST_ATTEMPTS = 2;
export const MAX_BACKOFF_MS = 1_000;
export const REQUEST_TIMEOUT_MS = 12_000;

export async function requestText(url: string | URL, init: RequestInit, trace: SourceTrace, kind: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<{ response: Response; text: string }> {
  for (let attempt = 0; attempt < MAX_REQUEST_ATTEMPTS; attempt++) {
    const remaining = trace.deadline - Date.now();
    // Out of time, or one request short of what the platform refuses: leave the source for the next run instead of calling it broken.
    if (remaining < 100 || trace.budget.requests >= MAX_RUN_REQUESTS + 2) throw new CheckError('CHECK_BUDGET_EXHAUSTED');
    const controller = new AbortController();
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryAfter: number | null = null;
    let responseStatus: number | null = null;
    let accounted = false;
    trace.requests++; trace.budget.requests++;
    try {
      const result = await Promise.race([
        (async () => {
          const response = await fetch(url, { ...init, signal: controller.signal });
          responseStatus = response.status;
          trace.httpStatus = response.status;
          if (TRANSIENT_HTTP.has(response.status)) {
            const header = response.headers.get('retry-after');
            if (header) retryAfter = /^\d+$/.test(header) ? Number(header) * 1_000 : Math.max(0, Date.parse(header) - Date.now());
            await response.body?.cancel();
            throw new CheckError(`HTTP_${response.status}`, response.status, true);
          }
          const reader = response.body?.getReader();
          const chunks: Uint8Array[] = []; let bytes = 0;
          if (reader) {
            try {
              while (true) {
                const chunk = await reader.read();
                if (chunk.done) break;
                bytes += chunk.value.byteLength;
                if (bytes > 1_500_000) { await reader.cancel(); throw new CheckError('RESPONSE_TOO_LARGE', response.status); }
                chunks.push(chunk.value);
              }
            } finally { reader.releaseLock(); }
          }
          const body = new Uint8Array(bytes); let offset = 0;
          for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
          return { response, text: decodeBody(body, response.headers.get('content-type')) };
        })(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => {
          const budgetLimited = remaining < timeoutMs;
          reject(new CheckError(budgetLimited ? 'CHECK_BUDGET_EXHAUSTED' : 'FETCH_TIMEOUT', responseStatus, !budgetLimited));
          controller.abort();
        }, Math.min(timeoutMs, remaining)); }),
      ]);
      trace.log('source_request', { requestKind: kind, attempt: attempt + 1, httpStatus: result.response.status, elapsedMs: Date.now() - started });
      return result;
    } catch (error) {
      const failure = checkError(error);
      clearTimeout(timer);
      trace.requestMs += Date.now() - started;
      accounted = true;
      trace.httpStatus = failure.httpStatus;
      trace.log('source_request', { requestKind: kind, attempt: attempt + 1, errorCode: failure.code, httpStatus: failure.httpStatus, elapsedMs: Date.now() - started });
      const delay = retryAfter ?? 250 * (attempt + 1);
      // A long Retry-After means defer to the next natural check, not retry too early.
      if (!failure.transient || attempt + 1 >= MAX_REQUEST_ATTEMPTS || trace.budget.retriesLeft <= 0 || !Number.isFinite(delay) || delay > MAX_BACKOFF_MS || Date.now() + delay + 100 >= trace.deadline) throw failure;
      trace.budget.retriesLeft--; trace.budget.retries++; trace.retries++;
      await new Promise((resolve) => setTimeout(resolve, delay));
    } finally {
      clearTimeout(timer);
      if (!accounted) trace.requestMs += Date.now() - started;
    }
  }
  throw new CheckError('CHECK_FAILED');
}
