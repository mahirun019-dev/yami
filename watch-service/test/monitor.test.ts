import test from 'node:test';
import assert from 'node:assert/strict';
import { pageMentionsCompany, previewSource, classifyChange, classifyFetchFailure, compareSnapshots, detectMeaningfulChange, detectMynaviEntryStatus, detectOfficialEntryStatus, evaluateIdentity, extractMeaningfulText, fetchPage, findOfficialRecruitmentSubpages, findPlatformSharedChanges, hasCompatibleSnapshot, inspectRecruitmentContent, matchesCompanyIdentity, normalizeUrl, parseMixiNewGraduatePosts, robotsDecision, serializeSnapshot } from '../src/monitor';

const mynaviUrl = 'https://job.mynavi.jp/28/pc/corpinfo/displayPrevEmployment/index/?corpId=292189&recruitingCourseId=27052359';

type MynaviPageOptions = {
  holiday?: string;
  location?: string;
  briefingDate?: string;
  selectionFlow?: string;
  header?: string;
  banner?: string;
  login?: string;
  recommendation?: string[];
  recommendationInsideCompanyInfo?: boolean;
  recommendationClass?: string;
  recommendationUseIds?: boolean;
  reservation?: string;
  updated?: string;
  pageCompanyName?: string;
  expectedCompanyName?: string;
  entryMarkup?: string;
  profile?: string;
  benefits?: string;
  notice?: string;
};

function mynaviPage(options: MynaviPageOptions = {}) {
  const recommendations = options.recommendation || ['おすすめ企業A', 'おすすめ企業B', 'おすすめ企業C'];
  const useRecommendationIds = options.recommendationUseIds !== false;
  const recommendationCards = recommendations.map((name, index) => `
    <div ${useRecommendationIds ? `id="aiRcmdRelInfoDtoList[${index}]"` : ''}>
      <div ${useRecommendationIds ? `id="aiRcmdRelInfoDtoList[${index}].relCorpName"` : ''}>${name}</div>
      <p>インターンシップ＆キャリア</p>
      <dl><dt>業種</dt><dd>ソフトウエア</dd><dt>本社</dt><dd>東京都</dd></dl>
      <a>検討リスト登録</a>
    </div>`).join('');
  const recommendationModule = `<div class="${options.recommendationClass ?? 'aiRecomend recomend'}">
    <div class="${useRecommendationIds ? 'aiPickup' : ''}"><div ${useRecommendationIds ? 'id="corpName"' : ''}>${options.pageCompanyName || 'テスト企業'}の画像と似た雰囲気の画像から企業をおすすめしています。</div></div>
    <div ${useRecommendationIds ? 'id="aiRcmdRelInfoDtoList"' : ''}>${recommendationCards}</div>
  </div>`;
  return `<!doctype html><html><body id="companyDetail">
    <header><p>${options.header || 'マイナビ 共通ヘッダー'}</p></header>
    <div class="global-banner"><p>${options.banner || '共通キャンペーンのお知らせ'}</p></div>
    <div class="wrapper">
      <form id="displayOutlineForm">
        <div id="companyHead" class="group">
          <h1>${options.pageCompanyName || 'テスト企業'}</h1>
          <h2>業種</h2><p>ソフトウエア</p><h2>基本情報</h2><p>本社 東京都</p>
        </div>
        <div class="companyInfo">
          <div class="companySec"><h2>募集要項</h2><dl><dt>年間休日</dt><dd>${options.holiday || '124'}日</dd><dt>募集職種</dt><dd>システムエンジニア</dd></dl></div>
          <div class="companySec"><h2>勤務地</h2><p>${options.location || '東京都'}</p></div>
          <div class="companySec"><h2>募集要項・採用フロー</h2><p>${options.selectionFlow || '書類選考、一次面接'}</p></div>
          <div class="companySec"><h2>説明会・セミナー</h2><p>開催日：${options.briefingDate || '10/20'}</p></div>
          <div class="companySec"><h2>会社概要</h2><p>${options.profile || '当社はクラウドサービスの開発と運用を通じて、お客様の業務改善を支援しています。'}</p></div>
          <div class="companySec"><h2>採用後の待遇</h2><p>${options.benefits || '初任給 250,000円、福利厚生あり。'}</p></div>
          <div class="companySec"><h2>企業からのお知らせ</h2><p>${options.notice || '採用情報を公開しています。2028年卒向けの募集は随時更新します。'}</p><p>最終更新日：${options.updated || '2026/2/4'}</p></div>
          ${options.entryMarkup || ''}
          <div class="session-ui"><p>${options.login || 'ログインしてマイページをご利用ください'}</p><p>${options.reservation || ''}</p></div>
          ${options.recommendationInsideCompanyInfo ? recommendationModule : ''}
        </div>
        ${options.recommendationInsideCompanyInfo ? '' : `<div class="footerWrap">${recommendationModule}</div>`}
      </form>
    </div>
  </body></html>`;
}

function analyzeMynavi(options: MynaviPageOptions = {}) {
  return inspectRecruitmentContent(mynaviPage(options), 'mynavi', mynaviUrl, options.expectedCompanyName);
}

test('normalizes public URLs and strips tracking', () => assert.equal(normalizeUrl(' https://EXAMPLE.com/recruit/?utm_source=x#top '), 'https://example.com/recruit/'));
test('keeps Mynavi recruitment query parameters stable through normalization', () => {
  const input = 'https://job.mynavi.jp/28/pc/corpinfo/displayPrevEmployment/index/?corpId=292189&recruitingCourseId=27052359';
  assert.equal(normalizeUrl(input), input);
});
test('rejects unsafe URLs', () => { for (const url of ['javascript:alert(1)', 'http://127.0.0.1/x', 'https://user:pass@example.com', 'http://100.64.0.1/', 'http://[fd00::1]/', 'http://[fe80::1]/', 'http://intranet.local/']) assert.throws(() => normalizeUrl(url)); });
test('accepts public domains that merely start with fc, fd or fe', () => {
  for (const url of ['https://fc2.com/recruit/', 'https://fdk.co.jp/', 'https://www.fdc.co.jp/', 'https://fe80.example.com/']) assert.equal(normalizeUrl(url), url);
});
test('distinguishes explicit robots denial from an unverifiable URL', () => {
  const robotsUrl = 'https://example.com/robots.txt';
  assert.equal(robotsDecision(robotsUrl, 'User-agent: *\nDisallow: /recruit', 'https://example.com/recruit'), false);
  assert.equal(robotsDecision(robotsUrl, 'User-agent: *\nDisallow: /*?', 'https://example.com/recruit?corpId=123'), false);
  assert.equal(robotsDecision(robotsUrl, 'User-agent: *\nDisallow: /*?', 'https://example.com/recruit'), true);
  assert.equal(robotsDecision(robotsUrl, 'User-agent: *\nAllow: /', 'https://example.com/recruit'), true);
  assert.equal(robotsDecision(robotsUrl, 'User-agent: *\nDisallow: /', 'https://other.example/recruit'), undefined);
});
test('uses the crawler product token to select its robots group before wildcard rules', () => {
  const robotsUrl = 'https://example.com/robots.txt';
  const contents = 'User-agent: CareerFlowWatch\nAllow: /\nUser-agent: *\nDisallow: /';
  assert.equal(robotsDecision(robotsUrl, contents, 'https://example.com/recruit'), true);
});
test('uses the same crawler identity for robots.txt and page requests', async () => {
  const originalFetch = globalThis.fetch;
  const userAgents: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://cloudflare-dns.com/')) return new Response(JSON.stringify({ Answer: [{ data: '203.0.113.10' }] }), { headers: { 'content-type': 'application/json' } });
    userAgents.push(new Headers(init?.headers).get('user-agent') || '');
    if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /', { headers: { 'content-type': 'text/plain' } });
    return new Response('<main><h1>新卒採用情報</h1></main>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
  };
  try {
    await fetchPage('https://example.com/recruit');
    assert.equal(userAgents.length, 2);
    assert.equal(userAgents[0], userAgents[1]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test('does not turn a transient robots response failure into permission to crawl', async () => {
  const originalFetch = globalThis.fetch;
  let robotsAttempt = 0;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.startsWith('https://cloudflare-dns.com/')) return new Response(JSON.stringify({ Answer: [{ data: '198.51.100.10' }] }), { headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/robots.txt')) {
      robotsAttempt += 1;
      return robotsAttempt === 1
        ? new Response('User-agent: CareerFlowWatch\nDisallow: /28/pc/corpinfo/displayPrevEmployment/', { headers: { 'content-type': 'text/plain' } })
        : new Response('unavailable', { status: 503 });
    }
    throw new Error('Page fetch must not run when robots could not be verified');
  }) as typeof fetch;
  const url = 'https://job.mynavi.jp/28/pc/corpinfo/displayPrevEmployment/index/?corpId=292189&recruitingCourseId=27052359';
  try {
    await assert.rejects(fetchPage(url), /ROBOTS_DISALLOWED/);
    await assert.rejects(fetchPage(url), /HTTP_503/);
    assert.equal(robotsAttempt, 3, 'a failed robots request is retried once, without permission to crawl');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test('ignores scripts, navigation, analytics and generated timestamps', () => {
  const before = extractMeaningfulText('<nav>エントリー開始</nav><main><p>新卒採用情報</p><p>最終更新: 2026-01-01</p><script>random-id</script></main>', 'official');
  const after = extractMeaningfulText('<nav>説明会予約開始</nav><main><p>新卒採用情報</p><p>最終更新: 2026-02-02</p><script>other-id</script></main>', 'official');
  assert.equal(detectMeaningfulChange(before, after), null);
});
test('detects relevant added lines', () => assert.ok(detectMeaningfulChange('2028年卒 新卒採用\nエントリー受付前', '2028年卒 新卒採用\nエントリー受付中')));
test('classifies at least five recruitment categories', () => {
  assert.equal(classifyChange(['エントリー受付開始']), 'entry_open');
  assert.equal(classifyChange(['説明会の予約開始']), 'briefing_open');
  assert.equal(classifyChange(['インターン募集開始']), 'internship_open');
  assert.equal(classifyChange(['ES締切日を変更']), 'deadline_changed');
  assert.equal(classifyChange(['Webテスト選考フロー']), 'selection_updated');
  assert.equal(classifyChange(['募集要項 初任給']), 'job_info_updated');
  assert.equal(classifyChange(['募集終了']), 'recruitment_closed');
});

test('MyNavi Entry detector distinguishes reservation from a formal actionable Entry control', () => {
  assert.equal(detectMynaviEntryStatus(mynaviPage({ entryMarkup: '<a href="/reserve">3/1 エントリー予約</a>' }), mynaviUrl).status, 'reservation');
  assert.equal(detectMynaviEntryStatus(mynaviPage({ entryMarkup: '<a href="/entry">エントリーする</a>' }), mynaviUrl).status, 'open');
  const adjacentCompanyAction = mynaviPage().replace('<div class="companyInfo">', '<div class="companyAction"><a href="/entry">エントリー</a></div><div class="companyInfo">');
  assert.equal(detectMynaviEntryStatus(adjacentCompanyAction, mynaviUrl).status, 'open');
});

test('MyNavi Entry detector ignores recommendation controls and plain explanatory copy', () => {
  const recommended = mynaviPage({ entryMarkup: '<div class="recommend"><a href="/entry">エントリー受付中</a></div>' });
  const explanation = mynaviPage({ entryMarkup: '<p>エントリーについて詳しく説明します。</p><p>エントリーはこちらから、という説明文だけです。</p>' });
  const sharedPopup = mynaviPage().replace('<div id="companyHead"', '<div class="shared-entry-modal"><button>エントリー</button><h2>エントリー受付開始！</h2></div><div id="companyHead"');
  assert.equal(detectMynaviEntryStatus(recommended, mynaviUrl).status, 'unavailable');
  assert.equal(detectMynaviEntryStatus(explanation, mynaviUrl).status, 'unavailable');
  assert.equal(detectMynaviEntryStatus(sharedPopup, mynaviUrl).status, 'unavailable');
});

test('MyNavi Entry detector rejects disabled actions and plain-text open claims', () => {
  assert.equal(detectMynaviEntryStatus(mynaviPage({ entryMarkup: '<button disabled>エントリー</button>' }), mynaviUrl).status, 'needs_review');
  assert.equal(detectMynaviEntryStatus(mynaviPage({ entryMarkup: '<p>エントリー受付中</p>' }), mynaviUrl).status, 'needs_review');
  assert.equal(detectMynaviEntryStatus(mynaviPage({ entryMarkup: '<button>ログインしてエントリー</button>' }), mynaviUrl).status, 'unavailable');
});

test('MyNavi Entry detector recognizes closed state only from explicit target-company status', () => {
  assert.equal(detectMynaviEntryStatus(mynaviPage({ entryMarkup: '<p>エントリー受付終了</p>' }), mynaviUrl).status, 'closed');
  assert.equal(detectMynaviEntryStatus('<html><body><p>エントリー</p></body></html>', mynaviUrl).status, 'needs_review');
});
test('accepts a concise public recruitment-status page as a valid baseline', () => {
  const result = inspectRecruitmentContent('<main><h1>2027年度 新卒採用</h1><p>現在、募集を終了しております。</p></main>', 'official');
  assert.equal(result.valid, true);
  assert.match(result.highConfidenceLines.join(' '), /募集を終了/);
});

test('TEST 1: the Mynavi reservation action is ignored across five company pages and shared fallback diffs are grouped per run', () => {
  const before = analyzeMynavi();
  const after = analyzeMynavi({ reservation: '3/1エントリー予約リストに追加した企業へのエントリーを行いました。' });
  assert.match(JSON.stringify(after.ignored), /personalized-or-session-ui/);
  assert.equal(compareSnapshots(serializeSnapshot(before), after), null);

  const candidates = ['a', 'b', 'c', 'd', 'e'].map((companyId) => ({
    targetId: `target-${companyId}`, companyId, host: 'job.mynavi.jp', selector: 'main',
    sectionKey: 'fallback:採用関連ページ', scope: 'fallback' as const,
    text: '+3/1エントリー予約リストに追加した企業へのエントリーを行いました。', runId: 'run-1',
  }));
  assert.deepEqual([...findPlatformSharedChanges(candidates)].sort(), candidates.map((item) => item.targetId).sort());
  assert.equal(findPlatformSharedChanges(candidates.map((item) => ({ ...item, runId: 'run-2' }))).size, 5);
});

test('TEST 2: a company-specific annual holiday change in 募集要項 is meaningful without an update keyword', () => {
  const before = analyzeMynavi({ holiday: '124' });
  const after = analyzeMynavi({ holiday: '125' });
  const change = compareSnapshots(serializeSnapshot(before), after);
  assert.ok(change);
  assert.ok(change.added.some((item) => item.text === '125日'));
  assert.equal(classifyChange(change.added.map((item) => item.text), change.sectionLabel), 'job_info_updated');
});

test('TEST 3: global header and banner copy changes do not enter the extracted snapshot', () => {
  const before = analyzeMynavi({ header: 'マイナビ 共通ヘッダー', banner: '共通キャンペーンのお知らせ' });
  const after = analyzeMynavi({ header: 'マイナビ 新しい共通ヘッダー', banner: '共通キャンペーンが更新されました' });
  assert.equal(compareSnapshots(serializeSnapshot(before), after), null);
});

test('TEST 4: login state changes are excluded from the company-specific diff', () => {
  const before = analyzeMynavi({ login: 'ログインしてマイページをご利用ください' });
  const after = analyzeMynavi({ login: 'ログアウトしました。マイページへ戻る' });
  assert.equal(compareSnapshots(serializeSnapshot(before), after), null);
});

test('Aiming regression: changing MyNavi AI recommendation cards outside companyInfo does not create a diff', () => {
  const identity = { pageCompanyName: '(株)Aiming', expectedCompanyName: '株式会社Aiming' };
  const before = analyzeMynavi({ ...identity, recommendation: ['(株)サクセス', '(株)スパイク・チュンソフト', '(株)ラクジン'] });
  const after = analyzeMynavi({ ...identity, recommendation: ['(株)オルカ', '(株)f4samurai', '(株)バンダイナムコエンターテインメント', '(株)ゲームフリーク'] });
  assert.equal(before.identityMatched, true);
  assert.ok(before.sections.some((section) => section.label === '募集要項'));
  assert.ok(before.excludedSections.some((section) => section.selector.includes('.aiRecomend') && section.reason === 'platform-recommendation-or-related-list'));
  assert.equal(compareSnapshots(serializeSnapshot(before), after), null);
});

test('Keiyo regression: changing other-company cards does not enter the company-specific snapshot', () => {
  const identity = { pageCompanyName: '京葉ガス情報システム(株)【京葉ガスグループ】', expectedCompanyName: '京葉ガス情報システム(株)' };
  const before = analyzeMynavi({ ...identity, recommendation: ['ドコモ・データコム(株)', '(株)インフォテクノ朝日', '(株)中央コンピュータシステム'] });
  const after = analyzeMynavi({ ...identity, recommendation: ['味の素AGF(株)', '成田国際空港(株)', '東京ガス', 'NEXCOシステムソリューションズ'] });
  assert.equal(before.identityMatched, true);
  assert.equal(compareSnapshots(serializeSnapshot(before), after), null);
});

test('a repeated company-card structure inside the whitelisted root is excluded as a whole', () => {
  const before = analyzeMynavi({ recommendationInsideCompanyInfo: true, recommendationClass: '', recommendationUseIds: false });
  const after = analyzeMynavi({ recommendationInsideCompanyInfo: true, recommendationClass: '', recommendationUseIds: false, recommendation: ['(株)オルカ', '(株)f4samurai', '(株)バンダイナムコ'] });
  assert.ok(before.excludedSections.some((section) => section.reason === 'repeated-company-card-pattern'));
  assert.equal(compareSnapshots(serializeSnapshot(before), after), null);
});

test('a different検討リスト card order is excluded independently of visible text changes', () => {
  const before = analyzeMynavi({ recommendation: ['企業A', '企業B', '企業C'] });
  const after = analyzeMynavi({ recommendation: ['企業C', '企業A', '企業D'] });
  assert.equal(compareSnapshots(serializeSnapshot(before), after), null);
});

test('TEST 6: a date change in the company-specific briefing section is detected and classified', () => {
  const before = analyzeMynavi({ briefingDate: '10/20' });
  const after = analyzeMynavi({ briefingDate: '10/25' });
  const change = compareSnapshots(serializeSnapshot(before), after);
  assert.ok(change);
  assert.ok(change.added.some((item) => item.text.includes('10/25')));
  assert.equal(classifyChange(change.added.map((item) => item.text), change.sectionLabel), 'briefing_open');
});

test('TEST 7: recruitment detail changes are detected even when 最終更新日 stays unchanged', () => {
  const before = analyzeMynavi({ holiday: '124', updated: '2026/2/4' });
  const after = analyzeMynavi({ holiday: '125', updated: '2026/2/4' });
  assert.ok(compareSnapshots(serializeSnapshot(before), after));
});

test('company-specific 勤務地 changes are detected', () => {
  const before = analyzeMynavi({ location: '東京都' });
  const after = analyzeMynavi({ location: '東京都・千葉県' });
  const change = compareSnapshots(serializeSnapshot(before), after);
  assert.ok(change);
  assert.equal(change.sectionLabel, '勤務地');
  assert.ok(change.added.some((item) => item.text === '東京都・千葉県'));
});

test('company-specific 選考フロー additions are detected', () => {
  const before = analyzeMynavi({ selectionFlow: '書類選考、一次面接' });
  const after = analyzeMynavi({ selectionFlow: '書類選考、一次面接、二次面接' });
  const change = compareSnapshots(serializeSnapshot(before), after);
  assert.ok(change);
  assert.ok(change.added.some((item) => item.text.includes('二次面接')));
  assert.equal(classifyChange(change.added.map((item) => item.text), change.sectionLabel), 'selection_updated');
});

test('MyNavi group recruitment verifies individual list members, not substrings or recommendations', () => {
  const pageCompanyName = 'SBIグループ【SBIホールディングス(株)、(株)SBI新生銀行、(株)アプラス、昭和リース(株)、新生フィナンシャル(株)】[グループ募集]';
  for (const expectedCompanyName of ['(株)SBI新生銀行', '株式会社ＳＢＩ新生銀行', 'SBIホールディングス', '新生フィナンシャル株式会社']) {
    const result = analyzeMynavi({ pageCompanyName, expectedCompanyName });
    assert.equal(evaluateIdentity(result), null, expectedCompanyName);
    assert.equal(result.detectedCompanyName, pageCompanyName);
  }
  for (const expectedCompanyName of ['SBI', '新生銀行', 'SBI新生銀行サービス', 'SBI証券']) {
    const result = analyzeMynavi({ pageCompanyName, expectedCompanyName, recommendation: ['SBI証券'] });
    assert.equal(evaluateIdentity(result), 'identity_mismatch', expectedCompanyName);
  }
  const otherGroup = 'サンプルグループ［（株）青空，緑商事株式会社、赤山(株)］【グループ募集】';
  assert.equal(analyzeMynavi({ pageCompanyName: otherGroup, expectedCompanyName: '緑商事' }).identityMatched, true);
  assert.equal(analyzeMynavi({ pageCompanyName: '他社【取引先：A社、青空】[グループ募集]', expectedCompanyName: '青空' }).identityMatched, false);
  assert.equal(analyzeMynavi({ pageCompanyName: '他社【取引先：A社、(株)SBI新生銀行】', expectedCompanyName: 'SBI新生銀行' }).identityMatched, false);
});

test('MyNavi identity mismatch is separated from extraction validity and blocks health', () => {
  const result = analyzeMynavi({ pageCompanyName: '(株)Aiming', expectedCompanyName: '別の企業' });
  assert.equal(result.identityMatched, false);
  assert.equal(result.valid, true);
  assert.equal(evaluateIdentity(result), 'identity_mismatch');
});

test('company identity normalization is exact after legal-form and typography normalization', () => {
  for (const [expected, actual] of [
    ['株式会社ABC', '(株)ABC'], ['ABC株式会社', 'ABC'], ['ＡＢＣ株式会社', 'ABC'], ['株式会社 ABC', 'ABC'],
    ['京葉ガス情報システム(株)【京葉ガスグループ】', '京葉ガス情報システム株式会社'],
    ['(株)ケイラインビジネスシステムズ【川崎汽船グループ】', '株式会社ケイライン ビジネス システムズ(KBS)'],
  ]) assert.equal(matchesCompanyIdentity(expected, actual), true, `${expected} should match ${actual}`);
  assert.equal(matchesCompanyIdentity('株式会社Aiming', '(株)エイティング'), false);
  assert.equal(matchesCompanyIdentity('東京ガスiネット', '東京ガス'), false);
  assert.equal(matchesCompanyIdentity('東京ガス', '東京ガスiネット'), false);
});

test('an official page naming the company beside a job title or 新卒 matches the registered company', () => {
  assert.equal(matchesCompanyIdentity('L is B', '28卒 QAエンジニア / 株式会社L is B'), true);
  assert.equal(matchesCompanyIdentity('株式会社HRビジョン', '株式会社HRビジョン 新卒'), true);
  assert.equal(matchesCompanyIdentity('株式会社HRビジョン', '2028年度 株式会社HRビジョン 本選考'), true);
  assert.equal(matchesCompanyIdentity('株式会社HRビジョン', '株式会社HRビジョンズ 新卒'), false);
  assert.equal(matchesCompanyIdentity('L is B', '28卒 QAエンジニア / 株式会社ABC'), false);
  const page = inspectRecruitmentContent('<html><head><title>28卒 QAエンジニア / 株式会社L is B</title></head><body><main><h1>28卒 QAエンジニア / 株式会社L is B</h1><section><h2>募集要項</h2><p>新卒採用の応募資格、募集職種、初任給、勤務地、勤務時間、休日休暇、福利厚生について掲載しています。エントリーはこちらから受け付けています。</p></section></main></body></html>', 'official', 'https://www.l-is-b.com/recruit/qa', 'L is B');
  assert.equal(page.identityMatched, true);
  assert.notEqual(evaluateIdentity(page), 'identity_mismatch');
});

test('health classification distinguishes access, auth, extraction, and uncertainty failures', () => {
  assert.equal(classifyFetchFailure('HTTP_404'), 'unreachable');
  assert.equal(classifyFetchFailure('HTTP_503'), 'unreachable');
  assert.equal(classifyFetchFailure('LOGIN_REQUIRED'), 'auth_required');
  assert.equal(classifyFetchFailure('ACCESS_RESTRICTED'), 'auth_required');
  assert.equal(classifyFetchFailure('INSUFFICIENT_PUBLIC_CONTENT'), 'extraction_failed');
  assert.equal(classifyFetchFailure('ROBOTS_POLICY_UNVERIFIABLE'), 'needs_review');
});

test('a generic source requires an exact company identity and useful recruitment content', () => {
  const healthy = inspectRecruitmentContent('<html><head><meta property="og:site_name" content="株式会社ABC"><title>ABC 新卒採用</title></head><body><main><h1>株式会社ABC 新卒採用</h1><section><h2>募集要項</h2><p>新卒採用の応募資格、募集職種、初任給、勤務地について掲載しています。</p></section></main></body></html>', 'official', 'https://abc.example/recruit', 'ABC株式会社');
  assert.equal(healthy.identityMatched, true);
  assert.equal(evaluateIdentity(healthy), null);
  const empty = inspectRecruitmentContent('<html><head><meta property="og:site_name" content="株式会社ABC"></head><body><main><h1>株式会社ABC</h1><p>会社概要</p></main></body></html>', 'official', 'https://abc.example/recruit', 'ABC株式会社');
  assert.equal(empty.identityMatched, true);
  assert.equal(evaluateIdentity(empty), 'extraction_failed');
});

test('generic recruitment headings with qualifiers are not treated as company identity', () => {
  const result = inspectRecruitmentContent('<html><head><title>募集要項(新卒)</title></head><body><main><h1>募集要項(新卒)</h1><section><h2>募集要項</h2><p>新卒採用の応募資格、募集職種、初任給、勤務地、勤務時間、休日休暇、福利厚生について掲載しています。企業の採用情報を確認するための案内です。</p></section></main></body></html>', 'official', 'https://kbs.kline.co.jp/recruit/newgraduate.html', '(株)ケイラインビジネスシステムズ');
  assert.equal(result.identityMatched, null);
  assert.equal(result.detectedCompanyName, null);
  assert.notEqual(evaluateIdentity(result), 'identity_mismatch');
});

test('MIXI adapter selects only the published 2028 new-graduate post returned by its official category map', () => {
  const listing = `<script>mixiObj.catSlugToIdConversionTable = JSON.parse('{"new-graduate":113,"career":112}');</script>`;
  const selected = parseMixiNewGraduatePosts(listing, [
    { id: 14426, status: 'publish', title: { rendered: '【2028年】【エンジニア職】MIXI新卒採用' }, link: 'https://mixigroup-recruit.mixi.co.jp/recruitment-category/new-graduate/14426/', categories: [113, 118] },
    { id: 14300, status: 'publish', title: { rendered: '【2028年】別会社の新卒採用' }, link: 'https://mixigroup-recruit.mixi.co.jp/recruitment-category/new-graduate/14300/', categories: [113] },
    { id: 14200, status: 'publish', title: { rendered: '【2027年】MIXI新卒採用' }, link: 'https://mixigroup-recruit.mixi.co.jp/recruitment-category/new-graduate/14200/', categories: [113] },
    { id: 14100, status: 'publish', title: { rendered: '【2028年】MIXI新卒採用' }, link: 'https://mixigroup-recruit.mixi.co.jp/recruitment-category/career/14100/', categories: [112] },
  ]);
  assert.deepEqual(selected, [{ id: 14426, title: '【2028年】【エンジニア職】MIXI新卒採用', url: 'https://mixigroup-recruit.mixi.co.jp/recruitment-category/new-graduate/14426/' }]);
  assert.throws(() => parseMixiNewGraduatePosts(listing, { message: 'navigation shell' }), /MIXI_API_INVALID_RESPONSE/);
  assert.throws(() => parseMixiNewGraduatePosts(listing, [{ id: 1, status: 'publish', title: { rendered: '【2028年】MIXI新卒採用' }, link: 'https://other.example/job', categories: [113] }]), /MIXI_JOB_LINK_INVALID/);
});

test('MIXI detail adapter extracts the 2028 job, application link, and only its own detail sections', () => {
  const url = 'https://mixigroup-recruit.mixi.co.jp/recruitment-category/new-graduate/14426/';
  const html = `<html><head><title>【2028年】【エンジニア職】MIXI新卒採用 - MIXI GROUP RECRUIT</title></head><body><header><a>キャリア採用</a></header><div id="content"><h1>【2028年】【エンジニア職】MIXI新卒採用</h1><div class="wrapper ml"><h2>概要</h2><dl><dt>採用メッセージ</dt><dd>2028年4月入社予定のエンジニア職採用選考です。</dd></dl><h2>募集内容</h2><dl><dt>職務内容</dt><dd>MIXIのサービス開発およびインフラ業務を担当します。応募資格と勤務地を公開しています。</dd></dl><h2>応募条件</h2><dl><dt>必須要件</dt><dd>2028年4月に入社可能な方。</dd></dl></div><a href="https://mixi-recruit.snar.jp/entry.aspx?entryid=public-id">エントリーする</a><aside><h2>おすすめ企業</h2><p>他社募集情報</p></aside></div></body></html>`;
  const result = inspectRecruitmentContent(html, 'official', url, '株式会社MIXI');
  assert.equal(result.valid, true);
  assert.equal(result.identityMatched, true);
  assert.equal(result.detectedCompanyName, '株式会社MIXI');
  assert.match(result.text, /2028年/);
  assert.match(result.text, /職務内容/);
  assert.match(result.text, /mixi-recruit\.snar\.jp\/entry\.aspx/);
  assert.doesNotMatch(result.text, /おすすめ企業|他社募集情報|キャリア採用/);

  const empty = inspectRecruitmentContent('<html><body><nav>募集職種一覧 新卒採用</nav><p>募集が見つかりませんでした。</p></body></html>', 'official', url, '株式会社MIXI');
  assert.equal(empty.valid, false);
  assert.equal(evaluateIdentity(empty), 'extraction_failed');
});

test('HRMOS adapter reads server-rendered job body, company identity, canonical and same-job apply route', () => {
  const url = 'https://hrmos.co/pages/aiming/jobs/2210232845074915332';
  const html = `<html><head><title>[28卒]インフラエンジニア | 株式会社Aiming</title><link rel="canonical" href="${url}"></head><body><main><h1>[28卒]インフラエンジニア</h1><article class="pg-body"><section class="pg-markdown"><blockquote><p>具体的な仕事内容</p></blockquote><p>ゲームサーバのクラウド選定、システム設計、構築、運用管理、セキュリティ対応を担当します。社内インフラ整備や開発環境の運用も行います。</p></section><section class="pg-descriptions"><table><tr><th>職種 / 募集ポジション</th><td>[28卒]インフラエンジニア</td></tr><tr><th>応募資格</th><td>2028年3月卒業者</td></tr></table></section><section class="pg-apply-box"><a class="jsc-apply-trigger" href="${url}/apply">応募する</a></section></article><section class="pg-descriptions"><table><caption>会社情報</caption><tr><th>会社名</th><td>株式会社Aiming</td></tr></table></section><section class="pg-related-jobs"><h2>株式会社Aiming の求人</h2><p>関連求人の別情報</p></section></main></body></html>`;
  const result = inspectRecruitmentContent(html, 'official', url, '株式会社Aiming');
  assert.equal(result.valid, true);
  assert.equal(result.identityMatched, true);
  assert.equal(result.detectedCompanyName, '株式会社Aiming');
  assert.match(result.text, /28卒\]インフラエンジニア/);
  const posting = (title: string) => inspectRecruitmentContent(html.replaceAll('[28卒]インフラエンジニア', title), 'other', url, '株式会社Aiming').entry?.status;
  assert.equal(posting('[28卒]インフラエンジニア'), 'open');
  assert.equal(posting('[28卒]会社説明会'), 'briefing');
  assert.equal(posting('[28卒]プレエントリー'), 'reservation');
  assert.equal(posting('[27卒]インフラエンジニア'), 'needs_review');
  assert.match(result.text, /クラウド選定/);
  assert.match(result.text, /2028年3月卒業者/);
  assert.match(result.text, /\/jobs\/2210232845074915332\/apply/);
  assert.doesNotMatch(result.text, /関連求人の別情報/);

  const empty = inspectRecruitmentContent('<html><body><nav>求人一覧 ログイン</nav></body></html>', 'official', url, '株式会社Aiming');
  assert.equal(empty.valid, false);
  assert.equal(evaluateIdentity(empty), 'extraction_failed');
  const mismatch = inspectRecruitmentContent(html.replace('<td>株式会社Aiming</td>', '<td>株式会社エイティング</td>'), 'official', url, '株式会社Aiming');
  assert.equal(mismatch.identityMatched, false);
  assert.equal(evaluateIdentity(mismatch), 'identity_mismatch');
});

test('TEST 8: missing, legacy, and extractor-incompatible snapshots silently establish a new baseline', () => {
  const current = analyzeMynavi({ holiday: '125' });
  assert.equal(hasCompatibleSnapshot(null, current), false);
  assert.equal(compareSnapshots(null, current), null);
  assert.equal(hasCompatibleSnapshot('旧版の全ページテキスト\n募集要項', current), false);
  assert.equal(compareSnapshots('旧版の全ページテキスト\n募集要項', current), null);

  const first = serializeSnapshot(current);
  const changedAdapter = { ...current, adapter: 'new-adapter' };
  assert.equal(hasCompatibleSnapshot(first, changedAdapter), false);
  assert.equal(compareSnapshots(first, changedAdapter), null);
});

test('rewording the company overview (会社概要) is not a recruitment update', () => {
  const before = analyzeMynavi();
  const after = analyzeMynavi({ profile: '当社はクラウドサービスの企画・開発・運用を通じて、お客様のDX推進を支援しております。' });
  assert.ok(before.sections.some((section) => section.label === '会社概要'));
  assert.equal(compareSnapshots(serializeSnapshot(before), after), null);
});

test('a recruiting line added to the company overview is still reported', () => {
  const before = analyzeMynavi();
  const after = analyzeMynavi({ profile: '2028年卒 新卒採用の説明会を実施中です。' });
  assert.ok(compareSnapshots(serializeSnapshot(before), after));
});

test('punctuation and wording edits that keep every number are ignored', () => {
  const before = analyzeMynavi();
  for (const notice of ['採用情報を公開しております。2028年卒向けの募集は随時更新します。', '採用情報を公開しています！2028年卒向けの募集は、随時更新します']) {
    assert.equal(compareSnapshots(serializeSnapshot(before), analyzeMynavi({ notice })), null, notice);
  }
  assert.equal(compareSnapshots(serializeSnapshot(before), analyzeMynavi({ benefits: '初任給 250,000円。福利厚生あり' })), null);
});

test('the same sentence with a changed number is reported', () => {
  const before = analyzeMynavi();
  const change = compareSnapshots(serializeSnapshot(before), analyzeMynavi({ benefits: '初任給 260,000円、福利厚生あり。' }));
  assert.ok(change);
  assert.ok(change.added.some((item) => item.text.includes('260,000')));
  assert.ok(compareSnapshots(serializeSnapshot(before), analyzeMynavi({ notice: '採用情報を公開しています。2029年卒向けの募集は随時更新します。' })));
});

test('Talentio adapter reads the posting from RecruitmentOpenPageView props, not the empty server HTML', () => {
  const url = 'https://open.talentio.com/r/1/c/l-is-b/pages/130938';
  const props = {
    companyId: 2420,
    recruitmentOpenPage: {
      id: 130938, name: '28卒QAエンジニア', publishedUrl: url, publishedApplyUrl: `${url}/apply`,
      requisitionDetails: [
        { name: '業務内容', value: '**具体的な業務内容**\n・テスト実施\n・開発者へのフィードバック管理\n・テスト改善提案', selected: true },
        { name: '選考プロセス', value: '書類選考→一次面接→最終面接→内定。新卒採用の応募資格は2028年3月卒業見込みの方です。', selected: true },
        { name: '非公開', value: '表示しない項目', selected: false },
      ],
      jobDescriptionDetails: [{ name: '勤務時間', value: 'フレックスタイム制\n9:30〜18:00 (コアタイム11:00～16:00)', selected: true }],
      requisitionCompanyAttributes: [{ id: 'common_stock', name: '資本金', value: '1億円', selected: true }],
    },
  };
  const attr = JSON.stringify(props).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  const html = `<html><head><title>28卒QAエンジニア / 株式会社L is B</title></head><body><div data-react-class="RecruitmentOpenPageView/index.RecruitmentOpenPageView" data-react-props="${attr}"></div></body></html>`;
  const result = inspectRecruitmentContent(html, 'official', url, 'L is B');
  assert.equal(result.adapter, 'talentio-open-page-v1');
  assert.equal(result.identityMatched, true);
  assert.equal(result.valid, true);
  assert.equal(evaluateIdentity(result), null);
  assert.ok(result.text.includes('・テスト実施'));
  assert.ok(result.text.includes('【勤務時間】'));
  assert.ok(!result.text.includes('表示しない項目'));
  assert.ok(!result.text.includes('1億円'));
  assert.deepEqual(result.entry, { status: 'open', url: `${url}/apply`, signal: 'Talentio 応募フォーム' });
  const empty = inspectRecruitmentContent('<html><head><title>28卒QAエンジニア / 株式会社L is B</title></head><body></body></html>', 'official', url, 'L is B');
  assert.equal(empty.valid, false);
  assert.equal(empty.entry, undefined);
});

test('MIXI new-graduate posts linked without the category are read at their new-graduate address', () => {
  const listing = `<script>mixiObj.catSlugToIdConversionTable = JSON.parse('{"new-graduate":113,"career":112}');</script>`;
  const posts = parseMixiNewGraduatePosts(listing, [
    { id: 14679, status: 'publish', title: { rendered: '【2028年】【コーポレート職（法務）】MIXI新卒採用' }, link: 'https://mixigroup-recruit.mixi.co.jp/recruitment-category/14679/', categories: [113] },
    { id: 14426, status: 'publish', title: { rendered: '【2028年】【エンジニア職】MIXI新卒採用' }, link: 'https://mixigroup-recruit.mixi.co.jp/recruitment-category/new-graduate/14426/', categories: [113] },
  ]);
  assert.deepEqual(posts.map((post) => post.url), [
    'https://mixigroup-recruit.mixi.co.jp/recruitment-category/new-graduate/14426/',
    'https://mixigroup-recruit.mixi.co.jp/recruitment-category/new-graduate/14679/',
  ]);
  assert.throws(() => parseMixiNewGraduatePosts(listing, [
    { id: 14679, status: 'publish', title: { rendered: '【2028年】【法務】MIXI新卒採用' }, link: 'https://mixigroup-recruit.mixi.co.jp/recruitment-category/99999/', categories: [113] },
  ]), /MIXI_JOB_LINK_INVALID/);
});

test('a pasted link previews the company the way the job site names it', () => {
  const mynavi = '<html><body><div id="companyHead"><h1>(株)エイティング</h1></div><div class="heading2"><div class="category"><h2>業種</h2><ul><li><span>ゲームソフト</span></li><li><span>ソフトウエア</span></li></ul></div></div></body></html>';
  assert.deepEqual(previewSource(mynavi, 'https://job.mynavi.jp/28/pc/search/corp230455/outline.html', null),
    { companyName: '株式会社エイティング', jobTitle: null, industry: 'ゲームソフト', confidence: 'platform' });
  const props = JSON.stringify({ recruitmentOpenPage: { name: '28卒QAエンジニア' } }).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  const talentio = `<html><head><title>28卒QAエンジニア / 株式会社L is B</title></head><body><div data-react-class="RecruitmentOpenPageView/index.RecruitmentOpenPageView" data-react-props="${props}"></div></body></html>`;
  assert.deepEqual(previewSource(talentio, 'https://open.talentio.com/r/1/c/l-is-b/pages/130938', null),
    { companyName: '株式会社L is B', jobTitle: '28卒QAエンジニア', industry: null, confidence: 'platform' });
  const official = '<html><head><meta property="og:site_name" content="株式会社HRビジョン 新卒採用"><title>新卒採用 | 株式会社HRビジョン</title></head><body><h1>エンジニア職</h1></body></html>';
  const guess = previewSource(official, 'https://hrvision.co.jp/newgrads/', null);
  assert.equal(guess.companyName, '株式会社HRビジョン');
  assert.equal(guess.confidence, 'guess');
});

test('a company site that names the registered company anywhere is not an identity mismatch', () => {
  const orix = '<html><head><meta property="og:site_name" content="オリックス・システム株式会社"><title>新卒採用 ENTRY | 【公式】採用情報（新卒・キャリア） | オリックス・システム株式会社</title></head><body><main><h1>新卒採用エントリー</h1><section><h2>募集要項</h2><p>新卒採用の応募資格、募集職種、初任給、勤務地、勤務時間、休日休暇、福利厚生について掲載しています。エントリーはこちらから受け付けています。</p></section></main></body></html>';
  const result = inspectRecruitmentContent(orix, 'official', 'https://www.orix.co.jp/system/recruit/entry/newgraduate.html', 'オリックス・システム株式会社');
  assert.equal(result.identityMatched, true);
  assert.notEqual(evaluateIdentity(result), 'identity_mismatch');
  // A group page naming the registered company only in its body still matches.
  const group = '<html><head><meta property="og:site_name" content="株式会社親会社ホールディングス"><title>株式会社親会社ホールディングス</title></head><body><main><h1>グループ採用</h1><p>子会社システムズ株式会社の新卒採用（募集職種・初任給・勤務地）について掲載しています。応募資格や選考フローもご確認ください。</p></main></body></html>';
  assert.equal(inspectRecruitmentContent(group, 'official', 'https://parent.example/recruit', '子会社システムズ株式会社').identityMatched, true);
  // A page about another company, which never names the registered one, is still a mismatch.
  const other = '<html><head><meta property="og:site_name" content="株式会社ABC"><title>新卒採用 | 株式会社ABC</title></head><body><main><h1>株式会社ABC 新卒採用</h1><p>新卒採用の応募資格、募集職種、初任給、勤務地について掲載しています。</p></main></body></html>';
  assert.equal(inspectRecruitmentContent(other, 'official', 'https://abc.example/recruit', '株式会社XYZ').identityMatched, false);
  assert.equal(pageMentionsCompany('<html><body>株式会社XY</body></html>', 'XY'), false);
});

test('company identity matching ignores recruitment suffixes, spacing, and full-width/half-width variants without false positives', () => {
  const positivePairs: Array<[string, string]> = [
    ['株式会社HRビジョン', '株式会社HRビジョン 新卒'],
    ['株式会社HRビジョン', '株式会社ＨＲビジョン　新卒'],
    ['株式会社HRビジョン', '株式会社HRビジョン 新卒採用'],
    ['株式会社HRビジョン', '株式会社HRビジョン 新卒採用サイト'],
    ['株式会社HRビジョン', '株式会社HRビジョン 採用情報'],
    ['株式会社HRビジョン', '株式会社HRビジョン 採用サイト'],
    ['株式会社HRビジョン', '株式会社HRビジョン 2027年新卒採用'],
    ['株式会社HRビジョン', '株式会社HRビジョン（新卒）'],
    ['株式会社HRビジョン', 'HRビジョン株式会社 採用'],
    ['株式会社リクルート', '株式会社リクルート 新卒採用'],
  ];
  for (const [expected, actual] of positivePairs) {
    assert.equal(matchesCompanyIdentity(expected, actual), true, `${expected} should match ${actual}`);
  }

  const negativePairs: Array<[string, string]> = [
    ['株式会社HRビジョン', '株式会社ビジョン'],
    ['株式会社HRビジョン', '株式会社HRソリューションズ'],
    ['株式会社HRビジョン', '株式会社HRビジョンホールディングス'],
    ['株式会社リクルート', '株式会社リクルートスタッフィング'],
    ['株式会社Aiming', '株式会社エイティング'],
    ['株式会社HRビジョン', '新卒採用'],
  ];
  for (const [expected, actual] of negativePairs) {
    assert.equal(matchesCompanyIdentity(expected, actual), false, `${expected} must not match ${actual}`);
  }

  const officialHtml = `<html><head><meta property="og:site_name" content="株式会社HRビジョン 新卒"><title>株式会社HRビジョン 新卒 | 募集要項</title></head><body><main><h1>新卒採用</h1><section><h2>募集要項</h2><p>2028年卒向けの新卒採用エントリーを受け付けています。説明会・選考フローの最新情報を掲載します。</p></section></main></body></html>`;
  const matched = inspectRecruitmentContent(officialHtml, 'official', 'https://hr-vision.example.jp/recruit', '株式会社HRビジョン');
  assert.equal(matched.identityMatched, true);
  assert.equal(matched.detectedCompanyName, '株式会社HRビジョン');
  assert.equal(evaluateIdentity(matched), null);

  const mismatchedHtml = officialHtml.replaceAll('株式会社HRビジョン 新卒', '株式会社ビジョン 新卒');
  const mismatched = inspectRecruitmentContent(mismatchedHtml, 'official', 'https://vision.example.jp/recruit', '株式会社HRビジョン');
  assert.equal(mismatched.identityMatched, false);
  assert.equal(evaluateIdentity(mismatched), 'identity_mismatch');
});

test('official site entry detection distinguishes 2028 open, reservation, briefing, closed, past-year, and ambiguous pages', () => {
  // Real-world shape modelled on 株式会社HRビジョン's official recruitment site (no company-specific rules).
  const hrVisionTop = `<html><head><title>株式会社ＨＲビジョン 新卒採用サイト</title></head><body>
    <header><a href="./recruiting/">募集要項</a><a href="https://www.openwork.jp/a0C1000000YqY2I/job/?n=1">ENTRY</a></header>
    <main>
      <section><h2>お知らせ</h2>
        <ul>
          <li><a href="https://www.openwork.jp/a0C1000000YqY2I/job/?n=1">2026.09.03 28卒向け会社説明会の募集受付を開始</a></li>
          <li><a href="./recruiting/">2026.07.15 2028年卒の採用エントリー受付開始</a></li>
        </ul>
      </section>
    </main></body></html>`;
  const hrVisionSub = `<html><head><title>募集要項 | 株式会社ＨＲビジョン 新卒採用サイト</title></head><body>
    <main><h1>募集要項</h1><p>2028年卒向けの募集要項を掲載しています。</p>
      <a href="./2028/marketing-sales.php">マーケティング＆セールス</a>
      <a href="./2028/engineer.php">Web開発エンジニア</a>
    </main></body></html>`;

  const subpages = findOfficialRecruitmentSubpages(hrVisionTop, 'https://hrvision.co.jp/newgrads/');
  assert.deepEqual(subpages, ['https://hrvision.co.jp/newgrads/recruiting/']);

  const open = detectOfficialEntryStatus(hrVisionTop, 'https://hrvision.co.jp/newgrads/', [{ url: subpages[0], html: hrVisionSub }]);
  assert.equal(open.status, 'open');
  assert.equal(open.url, 'https://www.openwork.jp/a0C1000000YqY2I/job/?n=1');
  assert.match(open.signal || '', /2028年卒/);
  assert.match(open.signal || '', /募集要項/);
  assert.match(open.signal || '', /説明会/);

  // Reservation / pre-entry only.
  const reservationHtml = `<html><body><main><h1>2028年卒 新卒採用</h1><a href="https://example.co.jp/recruit/pre-entry">プレエントリーはこちら</a></main></body></html>`;
  const reservation = detectOfficialEntryStatus(reservationHtml, 'https://example.co.jp/recruit/');
  assert.equal(reservation.status, 'reservation');
  assert.equal(reservation.url, 'https://example.co.jp/recruit/pre-entry');

  // Briefing registration only (no formal entry).
  const briefingHtml = `<html><body><main><h1>28卒 採用情報</h1><a href="https://example.co.jp/recruit/seminar">会社説明会予約はこちら</a></main></body></html>`;
  const briefing = detectOfficialEntryStatus(briefingHtml, 'https://example.co.jp/recruit/');
  assert.equal(briefing.status, 'briefing');
  assert.equal(briefing.url, 'https://example.co.jp/recruit/seminar');

  // Explicit 2028 closed.
  const closedHtml = `<html><body><main><h1>2028年卒 新卒採用</h1><p>2028年卒のエントリー受付を終了しました。</p></main></body></html>`;
  const closed = detectOfficialEntryStatus(closedHtml, 'https://example.co.jp/recruit/');
  assert.equal(closed.status, 'closed');

  // Past cohort only (2027年卒): must NOT be reported as 2028 open.
  const pastOnlyHtml = `<html><body><main><h1>2027年卒 新卒採用</h1><a href="https://example.co.jp/2027/entry">ENTRY</a></main></body></html>`;
  const pastOnly = detectOfficialEntryStatus(pastOnlyHtml, 'https://example.co.jp/recruit/');
  assert.equal(pastOnly.status, 'unavailable');
  assert.equal(pastOnly.url, null);

  // Generic ENTRY button without any graduation year: must report needs_review, never fake open.
  const ambiguousHtml = `<html><body><main><h1>採用情報</h1><a href="https://example.co.jp/entry">ENTRY</a></main></body></html>`;
  const ambiguous = detectOfficialEntryStatus(ambiguousHtml, 'https://example.co.jp/recruit/');
  assert.equal(ambiguous.status, 'needs_review');
  assert.equal(ambiguous.url, null);
});

test('official entry links are recognised by shape: forms with the cohort in the address, entry logins, MyNavi cohort paths', () => {
  const cybozu = `<html><body><h1>QAエンジニア職（2028年卒）</h1><a href="https://blog.example.io/entry/2024/08/18/110000">https://blog.example.io/entry/2024/08/18/110000</a><a href="https://x.form.kintoneapp.com/public/cy-newgrad2028-engineer">エントリー</a></body></html>`;
  assert.equal(detectOfficialEntryStatus(cybozu, 'https://a.example/recruit/').url, 'https://x.form.kintoneapp.com/public/cy-newgrad2028-engineer');
  const orix = '<html><body><h1>新卒採用エントリー</h1><a href="https://group.saiyo.example/2028/applicant/login/baitai-entry/entrycd/SHP">新卒採用エントリー</a></body></html>';
  assert.equal(detectOfficialEntryStatus(orix, 'https://b.example/recruit/').status, 'open');
  assert.equal(detectOfficialEntryStatus(orix.replaceAll('/login/baitai-entry/entrycd/SHP', '/login/'), 'https://b.example/recruit/').status, 'needs_review');
  const mynavi = '<html><body><h1>新卒採用</h1><a href="https://job.mynavi.jp/28/pc/search/corp1/outline.html">ENTRY</a></body></html>';
  assert.equal(detectOfficialEntryStatus(mynavi, 'https://c.example/recruit/').status, 'open');
  assert.equal(detectOfficialEntryStatus(mynavi.replace('/28/', '/27/'), 'https://c.example/recruit/').status !== 'open', true);
});

test('a MIXI post without a 募集内容 heading is still read, with its entry link', () => {
  const body = '新卒採用のデザイン職として、プロダクトの体験設計とUIデザインを担当します。'.repeat(5);
  const html = `<html><head><title>x</title></head><body><div id="content"><h1>【2028年】【デザイン職】MIXI新卒採用</h1><h2>概要</h2><p>${body}</p><h2>応募条件</h2><p>2028年3月卒業見込みの方</p><a href="https://mixi-recruit.snar.jp/entry.aspx?entryid=abc">エントリーする</a></div></body></html>`;
  const result = inspectRecruitmentContent(html, 'official', 'https://mixigroup-recruit.mixi.co.jp/recruitment-category/new-graduate/14537/', '株式会社MIXI');
  assert.equal(result.valid, true);
  assert.equal(result.entry?.url, 'https://mixi-recruit.snar.jp/entry.aspx?entryid=abc');
});

test('entries that are closed, not open yet, or for other applicants never count as open', () => {
  const at = 'https://a.example/recruit/';
  const page = (body: string) => `<html><body><main><h1>2028年卒 新卒採用</h1>${body}</main></body></html>`;
  const read = (body: string) => detectOfficialEntryStatus(page(body), at).status;
  const entry = '<a href="https://form.example/entry">エントリー</a>';
  assert.equal(read(entry), 'open');
  // Closed, though the link is still there.
  assert.equal(read(`<ul><li>2028年卒 エントリー受付は終了いたしました ${entry}</li></ul>`), 'closed');
  assert.equal(read('<p>2028年卒のエントリーは締め切りました。</p>'), 'closed');
  // Not open yet.
  assert.equal(read(`<div>エントリー受付開始予定：2027年3月1日 ${entry}</div>`), 'unavailable');
  assert.equal(read('<p>エントリーフォームは準備中です。</p>'), 'unavailable');
  // A rule for later is not a closed entry.
  assert.equal(read(`<p>定員に達し次第、受付を終了します。</p>${entry}`), 'open');
  // Experienced hires, internships, last year's cohort.
  assert.notEqual(read(`<section><h2>中途採用</h2>${entry}</section>`), 'open');
  assert.notEqual(read('<a href="https://form.example/entry">キャリア採用 エントリー</a>'), 'open');
  assert.notEqual(read('<a href="https://form.example/internship/entry">エントリー</a>'), 'open');
  assert.notEqual(read(`<section><h2>2027年卒</h2>${entry}</section>`), 'open');
  assert.notEqual(read('<a href="https://mypage.example/abc2026/">新卒採用ENTRY</a>'), 'open');
  assert.equal(read(`<section><h2>新卒採用</h2>${entry}</section><section><h2>中途採用</h2><a href="https://form.example/career">エントリー</a></section>`), 'open');
  assert.equal(read(`<section><h2>第二新卒・中途採用</h2>${entry}</section>`) === 'open', false);
});

test('an entry page that says it is closed overrules the link leading to it', () => {
  const top = '<html><body><h1>2028年卒 新卒採用</h1><a href="/recruit/entry/">エントリー</a></body></html>';
  const at = 'https://a.example/recruit/', sub = 'https://a.example/recruit/entry/';
  const read = (body: string) => detectOfficialEntryStatus(top, at, [{ url: sub, html: `<html><body><h1>エントリー</h1>${body}</body></html>` }]).status;
  assert.equal(read('<p>受付は終了しました。</p>'), 'closed');
  assert.equal(read('<p>エントリー受付開始まで今しばらくお待ちください。</p>'), 'unavailable');
  assert.equal(read('<form><input name="a"><input name="b"><input name="c"></form>'), 'open');
  assert.equal(read('<p>デザイン職の募集は終了しました。</p><a href="https://form.example/entry">エントリーはこちらから</a>'), 'open');
});

test('cohorts and entry buttons are recognised in the ways companies write them', () => {
  const at = 'https://a.example/recruit/';
  for (const cohort of ['2028年3月卒業見込みの方', '28年卒の皆さんへ', '2028年4月入社', '2028 新卒採用', '2027年度卒業見込みの方', '2028年度 新卒採用']) {
    assert.equal(detectOfficialEntryStatus(`<html><body><h1>${cohort}</h1><a href="https://form.example/entry">エントリー</a></body></html>`, at).status, 'open', cohort);
  }
  for (const label of ['2028年卒 エントリーはこちらから', 'マイナビからエントリー', '応募フォームへ', 'エントリーページへ >', '応募はこちら']) {
    assert.equal(detectOfficialEntryStatus(`<html><body><h1>2028年卒</h1><a href="https://form.example/x">${label}</a></body></html>`, at).status, 'open', label);
  }
  for (const label of ['エントリーシートの書き方', '応募資格', 'エントリーから内定までの流れ', '応募方法について', '応募状況の確認']) {
    assert.notEqual(detectOfficialEntryStatus(`<html><body><h1>2028年卒</h1><a href="https://form.example/x">${label}</a></body></html>`, at).status, 'open', label);
  }
  assert.equal(detectOfficialEntryStatus('<html><body><h1>2026年3月卒業の方</h1><a href="https://form.example/x">エントリー</a></body></html>', at).status, 'unavailable');
  assert.equal(detectOfficialEntryStatus('<html><body><h1>新卒採用</h1><a href="https://axol.jp/zw/s/abc_28/entry/agreement">エントリー</a></body></html>', at).status, 'open');
});

test('MyNavi checks cohort, employer and action type before reporting availability', () => {
  const detect = (action: string, source = mynaviUrl) => detectMynaviEntryStatus(mynaviPage({ entryMarkup: action }), source);
  const open = '<a href="/28/pc/corp292189/list.html">エントリー</a>';
  assert.equal(detect(open).status, 'open');
  assert.equal(detect(open, mynaviUrl.replace('/28/', '/27/')).signal, 'PAST_COHORT');
  assert.notEqual(detect(open.replace('292189', '123')).status, 'open');
  assert.notEqual(detect(open.replace('/28/', '/27/')).status, 'open');
  assert.notEqual(detect('<div hidden>' + open + '</div>').status, 'open');
  assert.equal(detect(open.replace('list.html', 'reserve/')).status, 'reservation');
  assert.equal(detect(open.replace('エントリー', '会社説明会エントリー')).status, 'briefing');
  assert.notEqual(detect(open.replace('エントリー', '会社説明会予約終了')).status, 'briefing');
});

test('official site navigation, hidden buttons and stale cohorts do not confirm applications', () => {
  const url = 'https://example.org/recruit/information/';
  const detect = (links: string, source = url) => detectOfficialEntryStatus('<h1>2028年卒</h1>' + links, source);
  for (const link of ['#al-entry', '/recruit/information/#entry', url + '#entry', url, '/recruit/2027/entry/']) {
    assert.equal(detect('<a href="' + link + '">ENTRY</a>').url, null);
  }
  const valid = '<a href="/apply/">ENTRY</a>';
  assert.equal(detect('<div class="hidden">' + valid + '</div>').url, null);
  assert.equal(detect(valid, 'https://example.org/newgrads2027/').signal, 'PAST_COHORT');
  assert.equal(detect(valid, 'https://example.org/jobs/2027/').status, 'open');
  assert.equal(detect('<a href="#entry">ENTRY</a>' + valid).url, 'https://example.org/apply/');
});

test('official image links require evidence of registration and prefer a separate formal application', () => {
  const detect = (links: string) => detectOfficialEntryStatus('<h1>2028年卒</h1>' + links, 'https://example.org/recruit/');
  const logo = '<a href="https://job.rikunabi.com/job_descriptions/abcd/"><img alt="リクナビ"></a>';
  const image = '<a href="/form"><img alt="28年新卒説明会 申し込みフォームはこちら"></a>';
  const pre = '<a href="/pre-entry">ENTRY</a>';
  assert.equal(detect(logo).url, null);
  assert.equal(detect('<div>会社説明会（オンライン）随時開催中' + logo + '</div>').status, 'briefing');
  assert.equal(detect('<a href="/news/1">会社説明会のご報告</a>').url, null);
  assert.equal(detect(image).status, 'briefing');
  assert.equal(detect(image.replace('こちら', '満席')).url, null);
  assert.equal(detect('<a href="/seminar">ENTRY</a>').status, 'briefing');
  assert.equal(detect(pre + image).status, 'reservation');
  assert.equal(detect(pre + image + '<a href="/apply">応募する</a>').status, 'open');
});

test('MyNavi hidden control is a missing public entry, not a failed check or proof of closure', () => {
  const detect = (entryMarkup: string) => detectMynaviEntryStatus(mynaviPage({ entryMarkup }), mynaviUrl);
  const hidden = '<li class="entry non"><a class="btn hidden" href="javascript:void(0)"><span>エントリー</span></a></li>';
  assert.deepEqual(detect(hidden), { status: 'unavailable', url: null, signal: 'HIDDEN_ENTRY' });
  assert.equal(detect('<div hidden><a href="/entry">応募する</a></div>').signal, 'HIDDEN_ENTRY');
  assert.equal(detect(hidden + '<p>エントリー受付中</p>').status, 'needs_review');
  assert.equal(detect(hidden + '<a href="/28/pc/corp999/list.html">エントリー</a>').status, 'needs_review');
  assert.equal(detect(hidden + '<p>受付終了</p>').status, 'closed');
  assert.equal(detect(hidden + '<a href="/reserve">エントリー予約</a>').status, 'reservation');
  assert.equal(detect(hidden + '<a href="/seminar">会社説明会を予約</a>').status, 'briefing');
  assert.equal(detect(hidden + '<a href="/entry">エントリー</a>').status, 'open');
});
