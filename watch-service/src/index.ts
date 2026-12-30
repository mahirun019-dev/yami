import { classifyChange, classifyFetchFailure, compareSnapshots, detectMynaviEntryStatus, evaluateIdentity, fetchMixiRecruitmentPosts, fetchPage, findPlatformSharedChanges, hasCompatibleSnapshot, inspectOfficialEntryStatus, inspectRecruitmentContent, isMixiRecruitmentListingUrl, normalizeUrl, parseMixiNewGraduatePosts, previewSource, serializeSnapshot, sha256 } from './monitor';
import type { MixiRecruitmentPost, MynaviEntryDetection, RecruitmentAnalysis, SharedChangeCandidate, SnapshotChange } from './monitor';
import type { Env, EventType, MynaviEntryStatus, SourceHealthStatus, SourceType, TargetRow } from './types';
import { CheckError, SourceTrace, checkError, runBudget } from './reliability';

const json = (body: unknown, status = 200, origin = '*') => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS', vary: 'Origin' } });

export const SESSION_MS = 30 * 864e5;
/** A session in use is renewed at most this often, so polling does not write on every request. */
export const SESSION_RENEW_MS = 864e5;

/** `renews`: using the session keeps it going for another SESSION_MS. Not for a scheduled run's own short one. */
async function authenticate(request: Request, env: Env, renews: boolean) {
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
  if (!token) return false;
  const hash = await sha256(token);
  const row = await env.DB.prepare('SELECT expires_at FROM sessions WHERE token_hash=?').bind(hash).first<{ expires_at: string }>();
  const now = Date.now();
  if (!row || row.expires_at <= new Date(now).toISOString()) return false;
  if (renews && row.expires_at < new Date(now + SESSION_MS - SESSION_RENEW_MS).toISOString()) {
    try { await env.DB.prepare('UPDATE sessions SET expires_at=? WHERE token_hash=?').bind(new Date(now + SESSION_MS).toISOString(), hash).run(); }
    catch { console.error({ event: 'SESSION_RENEW_FAILED' }); }
  }
  return true;
}

export const LOGIN_WINDOW_MS = 15 * 60_000;
export const LOGIN_MAX_FAILURES_PER_CLIENT = 5;
export const LOGIN_MAX_FAILURES_TOTAL = 50;

// Returns null when the limiter is unavailable (e.g. migration 0005 not applied yet): login then fails open.
async function loginFailures(env: Env, client: string, since: string) {
  try {
    await env.DB.prepare('DELETE FROM login_attempts WHERE attempted_at<?').bind(since).run();
    return await env.DB.prepare('SELECT (SELECT COUNT(*) FROM login_attempts WHERE client_hash=? AND attempted_at>=?) AS client_failures,(SELECT COUNT(*) FROM login_attempts WHERE attempted_at>=?) AS total_failures')
      .bind(client, since, since).first<{ client_failures: number; total_failures: number }>();
  } catch {
    console.error({ event: 'LOGIN_RATE_LIMIT_UNAVAILABLE' });
    return null;
  }
}

async function createSession(request: Request, env: Env, origin: string) {
  let code: unknown;
  try { ({ code } = await request.json<{ code?: string }>()); } catch { return json({ error: 'INVALID_INPUT' }, 400, origin); }
  const now = new Date();
  const since = new Date(now.getTime() - LOGIN_WINDOW_MS).toISOString();
  const client = await sha256(`login|${request.headers.get('cf-connecting-ip') || 'unknown'}`);
  const failures = await loginFailures(env, client, since);
  if (failures && (Number(failures.client_failures) >= LOGIN_MAX_FAILURES_PER_CLIENT || Number(failures.total_failures) >= LOGIN_MAX_FAILURES_TOTAL)) {
    const limited = json({ error: 'RATE_LIMITED' }, 429, origin);
    limited.headers.set('retry-after', String(LOGIN_WINDOW_MS / 1000));
    return limited;
  }
  const requestCode = typeof code === 'string' ? code.trim() : '';
  const configuredCode = typeof env.WATCH_ACCESS_CODE === 'string' ? env.WATCH_ACCESS_CODE.trim() : '';
  const matches = Boolean(requestCode && configuredCode && (await sha256(requestCode)) === (await sha256(configuredCode)));
  if (!matches) {
    if (failures) {
      try { await env.DB.prepare('INSERT INTO login_attempts(id,client_hash,attempted_at) VALUES(?,?,?)').bind(crypto.randomUUID(), client, now.toISOString()).run(); }
      catch { console.error({ event: 'LOGIN_ATTEMPT_WRITE_FAILED' }); }
    }
    return json({ error: 'AUTH_FAILED' }, 401, origin);
  }
  if (failures) {
    try { await env.DB.prepare('DELETE FROM login_attempts WHERE client_hash=?').bind(client).run(); } catch { /* The window expires on its own. */ }
  }
  try { await env.DB.prepare('DELETE FROM sessions WHERE expires_at<?').bind(now.toISOString()).run(); } catch { /* Expired sessions are already rejected by authenticate(). */ }
  const token = crypto.randomUUID() + crypto.randomUUID();
  const expires = new Date(now.getTime() + SESSION_MS).toISOString();
  await env.DB.prepare('INSERT INTO sessions(token_hash,expires_at,created_at) VALUES(?,?,?)').bind(await sha256(token), expires, now.toISOString()).run();
  return json({ token, expiresAt: expires }, 201, origin);
}

const titles: Record<string, string> = {
  entry_open: 'エントリー受付が開始された可能性があります', mynavi_entry_open: 'エントリー受付が開始されました', briefing_open: '説明会情報が更新されました', internship_open: 'インターン情報が更新されました', deadline_changed: '締切情報の更新を検出しました', selection_updated: '選考情報の更新を検出しました', job_info_updated: '募集要項の更新を検出しました', recruitment_closed: '募集終了に関する更新を検出しました', other_recruitment_update: '採用情報の更新を検出しました'
};

const CHECK_LEASE_MS = 120_000;

type PendingEvent = {
  id: string;
  type: EventType;
  title: string;
  summary: string;
  beforeExcerpt: string;
  afterExcerpt: string;
  sourceUrl: string;
  contentHash: string;
  change: SnapshotChange;
  sharedCandidate: SharedChangeCandidate;
};

type PendingCheck = {
  trace: SourceTrace;
  target: TargetRow;
  lease: string;
  checkedAt: string;
  status: number;
  fetchedUrl: string;
  analysis: RecruitmentAnalysis;
  snapshot: string;
  hash: string;
  previousSnapshotHash: string | null;
  baseline: boolean;
  event: PendingEvent | null;
  runId: string;
  healthStatus: SourceHealthStatus;
  healthDetail: string | null;
  detectedCompanyName: string | null;
  snapshotUrl: string;
  snapshotSourceType: SourceType;
  entryDetection?: MynaviEntryDetection;
  /** The entry opened: told besides whatever else changed on the page. */
  entryEvent?: PendingEvent | null;
};

type SourceInspection = {
  healthStatus: SourceHealthStatus;
  healthDetail: string | null;
  detectedCompanyName: string | null;
  fetchedUrl: string;
  httpStatus: number;
  analysis: RecruitmentAnalysis;
  snapshot: string;
  hash: string;
  html: string;
};

async function inspectSource(target: Pick<TargetRow, 'url' | 'source_type' | 'company_name'>, trace = new SourceTrace({ id: 'inspection', company_id: 'inspection', source_type: target.source_type }, crypto.randomUUID())): Promise<SourceInspection | { healthStatus: SourceHealthStatus; healthDetail: string; detectedCompanyName: null; fetchedUrl: string; httpStatus: number | null; transient?: boolean; internal?: boolean }> {
  let httpStatus: number | null = null;
  const analyze = (html: string, url: string) => {
    trace.stage = 'extraction';
    const started = Date.now();
    try { return inspectRecruitmentContent(html, target.source_type, url, target.company_name); }
    finally { trace.extractionMs += Date.now() - started; trace.log('source_stage'); }
  };
  try {
    const fetched = await fetchPage(target.url, trace);
    httpStatus = fetched.status;
    let analysis: RecruitmentAnalysis;
    if (target.source_type === 'official' && isMixiRecruitmentListingUrl(fetched.url)) {
      const payload = await fetchMixiRecruitmentPosts(fetched.url, trace);
      trace.stage = 'extraction';
      const extractionStarted = Date.now();
      const posts = parseMixiNewGraduatePosts(fetched.html, payload);
      trace.extractionMs += Date.now() - extractionStarted;
      if (!posts.length) throw new Error('INSUFFICIENT_PUBLIC_CONTENT');
      if (posts.length > 12) throw new Error('MIXI_JOB_COUNT_LIMIT');
      const details = [];
      for (const post of posts) {
        trace.stage = 'fetch';
        const page = await fetchPage(post.url, trace);
        details.push({ post, page, analysis: analyze(page.html, page.url) });
      }
      const failed = details.find(({ analysis: detailAnalysis }) => evaluateIdentity(detailAnalysis) || !detailAnalysis.valid);
      if (failed) {
        analysis = failed.analysis;
        httpStatus = failed.page.status;
      } else {
        analysis = combineMixiJobAnalyses(details);
      }
    } else {
      analysis = analyze(fetched.html, fetched.url);
    }
    trace.stage = 'identity_validation';
    const healthStatus = evaluateIdentity(analysis) || 'healthy';
    const healthDetail = healthStatus === 'identity_mismatch'
      ? 'IDENTITY_MISMATCH'
      : healthStatus === 'needs_review'
        ? 'IDENTITY_UNVERIFIED'
        : healthStatus === 'extraction_failed'
          ? 'INSUFFICIENT_PUBLIC_CONTENT'
          : null;
    const snapshot = serializeSnapshot(analysis);
    if (healthStatus === 'extraction_failed') trace.stage = 'extraction';
    trace.log('source_stage', { healthStatus, errorCode: healthDetail });
    return { healthStatus, healthDetail, detectedCompanyName: analysis.detectedCompanyName, fetchedUrl: fetched.url, httpStatus: httpStatus ?? fetched.status, analysis, snapshot, hash: await sha256(snapshot), html: fetched.html };
  } catch (error) {
    const failure = checkError(error, trace.stage);
    const healthDetail = failure.code;
    trace.log('source_stage', { errorCode: healthDetail, httpStatus: failure.httpStatus });
    return { healthStatus: classifyFetchFailure(healthDetail), healthDetail, detectedCompanyName: null, fetchedUrl: target.url, httpStatus: error instanceof CheckError ? failure.httpStatus : trace.httpStatus ?? httpStatus, transient: failure.transient, internal: healthDetail === 'CHECK_BUDGET_EXHAUSTED' };
  }
}

function combineMixiJobAnalyses(jobs: Array<{ post: MixiRecruitmentPost; page: { url: string; html: string; status: number }; analysis: RecruitmentAnalysis }>): RecruitmentAnalysis {
  const sections = jobs.flatMap(({ post, analysis }) => analysis.sections.map((section) => ({
    ...section,
    label: `募集要項 / ${post.title} / ${section.label}`,
    selector: `mixi-post-${post.id}:${section.selector}`,
  })));
  const lines = [...new Set(sections.flatMap((section) => section.lines))];
  const rawLines = jobs.flatMap(({ analysis }) => analysis.rawLines);
  const ignored = Object.assign({}, ...jobs.map(({ analysis }) => analysis.ignored));
  return {
    adapter: 'mixi-wp-json-v1', selector: 'mixi-new-graduate-jobs', rawTextLength: jobs.reduce((sum, job) => sum + job.analysis.rawTextLength, 0),
    cleanedTextLength: lines.join('\n').length, recruitmentTextLength: jobs.reduce((sum, job) => sum + job.analysis.recruitmentTextLength, 0),
    highConfidenceLines: [...new Set(jobs.flatMap(({ analysis }) => analysis.highConfidenceLines))],
    text: lines.join('\n'), sections, excludedSections: jobs.flatMap(({ analysis }) => analysis.excludedSections),
    identityMatched: true, detectedCompanyName: '株式会社MIXI', rawLines, ignored, valid: jobs.length > 0 && jobs.every(({ analysis }) => analysis.valid),
    entry: jobs.find(({ analysis }) => analysis.entry)?.analysis.entry,
  };
}

function healthNotification(target: TargetRow, status: Exclude<SourceHealthStatus, 'healthy' | 'source_changed'>, detail: string | null, detectedName: string | null) {
  const mismatch = status === 'identity_mismatch';
  const title = '監視先を確認してください';
  const summary = mismatch
    ? `登録企業「${target.company_name}」と監視先の企業名${detectedName ? `「${detectedName}」` : ''}が一致しません。`
    : detail === 'LOGIN_REQUIRED' || detail === 'ACCESS_RESTRICTED'
      ? '監視先ページへのアクセスにログインまたは追加の権限が必要です。'
      : detail === 'INSUFFICIENT_PUBLIC_CONTENT'
        ? '監視先から企業固有の採用情報を確認できませんでした。'
        : detail === 'ROBOTS_DISALLOWED' || detail === 'ROBOTS_POLICY_UNVERIFIABLE'
          ? '監視先の取得可否を確認できないため、内容の更新チェックを停止しています。'
          : status === 'unreachable'
            ? '監視先ページにアクセスできないため、内容の更新チェックを停止しています。'
            : '登録企業との一致または採用情報の取得を確認できないため、内容の更新チェックを停止しています。';
  return { title, summary };
}

async function recordHealthTransition(env: Env, target: TargetRow, next: SourceHealthStatus, detail: string | null, detectedName: string | null, checkedAt: string) {
  const previous = target.health_status || null;
  if (previous === next || next === 'healthy' || next === 'source_changed') return;
  if (!previous) {
    const lastHealthEvent = await env.DB.prepare("SELECT after_excerpt FROM watch_events WHERE watch_target_id=? AND event_type IN ('source_health_issue','source_health_recovered') ORDER BY detected_at DESC LIMIT 1")
      .bind(target.id).first<{ after_excerpt: string | null }>();
    if (lastHealthEvent?.after_excerpt === next) return;
  }
  const copy = healthNotification(target, next, detail, detectedName);
  const contentHash = await sha256(`${target.id}|${previous || 'unverified'}|${next}|${checkedAt}`);
  await env.DB.prepare(`INSERT OR IGNORE INTO watch_events(id,company_id,company_name,watch_target_id,event_type,title,summary,before_excerpt,after_excerpt,detected_at,source_url,source_type,read,content_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?, ?,0,?)`)
    .bind(crypto.randomUUID(), target.company_id, target.company_name, target.id, 'source_health_issue', copy.title, copy.summary, previous || 'unverified', next, checkedAt, target.url, target.source_type, contentHash).run();
}

function eventSummary(change: SnapshotChange, type: EventType): string {
  if (/説明会|セミナー/.test(change.sectionLabel)) return '説明会の内容または日程に変更がありました。';
  if (/募集要項|採用データ|応募資格|勤務条件|勤務地|待遇|福利厚生|初任給|給与|休日|休暇/.test(change.sectionLabel)) return '募集要項に変更がありました。';
  if (/選考/.test(change.sectionLabel)) return '選考情報に変更がありました。';
  const line = change.added[0]?.text || change.removed[0]?.text;
  return line ? `「${line.slice(0, 100)}」という採用情報の変更を検出しました。` : titles[type];
}

function buildPendingEvent(target: TargetRow, fetchedUrl: string, hash: string, change: SnapshotChange, runId: string): PendingEvent {
  const changedLines = change.added.length ? change.added.map((item) => item.text) : change.removed.map((item) => item.text);
  const type = classifyChange(changedLines, change.sectionLabel);
  const hostname = new URL(fetchedUrl).hostname;
  return {
    id: crypto.randomUUID(),
    type,
    title: titles[type],
    summary: eventSummary(change, type),
    beforeExcerpt: change.beforeExcerpt.slice(0, 1000),
    afterExcerpt: change.afterExcerpt.slice(0, 1000),
    sourceUrl: fetchedUrl,
    contentHash: hash,
    change,
    sharedCandidate: {
      targetId: target.id,
      companyId: target.company_id,
      host: hostname,
      selector: change.selector,
      sectionKey: change.sectionKey,
      scope: change.scope,
      text: change.sharedChange,
      runId,
    },
  };
}

const NOT_OPEN = ['unavailable', 'reservation', 'briefing', 'closed'];

/** The last definite "not open yet", kept through checks that could not tell (`after:closed` in the signal). */
function lastNotOpen(target: TargetRow): string | null {
  const status = target.entry_status === 'needs_review' ? target.entry_signal?.match(/^after:(\w+)$/)?.[1] : target.entry_status;
  return status && NOT_OPEN.includes(status) ? status : null;
}

/** What to store: nothing when a page it depends on was not read, so that the last known state stands. */
function entryToStore(target: TargetRow, detection: MynaviEntryDetection | undefined): MynaviEntryDetection | undefined {
  if (!detection) return undefined;
  if (detection.incomplete) return target.entry_status ? undefined : { status: 'needs_review', url: null, signal: detection.signal };
  const before = detection.status === 'needs_review' ? lastNotOpen(target) : null;
  return before ? { ...detection, signal: `after:${before}` } : detection;
}

/** Only a definite "not open yet" makes an open entry news. After needs_review/unknown, or a page that belonged to
 * another company, the detector merely recognised what may have been open for months. */
async function officialEntryEvent(target: TargetRow, detection: MynaviEntryDetection | undefined, fetchedUrl: string, runId: string, now: string): Promise<PendingEvent | null> {
  const before = lastNotOpen(target);
  if (detection?.status !== 'open' || !before || target.health_status === 'identity_mismatch') return null;
  const signal = detection.signal || 'open';
  return {
    id: crypto.randomUUID(),
    type: 'entry_open',
    title: titles.entry_open,
    summary: '公式サイトでエントリー受付が確認されました。',
    beforeExcerpt: before,
    afterExcerpt: signal,
    sourceUrl: detection.url || fetchedUrl,
    contentHash: await sha256(`${target.id}|official-entry|${before}|open|${now}`),
    change: { added: [], removed: [], normalizedAdded: [], normalizedRemoved: [], beforeExcerpt: before, afterExcerpt: signal, sectionLabel: 'エントリー', selector: 'official-entry', scope: 'company', sectionKey: 'company:official-entry', sharedChange: '' },
    sharedCandidate: { targetId: target.id, companyId: target.company_id, host: new URL(fetchedUrl).hostname, selector: 'official-entry', sectionKey: 'company:official-entry', scope: 'company', text: '', runId },
  };
}

function insertEvent(env: Env, target: TargetRow, event: PendingEvent, checkedAt: string, lease: string) {
  return env.DB.prepare(`INSERT OR IGNORE INTO watch_events(id,company_id,company_name,watch_target_id,event_type,title,summary,before_excerpt,after_excerpt,detected_at,source_url,source_type,read,content_hash) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,0,? FROM watch_targets WHERE id=? AND lease_until=? AND enabled=1`)
    .bind(event.id, target.company_id, target.company_name, target.id, event.type, event.title, event.summary, event.beforeExcerpt, event.afterExcerpt, checkedAt, event.sourceUrl, target.source_type, event.contentHash, target.id, lease);
}

function logCheck(check: PendingCheck, decision: string, _notificationDiff: unknown = null) {
  check.trace.log('source_complete', { decision, healthStatus: check.healthStatus, completed: !decision.endsWith('failed'), errorCode: decision.endsWith('failed') ? decision.replace(/-/g, '_').toUpperCase() : null });
}

async function markTargetUnhealthy(env: Env, target: TargetRow, lease: string, checkedAt: string, httpStatus: number | null, healthStatus: SourceHealthStatus, detail: string, detectedName: string | null = null, trace?: SourceTrace, transient = false) {
  const previousTransient = checkError(new Error(target.health_detail || 'NONE')).transient;
  const natural = Boolean(trace?.natural);
  const count = transient ? (previousTransient ? target.transient_failure_count || 0 : 0) + (natural && target.health_failure_run_id !== trace?.runId ? 1 : 0) : 0;
  const notified = previousTransient && transient ? target.health_alerted_at || null : null;
  let alert = transient ? natural && count >= 2 && !notified : target.health_status !== healthStatus || previousTransient;
  if (!target.health_status && alert) {
    const legacy = await env.DB.prepare("SELECT after_excerpt FROM watch_events WHERE watch_target_id=? AND event_type IN ('source_health_issue','source_health_recovered') ORDER BY detected_at DESC LIMIT 1").bind(target.id).first<{ after_excerpt: string | null }>();
    if (legacy?.after_excerpt === healthStatus) alert = false;
  }
  const update = env.DB.prepare("UPDATE watch_targets SET status='error',last_checked_at=?,last_http_status=?,last_error=?,health_status=?,health_checked_at=?,health_detail=?,detected_company_name=?,transient_failure_count=?,health_failure_run_id=?,health_alerted_at=?,lease_until=NULL,updated_at=? WHERE id=? AND lease_until=? AND enabled=1")
    .bind(checkedAt, httpStatus, detail, healthStatus, checkedAt, detail, detectedName, count, natural ? trace!.runId : target.health_failure_run_id || null, alert ? checkedAt : notified, checkedAt, target.id, lease);
  trace && (trace.stage = 'persistence');
  if (alert && healthStatus !== 'healthy' && healthStatus !== 'source_changed') {
    const copy = healthNotification(target, healthStatus, detail, detectedName);
    const incident = transient ? target.health_failure_run_id || trace!.runId : checkedAt;
    const hash = await sha256(`${target.id}|${healthStatus}|${incident}`);
    const insert = env.DB.prepare(`INSERT OR IGNORE INTO watch_events(id,company_id,company_name,watch_target_id,event_type,title,summary,before_excerpt,after_excerpt,detected_at,source_url,source_type,read,content_hash) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,0,? FROM watch_targets WHERE id=? AND lease_until=? AND enabled=1`)
      .bind(crypto.randomUUID(), target.company_id, target.company_name, target.id, 'source_health_issue', copy.title, copy.summary, target.health_status || 'unverified', healthStatus, checkedAt, target.url, target.source_type, hash, target.id, lease);
    // The alert marker and event commit together, so write failures remain retryable.
    await env.DB.batch([insert, update]);
    trace && (trace.stage = 'notification');
    trace?.log('source_health_alert', { healthStatus, errorCode: detail });
  } else await update.run();
}

async function finalizeCheck(env: Env, check: PendingCheck, sharedChanges: Set<string>) {
  check.trace.stage = 'notification';
  const event = check.event;
  const shared = Boolean(event && sharedChanges.has(check.target.id));
  let decision = check.baseline ? 'baseline-created-or-rebuilt' : event ? (shared ? 'platform-shared-ignored' : 'notification') : 'no-meaningful-diff';
  let notificationDiff: unknown = null;
  try { await recordHealthTransition(env, check.target, check.healthStatus, check.healthDetail, check.detectedCompanyName, check.checkedAt); }
  catch { check.trace.log('source_stage', { errorCode: 'SOURCE_HEALTH_EVENT_WRITE_FAILED' }); }
  const news = [...(event && !shared ? [event] : []), ...(check.entryEvent ? [check.entryEvent] : [])];
  if (news.length) {
    try {
      // Together, so that a retry after a failed write cannot repeat one of them.
      const inserted = await env.DB.batch(news.map((item) => insertEvent(env, check.target, item, check.checkedAt, check.lease)));
      if (!inserted.some((result) => result.meta.changes)) decision = 'notification-deduplicated';
      else { decision = 'notification'; notificationDiff = { types: news.map((item) => item.type) }; }
    } catch {
      await env.DB.prepare("UPDATE watch_targets SET status='error',last_checked_at=?,last_http_status=?,last_error='EVENT_WRITE_FAILED',lease_until=NULL,updated_at=? WHERE id=? AND lease_until=? AND enabled=1")
        .bind(check.checkedAt, check.status, check.checkedAt, check.target.id, check.lease).run();
      logCheck(check, 'event-write-failed');
      return;
    }
  }
  try {
    check.trace.stage = 'persistence';
    const storedStatus = check.healthStatus === 'healthy' || check.healthStatus === 'source_changed' ? 'active' : 'error';
    const entry = check.entryDetection;
    const entrySql = entry
      ? ",entry_status=?,entry_status_changed_at=CASE WHEN entry_status IS NULL OR entry_status<>? THEN ? ELSE entry_status_changed_at END,entry_last_checked_at=?,entry_url=?,entry_signal=?"
      : '';
    const entryBinds = entry ? [entry.status, entry.status, check.checkedAt, check.checkedAt, entry.url, entry.signal] : [];
    const stored = await env.DB.prepare(`UPDATE watch_targets SET status=?,last_checked_at=?,last_success_at=?,last_http_status=?,last_hash=?,last_error=?,snapshot=?,snapshot_url=?,snapshot_source_type=?,health_status=?,health_checked_at=?,health_detail=?,detected_company_name=?,transient_failure_count=0,health_failure_run_id=NULL,health_alerted_at=NULL,lease_until=NULL,updated_at=?${entrySql} WHERE id=? AND lease_until=? AND enabled=1`)
      .bind(storedStatus, check.checkedAt, check.checkedAt, check.status, check.hash, check.healthStatus === 'healthy' || check.healthStatus === 'source_changed' ? null : check.healthDetail, check.snapshot, check.snapshotUrl, check.snapshotSourceType, check.healthStatus, check.checkedAt, check.healthDetail, check.detectedCompanyName, check.checkedAt, ...entryBinds, check.target.id, check.lease).run();
    if (!stored.meta.changes) { check.trace.log('source_complete', { completed: false, decision: 'lease-lost' }); return; }
  } catch {
    // Persistence failures are internal errors, not evidence that the source broke.
    check.trace.log('source_stage', { errorCode: 'SNAPSHOT_WRITE_FAILED' });
    logCheck(check, 'snapshot-write-failed', notificationDiff);
    return;
  }
  logCheck(check, decision, notificationDiff);
}

async function finalizeMynaviEntryCheck(
  env: Env,
  target: TargetRow,
  lease: string,
  checkedAt: string,
  httpStatus: number,
  fetchedUrl: string,
  detectedCompanyName: string | null,
  entryStatus: MynaviEntryStatus,
  entryUrl: string | null,
  entrySignal: string | null,
  recovering: boolean,
  trace: SourceTrace,
) {
  trace.stage = 'comparison';
  trace.log('source_stage');
  const current = await env.DB.prepare('SELECT entry_status FROM watch_targets WHERE id=? AND lease_until=? AND enabled=1')
    .bind(target.id, lease).first<{ entry_status: MynaviEntryStatus | null }>();
  if (!current) return;
  const previous = current.entry_status || null;
  const baseline = previous === null;
  // entry_status is only written by verified healthy checks, so the stored previous state stays valid
  // evidence across a fetch failure. A definite non-open state followed by open always notifies.
  let notify = !baseline && entryStatus === 'open' && ['unknown', 'unavailable', 'reservation', 'briefing', 'closed', 'needs_review'].includes(previous || '');
  // An uncertain previous state (detector could not decide, or the page belonged to another company)
  // may hide an earlier open state, so notify only if the user has never been told this source opened.
  const hiddenBefore = previous === 'unavailable' && target.entry_signal === 'HIDDEN_ENTRY';
  if (notify && (previous === 'needs_review' || hiddenBefore || recovering)) {
    const announced = await env.DB.prepare("SELECT id FROM watch_events WHERE watch_target_id=? AND event_type='mynavi_entry_open' LIMIT 1").bind(target.id).first<{ id: string }>();
    if (announced) notify = false;
  }
  const eventId = notify ? crypto.randomUUID() : null;
  const contentHash = notify ? await sha256(`${target.id}|${previous}|open|${checkedAt}`) : null;
  const update = env.DB.prepare(`UPDATE watch_targets SET status='active',last_checked_at=?,last_success_at=?,last_http_status=?,last_error=NULL,health_status='healthy',health_checked_at=?,health_detail=NULL,detected_company_name=?,entry_status=?,entry_status_changed_at=CASE WHEN entry_status IS NULL OR entry_status<>? THEN ? ELSE entry_status_changed_at END,entry_last_checked_at=?,entry_url=?,entry_signal=?,transient_failure_count=0,health_failure_run_id=NULL,health_alerted_at=NULL,lease_until=NULL,updated_at=? WHERE id=? AND lease_until=? AND enabled=1`)
    .bind(checkedAt, checkedAt, httpStatus, checkedAt, detectedCompanyName, entryStatus, entryStatus, checkedAt, checkedAt, entryUrl, entrySignal, checkedAt, target.id, lease);

  let decision = baseline ? 'mynavi-entry-baseline' : notify ? 'mynavi-entry-open-transition' : recovering ? 'mynavi-entry-recovery-baseline' : entryStatus === previous ? 'mynavi-entry-unchanged' : 'mynavi-entry-state-updated';
  try {
    trace.stage = 'persistence';
    if (notify && eventId && contentHash) {
      const insertEvent = env.DB.prepare(`INSERT OR IGNORE INTO watch_events(id,company_id,company_name,watch_target_id,event_type,title,summary,before_excerpt,after_excerpt,detected_at,source_url,source_type,read,content_hash)
        SELECT ?,?,?,?,?,?,?,?,?,?,?,?,0,? FROM watch_targets WHERE id=? AND entry_status=? AND entry_status_changed_at=? AND last_checked_at=? AND status='active'`)
        .bind(eventId, target.company_id, target.company_name, target.id, 'mynavi_entry_open', titles.mynavi_entry_open, 'マイナビでエントリーできるようになりました。', previous, entrySignal, checkedAt, fetchedUrl, 'mynavi', contentHash, target.id, 'open', checkedAt, checkedAt);
      const [updated, inserted] = await env.DB.batch([update, insertEvent]);
      if (!updated.meta.changes) decision = 'mynavi-entry-lease-lost';
      else if (!inserted.meta.changes) decision = 'mynavi-entry-event-deduplicated';
    } else {
      const updated = await update.run();
      if (!updated.meta.changes) decision = 'mynavi-entry-lease-lost';
    }
  } catch {
    trace.log('source_complete', { errorCode: 'MYNAVI_ENTRY_STATE_WRITE_FAILED', completed: false });
    try {
      await env.DB.prepare("UPDATE watch_targets SET status='error',last_checked_at=?,last_http_status=?,last_error='ENTRY_STATE_WRITE_FAILED',lease_until=NULL,updated_at=? WHERE id=? AND lease_until=? AND enabled=1")
        .bind(checkedAt, httpStatus, checkedAt, target.id, lease).run();
    } catch { /* A later scheduled run can retry after the lease expires. */ }
    return;
  }
  trace.log('source_complete', { healthStatus: 'healthy', completed: !decision.endsWith('lease-lost'), decision });
}

export async function checkTarget(env: Env, target: TargetRow, claimedLease?: string, batch?: PendingCheck[], runId: string = crypto.randomUUID(), healthOnly = false, trace = new SourceTrace(target, runId)) {
  const now = new Date().toISOString();
  const lease = claimedLease || new Date(Date.now() + CHECK_LEASE_MS).toISOString();
  if (!claimedLease) {
    const lock = await env.DB.prepare("UPDATE watch_targets SET status='checking',lease_until=?,updated_at=? WHERE id=? AND enabled=1 AND (lease_until IS NULL OR lease_until<?)")
      .bind(lease, now, target.id, now).run();
    if (!lock.meta.changes) { trace.log('source_complete', { completed: false, decision: 'lease-busy' }); return; }
  }
  trace.log('source_start');
  const inspection = await inspectSource(target, trace);
  if (trace.budget.waiting > 0) trace.budget.waiting -= 1;
  if (!('analysis' in inspection) || inspection.healthStatus !== 'healthy') {
    if ('internal' in inspection && inspection.internal) {
      await env.DB.prepare("UPDATE watch_targets SET status=?,lease_until=NULL WHERE id=? AND lease_until=? AND enabled=1")
        .bind(target.health_status && !['healthy', 'source_changed'].includes(target.health_status) ? 'error' : 'active', target.id, lease).run();
      trace.log('source_complete', { completed: false, errorCode: inspection.healthDetail, decision: 'deferred-budget' });
      return;
    }
    await markTargetUnhealthy(env, target, lease, now, inspection.httpStatus, inspection.healthStatus, inspection.healthDetail || 'HEALTH_VALIDATION_FAILED', inspection.detectedCompanyName, trace, 'transient' in inspection && Boolean(inspection.transient));
    trace.log('source_complete', { completed: true, healthStatus: inspection.healthStatus, errorCode: inspection.healthDetail, decision: 'diff-skipped' });
    return;
  }
  const { analysis, snapshot, hash, fetchedUrl, httpStatus, detectedCompanyName } = inspection;
  if (target.source_type === 'mynavi') {
    let detection;
    trace.stage = 'extraction';
    const started = Date.now();
    try { detection = detectMynaviEntryStatus(inspection.html, fetchedUrl); }
    catch (error) {
      detection = { status: 'needs_review' as const, url: null, signal: error instanceof Error ? error.name : 'DETECTOR_ERROR' };
    }
    trace.extractionMs += Date.now() - started;
    trace.log('source_stage');
    // Only an identity incident makes the stored Entry state uncertain; transient fetch failures do not.
    await finalizeMynaviEntryCheck(env, target, lease, now, httpStatus, fetchedUrl, detectedCompanyName, detection.status, detection.url, detection.signal, target.health_status === 'identity_mismatch', trace);
    return;
  }
  // A job platform's own apply form decides; any other company site is read for its entry links and notices.
  let officialEntry: MynaviEntryDetection | undefined = analysis.entry;
  if (!officialEntry && target.source_type === 'official') {
    trace.stage = 'extraction';
    const started = Date.now();
    try { officialEntry = await inspectOfficialEntryStatus(inspection.html, fetchedUrl, trace); }
    catch (error) {
      officialEntry = { status: 'needs_review', url: null, signal: error instanceof Error ? error.name : 'DETECTOR_ERROR' };
    }
    trace.extractionMs += Date.now() - started;
    trace.log('source_stage');
  }
  const compatible = hasCompatibleSnapshot(target.snapshot, analysis);
  const sourceChanged = Boolean(target.snapshot && ((target.snapshot_url && target.snapshot_url !== target.normalized_url) || (target.snapshot_source_type && target.snapshot_source_type !== target.source_type) || !compatible));
  const recovering = Boolean(target.health_status && target.health_status !== 'healthy');
  const healthStatus: SourceHealthStatus = sourceChanged && !recovering ? 'source_changed' : 'healthy';
  trace.stage = 'comparison';
  const baseline = !target.snapshot || !compatible || sourceChanged || target.snapshot_url !== target.normalized_url || target.snapshot_source_type !== target.source_type;
  const change = !baseline && !healthOnly ? compareSnapshots(target.snapshot, analysis) : null;
  const previousSnapshotHash = target.last_hash || (target.snapshot ? await sha256(target.snapshot) : null);
  let event = change && hash !== target.last_hash ? buildPendingEvent(target, fetchedUrl, hash, change, runId) : null;
  const entryEvent = await officialEntryEvent(target, officialEntry, fetchedUrl, runId, now);
  // The page's own wording of the same news.
  if (entryEvent && event?.type === 'entry_open') event = null;
  officialEntry = entryToStore(target, officialEntry);
  // A health-only inspection must not consume a real change before a business check.
  if (healthOnly && !baseline) {
    if (officialEntry) {
      // Storing the new state uses the opening up, so it is told here (「检查全部」 used to swallow it).
      const update = env.DB.prepare("UPDATE watch_targets SET status='active',health_status='healthy',health_checked_at=?,health_detail=NULL,last_error=NULL,entry_status=?,entry_status_changed_at=CASE WHEN entry_status IS NULL OR entry_status<>? THEN ? ELSE entry_status_changed_at END,entry_last_checked_at=?,entry_url=?,entry_signal=?,transient_failure_count=0,health_failure_run_id=NULL,health_alerted_at=NULL,lease_until=NULL WHERE id=? AND lease_until=? AND enabled=1")
        .bind(now, officialEntry.status, officialEntry.status, now, now, officialEntry.url, officialEntry.signal, target.id, lease);
      await env.DB.batch(entryEvent ? [insertEvent(env, target, entryEvent, now, lease), update] : [update]);
    } else {
      await env.DB.prepare("UPDATE watch_targets SET status='active',health_status='healthy',health_checked_at=?,health_detail=NULL,last_error=NULL,transient_failure_count=0,health_failure_run_id=NULL,health_alerted_at=NULL,lease_until=NULL WHERE id=? AND lease_until=? AND enabled=1").bind(now, target.id, lease).run();
    }
    trace.log('source_complete', { completed: true, decision: 'health-only-baseline-preserved', healthStatus: 'healthy' });
    return;
  }
  trace.log('source_stage', { decision: baseline ? 'initialize-baseline' : event ? 'change-detected' : 'unchanged' });
  const check: PendingCheck = { trace, target, lease, checkedAt: now, status: httpStatus, fetchedUrl, analysis, snapshot, hash, previousSnapshotHash, baseline, event, runId, healthStatus, healthDetail: healthStatus === 'source_changed' ? 'SOURCE_STRUCTURE_CHANGED' : null, detectedCompanyName, snapshotUrl: target.normalized_url, snapshotSourceType: target.source_type, entryDetection: officialEntry, entryEvent };
  if (batch && event) batch.push(check);
  else await finalizeCheck(env, check, new Set());
}

async function queueTargetCheck(env: Env, ctx: ExecutionContext, target: TargetRow) {
  const now = new Date().toISOString();
  const lease = new Date(Date.now() + CHECK_LEASE_MS).toISOString();
  const ready = await env.DB.prepare("UPDATE watch_targets SET status='checking',last_error=NULL,last_http_status=NULL,lease_until=?,updated_at=? WHERE id=? AND enabled=1 AND (lease_until IS NULL OR lease_until<?)")
    .bind(lease, now, target.id, now).run();
  if (!ready.meta.changes) return false;
  const current = await env.DB.prepare('SELECT * FROM watch_targets WHERE id=?').bind(target.id).first<TargetRow>();
  if (!current) return false;
  ctx.waitUntil(checkTarget(env, current, lease));
  return true;
}

/** MyNavi pages and company sites are checked in two runs half an hour apart: each run has its own allowance of requests. */
export const MYNAVI_CRON = '17 */6 * * *';
export const SITES_CRON = '47 */6 * * *';

export async function scheduled(env: Env, cron?: string) {
  const stored = await env.DB.prepare("SELECT * FROM watch_targets WHERE enabled=1 ORDER BY COALESCE(last_checked_at,'') ASC").all<TargetRow>();
  const rows = { results: stored.results.filter((target) => cron === MYNAVI_CRON ? target.source_type === 'mynavi' : cron === SITES_CRON ? target.source_type !== 'mynavi' : true) };
  const runId = crypto.randomUUID();
  const started = Date.now();
  const budget = runBudget();
  budget.waiting = rows.results.length;
  let completed = 0; let failed = 0; let processed = 0;
  console.info({ event: 'watch_run_start', runId, sources: rows.results.length });
  const batch: PendingCheck[] = [];
  for (let index = 0; index < rows.results.length; index += 4) await Promise.all(rows.results.slice(index, index + 4).map(async (target) => {
    const trace = new SourceTrace(target, runId, budget, true);
    try { await checkTarget(env, target, undefined, batch, runId, false, trace); if (trace.completed) completed++; }
    catch { failed++; trace.log('source_complete', { completed: false, errorCode: 'CHECK_INTERNAL_FAILED' }); }
    processed++;
    console.info({ event: 'watch_run_progress', runId, processed, completed, pendingComparison: batch.length, sources: rows.results.length, requests: budget.requests, retries: budget.retries, wallMs: Date.now() - started });
  }));
  const sharedChanges = findPlatformSharedChanges(batch.flatMap((check) => check.event ? [check.event.sharedCandidate] : []));
  for (const check of batch) {
    try { await finalizeCheck(env, check, sharedChanges); if (check.trace.completed) completed++; else failed++; }
    catch { failed++; check.trace.log('source_complete', { completed: false, errorCode: 'CHECK_INTERNAL_FAILED' }); }
  }
  console.info({ event: 'watch_run_complete', runId, sources: rows.results.length, completed, unfinished: rows.results.length - completed, internalFailures: failed, requests: budget.requests, retries: budget.retries, wallMs: Date.now() - started });
  if (failed || completed !== rows.results.length) throw new Error('WATCH_RUN_INCOMPLETE');
}

const RUN_PATH = '/api/scheduled-run';
const RUN_SESSION_MS = 5 * 60_000;

/** Cloudflare starts cron handlers wherever it has room, and some Japanese company sites drop connections from abroad.
 * `placement` only covers fetch handlers, so the run is handed to this Worker's own, with a session of its own.
 * Run here instead only when the hand-over was refused before anything started, never after a run that failed. */
export async function scheduledInJapan(env: Env, cron?: string) {
  if (!env.SELF) return scheduled(env, cron);
  const token = crypto.randomUUID() + crypto.randomUUID();
  const hash = await sha256(token);
  const now = Date.now();
  await env.DB.prepare('INSERT INTO sessions(token_hash,expires_at,created_at) VALUES(?,?,?)')
    .bind(hash, new Date(now + RUN_SESSION_MS).toISOString(), new Date(now).toISOString()).run();
  try {
    const response = await env.SELF.fetch(`https://careerflow-watch.internal${RUN_PATH}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ cron }),
    });
    console.info({ event: 'watch_run_placed', httpStatus: response.status, placement: response.headers.get('cf-placement') });
    if (response.status === 401 || response.status === 404) return await scheduled(env, cron);
    if (!response.ok) throw new Error('WATCH_RUN_INCOMPLETE');
  } finally {
    try { await env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(hash).run(); } catch { /* It expires on its own. */ }
  }
}

function healthCounts(results: Array<{ healthStatus: SourceHealthStatus }>) {
  return results.reduce<Record<SourceHealthStatus, number>>((counts, item) => {
    counts[item.healthStatus] += 1;
    return counts;
  }, { healthy: 0, identity_mismatch: 0, extraction_failed: 0, unreachable: 0, auth_required: 0, source_changed: 0, needs_review: 0 });
}

async function readOnlyHealthAudit(env: Env) {
  const rows = await env.DB.prepare('SELECT * FROM watch_targets WHERE enabled=1 ORDER BY company_name,source_type').all<TargetRow>();
  const results: Array<Record<string, unknown> & { healthStatus: SourceHealthStatus }> = [];
  for (let index = 0; index < rows.results.length; index += 3) {
    const group = await Promise.all(rows.results.slice(index, index + 3).map(async (target) => {
      const inspection = await inspectSource(target);
      const snapshotState = !target.snapshot
        ? 'missing'
        : target.snapshot_url !== target.normalized_url || target.snapshot_source_type !== target.source_type
          ? 'source_changed'
          : 'analysis' in inspection && hasCompatibleSnapshot(target.snapshot, inspection.analysis) ? 'compatible' : 'needs_rebuild';
      let hostname = '';
      try { hostname = new URL(target.url).hostname; } catch { /* Keep an empty host for invalid legacy URLs. */ }
      return {
        targetId: target.id,
        companyId: target.company_id,
        companyName: target.company_name,
        watchEnabled: Boolean(target.enabled),
        sourceType: target.source_type,
        monitoredUrl: target.url,
        hostname,
        healthStatus: inspection.healthStatus,
        healthDetail: inspection.healthDetail,
        detectedCompanyName: inspection.detectedCompanyName,
        pageAccessible: inspection.httpStatus !== null && inspection.httpStatus >= 200 && inspection.httpStatus < 400,
        extractionSucceeded: 'analysis' in inspection ? inspection.analysis.valid : false,
        snapshotState,
        previousHealthCheckedAt: target.health_checked_at || null,
        lastBusinessCheckAt: target.last_checked_at,
      };
    }));
    results.push(...group);
  }
  return { checkedAt: new Date().toISOString(), readOnly: true, counts: healthCounts(results), results };
}

async function runManualHealthChecks(env: Env, targets: TargetRow[], leases: Map<string, string>) {
  // One run, one allowance: the sources share DNS and robots answers as in a scheduled run.
  const runId = crypto.randomUUID();
  const budget = runBudget();
  budget.waiting = targets.length;
  for (let index = 0; index < targets.length; index += 3) {
    await Promise.all(targets.slice(index, index + 3).map((target) => {
      const lease = leases.get(target.id);
      return lease ? checkTarget(env, target, lease, undefined, runId, true, new SourceTrace(target, runId, budget)) : Promise.resolve();
    }));
  }
}

function sourceHealthPayload(inspection: Awaited<ReturnType<typeof inspectSource>>) {
  let hostname = '';
  try { hostname = new URL(inspection.fetchedUrl).hostname; } catch { /* Keep an empty host for invalid URLs. */ }
  return { status: inspection.healthStatus, detail: inspection.healthDetail, detectedCompanyName: inspection.detectedCompanyName, currentUrl: inspection.fetchedUrl, hostname };
}

export default {
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) { ctx.waitUntil(scheduledInJapan(env, event.cron)); },
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    const origin = request.headers.get('origin') || '';
    const allowed = origin === env.ALLOWED_ORIGIN || /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin);
    if (origin && !allowed) return json({ error: 'ORIGIN_DENIED' }, 403, 'null');
    if (request.method === 'OPTIONS') return json({}, 204, origin || env.ALLOWED_ORIGIN);
    if (url.pathname === '/api/session' && request.method === 'POST') return createSession(request, env, origin);
    if (!(await authenticate(request, env, url.pathname !== RUN_PATH))) return json({ error: 'UNAUTHORIZED' }, 401, origin);
    if (url.pathname === '/api/session' && request.method === 'DELETE') {
      const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') || '';
      await env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await sha256(token)).run();
      return json({}, 200, origin);
    }
    if (url.pathname === RUN_PATH && request.method === 'POST') {
      const { cron } = await request.json<{ cron?: string }>().catch(() => ({} as { cron?: string }));
      try { await scheduled(env, cron); } catch { return json({ error: 'WATCH_RUN_INCOMPLETE' }, 500, origin); }
      return json({}, 200, origin);
    }
    if (url.pathname === '/api/targets' && request.method === 'GET') {
      // Every unread event plus the latest read history, so an old unread notice never drops out of the feed.
      const [targets, events] = await Promise.all([env.DB.prepare('SELECT * FROM watch_targets ORDER BY created_at DESC').all(), env.DB.prepare('SELECT * FROM watch_events WHERE read=0 OR id IN (SELECT id FROM watch_events ORDER BY detected_at DESC LIMIT 100) ORDER BY detected_at DESC LIMIT 1000').all()]);
      return json({ targets: targets.results, events: events.results }, 200, origin);
    }
    if (url.pathname === '/api/health-check' && request.method === 'GET' && url.searchParams.get('dryRun') === '1') {
      return json(await readOnlyHealthAudit(env), 200, origin);
    }
    if (url.pathname === '/api/health-check' && request.method === 'POST') {
      const rows = await env.DB.prepare('SELECT * FROM watch_targets WHERE enabled=1 ORDER BY company_name,source_type').all<TargetRow>();
      const queuedIds: string[] = [];
      const leases = new Map<string, string>();
      const now = new Date().toISOString();
      for (const target of rows.results) {
        const lease = new Date(Date.now() + CHECK_LEASE_MS).toISOString();
        const lock = await env.DB.prepare("UPDATE watch_targets SET status='checking',lease_until=?,updated_at=? WHERE id=? AND enabled=1 AND (lease_until IS NULL OR lease_until<?)")
          .bind(lease, now, target.id, now).run();
        if (!lock.meta.changes) continue;
        const current = await env.DB.prepare('SELECT * FROM watch_targets WHERE id=?').bind(target.id).first<TargetRow>();
        if (!current) continue;
        queuedIds.push(target.id);
        leases.set(target.id, lease);
      }
      ctx.waitUntil(runManualHealthChecks(env, rows.results.filter((target) => leases.has(target.id)), leases));
      return json({ queued: queuedIds.length, queuedIds, total: rows.results.length }, 202, origin);
    }
    // Reads a pasted job link for a company not yet registered: no target is created and nothing is stored.
    if (url.pathname === '/api/preview' && request.method === 'POST') {
      const body = await request.json<{ url?: string }>().catch(() => ({} as { url?: string }));
      if (!body.url) return json({ error: 'INVALID_INPUT' }, 400, origin);
      let normalized: string;
      try { normalized = normalizeUrl(body.url); } catch (error) { return json({ error: error instanceof Error ? error.message : 'INVALID_URL' }, 400, origin); }
      const sourceType: SourceType = new URL(normalized).hostname.toLowerCase() === 'job.mynavi.jp' ? 'mynavi' : 'official';
      const inspected = await inspectSource({ url: normalized, source_type: sourceType, company_name: '' });
      if (!('analysis' in inspected)) return json({ error: inspected.healthDetail, url: normalized, sourceType }, 422, origin);
      return json({ url: normalized, sourceType, ...previewSource(inspected.html, inspected.fetchedUrl, inspected.analysis) }, 200, origin);
    }
    if (url.pathname === '/api/targets' && request.method === 'POST') {
      const body = await request.json<{ companyId?: string; companyName?: string; sourceType?: SourceType; label?: string; url?: string; confirmUnverified?: boolean }>();
      if (!body.companyId || !body.companyName || !['mynavi','official','other'].includes(body.sourceType || '') || !body.url) return json({ error: 'INVALID_INPUT' }, 400, origin);
      let normalized: string;
      try { normalized = normalizeUrl(body.url); } catch (error) { return json({ error: error instanceof Error ? error.message : 'INVALID_URL' }, 400, origin); }
      const existing = await env.DB.prepare('SELECT * FROM watch_targets WHERE company_id=? AND normalized_url=?').bind(body.companyId, normalized).first<TargetRow>();
      if (existing) {
        const queued = existing.enabled ? await queueTargetCheck(env, ctx, existing) : false;
        return json({ id: existing.id, duplicate: true, queued, status: queued ? 'checking' : existing.status, lastError: existing.last_error || null }, 200, origin);
      }
      const sourceType = body.sourceType as SourceType;
      const inspected = await inspectSource({ url: normalized, source_type: sourceType, company_name: body.companyName });
      if (inspected.healthStatus !== 'healthy' && !body.confirmUnverified) {
        return json({ error: 'SOURCE_HEALTH_CONFIRMATION_REQUIRED', sourceHealth: sourceHealthPayload(inspected) }, 422, origin);
      }
      const id = crypto.randomUUID(), now = new Date().toISOString();
      const healthy = inspected.healthStatus === 'healthy' && 'analysis' in inspected;
      let initialEntry: MynaviEntryDetection | null = null;
      if (healthy && 'html' in inspected && 'analysis' in inspected && sourceType === 'official') {
        try { initialEntry = inspected.analysis.entry ?? await inspectOfficialEntryStatus(inspected.html, inspected.fetchedUrl, new SourceTrace({ id, company_id: body.companyId, source_type: sourceType }, crypto.randomUUID())); }
        catch { initialEntry = { status: 'needs_review', url: null, signal: 'DETECTOR_ERROR' }; }
        if (initialEntry.incomplete) initialEntry = { status: 'needs_review', url: null, signal: initialEntry.signal };
      }
      const inserted = await env.DB.prepare("INSERT OR IGNORE INTO watch_targets(id,company_id,company_name,source_type,label,url,normalized_url,enabled,created_at,updated_at,status,last_checked_at,last_success_at,last_http_status,last_hash,last_error,snapshot,snapshot_url,snapshot_source_type,health_status,health_checked_at,health_detail,detected_company_name,entry_status,entry_status_changed_at,entry_last_checked_at,entry_url,entry_signal) VALUES(?,?,?,?,?,?,?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(id, body.companyId, body.companyName, sourceType, (body.label || '').trim(), normalized, normalized, now, now, healthy ? 'active' : 'error', now, healthy ? now : null, inspected.httpStatus, healthy && 'analysis' in inspected ? inspected.hash : null, healthy ? null : inspected.healthDetail, healthy && 'analysis' in inspected ? inspected.snapshot : null, healthy ? normalized : null, healthy ? sourceType : null, inspected.healthStatus, now, inspected.healthDetail, inspected.detectedCompanyName, initialEntry?.status ?? null, initialEntry ? now : null, initialEntry ? now : null, initialEntry?.url ?? null, initialEntry?.signal ?? null).run();
      const target = await env.DB.prepare('SELECT * FROM watch_targets WHERE company_id=? AND normalized_url=?').bind(body.companyId, normalized).first<TargetRow>();
      if (!target) return json({ error: 'TARGET_CREATE_FAILED' }, 500, origin);
      if (!inserted.meta.changes) return json({ id: target.id, duplicate: true, queued: false, status: target.status, lastError: target.last_error || null }, 200, origin);
      if (!healthy) {
        try { await recordHealthTransition(env, { ...target, health_status: null }, inspected.healthStatus, inspected.healthDetail, inspected.detectedCompanyName, now); }
        catch { console.error({ event: 'SOURCE_HEALTH_EVENT_WRITE_FAILED', sourceId: target.id, stage: 'notification' }); }
      }
      return json({ id: target.id, duplicate: false, queued: false, status: target.status, lastError: target.last_error || null, sourceHealth: sourceHealthPayload(inspected) }, 201, origin);
    }
    const match = url.pathname.match(/^\/api\/targets\/([^/]+)(?:\/(retry))?$/);
    if (match) {
      const id = match[1];
      if (request.method === 'DELETE') { await env.DB.prepare('DELETE FROM watch_targets WHERE id=?').bind(id).run(); return json({}, 200, origin); }
      if (request.method === 'PATCH') {
        const body = await request.json<{ enabled?: boolean; label?: string; url?: string; sourceType?: SourceType; confirmUnverified?: boolean }>();
        const current = await env.DB.prepare('SELECT * FROM watch_targets WHERE id=?').bind(id).first<TargetRow>();
        if (!current) return json({ error: 'NOT_FOUND' }, 404, origin);
        if (body.sourceType && !['mynavi','official','other'].includes(body.sourceType)) return json({ error: 'INVALID_SOURCE_TYPE' }, 400, origin);
        let normalized = current.normalized_url;
        try { if (body.url) normalized = normalizeUrl(body.url); } catch (error) { return json({ error: error instanceof Error ? error.message : 'INVALID_URL' }, 400, origin); }
        const sourceType = body.sourceType ?? current.source_type;
        const resetBaseline = normalized !== current.normalized_url || sourceType !== current.source_type;
        // An edit that does not mention enabled must keep a paused source paused.
        const enabled = typeof body.enabled === 'boolean' ? body.enabled : Boolean(current.enabled);
        if (resetBaseline) {
          const duplicate = await env.DB.prepare('SELECT * FROM watch_targets WHERE company_id=? AND normalized_url=?').bind(current.company_id, normalized).first<TargetRow>();
          if (duplicate && duplicate.id !== current.id) return json({ error: 'DUPLICATE_URL' }, 409, origin);
          const inspected = await inspectSource({ url: normalized, source_type: sourceType, company_name: current.company_name });
          if (inspected.healthStatus !== 'healthy' && !body.confirmUnverified) {
            return json({ error: 'SOURCE_HEALTH_CONFIRMATION_REQUIRED', sourceHealth: sourceHealthPayload(inspected) }, 422, origin);
          }
          const healthy = inspected.healthStatus === 'healthy' && 'analysis' in inspected;
          const verified = healthy && 'analysis' in inspected ? inspected : null;
          const now = new Date().toISOString();
          let updatedEntry: MynaviEntryDetection | null = null;
          if (verified && sourceType === 'official') {
            try { updatedEntry = verified.analysis.entry ?? await inspectOfficialEntryStatus(verified.html, verified.fetchedUrl, new SourceTrace({ id, company_id: current.company_id, source_type: sourceType }, crypto.randomUUID())); }
            catch { updatedEntry = { status: 'needs_review', url: null, signal: 'DETECTOR_ERROR' }; }
            if (updatedEntry.incomplete) updatedEntry = { status: 'needs_review', url: null, signal: updatedEntry.signal };
          }
          try { await recordHealthTransition(env, current, inspected.healthStatus, inspected.healthDetail, inspected.detectedCompanyName, now); }
          catch { console.error({ event: 'SOURCE_HEALTH_EVENT_WRITE_FAILED', sourceId: current.id, stage: 'notification' }); }
          await env.DB.prepare("UPDATE watch_targets SET enabled=?,status=?,last_error=?,last_http_status=?,lease_until=NULL,label=?,url=?,normalized_url=?,source_type=?,last_checked_at=?,last_success_at=CASE WHEN ?=1 THEN ? ELSE last_success_at END,last_hash=CASE WHEN ?=1 THEN ? ELSE last_hash END,snapshot=CASE WHEN ?=1 THEN ? ELSE snapshot END,snapshot_url=CASE WHEN ?=1 THEN ? ELSE snapshot_url END,snapshot_source_type=CASE WHEN ?=1 THEN ? ELSE snapshot_source_type END,health_status=?,health_checked_at=?,health_detail=?,detected_company_name=?,entry_status=?,entry_status_changed_at=?,entry_last_checked_at=?,entry_url=?,entry_signal=?,updated_at=? WHERE id=?")
            .bind(enabled ? 1 : 0, !enabled ? 'paused' : healthy ? 'active' : 'error', healthy ? null : inspected.healthDetail, inspected.httpStatus, body.label ?? current.label, normalized, normalized, sourceType, now, healthy ? 1 : 0, now, healthy ? 1 : 0, verified?.hash ?? null, healthy ? 1 : 0, verified?.snapshot ?? null, healthy ? 1 : 0, normalized, healthy ? 1 : 0, sourceType, inspected.healthStatus, now, inspected.healthDetail, inspected.detectedCompanyName, updatedEntry?.status ?? null, updatedEntry ? now : null, updatedEntry ? now : null, updatedEntry?.url ?? null, updatedEntry?.signal ?? null, now, id).run();
          const updated = await env.DB.prepare('SELECT * FROM watch_targets WHERE id=?').bind(id).first<TargetRow>();
          return json({ status: updated?.status || (healthy ? 'active' : 'error'), queued: false, lastError: updated?.last_error || null, sourceHealth: sourceHealthPayload(inspected) }, 200, origin);
        }
        await env.DB.prepare("UPDATE watch_targets SET enabled=?,status=?,last_error=NULL,last_http_status=NULL,lease_until=NULL,label=?,updated_at=? WHERE id=?")
          .bind(enabled ? 1 : 0, enabled ? 'checking' : 'paused', body.label ?? current.label, new Date().toISOString(), id).run();
        const updated = await env.DB.prepare('SELECT * FROM watch_targets WHERE id=?').bind(id).first<TargetRow>();
        if (!updated) return json({ error: 'NOT_FOUND' }, 404, origin);
        const queued = enabled ? await queueTargetCheck(env, ctx, updated) : false;
        const latest = await env.DB.prepare('SELECT * FROM watch_targets WHERE id=?').bind(id).first<TargetRow>();
        return json({ status: latest?.status || (enabled ? 'checking' : 'paused'), queued, lastError: latest?.last_error || null }, 200, origin);
      }
      if (request.method === 'POST' && match[2] === 'retry') {
        const target = await env.DB.prepare('SELECT * FROM watch_targets WHERE id=?').bind(id).first<TargetRow>();
        if (!target) return json({ error: 'NOT_FOUND' }, 404, origin);
        const queued = target.enabled ? await queueTargetCheck(env, ctx, target) : false;
        const latest = await env.DB.prepare('SELECT * FROM watch_targets WHERE id=?').bind(id).first<TargetRow>();
        return json({ status: latest?.status || target.status, queued, lastError: latest?.last_error || null }, 202, origin);
      }
    }
    const eventMatch = url.pathname.match(/^\/api\/events\/([^/]+)\/read$/);
    if (eventMatch && request.method === 'POST') { await env.DB.prepare('UPDATE watch_events SET read=1 WHERE id=?').bind(eventMatch[1]).run(); return json({}, 200, origin); }
    if (url.pathname === '/api/events/read-all' && request.method === 'POST') { await env.DB.prepare('UPDATE watch_events SET read=1').run(); return json({}, 200, origin); }
    return json({ error: 'NOT_FOUND' }, 404, origin);
  }
};
