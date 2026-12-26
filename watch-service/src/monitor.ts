import { load, type CheerioAPI } from "cheerio";
import robotsParser from "robots-parser";
import type { EventType, MynaviEntryStatus, SourceHealthStatus, SourceType } from "./types";
import { CheckError, SourceTrace, checkError, requestText } from './reliability';

const RECRUITMENT = /(エントリー|プレエントリー|応募|募集|新卒|採用|説明会|セミナー|予約|インターン|オープン[・\s-]?カンパニー|ES|エントリーシート|提出|締切|適性検査|Web\s*テスト|面接|選考|受付開始|受付終了)/i;
const HIGH_CONFIDENCE_RECRUITMENT = /(募集(?:を)?終了|受付終了|エントリー受付中|応募受付中|説明会受付中|予約受付中|採用予定|募集要項|新卒採用|採用情報|募集職種|採用スケジュール)/i;
const COMPANY_SECTION = /(会社概要|会社情報|会社データ|企業概要|企業情報|採用データ|採用情報|募集要項|募集コース|募集職種|仕事内容|職務内容|応募資格|応募条件|採用人数|採用実績|選考フロー|選考方法|選考情報|説明会|セミナー|インターン|オープン[・\s-]?カンパニー|勤務条件|勤務地|待遇|福利厚生|初任給|給与|休日|休暇|企業からのお知らせ|会社からのお知らせ|採用のお知らせ|採用後の待遇|採用担当者からの伝言板|問合せ先|問い合わせ先)/i;
// Sections that describe the company rather than recruiting. Rewording here (business overview, job description prose)
// is not a recruitment update, so only lines that mention recruiting count.
const PROFILE_SECTION = /^(?:会社概要|会社情報|会社データ|企業概要|企業情報|企業データ|事業内容|仕事内容|具体的な仕事内容|職務内容|会社紹介|企業紹介)$/;
const PLATFORM_SECTION = /(おすすめ企業|オススメ企業|関連企業|関連会社|類似企業|あなたへのおすすめ|注目企業|他社一覧|企業一覧|検討リスト|エントリー予約リスト|ランキング|人気企業|広告|スポンサー|キャンペーン|閲覧履歴|最近見た企業|(?:マイナビ|リクナビ|サイト|運営|プラットフォーム)からのお知らせ|メンテナンス(?:情報|のお知らせ))/i;
const PERSONALIZED_LINE = /(マイページ|ログイン|ログアウト|会員登録|閲覧履歴|お気に入り登録|保存した企業|応募済み|エントリー予約|予約リスト|(?:エントリー|応募|予約).{0,40}(?:追加|登録|完了|しました|済み|一覧|リスト)|(?:追加|登録|完了|しました|済み|一覧|リスト).{0,40}(?:エントリー|応募|予約))/i;
const SNAPSHOT_VERSION = 4;
// IPv6 prefixes require a colon so ordinary domains such as fc2.com or fdk.co.jp are not mistaken for ULA addresses.
const PRIVATE_HOST = /(^localhost\.?$|\.localhost\.?$|\.local\.?$|\.internal\.?$|^0\.|^10\.|^127\.|^169\.254\.|^172\.(1[6-9]|2\d|3[01])\.|^192\.168\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|^::1?$|^::ffff:|^64:ff9b:|^f[cd][0-9a-f]{0,2}:|^fe[89ab][0-9a-f]?:)/i;
const CRAWLER_PRODUCT_TOKEN = 'CareerFlowWatch';
const CRAWLER_USER_AGENT = `${CRAWLER_PRODUCT_TOKEN}/1.0 (+public recruitment monitor)`;
const MIXI_RECRUIT_HOST = 'mixigroup-recruit.mixi.co.jp';
const HRMOS_HOST = 'hrmos.co';
const TALENTIO_HOST = 'open.talentio.com';
const TALENTIO_PAGE_PATH = /^\/r\/\d+\/c\/[^/]+\/pages\/\d+\/?$/;

export type MynaviEntryDetection = {
  status: MynaviEntryStatus; url: string | null; signal: string | null;
  /** A page this answer depends on could not be read this time (timeout, server error, request budget): not evidence of anything. */
  incomplete?: boolean;
};

// Match the graduation cohort used by YamiCompanyExtraction.year in Argon.
const TARGET_COHORT = 2028;
function olderCohort(inputUrl: string, targetYear: number): boolean {
  try {
    const url = new URL(inputUrl);
    const year = url.hostname === 'job.mynavi.jp'
      ? url.pathname.match(/^\/(\d{2})\//)?.[1]
      : url.pathname.match(/\/(?:new[-_]?grads?|graduates?|freshers?|shinsotsu|saiyo|recruit)[/_-]?(20\d{2})(?:[\/._-]|$)/i)?.[1];
    return Boolean(year && Number(year.length === 2 ? '20' + year : year) < targetYear);
  } catch { return false; }
}

const MYNAVI_ENTRY_OPEN_LABEL = /^(?:エントリー|エントリーする|エントリー受付中|エントリーはこちら|応募する)$/;
const MYNAVI_ENTRY_RESERVATION_LABEL = /^(?:(?:\d{1,2}(?:月|\/)\d{1,2}日?)?エントリー予約|エントリー予約(?:はこちら|受付中|する)?)$/;
const MYNAVI_ENTRY_CLOSED_LABEL = /^(?:エントリー受付終了|エントリー終了|応募受付終了|受付終了|募集終了|受付を終了しました|エントリー受付を終了しました)$/;
const MYNAVI_ENTRY_EXCLUDED = 'header,footer,nav,aside,[role="navigation"],[role="banner"],[role="contentinfo"],[role="complementary"],[role="dialog"],[aria-modal="true"],[class*="modal" i],[id*="modal" i],[class*="overlay" i],[id*="overlay" i],.aiRecomend,.recomend,[id*="aiRcmd" i],[class*="aiPickup" i],[id*="aiPickup" i],[class*="recommend" i],[id*="recommend" i],[class*="related" i],[id*="related" i],[class*="carousel" i],[id*="carousel" i],[class*="advert" i],[id*="advert" i],[class*="campaign" i],[id*="campaign" i],[class*="global-banner" i],[id*="global-banner" i],[class*="site-banner" i],[id*="site-banner" i],[class*="top-banner" i],[id*="top-banner" i]';

function mynaviEntryLabel(value: string): string {
  return normalizeLine(value).replace(/[\s\u00a0]+/g, '');
}

function entryActionIsDisabled($: CheerioAPI, node: any): boolean {
  const $node = $(node);
  return $node.is(':disabled,[hidden],[aria-hidden="true"]') || $node.attr('disabled') !== undefined || $node.attr('aria-disabled') === 'true' || /(?:^|\s)disabled(?:\s|$)/i.test($node.attr('class') || '') || /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test($node.attr('style') || '');
}

function entryActionHref($: CheerioAPI, node: any, inputUrl: string): string | null {
  const href = $(node).attr('href');
  if (!href || /^(?:#|javascript:|mailto:|tel:)/i.test(href.trim())) return null;
  try {
    const url = new URL(href, inputUrl);
    return ['http:', 'https:'].includes(url.protocol) ? url.toString() : null;
  } catch { return null; }
}

/**
 * Reads only actionable Entry controls from the verified company's MyNavi content.
 * Ordinary page copy and shared/recommended-company modules never establish `open`.
 */
export function detectMynaviEntryStatus(html: string, inputUrl: string, targetYear = TARGET_COHORT): MynaviEntryDetection {
  if (olderCohort(inputUrl, targetYear)) return { status: 'needs_review', url: null, signal: 'PAST_COHORT' };
  const $ = load(html);
  const companyInfo = $('.companyInfo, #companyInfo').first();
  const companyHead = $('#companyHead').first();
  if (!companyInfo.length || !companyHead.find('h1').length) return { status: 'needs_review', url: null, signal: null };

  $(MYNAVI_RECOMMENDATION_DOM).remove();
  const origin = new URL(inputUrl);
  const corp = (u: URL) => u.pathname.match(/\/corp(\d+)(?:\/|$)/)?.[1] || u.searchParams.get('corpId');
  const year = (u: URL) => u.pathname.match(/^\/(\d{2})\//)?.[1];
  const headAncestors = [companyHead[0], ...companyHead.parents().toArray()];
  const infoAncestors = new Set<any>([companyInfo[0], ...companyInfo.parents().toArray()]);
  const entryScope = headAncestors.find((node: any) => infoAncestors.has(node)) || companyInfo;
  removeRepeatedMynaviCompanyCards($, entryScope);
  removePlatformModules($, entryScope);
  $(entryScope).find(MYNAVI_ENTRY_EXCLUDED).remove();
  const orderedNodes = $(entryScope).find('*').addBack().toArray();
  const beforeCompany = new Set<any>(orderedNodes.slice(0, Math.max(0, orderedNodes.indexOf(companyHead[0]))));
  const isBeforeCompany = (node: any) => beforeCompany.has(node);

  const openActions: Array<{ url: string | null; signal: string }> = [];
  const reservationActions: Array<{ url: string | null; signal: string }> = [];
  const briefingActions: typeof openActions = [];
  let hiddenEntry = false;
  // Ignore descendants and wrapper text belonging solely to a hidden entry control.
  const hiddenControls = new Set<any>();
  let disabledSignal: string | null = null;
  let textOnlyOpenSignal: string | null = null;

  $(entryScope).find('a[href],button,[role="button"]').each((_index, node) => {
    const $node = $(node);
    if (isBeforeCompany(node)) return;
    const label = mynaviEntryLabel($node.attr('aria-label') || $node.attr('title') || $node.text());
    if (!label || /ログイン|ログアウト|会員登録|マイページ|お気に入り|検討リスト|予約リスト|リストに追加/.test(label)) return;
    const isOpenLabel = MYNAVI_ENTRY_OPEN_LABEL.test(label);
    const isBriefing = OFFICIAL_BRIEFING_LABEL.test(label) && /予約|申込|参加|エントリー|応募/.test(label);
    const isReservationLabel = MYNAVI_ENTRY_RESERVATION_LABEL.test(label) || OFFICIAL_RESERVATION_LABEL.test(label);
    if (!isOpenLabel && !isReservationLabel && !isBriefing) return;
    if (inactiveAction(label)) return;
    const hidden = $node.closest('.hidden,[hidden],[aria-hidden="true"]').length ||
      /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test($node.attr('style') || '');
    if (hidden) {
      if (isOpenLabel) hiddenEntry = true;
      hiddenControls.add(node);
      return;
    }
    if (entryActionIsDisabled($, node)) {
      disabledSignal ||= label;
      return;
    }
    const href = entryActionHref($, node, inputUrl);
    if (!href) {
      // Preserve visible JS-driven buttons without inventing a clickable URL.
      if ($node.is('button') && isOpenLabel) openActions.push({ url: null, signal: label });
      else textOnlyOpenSignal ||= label;
      return;
    }
    const dest = new URL(href);
    if (dest.origin !== origin.origin || dest.username || dest.password || sameAddress(href) === sameAddress(inputUrl)
        || (corp(dest) && corp(dest) !== corp(origin)) || (year(dest) && year(dest) !== year(origin))
        || isLoginOnly(dest.pathname)) {
      textOnlyOpenSignal ||= label;
      return;
    }
    if (isBriefing) briefingActions.push({ url: href, signal: label });
    else if (isReservationLabel || /reserve|reservation|pre[-_]?entry/i.test(dest.pathname)) reservationActions.push({ url: href, signal: label });
    else openActions.push({ url: href, signal: label });
  });

  if (openActions.length) return { status: 'open', ...openActions[0] };
  if (reservationActions.length) return { status: 'reservation', ...reservationActions[0] };

  if (briefingActions.length) return { status: 'briefing', ...briefingActions[0] };

  $(entryScope).find('p,li,dt,dd,span,strong,em,small,[role="status"]').each((_index, node) => {
    if (isBeforeCompany(node)) return;
    const label = mynaviEntryLabel($(node).text());
    if (!label || label.length > 80) return;
    if (!MYNAVI_ENTRY_CLOSED_LABEL.test(label) && !MYNAVI_ENTRY_RESERVATION_LABEL.test(label) && !MYNAVI_ENTRY_OPEN_LABEL.test(label)) return;
    // Matching this long selector is slow: only for the few labels that would count.
    if ($(node).closest(MYNAVI_ENTRY_EXCLUDED).length) return;
    if ($(node).closest('.hidden,[hidden],[aria-hidden="true"]').length) return;
    if (hiddenControls.size && ($(node).parents().toArray().some(n => hiddenControls.has(n))
        || $(node).find('a,button,[role="button"]').toArray().some(n => hiddenControls.has(n) && mynaviEntryLabel($(n).text()) === label))) return;
    if (MYNAVI_ENTRY_CLOSED_LABEL.test(label)) disabledSignal = label;
    else if (MYNAVI_ENTRY_RESERVATION_LABEL.test(label)) textOnlyOpenSignal ||= label;
    else if (MYNAVI_ENTRY_OPEN_LABEL.test(label)) textOnlyOpenSignal ||= label;
  });

  if (disabledSignal && MYNAVI_ENTRY_CLOSED_LABEL.test(disabledSignal)) return { status: 'closed', url: null, signal: disabledSignal };
  if (disabledSignal || textOnlyOpenSignal) return { status: 'needs_review', url: null, signal: disabledSignal || textOnlyOpenSignal };
  // Keep the existing wire status and notification transition, but distinguish evidence in the app.
  return { status: 'unavailable', url: null, signal: hiddenEntry ? 'HIDDEN_ENTRY' : null };
}

const OFFICIAL_FORMAL_ENTRY_LABEL = /(?:^|\b)(?:entry|apply(?:\s+now)?)(?:\b|$)|^(?:本)?エントリー(?:する|はこちら|受付中|フォーム)?$|^(?:新卒)?応募(?:する|はこちら|フォーム)?$|採用エントリー(?:受付開始|受付中|はこちら)?/i;
// Longer button texts: 「2028年卒 エントリーはこちらから」「マイナビからエントリー」「応募フォームへ」. What merely explains entering is not a button.
const OFFICIAL_LOOSE_ENTRY_LABEL = /(?:エントリー|応募)(?:する|は|受付中|フォーム|ページ|サイト|へ|$)/;
const OFFICIAL_NOT_ENTRY_LABEL = /シート|方法|流れ|フロー|資格|条件|要項|書類|締め?切|期限|期間|について|とは|前に|状況|確認|個人情報|応募者|FAQ|Q&A|質問|社員|ブログ|結果|数/i;
function inactiveAction(label: string): boolean {
  return /終了|締切|締め切|満席|開始予定|準備中/.test(label) || OFFICIAL_FUTURE_LABEL.test(label);
}

function postingEntry(title: string, url: string, signal: string): MynaviEntryDetection {
  if (isPastYearOnly(title, TARGET_COHORT)) return { status: 'needs_review', url: null, signal: 'PAST_COHORT' };
  if (inactiveAction(title)) return { status: 'needs_review', url: null, signal: title };
  const status = OFFICIAL_BRIEFING_LABEL.test(title) ? 'briefing' : OFFICIAL_RESERVATION_LABEL.test(title) ? 'reservation' : 'open';
  return { status, url, signal: status === 'open' ? signal : title };
}

const OFFICIAL_RESERVATION_LABEL = /(?:プレエントリー|エントリー予約|先行エントリー|事前登録|pre[\s-]?entry)/i;
const OFFICIAL_BRIEFING_LABEL = /(?:会社説明会|説明会(?:参加|予約|受付|申込|申し込み|はこちら)?|セミナー(?:予約|受付|申込|参加)?|オープン[・\s-]?カンパニー)/i;
const OFFICIAL_CLOSED_LABEL = /(?:エントリー|応募|募集|受付|採用|選考)(?:受付)?(?:は|を|が)?(?:全て|すべて)?(?:終了|締め?切(?:りました|らせていただきました|り(?:ました)?$))/i;
// 「定員に達し次第、受付を終了します」: a rule for later, not a closed entry.
const OFFICIAL_CLOSED_CONDITION = /次第|場合|ことが|予定|までに?$|終了(?:します|いたします|致します|日|時|後|時期|時間)/;
const OFFICIAL_FUTURE_LABEL = /(?:エントリー|応募|募集|受付|マイページ|公開|オープン).{0,16}(?:開始予定|公開予定|オープン予定|開始まで|準備中|開始前)|(?:近日|まもなく).{0,8}(?:公開|開始|オープン|受付)|coming\s*soon/i;
// Entries for others: experienced hires, internships, part-timers.
const OFFICIAL_OTHER_AUDIENCE = /中途|キャリア採用|経験者|社会人|第二新卒|既卒|アルバイト|パート(?:タイム|採用|社員)|契約社員|障が?[いい碍害]者?|インターン|mid[\s-]?career|experienced|internship/i;
const OFFICIAL_OTHER_AUDIENCE_PATH = /\/(?:[^/]*[-_])?(?:mid[-_]?career|chuto|chuuto|tyuto|experienced?|internships?|part[-_]?time|arbeit|baito)(?:[-_./]|$)/i;
const OFFICIAL_GUIDELINE_LABEL = /(?:募集要項|採用情報|募集職種|採用データ|選考フロー|recruit(?:ing|ment)?|guideline|requirement)/i;
const OFFICIAL_SUBPAGE_PATH = /(?:\/(?:recruit(?:ing|ment)?|guideline|requirements?|entry|newgrad(?:s|uate)?|fresh(?:ers)?|jobs?|seminar|briefing|2028)(?:\/|$|\.)|募集要項|採用情報)/i;
const OFFICIAL_NON_HTML_EXT = /\.(?:pdf|docx?|xlsx?|pptx?|zip|png|jpe?g|gif|svg|webp|mp4|mov|ico)(?:$|\?)/i;
const OFFICIAL_LOGIN_PATH = /(?:\/login|\/signin|\/mypage\/login|member-login|\/auth\/)/i;

/** A graduation year as links write it: MyNavi's `/28/`, `newgrad2028`, i-web's `/nssol2028/`, axol's `/fujisoft_28/`. */
function cohortUrl(year: number): string {
  return `job\\.mynavi\\.jp\\/${String(year).slice(-2)}\\/|(?:new[-_]?grads?|graduates?|fresh(?:ers)?|shinsotsu|saiyo)[-_]?${year}(?!\\d)|\\/[^\\/\\s]*[a-z_-]${year}(?=[\\/?]|$|\\s)|axol\\.jp\\/\\S*_${String(year).slice(-2)}(?=[\\/?]|$|\\s)`;
}

/** A sign-in page, unless its address is the application's own entry step (`/2028/applicant/login/baitai-entry/…`). */
function isLoginOnly(pathname: string): boolean {
  return OFFICIAL_LOGIN_PATH.test(pathname) && !/(?:entry|apply)(?:\/|$)/i.test(pathname);
}

/** The ways a page writes who it recruits: 2028年卒, 2028年度, 2028年3月卒業見込み, 2028 年 4 月入社, 2028新卒. */
function cohortText(year: number): string {
  return `${year}\\s*年?\\s*(?:度|卒|春|入社|新卒|(?:[1-9]|1[0-2])\\s*月\\s*(?:に|末)?\\s*(?:ご?卒業|卒|修了|入社))`;
}

function targetYearPattern(year: number): RegExp {
  const short = String(year).slice(-2);
  // 2028年3月卒業, 28年卒, 2028年4月入社, 2028 新卒採用; and 2027年度卒業, which is March 2028.
  return new RegExp(`(?:${cohortText(year)}|(?<!\\d)${short}\\s*年?\\s*(?:新卒|卒)|${year - 1}年度\\s*(?:に|末)?\\s*(?:ご?卒業|修了)|\\/${year}(?:\\/|$|\\b)|${cohortUrl(year)})`, 'i');
}

function pastYearsPattern(year: number): RegExp {
  const years = [year - 3, year - 2, year - 1];
  const parts = years.flatMap((y) => {
    const s = String(y).slice(-2);
    return [cohortText(y), `(?<!\\d)${s}\\s*年?\\s*(?:新卒|卒)`, `\\/${y}(?:\\/|$)`, cohortUrl(y)];
  });
  return new RegExp(`(?:${parts.join('|')})`, 'i');
}

function isPastYearOnly(text: string, targetYear: number): boolean {
  return pastYearsPattern(targetYear).test(text) && !targetYearPattern(targetYear).test(text);
}

function officialActionHref($: CheerioAPI, node: any, pageUrl: string): string | null {
  const href = $(node).attr('href');
  if (!href || /^(?:#|javascript:|mailto:|tel:)/i.test(href.trim())) return null;
  if (OFFICIAL_NON_HTML_EXT.test(href.trim())) return null;
  try {
    const resolved = new URL(href, pageUrl);
    if (!['http:', 'https:'].includes(resolved.protocol) || resolved.username || resolved.password) return null;
    // /recruit/#entry and full absolute self-links are navigation, not application forms.
    if (resolved.origin === new URL(pageUrl).origin && sameAddress(resolved.href) === sameAddress(pageUrl)) return null;
    if (PRIVATE_HOST.test(resolved.hostname) || /^\[.*\]$/.test(resolved.hostname)) return null;
    if (isLoginOnly(resolved.pathname)) return null;
    resolved.hash = '';
    return resolved.toString();
  } catch { return null; }
}

/** The headings a link stands under, nearest first: a plain 「エントリー」 below 「中途採用」 or 「2027年卒」 is not this year's. */
function headingsOver($: CheerioAPI, node: any): string[] {
  const found: string[] = [];
  let current = $(node);
  for (let depth = 0; depth < 6 && current.length && !current.is('body,main'); depth += 1) {
    const own = current.prevAll('h1,h2,h3,h4,h5,h6,dt').first();
    const text = normalizeLine(own.text());
    if (text && text.length <= 80) found.push(text);
    current = current.parent();
  }
  return found;
}

/** Whether the link belongs to other applicants, by its label and address, else by the nearest heading that says so. */
function isForOthers($: CheerioAPI, node: any, label: string, href: string, targetYear: number): boolean {
  const target = targetYearPattern(targetYear);
  const forNewGraduates = (text: string) => target.test(text) || /新卒(?!以外)/.test(text.replace(/第二新卒/g, ''));
  let path = '';
  try { path = new URL(href).pathname; } catch { /* the label decides */ }
  if (OFFICIAL_OTHER_AUDIENCE.test(label) && !forNewGraduates(label)) return true;
  if (OFFICIAL_OTHER_AUDIENCE_PATH.test(path) && !forNewGraduates(label)) return true;
  if (forNewGraduates(label) || target.test(href)) return false;
  for (const heading of headingsOver($, node)) {
    if (forNewGraduates(heading)) return isPastYearOnly(heading, targetYear);
    if (isPastYearOnly(heading, targetYear) || OFFICIAL_OTHER_AUDIENCE.test(heading)) return true;
  }
  return false;
}

function isEntryLabel(label: string): boolean {
  if (OFFICIAL_FORMAL_ENTRY_LABEL.test(label)) return true;
  return label.length <= 30 && OFFICIAL_LOOSE_ENTRY_LABEL.test(label.replace(/[\s>›»→▶︎]+$/u, '')) && !OFFICIAL_NOT_ENTRY_LABEL.test(label);
}

/** What the few words around a link say about it: the smallest list item, row or box holding it. */
function entryNotice($: CheerioAPI, node: any): 'closed' | 'future' | null {
  const label = normalizeLine($(node).text());
  const box = $(node).closest('li,tr,dl,section,article,div,p');
  const around = box.length ? normalizeLine(box.text()) : label;
  // A box with several links, or long prose, speaks about more than this one.
  const text = around.length <= 160 && box.find('a[href]').length <= 1 ? around : label;
  if (isClosedNotice(text)) return 'closed';
  return OFFICIAL_FUTURE_LABEL.test(text) ? 'future' : null;
}

function isClosedNotice(text: string): boolean {
  return OFFICIAL_CLOSED_LABEL.test(text) && !OFFICIAL_CLOSED_CONDITION.test(text) && !/説明会|セミナー|インターン|オープン[・\s-]?カンパニー/.test(text);
}

export function findOfficialRecruitmentSubpages(html: string, inputUrl: string, targetYear = TARGET_COHORT): string[] {
  const $ = load(html);
  let base: URL;
  try { base = new URL(inputUrl); } catch { return []; }
  const currentNormalized = (() => { try { return normalizeUrl(inputUrl); } catch { return inputUrl; } })();
  const scored: Array<{ url: string; score: number }> = [];
  const seen = new Set<string>([currentNormalized]);

  $('a[href]').each((_index, node) => {
    const $node = $(node);
    if (entryActionIsDisabled($, node)) return;
    const href = officialActionHref($, node, inputUrl);
    if (!href) return;
    let parsed: URL;
    try { parsed = new URL(href); } catch { return; }
    if (parsed.origin !== base.origin) return;
    const normalized = (() => { try { return normalizeUrl(href); } catch { return href; } })();
    if (seen.has(normalized)) return;
    const label = normalizeLine($node.attr('aria-label') || $node.attr('title') || $node.text());
    const combined = `${label} ${parsed.pathname}`;
    if (isPastYearOnly(combined, targetYear)) return;
    let score = 0;
    if (/募集要項/.test(label)) score += 6;
    if (targetYearPattern(targetYear).test(combined)) score += 5;
    if (/エントリー|応募/.test(label)) score += 4;
    if (OFFICIAL_GUIDELINE_LABEL.test(label)) score += 3;
    if (OFFICIAL_SUBPAGE_PATH.test(parsed.pathname)) score += 3;
    if (OFFICIAL_BRIEFING_LABEL.test(label)) score += 2;
    if (score >= 3) {
      seen.add(normalized);
      scored.push({ url: normalized, score });
    }
  });

  return scored.sort((a, b) => b.score - a.score).slice(0, 2).map((item) => item.url);
}

function sameAddress(url: string): string {
  try { return normalizeUrl(url).replace(/\/$/, ''); } catch { return url; }
}

type OfficialActionCandidate = { url: string; label: string; score: number; hasTargetYear: boolean };

/**
 * Pure, deterministic recruitment status detector for official corporate recruitment sites.
 * Evaluates the main page and optional recruitment subpages together, distinguishing:
 * formal 2028 entry (`open`), pre-entry/reservation (`reservation`), briefing registration (`briefing`),
 * explicit closed (`closed`), past-cohort-only (`unavailable`), and uncertain (`needs_review`).
 */
export function detectOfficialEntryStatus(
  html: string,
  inputUrl: string,
  subpages: Array<{ url: string; html: string }> = [],
  targetYear = TARGET_COHORT,
): MynaviEntryDetection {
  if (olderCohort(inputUrl, targetYear)) return { status: 'needs_review', url: null, signal: 'PAST_COHORT' };
  const targetRe = targetYearPattern(targetYear);
  const pastRe = pastYearsPattern(targetYear);

  let siteHasTargetYear = false;
  let siteHasPastYear = false;
  let siteHasGuidelines = false;
  let siteHasBriefing = false;
  let targetYearClosedSignal: string | null = null;
  let genericClosedSignal: string | null = null;
  let futureSignal: string | null = null;
  // An entry page that was read, says it is closed or not open yet, and offers no form of its own.
  const readNotices = new Map<string, 'closed' | 'future'>();

  const formalEntries: OfficialActionCandidate[] = [];
  const reservations: OfficialActionCandidate[] = [];
  const briefings: OfficialActionCandidate[] = [];

  const pages = [{ url: inputUrl, html }, ...subpages];
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const page = pages[pageIndex];
    if (olderCohort(page.url, targetYear)) continue;
    const $ = load(page.html);
    $('script,style,noscript,template,svg').remove();
    const pageText = normalizeLine($('body').text());
    const pageUrlAndText = `${page.url} ${pageText}`;
    const pageHasTarget = targetRe.test(pageUrlAndText);
    const pageHasPast = pastRe.test(pageUrlAndText);
    if (pageHasTarget) siteHasTargetYear = true;
    if (pageHasPast) siteHasPastYear = true;
    if (OFFICIAL_GUIDELINE_LABEL.test(pageText)) siteHasGuidelines = true;
    if (OFFICIAL_BRIEFING_LABEL.test(pageText)) siteHasBriefing = true;

    let pageClosed: string | null = null;
    let pageFuture: string | null = null;
    const formalBefore = formalEntries.length;
    // Check explicit closed announcements (scoped to target year or non-past lines).
    $('p,li,h1,h2,h3,h4,dd,td,span,div').each((_idx, node) => {
      const $node = $(node);
      if ($node.children('p,li,div,section,article,table').length) return;
      const text = normalizeLine($node.text());
      if (!text || text.length > 140) return;
      const closed = isClosedNotice(text);
      if (!closed && !OFFICIAL_FUTURE_LABEL.test(text)) return;
      if (isPastYearOnly(text, targetYear) || (OFFICIAL_OTHER_AUDIENCE.test(text) && !targetRe.test(text))) return;
      if (isForOthers($, node, '', '', targetYear)) return;
      if (!closed) { pageFuture ||= text.slice(0, 60); return; }
      pageClosed ||= text.slice(0, 60);
      if (targetRe.test(text)) targetYearClosedSignal ||= text.slice(0, 60);
      else if (pageHasTarget && !pageHasPast) genericClosedSignal ||= text.slice(0, 60);
    });

    // Scan actionable links on the page.
    $('a[href]').each((_idx, node) => {
      const $node = $(node);
      if (entryActionIsDisabled($, node)) return;
      const href = officialActionHref($, node, page.url);
      if (!href) return;
      if ($node.closest('.hidden,[hidden],[aria-hidden="true"]').length) return;
      if (olderCohort(href, targetYear) || (pageIndex > 0 && sameAddress(href) === sameAddress(inputUrl))) return;
      const label = normalizeLine($node.attr('aria-label') || $node.attr('title') || $node.text().trim() || $node.find('img[alt]').first().attr('alt') || '');
      if (!label || label.length > 120) return;
      // A bare address as link text is a reference (e.g. a blog's /entry/2024/…), not an entry button.
      if (/^https?:\/\//i.test(label)) return;
      if (/ログイン|ログアウト|マイページ|個人情報|プライバシー|お問い合わせ/.test(label)) return;
      const context = `${label} ${href}`;
      if (isPastYearOnly(context, targetYear)) return;
      if (isForOthers($, node, label, href, targetYear)) return;
      const linkHasTarget = targetRe.test(context);
      const isExternal = (() => {
        try { return new URL(href).origin !== new URL(page.url).origin; } catch { return false; }
      })();
      const isEntryPath = /(?:entry|apply|job|recruit|mypage|snar\.jp|hrmos\.co|openwork\.jp|mynavi\.jp|rikunabi\.com|i-web|axol\.jp|talent-clip)/i.test(href);

      // An invitation to register for an information session is not a formal application,
      // even if the button also says エントリー. A plain platform logo needs corroborating text.
      const destination = new URL(href);
      const logo = destination.hostname === 'job.rikunabi.com' && /^\/job_descriptions\/[^/]+\/?$/.test(destination.pathname)
        && /^リクナビ/.test(label);
      const nearby = logo ? normalizeLine($node.closest('section,article,dl,div,td').text()) : '';
      const briefingBanner = logo && nearby.length <= 220 && /説明会.{0,18}(?:開催中|受付中|予約|申込)/.test(nearby);
      const briefingPath = /\/(?:seminar|briefing|setsumeikai)(?:[\/._-]|$)/i.test(destination.pathname);
      if (OFFICIAL_BRIEFING_LABEL.test(label) || briefingBanner || (briefingPath && isEntryLabel(label))) {
        const actionable = briefingBanner || /申込|申し込|エントリー|予約|応募|参加申請|受付|登録|フォーム|entry|apply/i.test(label);
        if (actionable && !entryNotice($, node) && !inactiveAction(label) && !inactiveAction(nearby)) {
          briefings.push({ url: href, label: briefingBanner ? '説明会 · リクナビ' : label, score: (linkHasTarget ? 5 : 0) + (isEntryPath ? 2 : 0), hasTargetYear: linkHasTarget });
        }
        return;
      }
      if (OFFICIAL_RESERVATION_LABEL.test(label) || (isEntryLabel(label) && /\/(?:pre[-_]?entry|reserve|reservation)(?:[\/._-]|$)/i.test(destination.pathname))) {
        if (inactiveAction(label) || entryNotice($, node)) return;
        reservations.push({ url: href, label, score: (linkHasTarget ? 5 : 0) + (isEntryPath ? 2 : 0), hasTargetYear: linkHasTarget });
        return;
      }
      if (isEntryLabel(label)) {
        const notice = entryNotice($, node);
        if (notice === 'closed') { targetYearClosedSignal ||= label.slice(0, 60); return; }
        if (notice === 'future') { futureSignal ||= label.slice(0, 60); return; }
        let score = 0;
        if (isExternal && isEntryPath) score += 6;
        else if (isEntryPath) score += 4;
        if (linkHasTarget) score += 5;
        if (/^(?:entry|エントリー|本エントリー|エントリーする|応募する)$/i.test(label)) score += 3;
        if (pageIndex === 0) score += 1;
        formalEntries.push({ url: href, label, score, hasTargetYear: linkHasTarget });
      }
    });
    if (pageFuture) futureSignal ||= pageFuture;
    // Its own menu links back to itself; those are not a form.
    const ownEntries = formalEntries.slice(formalBefore).filter((entry) => sameAddress(entry.url) !== sameAddress(page.url));
    const hasForm = $('form').toArray().some((form) => $(form).find('input,select,textarea').length >= 3);
    if (pageIndex > 0 && !ownEntries.length && !hasForm && (pageClosed || pageFuture)) readNotices.set(sameAddress(page.url), pageClosed ? 'closed' : 'future');
  }

  const sortBest = (list: OfficialActionCandidate[]) => [...list].sort((a, b) => b.score - a.score);
  const usable = formalEntries.filter((entry) => !readNotices.has(sameAddress(entry.url)));
  const bestEntry = sortBest(usable)[0];
  if (!bestEntry && formalEntries.length && [...readNotices.values()].includes('closed')) targetYearClosedSignal ||= '受付終了';
  const bestReservation = sortBest(reservations.filter((item) => !readNotices.has(sameAddress(item.url))))[0];
  const bestBriefing = sortBest(briefings.filter((item) => !readNotices.has(sameAddress(item.url))))[0];

  const yearTag = `${targetYear}年卒`;
  const buildSignal = (primary: string) => {
    const tags: string[] = [yearTag, primary];
    if (siteHasGuidelines && !primary.includes('募集要項')) tags.push('募集要項');
    if ((siteHasBriefing || bestBriefing) && !primary.includes('説明会')) tags.push('説明会');
    return tags.join(' · ');
  };

  // Explicit 2028 closed signal without any active 2028 entry link.
  if (targetYearClosedSignal && !bestEntry) {
    return { status: 'closed', url: null, signal: `${yearTag} · ${targetYearClosedSignal}` };
  }

  // Confirmed 2028 formal entry open.
  if (bestEntry && (siteHasTargetYear || bestEntry.hasTargetYear)) {
    return { status: 'open', url: bestEntry.url, signal: buildSignal(bestEntry.label) };
  }

  // Confirmed 2028 reservation / pre-entry.
  if (bestReservation && (siteHasTargetYear || bestReservation.hasTargetYear)) {
    return { status: 'reservation', url: bestReservation.url, signal: buildSignal(bestReservation.label) };
  }

  // Confirmed 2028 briefing registration only.
  if (bestBriefing && (siteHasTargetYear || bestBriefing.hasTargetYear)) {
    return { status: 'briefing', url: bestBriefing.url, signal: buildSignal(bestBriefing.label) };
  }

  // Generic closed signal on a confirmed 2028-only page.
  if (genericClosedSignal && siteHasTargetYear) {
    return { status: 'closed', url: null, signal: `${yearTag} · ${genericClosedSignal}` };
  }

  // This year's recruiting is announced, its entry is not open yet.
  if (futureSignal && siteHasTargetYear) {
    return { status: 'unavailable', url: null, signal: `${yearTag} · ${futureSignal}` };
  }

  // Past cohort only (e.g. 2027年卒) with no 2028 information yet.
  if (siteHasPastYear && !siteHasTargetYear) {
    return { status: 'unavailable', url: null, signal: `${targetYear - 1}年卒以前の情報のみ` };
  }

  // Cannot reliably confirm 2028 recruitment status (e.g., generic ENTRY button without graduation year).
  return { status: 'needs_review', url: null, signal: null };
}

/** `null`: not known this time (timeout, server error). A site that turns robots away (401/403/429) still has the page. */
export async function verifyOfficialEntryUrl(entryUrl: string, trace: SourceTrace): Promise<boolean | null> {
  let normalized: string;
  try { normalized = normalizeUrl(entryUrl); } catch { return false; }
  const parsed = new URL(normalized);
  if (isLoginOnly(parsed.pathname)) return false;
  try {
    await assertPublicDns(parsed.hostname, trace);
    const head = await requestText(normalized, {
      method: 'HEAD',
      redirect: 'manual',
      headers: { 'user-agent': CRAWLER_USER_AGENT, accept: 'text/html,*/*;q=0.8' },
    }, trace, 'page', 8_000);
    const known = (status: number) => (status >= 200 && status < 400) || [401, 403].includes(status) ? true : status >= 500 ? null : false;
    if (known(head.response.status)) return true;
    // Some form hosts answer HEAD with an error although the page opens (axol.jp: 404).
    if (head.response.status < 500) {
      const get = await requestText(normalized, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': CRAWLER_USER_AGENT, accept: 'text/html,*/*;q=0.8' },
      }, trace, 'page', 8_000);
      return known(get.response.status);
    }
    return null;
  } catch (error) {
    return isTemporary(error) ? null : false;
  }
}

/** The page may well be there and say something: only the reading failed. */
function isTemporary(error: unknown): boolean {
  const failure = checkError(error);
  return failure.transient || ['CHECK_BUDGET_EXHAUSTED', 'CHECK_FAILED'].includes(failure.code);
}

/** Main page, two subpages and the entry form, each with its host's DNS and robots lookups. */
const MAX_SOURCE_REQUESTS = 12;

export async function inspectOfficialEntryStatus(
  html: string,
  inputUrl: string,
  trace: SourceTrace,
  targetYear = TARGET_COHORT,
): Promise<MynaviEntryDetection> {
  if (olderCohort(inputUrl, targetYear)) return { status: 'needs_review', url: null, signal: 'PAST_COHORT' };
  const fetchedUrls = new Set<string>([(() => { try { return normalizeUrl(inputUrl); } catch { return inputUrl; } })()]);
  const subpages: Array<{ url: string; html: string }> = [];
  let detection = detectOfficialEntryStatus(html, inputUrl, [], targetYear);
  let unread = false;

  // Follow up to 2 same-origin recruitment subpages when the main page alone doesn't confirm open 2028 entry + guidelines.
  const needsSubpage = detection.status !== 'open' || !(detection.signal || '').includes('募集要項');
  if (needsSubpage) {
    const candidates = findOfficialRecruitmentSubpages(html, inputUrl, targetYear);
    for (const subUrl of candidates) {
      // Per source: sharing one allowance let the first companies of a run use it up for the others.
      if (trace.requests >= MAX_SOURCE_REQUESTS || !trace.budget.hasRoom()) { unread = true; break; }
      try {
        const sub = await fetchPage(subUrl, trace);
        fetchedUrls.add((() => { try { return normalizeUrl(sub.url); } catch { return sub.url; } })());
        subpages.push({ url: sub.url, html: sub.html });
      } catch (error) {
        // A page that is gone or closed to robots says nothing and never will; a timeout hides what it says.
        if (isTemporary(error)) unread = true;
      }
    }
    if (subpages.length) {
      detection = detectOfficialEntryStatus(html, inputUrl, subpages, targetYear);
    }
  }

  // Validate the detected entry URL if it wasn't already fetched during this check.
  if (detection.url && ['open', 'reservation', 'briefing'].includes(detection.status)) {
    const normalizedEntry = (() => { try { return normalizeUrl(detection.url); } catch { return detection.url; } })();
    if (!fetchedUrls.has(normalizedEntry)) {
      const ok = trace.budget.hasRoom() ? await verifyOfficialEntryUrl(detection.url, trace) : null;
      if (ok === null) return { status: 'needs_review', url: null, signal: 'ENTRY_URL_UNREAD', incomplete: true };
      if (!ok) {
        return { status: 'needs_review', url: null, signal: 'ENTRY_URL_UNVERIFIED' };
      }
    }
  }
  // Without the page that may hold the entry link, "closed" or "not yet" would only be a guess, and the next complete
  // check would then announce an entry that had been open all along.
  if (unread && detection.status !== 'open') return { ...detection, incomplete: true };
  return detection;
}

export type SnapshotSection = {
  label: string;
  selector: string;
  scope: 'company' | 'fallback';
  lines: string[];
  meaningfulLines: string[];
};

export type RecruitmentAnalysis = {
  adapter: string;
  selector: string;
  rawTextLength: number;
  cleanedTextLength: number;
  recruitmentTextLength: number;
  highConfidenceLines: string[];
  text: string;
  sections: SnapshotSection[];
  excludedSections: Array<{ heading: string; selector: string; normalizedTextLength: number; reason: string }>;
  identityMatched: boolean | null;
  detectedCompanyName: string | null;
  rawLines: string[];
  ignored: Record<string, number>;
  valid: boolean;
  /** Set only by adapters whose page states it (an ATS posting with its own apply route); otherwise unknown. */
  entry?: MynaviEntryDetection;
};

export type SnapshotChange = {
  added: Array<{ text: string; sectionLabel: string; selector: string; scope: 'company' | 'fallback' }>;
  removed: Array<{ text: string; sectionLabel: string; selector: string; scope: 'company' | 'fallback' }>;
  normalizedAdded: string[];
  normalizedRemoved: string[];
  beforeExcerpt: string;
  afterExcerpt: string;
  sectionLabel: string;
  selector: string;
  scope: 'company' | 'fallback';
  sectionKey: string;
  sharedChange: string;
};

type StoredSnapshot = { version: number; adapter: string; selector: string; sections: SnapshotSection[] };

export function normalizeUrl(input: string): string {
  const url = new URL(input.trim());
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('URL_SCHEME');
  if (url.username || url.password) throw new Error('URL_CREDENTIALS');
  if (url.port && !['80', '443'].includes(url.port)) throw new Error('URL_PORT');
  if (PRIVATE_HOST.test(url.hostname) || /^\[.*\]$/.test(url.hostname)) throw new Error('URL_PRIVATE_HOST');
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) if (key.toLowerCase().startsWith('utm_') || /^(fbclid|gclid|yclid)$/i.test(key)) url.searchParams.delete(key);
  url.hostname = url.hostname.toLowerCase();
  return url.toString();
}

const CONTENT_BLOCKS = 'h1,h2,h3,h4,h5,h6,p,li,dt,dd,th,td,time';
const EXCLUDED_DOM = [
  'script', 'style', 'noscript', 'svg', 'canvas', 'template', 'nav', 'header', 'footer', 'aside',
  'form', 'input', 'button', 'select', 'textarea', '[hidden]', '[aria-hidden="true"]',
  '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]', '[role="complementary"]',
  '[class*="global-nav" i]', '[id*="global-nav" i]', '[class*="gnav" i]', '[id*="gnav" i]',
  '[class*="global-banner" i]', '[id*="global-banner" i]', '[class*="site-banner" i]', '[id*="site-banner" i]',
  '[class*="top-banner" i]', '[id*="top-banner" i]', '[class*="header-banner" i]', '[id*="header-banner" i]',
  '[class*="breadcrumb" i]', '[id*="breadcrumb" i]', '[class*="cookie" i]', '[id*="cookie" i]',
  '[class*="recommend" i]', '[id*="recommend" i]', '[class*="related" i]', '[id*="related" i]',
  '[class*="carousel" i]', '[id*="carousel" i]', '[class*="campaign" i]', '[id*="campaign" i]',
  '[class*="advert" i]', '[id*="advert" i]', '[id*="analytics" i]', '[class*="analytics" i]',
].join(',');
const MYNAVI_RECOMMENDATION_DOM = [
  '.aiRecomend', '.recomend', '[id*="aiRcmd" i]',
  '[class*="aiPickup" i]', '[id*="aiPickup" i]', '[class*="recommend" i]', '[id*="recommend" i]',
  '[class*="related" i]', '[id*="related" i]',
].join(',');
const HEADING_NODES = 'h1,h2,h3,h4,h5,h6,[role="heading"]';

function normalizeLine(value: string): string {
  return value.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[\s\u00a0]+/g, ' ').trim();
}

function ignoredReason(line: string): string | null {
  if (!line || line.length < 2) return 'empty';
  if (/^(?:最終更新(?:日)?|更新日時?|更新日|generated|page generated|アクセス解析)\s*[:：]?\s*(?:20\d{2}|\d{4})/i.test(line)) return 'update-metadata';
  if (/^(?:20\d{2}[./年-]\d{1,2}[./月-]\d{1,2}日?\s*)?(?:更新|最終更新|updated)(?:日|日時)?\s*[:：]?\s*20\d{2}/i.test(line)) return 'update-metadata';
  if (/^(?:20\d{2}[./年-]\d{1,2}[./月-]\d{1,2}日?\s*)?(?:\d{1,2}:\d{2}(?::\d{2})?)$/.test(line)) return 'standalone-timestamp';
  if (PERSONALIZED_LINE.test(line)) return 'personalized-or-session-ui';
  if (/^(?:閲覧数|アクセス数|お気に入り数|いいね数|通知数|残り時間|カウントダウン)\s*[:：]?\s*[\d,０-９]+(?:件|人|回|秒|分|時間|日)?$/i.test(line)) return 'dynamic-count';
  if (/^(?:マイナビ|リクナビ|ホーム|トップ|企業検索|ログイン|ログアウト|会員登録|おすすめ|関連企業|広告|スポンサー|キャンペーン|cookie|クッキー)$/i.test(line)) return 'platform-chrome';
  if (/^(?:[0-9a-f]{8}-[0-9a-f-]{27,}|[0-9a-f]{24,}|[a-z0-9_-]{36,})$/i.test(line)) return 'generated-id';
  if (/(?:session|csrf|xsrf|token)\s*[=:]/i.test(line)) return 'session-token';
  return null;
}

function collectBlockLines($: CheerioAPI, node: any): string[] {
  const lines: string[] = [];
  $(node).find(CONTENT_BLOCKS).each((_index, element) => {
    const text = normalizeLine($(element).text());
    if (text) lines.push(text);
  });
  if (!lines.length) {
    const text = normalizeLine($(node).text());
    if (text) lines.push(text);
  }
  return [...new Set(lines)];
}

function cleanLines(rawLines: string[], ignored: Record<string, number>) {
  const lines: string[] = [];
  for (const raw of rawLines) {
    const line = normalizeLine(raw);
    const reason = ignoredReason(line);
    if (reason) {
      ignored[reason] = (ignored[reason] || 0) + 1;
      continue;
    }
    if (line.length <= 600) lines.push(line);
  }
  return [...new Set(lines)];
}

function rootForPage($: CheerioAPI, sourceType: SourceType, inputUrl?: string) {
  let hostname = '';
  try { hostname = inputUrl ? new URL(inputUrl).hostname.toLowerCase() : ''; } catch { /* URL is optional for fixture callers. */ }
  const isMynavi = sourceType === 'mynavi' || hostname === 'mynavi.jp' || hostname.endsWith('.mynavi.jp');
  const isRikunabi = hostname === 'rikunabi.com' || hostname.endsWith('.rikunabi.com');
  const adapter = isMynavi ? 'mynavi-v3' : isRikunabi ? 'rikunabi-v2' : sourceType === 'official' ? 'official-main-v2' : 'generic-main-v2';
  if (isMynavi) {
    const companyInfo = $('.companyInfo, #companyInfo').first();
    if (companyInfo.length && normalizeLine(companyInfo.text()).length >= 40) return { root: companyInfo, selector: '.companyInfo', adapter, isMynavi };
    return { root: $([]), selector: 'mynavi-company-whitelist-unavailable', adapter, isMynavi };
  }
  const selectors = isRikunabi
    ? ['main', '[role="main"]', '#contents', '#main', 'article']
    : ['main', '[role="main"]', 'article', '#mainContents', '#main', '#contents', '.mainContents'];
  for (const selector of selectors) {
    const candidate = $(selector).first();
    if (candidate.length && normalizeLine(candidate.text()).length >= 40) return { root: candidate, selector, adapter, isMynavi };
  }
  const contentCandidate = $('[class*="main-content" i], [id*="main-content" i], [class*="maincontents" i], [id*="maincontents" i]').first();
  if (contentCandidate.length && normalizeLine(contentCandidate.text()).length >= 40) {
    return { root: contentCandidate, selector: 'main-content-fallback', adapter, isMynavi };
  }
  return { root: $('body'), selector: 'body-recruitment-lines-only', adapter, isMynavi };
}

function domSelector($: CheerioAPI, node: any): string {
  const $node = $(node);
  const tag = String($node.prop('tagName') || 'node').toLowerCase();
  const id = $node.attr('id');
  const classes = ($node.attr('class') || '').split(/\s+/).filter(Boolean).slice(0, 3);
  return `${tag}${id ? `#${id}` : ''}${classes.map((name) => `.${name}`).join('')}`;
}

function repeatedMynaviCompanyCards($: CheerioAPI, node: any): boolean {
  const $node = $(node);
  const text = normalizeLine($node.text());
  const names = $node.find('[id*="relCorpName" i]').length;
  const industries = $node.find('[id*="relInd" i]').length;
  const headquarters = $node.find('[id*="relHq" i]').length;
  if (names >= 3 && industries >= 3 && headquarters >= 3) return true;
  const count = (pattern: RegExp) => (text.match(pattern) || []).length;
  return count(/検討リスト登録/g) >= 3 && count(/業種/g) >= 3 && count(/本社/g) >= 3;
}

/**
 * The boxes in `root` that hold a list of company cards. A box without one has none further in either, so what is inside
 * it is not read again: Workers Free allows 10 ms of CPU per request, and a check that goes over is killed with a 503.
 */
function repeatedCardBoxes($: CheerioAPI, root: any): any[] {
  const top = $(root)[0];
  if (!top || !repeatedMynaviCompanyCards($, top)) return [];
  const without = new Set<any>();
  return $(root).find('section,article,aside,[role="region"],div').toArray().filter((node: any) => {
    for (let parent = node.parent; parent && parent !== top; parent = parent.parent) if (without.has(parent)) return false;
    if (repeatedMynaviCompanyCards($, node)) return true;
    without.add(node);
    return false;
  });
}

function captureMynaviExcludedSections($: CheerioAPI, companyInfo: any) {
  const excluded: Array<{ heading: string; selector: string; normalizedTextLength: number; reason: string }> = [];
  const explicitNodes = $(MYNAVI_RECOMMENDATION_DOM).toArray();
  const explicitSet = new Set(explicitNodes);
  const explicitRoots = explicitNodes.filter((node: any) => !$(node).parents().toArray().some((parent: any) => explicitSet.has(parent)));
  const seen = new Set<any>(explicitRoots);
  for (const node of explicitRoots) {
    const $node = $(node);
    const heading = normalizeLine($node.find(HEADING_NODES).first().text()) ||
      (normalizeLine($node.find('#corpName').first().text()).slice(0, 100) || 'MyNavi recommendation / related-company module');
    excluded.push({ heading, selector: domSelector($, node), normalizedTextLength: normalizeLine($node.text()).length, reason: 'platform-recommendation-or-related-list' });
  }
  $(HEADING_NODES).each((_index, node) => {
    const heading = normalizeLine($(node).text());
    const insideExplicitModule = $(node).parents().toArray().some((parent: any) => explicitSet.has(parent));
    if (!heading || !PLATFORM_SECTION.test(heading) || seen.has(node) || insideExplicitModule) return;
    seen.add(node);
    excluded.push({ heading: heading.slice(0, 100), selector: domSelector($, node), normalizedTextLength: heading.length, reason: 'platform-or-personalized-section-heading' });
  });

  if (companyInfo?.length) {
    const candidates = repeatedCardBoxes($, companyInfo)
      .filter((node: any) => !$(node).parents().toArray().some((parent: any) => explicitSet.has(parent)));
    const candidateSet = new Set(candidates);
    const smallest = candidates.filter((node: any) => !$(node).find('section,article,aside,[role="region"],div').toArray().some((child: any) => candidateSet.has(child)));
    for (const node of smallest) {
      if (seen.has(node)) continue;
      seen.add(node);
      excluded.push({ heading: '繰り返し企業カード一覧', selector: domSelector($, node), normalizedTextLength: normalizeLine($(node).text()).length, reason: 'repeated-company-card-pattern' });
    }
  }
  return excluded;
}

function removeRepeatedMynaviCompanyCards($: CheerioAPI, companyInfo: any) {
  if (!companyInfo?.length) return;
  const explicit = new Set($(MYNAVI_RECOMMENDATION_DOM).toArray());
  const candidates = repeatedCardBoxes($, companyInfo);
  const candidateSet = new Set(candidates);
  const smallest = candidates.filter((node: any) => !$(node).find('section,article,aside,[role="region"],div').toArray().some((child: any) => candidateSet.has(child)));
  for (const node of smallest) {
    if (explicit.has(node)) continue;
    $(node).remove();
  }
  for (const node of explicit) $(node).remove();
}

const TRAILING_RECRUITMENT_BRACKET = /\s*[【［\[(（]\s*(?:(?:\d{2,4}年?(?:度|卒)?)\s*)?(?:新卒(?:・中途)?(?:採用|募集)?|中途(?:採用)?|キャリア(?:採用)?|採用(?:情報|サイト|ページ|トップ|特設サイト)?|募集要項|リクルートサイト|recruit(?:ing|ment)?|careers?)\s*[】］\])）]\s*$/i;
const TRAILING_RECRUITMENT_PHRASE = /(?:[\s・/／\-–—]+|の)?(?:(?:\d{2,4}年?(?:度|卒)?)\s*)?(?:新卒(?:・中途)?(?:採用(?:サイト|情報|ページ|トップ|特設サイト)?|募集)?|中途採用(?:サイト|情報|ページ|トップ)?|キャリア採用(?:サイト|情報|ページ|トップ)?|採用(?:情報(?:サイト)?|サイト|ページ|トップ|特設サイト)|募集要項|リクルートサイト)\s*$/i;
const TRAILING_SEPARATED_RECRUITMENT_WORD = /(?:[\s・/／\-–—]+|の)(?:(?:\d{2,4}年?(?:度|卒)?)\s*)?(?:採用|recruit(?:ing|ment)?(?:\s+site)?|careers?(?:\s+site)?|new\s+grad(?:uate)?s?(?:\s+recruit(?:ing|ment)?)?)\s*$/i;
const LEADING_RECRUITMENT_YEAR = /^(?:\d{4}年度?|\d{2,4}卒)\s+/;

function stripRecruitmentAffixes(value: string): string {
  let current = normalizeLine(value);
  for (let pass = 0; pass < 4; pass += 1) {
    const next = current
      .replace(TRAILING_RECRUITMENT_BRACKET, '')
      .replace(TRAILING_RECRUITMENT_PHRASE, '')
      .replace(TRAILING_SEPARATED_RECRUITMENT_WORD, '')
      .replace(LEADING_RECRUITMENT_YEAR, '')
      .trim();
    if (!next || next === current) break;
    current = next;
  }
  return current;
}

export function companyIdentityKey(value: string): string {
  return stripRecruitmentAffixes(value).normalize('NFKC').toLocaleLowerCase('ja-JP')
    .replace(/[【［\[(（][^】］\])）]*(?:グループ|グループ会社)[^】］\])）]*[】］\])）]/g, '')
    .replace(/[（(][a-z]{2,8}[)）]$/i, '')
    .replace(/株式会社|有限会社|合同会社|合名会社|合資会社|\(株\)|\(有\)|\(同\)|\(名\)|\(資\)/g, '')
    // English legal suffixes (Aiming Inc., AIMING Co., Ltd.) name the same company as 株式会社Aiming.
    .replace(/[\s,.]+(?:co\.?,?\s*ltd|company\s+limited|corporation|incorporated|inc|corp|ltd|limited|llc|k\.?\s*k|g\.?\s*k)\.?$/i, '')
    .replace(/[\p{P}\p{S}\s\u00a0]/gu, '');
}

// Words a page puts beside the company name: the graduation year, 新卒 / 採用, a job title after a slash.
const IDENTITY_QUALIFIER = /^(?:\d{2,4}(?:年度?|卒)?(?:卒|入社|新卒)?|新卒|中途|キャリア|採用|募集|本選考|インターン(?:シップ)?|エントリー|recruit(?:ment|ing)?|careers?|new\s*grad(?:uate)?s?)$/i;

/**
 * The whole name and each piece between clear separators (／ | ｜ 【】 （） and spaced dashes), each also without
 * qualifier words such as 28卒 or 新卒. 「28卒 QAエンジニア / 株式会社L is B」 thus yields 「株式会社L is B」. The pieces
 * are compared whole, so 東京ガスiネット never becomes 東京ガス.
 */
export function companyIdentityParts(value: string): string[] {
  const line = normalizeLine(value).normalize('NFKC');
  const pieces = [line, ...line.split(/\s*(?:[\/|｜【】「」『』\[\]]|\s[-–—]\s)\s*/)];
  const parts = new Set<string>();
  for (const piece of pieces) {
    const trimmed = piece.trim();
    if (!trimmed) continue;
    parts.add(trimmed);
    const words = trimmed.split(/\s+/);
    let start = 0;
    let end = words.length;
    while (start < end && IDENTITY_QUALIFIER.test(words[start])) start += 1;
    while (end > start && IDENTITY_QUALIFIER.test(words[end - 1])) end -= 1;
    if (end > start && (start > 0 || end < words.length)) parts.add(words.slice(start, end).join(' '));
  }
  return [...parts];
}

/**
 * Whether a company page names the registered company anywhere: title, site name or body, compared as identity keys
 * (legal forms, spacing and punctuation ignored). A group company recruiting on its parent's site, or an ATS page that
 * puts the job title first, still names the company somewhere; a wrong URL does not.
 */
export function pageMentionsCompany(html: string, expected: string): boolean {
  const expectedKey = companyIdentityKey(expected);
  if (expectedKey.length < 3) return false;
  const $ = load(html);
  $('script, style, noscript').remove();
  const text = [$('title').text(), $('meta[property="og:site_name"]').attr('content') || '', $('meta[property="og:title"]').attr('content') || '', $('body').text()].join('\n');
  return companyIdentityKey(text.slice(0, 2_000_000)).includes(expectedKey);
}

function identityKeyMatches(expectedKey: string, value: string): boolean {
  if (expectedKey.length < 2) return false;
  return companyIdentityParts(value).some((part) => companyIdentityKey(part) === expectedKey);
}

export function matchesCompanyIdentity(expected: string, actual: string): boolean {
  const expectedKey = companyIdentityKey(expected);
  return companyIdentityKey(actual).length >= 2 && identityKeyMatches(expectedKey, actual);
}

type IdentityCandidate = { value: string; source: string; explicit: boolean };

// Only MyNavi's company heading may declare a joint recruitment roster.
// Keep the full heading for diagnostics; match each listed employer as a whole.
function matchesHeading(expectedKey: string, candidate: IdentityCandidate): boolean {
  if (identityKeyMatches(expectedKey, candidate.value)) return true;
  if (candidate.source !== 'mynavi-company-heading' || expectedKey.length < 2) return false;
  const heading = candidate.value.normalize('NFKC');
  if (!/グループ(?:合同|一括)?(?:募集|採用)|合同募集/.test(heading)) return false;
  for (const match of heading.matchAll(/【([^【】]+)】|\[([^\[\]]+)\]/g)) {
    const roster = (match[1] ?? match[2]).replace(/^\s*(?:募集会社|募集企業|グループ募集|合同募集)\s*:\s*/, '');
    if (roster.includes(':')) continue;
    const members = roster.split(/[、,]/);
    if (members.length > 1 && members.some(member => companyIdentityKey(member) === expectedKey)) return true;
  }
  return false;
}

function cleanIdentityCandidate(value: string): string {
  // Not at 「・」: it is part of names such as オリックス・システム株式会社.
  const head = normalizeLine(value).replace(/\s*(?:\||｜| - | – | — ).*$/, '');
  return stripRecruitmentAffixes(head);
}

function isGenericRecruitmentLabel(value: string): boolean {
  const normalized = normalizeLine(value).replace(/[（(]\s*(?:新卒|中途|キャリア|採用)\s*[)）]$/i, '').trim();
  return /^(?:(?:\d{2,4}年?(?:度|卒)?)\s*)?(?:新卒|新卒採用|新卒募集|中途採用|キャリア採用|採用|採用情報|募集要項|採用サイト|採用ページ|リクルートサイト|recruit(?:ing|ment)?|careers?)$/i.test(normalized);
}

function findIdentityCandidates($: CheerioAPI, sourceType: SourceType, inputUrl?: string): IdentityCandidate[] {
  const candidates: IdentityCandidate[] = [];
  const add = (value: string, source: string, explicit: boolean) => {
    const cleaned = cleanIdentityCandidate(value);
    if (cleaned && !isGenericRecruitmentLabel(cleaned) && companyIdentityKey(cleaned)) candidates.push({ value: cleaned, source, explicit });
  };
  const host = (() => { try { return inputUrl ? new URL(inputUrl).hostname.toLowerCase() : ''; } catch { return ''; } })();
  const isMynavi = sourceType === 'mynavi' || host === 'mynavi.jp' || host.endsWith('.mynavi.jp');
  if (isMynavi) add($('#companyHead h1').first().text() || $('#companyHead').find('h1').first().text(), 'mynavi-company-heading', true);
  else {
    const siteName = $('meta[property="og:site_name"]').attr('content') || $('meta[name="application-name"]').attr('content') || '';
    add(siteName, 'site-name', /(?:株式会社|有限会社|合同会社|\(株\)|\(有\))/i.test(siteName));
    $('[itemprop="name"], [class*="company-name" i], [class*="corp-name" i], [class*="company_name" i], [class*="corp_name" i]').each((_index, node) => {
      const value = $(node).text();
      add(value, 'company-name-element', /(?:株式会社|有限会社|合同会社|\(株\)|\(有\))/i.test(value));
    });
    $('main h1, [role="main"] h1, article h1, h1').each((_index, node) => {
      const value = $(node).text();
      if (isGenericRecruitmentLabel(value)) return;
      add(value, 'heading', true);
    });
    const title = $('title').first().text();
    for (const part of normalizeLine(title).split(/\s*(?:\||｜| - | – | — )\s*/)) add(part, 'title', /(?:株式会社|有限会社|合同会社|\(株\)|\(有\))/i.test(part));
  }
  return candidates.filter((candidate, index) => candidates.findIndex((item) => companyIdentityKey(item.value) === companyIdentityKey(candidate.value)) === index);
}

export function evaluateIdentity(analysis: Pick<RecruitmentAnalysis, 'identityMatched' | 'valid'>): SourceHealthStatus | null {
  if (analysis.identityMatched === false) return 'identity_mismatch';
  if (!analysis.valid) return 'extraction_failed';
  if (analysis.identityMatched === null) return 'needs_review';
  return null;
}

export type MixiRecruitmentPost = { id: number; title: string; url: string };

export function isMixiRecruitmentListingUrl(input: string): boolean {
  try {
    const url = new URL(input);
    return url.protocol === 'https:' && url.hostname.toLowerCase() === MIXI_RECRUIT_HOST && url.pathname.replace(/\/$/, '') === '/jobs';
  } catch { return false; }
}

/** Uses the category ID published by MIXI's own recruitment page, not a guessed taxonomy ID. */
export function parseMixiNewGraduatePosts(listingHtml: string, payload: unknown): MixiRecruitmentPost[] {
  if (!Array.isArray(payload)) throw new Error('MIXI_API_INVALID_RESPONSE');
  const $ = load(listingHtml);
  const categoryScript = $('script').toArray().map((node) => $(node).text())
    .map((script) => script.match(/mixiObj\.catSlugToIdConversionTable\s*=\s*JSON\.parse\('([^']+)'\)/)?.[1])
    .find(Boolean);
  if (!categoryScript) throw new Error('MIXI_CATEGORY_MAP_UNAVAILABLE');
  let categoryId: number;
  try {
    const categories = JSON.parse(categoryScript) as Record<string, number | string>;
    categoryId = Number(categories['new-graduate']);
  } catch { throw new Error('MIXI_CATEGORY_MAP_INVALID'); }
  if (!Number.isInteger(categoryId) || categoryId <= 0) throw new Error('MIXI_CATEGORY_MAP_INVALID');

  const posts: MixiRecruitmentPost[] = [];
  for (const value of payload) {
    if (!value || typeof value !== 'object') continue;
    const post = value as { id?: unknown; status?: unknown; title?: { rendered?: unknown }; link?: unknown; categories?: unknown };
    const title = typeof post.title?.rendered === 'string' ? normalizeLine(post.title.rendered) : '';
    const categories = Array.isArray(post.categories) ? post.categories.map(Number) : [];
    if (post.status !== 'publish' || !categories.includes(categoryId) || !/2028年/.test(title) || !/MIXI新卒採用/.test(title)) continue;
    let url: URL;
    try { url = new URL(String(post.link)); } catch { throw new Error('MIXI_JOB_LINK_INVALID'); }
    // Some new-graduate posts are linked without the category (/recruitment-category/14679/); both serve the same
    // post, so that link is read at its new-graduate address, which the detail inspector checks.
    const linked = url.pathname.match(/^\/recruitment-category\/(?:new-graduate\/)?(\d+)\/?$/);
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== MIXI_RECRUIT_HOST || !linked) {
      throw new Error('MIXI_JOB_LINK_INVALID');
    }
    const id = Number(post.id);
    if (!Number.isInteger(id) || id <= 0) throw new Error('MIXI_JOB_ID_INVALID');
    if (Number(linked[1]) !== id) throw new Error('MIXI_JOB_LINK_INVALID');
    url.pathname = `/recruitment-category/new-graduate/${id}/`;
    posts.push({ id, title, url: url.toString() });
  }
  return posts.sort((left, right) => left.id - right.id);
}

function inspectMixiRecruitmentDetail(html: string, inputUrl: string, targetCompanyName?: string): RecruitmentAnalysis {
  const $ = load(html);
  const hostname = (() => { try { return new URL(inputUrl).hostname.toLowerCase(); } catch { return ''; } })();
  const url = (() => { try { return new URL(inputUrl); } catch { return null; } })();
  const title = normalizeLine($('#content h1, .content h1, h1').first().text() || $('title').first().text().split(/\s+-\s+/)[0]);
  const isMixiJob = hostname === MIXI_RECRUIT_HOST && Boolean(url && /^\/recruitment-category\/new-graduate\/\d+\/?$/.test(url.pathname));
  const titleMatches = /2028年/.test(title) && /MIXI新卒採用/.test(title);
  const declaredCompany = isMixiJob && titleMatches
    ? '株式会社MIXI'
    : findIdentityCandidates($, 'official', inputUrl).find((candidate) => candidate.explicit)?.value || null;
  const detectedCompanyName = declaredCompany;
  const identityMatched = targetCompanyName && detectedCompanyName
    ? matchesCompanyIdentity(targetCompanyName, detectedCompanyName)
    : null;

  $(EXCLUDED_DOM).remove();
  removePlatformModules($, $('body'));
  const ignored: Record<string, number> = {};
  const sections: SnapshotSection[] = [];
  let applyUrl: string | null = null;
  if (isMixiJob && titleMatches) {
    const titleLines = cleanLines([`募集職種: ${title}`], ignored);
    const detailUrl = url?.toString() || inputUrl;
    titleLines.push(`詳細ページ: ${detailUrl}`);
    sections.push({ label: '募集職種', selector: 'mixi-job-title', scope: 'company', lines: titleLines, meaningfulLines: titleLines });
    const allowedHeading = /^(?:概要|募集内容|応募条件)$/;
    $('h2').each((_index, heading) => {
      const label = normalizeLine($(heading).text());
      if (!allowedHeading.test(label)) return;
      const lines = cleanLines(siblingSectionLines($, heading).filter((line) => line !== label), ignored);
      if (lines.length) sections.push({ label, selector: `heading:h2:${label}`, scope: 'company', lines, meaningfulLines: lines });
    });
    const entryLink = $('a[href]').toArray().map((node) => {
      const label = normalizeLine($(node).attr('aria-label') || $(node).text());
      const href = $(node).attr('href');
      if (label !== 'エントリーする' || !href) return null;
      try {
        const entry = new URL(href, inputUrl);
        return entry.protocol === 'https:' && entry.hostname.toLowerCase() === 'mixi-recruit.snar.jp' && entry.pathname === '/entry.aspx' && entry.searchParams.has('entryid') ? entry.toString() : null;
      } catch { return null; }
    }).find(Boolean);
    applyUrl = entryLink || null;
    if (entryLink) sections.push({ label: '応募リンク', selector: 'mixi-official-entry-link', scope: 'company', lines: [`応募リンク: ${entryLink}`], meaningfulLines: [`応募リンク: ${entryLink}`] });
  }
  const lines = [...new Set(sections.flatMap((section) => section.lines))];
  const text = lines.join('\n');
  const bodyDetails = sections.filter((section) => ['概要', '募集内容', '応募条件'].includes(section.label)).flatMap((section) => section.lines).join('\n');
  const rawLines = $('body').length ? collectBlockLines($, $('body')[0]) : [];
  // Not every post has a 募集内容 heading (the design post goes 概要 → 応募条件).
  const valid = isMixiJob && titleMatches && sections.some((section) => ['概要', '募集内容'].includes(section.label)) && bodyDetails.length >= 100;
  return {
    adapter: 'mixi-wp-detail-v1', selector: 'mixi-official-new-graduate-detail',
    rawTextLength: normalizeLine($('body').text()).length, cleanedTextLength: text.length,
    recruitmentTextLength: bodyDetails.length, highConfidenceLines: lines.filter((line) => HIGH_CONFIDENCE_RECRUITMENT.test(line)),
    text, sections, excludedSections: [], identityMatched, detectedCompanyName, rawLines, ignored, valid,
    ...(valid && applyUrl ? { entry: { status: 'open' as const, url: applyUrl, signal: 'エントリーする' } } : {}),
  };
}

function inspectHrmosJobPage(html: string, inputUrl: string, targetCompanyName?: string): RecruitmentAnalysis {
  const $ = load(html);
  let url: URL | null = null;
  try { url = new URL(inputUrl); } catch { /* invalid URL is handled as an invalid page below */ }
  const jobPath = url?.hostname.toLowerCase() === HRMOS_HOST && /^\/pages\/[^/]+\/jobs\/[^/]+\/?$/.test(url.pathname);
  const title = normalizeLine($('main h1, article h1, h1').first().text());
  let companyName: string | null = null;
  $('table').each((_index, table) => {
    const caption = normalizeLine($(table).find('caption').first().text());
    if (!/会社情報/.test(caption)) return;
    $(table).find('tr').each((_rowIndex, row) => {
      const label = normalizeLine($(row).find('th').first().text());
      if (label === '会社名') companyName = normalizeLine($(row).find('td').first().text()) || null;
    });
  });
  const identityCandidates = findIdentityCandidates($, 'official', inputUrl);
  const fallbackCompany = identityCandidates.find((candidate) => candidate.explicit)?.value || null;
  const detectedCompanyName = companyName || fallbackCompany;
  // HRMOS's 会社情報 table names the company outright and decides; without it, the page naming the company anywhere does.
  const identityMatched = !targetCompanyName ? null
    : companyName ? matchesCompanyIdentity(targetCompanyName, companyName)
      : detectedCompanyName && matchesCompanyIdentity(targetCompanyName, detectedCompanyName) || pageMentionsCompany(html, targetCompanyName)
        ? true : detectedCompanyName ? false : null;

  const ignored: Record<string, number> = {};
  const lines: string[] = [];
  if (title) lines.push(`職種: ${title}`);
  const canonical = $('link[rel="canonical"]').attr('href');
  const detailUrl = (() => {
    try {
      const candidate = new URL(canonical || inputUrl, inputUrl);
      return url && candidate.protocol === 'https:' && candidate.hostname === url.hostname && candidate.pathname === url.pathname ? candidate.toString() : null;
    } catch { return null; }
  })();
  if (detailUrl) lines.push(`詳細ページ: ${detailUrl}`);

  const markdown = $('article.pg-body .pg-markdown, .pg-body .pg-markdown').first();
  const markdownLines = markdown.length ? cleanLines(collectBlockLines($, markdown[0]), ignored) : [];
  lines.push(...markdownLines);
  const jobTable = $('article.pg-body section.pg-descriptions table, .pg-body section.pg-descriptions table').toArray()
    .find((table) => !/会社情報/.test(normalizeLine($(table).find('caption').first().text())));
  const jobFieldLines = jobTable ? cleanLines(collectBlockLines($, jobTable), ignored) : [];
  lines.push(...jobFieldLines);

  const applyPath = url ? `${url.pathname.replace(/\/$/, '')}/apply` : '';
  const applyUrl = $('a.jsc-apply-trigger[href]:not(.sg-hide)').toArray().map((node) => {
    const href = $(node).attr('href');
    if (!href || entryActionIsDisabled($, node)) return null;
    try {
      const candidate = new URL(href, inputUrl);
      return url && candidate.protocol === 'https:' && candidate.origin === url.origin && !candidate.username && !candidate.password && candidate.pathname === applyPath ? candidate.toString() : null;
    } catch { return null; }
  }).find(Boolean);
  if (applyUrl) lines.push(`応募ページ: ${applyUrl}`);
  const uniqueLines = [...new Set(lines)].slice(0, 1000);
  const content = [...markdownLines, ...jobFieldLines].join('\n');
  const valid = Boolean(jobPath && title && detailUrl && markdownLines.length && jobFieldLines.length && content.length >= 100);
  const section: SnapshotSection[] = uniqueLines.length ? [{ label: '募集要項', selector: 'hrmos-job-body-and-fields', scope: 'company', lines: uniqueLines, meaningfulLines: uniqueLines }] : [];
  const text = uniqueLines.join('\n');
  return {
    adapter: 'hrmos-job-v1', selector: 'hrmos-public-job-detail',
    rawTextLength: normalizeLine($('body').text()).length, cleanedTextLength: text.length,
    recruitmentTextLength: content.length, highConfidenceLines: uniqueLines.filter((line) => HIGH_CONFIDENCE_RECRUITMENT.test(line)),
    text, sections: section, excludedSections: [], identityMatched, detectedCompanyName,
    rawLines: $('body').length ? collectBlockLines($, $('body')[0]) : [], ignored, valid,
    ...(valid && applyUrl ? { entry: postingEntry(title, applyUrl, 'HRMOS 応募ボタン') } : {}),
  };
}

type TalentioDetail = { name?: unknown; value?: unknown; selected?: unknown };

function talentioDetailLines(details: unknown, ignored: Record<string, number>): string[] {
  if (!Array.isArray(details)) return [];
  const lines: string[] = [];
  for (const detail of details as TalentioDetail[]) {
    if (!detail || detail.selected === false || typeof detail.value !== 'string') continue;
    const body = detail.value.split('\n').map((line) => normalizeLine(line.replace(/\*\*|__/g, '').replace(/^#+\s*/, ''))).filter(Boolean);
    const cleaned = cleanLines(body, ignored);
    if (!cleaned.length) continue;
    const name = typeof detail.name === 'string' ? normalizeLine(detail.name) : '';
    if (name) lines.push(`【${name}】`);
    lines.push(...cleaned);
  }
  return lines;
}

/**
 * Talentio job pages draw the posting in the browser: the HTML carries it only as the `data-react-props` of
 * RecruitmentOpenPageView. The job's own fields are read from there; the company attributes (設立, 資本金 …) are left out.
 */
function inspectTalentioPage(html: string, inputUrl: string, targetCompanyName?: string): RecruitmentAnalysis {
  const $ = load(html);
  let url: URL | null = null;
  try { url = new URL(inputUrl); } catch { /* handled as an invalid page below */ }
  const pagePath = url?.hostname.toLowerCase() === TALENTIO_HOST && TALENTIO_PAGE_PATH.test(url.pathname);
  let page: Record<string, unknown> | null = null;
  $('[data-react-class]').each((_index, node) => {
    if (page || !/RecruitmentOpenPageView/.test($(node).attr('data-react-class') || '')) return;
    try {
      const props = JSON.parse($(node).attr('data-react-props') || '{}');
      if (props && typeof props.recruitmentOpenPage === 'object') page = props.recruitmentOpenPage;
    } catch { /* not readable: an invalid page */ }
  });
  const opening = page as Record<string, unknown> | null;
  const identityCandidates = findIdentityCandidates($, 'official', inputUrl);
  const expectedKey = targetCompanyName ? companyIdentityKey(targetCompanyName) : '';
  const matched = expectedKey ? identityCandidates.find((candidate) => identityKeyMatches(expectedKey, candidate.value)) : undefined;
  const detectedCompanyName = matched?.value || identityCandidates[0]?.value || null;
  const identityMatched = targetCompanyName
    ? (matched || pageMentionsCompany(html, targetCompanyName) ? true : detectedCompanyName ? false : null)
    : null;

  const ignored: Record<string, number> = {};
  const title = opening && typeof opening.name === 'string' ? normalizeLine(opening.name) : '';
  const details = opening ? [...talentioDetailLines(opening.requisitionDetails, ignored), ...talentioDetailLines(opening.jobDescriptionDetails, ignored)] : [];
  const lines: string[] = [];
  if (title) lines.push(`職種: ${title}`);
  const sameOrigin = (value: unknown) => {
    if (typeof value !== 'string' || !url) return null;
    try { const candidate = new URL(value, inputUrl); return candidate.protocol === 'https:' && candidate.hostname === url.hostname ? candidate.toString() : null; } catch { return null; }
  };
  const detailUrl = sameOrigin(opening?.publishedUrl);
  const applyUrl = sameOrigin(opening?.publishedApplyUrl);
  if (detailUrl) lines.push(`詳細ページ: ${detailUrl}`);
  lines.push(...details);
  if (applyUrl) lines.push(`応募ページ: ${applyUrl}`);
  const uniqueLines = [...new Set(lines)].slice(0, 1000);
  const content = details.join('\n');
  const valid = Boolean(pagePath && title && content.length >= 100);
  const sections: SnapshotSection[] = uniqueLines.length ? [{ label: '募集要項', selector: 'talentio-open-page-props', scope: 'company', lines: uniqueLines, meaningfulLines: uniqueLines }] : [];
  const text = uniqueLines.join('\n');
  return {
    adapter: 'talentio-open-page-v1', selector: 'talentio-recruitment-open-page',
    rawTextLength: normalizeLine($('body').text()).length, cleanedTextLength: text.length,
    recruitmentTextLength: content.length, highConfidenceLines: uniqueLines.filter((line) => HIGH_CONFIDENCE_RECRUITMENT.test(line)),
    text, sections, excludedSections: [], identityMatched, detectedCompanyName,
    rawLines: uniqueLines, ignored, valid,
    // A published Talentio page with its apply form is open; an unpublished one is no longer served.
    ...(valid && applyUrl && url && new URL(applyUrl).pathname === `${url.pathname.replace(/\/$/, '')}/apply`
      ? { entry: postingEntry(title, applyUrl, 'Talentio 応募フォーム') } : {}),
  };
}

export function classifyFetchFailure(message: string): SourceHealthStatus {
  if (message === 'LOGIN_REQUIRED' || message === 'ACCESS_RESTRICTED') return 'auth_required';
  if (message.startsWith('MIXI_')) return 'extraction_failed';
  if (message === 'INSUFFICIENT_PUBLIC_CONTENT' || message === 'UNSUPPORTED_CONTENT_TYPE') return 'extraction_failed';
  if (message === 'ROBOTS_DISALLOWED' || message === 'ROBOTS_POLICY_UNVERIFIABLE' || message === 'RATE_LIMITED') return 'needs_review';
  if (/^(?:HTTP_(?:4\d\d|5\d\d)|DNS_CHECK_FAILED|URL_|REDIRECT_|TOO_MANY_REDIRECTS|FETCH_|UND_ERR_|ECONN|ETIMEDOUT|TIMEOUT|UNKNOWN_ERROR)/.test(message)) return 'unreachable';
  return 'needs_review';
}

function siblingSectionLines($: CheerioAPI, heading: any): string[] {
  const $parent = $(heading).parent();
  const $anchor = $parent.children().length === 1 ? $parent : $(heading);
  const tag = String($anchor.prop('tagName') || '').toLowerCase();
  const level = /^h[1-6]$/.test(tag) ? Number(tag[1]) : 6;
  const raw: string[] = [normalizeLine($(heading).text())];
  $anchor.nextAll().each((_index, sibling) => {
    const $sibling = $(sibling);
    const nextHeading = $sibling.is('h1,h2,h3,h4,h5,h6,[role="heading"]') ? $sibling : $sibling.find('h1,h2,h3,h4,h5,h6,[role="heading"]').first();
    if (nextHeading.length) {
      const nextTag = String(nextHeading.prop('tagName') || '').toLowerCase();
      const nextLevel = /^h[1-6]$/.test(nextTag) ? Number(nextTag[1]) : Number(nextHeading.attr('aria-level') || 6);
      if (nextLevel <= level) return false;
    }
    raw.push(...collectBlockLines($, sibling));
    return undefined;
  });
  return [...new Set(raw.filter(Boolean))];
}

function removePlatformModules($: CheerioAPI, root: any) {
  $(root).find(HEADING_NODES).each((_index, heading) => {
    const label = normalizeLine($(heading).text());
    if (!label || !PLATFORM_SECTION.test(label)) return;
    const ancestors = $(heading).parentsUntil(root).toArray();
    const module = ancestors.find((ancestor: any) => {
      const $ancestor = $(ancestor);
      const text = normalizeLine($ancestor.text());
      if (!$ancestor.is('section,article,aside,[role="region"],div') || text.length < label.length + 8 || text.length > 12_000) return false;
      const hasOtherCompanySection = $ancestor.find(HEADING_NODES).toArray().some((other: any) => other !== heading && COMPANY_SECTION.test(normalizeLine($(other).text())) && !PLATFORM_SECTION.test(normalizeLine($(other).text())));
      return !hasOtherCompanySection;
    });
    if (module) {
      $(module).remove();
      return;
    }

    const parent = $(heading).parent();
    const anchor = parent.children().length === 1 ? parent : $(heading);
    const level = headingLevel($, heading);
    anchor.nextAll().each((_siblingIndex, sibling) => {
      const $sibling = $(sibling);
      const nextHeading = $sibling.is(HEADING_NODES) ? $sibling : $sibling.find(HEADING_NODES).first();
      if (nextHeading.length && headingLevel($, nextHeading[0]) <= level) return false;
      $sibling.remove();
      return undefined;
    });
    $(heading).remove();
  });
}

function headingLevel($: CheerioAPI, heading: any): number {
  const tag = String($(heading).prop('tagName') || '').toLowerCase();
  return /^h[1-6]$/.test(tag) ? Number(tag[1]) : Number($(heading).attr('aria-level') || 6);
}

function extractCompanySections($: CheerioAPI, root: any, ignored: Record<string, number>): SnapshotSection[] {
  const sections: SnapshotSection[] = [];
  const seen = new Set<string>();
  $(root).find(HEADING_NODES).each((_index, heading) => {
    const label = normalizeLine($(heading).text());
    const level = headingLevel($, heading);
    if (!label || level < 2 || label.length > 80 || !COMPANY_SECTION.test(label) || PLATFORM_SECTION.test(label)) return;
    const $container = $(heading).closest('section,article,[class*="section" i],[id*="section" i],[class*="block" i],[id*="block" i]');
    let rawLines: string[];
    let selector: string;
    const containerHeadings = $container.find(HEADING_NODES).toArray();
    const hasPeerCompanyHeading = containerHeadings.some((other: any) => other !== heading && headingLevel($, other) <= level && COMPANY_SECTION.test(normalizeLine($(other).text())) && !PLATFORM_SECTION.test(normalizeLine($(other).text())));
    if ($container.length && $container[0] !== root && normalizeLine($container.text()).length <= 12_000 && !hasPeerCompanyHeading) {
      rawLines = collectBlockLines($, $container[0]);
      selector = 'company-section-container';
    } else {
      rawLines = siblingSectionLines($, heading);
      selector = `heading:${String($(heading).prop('tagName') || 'role').toLowerCase()}`;
    }
    const cleaned = cleanLines(rawLines.filter((line) => normalizeLine(line) !== label), ignored);
    if (!cleaned.length) return;
    const key = `${label.toLowerCase()}\n${cleaned.join('\n')}`;
    if (seen.has(key)) return;
    seen.add(key);
    sections.push({ label, selector, scope: 'company', lines: cleaned, meaningfulLines: cleaned });
  });
  return sections;
}

function extractMynaviSections($: CheerioAPI, companyInfo: any, ignored: Record<string, number>): SnapshotSection[] {
  const sections: SnapshotSection[] = [];
  const companyHeader = $('#companyHead').first();
  if (companyHeader.length) {
    const lines = cleanLines(collectBlockLines($, companyHeader[0]), ignored);
    if (lines.length) sections.push({ label: '会社概要', selector: '#companyHead', scope: 'company', lines, meaningfulLines: lines });
  }
  if (companyInfo?.length) sections.push(...extractCompanySections($, companyInfo[0], ignored));
  return [...new Map(sections.map((section) => [`${section.label}\n${section.selector}\n${section.lines.join('\n')}`, section])).values()];
}

function meaningfulFallbackLines(lines: string[]) {
  return lines.filter((line) => RECRUITMENT.test(line));
}

function normalizedSnapshot(analysis: Pick<RecruitmentAnalysis, 'adapter' | 'selector' | 'sections'>): StoredSnapshot {
  return { version: SNAPSHOT_VERSION, adapter: analysis.adapter, selector: analysis.selector, sections: analysis.sections };
}

export function serializeSnapshot(analysis: RecruitmentAnalysis): string {
  return JSON.stringify(normalizedSnapshot(analysis));
}

function parseSnapshot(value: string | null | undefined): StoredSnapshot | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as StoredSnapshot;
    if (parsed.version !== SNAPSHOT_VERSION || typeof parsed.adapter !== 'string' || typeof parsed.selector !== 'string' || !Array.isArray(parsed.sections)) return null;
    if (!parsed.sections.every((section) => section && typeof section.label === 'string' && typeof section.selector === 'string' && (section.scope === 'company' || section.scope === 'fallback') && Array.isArray(section.lines) && section.lines.every((line) => typeof line === 'string') && Array.isArray(section.meaningfulLines))) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function hasCompatibleSnapshot(value: string | null | undefined, analysis: RecruitmentAnalysis): boolean {
  const previous = parseSnapshot(value);
  return Boolean(previous && previous.adapter === analysis.adapter && previous.selector === analysis.selector && previous.sections.some((section) => section.meaningfulLines.some((line) => typeof line === 'string' && RECRUITMENT.test(line) && !ignoredReason(line))) && !previous.sections.every((section) => section.lines.every((line) => /募集が見つかりませんでした|取得に失敗|^\s*$/.test(line))));
}

export function snapshotLines(value: string | null | undefined): string[] {
  const previous = parseSnapshot(value);
  return previous ? previous.sections.flatMap((section) => section.lines) : (value || '').split('\n').filter(Boolean);
}

export function redactDiagnosticLine(value: string): string {
  const line = normalizeLine(value);
  const reason = ignoredReason(line);
  return reason ? `[${reason}]` : line.slice(0, 240);
}

/// Numbers, dates and links in a line: an edit that keeps all of them is wording, not new information.
function lineFacts(line: string): string {
  const text = normalizeLine(line);
  const urls = text.match(/https?:\/\/\S+/g) || [];
  const numbers = text.replace(/https?:\/\/\S+/g, ' ').match(/\d+/g) || [];
  return [...urls, ...numbers].join('|');
}

/// Characters that differ between two lines once punctuation and spaces are dropped (insertions + deletions).
function changedCharacters(left: string, right: string): number {
  const normalize = (value: string) => Array.from(normalizeLine(value).toLowerCase().replace(/[\p{P}\p{S}\s]/gu, ''));
  const a = normalize(left), b = normalize(right);
  let row = new Array<number>(b.length + 1).fill(0);
  for (const char of a) {
    const next = [0];
    for (let index = 0; index < b.length; index += 1) next.push(char === b[index] ? row[index] + 1 : Math.max(row[index + 1], next[index]));
    row = next;
  }
  return a.length + b.length - 2 * row[b.length];
}

/// Pairs each removed line with the closest added line in the same section. A pair that differs by only a few characters
/// (at most 2, or 12% of the longer line) and keeps the same numbers, dates and links is a typo / wording / punctuation
/// edit, and neither side is reported. Appending a sentence or changing any figure is still a change.
function cosmeticEdits<T extends { text: string; section: SnapshotSection }>(removed: T[], added: T[]): Set<T> {
  const cosmetic = new Set<T>();
  for (const before of removed) {
    let best: T | null = null, bestChanged = Infinity;
    for (const after of added) {
      if (cosmetic.has(after) || after.section.label !== before.section.label || after.section.selector !== before.section.selector) continue;
      const changed = changedCharacters(before.text, after.text);
      if (changed < bestChanged) { best = after; bestChanged = changed; }
    }
    if (!best || lineFacts(before.text) !== lineFacts(best.text)) continue;
    const longer = Math.max(Array.from(before.text).length, Array.from(best.text).length);
    if (bestChanged <= Math.max(2, Math.floor(longer * 0.12))) { cosmetic.add(before); cosmetic.add(best); }
  }
  return cosmetic;
}

export function compareSnapshots(before: string | null | undefined, after: RecruitmentAnalysis): SnapshotChange | null {
  const previous = parseSnapshot(before);
  if (!previous || previous.adapter !== after.adapter || previous.selector !== after.selector) return null;
  const oldRecords = new Map<string, SnapshotSection>();
  const newRecords = new Map<string, SnapshotSection>();
  for (const section of previous.sections) for (const line of section.lines) if (!oldRecords.has(line)) oldRecords.set(line, section);
  for (const section of after.sections) for (const line of section.lines) if (!newRecords.has(line)) newRecords.set(line, section);
  const isMeaningful = (line: string, section: SnapshotSection) => {
    if (line.length < 2 || ignoredReason(line)) return false;
    if (section.scope !== 'company') return section.meaningfulLines.includes(line) && RECRUITMENT.test(line);
    if (PROFILE_SECTION.test(normalizeLine(section.label))) return RECRUITMENT.test(line);
    return COMPANY_SECTION.test(section.label);
  };
  const addedRecords = [...newRecords].filter(([line]) => !oldRecords.has(line)).map(([text, section]) => ({ text, section }));
  const removedRecords = [...oldRecords].filter(([line]) => !newRecords.has(line)).map(([text, section]) => ({ text, section }));
  const cosmetic = cosmeticEdits(removedRecords, addedRecords);
  const meaningfulAdded = addedRecords.filter((record) => !cosmetic.has(record) && isMeaningful(record.text, record.section));
  const meaningfulRemoved = removedRecords.filter((record) => !cosmetic.has(record) && isMeaningful(record.text, record.section));
  if (!meaningfulAdded.length && !meaningfulRemoved.length) return null;
  const uniqueAdded = [...new Map(meaningfulAdded.map((record) => [record.text, record])).values()];
  const uniqueRemoved = [...new Map(meaningfulRemoved.map((record) => [record.text, record])).values()];
  const first = uniqueAdded[0] || uniqueRemoved[0];
  const previousExcerpt = uniqueRemoved.slice(0, 4).map((record) => record.text).join('\n') || previous.sections.flatMap((section) => section.lines.filter((line) => RECRUITMENT.test(line))).slice(-4).join('\n');
  const afterExcerpt = uniqueAdded.slice(0, 4).map((record) => record.text).join('\n');
  const added = uniqueAdded.map(({ text, section }) => ({ text, sectionLabel: section.label, selector: section.selector, scope: section.scope }));
  const removed = uniqueRemoved.map(({ text, section }) => ({ text, sectionLabel: section.label, selector: section.selector, scope: section.scope }));
  return {
    added: added.slice(0, 8),
    removed: removed.slice(0, 8),
    normalizedAdded: [...new Set(addedRecords.map((record) => record.text))].slice(0, 12),
    normalizedRemoved: [...new Set(removedRecords.map((record) => record.text))].slice(0, 12),
    beforeExcerpt: previousExcerpt,
    afterExcerpt: afterExcerpt || uniqueRemoved.slice(0, 4).map((record) => record.text).join('\n'),
    sectionLabel: first.section.label,
    selector: first.section.selector,
    scope: first.section.scope,
    sectionKey: `${first.section.scope}:${normalizeLine(first.section.label).toLowerCase() || first.section.selector}`,
    sharedChange: [...uniqueAdded.map((record) => `+${record.text}`), ...uniqueRemoved.map((record) => `-${record.text}`)].slice(0, 8).join('\n'),
  };
}

export function inspectRecruitmentContent(html: string, sourceType: SourceType, inputUrl?: string, targetCompanyName?: string): RecruitmentAnalysis {
  let hostname = '';
  let pathname = '';
  try { const parsed = inputUrl ? new URL(inputUrl) : null; hostname = parsed?.hostname.toLowerCase() || ''; pathname = parsed?.pathname || ''; } catch { /* The generic inspector handles invalid optional URLs. */ }
  if (hostname === HRMOS_HOST && /^\/pages\/[^/]+\/jobs\/[^/]+\/?$/.test(pathname)) return inspectHrmosJobPage(html, inputUrl || '', targetCompanyName);
  if (hostname === TALENTIO_HOST && TALENTIO_PAGE_PATH.test(pathname)) return inspectTalentioPage(html, inputUrl || '', targetCompanyName);
  if (hostname === MIXI_RECRUIT_HOST && /^\/recruitment-category\/new-graduate\/\d+\/?$/.test(pathname)) return inspectMixiRecruitmentDetail(html, inputUrl || '', targetCompanyName);
  const $ = load(html);
  const rawTextLength = normalizeLine($('body').text()).length;
  const { root, selector, adapter, isMynavi } = rootForPage($, sourceType, inputUrl);
  const excludedSections = isMynavi ? captureMynaviExcludedSections($, root) : [];
  if (isMynavi) {
    $(MYNAVI_RECOMMENDATION_DOM).remove();
    removeRepeatedMynaviCompanyCards($, root);
  } else {
    $(EXCLUDED_DOM).remove();
  }
  removePlatformModules($, root);
  const ignored: Record<string, number> = {};
  const rawLines = root.length ? collectBlockLines($, root[0]) : [];
  const cleaned = cleanLines(rawLines, ignored);
  const specificSections = isMynavi
    ? extractMynaviSections($, root, ignored)
    : root.length ? extractCompanySections($, root[0], ignored) : [];
  const fallbackMeaningful = isMynavi ? [] : meaningfulFallbackLines(cleaned);
  const fallback = {
    label: '採用関連ページ',
    selector,
    scope: 'fallback' as const,
    lines: fallbackMeaningful,
    meaningfulLines: fallbackMeaningful,
  };
  const sections = specificSections.length ? specificSections : fallback.lines.length ? [fallback] : [];
  const allLines = [...new Set(sections.flatMap((section) => section.lines))].slice(0, 100_000);
  const meaningfulLines = [...new Set(sections.flatMap((section) => section.scope === 'company' ? section.lines : section.meaningfulLines))];
  const highConfidenceLines = meaningfulLines.filter((line) => HIGH_CONFIDENCE_RECRUITMENT.test(line));
  const recruitmentTextLength = meaningfulLines.filter((line) => RECRUITMENT.test(line)).join('\n').length;
  const text = allLines.join('\n').slice(0, 100_000);
  const identityCandidates = findIdentityCandidates($, sourceType, inputUrl);
  const expectedKey = targetCompanyName ? companyIdentityKey(targetCompanyName) : '';
  const matchedCandidate = expectedKey ? identityCandidates.find((candidate) => matchesHeading(expectedKey, candidate)) : undefined;
  const explicitMismatch = expectedKey && !matchedCandidate ? identityCandidates.find((candidate) => candidate.explicit) : undefined;
  // MyNavi names the company in one heading, so that alone decides. A company site may name it anywhere.
  const mentioned = Boolean(targetCompanyName && !isMynavi && !matchedCandidate && pageMentionsCompany(html, targetCompanyName));
  const identityMatched = targetCompanyName
    ? matchedCandidate || mentioned ? true : isMynavi || explicitMismatch ? false : null
    : null;
  const detectedCompanyName = matchedCandidate?.value || explicitMismatch?.value || identityCandidates[0]?.value || null;
  const hasCanonicalMynaviSection = !isMynavi || specificSections.some((section) => section.selector !== '#companyHead');
  return {
    adapter,
    selector: specificSections.length ? (isMynavi ? 'mynavi-company-whitelist' : 'company-sections') : selector,
    rawTextLength,
    cleanedTextLength: text.length,
    recruitmentTextLength,
    highConfidenceLines,
    text,
    sections,
    excludedSections,
    identityMatched,
    detectedCompanyName,
    rawLines,
    ignored,
    valid: hasCanonicalMynaviSection && (meaningfulLines.join('\n').length >= 80 || highConfidenceLines.length > 0),
  };
}

export function extractMeaningfulText(html: string, sourceType: SourceType, inputUrl?: string): string {
  return inspectRecruitmentContent(html, sourceType, inputUrl).text;
}

export function detectMeaningfulChange(before: string, after: string) {
  if (!before || before === after) return null;
  const oldLines = new Set(before.split('\n'));
  const newLines = after.split('\n').filter((line) => !oldLines.has(line));
  const relevant = newLines.filter((line) => RECRUITMENT.test(line));
  if (!relevant.length) return null;
  return { added: relevant.slice(0, 8), beforeExcerpt: before.split('\n').filter((line) => RECRUITMENT.test(line)).slice(-4).join('\n'), afterExcerpt: relevant.slice(0, 4).join('\n') };
}

export type SharedChangeCandidate = { targetId: string; companyId: string; host: string; selector: string; sectionKey: string; scope: 'company' | 'fallback'; text: string; runId?: string };

function compareTextSimilarity(left: string, right: string): number {
  const normalize = (value: string) => normalizeLine(value).toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '');
  const a = normalize(left), b = normalize(right);
  if (a === b) return 1;
  if (Math.min(a.length, b.length) < 12) return 0;
  const bigrams = (value: string) => new Set(Array.from({ length: value.length - 1 }, (_item, index) => value.slice(index, index + 2)));
  const aa = bigrams(a), bb = bigrams(b);
  const overlap = [...aa].filter((part) => bb.has(part)).length;
  return (2 * overlap) / (aa.size + bb.size);
}

function platformHost(host: string): string {
  const value = host.toLowerCase().replace(/^www\./, '');
  for (const suffix of ['mynavi.jp', 'rikunabi.com']) if (value === suffix || value.endsWith(`.${suffix}`)) return suffix;
  return value;
}

export function findPlatformSharedChanges(candidates: SharedChangeCandidate[], minCompanies = 3): Set<string> {
  const grouped = new Map<string, SharedChangeCandidate[]>();
  for (const candidate of candidates) {
    if (candidate.scope !== 'fallback' || !candidate.text.trim()) continue;
    const key = `${candidate.runId || ''}\n${platformHost(candidate.host)}\n${candidate.selector}\n${candidate.sectionKey}`;
    grouped.set(key, [...(grouped.get(key) || []), candidate]);
  }
  const ignored = new Set<string>();
  for (const group of grouped.values()) {
    const clusters: SharedChangeCandidate[][] = [];
    for (const candidate of group) {
      const cluster = clusters.find((items) => compareTextSimilarity(items[0].text, candidate.text) >= 0.9);
      if (cluster) cluster.push(candidate);
      else clusters.push([candidate]);
    }
    for (const cluster of clusters) {
      if (new Set(cluster.map((candidate) => candidate.companyId)).size < minCompanies) continue;
      for (const candidate of cluster) ignored.add(candidate.targetId);
    }
  }
  return ignored;
}

export function classifyChange(lines: string[], sectionLabel = ''): EventType {
  const text = lines.join(' ');
  if (/(説明会|セミナー)/.test(sectionLabel)) return 'briefing_open';
  if (/(インターン|オープン[・\s-]?カンパニー)/.test(sectionLabel)) return 'internship_open';
  if (/(選考フロー|選考方法|選考情報|採用フロー)/.test(sectionLabel)) return 'selection_updated';
  if (/(募集要項|募集コース|採用データ|応募資格|待遇|福利厚生|初任給|勤務地|勤務条件)/.test(sectionLabel)) return 'job_info_updated';
  if (/(募集終了|受付終了|締め切りました|終了しました)/.test(text)) return 'recruitment_closed';
  if (/(締切|提出期限|応募期限).*(変更|延長|追加|まで|日)/.test(text)) return 'deadline_changed';
  if (/(説明会|セミナー).*(受付開始|予約開始|開催)/.test(text)) return 'briefing_open';
  if (/(インターン|オープン[・\s-]?カンパニー).*(募集|受付|予約|開始)/.test(text)) return 'internship_open';
  if (/(エントリー|プレエントリー|応募|ES|エントリーシート).*(受付開始|開始しました|募集中|提出受付)/.test(text)) return 'entry_open';
  if (/(面接|適性検査|Web\s*テスト|選考スケジュール|選考フロー)/i.test(text)) return 'selection_updated';
  if (/(募集要項|職種|初任給|勤務地|応募資格)/.test(text)) return 'job_info_updated';
  return 'other_recruitment_update';
}

export async function sha256(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function robotsDecision(robotsUrl: string, contents: string, targetUrl: string): boolean | undefined {
  return robotsParser(robotsUrl, contents).isAllowed(targetUrl, CRAWLER_PRODUCT_TOKEN);
}

async function assertPublicDns(hostname: string, trace: SourceTrace) {
  let pending = trace.budget.dns.get(hostname);
  if (!pending) {
    pending = (async () => {
      const lookup = async (type: 'A' | 'AAAA') => {
        const { response, text } = await requestText(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`, { headers: { accept: 'application/dns-json' } }, trace, 'dns', 5_000);
        if (!response.ok) throw new CheckError('DNS_CHECK_FAILED', response.status, true);
        const body = JSON.parse(text) as { Answer?: Array<{ type?: number; data: string }> };
        return { status: response.status, answers: body.Answer || [] };
      };
      let result = await lookup('A');
      // IPv6-only hosts have no A record; check their AAAA addresses instead of rejecting them outright.
      if (!result.answers.some((x) => x.type === undefined || x.type === 1)) result = await lookup('AAAA');
      if (!result.answers.length || result.answers.some((x) => PRIVATE_HOST.test(x.data))) throw new CheckError('URL_PRIVATE_HOST', result.status);
    })();
    trace.budget.dns.set(hostname, pending);
    pending.catch(() => trace.budget.dns.delete(hostname));
  }
  await pending;
}

const ROBOTS_REDIRECT_LIMIT = 5;
const ROBOTS_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function fetchRobotsPolicy(robotsUrl: string, trace: SourceTrace): Promise<string | null> {
  let current = robotsUrl;
  const visited = new Set<string>();
  const unverified = (status: number | null, decision: string): never => {
    trace.log('robots_policy', { httpStatus: status, decision, errorCode: 'ROBOTS_POLICY_UNVERIFIABLE' });
    // Keep the existing health/debounce code; diagnostics distinguish policy failures.
    throw new CheckError('ROBOTS_POLICY_UNVERIFIABLE', status, true);
  };
  for (let redirects = 0; redirects <= ROBOTS_REDIRECT_LIMIT; redirects++) {
    if (visited.has(current)) return unverified(trace.httpStatus, 'redirect-loop');
    visited.add(current);
    await assertPublicDns(new URL(current).hostname, trace);
    const { response, text } = await requestText(current, { redirect: 'manual', headers: { 'user-agent': CRAWLER_USER_AGENT, accept: 'text/plain' } }, trace, 'robots', 8_000);
    if (ROBOTS_REDIRECT_STATUSES.has(response.status)) {
      if (redirects === ROBOTS_REDIRECT_LIMIT) return unverified(response.status, 'redirect-limit');
      const location = response.headers.get('location');
      if (!location) return unverified(response.status, 'redirect-without-location');
      try {
        const next = new URL(location, current);
        normalizeUrl(next.toString()); // Apply existing scheme, credential, port and private-host guards.
        next.hash = '';
        current = next.toString();
      } catch { return unverified(response.status, 'unsafe-redirect'); }
      trace.log('robots_policy', { httpStatus: response.status, decision: 'redirect-followed' });
      continue;
    }
    if (response.status === 404 || response.status === 410) {
      trace.log('robots_policy', { httpStatus: response.status, decision: 'unavailable' });
      return null;
    }
    // RFC 9309 permits access after 4xx; Yami retains its stricter access-restriction policy.
    if (response.status === 401 || response.status === 403) return unverified(response.status, 'access-restricted');
    if (response.status >= 500) return unverified(response.status, 'unreachable');
    if (!response.ok || response.status === 206) return unverified(response.status, 'unexpected-status');

    const prefix = text.slice(0, 8192).split(/\r?\n/).filter((line) => !/^\s*#/.test(line)).join('\n');
    const html = /<!doctype\s+html\b|<\/?(?:html|head|body|title|h1|div|p|script|form)\b/i.test(prefix);
    if (html) {
      const soft404 = /<(?:title|h1)\b[^>]*>[^<]{0,240}(?:404|not[\s-]*found|見つかりません|存在しません)/i.test(prefix);
      return unverified(response.status, soft404 ? 'html-soft-404' : 'html-response');
    }
    // Parse all usable rules despite malformed lines (2.3.1.5), but do not turn
    // arbitrary JSON, a login page or an error message into an empty allow policy.
    const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const empty = text.split(/\r?\n/).every((line) => /^\s*(?:#.*)?$/.test(line));
    const hasGroup = /^\s*user-agent\s*:\s*(?:[a-z_-]+|\*)\s*(?:#.*)?$/im.test(text);
    const sitemapOnly = text.split(/\r?\n/).every((line) => /^\s*(?:#.*|sitemap\s*:\s*https?:\/\/\S+\s*)?$/i.test(line));
    if ((!empty && type && !type.startsWith('text/')) || (!empty && !hasGroup && !sitemapOnly)) return unverified(response.status, 'unrecognized-content');
    trace.log('robots_policy', { httpStatus: response.status, decision: 'verified' });
    return text;
  }
  return unverified(trace.httpStatus, 'redirect-limit');
}

async function assertCrawlerAllowed(url: string, trace: SourceTrace) {
  const parsed = new URL(url);
  const robotsUrl = `${parsed.protocol}//${parsed.host}/robots.txt`;
  let pending = trace.budget.robots.get(robotsUrl);
  if (!pending) {
    pending = fetchRobotsPolicy(robotsUrl, trace);
    trace.budget.robots.set(robotsUrl, pending);
    pending.catch(() => trace.budget.robots.delete(robotsUrl));
  }
  const contents = await pending;
  if (contents === null) return;
  const decision = robotsDecision(robotsUrl, contents, url);
  // Even cross-authority redirects remain rules for the original origin (2.3.1.2).
  if (decision === false) {
    trace.log('robots_policy', { decision: 'disallowed', errorCode: 'ROBOTS_DISALLOWED' });
    throw new CheckError('ROBOTS_DISALLOWED', trace.httpStatus);
  }
  if (decision === undefined) throw new Error('ROBOTS_POLICY_UNVERIFIABLE');
}

export async function fetchMixiRecruitmentPosts(inputUrl: string, trace = new SourceTrace({ id: 'inspection', company_id: 'inspection', source_type: 'official' }, crypto.randomUUID())): Promise<unknown> {
  const origin = new URL(inputUrl);
  if (origin.protocol !== 'https:' || origin.hostname.toLowerCase() !== MIXI_RECRUIT_HOST) throw new Error('MIXI_API_ORIGIN_INVALID');
  const apiUrl = new URL('/wp-json/wp_query/args/', origin.origin);
  apiUrl.searchParams.set('posts_per_page', '-1');
  apiUrl.searchParams.set('post_type', 'post');
  apiUrl.searchParams.append('category__not_in[]', '1');
  apiUrl.searchParams.set('meta_value', '');
  apiUrl.searchParams.set('meta_compare', 'LIKE');
  await assertPublicDns(apiUrl.hostname, trace);
  await assertCrawlerAllowed(apiUrl.toString(), trace);
  const { response, text: body } = await requestText(apiUrl, {
    redirect: 'manual',
    headers: { 'user-agent': CRAWLER_USER_AGENT, accept: 'application/json' },
  }, trace, 'mixi_api');
  if (response.status >= 300 && response.status < 400) throw new Error('MIXI_API_REDIRECT_UNEXPECTED');
  if (!response.ok) throw new CheckError(`HTTP_${response.status}`, response.status);
  if (!(response.headers.get('content-type') || '').toLowerCase().includes('application/json')) throw new Error('UNSUPPORTED_CONTENT_TYPE');
  if (body.length > 1_500_000) throw new Error('MIXI_API_RESPONSE_TOO_LARGE');
  let payload: unknown;
  try { payload = JSON.parse(body); } catch { throw new Error('MIXI_API_INVALID_RESPONSE'); }
  if (!Array.isArray(payload)) throw new Error('MIXI_API_INVALID_RESPONSE');
  return payload;
}

export async function fetchPage(input: string, trace = new SourceTrace({ id: 'inspection', company_id: 'inspection', source_type: 'other' }, crypto.randomUUID())): Promise<{ url: string; html: string; status: number }> {
  let url = normalizeUrl(input);
  for (let redirects = 0; redirects < 4; redirects += 1) {
    const parsed = new URL(url);
    await assertPublicDns(parsed.hostname, trace);
    await assertCrawlerAllowed(url, trace);
    const { response, text: html } = await requestText(url, { redirect: 'manual', headers: { 'user-agent': CRAWLER_USER_AGENT, accept: 'text/html,application/xhtml+xml' } }, trace, 'page');
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new Error('REDIRECT_WITHOUT_LOCATION');
      url = normalizeUrl(new URL(location, url).toString());
      continue;
    }
    if (response.status === 401 || response.status === 403) throw new CheckError('ACCESS_RESTRICTED', response.status);
    if (!response.ok) throw new CheckError(`HTTP_${response.status}`, response.status);
    if (!(response.headers.get('content-type') || '').includes('text/html')) throw new Error('UNSUPPORTED_CONTENT_TYPE');
    if (/<form[^>]*(?:login|signin)[^>]*>[\s\S]{0,8000}<input[^>]+type=["']password/i.test(html)) throw new Error('LOGIN_REQUIRED');
    return { url, html, status: response.status };
  }
  throw new Error('TOO_MANY_REDIRECTS');
}

export type SourcePreview = {
  companyName: string | null;
  jobTitle: string | null;
  industry: string | null;
  /** `platform`: read from a field the job site itself labels (MyNavi's heading, an ATS posting). `guess`: from a company site's title. */
  confidence: 'platform' | 'guess';
};

const LEGAL_FORM = /株式会社|有限会社|合同会社|\(株\)|（株）|\(有\)|（有）|\(同\)|（同）/;

/** (株)ABC → 株式会社ABC, ABC(株) → ABC株式会社: the form Yami records names in. */
function expandLegalForm(value: string): string {
  return value.normalize('NFKC')
    .replace(/^\s*\(株\)\s*/, '株式会社').replace(/\s*\(株\)\s*$/, '株式会社')
    .replace(/^\s*\(有\)\s*/, '有限会社').replace(/\s*\(有\)\s*$/, '有限会社')
    .replace(/^\s*\(同\)\s*/, '合同会社').replace(/\s*\(同\)\s*$/, '合同会社')
    .trim();
}

/** The part of 「28卒QAエンジニア / 株式会社L is B」 that names the company: the one with a legal form, else the whole. */
function companyPart(value: string): string {
  const parts = companyIdentityParts(value).slice(1).filter((part) => LEGAL_FORM.test(part));
  const chosen = parts.sort((left, right) => left.length - right.length)[0] || value;
  return expandLegalForm(chosen.replace(/\s*【[^】]*】\s*$/, ''));
}

/** What a pasted job link says about the company, for filling in a new company. Nothing here is saved by itself. */
export function previewSource(html: string, inputUrl: string, analysis: RecruitmentAnalysis | null): SourcePreview {
  const $ = load(html);
  let host = '';
  let path = '';
  try { const url = new URL(inputUrl); host = url.hostname.toLowerCase(); path = url.pathname; } catch { /* treated as a company site */ }
  const text = (value: string | undefined | null) => normalizeLine(value || '') || null;
  if (host === 'job.mynavi.jp') {
    const heading = text($('#companyHead h1').first().text());
    return {
      companyName: heading ? companyPart(heading) : null,
      jobTitle: null,
      industry: text($('.heading2 .category li').first().text()),
      confidence: heading ? 'platform' : 'guess',
    };
  }
  if (host === TALENTIO_HOST && TALENTIO_PAGE_PATH.test(path)) {
    let jobTitle: string | null = null;
    $('[data-react-class]').each((_index, node) => {
      if (jobTitle || !/RecruitmentOpenPageView/.test($(node).attr('data-react-class') || '')) return;
      try { const name = JSON.parse($(node).attr('data-react-props') || '{}')?.recruitmentOpenPage?.name; if (typeof name === 'string') jobTitle = text(name); } catch { /* unreadable */ }
    });
    const title = text($('title').first().text());
    const company = title ? companyPart(title) : null;
    return { companyName: company && company !== title ? company : null, jobTitle, industry: null, confidence: company && company !== title ? 'platform' : 'guess' };
  }
  if (host === HRMOS_HOST && analysis?.adapter === 'hrmos-job-v1') {
    return {
      companyName: analysis.detectedCompanyName ? companyPart(analysis.detectedCompanyName) : null,
      jobTitle: text($('main h1, article h1, h1').first().text()),
      industry: null,
      confidence: analysis.detectedCompanyName ? 'platform' : 'guess',
    };
  }
  const candidates = findIdentityCandidates($, 'official', inputUrl);
  const named = candidates.find((candidate) => LEGAL_FORM.test(candidate.value)) || candidates[0];
  const detected = analysis?.detectedCompanyName || named?.value || null;
  return { companyName: detected ? companyPart(detected) : null, jobTitle: null, industry: null, confidence: 'guess' };
}
