(function () {
  'use strict';

  var API = 'https://api.openalex.org/works';
  // 官方文档:search= 会同时命中标题、摘要、全文和 keywords;
  // search.title_and_abstract 只匹配标题与摘要,是本页要的检索范围。
  var SEARCH_PARAM = 'search.title_and_abstract';
  var RELEVANCE_POOL = 100;   // OpenAlex 支持的 per_page 上限
  // 主检索之外再取两批:综述类与近 2 年,各取相关度前 EXTRA_POOL 篇,只为把候选池补全。
  var EXTRA_POOL = 50;
  var POOL_RANK_STEP = 1000;  // 合并时按来源批次划定相关度名次区间(主检索最靠前)
  /* 官方 type 字段有 review,但实测工科与中文论文大量标成 article:
     "GNN in Recommender Systems: A Survey"(1464 被引)type=article,中文路 type:review 直接 0 篇。
     所以综述请求用标题关键词过滤,再用已取回数据里的 type 与标题正则补齐,两者取并集。
     取回批次只决定这篇有没有进入候选池,标签一律按论文自身属性重算,不看它来自哪一次请求。 */
  var REVIEW_FILTER = 'title.search:survey|review|overview|综述|述评';
  var RECENT_MONTHS = 24;     // 「近 2 年」= 今天往前 24 个月
  var CLASSIC_MONTHS = 36;    // 「发表满 3 年」= 早于今天往前 36 个月
  var REVIEW_EN_RE = /\b(survey|surveys|review|reviews|overview|overviews)\b/i;
  var REVIEW_ZH_RE = /(综述|述评|研究进展|研究现状)/;
  var SET_KEYS = ['main', 'review', 'recent'];
  var SET_NAME = { main: '主检索', review: '综述', recent: '近 2 年' };
  // 筛选条顺序;'all' 不过滤,其余按标签命中,同一篇可同时属于多个筛选。
  // 'retracted' 单独按 is_retracted 判定,只在出现撤稿论文时显示。
  var FILTER_KEYS = ['all', 'intro', 'classic', 'fresh', 'retracted'];
  var FILTER_NAME = { all: '全部', intro: '入门综述', classic: '经典高引', fresh: '最新前沿', retracted: '已撤稿' };
  // 每个筛选的推荐排序:综述与经典看影响力用被引次数,最新看新鲜度用相关度。
  var FILTER_SORT = { all: 'relevance', intro: 'cited', classic: 'cited', fresh: 'relevance', retracted: 'relevance' };
  var RESOLVE_ENDPOINT = '/functions/v1/app?action=resolve';
  var SCREEN_ENDPOINT = '/functions/v1/app?action=screen';
  var DOCTOR_ENDPOINT = '/functions/v1/app?action=doctor';
  var ROUTE_ENDPOINT = '/functions/v1/app?action=route';
  // 收藏只存浏览器本地,不需要账号;上限 20 篇,超出提示而不是静默丢弃。
  var FAV_MAX = 20;
  var FAV_STORAGE_KEY = 'litsearch.favorites.v1';
  var FAV_ABSTRACT_CHARS = 300;   // 阅读路线只把摘要前 300 字交给模型
  var ROUTE_MIN_PAPERS = 3;
  var PER_PAGE = 20;   // 每个标签页的首屏篇数,也是「加载更多」每次追加的篇数
  var TIMEOUT_MS = 30000;
  var RESOLVE_TIMEOUT_MS = 60000;
  var SCREEN_TIMEOUT_MS = 70000;
  var WARM_TIMEOUT_MS = 15000;
  var ROUTE_TIMEOUT_MS = 45000;    // 阅读路线 AI 排序的客户端上限,超时即回落到规则排序,不无限等待
  var SPEC_GRACE_MS = 700;         // 解析超过这个宽限期还没回来,就先按原文检索展示结果,解析完成后自动换成更准确的词
  var MAX_CHIPS = 10;              // 手动补词后单个含义内每类检索词的上限
  var SENSE_AUTO_THRESHOLD = 0.6;  // 最高概率达到这个值就不弹选择,直接按它检索
  var SENSE_PICKER_MAX = 3;        // 概率不够时最多列出几个候选含义
  var SENSE_MAX = 4;               // 与后端的含义条数上限一致
  var RELATED_MAX = 5;
  var HISTORY_MAX = 6;             // 交给后端做含义判断的会话历史条数
  // 常见词解析结果在本浏览器再缓存一层:同一个词+领域+备注 24h 内直接复用,连网络往返都省掉。
  var RESOLVE_CACHE_KEY = 'litsearch.resolveCache.v1';
  var RESOLVE_CACHE_TTL = 24 * 60 * 60 * 1000;
  var RESOLVE_CACHE_MAX = 40;
  // 解析失败时按规格只用原文检索,并把这句话一直带在状态行里
  var FALLBACK_TEXT = '关键词解析失败,结果可能只包含与输入同语言的论文,请重试。';
  var LEVEL_NAME = { core: '核心', extra: '补充', manual: '手动' };
  // AI 精筛按列表从上到下顺序分析:第一批只取 3 篇让第一个结论尽快出现,之后每批 5 篇。
  var SCREEN_FIRST_BATCH = 3;
  var SCREEN_BATCH = 5;
  var SCREEN_CONCURRENCY = 3;
  var SCREEN_RETRIES = 2;      // 单批失败自动重试次数,用尽后由用户点卡片上的「重试」
  var SCREEN_ABSTRACT_CHARS = 400;   // 摘要只发前 400 字:输入更短,首条结论也来得更快
  var SCREEN_TOPIC_CHARS = 300;
  var LOW_RELEVANCE_MAX = 1;   // relevance 0/1 视为低相关,分析完直接淡出隐藏
  var VERDICT_FLUSH_MS = 300;  // 结论先进缓冲区,最多每 300ms 统一落到卡片上,不每条都重绘
  var LEAVE_MS = 220;          // 低相关卡片淡出时长,与 styles.css 的 card-out 一致
  var SUMMARY_CHARS = 40;      // 与后端 SCREEN_SUMMARY_LIMIT 一致
  var REASON_CHARS = 25;       // 与后端 SCREEN_REASON_LIMIT 一致
  var RELEVANCE_LABEL = { 3: '高度相关', 2: '相关', 1: '沾边', 0: '无关' };
  var FIELDS = 'id,doi,title,display_name,publication_year,publication_date,type,cited_by_count,' +
               'is_retracted,authorships,abstract_inverted_index,open_access,best_oa_location,' +
               'biblio,primary_location';
  /* 领域趋势全部用 OpenAlex 的 group_by 统计,不经过大模型。
     分组每页最多 200 组,且 select 与 group_by 互斥,所以分组请求不带 select。 */
  var TREND_YEARS = 10;        // 折线图展示最近 10 年
  var TREND_WINDOW = 3;        // 「近 3 年」对比「此前 3 年」
  var TREND_KW_TOP = 8;        // 增长最快的前 8 个关键词
  var TREND_GROUPS = 200;      // OpenAlex group_by 每页返回的组数上限
  var TREND_KW_MIN = 200;      // 近 3 年不足这个篇数的词不参与排名,避免小样本倍数虚高
  var TREND_SAMPLE_MIN = 50;   // 样本少于此数追加提示
  // 当年数据不完整,增长率一律用完整年份对比,否则近 3 年会被当年拖低
  var TREND_CHART_SOURCES = [
    'https://registry.npmmirror.com/chart.js/4.4.4/files/dist/chart.umd.js',
    'https://unpkg.com/chart.js@4.4.4/dist/chart.umd.js'
  ];
  /* 创新线索同样全部由代码统计:前端配对、OpenAlex 只负责返回三个总数,大模型只解释。
     注意 group_by 之外的分组请求不带 select 也不行,这里取的是普通列表请求。 */
  var CLUE_SELECT = 'id,doi,title,cited_by_count,keywords,abstract_inverted_index,open_access';
  var CLUE_MAX_DF_RATIO = 0.6;   // 出现在超过 60% 论文里的关键词太笼统
  var CLUE_PAIR_MIN_DF = 5;      // 两个词的 df 都要到 5 才配对
  var CLUE_MAX_PAIRS = 8;
  var CLUE_MIN_TOTAL = 200;      // A、B 各自在 OpenAlex 不足 200 篇就丢弃
  var CLUE_TOP = 5;
  var CLUE_CONCURRENCY = 3;
  var CLUE_RETRIES = 2;
  var CLUE_WHY_CHARS = 60;       // 与后端 CLUE_WHY_LIMIT 一致
  var CLUE_ANGLE_CHARS = 40;     // 与后端 CLUE_ANGLE_LIMIT 一致
  var CLUE_MIN_SAMPLE = 20;
  var CLUE_NOTE_TEXT = '线索基于 OpenAlex 的标题与摘要统计,仅供参考。'
    + '论文少不代表值得做,请自行判断,并与老师或导师确认。';
  // 这些词几乎出现在任何一篇论文里,配对出来没有信息量;连同常见变形一起排除
  var CLUE_GENERIC_BASES = ['benchmark', 'dataset', 'method', 'model', 'framework', 'approach',
                            'performance', 'analysis', 'application', 'system', 'algorithm',
                            'technique', 'evaluation', 'learning'];
  var CLUE_GENERIC = (function () {
    var list = ['deep learning', 'machine learning', 'artificial intelligence',
                'computer science', 'neural networks', 'data science',
                'review', 'reviews', 'survey', 'surveys', 'study', 'studies', 'research',
                'methodology', 'methodologies', 'modeling', 'modelling', 'analyses',
                'evaluations', 'evaluating', 'approaches', 'systems', 'algorithms',
                'techniques', 'applications', 'benchmarks', 'benchmarking', 'datasets',
                'performances', 'tools', 'tool'];
    CLUE_GENERIC_BASES.forEach(function (base) {
      [base, base + 's', base + 'es', base + 'ing', base + 'ed'].forEach(function (form) {
        if (list.indexOf(form) < 0) list.push(form);
      });
    });
    return list;
  })();
  var CLUE_STOP_WORDS = {
    a: 1, an: 1, the: 1, of: 1, and: 1, or: 1, for: 1, in: 1, on: 1, with: 1, to: 1, by: 1, at: 1
  };

  /* OpenAlex 检索统一走服务端代理:共用 key 只保存在服务端 Secret,浏览器不接触 key。
     代理透传上游状态码与 Retry-After,原有的 429/401 处理保持不变。 */
  var OPENALEX_PROXY = '/functions/v1/app?action=openalex';
  function openAlexFetch(url, signal) {
    return fetch(OPENALEX_PROXY, {
      method: 'POST',
      signal: signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ url: url, ex: exampleRun ? 1 : 0 })
    });
  }
  var ROUTE_KEYS = ['en', 'zh'];
  var ROUTE_NAME = { en: '英文路', zh: '中文路' };
  var NO_TERMS_LABEL = { en: '没有勾选英文检索词', zh: '没有勾选中文检索词' };
  // 某一路凑不出检索词时只在这一路提示,另一路照常检索。
  var NO_TERMS_NOTICE = {
    en: {
      title: '本次没有勾选中的英文检索词',
      detail: '英文路只使用当前含义下勾选中的英文检索词,现在一个都没有勾选。',
      extra: '在上方「英文检索词」里勾选,或点「只用核心词」「全选」;也可以填补充说明重新解析。中文路不受影响。'
    },
    zh: {
      title: '本次没有勾选中的中文检索词',
      detail: '中文路只使用当前含义下勾选中的中文检索词,这个含义没有给出中文词,或者全部被取消了勾选。',
      extra: '在上方「中文检索词」里勾选,或手动补一个中文术语;不需要中文结果可以关掉「同时包含中文文献」。英文路不受影响。'
    }
  };

  // 排序只在各路自己拿到的相关度前 100 篇里进行,不重新请求全库排序。
  var SORTS = {
    relevance: { label: '检索相关度', value: null },
    year: { label: '发表年份', value: function (work) { return Number(work.publication_year) || 0; } },
    cited: { label: '被引次数', value: function (work) { return Number(work.cited_by_count) || 0; } },
    // AI 相关度只在用户手动点选时排一次;分析期间结论回来不改顺序
    ai: { label: 'AI 相关度', value: null }
  };

  var form = document.getElementById('input-form');
  var input = document.getElementById('query');
  var button = document.getElementById('search-button');
  var fieldSelect = document.getElementById('field-select');
  var dualToggle = document.getElementById('dual-toggle');
  var exampleZone = document.getElementById('example-zone');
  var exampleRow = document.getElementById('example-row');
  var exampleList = document.getElementById('example-list');
  var exampleToggle = document.getElementById('example-toggle');
  // 示例触发的整条检索链路标记 ex=1,服务端据此缓存 24 小时;手动检索不带标记,逻辑不变。
  var exampleRun = false;
  var pendingExample = false;
  var exampleCollapsed = false;
  var sortBar = document.getElementById('sort-bar');
  var statusLine = document.getElementById('status-line');
  var tabBar = document.getElementById('tab-bar');
  var resultsPanel = document.getElementById('results-panel');
  var routeInfo = document.getElementById('route-info');
  var results = document.getElementById('results');
  var devInfo = document.getElementById('dev-info');
  var requestUrls = document.getElementById('request-urls');
  var tagZone = document.getElementById('tag-zone');
  var tagList = document.getElementById('tag-list');
  var zhZone = document.getElementById('zh-zone');
  var zhTagList = document.getElementById('zh-tag-list');
  var manualInput = document.getElementById('manual-input');
  var addButton = document.getElementById('add-button');
  var senseBox = document.getElementById('sense-box');
  var senseLine = document.getElementById('sense-line');
  var sensePicker = document.getElementById('sense-picker');
  var coreButton = document.getElementById('core-button');
  var allButton = document.getElementById('all-button');
  var clearButton = document.getElementById('clear-button');
  var reparseButton = document.getElementById('reparse-button');
  var reparseBox = document.getElementById('reparse-box');
  var noteInput = document.getElementById('note-input');
  var noteGoButton = document.getElementById('note-go');
  var noteCancelButton = document.getElementById('note-cancel');
  var relatedZone = document.getElementById('related-zone');
  var relatedList = document.getElementById('related-list');
  var querySummary = document.getElementById('query-summary');
  var summaryLine = document.getElementById('summary-line');
  var adjustButton = document.getElementById('adjust-button');
  var moreGroup = {
    en: { box: document.getElementById('en-more'), toggle: document.getElementById('en-more-toggle'),
          list: document.getElementById('en-more-list') },
    zh: { box: document.getElementById('zh-more'), toggle: document.getElementById('zh-more-toggle'),
          list: document.getElementById('zh-more-list') }
  };
  var helpPairs = [
    { button: document.getElementById('field-help'), note: document.getElementById('field-hint') },
    { button: document.getElementById('dual-help'), note: document.getElementById('dual-hint') },
    { button: document.getElementById('sort-help'), note: document.getElementById('sort-hint') }
  ];
  var aiBar = document.getElementById('ai-bar');
  var aiStatus = document.getElementById('ai-status');
  var aiToggle = document.getElementById('ai-toggle');
  var moreButton = document.getElementById('more-button');
  var trendPanel = document.getElementById('trend-panel');
  var trendStatus = document.getElementById('trend-status');
  var trendYearBlock = document.getElementById('trend-year-block');
  var trendYearSub = document.getElementById('trend-year-sub');
  var trendYearWrap = document.getElementById('trend-year-wrap');
  var trendYearCanvas = document.getElementById('trend-year-chart');
  var trendYearFallback = document.getElementById('trend-year-fallback');
  var trendKwBlock = document.getElementById('trend-kw-block');
  var trendKwSub = document.getElementById('trend-kw-sub');
  var trendKwWrap = document.getElementById('trend-kw-wrap');
  var trendKwCanvas = document.getElementById('trend-kw-chart');
  var trendKwFallback = document.getElementById('trend-kw-fallback');
  var trendKwList = document.getElementById('trend-kw-list');
  var trendNote = document.getElementById('trend-note');
  var trendRetry = document.getElementById('trend-retry');
  var cluePanel = document.getElementById('clue-panel');
  var clueStatus = document.getElementById('clue-status');
  var clueList = document.getElementById('clue-list');
  var clueNote = document.getElementById('clue-note');
  var clueRetry = document.getElementById('clue-retry');
  var clueViewing = document.getElementById('clue-viewing');
  var favBar = document.getElementById('fav-bar');
  var favBarCount = document.getElementById('fav-bar-count');
  var favScrim = document.getElementById('fav-scrim');
  var favPanel = document.getElementById('fav-panel');
  var favPanelHandle = document.getElementById('fav-panel-handle');
  var favStorageHint = document.getElementById('fav-storage-hint');
  var favClear = document.getElementById('fav-clear');
  var favClose = document.getElementById('fav-close');
  var favList = document.getElementById('fav-list');
  var favEmpty = document.getElementById('fav-empty');
  var routeGo = document.getElementById('route-go');
  var copyGbt = document.getElementById('copy-gbt');
  var copyBibtex = document.getElementById('copy-bibtex');
  var copyList = document.getElementById('copy-list');
  var routeBox = document.getElementById('route-box');
  var routeTip = document.getElementById('route-tip');
  var routeExcluded = document.getElementById('route-excluded');
  var routeSteps = document.getElementById('route-steps');
  var routeNote = document.getElementById('route-note');
  var toastBox = document.getElementById('toast');
  var filterBar = document.getElementById('filter-bar');
  var filterTip = document.getElementById('filter-tip');
  var filterButtons = {};
  var filterCounts = {};
  FILTER_KEYS.forEach(function (key) {
    filterButtons[key] = document.getElementById('filter-' + key);
    filterCounts[key] = document.getElementById('filter-' + key + '-count');
  });
  var tabs = { en: document.getElementById('tab-en'), zh: document.getElementById('tab-zh') };
  var tabCounts = { en: document.getElementById('tab-en-count'), zh: document.getElementById('tab-zh-count') };

  var currentSort = 'relevance';
  var currentFilter = 'all';       // 筛选条当前选项,标签可叠加,不做互斥
  var userPickedSort = false;      // 用户手动选过排序后,切换筛选不再覆盖他的选择
  var dualMode = true;             // 「同时包含中文文献」默认开启
  var activeRoute = 'en';
  var userPickedRoute = false;   // 用户手动点过标签页后,不再自动切换到「有结果的那一路」
  var searched = false;
  var lastNote = null;
  var screenTopic = '';
  var screenTerms = [];   // 本轮检索词(中英合并),AI 精筛失败时按它做关键词硬过滤兜底
  var requestToken = 0;
  var inFlight = 0;   // 仍在途的 OpenAlex 请求数;归零才恢复「开始检索」

  /* 每路各自持有三路请求的结果、合并后的记录、展示篇数与失败原因:一路出错不影响另一路。
     route.state: idle / loading / ok / empty / error / no_terms
     每个 set 单独记录自己的 state 与失败原因,某一路取数失败只影响对应筛选的补充候选。 */
  function makeSet() {
    return { list: null, count: 0, url: '', state: 'idle', failure: null };
  }

  function makeRoute(key) {
    return {
      key: key, state: 'idle', query: '', label: '',
      main: makeSet(), review: makeSet(), recent: makeSet(),
      merged: null, mergedCount: 0,
      // filterVisible 是已经取进来分析的候选篇数,filterTarget 是要凑够的高相关篇数。
      // 低相关被隐藏后 visible 会掉下去,由 ensureFilled 继续往后取候选补足。
      filterVisible: { all: PER_PAGE, intro: PER_PAGE, classic: PER_PAGE, fresh: PER_PAGE, retracted: PER_PAGE },
      filterTarget: { all: PER_PAGE, intro: PER_PAGE, classic: PER_PAGE, fresh: PER_PAGE, retracted: PER_PAGE },
      controllers: [], failure: null
    };
  }
  var routes = { en: makeRoute('en'), zh: makeRoute('zh') };

  /* 一次新检索相当于每个筛选重新分页,各筛选的翻页深度互不影响 */
  function resetFilterVisible(route) {
    FILTER_KEYS.forEach(function (key) {
      route.filterVisible[key] = PER_PAGE;
      route.filterTarget[key] = PER_PAGE;
    });
  }

  /* 概念解析的结果:每个含义各自记住中英文检索词的勾选状态,
     切含义不会丢掉另一个含义里调过的选择;level 决定默认是否勾选(core 勾、extra 不勾)。 */
  var senses = [];
  var senseIndex = 0;
  var senseMode = 'off';        // off / auto / chosen / choose / fallback / speculative
  var resolveKey = '';          // 上一次解析对应的「输入+研究领域」
  var pickerOpen = false;       // 「换一个」点开时列出全部候选含义
  var chipsExpanded = false;    // 检索词标签区:检索后默认收起成一行摘要,点「调整」才展开
  var extraOpen = { en: false, zh: false };   // 展开后「更多补充词」是否可见
  var lastQuery = '';           // 本次解析的原始输入,用于含义行与降级检索
  var searchHistory = [];       // 会话内检索过的词,只交给模型判断含义
  var resolveToken = 0;
  var resolveController = null;
  var resolveTicker = null;
  var resolveGen = 0;           // 只有最新一次解析的计时器能改等待秒数
  var resolveUnavailable = false;
  var speculativeActive = false; // 宽限期后先按原文展示结果时为 true;此期间不做 AI 精筛,避免双倍模型开销
  var specTimer = null;
  // 流式解析的渐进状态:meaning 先到 provisionalLabel,terms 到了就按首含义提前检索(refinedFired),
  // done 给完整含义;若 done 的首含义检索词与提前检索的一致,就不再重复请求 OpenAlex。
  var provisionalLabel = '';
  var provisionalProbability = 0;
  var refinedFired = false;
  var refinedSig = '';

  /* 领域趋势:统计结果按「含义 + 英文路检索词」缓存,切标签页、筛选、排序都不重新请求,
     只有检索词或含义变了才算新的一次统计。 */
  var trendCache = new Map();
  var trendToken = 0;
  var trendController = null;
  var chartLoader = null;          // Chart.js 只在第一次展开面板时注入一次
  var trendCharts = { year: null, kw: null };
  var trendPaintedKey = '';        // 面板当前画的是哪个缓存键
  var trendPaintedSig = '';        // 该缓存键已画过的数据指纹,内容没变就不重画图表

  /* 创新线索:与趋势共用「含义 + 英文路检索词」这把键,同样只在展开时计算 */
  var clueCache = new Map();
  var clueToken = 0;
  var clueController = null;
  var cluePaintedKey = '';
  var cluePaintedSig = '';
  var clueGrowthCache = new Map();   // 关键词近 3 年增长倍数,趋势面板算过就直接复用

  // AI 精筛结论按 OpenAlex 的 W 号缓存,两路共用:换排序/加载更多/切标签页只补新出现的论文。
  var verdicts = new Map();
  var screened = new Set();       // 已排队或已发出的 W 号,用于去重;失败后释放以便重试
  var screenSent = new Set();     // 本次检索发过的所有 W 号,不释放,用于判断是否该显示 AI 条
  var screenCandidates = new Map(); // W 号 -> 发送用的 {id,title,abstract},「重试」按钮据此重发
  var screenJobs = [];            // 待发送队列,按当前展示顺序排列
  var screenQueued = new Set();   // 队列里的 W 号,便于按卡片统计进度
  var screenInFlight = [];        // 在途批次 {ids:[…]}
  var screenActive = 0;           // 在途批次数,不超过 SCREEN_CONCURRENCY
  var screenFirstBatch = true;    // 本轮第一批只取 3 篇,之后每批 5 篇
  var screenFailures = new Map(); // W 号 -> 已失败次数
  var screenFailed = new Set();   // 重试用尽、等用户点「重试」的 W 号
  var cardCache = new Map();      // W 号 -> 画好的卡片,跨筛选/排序/标签页复用,不重复建 DOM
  var cardNodes = new Map();      // 当前列表里的卡片,是 cardCache 的子集
  var screenControllers = [];
  var screenToken = 0;
  var hiddenCount = 0;            // 当前页里因低相关而收起来的篇数
  var lowCount = 0;               // 当前页里低相关的总篇数,展开后也用它报数
  var showAll = false;            // 点「已隐藏 N 篇」后低相关论文灰显出来,并带判断依据
  var displayedKeys = [];         // 当前画出来的顺序;分析期间只往末尾追加,不重排
  var allowReorder = false;       // 只有用户自己切排序/筛选/标签页时才整体重排一次
  var pendingKeys = new Set();    // 结论缓冲区,到点一起写进对应卡片的 AI 区域
  var flushTimer = null;
  var statusSig = null;           // 文字没变就不重建节点,避免顶部说明整块重绘
  var routeInfoSig = null;
  var aiStatusNodes = null;
  var resolveSeconds = null;      // 解析等待秒数只改这一个文本节点
  var suppressScrollUntil = 0;    // 自己补滚动位置时触发的 scroll 事件不算用户滚动
  var reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  /* ---------- helpers ---------- */

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function add(node, tag, className, text) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = text;
    node.appendChild(el);
    return el;
  }

  function appendParts(node, parts) {
    parts.forEach(function (part) {
      if (part.strong) add(node, 'strong', null, part.text);
      else node.appendChild(document.createTextNode(part.text));
    });
  }

  /* 片段结构没变就只改文字:顶部说明和路信息在分析期间反复更新,不能每次都整块重建 */
  function writeParts(node, parts) {
    var kids = node.childNodes;
    var same = kids.length === parts.length;
    if (same) {
      for (var i = 0; i < parts.length; i++) {
        var wantEl = !!parts[i].strong;
        var isEl = kids[i].nodeType === 1;
        if (wantEl !== isEl || (wantEl && kids[i].tagName !== 'STRONG')) { same = false; break; }
      }
    }
    if (same) {
      for (var j = 0; j < parts.length; j++) setText(kids[j], parts[j].text);
      return;
    }
    clearNode(node);
    appendParts(node, parts);
  }

  /* 值没变就一个节点都不动;只有一个文本子节点时直接改它的数据,连节点都不换 */
  function setText(node, text) {
    if (node.textContent === text) return;
    var first = node.firstChild;
    if (first && first === node.lastChild && first.nodeType === 3) { first.data = text; return; }
    node.textContent = text;
  }

  function setClass(node, value) {
    if (node.className !== value) node.className = value;
  }

  function setAttr(node, name, value) {
    if (node.getAttribute(name) !== value) node.setAttribute(name, value);
  }

  function setHidden(node, value) {
    if (node.hidden !== value) node.hidden = value;
  }

  function partsSig(parts) {
    var sig = '';
    for (var i = 0; i < parts.length; i++) {
      sig += i + (parts[i].strong ? '*' : '') + parts[i].text;
    }
    return sig;
  }

  function compactNumber(value) {
    var n = Number(value);
    if (!isFinite(n)) return '0';
    return n.toLocaleString('en-US');
  }

  /* OpenAlex 摘要以「词 -> 位置数组」的倒排索引返回,按位置回填后拼回正文 */
  /* 摘要里常混入 LaTeX 源码($...$、\mathcal{O}、\times、^2 等),直接显示是一堆反斜杠。
     这里只做"翻译成可读文本":常见符号转 Unicode、上下标转 Unicode、字体/分组命令脱壳,
     不引入任何渲染库,也不改变论文原意;无法识别的命令去掉反斜杠保留词面。 */
  var LATEX_SYMBOLS = {
    times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓', ast: '∗', star: '⋆', circ: '∘', bullet: '•',
    leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈', equiv: '≡', sim: '∼', propto: '∝',
    infty: '∞', partial: '∂', nabla: '∇', ell: 'ℓ', hbar: 'ℏ', prime: '′', degree: '°', angle: '∠',
    rightarrow: '→', to: '→', leftarrow: '←', leftrightarrow: '↔', Rightarrow: '⇒', Leftarrow: '⇐', mapsto: '↦',
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η',
    theta: 'θ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ',
    sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
    Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
    in: '∈', notin: '∉', ni: '∋', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇', cup: '∪', cap: '∩',
    forall: '∀', exists: '∃', emptyset: '∅', land: '∧', lor: '∨', neg: '¬', oplus: '⊕', otimes: '⊗',
    ldots: '…', cdots: '…', dots: '…', vdots: '⋮', ddots: '⋱',
    log: 'log', ln: 'ln', exp: 'exp', sin: 'sin', cos: 'cos', tan: 'tan', cot: 'cot', sec: 'sec', csc: 'csc',
    max: 'max', min: 'min', sup: 'sup', inf: 'inf', lim: 'lim', det: 'det', dim: 'dim', ker: 'ker',
    deg: 'deg', arg: 'arg', gcd: 'gcd', mod: 'mod', bmod: 'mod',
    quad: ' ', qquad: ' ',
  };
  var LATEX_SUP = { '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
    '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', 'n': 'ⁿ', 'i': 'ⁱ', 'x': 'ˣ', 'y': 'ʸ', 'T': 'ᵀ', '*': '*' };
  var LATEX_SUB = { '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
    '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎', 'a': 'ₐ', 'e': 'ₑ', 'i': 'ᵢ', 'o': 'ₒ', 'x': 'ₓ', 'n': 'ₙ',
    'j': 'ⱼ', 'k': 'ₖ', 'm': 'ₘ', 'p': 'ₚ', 's': 'ₛ', 't': 'ₜ' };
  function latexScript(body, map) {
    var out = '';
    for (var i = 0; i < body.length; i++) {
      var ch = body.charAt(i);
      if (map[ch] === undefined) return null;
      out += map[ch];
    }
    return out;
  }
  function cleanLatex(text) {
    var s = String(text == null ? '' : text);
    if (s.indexOf('\\') < 0 && s.indexOf('$') < 0 && s.indexOf('^') < 0 && s.indexOf('{') < 0) return s;
    s = s.replace(/\$\$?/g, '');                       // 数学定界符,保留内容
    s = s.replace(/\\(?:left|right)\s*\./g, '');        // \left. \right. 占位点
    s = s.replace(/\\(?:left|right)\s*/g, '');          // \left( \right) 留下括号本身
    s = s.replace(/\\[,;:! ]/g, ' ');                   // 排版间距
    s = s.replace(/~/g, ' ');                           // 不断行空格
    s = s.replace(/\\([&%_#{}$])/g, '$1');              // 转义字符还原
    var prev;
    do {                                              // 字体/分组命令脱壳,由内向外处理嵌套
      prev = s;
      s = s.replace(/\\(?:mathcal|mathbb|mathrm|mathbf|mathit|mathsf|mathtt|mathfrak|mathscr|text|textrm|textbf|textit|textsf|emph|operatorname|boldsymbol|bm|mbox)\{([^{}]*)\}/g, '$1');
      s = s.replace(/\\(?:frac|dfrac|tfrac)\{([^{}]*)\}\{([^{}]*)\}/g, '$1/$2');
      s = s.replace(/\\sqrt\{([^{}]*)\}/g, '√($1)');
      s = s.replace(/\\(?:cite|ref|eqref|label|footnote|index)\{([^{}]*)\}/g, '');
    } while (s !== prev);
    s = s.replace(/\^\{([^{}]*)\}/g, function (m, b) { var u = latexScript(b, LATEX_SUP); return u !== null ? u : '^(' + b + ')'; });
    s = s.replace(/\^([0-9a-zA-Z+\-])/g, function (m, c) { return LATEX_SUP[c] !== undefined ? LATEX_SUP[c] : '^' + c; });
    s = s.replace(/_\{([^{}]*)\}/g, function (m, b) { var u = latexScript(b, LATEX_SUB); return u !== null ? u : '_(' + b + ')'; });
    s = s.replace(/\\([a-zA-Z]+)/g, function (m, name) { return LATEX_SYMBOLS[name] !== undefined ? LATEX_SYMBOLS[name] : m; });
    s = s.replace(/\\/g, '');                           // 其余未识别命令去掉反斜杠,保留词面
    s = s.replace(/[{}]/g, '');                         // 残留分组花括号
    return s.replace(/\s+/g, ' ').trim();
  }

  function reconstructAbstract(inverted) {
    if (!inverted || typeof inverted !== 'object') return '';
    var slots = Object.create(null);
    var filled = 0;
    var words = Object.keys(inverted);
    for (var i = 0; i < words.length; i++) {
      var positions = inverted[words[i]];
      if (!Array.isArray(positions)) continue;
      for (var j = 0; j < positions.length; j++) {
        var p = Number(positions[j]);
        if (!isFinite(p) || p < 0) continue;
        if (slots[p] === undefined) {
          slots[p] = words[i];
          filled++;
        }
      }
    }
    if (!filled) return '';
    var text = [];
    for (var k = 0; k < filled; k++) {
      if (slots[k] !== undefined) text.push(slots[k]);
    }
    return cleanLatex(text.join(' ').replace(/\s+/g, ' ').trim());
  }

  function authorList(work) {
    var list = Array.isArray(work.authorships) ? work.authorships : [];
    var names = [];
    for (var i = 0; i < list.length; i++) {
      var a = list[i] || {};
      var author = a.author || {};
      var name = author.display_name || a.raw_author_name;
      if (name) names.push(String(name).trim());
    }
    if (!names.length) return '作者信息未知';
    if (names.length <= 8) return names.join(', ');
    return names.slice(0, 8).join(', ') + ' 等 ' + names.length + ' 位作者';
  }

  function linkFor(work) {
    if (work.doi) return { href: String(work.doi), label: 'DOI 原文链接' };
    var oaUrl = work.open_access && work.open_access.oa_url;
    if (oaUrl) return { href: String(oaUrl), label: '开放获取全文' };
    var best = work.best_oa_location;
    if (best) {
      var url = best.landing_page_url || best.pdf_url;
      if (url) return { href: String(url), label: '查看全文' };
    }
    if (work.id) return { href: String(work.id), label: 'OpenAlex 记录页' };
    return null;
  }

  /* 免费全文:优先 best_oa_location 的 PDF/落地页,兜底 open_access.oa_url;
     都没有可用链接时返回 null,卡片就不显示按钮。version 用于标注非正式发表版。 */
  function oaLinkFor(work) {
    var best = work.best_oa_location;
    var href = best ? (best.pdf_url || best.landing_page_url || '') : '';
    var version = best ? best.version : null;
    if (!href) {
      var oa = work.open_access;
      if (oa && oa.is_oa && oa.oa_url) href = oa.oa_url;
    }
    if (!href) return null;
    return { href: String(href), version: version || null };
  }

  /* OpenAlex 的 id 是 https://openalex.org/W…,AI 精筛只回传 W 号,便于原样对回卡片 */
  function workKey(work) {
    var matched = /\/(W\d+)$/.exec(String((work && work.id) || ''));
    return matched ? matched[1] : '';
  }

  /* ---------- 标签判定:综述 / 近 2 年 / 满 3 年 ---------- */

  function titleText(work) {
    return String((work && (work.title || work.display_name)) || '');
  }

  /* \b 保证 preview、reviewer 这类词不算综述;中文没有词边界,单独匹配 */
  function classifyReview(work) {
    if (String((work && work.type) || '').toLowerCase() === 'review') return true;
    var title = titleText(work);
    return REVIEW_EN_RE.test(title) || REVIEW_ZH_RE.test(title);
  }

  /* 只有年份的论文取当年 7 月,避免边界年份整个被判成时间未知 */
  function pubMs(work) {
    var matched = /^(\d{4})-(\d{2})-(\d{2})/.exec(String((work && work.publication_date) || ''));
    if (matched) return Date.UTC(Number(matched[1]), Number(matched[2]) - 1, Number(matched[3]));
    var year = Number(work && work.publication_year);
    return isFinite(year) && year ? Date.UTC(year, 6, 1) : 0;
  }

  /* cutoffISO 同时用于「发给 OpenAlex 的 from_publication_date」和页面文案,两者永远一致 */
  function cutoffISO(months) {
    var date = new Date();
    date.setMonth(date.getMonth() - months);
    var pad = function (value) { return value < 10 ? '0' + value : String(value); };
    return date.getUTCFullYear() + '-' + pad(date.getUTCMonth() + 1) + '-' + pad(date.getUTCDate());
  }

  function isRecentWork(work) {
    var value = pubMs(work);
    return value > 0 && value >= Date.parse(cutoffISO(RECENT_MONTHS));
  }

  function isClassicWork(work) {
    var value = pubMs(work);
    return value > 0 && value <= Date.parse(cutoffISO(CLASSIC_MONTHS));
  }

  function hasAbstract(work) {
    var inverted = work && work.abstract_inverted_index;
    return !!(inverted && Object.keys(inverted).length);
  }

  /* 短语检索用引号包裹,多个关键词以 OR 合并;剥掉引号与换行,避免破坏检索语法 */
  function cleanTerm(value) {
    var text = value === undefined || value === null ? '' : String(value);
    return text.replace(/["\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  }

  function joinTerms(list) {
    return list.map(function (term) { return '"' + term + '"'; }).join(' OR ');
  }

  function hasCjk(text) {
    return /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(text);
  }

  function uniqueTerms(list) {
    var terms = [];
    list.forEach(function (term) {
      var value = cleanTerm(term);
      if (value && terms.indexOf(value) < 0) terms.push(value);
    });
    return terms;
  }

  /* ---------- 概念解析结果与检索词勾选 ---------- */

  function currentSense() { return senses[senseIndex] || null; }

  /* core 默认勾选、extra 默认不勾选;手动补的词直接勾上 */
  function makeChip(text, level) {
    var kind = level === 'extra' || level === 'manual' ? level : 'core';
    return { q: text, level: kind, on: kind !== 'extra' };
  }

  function readChips(value) {
    var list = Array.isArray(value) ? value : [];
    var chips = [];
    for (var i = 0; i < list.length && chips.length < MAX_CHIPS; i++) {
      var entry = list[i];
      var text = cleanTerm(typeof entry === 'string' ? entry : entry && entry.q);
      if (!text) continue;
      var lowered = text.toLowerCase();
      var duplicate = false;
      for (var j = 0; j < chips.length; j++) {
        if (chips[j].q.toLowerCase() === lowered) duplicate = true;
      }
      if (duplicate) continue;
      chips.push(makeChip(text, entry && entry.level));
    }
    return chips;
  }

  function readRelated(value) {
    var list = Array.isArray(value) ? value : [];
    var items = [];
    for (var i = 0; i < list.length && items.length < RELATED_MAX; i++) {
      var entry = list[i] || {};
      var en = cleanTerm(entry.en_query);
      if (!en) continue;
      items.push({ label: cleanTerm(entry.label_zh) || en, en: en, zh: cleanTerm(entry.zh_query) });
    }
    return items;
  }

  /* 只接受 {ok:true, senses:[…]} 这一种形状;一个英文检索词都没有的含义无法检索,直接丢掉 */
  function readSenses(payload) {
    if (!payload || payload.ok !== true || !Array.isArray(payload.senses)) return null;
    var list = [];
    for (var i = 0; i < payload.senses.length && list.length < SENSE_MAX; i++) {
      var entry = payload.senses[i] || {};
      var label = cleanTerm(entry.label_zh);
      var en = readChips(entry.en_queries);
      if (!label || !en.length) continue;
      list.push({
        label: label,
        probability: Number(entry.probability) || 0,
        en: en,
        zh: readChips(entry.zh_queries),
        related: readRelated(entry.related_topics)
      });
    }
    return list.length ? list : null;
  }

  /* 本地解析缓存:键与服务端一致(词+领域+备注,不含会话历史),存原始 senses 数组,
     命中时重新走 readSenses 还原默认勾选。存储被禁用或写满时静默回落为正常网络解析。 */
  /* 与服务端 normalizeCacheText 一致:全角→半角(NFKC)、小写、压缩并去首尾空白。
     大小写/全角/空白变体命中同一本地缓存条目,避免重复解析;只用于缓存键,不改检索原文。 */
  function normalizeCacheText(value) {
    return String(value == null ? '' : value).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  }
  function resolveCacheKey(text, field, note) {
    return normalizeCacheText(text) + '|' + normalizeCacheText(field) + '|' + normalizeCacheText(note);
  }
  function readResolveCache(key) {
    var raw = null;
    try { raw = localStorage.getItem(RESOLVE_CACHE_KEY); } catch (error) { return null; }
    if (!raw) return null;
    var box = null;
    try { box = JSON.parse(raw); } catch (error) { return null; }
    if (!box || !Array.isArray(box.entries)) return null;
    for (var i = 0; i < box.entries.length; i++) {
      var entry = box.entries[i];
      if (!entry || entry.k !== key) continue;
      if (typeof entry.t !== 'number' || Date.now() - entry.t > RESOLVE_CACHE_TTL) return null;
      return readSenses({ ok: true, senses: entry.senses });
    }
    return null;
  }
  function writeResolveCache(key, senses) {
    if (!Array.isArray(senses) || !senses.length) return;
    var box = { entries: [] };
    try {
      var raw = localStorage.getItem(RESOLVE_CACHE_KEY);
      if (raw) { var parsed = JSON.parse(raw); if (parsed && Array.isArray(parsed.entries)) box = parsed; }
    } catch (error) { /* 读不到就当空缓存重建 */ }
    box.entries = box.entries.filter(function (entry) {
      return entry && entry.k !== key && typeof entry.t === 'number' && Date.now() - entry.t <= RESOLVE_CACHE_TTL;
    });
    box.entries.push({ k: key, t: Date.now(), senses: senses });
    while (box.entries.length > RESOLVE_CACHE_MAX) box.entries.shift();
    try { localStorage.setItem(RESOLVE_CACHE_KEY, JSON.stringify(box)); } catch (error) { /* 写满则放弃缓存 */ }
  }

  function enabledChips(chips) {
    return uniqueTerms((chips || []).filter(function (chip) { return chip.on; })
      .map(function (chip) { return chip.q; }));
  }

  function countOnChips(chips) {
    return (chips || []).filter(function (chip) { return chip.on; }).length;
  }

  /* 两路的检索词只来自勾选中的芯片:英文路永远用英文词,中文路在开启时用中文词。
     解析失败(senses 为空)时退回原文,此时中文路只在原文确实是中文时才发起。 */
  function routeTerms() {
    var sense = currentSense();
    if (sense) return { en: enabledChips(sense.en), zh: enabledChips(sense.zh) };
    var raw = cleanTerm(lastQuery || input.value);
    return { en: raw ? [raw] : [], zh: raw && hasCjk(raw) ? [raw] : [] };
  }

  /* ---------- 含义行、检索词芯片与推荐方向 ---------- */

  /* 一次解析要落到的界面:含义行、候选含义、两行可勾选检索词、推荐方向 */
  function renderSenseUi() {
    renderSenseLine();
    renderChips();
    renderRelated();
  }

  function renderSenseLine() {
    clearNode(senseLine);
    if (!senses.length) {
      senseLine.className = 'sense-line';
      pickerOpen = false;
      sensePicker.hidden = true;
      senseBox.hidden = senseMode !== 'fallback' && senseMode !== 'speculative';
      if (senseMode === 'speculative') {
        senseLine.className = 'sense-line is-busy';
        add(senseLine, 'span', 'busy-pulse');
        add(senseLine, 'span', null, provisionalLabel
          ? '已按「' + provisionalLabel + '」理解(确认中),先按原文「' + lastQuery + '」展示结果。'
          : '正在精确解析检索词,先按原文「' + lastQuery + '」展示结果。');
        return;
      }
      if (senseMode === 'fallback') {
        add(senseLine, 'span', 'sense-warn', FALLBACK_TEXT);
        add(senseLine, 'span', null, '本次改为直接用原文「' + lastQuery + '」检索。');
        var retry = add(senseLine, 'button', 'btn-ghost switch-sense', '重新解析');
        retry.type = 'button';
        retry.addEventListener('click', showReparseBox);
      }
      return;
    }
    senseBox.hidden = false;
    if (senseMode === 'choose') {
      senseLine.className = 'sense-line';
      add(senseLine, 'span', null, '「' + lastQuery + '」可能对应下面几个含义,先选一个再检索:');
      paintPicker(senses.slice(0, SENSE_PICKER_MAX));
      return;
    }
    senseLine.className = 'sense-line is-single';
    var sense = currentSense();
    add(senseLine, 'span', null, senseMode === 'chosen' ? '已改按' : '已按');
    // 含义名可能很长,主行只留一行,超出用省略号,完整名称与概率在「换一个」的列表里看
    var nameSlot = add(senseLine, 'span', 'sense-name');
    add(nameSlot, 'strong', null, '「' + sense.label + '」');
    nameSlot.title = sense.label;
    add(senseLine, 'span', null, '理解');
    // 「换一个」入口在任何情况下都保留,包括解析只给出一个含义时
    var switchButton = add(senseLine, 'button', 'btn-ghost switch-sense', pickerOpen ? '收起' : '换一个');
    switchButton.type = 'button';
    switchButton.addEventListener('click', function () {
      pickerOpen = !pickerOpen;
      renderSenseLine();
    });
    if (pickerOpen) paintPicker(senses);
    else sensePicker.hidden = true;
  }

  function paintPicker(items) {
    clearNode(sensePicker);
    sensePicker.hidden = false;
    items.forEach(function (item) {
      var index = senses.indexOf(item);
      var option = add(sensePicker, 'button',
                       'sense-option' + (index === senseIndex ? ' is-current' : ''), null);
      option.type = 'button';
      add(option, 'span', 'sense-prob sense-prob-col', Math.round(item.probability * 100) + '%');
      add(option, 'span', 'sense-label', item.label);
      add(option, 'span', 'sense-terms',
          '检索词:' + item.en.map(function (chip) { return chip.q; }).join(' / '));
      option.addEventListener('click', function () { chooseSense(index); });
    });
    if (items.length < 2) {
      add(sensePicker, 'p', 'tag-empty',
          '解析只给出这一个含义。要改可以动上面的检索词,或点「重新解析」填一句补充说明。');
    }
    if (senseMode !== 'choose') {
      var cancel = add(sensePicker, 'button', 'btn-ghost sense-cancel', '收起列表');
      cancel.type = 'button';
      cancel.addEventListener('click', function () {
        pickerOpen = false;
        renderSenseLine();
      });
    }
  }

  /* 选定含义:概率不足时这是首次检索,点「换一个」选中时按新的中英文词重新检索 */
  function chooseSense(index) {
    if (index < 0 || index >= senses.length) return;
    var wasChoose = senseMode === 'choose';
    senseIndex = index;
    senseMode = 'chosen';
    pickerOpen = false;
    renderSenseUi();
    runSearch(wasChoose ? null
      : [{ text: '已改按「' }, { strong: true, text: senses[index].label }, { text: '」理解并重新检索。' }]);
  }

  function renderChips() {
    var sense = currentSense();
    tagZone.hidden = !(sense && chipsExpanded);
    adjustButton.hidden = !sense;
    adjustButton.disabled = false;
    adjustButton.setAttribute('aria-expanded', chipsExpanded ? 'true' : 'false');
    adjustButton.textContent = chipsExpanded ? '收起' : '调整';
    clearNode(tagList);
    clearNode(zhTagList);
    if (!sense) {
      moreGroup.en.box.hidden = true;
      moreGroup.zh.box.hidden = true;
      paintQuerySummary();
      return;
    }
    renderChipGroup(sense.en, '英文', tagList, 'en');
    zhZone.hidden = !dualToggle.checked;
    renderChipGroup(sense.zh, '中文', zhTagList, 'zh');
    paintQuerySummary();
  }

  /* 核心词与手动补的词直接列出,补充词折叠进「更多补充词」;
     两组各占一个容器,所以勾选状态怎么变,上面的词都不会跟着挪位置。 */
  function renderChipGroup(chips, kind, mainHost, key) {
    var group = moreGroup[key];
    clearNode(mainHost);
    clearNode(group.list);
    if (!chips.length) {
      add(mainHost, 'p', 'tag-empty', kind === '英文'
        ? '这个含义没有英文检索词,可在下面手动补一个,或填补充说明重新解析。'
        : '这个含义没有给出中文检索词,本次不会发起中文路检索;可在下面手动补一个中文术语。');
      group.box.hidden = true;
      return;
    }
    var extra = chips.filter(function (chip) { return chip.level === 'extra'; });
    chips.filter(function (chip) { return chip.level !== 'extra'; })
         .forEach(function (chip) { mainHost.appendChild(chipNode(chip, kind)); });
    extra.forEach(function (chip) { group.list.appendChild(chipNode(chip, kind)); });
    group.box.hidden = !extra.length;
    if (extra.length) {
      var on = countOnChips(extra);
      group.toggle.textContent = extraOpen[key]
        ? '收起补充词'
        : '更多补充词 · ' + extra.length + ' 个' + (on ? ',已勾选 ' + on + ' 个' : '');
      group.toggle.setAttribute('aria-expanded', extraOpen[key] ? 'true' : 'false');
      group.list.hidden = !extraOpen[key];
    }
  }

  /* 点击只改勾选,下一次「开始检索」才生效,不打断正在看的结果 */
  function chipNode(chip, kind) {
    var tag = document.createElement('button');
    tag.className = 'term-chip';
    tag.type = 'button';
    tag.setAttribute('aria-pressed', chip.on ? 'true' : 'false');
    tag.title = (chip.on ? '点击取消勾选' : '点击勾选') + kind + '检索词 ' + chip.q;
    add(tag, 'span', 'chip-state', chip.on ? '●' : '○');
    add(tag, 'span', 'chip-text', chip.q);
    add(tag, 'span', 'chip-level', LEVEL_NAME[chip.level] || chip.level);
    tag.addEventListener('click', function () {
      chip.on = !chip.on;
      renderChips();
      var current = currentSense();
      setStatus([{ text: (chip.on ? '已勾选' : '已取消勾选') + kind + '检索词「' },
                 { strong: true, text: chip.q },
                 { text: '」,当前英文 ' + countOnChips(current.en) + ' 个、中文 ' + countOnChips(current.zh) +
                        ' 个词生效,点「开始检索」生效。' }]);
    });
    return tag;
  }

  /* 批量勾选:手动补的词跟核心词同等待遇,勾上本就是用户的意图 */
  function setChipSelection(coreOn, extraOn, label) {
    var sense = currentSense();
    if (!sense) {
      setStatus([{ text: '先解析出含义,才能批量调整检索词。' }]);
      return;
    }
    sense.en.concat(sense.zh).forEach(function (chip) {
      chip.on = chip.level === 'extra' ? extraOn : coreOn;
    });
    renderChips();
    setStatus([{ strong: true, text: label },
               { text: ':当前英文 ' + countOnChips(sense.en) + ' 个、中文 ' + countOnChips(sense.zh) +
                      ' 个检索词生效,点「开始检索」后用于两路检索。' }]);
  }

  function renderRelated() {
    var sense = currentSense();
    clearNode(relatedList);
    relatedZone.hidden = !(sense && sense.related.length);
    if (relatedZone.hidden) return;
    sense.related.forEach(function (topic) {
      var chip = add(relatedList, 'button', 'related-chip');
      chip.type = 'button';
      chip.title = '按「' + topic.en + '」重新解析并检索,沿用当前研究领域';
      add(chip, 'span', null, topic.label);
      add(chip, 'span', 'related-en', topic.en);
      chip.addEventListener('click', function () { searchRelated(topic); });
    });
    requestAnimationFrame(function () { syncHScrollFade(relatedList); });
  }

  /* 推荐方向:换成这个词重新走一遍解析与检索,研究领域保持不变 */
  function searchRelated(topic) {
    input.value = topic.en;
    hideReparseBox();
    startSearch(null);
  }

  function showReparseBox() {
    reparseBox.hidden = false;
    noteInput.focus();
  }

  function hideReparseBox() {
    reparseBox.hidden = true;
    noteInput.value = '';
  }

  /* 手动补词:含中文的进中文路,其余进英文路,新词默认勾选 */
  function addManualTerm() {
    var term = cleanTerm(manualInput.value);
    if (!term) {
      setStatus([{ strong: true, text: '请输入要添加的检索词' }]);
      manualInput.focus();
      return;
    }
    var sense = currentSense();
    if (!sense) {
      setStatus([{ text: '「' }, { strong: true, text: term },
                 { text: '」已填入输入框,点「开始检索」会按它解析含义并检索。' }]);
      input.value = term;
      manualInput.value = '';
      return;
    }
    var isZh = hasCjk(term);
    var chips = isZh ? sense.zh : sense.en;
    var lowered = term.toLowerCase();
    for (var i = 0; i < chips.length; i++) {
      if (chips[i].q.toLowerCase() === lowered) {
        setStatus([{ text: '「' }, { strong: true, text: term },
                   { text: '」已经在' + (isZh ? '中文' : '英文') + '检索词里。' }]);
        return;
      }
    }
    if (chips.length >= MAX_CHIPS) {
      setStatus([{ text: (isZh ? '中文' : '英文') + '检索词最多 ' + MAX_CHIPS +
                 ' 个,请先取消勾选或不再添加。' }]);
      return;
    }
    chips.push(makeChip(term, 'manual'));
    manualInput.value = '';
    renderChips();
    setStatus([{ text: '已把「' }, { strong: true, text: term },
               { text: '」加入' + (isZh ? '中文' : '英文') + '检索词并勾选,点「开始检索」生效。' }]);
    manualInput.focus();
  }

  /* 记住视口顶部附近的几张卡片各自的位置;更新后第一张还看得见的就是参照物。
     多记几张是因为「统一隐藏低相关」可能正好把第一张收掉。 */
  function scrollAnchors() {
    var list = [];
    for (var i = 0; i < displayedKeys.length && list.length < 4; i++) {
      var node = cardNodes.get(displayedKeys[i]);
      if (!node || node.li.className.indexOf('is-hidden') >= 0) continue;
      var box = node.li.getBoundingClientRect();
      if (box.height && box.bottom > 0) list.push({ li: node.li, top: box.top });
    }
    return list;
  }

  function keepScroll(fn, reorder) {
    var before = window.pageYOffset;
    // 用户切排序/筛选/标签页时整列表重排:保持绝对滚动位置,不追某张卡片。
    // 否则被锚定的卡片挪到别处会把页面一起甩过去,看起来就是猛地跳一截甚至跳回顶部。
    if (reorder) {
      fn();
      if (before >= 4 && window.pageYOffset !== before) {
        suppressScrollUntil = Date.now() + 150;
        window.scrollTo(window.pageXOffset, before);
      }
      return;
    }
    var anchors = scrollAnchors();
    fn();
    // 还停在页首时用户看的是检索区,上面板长高一点不该把页面往下推
    if (before < 4) return;
    for (var i = 0; i < anchors.length; i++) {
      var anchor = anchors[i];
      if (!results.contains(anchor.li) || anchor.li.className.indexOf('is-hidden') >= 0) continue;
      var delta = anchor.li.getBoundingClientRect().top - anchor.top;
      if (Math.abs(delta) < 1) return;
      suppressScrollUntil = Date.now() + 150;
      window.scrollTo(window.pageXOffset, window.pageYOffset + delta);
      return;
    }
    if (anchors.length && window.pageYOffset !== before) {
      suppressScrollUntil = Date.now() + 150;
      window.scrollTo(window.pageXOffset, before);
    }
  }

  /* ---------- rendering ---------- */

  function setStatus(parts) {
    var sig = parts ? partsSig(parts) : '';
    if (sig === statusSig) return;
    statusSig = sig;
    if (parts) writeParts(statusLine, parts);
    else clearNode(statusLine);
  }

  function notice(title, detail, extra, isError) {
    clearNode(results);
    cardNodes = new Map();
    displayedKeys = [];
    setHidden(moreButton, true);
    clearNode(aiStatus);
    aiStatusNodes = null;
    hiddenCount = 0;
    lowCount = 0;
    setHidden(aiToggle, true);
    setHidden(aiBar, true);
    setHidden(routeInfo, true);
    // 提示占满结果区时,筛选条一起收掉,不留空白条
    setHidden(filterBar, true);
    var item = add(results, 'li', null, null);
    var box = add(item, 'div', 'notice' + (isError ? ' is-error' : ''), null);
    add(box, 'p', 'notice-title', title);
    if (detail) add(box, 'p', null, detail);
    if (extra) add(box, 'p', 'notice-detail', extra);
    return box;
  }

  function showSkeleton(route) {
    clearNode(results);
    cardNodes = new Map();
    displayedKeys = [];
    setHidden(moreButton, true);
    setHidden(aiBar, true);
    setHidden(routeInfo, true);
    setHidden(filterBar, true);
    if (!dualMode) {
      setStatus((lastNote ? lastNote.slice() : []).concat(
        [{ text: '正在以「' }, { strong: true, text: route.label }, { text: '」检索 OpenAlex …' }]));
    }
    for (var i = 0; i < 4; i++) {
      var item = add(results, 'li', null, null);
      var box = add(item, 'div', 'skeleton', null);
      add(box, 'div', 'bar w70');
      add(box, 'div', 'bar w40');
      add(box, 'div', 'bar w90');
    }
  }

  function routeBusy(route) {
    return route.state === 'loading';
  }

  function routeStateText(route) {
    if (route.state === 'loading') return '检索中';
    if (route.state === 'ok') return '匹配 ' + compactNumber(route.main.count) + ' 篇';
    if (route.state === 'empty') return '无结果';
    if (route.state === 'error') return '检索失败';
    if (route.state === 'no_terms') return NO_TERMS_LABEL[route.key];
    return '未开始';
  }

  /* 单路模式下终态的一句话状态;loading 与 ok 分别由 showSkeleton 与 renderResults 写更具体的一行 */
  var SINGLE_ROUTE_STATUS = {
    empty: '没有匹配的论文。',
    error: '检索失败,详见下方提示。',
    no_terms: '本次没有可用的检索词。'
  };

  /* 状态行不能停在「正在检索」:一路定下来后必须改成终态描述。
     单路模式只报当前这一路,双路模式报两路各自的进展。 */
  function syncStatus() {
    // 解析期间状态行归「AI 正在理解检索词」的进度所有,不被上一轮检索的回调改写
    if (resolveTicker) return;
    if (!dualMode) {
      var current = routes[activeRoute];
      if (!searched || routeBusy(current) || current.state === 'ok') return;
      setStatus((lastNote ? lastNote.slice() : [])
        .concat([{ text: SINGLE_ROUTE_STATUS[current.state] || '' }]));
      return;
    }
    var parts = lastNote ? lastNote.slice() : [];
    var running = routeBusy(routes.en) || routeBusy(routes.zh);
    parts.push({ text: running ? '正在并行检索:英文路 ' : '两路检索结束:英文路 ' },
               { strong: true, text: routeStateText(routes.en) },
               { text: ',中文路 ' },
               { strong: true, text: routeStateText(routes.zh) },
               { text: '。' });
    setStatus(parts);
  }

  function syncTabs() {
    tabBar.hidden = !dualMode;
    ROUTE_KEYS.forEach(function (key) {
      var route = routes[key];
      var selected = key === activeRoute;
      tabs[key].setAttribute('aria-selected', selected ? 'true' : 'false');
      tabs[key].tabIndex = selected ? 0 : -1;
      tabCounts[key].textContent = route.state === 'ok' ? String(poolFor(route).length)
        : routeBusy(route) ? '…'
        : route.state === 'idle' ? '' : '0';
    });
    resultsPanel.setAttribute('aria-labelledby', 'tab-' + activeRoute);
  }

  function sortTail(shownCount, total) {
    var visible = Math.max(0, shownCount - hiddenCount);
    var parts = [{ text: ',筛选「' }, { strong: true, text: FILTER_NAME[currentFilter] },
                 { text: '」候选 ' + total + ' 篇;' }];
    var note = hiddenCount ? '(另有 ' + hiddenCount + ' 篇低相关已隐藏)' : '';
    if (currentSort === 'ai') {
      // 手动选过 AI 相关度才排一次;分析期间新结论回来不改顺序
      return parts.concat([{ text: '按 ' }, { strong: true, text: SORTS.ai.label },
                           { text: '排本页 ' + visible + ' 篇' + note + '。' }]);
    }
    return parts.concat(currentSort === 'relevance'
      ? [{ text: '按' }, { strong: true, text: SORTS[currentSort].label },
         { text: '展示 ' + visible + ' 篇(标题或摘要命中)' + note + '。' }]
      : [{ text: '按' }, { strong: true, text: SORTS[currentSort].label },
         { text: '排序,展示 ' + visible + ' 篇' + note + '。' }]);
  }

  /* 三路请求各自的命中数与去重合并后的总数,筛选条与卡片标签共用这一段说明;
     用的是哪几个检索词由上方的摘要行负责,这里只报数量 */
  function sourceParts(route, records) {
    var parts = [{ text: '主检索匹配 ' }, { strong: true, text: compactNumber(route.main.count) },
                 { text: ' 篇' }];
    ['review', 'recent'].forEach(function (kind) {
      var set = route[kind];
      if (set.state === 'loading') parts.push({ text: ' / ' + SET_NAME[kind] + '取数中' });
      else if (set.state === 'error') parts.push({ text: ' / ' + SET_NAME[kind] + '未取到' });
      else parts.push({ text: ' / ' + SET_NAME[kind] + ' ' + compactNumber(set.count) + ' 篇' });
    });
    var dropped = (route.merged ? route.merged.length : 0) - records.length;
    parts.push({ text: dropped > 0
      ? ',去掉与另一路重复的 ' + dropped + ' 篇后共 ' + records.length + ' 篇'
      : ',去重后共 ' + records.length + ' 篇' });
    return parts;
  }

  function paintRouteInfo(route, records, tail) {
    var head = sourceParts(route, records).concat(tail);
    if (dualMode) {
      var sig = partsSig(head);
      if (sig !== routeInfoSig) {
        routeInfoSig = sig;
        writeParts(routeInfo, head);
      }
      setHidden(routeInfo, false);
      syncStatus();
    } else {
      setHidden(routeInfo, true);
      if (!resolveTicker) setStatus((lastNote ? lastNote.slice() : []).concat(head));
    }
  }

  /* 卡片:标题下方一行标签芯片,数量与含义都由这篇论文自己的属性决定 */
  function buildCard(rec) {
    var work = (rec && rec.work) || {};
    var item = document.createElement('li');
    item.className = 'result-item';
    var card = add(item, 'article', 'result', null);

    // 撤稿警示始终置顶:作为 grid 第一项横跨两列,AI 回填只动 body 内的 verdict-slot,不会挪动它
    if (work.is_retracted) {
      add(card, 'div', 'retraction-bar', '⚠ 该论文已被撤稿,请勿作为可靠依据引用');
    }

    var metric = add(card, 'div', 'metric');
    var cited = Number(work.cited_by_count);
    add(metric, 'span', 'metric-number', isFinite(cited) ? compactNumber(cited) : '0');
    add(metric, 'span', 'metric-label', '次被引');

    var body = add(card, 'div', 'result-body');

    var titleBox = add(body, 'h3', 'result-title');
    var rawTitle = work.title || work.display_name;
    var link = linkFor(work);
    if (rawTitle) {
      if (link) {
        var anchor = add(titleBox, 'a', null, String(rawTitle));
        anchor.href = link.href;
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
      } else {
        titleBox.appendChild(document.createTextNode(String(rawTitle)));
      }
    } else {
      titleBox.appendChild(document.createTextNode('未命名论文'));
    }

    var tags = add(body, 'p', 'work-tags');
    (rec && rec.tags ? rec.tags : []).forEach(function (key) {
      add(tags, 'span', 'work-tag', FILTER_NAME[key]);
    });

    var meta = add(body, 'p', 'result-meta');
    meta.appendChild(document.createTextNode(authorList(work)));
    add(meta, 'span', 'sep', '·');
    var year = work.publication_year;
    meta.appendChild(document.createTextNode(year ? String(year) + ' 年' : '年份未知'));
    if (String(work.type || '').toLowerCase() === 'review') add(meta, 'span', 'sep', '· OpenAlex 类型 review');

    var abstract = reconstructAbstract(work.abstract_inverted_index);
    add(body, 'p', 'result-abstract' + (abstract ? '' : ' is-empty'),
        abstract ? abstract : '无摘要');

    var slot = add(body, 'div', 'verdict-slot');

    var oa = oaLinkFor(work);
    if (link || oa) {
      var links = add(body, 'div', 'result-links');
      if (link) {
        var full = add(links, 'a', 'result-link', link.href);
        full.href = link.href;
        full.target = '_blank';
        full.rel = 'noopener noreferrer';
      }
      if (oa) {
        var oaButton = add(links, 'a', 'result-oa', '免费全文');
        oaButton.href = oa.href;
        oaButton.target = '_blank';
        oaButton.rel = 'noopener noreferrer';
        if (oa.version === 'acceptedVersion' || oa.version === 'submittedVersion') {
          add(links, 'span', 'oa-version-note', '预印本 / 作者版本,可能与正式版有差异');
        }
      }
    }
    // 星标是卡片级控件,绝对定位在右上角,不占 grid 流,切换收藏不会引起卡片高度变化
    var favBtn = add(card, 'button', 'fav-btn', null);
    favBtn.type = 'button';
    favBtn.setAttribute('data-fav-id', workKey(work));
    favBtn.addEventListener('click', function () { toggleFavorite(work); });
    syncFavButton(favBtn, workKey(work));

    return { li: item, slot: slot, stamp: '', state: '', lowHidden: false,
             leaving: false, gone: false, leaveTimer: null };
  }

  /* 卡片内容指纹:同一篇论文的数据没变就直接复用已画好的 DOM,
     只有摘要等字段被后到的批次补全时才重建这一张。 */
  function cardStamp(rec) {
    var work = (rec && rec.work) || {};
    var inverted = work.abstract_inverted_index;
    var oa = oaLinkFor(work) || {};
    return [work.id, work.title || work.display_name, work.publication_year, work.cited_by_count,
            work.type, authorList(work), inverted ? Object.keys(inverted).length : 0,
            (linkFor(work) || {}).href || '', work.is_retracted ? 1 : 0,
            oa.href || '', oa.version || '', (rec.tags || []).join(',')].join('|');
  }

  function ensureCard(rec) {
    var cached = cardCache.get(rec.key);
    if (cached && cached.stamp === rec.stamp) return cached;
    var node = buildCard(rec);
    node.stamp = rec.stamp;
    cardCache.set(rec.key, node);
    // 入场动画只给真正新建的卡片;复用和挪位置不再触发,列表不会整片淡入
    node.li.classList.add('is-new');
    setTimeout(function () { node.li.classList.remove('is-new'); }, 340);
    return node;
  }

  /* 按论文 id 对齐列表:缺的才新建,只有真正错位的节点才移动,其余一个都不碰 */
  function reconcileCards(shown) {
    var wanted = [];
    var next = new Map();
    shown.forEach(function (rec) {
      var node = ensureCard(rec);
      wanted.push(node.li);
      next.set(rec.key, node);
    });
    var keep = new Set(wanted);
    Array.prototype.slice.call(results.children).forEach(function (child) {
      if (!keep.has(child)) results.removeChild(child);
    });
    var cursor = results.firstChild;
    wanted.forEach(function (li) {
      if (cursor === li) { cursor = li.nextSibling; return; }
      results.insertBefore(li, cursor);
    });
    cardNodes = next;
  }

  /* 单一列表 + 筛选条:标签可叠加、筛选不互斥,每个筛选各自计数与翻页。 */
  function renderResults(route) {
    results.hidden = false;
    // 切到没有撤稿论文的一路时,「已撤稿」筛选已无意义,退回「全部」避免停在空筛选
    if (currentFilter === 'retracted' && filterCount(route, 'retracted') === 0) currentFilter = 'all';
    // 先补足高相关篇数、再把新追加的候选排进队列,占位与顺序一次画好
    ensureFilled(route);
    screenRoute(route);
    var records = recordsFor(route);
    var total = filterCount(route, currentFilter);
    var reorder = allowReorder;   // 用户切排序/筛选/标签页的整体重排:keepScroll 据此保持原地不动
    keepScroll(function () {
      var shown = displayOrder(route);
      displayedKeys = shown.map(function (rec) { return rec.key; });
      reconcileCards(shown);
      syncCardVisibility();
      paintRouteInfo(route, records, sortTail(shown.length, total));
      syncFilterBar(route);
      paintEmptyFilterHint(route, records.length, shown.length);
      syncMoreButton(route, total);
      paintVerdicts();
    }, reorder);
  }

  /* 顶部说明、筛选计数与「加载更多」:文字没变就不动节点,分析期间这几块零重绘 */
  function refreshListMeta(route) {
    if (!route || route.state !== 'ok') return;
    var total = filterCount(route, currentFilter);
    paintRouteInfo(route, recordsFor(route), sortTail(displayedKeys.length, total));
    syncFilterBar(route);
    syncMoreButton(route, total);
  }

  /* 某个筛选下没有论文:写清原因,并留一个「查看全部」的出口,不留空白 */
  function paintEmptyFilterHint(route, recordCount, shownCount) {
    if (shownCount || currentFilter === 'all') return;
    var empty = add(results, 'li', 'filter-empty');
    add(empty, 'p', 'filter-empty-text', filterEmptyText(route, currentFilter));
    var button = add(empty, 'button', 'btn-ghost filter-all-button', '查看全部 ' + recordCount + ' 篇');
    button.type = 'button';
  }

  function filterEmptyText(route, filter) {
    var source = filter === 'intro' ? route.review : filter === 'fresh' ? route.recent : null;
    if (source && source.state === 'loading') {
      return FILTER_NAME[filter] + '的候选请求还在返回中,这一批稍后自动补上。';
    }
    var failure = source && source.state === 'error'
      ? SET_NAME[filter === 'intro' ? 'review' : 'recent'] + '请求未返回(' +
        (source.failure && source.failure.title ? source.failure.title : '请求失败') + ')。'
      : '';
    var reason = filter === 'retracted'
      ? '本路检索到的论文都没有被 OpenAlex 标记为撤稿。'
      : filter === 'intro'
      ? '已取回的论文里,没有被标为 review、标题也不含 survey / review / overview / 综述 的。'
      : filter === 'fresh'
        ? '近 2 年(' + cutoffISO(RECENT_MONTHS) + ' 之后)没有符合条件的论文,这一主题的文献大多更早。'
        : '发表满 3 年(' + cutoffISO(CLASSIC_MONTHS) + ' 及更早)的论文为空,这一主题的文献可能都比较新。';
    return '本筛选暂无符合条件的论文。' + failure + reason;
  }

  /* 筛选条:每个按钮后面的数量各自独立统计,三个相加可以大于「全部」 */
  function syncFilterBar(route) {
    setHidden(filterBar, !(route.state === 'ok' && recordsFor(route).length > 0));
    FILTER_KEYS.forEach(function (key) {
      var count = filterCount(route, key);
      setAttr(filterButtons[key], 'aria-pressed', currentFilter === key ? 'true' : 'false');
      setText(filterCounts[key], String(count));
      // 「已撤稿」只在本路确实有撤稿论文时才出现
      if (key === 'retracted') setHidden(filterButtons[key], count === 0);
    });
    setText(filterTip, currentFilter === 'all'
      ? '标签可叠加:每篇论文的「入门综述 / 经典高引 / 最新前沿」只由它自己的类型、标题和发表日期决定。'
      : FILTER_NAME[currentFilter] + '按' + SORTS[currentSort].label + '排序,每页补足 ' + PER_PAGE +
        ' 篇高相关;同一篇论文可能同时属于多个筛选。');
    requestAnimationFrame(function () { syncHScrollFade(filterBar); });
  }

  function setFilter(filter) {
    if (!FILTER_NAME[filter] || currentFilter === filter) return;
    currentFilter = filter;
    allowReorder = true;   // 切筛选是用户自己的导航,按当前排序一次排到位
    // 用户没手动选过排序时,跟着这个筛选的推荐排序走
    if (!userPickedSort) applySort(recommendedSort(filter));
    if (routes[activeRoute].state === 'ok') {
      renderActive();
      return;
    }
    setStatus([{ text: '筛选已切换为' }, { strong: true, text: FILTER_NAME[filter] }, { text: ',下次检索后生效。' }]);
    syncSortRadio();
  }


  /* 只画当前标签页;另一路的状态原样保留,切回去时再画。 */
  function renderActive() {
    var route = routes[activeRoute];
    syncTabs();
    syncTrendPanel();
    syncCluePanel();
    if (route.state === 'loading') {
      showSkeleton(route);
      syncStatus();
      return;
    }
    if (route.state === 'ok') {
      if (!poolFor(route).length) {
        notice('这一路没有新增论文',
               '本路匹配 ' + compactNumber(route.main.count) + ' 篇,但全部与另一路重复,已按论文 id 去重。',
               '可尝试勾选更具体的中文检索词,或取消勾选部分英文词后重新检索。', false);
        syncStatus();
        return;
      }
      renderResults(route);
      return;
    }
    if (route.state === 'empty') {
      notice('没有找到匹配的论文',
             'OpenAlex 的标题与摘要中检索「' + route.label + '」返回 0 条结果。',
             '建议:换成这个领域更常用的术语、减少勾选中的检索词数量,或填补充说明重新解析;这一路无结果不影响另一路。', false);
      syncStatus();
      return;
    }
    if (route.state === 'error') {
      var failure = route.failure || { title: '检索失败,请稍后重试。', detail: '', extra: '' };
      notice(failure.title, failure.detail, failure.extra, true);
      syncStatus();
      return;
    }
    if (route.state === 'no_terms') {
      var missing = NO_TERMS_NOTICE[route.key];
      notice(missing.title, missing.detail, missing.extra, false);
      syncStatus();
    }
  }

  /* ---------- data ---------- */

  /* URLSearchParams 会把空格编码成 +,而 OpenAlex 的 + 在筛选值里有并集含义;
     统一改成 %20,让引号短语按字面发送。
     三路请求只有 per_page 与 filter 不同:主检索取相关度前 100,综述按标题关键词过滤,近期按日期过滤。
     search.title_and_abstract 只能作顶层参数(放进 filter= 会被拒),但可以和 filter= 同时用。 */
  function buildUrl(query, kind) {
    var params = new URLSearchParams();
    params.set(SEARCH_PARAM, query);
    params.set('per_page', String(kind === 'main' ? RELEVANCE_POOL : EXTRA_POOL));
    params.set('page', '1');
    params.set('sort', 'relevance_score:desc');
    params.set('select', FIELDS);
    if (kind === 'review') params.set('filter', REVIEW_FILTER);
    if (kind === 'recent') params.set('filter', 'from_publication_date:' + cutoffISO(RECENT_MONTHS));
    return API + '?' + params.toString().replace(/\+/g, '%20');
  }

  /* 三路结果按论文 id 合并成一条记录:字段取信息最全的那份(优先带摘要的),
     相关度名次以主检索里的名次为准。标签只按论文自身属性算,与它由哪一次请求带回无关。 */
  function mergeRoute(route) {
    var byKey = new Map();
    SET_KEYS.forEach(function (kind, order) {
      var list = route[kind].list;
      if (!Array.isArray(list)) return;
      list.forEach(function (work, index) {
        var rank = (order + 1) * POOL_RANK_STEP + index;
        var key = workKey(work) || ('anon:' + kind + ':' + index);
        var rec = byKey.get(key);
        if (!rec) {
          rec = { key: key, work: work, tags: [], rank: rank };
          byKey.set(key, rec);
        } else {
          if (rank < rec.rank) rec.rank = rank;
          if (!hasAbstract(rec.work) && hasAbstract(work)) rec.work = work;
        }
      });
    });
    var records = Array.from(byKey.values());
    records.forEach(function (rec) { rec.tags = tagsOf(rec.work); rec.stamp = cardStamp(rec); });
    records.sort(function (a, b) { return a.rank - b.rank; });
    route.merged = records;
    route.mergedCount = records.length;
  }

  /* 跨路去重:同一篇在两路都命中时归英文路,中文路只保留英文路没有的。
     英文路还没回来时中文路先按原样展示,英文路到达后再重算。 */
  function recordsFor(route) {
    var records = route.merged || [];
    if (!records.length) return [];
    if (route.key === 'en' || !dualMode || !(routes.en.merged && routes.en.merged.length)) return records;
    var taken = new Set();
    routes.en.merged.forEach(function (rec) { taken.add(rec.key); });
    return records.filter(function (rec) { return !taken.has(rec.key); });
  }

  function poolFor(route) {
    return recordsFor(route).map(function (rec) { return rec.work; });
  }

  /* 标签完全由论文自身属性算出,可以叠加:一篇近 2 年发表的综述同时进「入门综述」和「最新前沿」。
     经典与最新按发表日期分界(满 3 年 / 近 2 年),综述按 type 字段与标题关键词。 */
  function tagsOf(work) {
    var tags = [];
    if (classifyReview(work)) tags.push('intro');
    if (isClassicWork(work)) tags.push('classic');
    if (isRecentWork(work)) tags.push('fresh');
    return tags;
  }

  function matchesFilter(rec, filter) {
    if (filter === 'retracted') return !!(rec.work && rec.work.is_retracted);
    return filter === 'all' || rec.tags.indexOf(filter) >= 0;
  }

  /* 当前筛选下的记录:相关度沿用合并名次,其余排序在同分时也回到合并名次。 */
  function filterRecords(route, filter) {
    var list = recordsFor(route).filter(function (rec) { return matchesFilter(rec, filter); });
    var metric = SORTS[currentSort].value;
    if (!metric) return list;
    return list
      .map(function (rec, index) { return { rec: rec, score: metric(rec.work), index: index }; })
      .sort(function (a, b) { return b.score - a.score || a.rec.rank - b.rec.rank || a.index - b.index; })
      .map(function (entry) { return entry.rec; });
  }

  function filterCount(route, filter) {
    var records = recordsFor(route);
    if (filter === 'all') return records.length;
    var count = 0;
    records.forEach(function (rec) { if (matchesFilter(rec, filter)) count++; });
    return count;
  }

  /* AI 相关度:已分析的先按 relevance 从高到低,同分回到合并名次;还没分析的排在后面。
     只在当前这一页里重排,分页范围仍由合并名次决定,分析对象不会边分析边换一批。 */
  function aiSorted(records) {
    return records
      .map(function (rec, index) {
        var verdict = verdicts.get(rec.key);
        return { rec: rec, score: verdict ? verdict.relevance : -1, index: index };
      })
      .sort(function (a, b) { return b.score - a.score || a.rec.rank - b.rec.rank || a.index - b.index; })
      .map(function (entry) { return entry.rec; });
  }

  /* AI 精筛与可见优先队列的对象就是当前筛选画出来的那批论文 */
  function shownRecords(route) {
    var page = filterRecords(route, currentFilter).slice(0, route.filterVisible[currentFilter]);
    return currentSort === 'ai' ? aiSorted(page) : page;
  }

  function shownWorks(route) {
    return shownRecords(route).map(function (rec) { return rec.work; });
  }

  /* 分析期间列表顺序保持当前所选的排序:已经画出来的卡片一张都不挪,新补足的候选只往末尾追加。
     用户自己切排序/筛选/标签页,或整批换成另一路论文时,才按当前排序整体排一次。 */
  function displayOrder(route) {
    var page = shownRecords(route);
    var byKey = new Map();
    page.forEach(function (rec) { byKey.set(rec.key, rec); });
    var painted = displayedKeys.filter(function (key) { return byKey.has(key); });
    if (allowReorder || !painted.length) { allowReorder = false; return page; }
    var seen = new Set(painted);
    page.forEach(function (rec) { if (!seen.has(rec.key)) painted.push(rec.key); });
    allowReorder = false;
    return painted.map(function (key) { return byKey.get(key); });
  }

  /* 本页真正展示出来的篇数:低相关被收起来的不算,还没分析的先算上,
     这样补足时一次只取缺口那么多候选,不会一口气多抓一大批。 */
  function shownVisibleCount(route) {
    var page = filterRecords(route, currentFilter).slice(0, route.filterVisible[currentFilter]);
    if (showAll) return page.length;
    var count = 0;
    page.forEach(function (rec) {
      var verdict = verdicts.get(rec.key);
      if (!verdict || verdict.relevance > LOW_RELEVANCE_MAX) count++;
    });
    return count;
  }

  /* 高相关不足一页就往后补候选,直到凑满 filterTarget 篇或候选用完 */
  function ensureFilled(route) {
    var key = currentFilter;
    var total = filterCount(route, key);
    var have = route.filterVisible[key];
    var deficit = Math.min(total, route.filterTarget[key]) - shownVisibleCount(route);
    if (deficit <= 0 || have >= total) return false;
    route.filterVisible[key] = Math.min(total, have + deficit);
    return true;
  }

  /* 淡出结束后走这里:补足被收起来的名额,只追加候选,不重排已有卡片 */
  function fillAfterHide(route) {
    if (!route || route.state !== 'ok' || !cardNodes.size) return;
    if (ensureFilled(route)) renderActive();
  }

  function visibleKeys() {
    var keys = new Set();
    displayedKeys.forEach(function (key) {
      var node = cardNodes.get(key);
      if (!node || node.li.className.indexOf('is-hidden') >= 0) return;
      var box = node.li.getBoundingClientRect();
      if (box.height && box.bottom > 0 && box.top < window.innerHeight) keys.add(key);
    });
    return keys;
  }

  function syncMoreButton(route, total) {
    var remaining = total - route.filterVisible[currentFilter];
    setHidden(moreButton, remaining <= 0);
    if (remaining > 0) setText(moreButton, '加载更多(候选还有 ' + remaining + ' 篇)');
  }

  function renderRequestUrls() {
    clearNode(requestUrls);
    var any = false;
    (dualMode ? ROUTE_KEYS : ['en']).forEach(function (key) {
      var route = routes[key];
      var requested = SET_KEYS.some(function (kind) { return route[kind].url; });
      if (!requested) {
        if (dualMode && route.state !== 'idle') {
          any = true;
          var idle = add(requestUrls, 'div', 'request-url');
          add(idle, 'span', 'request-url-label', ROUTE_NAME[key] + ' · 未发起请求');
          add(idle, 'code', 'request-url-text',
              '没有勾选中的' + (key === 'en' ? '英文' : '中文') + '检索词,本路没有调用 OpenAlex。');
        }
        return;
      }
      any = true;
      // 三路请求地址逐条列出:主检索、综述、近 2 年
      SET_KEYS.forEach(function (kind) {
        var box = add(requestUrls, 'div', 'request-url');
        add(box, 'span', 'request-url-label',
            (dualMode ? ROUTE_NAME[key] + ' · ' : '') + SET_NAME[kind] + '发给 OpenAlex 的完整请求地址');
        add(box, 'code', 'request-url-text', route[kind].url);
      });
    });
    // 容器可见但保持收起,需要时由用户自己展开。
    devInfo.hidden = !any;
  }

  /* ---------- 领域趋势 ---------- */

  function pad2(value) { return value < 10 ? '0' + value : String(value); }

  function isoDate(year, month, day) { return year + '-' + pad2(month) + '-' + pad2(day); }

  function thisYear() { return new Date().getFullYear(); }

  /* 缓存键带上含义:同一个检索词在不同含义下统计出来的东西不是一回事 */
  function trendKey() {
    var sense = currentSense();
    return (sense ? sense.label : '') + '|' + routes.en.query;
  }

  /* 检索词与英文路主检索完全相同;group_by 与 select 互斥,所以分组请求不带 select。
     增长率两个窗口都只取完整年份,当年不完整,混进去会把近 3 年拖低。 */
  function trendUrl(kind, query, year) {
    var params = new URLSearchParams();
    params.set(SEARCH_PARAM, query);
    params.set('per_page', String(TREND_GROUPS));
    if (kind === 'year') {
      params.set('group_by', 'publication_year');
    } else {
      var from = kind === 'recent' ? year - TREND_WINDOW : year - TREND_WINDOW * 2;
      var to = kind === 'recent' ? year - 1 : year - TREND_WINDOW - 1;
      params.set('group_by', 'keywords.id');
      params.set('filter', 'from_publication_date:' + isoDate(from, 1, 1)
                         + ',to_publication_date:' + isoDate(to, 12, 31));
    }
    return API + '?' + params.toString().replace(/\+/g, '%20');
  }

  /* in-press 记录会带下一年的发表日期,超过当年的组一律丢掉;中间缺的年份补 0 */
  function yearSeries(data) {
    var year = thisYear();
    var counts = new Map();
    ((data && data.group_by) || []).forEach(function (group) {
      var value = Number(group.key);
      if (!isFinite(value) || value < 1900 || value > year) return;
      counts.set(value, Number(group.count) || 0);
    });
    var series = [];
    for (var i = year - TREND_YEARS + 1; i <= year; i++) series.push({ year: i, count: counts.get(i) || 0 });
    return series;
  }

  /* 每个窗口只返回数量最多的 200 个关键词,没进前 200 的词真实基数未知,
     硬当成 0 会把倍数吹高,所以只统计两个窗口都出现的词。 */
  function keywordGrowth(recentData, priorData) {
    var recent = new Map();
    var prior = new Map();
    ((recentData && recentData.group_by) || []).forEach(function (group) {
      recent.set(group.key, { name: group.key_display_name || group.key, count: Number(group.count) || 0 });
    });
    ((priorData && priorData.group_by) || []).forEach(function (group) {
      prior.set(group.key, Number(group.count) || 0);
    });
    var total = Number(recentData && recentData.meta && recentData.meta.count) || 0;
    var floor = Math.max(TREND_KW_MIN, Math.round(total * 0.0004));
    var rows = [];
    recent.forEach(function (value, key) {
      var before = prior.get(key);
      if (!before || value.count < floor) return;
      rows.push({ name: value.name, recent: value.count, prior: before, growth: value.count / before });
    });
    rows.sort(function (a, b) { return b.growth - a.growth; });
    return { rows: rows.slice(0, TREND_KW_TOP), floor: floor, matched: rows.length };
  }

  /* 图表库按需注入:只有用户展开面板才下载。主源不可用时换备源。 */
  function loadChartLib() {
    if (window.Chart) return Promise.resolve(window.Chart);
    if (chartLoader) return chartLoader;
    chartLoader = new Promise(function (resolve, reject) {
      var index = 0;
      var tryNext = function () {
        if (index >= TREND_CHART_SOURCES.length) { reject(new Error('chart_unavailable')); return; }
        var script = document.createElement('script');
        script.src = TREND_CHART_SOURCES[index++];
        script.async = true;
        script.onload = function () {
          if (window.Chart) resolve(window.Chart); else tryNext();
        };
        script.onerror = function () { script.remove(); tryNext(); };
        document.head.appendChild(script);
      };
      tryNext();
    });
    // 加载失败不要把 rejected 的 promise 永久缓存住,用户点「重新统计」还要能再试
    chartLoader.catch(function () { chartLoader = null; });
    return chartLoader;
  }

  function fetchGroupJson(url, signal) {
    return openAlexFetch(url, signal).then(function (res) {
      if (!res.ok) {
        var error = new Error(res.status === 429
          ? '今日额度已用完,请明天再试'
          : 'OpenAlex 返回 ' + res.status);
        error.shown = true;
        throw error;
      }
      return res.json();
    });
  }

  function setTrendStatus(text, isError) {
    setText(trendStatus, text);
    setClass(trendStatus, 'trend-status' + (isError ? ' is-error' : ''));
    setHidden(trendStatus, !text);
  }

  function runTrend(key, force) {
    var cached = trendCache.get(key);
    if (!force && cached && (cached.state === 'loading' || cached.state === 'ok')) { paintTrend(key); return; }
    var query = routes.en.query;
    if (!query) return;
    if (trendController) trendController.abort();
    var controller = new AbortController();
    trendController = controller;
    var token = ++trendToken;
    var year = thisYear();
    var entry = { key: key, state: 'loading', sample: poolFor(routes.en).length };
    trendCache.set(key, entry);
    trendPaintedSig = '';
    setTrendStatus('正在向 OpenAlex 统计近 ' + TREND_YEARS + ' 年的发表数量和关键词变化…', false);
    setHidden(trendYearBlock, true);
    setHidden(trendKwBlock, true);
    setHidden(trendNote, true);
    setHidden(trendRetry, true);

    var jobs = [
      { kind: 'year', url: trendUrl('year', query, year) },
      { kind: 'recent', url: trendUrl('recent', query, year) },
      { kind: 'prior', url: trendUrl('prior', query, year) }
    ];
    var timer = setTimeout(function () { controller.abort(); }, TIMEOUT_MS);
    Promise.all(jobs.map(function (job) {
      return fetchGroupJson(job.url, controller.signal).then(
        function (data) { return { kind: job.kind, data: data }; },
        function (error) { return { kind: job.kind, error: error }; });
    })).then(function (results) {
      clearTimeout(timer);
      if (token !== trendToken) return;
      trendController = null;
      var got = {};
      var failed = [];
      results.forEach(function (item) {
        if (item.error) failed.push(item.kind); else got[item.kind] = item.data;
      });
      entry.state = failed.length === jobs.length ? 'error' : 'ok';
      entry.failed = failed;
      entry.years = got.year ? yearSeries(got.year) : null;
      entry.keywords = got.recent && got.prior ? keywordGrowth(got.recent, got.prior) : null;
      // 原样留一份分组数据,创新线索算增长加分时直接复用,不再重复请求
      entry.recentGroups = got.recent ? got.recent.group_by : null;
      entry.priorGroups = got.prior ? got.prior.group_by : null;
      entry.windows = {
        recent: [year - TREND_WINDOW, year - 1],
        prior: [year - TREND_WINDOW * 2, year - TREND_WINDOW - 1]
      };
      entry.sample = poolFor(routes.en).length;
      paintTrend(key);
    });
  }

  function paintKeywordList(rows) {
    clearNode(trendKwList);
    if (!rows.length) {
      add(trendKwList, 'li', 'trend-kw-name', '这个检索词下没有同时满足篇数门槛的增长关键词。');
      return;
    }
    rows.forEach(function (row, index) {
      var item = add(trendKwList, 'li', 'trend-kw-item');
      add(item, 'span', 'trend-kw-rank', String(index + 1));
      var main = add(item, 'span', 'trend-kw-main');
      add(main, 'span', 'trend-kw-name', row.name);
      add(main, 'span', 'trend-kw-counts', compactNumber(row.prior) + ' 篇 → ' + compactNumber(row.recent) + ' 篇');
      add(item, 'span', 'trend-kw-growth', row.growth.toFixed(1) + '×');
    });
  }

  function trendSignature(entry) {
    return [entry.state,
            entry.years ? entry.years.map(function (p) { return p.count; }).join(',') : '-',
            entry.keywords ? entry.keywords.rows.map(function (r) { return r.name + r.recent; }).join(',') : '-',
            entry.sample,
            (entry.failed || []).join(',')].join('|');
  }

  function paintTrend(key) {
    var entry = trendCache.get(key);
    // 收起时 canvas 没有尺寸,画了也是 0 高,等展开再画
    if (!entry || entry.state === 'loading' || trendPanel.hidden || !trendPanel.open) return;
    var signature = trendSignature(entry);
    if (trendPaintedKey === key && trendPaintedSig === signature) return;
    trendPaintedKey = key;
    trendPaintedSig = signature;

    if (entry.state === 'error') {
      destroyTrendCharts();
      setHidden(trendYearBlock, true);
      setHidden(trendKwBlock, true);
      setHidden(trendNote, true);
      setHidden(trendRetry, false);
      setTrendStatus('统计失败:OpenAlex 没有返回分组数据,可能是今日免费额度已用完或网络不通。检索结果不受影响。', true);
      return;
    }

    setHidden(trendRetry, true);
    setTrendStatus('', false);
    var year = thisYear();
    var failed = entry.failed || [];

    setHidden(trendYearBlock, false);
    setText(trendYearSub, '与英文检索路使用相同的检索词;' + year + ' 年为当年,数据不完整,图上用虚线标注。');
    if (!entry.years) {
      setHidden(trendYearWrap, true);
      setText(trendYearFallback, '这一项没取到:年度分组请求失败(' + failed.join('、') + ')。');
      setHidden(trendYearFallback, false);
    } else {
      setHidden(trendYearFallback, true);
    }

    setHidden(trendKwBlock, false);
    setText(trendKwSub, '近 3 年(' + entry.windows.recent[0] + '–' + entry.windows.recent[1] + ')对比此前 3 年('
      + entry.windows.prior[0] + '–' + entry.windows.prior[1] + '),当年不计入;'
      + '只统计两个窗口都进入前 ' + TREND_GROUPS + ' 的关键词,近 3 年少于 '
      + compactNumber(entry.keywords ? entry.keywords.floor : TREND_KW_MIN) + ' 篇的词不参与排名。');
    if (!entry.keywords) {
      clearNode(trendKwList);
      setHidden(trendKwWrap, true);
      setText(trendKwFallback, '这一项没取到:关键词分组请求失败(' + failed.join('、') + ')。');
      setHidden(trendKwFallback, false);
    } else {
      setHidden(trendKwFallback, true);
      paintKeywordList(entry.keywords.rows);
    }

    var note = '基于检索到的 ' + entry.sample + ' 篇样本和 OpenAlex 年度统计,仅供参考。';
    if (entry.sample < TREND_SAMPLE_MIN) note += '样本较少,趋势仅供参考。';
    setText(trendNote, note);
    setHidden(trendNote, false);

    drawTrendCharts(entry);
  }

  function destroyTrendCharts() {
    if (trendCharts.year) { trendCharts.year.destroy(); trendCharts.year = null; }
    if (trendCharts.kw) { trendCharts.kw.destroy(); trendCharts.kw = null; }
  }

  function chartFont(size) { return { size: size, family: getComputedStyle(document.body).fontFamily }; }

  function drawTrendCharts(entry) {
    loadChartLib().then(function (Chart) {
      if (trendPaintedKey !== entry.key || !trendPanel.open) return;
      destroyTrendCharts();
      if (entry.years) {
        trendYearWrap.style.height = '210px';
        setHidden(trendYearWrap, false);
        trendCharts.year = new Chart(trendYearCanvas, yearChartConfig(entry.years));
      }
      if (entry.keywords && entry.keywords.rows.length) {
        trendKwWrap.style.height = (entry.keywords.rows.length * 34 + 38) + 'px';
        setHidden(trendKwWrap, false);
        trendCharts.kw = new Chart(trendKwCanvas, keywordChartConfig(entry.keywords.rows));
      }
    }, function () {
      if (trendPaintedKey !== entry.key) return;
      // 图表库没取到时数据照样能看:年份改成文字列出,关键词本来就有下面的明细列表
      setHidden(trendYearWrap, true);
      setHidden(trendKwWrap, true);
      if (entry.years) {
        setText(trendYearFallback, '图表库未能加载,改为文字列出 —— '
          + entry.years.map(function (p) { return p.year + ' 年 ' + compactNumber(p.count) + ' 篇'; }).join('、') + '。');
        setHidden(trendYearFallback, false);
      }
    });
  }

  function yearChartConfig(series) {
    var last = series.length - 1;
    return {
      type: 'line',
      data: {
        labels: series.map(function (p, i) { return i === last ? p.year + '(未完)' : String(p.year); }),
        datasets: [{
          label: '论文数量',
          data: series.map(function (p) { return p.count; }),
          borderColor: '#1f6a68',
          backgroundColor: 'rgba(31,106,104,.12)',
          borderWidth: 2,
          fill: true,
          tension: .25,
          pointRadius: series.map(function (p, i) { return i === last ? 4.5 : 2.5; }),
          pointBackgroundColor: series.map(function (p, i) { return i === last ? '#fffefb' : '#1f6a68'; }),
          pointBorderColor: '#1f6a68',
          pointBorderWidth: series.map(function (p, i) { return i === last ? 2 : 1; }),
          // 当年数据不完整,最后一段画虚线
          segment: { borderDash: function (ctx) { return ctx.p1DataIndex === last ? [5, 4] : undefined; } }
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { label: function (ctx) { return compactNumber(ctx.parsed.y) + ' 篇'; } } }
        },
        scales: {
          x: { grid: { display: false }, ticks: { font: chartFont(10), maxRotation: 0, autoSkip: true, maxTicksLimit: 6 } },
          y: { beginAtZero: true, grid: { color: 'rgba(29,36,48,.08)' },
               ticks: { font: chartFont(10), maxTicksLimit: 5, callback: function (v) { return compactNumber(v); } } }
        }
      }
    };
  }

  function keywordChartConfig(rows) {
    return {
      type: 'bar',
      data: {
        labels: rows.map(function (r) { return r.name.length > 18 ? r.name.slice(0, 17) + '…' : r.name; }),
        datasets: [{
          label: '增长倍数',
          data: rows.map(function (r) { return Math.round(r.growth * 10) / 10; }),
          backgroundColor: 'rgba(31,106,104,.28)',
          borderColor: '#1f6a68',
          borderWidth: 1,
          borderRadius: 3,
          barPercentage: .8
        }]
      },
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              title: function (items) { return rows[items[0].dataIndex].name; },
              label: function (ctx) {
                var row = rows[ctx.dataIndex];
                return '增长 ' + row.growth.toFixed(1) + ' 倍:' + compactNumber(row.prior)
                     + ' 篇 → ' + compactNumber(row.recent) + ' 篇';
              }
            }
          }
        },
        scales: {
          x: { beginAtZero: true, grid: { color: 'rgba(29,36,48,.08)' },
               title: { display: true, text: '增长倍数', font: chartFont(10) }, ticks: { font: chartFont(10) } },
          y: { grid: { display: false }, ticks: { font: chartFont(10.5), autoSkip: false } }
        }
      }
    };
  }

  /* 面板只在英文路检索成功后出现;展开时才发请求,收起时不画也不请求。
     切标签页、筛选、排序都会走到这里,但缓存键没变就一次请求都不发。 */
  function syncTrendPanel() {
    var usable = searched && !!routes.en.query && routes.en.state === 'ok';
    setHidden(trendPanel, !usable);
    if (!usable || !trendPanel.open) return;
    var key = trendKey();
    var entry = trendCache.get(key);
    if (entry && entry.state === 'ok') { paintTrend(key); return; }
    if (entry && entry.state === 'loading') return;
    runTrend(key, false);
  }

  function resetTrendPanel() {
    if (trendController) { trendController.abort(); trendController = null; }
    trendToken++;
    destroyTrendCharts();
    trendPaintedKey = '';
    trendPaintedSig = '';
    trendPanel.open = false;
    setHidden(trendPanel, true);
    setHidden(trendYearBlock, true);
    setHidden(trendKwBlock, true);
    setHidden(trendNote, true);
    setHidden(trendRetry, true);
    setTrendStatus('', false);
  }

  /* ---------- 创新线索 ---------- */

  function pause(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

  /* 和 buildUrl 一致,只把 select 换成线索需要的字段,用来把候选论文的关键词取回来 */
  function clueUrl(kind, query) {
    var params = new URLSearchParams();
    params.set(SEARCH_PARAM, query);
    params.set('per_page', String(kind === 'main' ? RELEVANCE_POOL : EXTRA_POOL));
    params.set('page', '1');
    params.set('sort', 'relevance_score:desc');
    params.set('select', CLUE_SELECT);
    if (kind === 'review') params.set('filter', REVIEW_FILTER);
    if (kind === 'recent') params.set('filter', 'from_publication_date:' + cutoffISO(RECENT_MONTHS));
    return API + '?' + params.toString().replace(/\+/g, '%20');
  }

  /* 三个数必须是同一个检索范围:(当前含义检索式) AND "A" [AND "B"]。
     引号不能省:不加引号时 OpenAlex 会分词,两个词可以分散在标题和摘要的不同位置。 */
  function clueCountUrl(terms) {
    var expression = '(' + routes.en.query + ')';
    terms.forEach(function (term) {
      expression += ' AND "' + String(term).replace(/"/g, '') + '"';
    });
    var params = new URLSearchParams();
    params.set(SEARCH_PARAM, expression);
    params.set('per_page', '1');
    params.set('page', '1');
    return API + '?' + params.toString().replace(/\+/g, '%20');
  }

  function clueWordTokens(text) {
    return String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter(function (token) {
      return token.length >= 3 && !CLUE_STOP_WORDS[token];
    });
  }

  /* 已选检索词本身、以及含有其核心词的下位概念都排除:
     否则 self-attention × multi-head attention 这种同族词会被当成「没人一起做过」。 */
  function clueExcludedNames() {
    var phrases = [];
    var tokens = [];
    routeTerms().en.forEach(function (term) {
      var lowered = String(term).toLowerCase().trim();
      if (!lowered) return;
      phrases.push(lowered);
      clueWordTokens(lowered).forEach(function (token) { tokens.push(token); });
    });
    return { phrases: phrases, tokens: tokens };
  }

  function clueIsVague(name, excluded) {
    var lowered = name.toLowerCase();
    // 笼统词按整名匹配:neural networks 笼统,graph neural networks 不笼统
    if (CLUE_GENERIC.indexOf(lowered) >= 0) return true;
    // 已选检索词本身、以及含有其核心词的下位概念
    for (var i = 0; i < excluded.phrases.length; i++) {
      var phrase = excluded.phrases[i];
      if (lowered === phrase || lowered.indexOf(phrase) >= 0 || phrase.indexOf(lowered) >= 0) return true;
    }
    var words = clueWordTokens(lowered);
    for (var j = 0; j < words.length; j++) {
      if (excluded.tokens.indexOf(words[j]) >= 0) return true;
    }
    return false;
  }

  /* 样本 = 当前英文路去重后的候选论文,排除已被 AI 判为低相关的 */
  function clueSampleFrom(works) {
    var allowed = new Set();
    recordsFor(routes.en).forEach(function (rec) { allowed.add(rec.key); });
    var sample = [];
    var seen = new Set();
    works.forEach(function (work) {
      var key = workKey(work);
      if (!key || !allowed.has(key) || seen.has(key)) return;
      var verdict = verdicts.get(key);
      if (verdict && verdict.relevance <= LOW_RELEVANCE_MAX) return;
      seen.add(key);
      sample.push(work);
    });
    return sample;
  }

  /* df 与两两共现都在本地数;排序按「共现 ÷ 两词中较小的 df」升序,
     并列时先用较小的 df 降序、再用两词字母序,保证同一检索式每次给出同样的 8 个。 */
  function cluePairs(sample) {
    var total = sample.length;
    var df = new Map();
    sample.forEach(function (work) {
      var used = new Set();
      (Array.isArray(work.keywords) ? work.keywords : []).forEach(function (keyword) {
        var name = keyword && keyword.display_name ? String(keyword.display_name).trim() : '';
        if (!name) return;
        var lowered = name.toLowerCase();
        if (used.has(lowered)) return;
        used.add(lowered);
        var entry = df.get(lowered);
        if (!entry) { entry = { name: name, lower: lowered, count: 0, works: new Set() }; df.set(lowered, entry); }
        entry.count++;
        entry.works.add(workKey(work));
      });
    });
    var excluded = clueExcludedNames();
    var words = [];
    df.forEach(function (entry) {
      if (entry.count < CLUE_PAIR_MIN_DF) return;
      if (entry.count > total * CLUE_MAX_DF_RATIO) return;
      if (clueIsVague(entry.name, excluded)) return;
      words.push(entry);
    });
    var pairs = [];
    for (var i = 0; i < words.length; i++) {
      for (var j = i + 1; j < words.length; j++) {
        var a = words[i];
        var b = words[j];
        var shared = 0;
        a.works.forEach(function (key) { if (b.works.has(key)) shared++; });
        var small = Math.min(a.count, b.count);
        pairs.push({ a: a, b: b, cooc: shared, small: small, score: shared / small });
      }
    }
    pairs.sort(function (x, y) {
      if (x.score !== y.score) return x.score - y.score;
      if (x.small !== y.small) return y.small - x.small;
      var left = x.a.lower + '|' + x.b.lower;
      var right = y.a.lower + '|' + y.b.lower;
      return left < right ? -1 : left > right ? 1 : 0;
    });
    return { pairs: pairs.slice(0, CLUE_MAX_PAIRS), wordCount: words.length };
  }

  /* 综述类论文不适合当代表样本:类型是 review 或标题命中综述正则的一律排除 */
  function clueIsReview(work) {
    if (String(work.type || '').toLowerCase() === 'review') return true;
    var title = work.title || work.display_name || '';
    return REVIEW_EN_RE.test(title) || REVIEW_ZH_RE.test(title);
  }

  /* 代表论文:优先同时含两个词的,取被引较高的 2 篇;一篇都没有时,各选 1 篇被引最高的,
     渲染时标注「关于 A / 关于 B」。综述与大综述不进代表论文。 */
  function cluePapers(pair, sample) {
    var together = [];
    var onlyA = [];
    var onlyB = [];
    sample.forEach(function (work) {
      if (clueIsReview(work)) return;
      var names = new Set();
      (Array.isArray(work.keywords) ? work.keywords : []).forEach(function (keyword) {
        var name = keyword && keyword.display_name ? String(keyword.display_name).toLowerCase() : '';
        if (name) names.add(name);
      });
      var hasA = names.has(pair.a.lower);
      var hasB = names.has(pair.b.lower);
      if (hasA && hasB) together.push(work);
      else if (hasA) onlyA.push(work);
      else if (hasB) onlyB.push(work);
    });
    var byCited = function (x, y) { return (Number(y.cited_by_count) || 0) - (Number(x.cited_by_count) || 0); };
    together.sort(byCited);
    onlyA.sort(byCited);
    onlyB.sort(byCited);
    var picked = [];
    if (together.length) {
      together.slice(0, 2).forEach(function (work) { picked.push({ work: work, label: '' }); });
    } else {
      if (onlyA.length) picked.push({ work: onlyA[0], label: 'A' });
      if (onlyB.length) picked.push({ work: onlyB[0], label: 'B' });
    }
    return picked;
  }

  async function clueAttempt(url, retries, signal) {
    try {
      var res = await openAlexFetch(url, signal);
      if (res.status === 429) {
        var wait = Number(res.headers.get('Retry-After')) * 1000;
        // 额度用尽时 Retry-After 是几万秒,重试只会白等
        if (isFinite(wait) && wait > 300000) return null;
        await pause(isFinite(wait) && wait > 0 ? Math.min(wait, 4000) : 1200);
        return retries > 0 ? clueAttempt(url, retries - 1, signal) : null;
      }
      if (!res.ok) throw new Error('http_' + res.status);
      var data = await res.json();
      var count = data && data.meta ? Number(data.meta.count) : NaN;
      return isFinite(count) ? count : null;
    } catch (error) {
      if (error && error.name === 'AbortError') throw error;
      if (retries <= 0) return null;
      await pause(400);
      return clueAttempt(url, retries - 1, signal);
    }
  }

  /* 最多 3 条并发;单条重试用尽返回 null,由调用方丢弃这一对,不影响其他对 */
  async function clueRun(tasks, signal) {
    var results = new Array(tasks.length);
    var next = 0;
    async function lane() {
      while (next < tasks.length) {
        var index = next++;
        results[index] = await clueAttempt(tasks[index], CLUE_RETRIES, signal);
      }
    }
    var lanes = [];
    for (var i = 0; i < Math.min(CLUE_CONCURRENCY, tasks.length); i++) lanes.push(lane());
    await Promise.all(lanes);
    return results;
  }

  function clueGrowthMap(recentGroups, priorGroups) {
    var priorByUri = new Map();
    (priorGroups || []).forEach(function (group) { priorByUri.set(group.key, Number(group.count) || 0); });
    var growth = new Map();
    (recentGroups || []).forEach(function (group) {
      var before = priorByUri.get(group.key);
      if (!before) return;
      growth.set(String(group.key_display_name || '').toLowerCase(), (Number(group.count) || 0) / before);
    });
    return growth;
  }

  /* 近 3 年增长快的词加分:趋势面板已经算过就直接复用,没算过就在这里补两次分组请求 */
  function clueGrowth(key) {
    var trend = trendCache.get(key);
    if (trend && trend.state === 'ok' && trend.recentGroups && trend.priorGroups) {
      return Promise.resolve(clueGrowthMap(trend.recentGroups, trend.priorGroups));
    }
    var pending = clueGrowthCache.get(key);
    if (pending) return pending;
    var year = thisYear();
    var query = routes.en.query;
    var job = Promise.all([
      trendUrl('recent', query, year),
      trendUrl('prior', query, year)
    ].map(function (url) {
      return fetchGroupJson(url, null).catch(function () { return null; });
    })).then(function (pages) {
      if (!pages[0] || !pages[1]) return new Map();
      return clueGrowthMap(pages[0].group_by, pages[1].group_by);
    });
    clueGrowthCache.set(key, job);
    return job;
  }

  async function clueTranslate(terms, signal) {
    var res = await fetch('/functions/v1/app?action=translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ terms: terms.slice(0, 10), ex: exampleRun ? 1 : 0 }),
      signal: signal
    });
    if (!res.ok) throw new Error('translate_failed');
    var data = await res.json();
    if (!data || data.ok !== true || !Array.isArray(data.terms)) throw new Error('translate_failed');
    return data.terms;
  }

  /* why_zh 里出现的每个数字都必须能在统计值里找到,否则丢弃 AI 文字用代码模板。
     中文数字没法与统计值核对,一律按不合格处理。 */
  function clueNumbersOk(text, row) {
    var value = String(text);
    if (/[零〇一二三四五六七八九十百千万亿两]/.test(value)) return false;
    var found = value.replace(/,/g, '').match(/\d+(?:\.\d+)?/g);
    if (!found) return true;
    var allowed = [row.totalA, row.totalB, row.both,
                   Math.round(row.ratio * 1000) / 1000,
                   Math.round(row.ratio * 1000) / 10];
    return found.every(function (raw) {
      var number = Number(raw);
      return allowed.some(function (candidate) { return Math.abs(candidate - number) < 1e-6; });
    });
  }

  /* 兜底说明:只回答「为什么值得关注」,不重复卡片第三行的统计数字,也不带任何数字 */
  function clueTemplate(row, index) {
    var variants = [
      '两个方向各自都有稳定的研究积累,交叉处却还很稀少,值得先摸清两侧再找衔接点。',
      '单独看都是成熟方向,放在一起做的论文很少,这里可能藏着没被踩过的空档。',
      '两条线难得相遇,交叉处的成果寥寥,适合评估是否值得投入开垦。'
    ];
    return variants[(typeof index === 'number' ? index : 0) % variants.length];
  }

  async function clueExplain(entry, signal) {
    var rows = entry.rows;
    rows.forEach(function (row, index) { row.id = 'c' + (index + 1); });
    var terms = [];
    rows.forEach(function (row) { terms.push(row.a, row.b); });
    var zhMap = new Map();
    try {
      var translated = await clueTranslate(uniqueTerms(terms), signal);
      translated.forEach(function (pair) {
        if (pair && pair.en && pair.zh) zhMap.set(String(pair.en).toLowerCase(), pair.zh);
      });
    } catch (error) {
      if (error && error.name === 'AbortError') throw error;
      // 翻译失败就只显示英文,不影响线索本身
    }
    rows.forEach(function (row) {
      row.aZh = zhMap.get(row.a.toLowerCase()) || '';
      row.bZh = zhMap.get(row.b.toLowerCase()) || '';
    });

    var answer = null;
    try {
      var res = await fetch('/functions/v1/app?action=clue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          ex: exampleRun ? 1 : 0,
          clues: rows.map(function (row) {
            return {
              id: row.id,
              a: row.a, b: row.b, aZh: row.aZh, bZh: row.bZh,
              totalA: row.totalA, totalB: row.totalB, both: row.both,
              papers: row.papers.map(function (paper) {
                var work = paper.work;
                return {
                  title: work.title || work.display_name || '',
                  abstract: reconstructAbstract(work.abstract_inverted_index)
                    .replace(/\s+/g, ' ').trim().slice(0, 300)
                };
              })
            };
          })
        }),
        signal: signal
      });
      if (res.ok) answer = await res.json();
    } catch (error) {
      if (error && error.name === 'AbortError') throw error;
      answer = null;
    }

    var byId = new Map();
    if (answer && answer.ok === true && Array.isArray(answer.clues)) {
      answer.clues.forEach(function (item) { if (item && item.id) byId.set(item.id, item); });
    }
    var usedAi = 0;
    rows.forEach(function (row, index) {
      var ai = byId.get(row.id);
      var why = ai && typeof ai.why_zh === 'string' ? ai.why_zh.trim() : '';
      var angle = ai && typeof ai.angle_zh === 'string' ? ai.angle_zh.trim() : '';
      if (!why || !clueNumbersOk(why, row)) {
        row.why = clueTemplate(row, index);
        row.whyFromCode = true;
      } else {
        row.why = why.slice(0, CLUE_WHY_CHARS);
        row.whyFromCode = false;
        usedAi++;
      }
      row.angle = angle ? angle.slice(0, CLUE_ANGLE_CHARS) : '';
    });
    // 一条 AI 解释都没用上时,面板要说清楚现在是代码生成的说明
    entry.aiMissing = usedAi === 0;
  }

  function setClueStatus(text, isError) {
    setText(clueStatus, text);
    setClass(clueStatus, 'trend-status' + (isError ? ' is-error' : ''));
    setHidden(clueStatus, !text);
  }

  /* 面板在可视区上方时才补偿滚动,避免卡片回填把正在看的内容顶走 */
  function clueUpdate(fn) {
    if (cluePanel.getBoundingClientRect().bottom < 0) keepScroll(fn); else fn();
  }

  function paintClueCards(rows, scope) {
    clearNode(clueList);
    rows.forEach(function (row) {
      var card = add(clueList, 'li', 'clue-card');
      var pair = add(card, 'p', 'clue-pair');
      add(pair, 'span', null, row.a);
      if (row.aZh) add(pair, 'span', 'clue-pair-zh', row.aZh);
      add(pair, 'span', 'clue-times', '×');
      add(pair, 'span', null, row.b);
      if (row.bZh) add(pair, 'span', 'clue-pair-zh', row.bZh);
      add(card, 'p', 'clue-why', row.why);
      add(card, 'p', 'clue-stats',
        row.a + ' 约 ' + compactNumber(row.totalA) + ' 篇 · ' + row.b + ' 约 '
        + compactNumber(row.totalB) + ' 篇 · 同时出现约 ' + compactNumber(row.both) + ' 篇'
        + (scope ? '(在『' + scope + '』范围内)' : ''));
      if (row.angle) add(card, 'p', 'clue-angle', '切入点:' + row.angle);
      if (row.papers.length) {
        var papers = add(card, 'ul', 'clue-papers');
        row.papers.forEach(function (paper) {
          var work = paper.work;
          var item = add(papers, 'li', null);
          // 没有同时含两词的样本时,单侧论文标注它代表哪一边
          if (paper.label) {
            add(item, 'span', 'clue-paper-why',
              paper.label === 'A' ? '关于 ' + (row.aZh || row.a) : '关于 ' + (row.bZh || row.b));
          }
          var link = add(item, 'a', null, work.title || work.display_name || '未命名论文');
          link.href = work.doi ? String(work.doi) : (work.id || '#');
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
        });
      }
      var button = add(card, 'button', 'btn-ghost clue-search', '搜搜看这个组合');
      button.type = 'button';
      button.addEventListener('click', function () { clueResearch(row); });
    });
  }

  function clueSignature(entry) {
    return [entry.state, entry.reason || '', entry.sampleSize || 0, entry.aiMissing ? 1 : 0,
            (entry.rows || []).map(function (row) {
              return row.id + row.why + '|' + row.angle + '|' + row.aZh + '|' + row.bZh;
            }).join('~')].join('|');
  }

  function paintClues(key) {
    var entry = clueCache.get(key);
    if (!entry || !cluePanel.open || cluePanel.hidden) return;
    if (entry.state === 'loading') return;
    var signature = clueSignature(entry);
    if (cluePaintedKey === key && cluePaintedSig === signature) return;
    cluePaintedKey = key;
    cluePaintedSig = signature;

    clueUpdate(function () {
      if (entry.state === 'error') {
        clearNode(clueList);
        setHidden(clueNote, true);
        setHidden(clueRetry, false);
        setClueStatus('计算失败:' + entry.reason + ' 不影响检索结果。', true);
        return;
      }
      if (entry.state === 'empty') {
        clearNode(clueList);
        setHidden(clueNote, true);
        setHidden(clueRetry, true);
        setClueStatus(entry.reason, false);
        return;
      }
      setHidden(clueRetry, true);
      setHidden(clueNote, false);
      setText(clueNote, CLUE_NOTE_TEXT);
      if (entry.rows.length < 3) {
        setClueStatus('只找到 ' + entry.rows.length + ' 条线索:' + entry.note, false);
      } else if (entry.aiMissing) {
        setClueStatus('AI 解释暂时不可用,下面是用统计数字生成的说明。', false);
      } else {
        setClueStatus('', false);
      }
      paintClueCards(entry.rows, entry.scope);
    });
  }

  async function runClues(key, force) {
    var cached = clueCache.get(key);
    if (!force && cached && (cached.state === 'loading' || cached.state === 'ok')) {
      paintClues(key);
      return;
    }
    var query = routes.en.query;
    if (!query) return;
    if (clueController) clueController.abort();
    var controller = new AbortController();
    clueController = controller;
    var token = ++clueToken;
    var entry = { key: key, state: 'loading', rows: [], reason: '',
                  scope: (currentSense() && currentSense().label) || lastQuery || '' };
    clueCache.set(key, entry);
    cluePaintedKey = '';
    cluePaintedSig = '';
    setClueStatus('正在统计候选论文的关键词…', false);
    setHidden(clueNote, true);
    setHidden(clueRetry, true);
    clearNode(clueList);

    try {
      var pages = await Promise.all(SET_KEYS.map(function (kind) {
        return openAlexFetch(clueUrl(kind, query), controller.signal)
          .then(function (res) { return res.ok ? res.json() : null; })
          .catch(function (error) { if (error && error.name === 'AbortError') throw error; return null; });
      }));
      if (token !== clueToken) return;

      var works = [];
      pages.forEach(function (page) {
        if (page && Array.isArray(page.results)) works = works.concat(page.results);
      });
      var sample = clueSampleFrom(works);
      entry.sampleSize = sample.length;
      if (sample.length < CLUE_MIN_SAMPLE) {
        entry.state = 'empty';
        entry.reason = '样本只有 ' + sample.length + ' 篇,太少,算不出可靠的组合。'
          + '可以把检索词放宽一些,或者先让 AI 分析完再打开这个面板。';
        paintClues(key);
        return;
      }

      var built = cluePairs(sample);
      entry.examined = built.pairs.length;
      if (!built.pairs.length) {
        entry.state = 'empty';
        entry.reason = '候选论文的关键词要么太笼统、要么太罕见:'
          + '只有 ' + built.wordCount + ' 个词达到「至少 ' + CLUE_PAIR_MIN_DF + ' 篇」的门槛,凑不出可比的两两组合。';
        paintClues(key);
        return;
      }

      setClueStatus('正在向 OpenAlex 核对 ' + built.pairs.length + ' 个组合的论文数(每个组合 3 个请求)…', false);
      var wordNames = [];
      var wordIndex = new Map();
      built.pairs.forEach(function (pair) {
        [pair.a, pair.b].forEach(function (entryWord) {
          if (wordIndex.has(entryWord.lower)) return;
          wordIndex.set(entryWord.lower, wordNames.length);
          wordNames.push(entryWord.name);
        });
      });
      // A、B 的单独总数按词去重只查一次,只有共现数要每个组合各查一次
      var tasks = wordNames.map(function (name) { return clueCountUrl([name]); })
        .concat(built.pairs.map(function (pair) { return clueCountUrl([pair.a.name, pair.b.name]); }));

      var outcome = await Promise.all([clueRun(tasks, controller.signal), clueGrowth(key)]);
      if (token !== clueToken) return;
      var counts = outcome[0];
      var growth = outcome[1] || new Map();
      var answered = counts.filter(function (count) { return isFinite(count); }).length;

      if (!answered) {
        entry.state = 'error';
        entry.reason = 'OpenAlex 没有返回统计数据,可能是今日免费额度已用完或网络不通。';
        paintClues(key);
        return;
      }

      var rows = [];
      var dropped = 0;
      built.pairs.forEach(function (pair, index) {
        var totalA = counts[wordIndex.get(pair.a.lower)];
        var totalB = counts[wordIndex.get(pair.b.lower)];
        var both = counts[wordNames.length + index];
        if (!isFinite(totalA) || !isFinite(totalB) || !isFinite(both)) { dropped++; return; }
        if (totalA < CLUE_MIN_TOTAL || totalB < CLUE_MIN_TOTAL) { dropped++; return; }
        var ratio = both / Math.min(totalA, totalB);
        var boost = Math.min(1, Math.max(growth.get(pair.a.lower) || 0, growth.get(pair.b.lower) || 0) / 10);
        rows.push({
          order: index,
          a: pair.a.name, b: pair.b.name,
          totalA: totalA, totalB: totalB, both: both,
          ratio: ratio, score: ratio / (1 + boost),
          papers: cluePapers(pair, sample)
        });
      });
      // 分数相同时沿用 cluePairs 里已经定好的次级顺序,保证同一检索式每次结果一致
      rows.sort(function (x, y) {
        if (x.score !== y.score) return x.score - y.score;
        return x.order - y.order;
      });
      rows = rows.slice(0, CLUE_TOP);

      if (!rows.length) {
        entry.state = 'empty';
        entry.reason = '配出的 ' + dropped + ' 个组合里,A 或 B 在 OpenAlex 中不足 '
          + CLUE_MIN_TOTAL + ' 篇,太冷门,不具备参考性,所以没有可展示的线索。';
        paintClues(key);
        return;
      }

      entry.rows = rows;
      entry.note = '样本 ' + entry.sampleSize + ' 篇,配出 ' + built.pairs.length + ' 个候选组合'
        + (dropped ? ',其中 ' + dropped + ' 个因 A 或 B 不足 ' + CLUE_MIN_TOTAL + ' 篇被丢弃' : '')
        + ',最后只剩 ' + rows.length + ' 条。';
      setClueStatus('正在让 AI 解释这 ' + rows.length + ' 条线索…', false);

      await clueExplain(entry, controller.signal);
      if (token !== clueToken) return;
      entry.state = 'ok';
      paintClues(key);
    } catch (error) {
      if (token !== clueToken) return;
      if (error && error.name === 'AbortError') return;
      entry.state = 'error';
      entry.reason = '请求中断了。';
      paintClues(key);
    }
  }

  function syncCluePanel() {
    var usable = searched && !!routes.en.query && routes.en.state === 'ok';
    setHidden(cluePanel, !usable);
    if (!usable || !cluePanel.open) return;
    var key = trendKey();
    if (clueCache.has(key)) { paintClues(key); return; }
    runClues(key, false);
  }

  function resetCluePanel() {
    if (clueController) { clueController.abort(); clueController = null; }
    clueToken++;
    cluePaintedKey = '';
    cluePaintedSig = '';
    cluePanel.open = false;
    setHidden(cluePanel, true);
    clearNode(clueList);
    setHidden(clueNote, true);
    setHidden(clueRetry, true);
    setClueStatus('', false);
  }

  /* 「搜搜看这个组合」:把当前含义里的英文检索词换成这两个词,直接重新检索,不再问一次模型。
     顶部显示「正在查看:A × B,约 Z 篇」,Z 与卡片第三行的同时出现数相同,便于核对。 */
  var viewingPair = null;

  function syncClueViewing() {
    if (viewingPair) {
      setText(clueViewing, '正在查看:' + viewingPair.a + ' × ' + viewingPair.b
        + ',约 ' + compactNumber(viewingPair.both) + ' 篇');
      setHidden(clueViewing, false);
    } else {
      setHidden(clueViewing, true);
    }
  }

  function clueResearch(row) {
    var sense = currentSense();
    if (!sense) {
      input.value = row.a + ' ' + row.b;
      startSearch(null);
      viewingPair = { a: row.a, b: row.b, both: row.both };
      syncClueViewing();
      return;
    }
    var wanted = {};
    wanted[row.a.toLowerCase()] = 1;
    wanted[row.b.toLowerCase()] = 1;
    var chips = sense.en.map(function (chip) {
      return { q: chip.q, level: chip.level, on: !!wanted[chip.q.toLowerCase()] };
    });
    [row.a, row.b].forEach(function (term) {
      var exists = false;
      for (var i = 0; i < chips.length; i++) {
        if (chips[i].q.toLowerCase() === term.toLowerCase()) { exists = true; chips[i].on = true; break; }
      }
      if (!exists && chips.length < MAX_CHIPS) chips.push({ q: term, level: 'manual', on: true });
    });
    sense.en = chips;
    renderChips();
    renderSenseLine();
    viewingPair = { a: row.a, b: row.b, both: row.both };
    syncClueViewing();
    runSearch(null);
  }

  function quotaResetText(resetAt) {
    if (!resetAt) return '';
    var when = new Date(resetAt);
    if (!isFinite(when.getTime())) return '';
    var pad = function (value) { return value < 10 ? '0' + value : String(value); };
    return (when.getMonth() + 1) + ' 月 ' + when.getDate() + ' 日 '
      + pad(when.getHours()) + ':' + pad(when.getMinutes());
  }

  function describeFailure(error) {
    if (error && error.name === 'AbortError') {
      return {
        title: '检索超时。',
        detail: 'OpenAlex 在 ' + (TIMEOUT_MS / 1000) + ' 秒内没有返回结果,请重试或换一个关键词。',
        extra: ''
      };
    }
    if (error && error.keyProblem) {
      return {
        title: 'OpenAlex 拒绝了这次检索(401)。',
        detail: '站点服务端配置的 OpenAlex API key 无效或尚未激活,所有用户共用这个 key。',
        extra: '请联系站长在站点设置里更新 OPENALEX_API_KEY(免费 key 需先点激活邮件里的链接才生效)。'
      };
    }
    if (error && error.quota) {
      // 等待超过 10 分钟就不可能是瞬时限流,一定是当日额度用完了
      var longWait = error.waitSec > 600;
      var when = longWait ? quotaResetText(error.resetAt) : '';
      if (longWait) {
        return {
          title: '今日额度已用完,请明天再试。',
          detail: '站点共用 key 的每日额度今天已经用完,所有用户都受影响;额度在 '
            + (when ? when + '(本地时间,UTC 0 点重置)' : 'UTC 0 点') + ' 重置。',
          extra: '明天额度重置后即可继续检索。'
        };
      }
      return {
        title: 'OpenAlex 暂时限流了(429)。',
        detail: '这一批请求发得太快,OpenAlex 要求再等 ' + (error.waitSec || 1) + ' 秒。',
        extra: '稍等一会儿再点「开始检索」即可。'
      };
    }
    if (error && error.shown) {
      return { title: error.message, detail: '可尝试更换关键词,或稍后重新检索。', extra: '' };
    }
    return {
      title: '检索失败,请稍后重试。',
      detail: '请检查网络连接后重试;持续失败可能是浏览器无法访问 OpenAlex 接口。',
      extra: ''
    };
  }

  function abortRoutes() {
    ROUTE_KEYS.forEach(function (key) {
      routes[key].controllers.forEach(function (controllerRef) { controllerRef.abort(); });
      routes[key].controllers = [];
    });
    inFlight = 0;
  }

  function routeHasResults(route) {
    return route.state === 'ok' && poolFor(route).length > 0;
  }

  /* 两路都定下来后默认停在有结果的那一路,两边都有时留在英文路;
     用户自己点过标签页就不再改动他的选择。 */
  function settleDefaultRoute() {
    if (!dualMode || userPickedRoute) return false;
    if (routeBusy(routes.en) || routeBusy(routes.zh)) return false;
    var next = routeHasResults(routes.en) ? 'en' : (routeHasResults(routes.zh) ? 'zh' : null);
    if (!next || next === activeRoute) return false;
    activeRoute = next;
    return true;
  }

  /* 一路定下来之后:刷新状态与当前标签页,并把两路各自该精筛的论文发出去。
     英文路到达会改变中文路的去重结果,所以中文路要等英文路定下来才精筛。 */
  function afterRouteSettled(route) {
    var switched = settleDefaultRoute();
    // 先排队(可能把排序切到 AI 相关度),再按缓存卡片画列表,占位与顺序一次到位
    ROUTE_KEYS.forEach(function (key) { screenRoute(routes[key]); });
    if (switched || route.key === activeRoute || (route.key === 'en' && activeRoute === 'zh')) renderActive();
    else syncTabs();
    syncStatus();
    maybeCollapseExamples();
  }

  /* 两路各自独立请求 OpenAlex:一路失败或无结果只写自己的 state,另一路照常展示。 */
  /* 一路发三次并行请求:主检索、综述、近 2 年。三路各自记录成败,
     主检索一定下来就先画列表,额外两路回来后只补充候选池,不阻塞列表。 */
  function launchRoute(route, token) {
    route.state = 'loading';
    // 原文预览只取主检索一路,让首结果尽快出现;综述/最新两路补充候选留到解析完成后的正式检索再取
    var kinds = speculativeActive ? ['main'] : SET_KEYS;
    kinds.forEach(function (kind) { fetchSet(route, kind, token); });
  }

  function fetchSet(route, kind, token) {
    var set = route[kind];
    set.url = buildUrl(route.query, kind);
    set.state = 'loading';
    var controllerRef = new AbortController();
    route.controllers.push(controllerRef);
    var timer = setTimeout(function () { controllerRef.abort(); }, TIMEOUT_MS);
    inFlight++;

    openAlexFetch(set.url, controllerRef.signal)
      .then(function (res) {
        if (!res.ok) {
          /* 429 有两种:瞬时限流和当日免费额度用尽。OpenAlex 用 Retry-After 秒数区分,
             额度用尽时是几万秒,必须把重置时间说清楚,否则用户会一直重试。 */
          if (res.status === 429) {
            var waitSec = Number(res.headers.get('Retry-After'));
            var quotaError = new Error('quota');
            quotaError.quota = true;
            quotaError.waitSec = isFinite(waitSec) && waitSec > 0 ? waitSec : 0;
            quotaError.resetAt = quotaError.waitSec ? Date.now() + quotaError.waitSec * 1000 : 0;
            quotaError.shown = true;
            throw quotaError;
          }
          var reason;
          if (res.status === 401 || res.status === 403) {
            var keyError = new Error('key');
            keyError.keyProblem = true;
            keyError.shown = true;
            throw keyError;
          }
          if (res.status === 400) reason = '检索请求未被 OpenAlex 接受(400),请尝试更换或简化关键词。';
          else if (res.status >= 500) reason = 'OpenAlex 服务暂时不可用(' + res.status + '),请稍后重试。';
          else reason = 'OpenAlex 返回了异常状态(' + res.status + '),请稍后重试。';
          var err = new Error(reason);
          err.shown = true;
          throw err;
        }
        return res.json();
      })
      .then(function (data) {
        if (token !== requestToken) return;
        if (!data || !Array.isArray(data.results)) {
          var bad = new Error('OpenAlex 返回的数据格式无法解析,请稍后重试。');
          bad.shown = true;
          throw bad;
        }
        set.list = data.results;
        set.count = data.meta && isFinite(data.meta.count) ? data.meta.count : data.results.length;
        set.state = data.results.length ? 'ok' : 'empty';
        onSetSettled(route, kind);
      })
      .catch(function (error) {
        if (token !== requestToken) return;
        set.state = 'error';
        set.failure = describeFailure(error);
        onSetSettled(route, kind);
      })
      .then(function () {
        clearTimeout(timer);
        var at = route.controllers.indexOf(controllerRef);
        if (at >= 0) route.controllers.splice(at, 1);
        if (token !== requestToken) return;
        inFlight = Math.max(0, inFlight - 1);
        if (!inFlight) button.disabled = false;
      });
  }

  /* 主检索决定这一路的整体状态;额外两路只补充候选池,回来时重画并补精筛。 */
  function onSetSettled(route, kind) {
    mergeRoute(route);
    if (kind === 'main') {
      if (route.main.state === 'error') {
        route.state = 'error';
        route.failure = route.main.failure;
      } else {
        resetFilterVisible(route);
        route.state = route.main.list && route.main.list.length ? 'ok' : 'empty';
      }
      afterRouteSettled(route);
      return;
    }
    if (route.state !== 'ok') return;   // 主检索还没定下来时,等它一起画
    ROUTE_KEYS.forEach(function (key) { screenRoute(routes[key]); });
    if (route.key === activeRoute || (route.key === 'en' && activeRoute === 'zh')) renderActive();
    else syncTabs();
  }

  /* 两路都从「选定含义」出发:英文路永远用勾选中的英文词,中文路用勾选中的中文词。
     到这里不再碰大模型:概念解析在 startSearch 里已经完成,这里只负责发请求。 */
  function runSearch(note) {
    var raw = cleanTerm(lastQuery || input.value);
    dualMode = dualToggle.checked;
    var terms = routeTerms();
    var enQuery = terms.en.length ? joinTerms(terms.en) : '';
    var zhQuery = terms.zh.length ? joinTerms(terms.zh) : '';
    if (!raw && !enQuery && !zhQuery) {
      setStatus([{ strong: true, text: '请先输入关键词' }]);
      notice('请输入检索关键词', '在上方输入框中填写中文或英文关键词、一句话描述,然后点击「开始检索」。', '', false);
      input.focus();
      return;
    }

    abortRoutes();
    stopScreening();
    resetTrendPanel();
    resetCluePanel();
    var token = ++requestToken;
    searched = true;
    userPickedRoute = false;
    lastNote = note || null;
    var sense = currentSense();
    /* 精筛的对象是选定含义,不是原始输入:把含义描述一起发过去,
       明显属于其他含义的论文由后端提示词直接判 0 分。 */
    screenTopic = (sense
      ? '用户想找的是' + sense.label + ';原始输入:' + raw + ';检索词:' + terms.en.concat(terms.zh).join(' / ')
      : '原始输入:' + raw + (senseMode === 'speculative' ? '(正在解析含义,先按原文理解)' : '(含义解析失败,按原文理解)')).slice(0, SCREEN_TOPIC_CHARS);
    screenTerms = terms.en.concat(terms.zh);
    routes = { en: makeRoute('en'), zh: makeRoute('zh') };
    routes.en.query = enQuery;
    routes.en.label = terms.en.join(' / ');
    routes.zh.query = zhQuery;
    routes.zh.label = terms.zh.join(' / ');
    // 落在有内容的那一路:只有中文词时不要让用户先看到一个空标签页。
    activeRoute = dualMode && !enQuery && zhQuery ? 'zh' : 'en';

    // 新一轮检索回到精简视图:标签区收起成一行摘要,补充词也重新折叠
    chipsExpanded = false;
    extraOpen = { en: false, zh: false };
    renderChips();
    button.disabled = true;
    if (enQuery) launchRoute(routes.en, token);
    else routes.en.state = 'no_terms';
    if (dualMode) {
      if (zhQuery) launchRoute(routes.zh, token);
      else routes.zh.state = 'no_terms';
    }
    renderActive();
    syncStatus();
    renderRequestUrls();
    /* 两路都没发请求(勾选清空了)时没有 fetch 的 finally 来解禁,这里立刻恢复按钮,
       否则「开始检索」会永久停在 disabled。 */
    if (!inFlight) button.disabled = false;
  }

  /* 检索词默认合并成一行摘要:英文一路、中文一路,右侧「调整」展开标签区 */
  function paintQuerySummary() {
    summaryLine.className = 'summary-line';
    clearNode(summaryLine);
    var sense = currentSense();
    var showChoose = senseMode === 'choose';
    querySummary.hidden = showChoose || !(sense || searched);
    if (querySummary.hidden) return;

    var label = function (chips, fallback) {
      if (chips) return chips.filter(function (chip) { return chip.on; })
                             .map(function (chip) { return chip.q; }).join('、');
      return fallback || '';
    };
    var joined = function (text) { return String(text || '').replace(/ \/ /g, '、'); };
    var enText = label(sense ? sense.en : null, searched ? joined(routes.en.label) : '');
    var zhText = dualMode ? label(sense ? sense.zh : null, searched ? joined(routes.zh.label) : '') : '';
    var rows = [
      { name: '英文:', terms: enText, off: sense ? '没勾选英文检索词' : '没有可用检索词' },
      { name: '中文:', terms: zhText,
        off: !dualMode ? '未开启' : sense ? '没勾选中文检索词' : '本次不检索中文路' }
    ];
    rows.forEach(function (row, index) {
      var part = add(summaryLine, 'span', 'summary-part');
      if (index) add(part, 'span', 'summary-sep', '｜');
      add(part, 'span', 'summary-name', row.name);
      add(part, 'span', row.terms ? 'summary-terms' : 'summary-off', row.terms || row.off);
    });
  }

  /* ---------- 概念解析:点「开始检索」的第一跳 ---------- */

  function resolveReasonText(status, code) {
    if (code === 'empty_input' || code === 'input_too_long' || code === 'invalid_request') return '解析服务不接受这次输入';
    if (code === 'model_output_invalid') return '大模型返回的内容不是约定的含义 JSON';
    if (code === 'service_not_configured') return '解析服务尚未配置完成';
    if (code === 'ai_quota_exhausted') return '今日额度已用完,请明天再试';
    if (code === 'llm_not_configured') return '站点还没有配置 AI 服务';
    if (code === 'llm_unauthorized') return '站点配置的 AI key 无效或已过期';
    if (code === 'llm_model_not_found') return '站点配置的 AI 模型名不存在';
    if (code === 'llm_request_failed') return 'AI 服务返回了错误';
    if (code === 'llm_empty_answer') return 'AI 服务返回了空内容';
    if (code === 'ai_timeout' || status === 504) return '大模型未在限定时间内返回';
    if (status === 429) return '解析请求过于频繁';
    if (status === 401 || status === 403) return '解析服务拒绝了本次请求';
    if (status >= 500) return '解析服务暂时不可用';
    return '解析服务返回了无法处理的结果';
  }

  /* 会话历史只用来帮模型判断含义:同一片会话里同一个词通常延续同一个意思 */
  function rememberSearch(text) {
    var value = cleanTerm(text);
    if (!value) return;
    var at = searchHistory.indexOf(value);
    if (at >= 0) searchHistory.splice(at, 1);
    searchHistory.push(value);
    if (searchHistory.length > HISTORY_MAX) searchHistory.shift();
  }

  /* 解析失败不挡检索:丢掉含义与勾选,直接用原文跑英文路;原文是中文时中文路也用原文 */
  function fallbackSearch(reason, token) {
    // 解析失败分支携带 token:若这次失败来自已被取代的旧请求,不再改写界面
    if (token !== undefined && token !== resolveToken) return;
    setResolveBusy(false);
    senses = [];
    senseIndex = 0;
    senseMode = 'fallback';
    pickerOpen = false;
    rememberSearch(lastQuery);
    renderSenseUi();   // 含义行与芯片区要立刻从上一次的结果换成「按原文检索」的状态
    runSearch([{ strong: true, text: FALLBACK_TEXT }, { text: '原因:' + reason + '。' }]);
  }

  /* 解析迟迟不回来:宽限期一过就先按原文跑检索,让用户秒级看到结果;
     解析仍在后台继续,成功后 applySenses 会自动换成更准确的检索词。预览阶段不做 AI 精筛。 */
  function runSpeculative(token) {
    if (token !== resolveToken || speculativeActive) return;
    speculativeActive = true;
    senses = [];
    senseIndex = 0;
    senseMode = 'speculative';
    pickerOpen = false;
    rememberSearch(lastQuery);
    renderSenseUi();
    runSearch([{ text: '正在精确解析检索词,先按原文展示结果;解析完成后会自动换成更准确的检索词。' }]);
  }

  /* 预览已展示结果后解析才失败:不再重复请求 OpenAlex,直接把含义行切到降级状态,
     并对已有的原文结果补做精筛,与正常降级检索的最终状态一致。 */
  function finishSpeculativeFallback(reason, token) {
    if (token !== resolveToken) return;
    speculativeActive = false;
    senseMode = 'fallback';
    pickerOpen = false;
    rememberSearch(lastQuery);
    renderSenseUi();
    setStatus([{ strong: true, text: FALLBACK_TEXT }, { text: '原因:' + reason + '。' }]);
    var raw = cleanTerm(lastQuery || input.value);
    screenTopic = ('原始输入:' + raw + '(含义解析失败,按原文理解)').slice(0, SCREEN_TOPIC_CHARS);
    ROUTE_KEYS.forEach(function (key) { screenRoute(routes[key]); });
    syncScreenUi();
  }

  /* 解析可能持续几十秒,给出可见的等待秒数。秒数只改一个文本节点,
     状态行不整块重建,解析期间页面其他地方一个节点都不动。 */
  function paintResolveStatus(startedAt) {
    statusSig = null;
    setStatus([{ text: '正在用大模型解析「' }, { strong: true, text: lastQuery },
               { text: '」的含义…' }]);
    resolveSeconds = add(statusLine, 'span', 'resolve-seconds', resolveWaitText(startedAt));
  }

  function resolveWaitText(startedAt) {
    return '已等待 ' + Math.max(1, Math.round((Date.now() - startedAt) / 1000)) + ' 秒';
  }

  function setResolveBusy(busy) {
    if (resolveTicker) { clearTimeout(resolveTicker); resolveTicker = null; }
    resolveSeconds = null;
    if (!busy) return;
    var startedAt = Date.now();
    var gen = ++resolveGen;
    paintResolveStatus(startedAt);
    var tick = function () {
      // 解析被新的请求取代后,旧计时器不能再往状态行写「已等待 N 秒」
      if (gen !== resolveGen || !resolveSeconds || !statusLine.contains(resolveSeconds)) { resolveTicker = null; return; }
      setText(resolveSeconds, resolveWaitText(startedAt));
      resolveTicker = setTimeout(tick, 1000);
    };
    resolveTicker = setTimeout(tick, 1000);
  }

  /* 解析期间检索词区域原位换成骨架:盒子一直在,只换里面的内容,
     解析完成后由 renderSenseUi 原位替换,不整块消失再出现,也不清空结果列表。 */
  function showResolveSkeleton() {
    senseBox.hidden = false;
    sensePicker.hidden = true;
    pickerOpen = false;
    senseLine.className = 'sense-line is-busy';
    clearNode(senseLine);
    add(senseLine, 'span', 'busy-pulse');
    add(senseLine, 'span', null, 'AI 正在理解检索词…');
    querySummary.hidden = false;
    summaryLine.className = 'summary-line is-busy';
    clearNode(summaryLine);
    add(summaryLine, 'span', 'skel-bar w40');
    add(summaryLine, 'span', 'skel-bar w30');
    adjustButton.disabled = true;
  }

  /* meaning 事件先到、宽限期还没过时:原位把骨架的含义行换成「已按…理解(确认中)」,
     不动 senses(此时仍是上一次的结果),也不发起检索,等 terms 到了再精化。 */
  function paintProvisionalBanner() {
    senseBox.hidden = false;
    sensePicker.hidden = true;
    pickerOpen = false;
    senseLine.className = 'sense-line is-busy';
    clearNode(senseLine);
    add(senseLine, 'span', 'busy-pulse');
    add(senseLine, 'span', null, '已按「' + provisionalLabel + '」理解,正在确认检索词…');
  }

  function termSignature(sense) {
    var en = (sense.en || []).map(function (chip) { return chip.q; }).join('|');
    var zh = (sense.zh || []).map(function (chip) { return chip.q; }).join('|');
    return en + '#' + zh;
  }

  /* done 失败但 terms 已提前检索:保留首含义的结果,不再推翻成原文降级。 */
  function finalizeProvisional(token) {
    if (token !== resolveToken) return;
    speculativeActive = false;
    setResolveBusy(false);
    senseMode = 'auto';
    pickerOpen = false;
    renderSenseUi();
    syncStatus();
  }

  function resolveStreamFail(code, token) {
    if (token !== resolveToken) return;
    if (refinedFired) { finalizeProvisional(token); return; }
    var reason = resolveReasonText(200, code);
    if (speculativeActive) finishSpeculativeFallback(reason, token);
    else fallbackSearch(reason, token);
  }

  /* 流式事件逐个落地:meaning→横幅,terms→提前精炼检索,suggest→推荐方向,done→完整含义+缓存。
     每个事件都带 token 守卫,旧请求的迟到事件不会改写新一轮界面。 */
  function handleResolveEvent(name, payload, token, cacheKey, text) {
    if (token !== resolveToken) return;
    if (name === 'meaning') {
      provisionalLabel = cleanTerm(payload.label);
      provisionalProbability = Number(payload.probability) || 0;
      if (speculativeActive) renderSenseLine();
      else paintProvisionalBanner();
      return;
    }
    if (name === 'terms') {
      var en = readChips(payload.en);
      if (!en.length) return;
      if (specTimer) { clearTimeout(specTimer); specTimer = null; }
      senses = [{
        label: provisionalLabel || cleanTerm(lastQuery),
        probability: provisionalProbability || 1,
        en: en,
        zh: readChips(payload.zh),
        related: []
      }];
      senseIndex = 0;
      senseMode = 'auto';
      pickerOpen = false;
      speculativeActive = false;
      renderSenseUi();
      refinedFired = true;
      refinedSig = termSignature(senses[0]);
      runSearch(null);
      return;
    }
    if (name === 'suggest') {
      if (senses.length && senseMode !== 'choose') {
        senses[senseIndex].related = readRelated(payload.related);
        renderRelated();
      }
      return;
    }
    if (name === 'done') {
      if (specTimer) { clearTimeout(specTimer); specTimer = null; }
      var list = readSenses(payload);
      if (!list) { resolveStreamFail('model_output_invalid', token); return; }
      speculativeActive = false;
      rememberSearch(text);
      writeResolveCache(cacheKey, payload.senses);
      applySenses(list, token);
      return;
    }
    if (name === 'error') {
      if (specTimer) { clearTimeout(specTimer); specTimer = null; }
      resolveStreamFail(payload && payload.error, token);
    }
  }

  /* 与 readScreenStream 同款 SSE 读取:按 event 名把整帧 JSON 交给 onEvent,ping/心跳跳过。 */
  function readResolveStream(body, onEvent) {
    var reader = body.getReader();
    var decoder = new TextDecoder();
    var buffer = '';
    function handle(frame) {
      var name = '';
      var data = '';
      frame.split('\n').forEach(function (line) {
        if (!line || line.charAt(0) === ':') return;
        var colon = line.indexOf(':');
        var field = colon < 0 ? line : line.slice(0, colon);
        var value = colon < 0 ? '' : line.slice(colon + 1);
        if (value.charAt(0) === ' ') value = value.slice(1);
        if (field === 'event') name = value;
        else if (field === 'data') data += (data ? '\n' : '') + value;
      });
      if (!name || name === 'ping') return;
      var payload = null;
      try { payload = JSON.parse(data); } catch (err) { return; }
      onEvent(name, payload);
    }
    function read() {
      return reader.read().then(function (chunk) {
        if (chunk.done) { buffer += decoder.decode(); return; }
        buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r/g, '');
        var frames = buffer.split('\n\n');
        buffer = frames.pop();
        frames.forEach(handle);
        return read();
      });
    }
    return read();
  }

  /* 一次输入 → 一次概念解析 → 按概率决定直接检索还是先选含义。
     只解析出一个含义时不弹任何东西,不给用户多加步骤。 */
  function startSearch() {
    var text = cleanTerm(input.value);
    if (!text) {
      setStatus([{ strong: true, text: '请先输入关键词' }]);
      notice('请输入检索关键词', '在上方输入框中写一句话、几个关键词或一个缩写,然后点击「开始检索」。', '', false);
      input.focus();
      return;
    }
    // 新一轮检索复位预览状态:旧宽限计时器作废,精筛恢复正常
    speculativeActive = false;
    if (specTimer) { clearTimeout(specTimer); specTimer = null; }
    provisionalLabel = '';
    provisionalProbability = 0;
    refinedFired = false;
    refinedSig = '';
    lastQuery = text;
    // 示例标签点击会先置 pendingExample;这里消费掉,手动检索/重新解析都为 false。
    exampleRun = pendingExample;
    pendingExample = false;
    exampleCollapsed = false;
    paintExamples();
    var extraNote = cleanTerm(noteInput.value);
    hideReparseBox();
    // 用户发起新检索时退出「搜搜看」组合视图,顶部提示随之消失
    viewingPair = null;
    syncClueViewing();
    if (resolveUnavailable) {
      fallbackSearch('解析服务当前未启用');
      return;
    }
    var key = text + '|' + fieldSelect.value;
    /* 输入和研究领域都没换、已经解析出含义、又没填补充说明,说明用户只是调了检索词的勾选;
       这时直接按现有含义检索,不再问一次模型——重新解析会把勾选状态覆盖回默认值。 */
    if (!extraNote && senses.length && key === resolveKey) {
      rememberSearch(text);
      if (senseMode === 'choose') senseMode = 'auto';   // 连着点「开始检索」就是同意按最可能的含义检索
      renderSenseLine();
      runSearch(null);
      return;
    }
    resolveKey = key;
    // 先作废旧解析再 abort:旧请求无论成功还是失败,都会因 token 不匹配被丢弃
    var token = ++resolveToken;
    if (resolveController) resolveController.abort();
    // 强制清掉上一次的失败横幅与等待计时,避免旧提示和新一次解析进度并存
    setResolveBusy(false);
    senseMode = 'auto';   // 旧 fallback 状态复位;若这次仍失败,fallbackSearch 会重新置为 fallback
    var cacheKey = resolveCacheKey(text, fieldSelect.value, extraNote);
    // 常见词命中本地缓存:跳过网络往返直接落到含义界面,首结果秒级; ambiguous 仍会先让用户选含义。
    var cachedList = readResolveCache(cacheKey);
    if (cachedList) {
      pauseScreening();
      releasePendingSlots();
      rememberSearch(text);
      applySenses(cachedList, token);
      return;
    }
    // 等解析的这段时间里页面保持原样:停掉上一轮精筛,结果列表不清空,检索词区域原位显示骨架
    pauseScreening();
    releasePendingSlots();
    showResolveSkeleton();
    var controllerRef = new AbortController();
    resolveController = controllerRef;
    var timer = setTimeout(function () { controllerRef.abort(); }, RESOLVE_TIMEOUT_MS);
    button.disabled = true;
    setResolveBusy(true);
    // 宽限期一过解析还没回来,就先按原文展示结果,把首结果时间压到秒级;解析成功后自动精化
    specTimer = setTimeout(function () {
      specTimer = null;
      if (token === resolveToken) runSpeculative(token);
    }, SPEC_GRACE_MS);

    fetch(RESOLVE_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' },
      body: JSON.stringify({
        text: text.slice(0, 300),
        field: fieldSelect.value,
        history: searchHistory.filter(function (item) { return item !== text; }),
        note: extraNote,
        ex: exampleRun ? 1 : 0
      }),
      signal: controllerRef.signal
    })
      .then(function (res) {
        var type = res.headers.get('content-type') || '';
        // 流式响应:逐个事件落地(meaning/terms/suggest/done/error),不再等整段 JSON
        if (res.ok && type.indexOf('text/event-stream') >= 0 && res.body) {
          return readResolveStream(res.body, function (name, payload) {
            handleResolveEvent(name, payload, token, cacheKey, text);
          }).then(function () { return { streamed: true }; });
        }
        // 非流式(Cloud Agents 路径或网关错误):按旧 json 契约处理
        return res.json()
          .catch(function () { return { ok: false, error: 'invalid_response' }; })
          .then(function (payload) { return { streamed: false, status: res.status, payload: payload }; });
      })
      .then(function (out) {
        if (token !== resolveToken) return;
        if (out.streamed) return;   // 流式事件已在 handleResolveEvent 内逐个落地
        if (specTimer) { clearTimeout(specTimer); specTimer = null; }
        var list = readSenses(out.payload);
        if (!list) {
          var reason = resolveReasonText(out.status, out.payload && out.payload.error);
          if (speculativeActive) finishSpeculativeFallback(reason, token);
          else fallbackSearch(reason, token);
          return;
        }
        speculativeActive = false;   // 解析成功:退出预览,按选定含义重新检索并正常精筛
        rememberSearch(text);
        writeResolveCache(cacheKey, out.payload.senses);
        applySenses(list, token);
      })
      .catch(function (error) {
        if (token !== resolveToken) return;
        if (specTimer) { clearTimeout(specTimer); specTimer = null; }
        var reason = error && error.name === 'AbortError'
          ? '解析请求在 ' + (RESOLVE_TIMEOUT_MS / 1000) + ' 秒内没有响应'
          : '浏览器无法连接解析服务';
        if (refinedFired) finalizeProvisional(token);
        else if (speculativeActive) finishSpeculativeFallback(reason, token);
        else fallbackSearch(reason, token);
      })
      .then(function () {
        clearTimeout(timer);
        if (token !== resolveToken) return;
        if (specTimer) { clearTimeout(specTimer); specTimer = null; }
        resolveController = null;
        setResolveBusy(false);
        // 已经发起检索时由 fetchSet 的在途计数负责恢复按钮,这里不能提前解禁
        if (!inFlight) button.disabled = false;
      });
  }

  /* 最高概率 ≥ 0.6 或只有一个含义:直接按它检索;否则先让用户选,不擅自检索 */
  function applySenses(list, token) {
    // 旧请求的成功结果也不能覆盖新一轮解析的界面
    if (token !== undefined && token !== resolveToken) return;
    setResolveBusy(false);
    senses = list;
    senseIndex = 0;
    pickerOpen = false;
    var top = list[0];
    if (list.length > 1 && top.probability < SENSE_AUTO_THRESHOLD) {
      senseMode = 'choose';
      renderSenseUi();
      // 流式已按首含义提前检索时,结果已在展示,提示改成「可点选其他含义」而不是「还没有开始检索」
      if (refinedFired) {
        notice('先确认要找哪个含义',
               '「' + lastQuery + '」最可能的含义是' + top.label + ',可能性 ' +
               Math.round(top.probability * 100) + '%。已先按这个含义展示结果。',
               '在上方点一个含义即可按它重新检索;也可以把输入框写得更具体,或先选好研究领域再检索。', false);
        setStatus([{ text: '解析出 ' }, { strong: true, text: list.length + ' 个含义' },
                   { text: ',已先按最可能的含义检索,可点选其他含义。' }]);
      } else {
        notice('先确认要找哪个含义',
               '「' + lastQuery + '」最可能的含义是' + top.label + ',但可能性只有 ' +
               Math.round(top.probability * 100) + '%,还没有开始检索。',
               '在上方点一个含义就开始检索;也可以把输入框写得更具体,或先选好研究领域再检索。', false);
        setStatus([{ text: '解析出 ' }, { strong: true, text: list.length + ' 个含义' },
                   { text: ',请先点选按哪个含义检索。' }]);
      }
      return;
    }
    senseMode = 'auto';
    renderSenseUi();
    // 流式已按相同检索词提前检索过,done 只是确认含义,不再重复请求 OpenAlex
    if (refinedFired && termSignature(top) === refinedSig) syncStatus();
    else runSearch(null);
  }

  function syncSortRadio() {
    var inputs = sortBar.querySelectorAll('input');
    for (var i = 0; i < inputs.length; i++) inputs[i].checked = inputs[i].value === currentSort;
  }

  /* 每个筛选各自的推荐排序;AI 相关度只在用户手动点选时才生效,分析期间不自动切过去。
     用户手动选过排序一律以他的选择为准。 */
  function recommendedSort(filter) {
    return FILTER_SORT[filter];
  }

  /* 排序只在已取回的候选池里本地重排,不重复请求 OpenAlex;作用范围是当前筛选。 */
  function applySort(sortKey) {
    if (!SORTS[sortKey]) sortKey = 'relevance';
    currentSort = sortKey;
    syncSortRadio();
  }

  function resort(sortKey) {
    applySort(sortKey);
    allowReorder = true;   // 用户手动点排序,这一次按新排序整体排到位
    if (!searched) {
      setStatus([{ text: '排序方式已切换为' }, { strong: true, text: SORTS[currentSort].label }, { text: ',输入关键词后生效。' }]);
      return;
    }
    if (!routes.en.merged && !routes.zh.merged) {
      runSearch(lastNote);
      return;
    }
    renderActive();
  }

  /* 加载更多按「高相关论文」计数:目标篇数加一页,再由 ensureFilled 往后补候选凑够,
     已画好的卡片按 id 复用,只在末尾追加,不重建整列表 */
  function loadMore() {
    var route = routes[activeRoute];
    var total = filterCount(route, currentFilter);
    if (!total) return;
    route.filterTarget[currentFilter] = Math.min(total, route.filterTarget[currentFilter] + PER_PAGE);
    renderActive();
  }

  function selectRoute(key) {
    if (!dualMode) return;
    userPickedRoute = true;   // 用户手动选过之后,不再自动切换标签页
    if (activeRoute === key) return;
    activeRoute = key;
    allowReorder = true;   // 标签页换了另一批论文,顺序直接按当前排序算
    renderActive();
  }

  /* ---------- AI relevance screening ---------- */

  /* 只停掉在途分析与缓冲区,旧结果和已拿到的结论原样留在页面上。
     新一轮概念解析期间用它,避免等待解析时旧列表还在重排重画。 */
  function pauseScreening() {
    screenToken++;
    for (var i = 0; i < screenControllers.length; i++) screenControllers[i].abort();
    screenControllers = [];
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    pendingKeys.clear();
    screenJobs = [];
    screenQueued = new Set();
    screenInFlight = [];
    screenActive = 0;
    screenFirstBatch = true;
  }

  /* 被中止、再也没机会拿到结论的卡片收起「分析中…」占位,不让它永远停在那里 */
  function releasePendingSlots() {
    var dropped = [];
    screenSent.forEach(function (key) {
      if (verdicts.has(key) || screenFailed.has(key)) return;
      dropped.push(key);
    });
    if (!dropped.length) return;
    dropped.forEach(function (key) { screenSent.delete(key); screened.delete(key); });
    keepScroll(function () {
      dropped.forEach(function (key) { syncCardSlot(key); });
      syncAiBar();
    });
  }

  function stopScreening() {
    pauseScreening();
    verdicts = new Map();
    screened = new Set();
    screenSent = new Set();
    screenCandidates = new Map();
    screenFailures = new Map();
    screenFailed = new Set();
    cardCache.forEach(function (node) {
      if (node.leaveTimer) { clearTimeout(node.leaveTimer); node.leaveTimer = null; }
    });
    cardCache = new Map();
    cardNodes = new Map();
    displayedKeys = [];
    allowReorder = false;
    showAll = false;
    hiddenCount = 0;
    lowCount = 0;
    aiStatusNodes = null;
    routeInfoSig = null;
    clearNode(aiStatus);
    setHidden(aiToggle, true);
    setHidden(aiBar, true);
  }

  /* 评估某一路当前展示的论文:已缓存、已排队或已在途的 id 跳过,只把新出现的排进队列。
     两个标签页共用 verdicts/screened,按论文 id 缓存,切标签页不会重复请求。 */
  /* 只负责排队,不动 DOM 也不改排序;调用方紧接着画列表,卡片上的占位一次画好 */
  function screenRoute(route) {
    if (speculativeActive) return;   // 原文预览阶段不做精筛,等解析完成后按选定含义再筛
    if (route.state !== 'ok') return;
    // 中文路要等英文路定下来才能去重,否则会把即将被去掉的论文白发一轮精筛。
    if (route.key === 'zh' && dualMode && routes.en.state === 'loading') return;
    var works = shownWorks(route);
    var added = 0;
    for (var i = 0; i < works.length; i++) {
      var work = works[i] || {};
      var key = workKey(work);
      if (!key || screened.has(key) || verdicts.has(key)) continue;
      var title = String(work.title || work.display_name || '').replace(/\s+/g, ' ').trim().slice(0, 500);
      var abstract = reconstructAbstract(work.abstract_inverted_index).replace(/\s+/g, ' ').trim().slice(0, SCREEN_ABSTRACT_CHARS);
      if (!title && !abstract) continue;
      var job = { id: key, title: title, abstract: abstract };
      screenCandidates.set(key, job);
      screenJobs.push(job);
      screenQueued.add(key);
      screened.add(key);
      screenSent.add(key);
      added++;
    }
    if (route.key === activeRoute) reorderScreenQueue();
    if (added) pumpScreen();
  }

  /* 换排序、切标签页或加载更多之后,把还没发出的论文按优先级重排:
     屏幕上正在看的先算,其余按当前展示名次(默认就是相关度名次)排队。 */
  function reorderScreenQueue() {
    if (!screenJobs.length) return;
    var order = new Map();
    shownWorks(routes[activeRoute]).forEach(function (work, index) {
      var key = workKey(work);
      if (key) order.set(key, index);
    });
    var visible = visibleKeys();
    function seenFirst(job) { return visible.has(job.id) ? 0 : 1; }
    function rankOf(job) { return order.has(job.id) ? order.get(job.id) : Number.MAX_SAFE_INTEGER; }
    screenJobs.sort(function (a, b) {
      return seenFirst(a) - seenFirst(b) || rankOf(a) - rankOf(b);
    });
  }

  /* 严格按列表从上到下取:第一批只取 3 篇让第一个结论尽快出现,之后每批 5 篇,
     最多 SCREEN_CONCURRENCY 批同时在途;哪一批先回来就先进缓冲区,到点按列表顺序回填。 */
  function pumpScreen() {
    if (speculativeActive) return;
    while (screenActive < SCREEN_CONCURRENCY && screenJobs.length) {
      var size = screenFirstBatch ? SCREEN_FIRST_BATCH : SCREEN_BATCH;
      screenFirstBatch = false;
      var batch = screenJobs.splice(0, size);
      batch.forEach(function (item) { screenQueued.delete(item.id); });
      screenActive++;
      sendScreenBatch(screenToken, batch);
    }
  }

  /* 自动重试用尽后由用户决定:只重发这一篇,不动其余卡片 */
  function retryScreen(id) {
    var job = screenCandidates.get(id);
    var prev = verdicts.get(id);
    if (!job || (prev && !prev.fallback)) return;
    verdicts.delete(id);   // 清掉关键词兜底结论,重新等 AI
    screenFailed.delete(id);
    screenFailures.delete(id);
    screened.add(id);
    screenQueued.add(id);
    screenJobs.unshift(job);
    pumpScreen();
    syncScreenUi();
  }

  function sendScreenBatch(token, batch) {
    var controllerRef = new AbortController();
    screenControllers.push(controllerRef);
    var flight = { ids: batch.map(function (item) { return item.id; }) };
    screenInFlight.push(flight);
    var timer = setTimeout(function () { controllerRef.abort(); }, SCREEN_TIMEOUT_MS);

    fetch(SCREEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' },
      body: JSON.stringify({ topic: screenTopic.slice(0, SCREEN_TOPIC_CHARS), works: batch, ex: exampleRun ? 1 : 0 }),
      signal: controllerRef.signal
    })
      .then(function (res) {
        var type = res.headers.get('content-type') || '';
        // 不是事件流(限流、参数被拒、网关不支持流式)就整批留给下面的补发路径
        if (!res.ok || type.indexOf('text/event-stream') < 0 || !res.body) return null;
        return readScreenStream(res.body, flight.ids, function (item) {
          if (token === screenToken) applyVerdict(item, batch);
        });
      })
      .catch(function () { /* 单批失败只影响这几张卡片,列表与其他批次照常 */ })
      .then(function () {
        clearTimeout(timer);
        if (token !== screenToken) return;
        var at = screenInFlight.indexOf(flight);
        if (at >= 0) screenInFlight.splice(at, 1);
        var controllerAt = screenControllers.indexOf(controllerRef);
        if (controllerAt >= 0) screenControllers.splice(controllerAt, 1);
        screenActive = Math.max(0, screenActive - 1);

        // 没拿到结论的 id 自动重试;超过次数就做关键词硬过滤兜底,并保留卡片上的「重试」按钮。
        var retry = [];
        batch.forEach(function (item) {
          var existing = verdicts.get(item.id);
          if (existing && !existing.fallback) return;
          var failures = (screenFailures.get(item.id) || 0) + 1;
          screenFailures.set(item.id, failures);
          screened.delete(item.id);
          if (failures > SCREEN_RETRIES) { screenFailed.add(item.id); applyFallback(item.id); }
          else retry.push(item);
        });
        if (retry.length) {
          retry.forEach(function (item) { screened.add(item.id); screenQueued.add(item.id); });
          screenJobs = retry.concat(screenJobs);
          // 退避后再补发,避免和其余批次一起再次撞上限流
          var maxFail = 1;
          retry.forEach(function (item) { maxFail = Math.max(maxFail, screenFailures.get(item.id) || 1); });
          var delay = Math.min(4000, 400 * Math.pow(2, maxFail - 1));
          setTimeout(function () { if (token === screenToken) pumpScreen(); }, delay);
        } else {
          pumpScreen();
        }
        syncScreenUi();
      });
  }

  /* 读本站 Function 的精筛事件流:verdict 帧一条一到就回调,不等整批。
     后端只用 \n 分行,所以这里按 \n\n 切帧即可,\r 一律先去掉。 */
  function readScreenStream(body, ids, onVerdict) {
    var allowed = new Set(ids);
    var reader = body.getReader();
    var decoder = new TextDecoder();
    var buffer = '';
    function handle(frame) {
      var name = '';
      var data = '';
      frame.split('\n').forEach(function (line) {
        if (!line || line.charAt(0) === ':') return;   // 心跳注释行直接跳过
        var colon = line.indexOf(':');
        var field = colon < 0 ? line : line.slice(0, colon);
        var value = colon < 0 ? '' : line.slice(colon + 1);
        if (value.charAt(0) === ' ') value = value.slice(1);
        if (field === 'event') name = value;
        else if (field === 'data') data += (data ? '\n' : '') + value;
      });
      // done/ping/error 只说明收尾:缺哪几篇由上面的补发路径按 id 判定
      if (name === 'error') {
        var fail = null;
        try { fail = JSON.parse(data); } catch (err) { fail = null; }
        if (fail && fail.error === 'ai_quota_exhausted') {
          setStatus([{ strong: true, text: '今日额度已用完,请明天再试' }]);
        }
        return;
      }
      if (name !== 'verdict') return;
      var item;
      try { item = JSON.parse(data); } catch (err) { return; }
      if (item && allowed.has(item.id)) onVerdict(item);
    }
    function read() {
      return reader.read().then(function (chunk) {
        if (chunk.done) { buffer += decoder.decode(); return; }
        buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r/g, '');
        var frames = buffer.split('\n\n');
        buffer = frames.pop();
        frames.forEach(handle);
        return read();
      });
    }
    return read();
  }

  /* 一条结论落地:先按 id 存进缓存与缓冲区,到点只改对应卡片的 AI 区域 */
  /* AI 精筛彻底失败时的确定性兜底:按检索词与标题/摘要的命中做硬过滤。
     保守口径——命中任一检索词就保留(2),完全不命中才判无关(0)收起,
     避免没有 AI 结论时把整页无关论文都堆给用户。结论标记 fallback,可被真实结论覆盖或手动重试。 */
  function fallbackRelevance(job) {
    if (!screenTerms.length) return 2;   // 没有检索词无从判断,先保留
    var title = String(job.title || '').toLowerCase();
    var abstract = String(job.abstract || '').toLowerCase();
    for (var i = 0; i < screenTerms.length; i++) {
      var term = String(screenTerms[i] || '').toLowerCase().trim();
      if (!term) continue;
      var hit;
      if (hasCjk(term)) {
        hit = title.indexOf(term) >= 0 || abstract.indexOf(term) >= 0;
      } else {
        // 词边界只加在词字符那一侧:c++、.net 这类以符号收尾的词也能命中,又不会把 art 误配进 start
        var escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        var lead = /^\w/.test(term) ? '\\b' : '';
        var tail = /\w$/.test(term) ? '\\b' : '';
        var re = new RegExp(lead + escaped + tail);
        hit = re.test(title) || re.test(abstract);
      }
      if (hit) return 2;
    }
    return 0;
  }

  function applyFallback(id) {
    var prev = verdicts.get(id);
    if (prev && !prev.fallback) return;   // 已有真实结论,不覆盖
    var job = screenCandidates.get(id);
    if (!job) return;
    verdicts.set(id, {
      relevance: fallbackRelevance(job),
      titleOnly: !job.abstract,
      reason: '',
      summary: '',
      fallback: true
    });
    pendingKeys.add(id);
    requestFlush();
  }

  function applyVerdict(item, batch) {
    var key = typeof item.id === 'string' ? item.id : '';
    var prev = verdicts.get(key);
    if (!/^W\d{1,16}$/.test(key) || !screened.has(key) || (prev && !prev.fallback)) return;
    var score = Math.round(Number(item.relevance));
    if (!isFinite(score) || score < 0 || score > 3) return;
    var sent = null;
    for (var i = 0; i < batch.length; i++) {
      if (batch[i].id === key) { sent = batch[i]; break; }
    }
    verdicts.set(key, {
      relevance: score,
      // 「仅依据标题」以本页实际发出的摘要为准,不靠模型自述
      titleOnly: !!sent && !sent.abstract,
      reason: typeof item.reason_zh === 'string' ? item.reason_zh.slice(0, REASON_CHARS) : '',
      summary: typeof item.summary_zh === 'string' ? item.summary_zh.slice(0, SUMMARY_CHARS) : ''
    });
    screenFailed.delete(key);
    pendingKeys.add(key);
    requestFlush();
  }

  /* 结论一条条到,先攒在缓冲区里,最多每 VERDICT_FLUSH_MS 统一写一次 */
  function requestFlush() {
    if (flushTimer) return;
    var token = screenToken;
    flushTimer = setTimeout(function () {
      flushTimer = null;
      if (token !== screenToken) { pendingKeys.clear(); return; }
      flushVerdicts();
    }, VERDICT_FLUSH_MS);
  }

  function flushVerdicts() {
    var keys = [];
    pendingKeys.forEach(function (key) { keys.push(key); });
    pendingKeys.clear();
    if (!keys.length) return;
    // 同一批里先到的结论不插队:按列表从上到下的顺序依次回填
    var rank = new Map();
    displayedKeys.forEach(function (key, index) { rank.set(key, index); });
    function rankOf(key) { return rank.has(key) ? rank.get(key) : Number.MAX_SAFE_INTEGER; }
    keys.sort(function (a, b) { return rankOf(a) - rankOf(b); });
    keepScroll(function () {
      // 只动这几张卡片的 AI 区域,列表顺序、筛选条、检索词区域一概不碰
      keys.forEach(function (key) { syncCardSlot(key); });
      syncCardVisibility();
      syncAiBar();
      refreshListMeta(routes[activeRoute]);
    });
    fillAfterHide(routes[activeRoute]);
  }

  /* 批次收尾、重试之后走这里:同样只改有变化的卡片,顺序不动 */
  function syncScreenUi() {
    keepScroll(function () {
      paintVerdicts();
      refreshListMeta(routes[activeRoute]);
    });
    fillAfterHide(routes[activeRoute]);
  }

  /* AI 条只描述当前标签页。两路共用 id 缓存,一批可能由另一路发出,
     所以按卡片 id 统计已完成、还在等、已失败,而不是按路统计。 */
  function screenProgress() {
    var attempted = false;
    var done = 0;
    var waiting = 0;
    var failed = 0;
    cardNodes.forEach(function (node, key) {
      if (screenSent.has(key)) attempted = true;
      var verdict = verdicts.get(key);
      if (verdict && !verdict.fallback) { done++; return; }
      if (screenFailed.has(key) || (verdict && verdict.fallback)) { failed++; return; }
      if (screenQueued.has(key)) { waiting++; return; }
      for (var i = 0; i < screenInFlight.length; i++) {
        if (screenInFlight[i].ids.indexOf(key) >= 0) { waiting++; return; }
      }
    });
    return { attempted: attempted, done: done, waiting: waiting, failed: failed, total: cardNodes.size };
  }

  /* AI 区域该显示什么:结论 / 失败重试 / 分析中一行 / 排队中小标签 / 空。
     状态字符串没变就一个节点都不动,这是「只局部更新对应卡片」的关键。 */
  function slotState(key) {
    var verdict = verdicts.get(key);
    if (verdict) {
      return (verdict.fallback ? 'fb' : 'v') + verdict.relevance + '|' + (verdict.titleOnly ? 1 : 0) +
             '|' + verdict.summary + '|' + verdict.reason;
    }
    if (screenFailed.has(key)) return 'failed';
    for (var i = 0; i < screenInFlight.length; i++) {
      if (screenInFlight[i].ids.indexOf(key) >= 0) return 'running';
    }
    if (screenQueued.has(key)) return 'queued';
    return 'empty';
  }

  function syncCardSlot(key) {
    var node = cardNodes.get(key);
    if (!node) return;   // 这一篇不在当前页;结论已按 id 缓存,轮到它显示时直接补上
    var state = slotState(key);
    if (node.state === state) return;
    node.state = state;
    clearNode(node.slot);
    var verdict = verdicts.get(key);
    if (verdict) {
      if (verdict.fallback) {
        var fb = add(node.slot, 'div', 'verdict verdict-fallback verdict-' + verdict.relevance);
        var fbHead = add(fb, 'p', 'verdict-head');
        add(fbHead, 'span', 'verdict-tag', verdict.relevance <= LOW_RELEVANCE_MAX ? '关键词初筛·无关' : '关键词初筛·保留');
        add(fbHead, 'span', 'verdict-mark', 'AI 未成功·按检索词兜底');
        var fbRetry = add(fb, 'button', 'btn-ghost verdict-retry', '重试 AI');
        fbRetry.type = 'button';
        fbRetry.addEventListener('click', function () { retryScreen(key); });
        return;
      }
      var box = add(node.slot, 'div', 'verdict verdict-' + verdict.relevance);
      var head = add(box, 'p', 'verdict-head');
      add(head, 'span', 'verdict-tag', RELEVANCE_LABEL[verdict.relevance]);
      add(head, 'span', 'verdict-mark', verdict.titleOnly ? 'AI 生成·仅依据标题' : 'AI 生成·基于摘要');
      // 空的项直接不渲染,框里不留空位
      if (verdict.summary) add(box, 'p', 'verdict-summary', verdict.summary);
      if (verdict.reason) add(box, 'p', 'verdict-reason', '判断依据:' + verdict.reason);
      return;
    }
    if (state === 'failed') {
      var failedBox = add(node.slot, 'div', 'verdict-failed');
      add(failedBox, 'p', null, 'AI 分析未成功,已自动重试 ' + SCREEN_RETRIES + ' 次仍没有拿到结论。');
      var retry = add(failedBox, 'button', 'btn-ghost verdict-retry', '重试');
      retry.type = 'button';
      retry.addEventListener('click', function () { retryScreen(key); });
      return;
    }
    // 分析中只占一行,排队中只有一个小标签,都不预留大块空白
    if (state === 'running') {
      var run = add(node.slot, 'p', 'verdict-run');
      add(run, 'span', 'busy-pulse');
      add(run, 'span', null, 'AI 分析中…');
      return;
    }
    if (state === 'queued') add(node.slot, 'span', 'verdict-queue', '排队中');
  }

  function paintVerdicts() {
    cardNodes.forEach(function (node, key) {
      if (!pendingKeys.has(key)) syncCardSlot(key);   // 缓冲区里的结论等统一到点再写
    });
    syncCardVisibility();
    syncAiBar();
  }

  /* 低相关(relevance 0/1)分析完直接淡出隐藏,不再先灰显;点顶部「已隐藏 N 篇」才灰显展开。
     卡片仍留在 DOM 里,进度口径不变;切回缓存卡片时不重播淡出动画。 */
  function cardClass(node, low) {
    return 'result-item' + (node.gone ? ' is-hidden' : '') +
           (node.leaving ? ' is-leaving' : '') + (low && showAll ? ' is-low' : '');
  }

  function startLeave(node) {
    if (node.leaving || node.gone) return;
    node.leaving = true;
    node.leaveTimer = setTimeout(function () { finishLeave(node); }, reduceMotion ? 0 : LEAVE_MS);
  }

  function stopLeave(node) {
    if (node.leaveTimer) { clearTimeout(node.leaveTimer); node.leaveTimer = null; }
    node.leaving = false;
    node.gone = false;
  }

  /* 真正收起来的那一刻才补滚动位置:被收掉的卡片在视口上方时,下面的内容不能往上窜 */
  function finishLeave(node) {
    node.leaveTimer = null;
    node.leaving = false;
    if (!node.lowHidden) return;   // 淡出期间用户点了展开,这一篇就不收了
    node.gone = true;
    keepScroll(function () {
      setClass(node.li, 'result-item is-hidden');
      setAttr(node.li, 'aria-hidden', 'true');
      syncAiBar();
      refreshListMeta(routes[activeRoute]);
    });
    fillAfterHide(routes[activeRoute]);
  }

  function syncCardVisibility() {
    var hidden = 0;
    var low = 0;
    cardNodes.forEach(function (node, key) {
      var verdict = verdicts.get(key);
      var isLow = !!verdict && verdict.relevance <= LOW_RELEVANCE_MAX;
      if (isLow) low++;
      var want = isLow && !showAll;
      if (want && !node.lowHidden) { node.lowHidden = true; startLeave(node); }
      else if (!want && node.lowHidden) { node.lowHidden = false; stopLeave(node); }
      if (node.lowHidden) hidden++;
      setClass(node.li, cardClass(node, isLow));
      if (node.gone) setAttr(node.li, 'aria-hidden', 'true');
      else if (node.li.hasAttribute('aria-hidden')) node.li.removeAttribute('aria-hidden');
    });
    hiddenCount = hidden;
    lowCount = low;
  }

  /* AI 条的节点只建一次,之后只改文字:分析期间这块不再整块重绘 */
  function syncAiBar(progress) {
    progress = progress || screenProgress();
    if (!progress.attempted) { setHidden(aiBar, true); return; }
    setHidden(aiBar, false);
    if (!aiStatusNodes) {
      clearNode(aiStatus);
      aiStatusNodes = {
        main: add(aiStatus, 'span', 'ai-main'),
        note: add(aiStatus, 'span'),
        dot: add(aiStatus, 'span', null, '。')
      };
    }
    var main;
    var note;
    var strong = false;
    if (progress.waiting) {
      main = 'AI 分析中 ' + progress.done + '/' + progress.total;
      note = '(从上到下依次回填)';
    } else if (!progress.done) {
      main = 'AI 精筛暂时不可用';
      note = ',下面是原始检索结果' + (progress.failed ? ',可在卡片上点「重试」' : '');
      strong = true;
    } else {
      main = 'AI 分析 ' + progress.done + '/' + progress.total + ' 篇';
      note = progress.failed ? ',' + progress.failed + ' 篇未成功,可在卡片上点「重试」' : '';
    }
    setText(aiStatusNodes.main, main);
    setClass(aiStatusNodes.main, strong ? 'ai-main is-strong' : 'ai-main');
    setText(aiStatusNodes.note, note);
    var toggle = !!lowCount;
    setHidden(aiToggle, !toggle);
    if (toggle) {
      setText(aiToggle, showAll ? '已展开 ' + lowCount + ' 篇低相关论文,点击收起'
        : '已隐藏 ' + lowCount + ' 篇低相关论文,点击展开');
      setAttr(aiToggle, 'aria-pressed', showAll ? 'true' : 'false');
    }
  }

  /* ---------- 示例入口 ---------- */

  /* 示例行常驻但小字淡色;结果出来后自动收起成「示例」小按钮,点它再展开。
     只切换 hidden,不重建节点,不会引起闪烁或滚动跳动。 */
  function paintExamples() {
    exampleRow.hidden = exampleCollapsed;
    exampleToggle.hidden = !exampleCollapsed;
    exampleToggle.setAttribute('aria-expanded', exampleCollapsed ? 'false' : 'true');
    requestAnimationFrame(syncExampleFades);
  }
  /* 横向滚动的渐隐边缘只出现在真正能滚的那一侧:滚到最左去掉左渐隐,滚到最右去掉右渐隐,
     内容放得下(没有溢出)时两侧都不渐隐。隐藏状态下宽度为 0,自然不加任何类。 */
  function syncHScrollFade(el) {
    if (!el) return;
    var max = el.scrollWidth - el.clientWidth;
    el.classList.toggle('fade-left', el.scrollLeft > 1);
    el.classList.toggle('fade-right', max > 1 && el.scrollLeft < max - 1);
  }
  function syncExampleFades() { syncHScrollFade(exampleList); }
  function syncAllHFades() {
    syncHScrollFade(exampleList);
    syncHScrollFade(filterBar);
    syncHScrollFade(relatedList);
  }
  function maybeCollapseExamples() {
    if (!searched || exampleCollapsed) return;
    if (routeHasResults(routes.en) || routeHasResults(routes.zh)) {
      exampleCollapsed = true;
      paintExamples();
    }
  }

  /* ---------- events ---------- */

  /* 点「开始检索」或回车:先做一次概念解析,再按含义分两路检索 */
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    startSearch();
  });

  /* 点示例标签:填入输入框并立即检索,整条链路标记为示例以便服务端缓存。 */
  exampleList.addEventListener('click', function (event) {
    var tag = event.target.closest('.example-tag');
    if (!tag) return;
    var term = tag.getAttribute('data-example') || '';
    if (!term) return;
    input.value = term;
    pendingExample = true;
    exampleCollapsed = false;
    paintExamples();
    form.requestSubmit();
  });
  exampleToggle.addEventListener('click', function () {
    exampleCollapsed = false;
    paintExamples();
  });
  exampleList.addEventListener('scroll', syncExampleFades, { passive: true });
  filterBar.addEventListener('scroll', function () { syncHScrollFade(filterBar); }, { passive: true });
  relatedList.addEventListener('scroll', function () { syncHScrollFade(relatedList); }, { passive: true });
  window.addEventListener('resize', syncAllHFades);
  requestAnimationFrame(syncAllHFades);

  addButton.addEventListener('click', addManualTerm);

  /* 「调整」展开/收起完整的标签区;只影响界面,不改任何勾选 */
  adjustButton.addEventListener('click', function () {
    chipsExpanded = !chipsExpanded;
    renderChips();
    setStatus([{ text: chipsExpanded
      ? '已展开检索词标签区,点标签勾选或取消,改完点「开始检索」生效。'
      : '已收起检索词标签区,当前使用的词显示在上方摘要里。' }]);
  });

  ['en', 'zh'].forEach(function (key) {
    moreGroup[key].toggle.addEventListener('click', function () {
      extraOpen[key] = !extraOpen[key];
      renderChips();
    });
  });

  /* 说明文字默认不占地方,点问号才展开 */
  helpPairs.forEach(function (pair) {
    pair.button.addEventListener('click', function () {
      var open = pair.note.hidden;
      pair.note.hidden = !open;
      pair.button.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
  });

  coreButton.addEventListener('click', function () { setChipSelection(true, false, '只用核心词'); });
  allButton.addEventListener('click', function () { setChipSelection(true, true, '全选'); });
  clearButton.addEventListener('click', function () { setChipSelection(false, false, '清空'); });

  /* 重新解析:填一句补充说明,再走一遍解析与检索 */
  reparseButton.addEventListener('click', function () {
    if (reparseBox.hidden) showReparseBox();
    else hideReparseBox();
  });

  noteGoButton.addEventListener('click', function () { startSearch(); });

  noteCancelButton.addEventListener('click', function () {
    hideReparseBox();
    setStatus([{ text: '已取消补充说明。' }]);
  });

  noteInput.addEventListener('keydown', function (event) {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    startSearch();
  });

  /* 开关与检索词编辑一样,下一次「开始检索」才生效,避免打断正在看的两路结果。 */
  dualToggle.addEventListener('change', function () {
    renderChips();
    if (!searched) return;
    setStatus([{ text: '已' + (dualToggle.checked ? '开启' : '关闭') + '「同时包含中文文献」,点「开始检索」生效。' }]);
  });

  /* 研究领域只参与含义判断,不发给 OpenAlex;改了同样要重新检索才生效 */
  fieldSelect.addEventListener('change', function () {
    if (!fieldSelect.value) {
      setStatus([{ text: '已取消研究领域限定,下次解析不再偏向某个学科。' }]);
      return;
    }
    setStatus([{ text: '研究领域已设为' }, { strong: true, text: fieldSelect.value },
               { text: ',只用来判断含义;点「开始检索」按这个领域重新解析。' }]);
  });

  ROUTE_KEYS.forEach(function (key) {
    tabs[key].addEventListener('click', function () { selectRoute(key); });
  });

  tabBar.addEventListener('keydown', function (event) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    var next = activeRoute === 'en' ? 'zh' : 'en';
    selectRoute(next);
    tabs[next].focus();
  });

  aiToggle.addEventListener('click', function () {
    showAll = !showAll;
    // 展开/收起只改卡片的显隐与顶部说明,不重建列表
    keepScroll(function () {
      syncCardVisibility();
      syncAiBar();
      refreshListMeta(routes[activeRoute]);
    });
    if (!showAll) fillAfterHide(routes[activeRoute]);
  });

  /* 滚动时不重排列表,只把还没发出的论文按「屏幕上正在看的先算」重排一次 */
  var scrollTimer = null;
  window.addEventListener('scroll', function () {
    if (Date.now() < suppressScrollUntil) return;   // 自己补滚动位置触发的事件不算用户滚动
    if (scrollTimer) return;
    scrollTimer = setTimeout(function () {
      scrollTimer = null;
      if (screenJobs.length) reorderScreenQueue();
    }, 400);
  }, { passive: true });

  moreButton.addEventListener('click', loadMore);

  /* 领域趋势:只有用户展开面板才发统计请求,收起状态下检索完全不受影响 */
  trendPanel.addEventListener('toggle', function () {
    if (trendPanel.open) syncTrendPanel();
  });
  trendRetry.addEventListener('click', function () { runTrend(trendKey(), true); });

  /* 创新线索:同样只在展开时计算,收起状态下不产生任何请求 */
  cluePanel.addEventListener('toggle', function () {
    if (cluePanel.open) syncCluePanel();
  });
  clueRetry.addEventListener('click', function () { runClues(trendKey(), true); });

  FILTER_KEYS.forEach(function (key) {
    filterButtons[key].addEventListener('click', function () { setFilter(key); });
  });

  /* 空筛选里的「查看全部」每次都重画,用事件委托绑定一次即可 */
  results.addEventListener('click', function (event) {
    var target = event.target;
    if (target && target.classList && target.classList.contains('filter-all-button')) setFilter('all');
  });

  manualInput.addEventListener('keydown', function (event) {
    if (event.key === 'Enter') {
      event.preventDefault();
      addManualTerm();
    }
  });

  sortBar.addEventListener('change', function (event) {
    var target = event.target;
    if (!target || target.name !== 'sort') return;
    userPickedSort = true;   // 之后切换筛选不再覆盖用户选定的排序
    resort(SORTS[target.value] ? target.value : 'relevance');
  });

  /* ---------- 收藏 / 阅读路线 / 引用导出 ---------- */

  /* 收藏只存浏览器本地(localStorage),按论文 id 保存精简快照,不需要账号;
     存储被禁用或写满时回落到内存,并在面板里提示刷新会清空。 */
  var favorites = [];          // 收藏顺序的 id 列表
  var favById = new Map();     // id -> 快照
  var favStorageOk = true;
  var routeJobBusy = false;    // 阅读路线生成中;不能叫 routeBusy,检索流程已有同名函数
  var lastRoute = null;        // 最近一次路线,供「复制阅读清单」按路线序输出
  var AUTHOR_NOTE = '英文作者姓名按数据库原样列出,未转换为标准的『姓大写+名缩写』格式,提交前请核对。';

  function isoToday() {
    var d = new Date();
    var mm = String(d.getMonth() + 1); if (mm.length < 2) mm = '0' + mm;
    var dd = String(d.getDate()); if (dd.length < 2) dd = '0' + dd;
    return d.getFullYear() + '-' + mm + '-' + dd;
  }

  function toast(text) {
    setText(toastBox, text);
    toastBox.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(function () { toastBox.hidden = true; }, 4000);
  }

  function favSnapshot(work) {
    var src = (work.primary_location && work.primary_location.source) || null;
    var biblio = work.biblio || {};
    var names = [];
    (work.authorships || []).forEach(function (a) {
      var name = a && a.author && a.author.display_name;
      if (name) names.push(String(name).trim());
    });
    return {
      id: workKey(work),
      title: work.title || work.display_name || '',
      year: Number(work.publication_year) || null,
      cited: Number(work.cited_by_count) || 0,
      tags: tagsOf(work).slice(0, 6),
      retracted: !!work.is_retracted,
      doi: work.doi ? String(work.doi) : '',
      type: work.type || '',
      sourceName: src && src.display_name ? String(src.display_name) : '',
      sourceType: src && src.type ? String(src.type) : '',
      volume: biblio.volume ? String(biblio.volume) : '',
      issue: biblio.issue ? String(biblio.issue) : '',
      firstPage: biblio.first_page ? String(biblio.first_page) : '',
      lastPage: biblio.last_page ? String(biblio.last_page) : '',
      landing: (work.primary_location && work.primary_location.landing_page_url)
        ? String(work.primary_location.landing_page_url) : '',
      authors: names.slice(0, 50),
      abstract: reconstructAbstract(work.abstract_inverted_index)
        .replace(/\s+/g, ' ').trim().slice(0, FAV_ABSTRACT_CHARS)
    };
  }

  function loadFavorites() {
    var raw = null;
    try { raw = localStorage.getItem(FAV_STORAGE_KEY); }
    catch (error) { favStorageOk = false; }
    if (!raw) return;
    var list = null;
    try { list = JSON.parse(raw); } catch (error) { list = null; }
    if (!Array.isArray(list)) return;
    list.forEach(function (snap) {
      if (!snap || !snap.id || favById.has(snap.id)) return;
      if (favorites.length >= FAV_MAX) return;
      favorites.push(snap.id);
      favById.set(snap.id, snap);
    });
  }

  function saveFavorites() {
    if (!favStorageOk) return;
    try {
      localStorage.setItem(FAV_STORAGE_KEY,
        JSON.stringify(favorites.map(function (id) { return favById.get(id); })));
    } catch (error) {
      favStorageOk = false;
      setHidden(favStorageHint, false);
    }
  }

  function syncFavButton(btn, id) {
    var on = favById.has(id);
    btn.textContent = on ? '★' : '☆';
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.setAttribute('aria-label', on ? '取消收藏' : '收藏这篇论文');
    btn.classList.toggle('is-fav', on);
  }

  function syncFavButtonsFor(id) {
    var nodes = document.querySelectorAll('.fav-btn[data-fav-id="' + id + '"]');
    for (var i = 0; i < nodes.length; i++) syncFavButton(nodes[i], id);
  }

  function syncFavBar() {
    setText(favBarCount, String(favorites.length));
    setHidden(favBar, favorites.length === 0);
    document.body.classList.toggle('has-favbar', favorites.length > 0);
  }

  function addFavorite(work) {
    var id = workKey(work);
    if (!id || favById.has(id)) return;
    if (favorites.length >= FAV_MAX) {
      toast('最多收藏 ' + FAV_MAX + ' 篇,请先移除一些再收藏');
      return;
    }
    favorites.push(id);
    favById.set(id, favSnapshot(work));
    saveFavorites();
    syncFavBar();
    syncFavButtonsFor(id);
    if (!favPanel.hidden) renderFavPanel();
  }

  function removeFavorite(id) {
    var at = favorites.indexOf(id);
    if (at < 0) return;
    favorites.splice(at, 1);
    favById.delete(id);
    saveFavorites();
    syncFavBar();
    syncFavButtonsFor(id);
    if (!favPanel.hidden) renderFavPanel();
  }

  function toggleFavorite(work) {
    var id = workKey(work);
    if (!id) return;
    if (favById.has(id)) removeFavorite(id);
    else addFavorite(work);
  }

  function clearFavorites() {
    if (!favorites.length) return;
    var ids = favorites.slice();
    favorites = [];
    favById.clear();
    lastRoute = null;
    saveFavorites();
    syncFavBar();
    ids.forEach(syncFavButtonsFor);
    if (!favPanel.hidden) renderFavPanel();
  }

  /* ---------- 引用生成:全部由代码拼接,不经过大模型 ---------- */

  /* 类型标识按来源类型区分:预印本/仓库 [EB/OL]、会议 [C]、期刊 [J],其余或无法判断 [Z]。 */
  function typeMarkFor(s) {
    if (s.type === 'preprint') return '[EB/OL]';
    if (s.sourceType === 'repository') return '[EB/OL]';
    if (s.sourceType === 'conference') return '[C]';
    if (s.sourceType === 'journal') return '[J]';
    return '[Z]';
  }

  function bareDoi(s) {
    return s.doi ? s.doi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '') : '';
  }

  function accessPathFor(s) { return s.doi || s.landing || ''; }

  function gbtAuthors(s) {
    var names = s.authors || [];
    if (!names.length) return '';
    var isZh = hasCjk(s.title) || names.some(function (n) { return hasCjk(n); });
    if (names.length > 3) return names.slice(0, 3).join(', ') + (isZh ? ', 等' : ', et al');
    return names.join(', ');
  }

  function gbt7714For(s) {
    var mark = typeMarkFor(s);
    var isEbOl = mark === '[EB/OL]';
    var volissue = s.volume && s.issue ? s.volume + '(' + s.issue + ')'
      : s.volume ? s.volume : s.issue ? '(' + s.issue + ')' : '';
    var pages = s.firstPage && s.lastPage ? s.firstPage + '-' + s.lastPage
      : s.firstPage ? s.firstPage : s.lastPage ? s.lastPage : '';
    var hasBiblio = !!(volissue || pages);
    var path = accessPathFor(s);
    var missing = 0;
    if (!s.sourceName) missing++;
    if (!volissue) missing++;
    if (!pages) missing++;
    if (!bareDoi(s) && !path) missing++;
    var incomplete = !hasBiblio || missing >= 2;

    var out = '';
    var authors = gbtAuthors(s);
    if (authors) out += authors + '. ';
    out += (s.title || '未命名') + mark + '. ';
    var srcYear = '';
    if (s.sourceName) srcYear += s.sourceName;
    if (s.sourceName && s.year) srcYear += ', ' + s.year;
    else if (s.year) srcYear += s.year;
    out += srcYear;
    if (isEbOl) {
      // [EB/OL] 带引用日期并放在访问路径之前;完全没有访问路径时只到年为止
      if (path) out += '[' + isoToday() + ']. ' + path + '.';
      else out += '.';
    } else {
      if (volissue) {
        out += (srcYear ? ', ' : '') + volissue;
        if (pages) out += ': ' + pages;
      } else if (pages) {
        // 无卷期只有页码时直接「年: 页码」,避免出现「, : 页码」
        out += (srcYear ? ': ' : '') + pages;
      }
      out += '.';
      var doi = bareDoi(s);
      if (doi) out += ' DOI:' + doi + '.';
    }
    if (incomplete) out += ' 信息不完整,请核对原文';
    return out;
  }

  function bibtexKeyFor(s, used) {
    var names = s.authors || [];
    var tokens = String(names.length ? names[0] : '').trim().split(/\s+/);
    var surname = tokens.length && tokens[0] ? tokens[tokens.length - 1] : '';
    surname = surname.replace(/[^A-Za-z0-9一-鿿]/g, '').toLowerCase() || 'anon';
    var year = s.year ? String(s.year) : 'nd';
    var firstWord = String(s.title || '').trim().split(/\s+/)[0] || 'untitled';
    firstWord = firstWord.replace(/[^A-Za-z0-9一-鿿]/g, '').toLowerCase() || 'untitled';
    var base = surname + year + firstWord;
    var key = base;
    var n = 2;
    while (used.has(key)) { key = base + '-' + n; n++; }
    used.add(key);
    return key;
  }

  function bibtexFor(s, used) {
    var lines = [];
    if ((s.authors || []).length) lines.push('  author = {' + s.authors.join(' and ') + '}');
    if (s.title) lines.push('  title = {' + s.title + '}');
    if (s.sourceName) lines.push('  journal = {' + s.sourceName + '}');
    if (s.year) lines.push('  year = {' + s.year + '}');
    if (s.volume) lines.push('  volume = {' + s.volume + '}');
    if (s.issue) lines.push('  number = {' + s.issue + '}');
    var pages = s.firstPage && s.lastPage ? s.firstPage + '--' + s.lastPage
      : s.firstPage ? s.firstPage : s.lastPage ? s.lastPage : '';
    if (pages) lines.push('  pages = {' + pages + '}');
    var doi = bareDoi(s);
    if (doi) lines.push('  doi = {' + doi + '}');
    if (typeMarkFor(s) === '[EB/OL]') {
      var path = accessPathFor(s);
      if (path) lines.push('  url = {' + path + '}');
    }
    return '@article{' + bibtexKeyFor(s, used) + ',\n' + lines.join(',\n') + '\n}';
  }

  function favSnapshots() {
    return favorites.map(function (id) { return favById.get(id); }).filter(Boolean);
  }

  function allGbt() { return favSnapshots().map(gbt7714For).join('\n'); }

  function allBibtex() {
    var used = new Set();
    return favSnapshots().map(function (s) { return bibtexFor(s, used); }).join('\n\n');
  }

  function copyText(text, okMsg) {
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (error) { ok = false; }
      document.body.removeChild(ta);
      return ok;
    }
    function finish(ok) { toast(ok ? okMsg : '复制失败,请手动选择文本'); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { finish(true); },
        function () { finish(fallback()); });
    } else {
      finish(fallback());
    }
  }

  /* ---------- 阅读路线:先代码基础顺序,AI 只在此之上调序 ---------- */

  function baseRoute() {
    var all = favSnapshots();
    var eligible = all.filter(function (s) { return !s.retracted; });
    var excluded = all.filter(function (s) { return s.retracted; });
    var groups = { intro: [], classic: [], fresh: [], other: [] };
    eligible.forEach(function (s) {
      if (s.tags.indexOf('intro') >= 0) groups.intro.push(s);
      else if (s.tags.indexOf('classic') >= 0) groups.classic.push(s);
      else if (s.tags.indexOf('fresh') >= 0) groups.fresh.push(s);
      else groups.other.push(s);
    });
    var byCited = function (a, b) { return (b.cited || 0) - (a.cited || 0); };
    groups.intro.sort(byCited);
    groups.classic.sort(byCited);
    groups.fresh.sort(byCited);
    return { order: groups.intro.concat(groups.classic, groups.fresh, groups.other), excluded: excluded };
  }

  function baseStepFor(s) {
    if (s.tags.indexOf('intro') >= 0) return { role_zh: '建立整体认识', reason_zh: '综述,适合先读建立整体认识' };
    if (s.tags.indexOf('classic') >= 0) return { role_zh: '掌握奠基工作', reason_zh: '经典高引,被引 ' + compactNumber(s.cited) + ' 次' };
    if (s.tags.indexOf('fresh') >= 0) return { role_zh: '了解最新进展', reason_zh: '最新前沿,反映当前方向' };
    return { role_zh: '补充阅读', reason_zh: '其余收藏,按需阅读' };
  }

  /* 路线成员必须与收藏集合完全一致:出现收藏之外的 id、重复或遗漏都丢弃 AI 结果 */
  function routeIdsOk(got, want) {
    if (!Array.isArray(got) || got.length !== want.length) return false;
    var seen = {};
    for (var i = 0; i < got.length; i++) {
      if (want.indexOf(got[i]) < 0 || seen[got[i]]) return false;
      seen[got[i]] = 1;
    }
    return true;
  }

  function renderRoute(steps, tip, usedAi, excluded) {
    clearNode(routeSteps);
    setHidden(routeTip, !tip);
    if (tip) setText(routeTip, tip);
    setHidden(routeExcluded, !excluded.length);
    if (excluded.length) {
      setText(routeExcluded, '以下已撤稿论文未进入路线:'
        + excluded.map(function (s) { return s.title || s.id; }).join('、'));
    }
    steps.forEach(function (step, index) {
      var snap = favById.get(step.id);
      var li = add(routeSteps, 'li', 'route-step');
      add(li, 'span', 'route-index', String(index + 1));
      var box = add(li, 'div', 'route-step-body');
      add(box, 'p', 'route-step-title', (snap && snap.title) || step.id);
      add(box, 'p', 'route-step-role', step.role_zh);
      if (step.reason_zh) add(box, 'p', 'route-step-reason', step.reason_zh);
    });
    setText(routeNote, usedAi ? 'AI 生成,基于标题与摘要,仅供参考'
      : '已按规则排序(综述→经典高引→最新前沿),未使用 AI');
    routeBox.hidden = false;
  }

  function syncRouteButton() {
    var eligible = favSnapshots().filter(function (s) { return !s.retracted; }).length;
    routeGo.disabled = routeJobBusy || eligible < ROUTE_MIN_PAPERS;
  }

  async function generateRoute() {
    if (routeJobBusy) return;
    var base = baseRoute();
    if (base.order.length < ROUTE_MIN_PAPERS) {
      toast('至少收藏 ' + ROUTE_MIN_PAPERS + ' 篇未撤稿论文才能生成阅读路线');
      return;
    }
    routeJobBusy = true;
    syncRouteButton();
    routeBox.hidden = false;
    clearNode(routeSteps);
    setText(routeNote, '正在生成阅读路线…');
    var ai = null;
    var failReason = '';
    var controllerRef = new AbortController();
    var timer = setTimeout(function () { controllerRef.abort(); }, ROUTE_TIMEOUT_MS);
    try {
      var res = await fetch(ROUTE_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          papers: base.order.map(function (s) {
            return { id: s.id, title: s.title, year: s.year, cited: s.cited, tags: s.tags, abstract: s.abstract };
          })
        }),
        signal: controllerRef.signal
      });
      var payload = await res.json().catch(function () { return null; });
      if (res.ok && payload && payload.ok === true) ai = payload;
      else failReason = (payload && payload.error) || 'service';
    } catch (error) {
      ai = null;
      failReason = error && error.name === 'AbortError' ? 'timeout' : 'network';
    } finally {
      clearTimeout(timer);
    }

    var steps = null;
    var tip = '';
    var usedAi = false;
    var wantIds = base.order.map(function (s) { return s.id; });
    if (ai && ai.ok === true
        && routeIdsOk((ai.route || []).map(function (r) { return r && r.id; }), wantIds)) {
      steps = ai.route.map(function (r) {
        return { id: r.id, role_zh: String(r.role_zh || ''), reason_zh: String(r.reason_zh || '') };
      });
      tip = String(ai.tip_zh || '');
      usedAi = true;
    }
    if (!steps) {
      steps = base.order.map(function (s) {
        var t = baseStepFor(s);
        return { id: s.id, role_zh: t.role_zh, reason_zh: t.reason_zh };
      });
      var why = failReason === 'timeout' ? 'AI 排序超时'
        : failReason === 'ai_quota_exhausted' ? '今日 AI 额度已用完'
        : 'AI 排序暂不可用';
      toast(why + ',已按规则排序(综述→经典高引→最新前沿)');
    }
    lastRoute = { steps: steps, usedAi: usedAi };
    renderRoute(steps, tip, usedAi, base.excluded);
    routeJobBusy = false;
    syncRouteButton();
  }

  /* ---------- 收藏面板 ---------- */

  function renderFavPanel() {
    clearNode(favList);
    setHidden(favEmpty, favorites.length > 0);
    setHidden(favStorageHint, favStorageOk);
    setHidden(favClear, favorites.length === 0);
    setHidden(copyGbt, favorites.length === 0);
    setHidden(copyBibtex, favorites.length === 0);
    setHidden(copyList, favorites.length === 0);
    favorites.forEach(function (id) {
      var s = favById.get(id);
      if (!s) return;
      var li = add(favList, 'li', 'fav-row');
      var main = add(li, 'div', 'fav-row-main');
      add(main, 'p', 'fav-row-title', s.title || '未命名');
      var meta = add(main, 'p', 'fav-row-meta', s.year ? s.year + ' 年' : '年份未知');
      (s.tags || []).forEach(function (key) { add(meta, 'span', 'work-tag', FILTER_NAME[key] || key); });
      if (s.retracted) add(li, 'p', 'fav-row-retracted', '⚠ 该论文已被撤稿,请勿作为可靠依据引用');
      var rm = add(li, 'button', 'btn-ghost fav-row-remove', '移除');
      rm.type = 'button';
      rm.addEventListener('click', function () { removeFavorite(id); });
    });
    if (!favorites.length) { routeBox.hidden = true; lastRoute = null; }
    syncRouteButton();
  }

  function openFavPanel() {
    renderFavPanel();
    favPanel.hidden = false;
    favScrim.hidden = false;
    // 下一帧再上滑,避免 hidden 切换与过渡同帧造成闪烁
    requestAnimationFrame(function () {
      favPanel.classList.add('is-open');
      favScrim.classList.add('is-open');
    });
    favClose.focus();
  }

  function closeFavPanel() {
    favPanel.classList.remove('is-open');
    favScrim.classList.remove('is-open');
    var done = false;
    function finish() {
      if (done) return;
      done = true;
      favPanel.hidden = true;
      favScrim.hidden = true;
    }
    setTimeout(finish, 240);
    favBar.focus();
  }

  /* 手机宽度下可按住把手下滑关闭面板 */
  (function () {
    var startY = 0;
    var dy = 0;
    var dragging = false;
    favPanelHandle.addEventListener('pointerdown', function (event) {
      dragging = true;
      startY = event.clientY;
      dy = 0;
      if (favPanelHandle.setPointerCapture) favPanelHandle.setPointerCapture(event.pointerId);
    });
    favPanelHandle.addEventListener('pointermove', function (event) {
      if (!dragging) return;
      dy = Math.max(0, event.clientY - startY);
      favPanel.style.transform = 'translateY(' + dy + 'px)';
    });
    function end() {
      if (!dragging) return;
      dragging = false;
      favPanel.style.transform = '';
      if (dy > 80) closeFavPanel();
    }
    favPanelHandle.addEventListener('pointerup', end);
    favPanelHandle.addEventListener('pointercancel', end);
  })();

  favBar.addEventListener('click', openFavPanel);
  favClose.addEventListener('click', closeFavPanel);
  favScrim.addEventListener('click', closeFavPanel);
  favClear.addEventListener('click', clearFavorites);
  routeGo.addEventListener('click', generateRoute);
  copyGbt.addEventListener('click', function () {
    if (!favorites.length) return;
    copyText(allGbt(), '已复制 GB/T 7714。' + AUTHOR_NOTE);
  });
  copyBibtex.addEventListener('click', function () {
    if (!favorites.length) return;
    copyText(allBibtex(), '已复制 BibTeX。' + AUTHOR_NOTE);
  });
  copyList.addEventListener('click', function () {
    var order = lastRoute && lastRoute.steps
      ? lastRoute.steps.map(function (st) { return favById.get(st.id); }).filter(Boolean)
      : baseRoute().order;
    if (!order.length) { toast('还没有收藏'); return; }
    copyText(order.map(function (s, i) {
      return (i + 1) + '. ' + (s.title || '未命名') + '(' + (s.year || '年份未知') + ')'
        + (s.doi ? ' ' + s.doi : '');
    }).join('\n'), '已复制阅读清单');
  });
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && !favPanel.hidden) closeFavPanel();
  });

  /* ---------- initial state ---------- */

  /* 冷启动要十几秒:打开页面时先唤醒站点后端,用户点「开始检索」时已是热实例。
     doctor 是只读接口,结果只用于判断后端是否可用,不影响检索主流程。 */
  function warmBackend() {
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    var warmController = new AbortController();
    var timer = setTimeout(function () { warmController.abort(); }, WARM_TIMEOUT_MS);
    fetch(DOCTOR_ENDPOINT, { method: 'GET', signal: warmController.signal, headers: { 'Accept': 'application/json' } })
      .then(function (res) { return res.json().catch(function () { return null; }); })
      .then(function (payload) {
        if (payload && payload.ok === false && payload.error === 'service_not_configured') {
          resolveUnavailable = true;
          setStatus([{ text: '等待检索' }, { text: '(概念解析服务当前未启用,点「开始检索」会直接用原文检索)' }]);
        }
      })
      .catch(function () { /* 唤醒失败或超时都不影响页面 */ })
      .then(function () { clearTimeout(timer); });
  }

  loadFavorites();
  syncFavBar();
  setStatus([{ text: '等待检索' }]);
  notice('开始检索文献',
         '输入中文、英文或缩写都可以,点「开始检索」即先解析这个词到底指什么,再按解析出的中英文检索词分两路并行检索。',
         '一词多义时(如 transformer 既可能是神经网络架构,也可能是电力变压器)会先按最可能的含义检索,随时可以点「换一个」改;'
         + '含义不明显时先让你选。解析出的检索词可以勾选、批量选择、手动补充,也可以填补充说明重新解析。'
         + '文献数据实时来自 OpenAlex 的 works 接口,摘要由倒排索引还原为正常文本。', false);
  renderSenseUi();
  warmBackend();
})();
