// 关键词扩展服务端处理器。密钥只在运行时通过 QODER_PAT 读取,绝不进入响应。
import { createCloudAgentsClient, CloudAgentsError } from './cloud-agents.mjs';
import { readLlmConfig, llmComplete, llmStream, LlmError } from './llm.mjs';
import { readSSE, encodeSSE } from './sse.mjs';

// 来自站点运行时上下文的可信配置,不按文档示例猜测。
const CLOUD_API_ORIGIN = 'https://api.qoder.com.cn';
// 稳定的应用作用域:与站点部署环境绑定,不来自 Host 或访客输入。
const APPLICATION_SCOPE = 'literature-search-prod';
// 首次部署由 Models 接口确定性选取;确认实际模型后在此固定。
const PREFERRED_MODEL = '';

// 环境名已被线上资源占用,所有 Agent 共用;改名会在云端另建一份而不会复用现有环境。
const ENVIRONMENT_NAME = 'literature-keyword-expander-env';

const MAX_INPUT_CHARS = 500;
const MAX_BODY_BYTES = 4096;
const MIN_KEYWORDS = 1;
const MAX_KEYWORDS = 6;
const WAIT_BUDGET_MS = 30000;
const WAIT_HARD_LIMIT_MS = 45000;
const REPAIR_BUDGET_MS = 12000;
const REPAIR_HARD_LIMIT_MS = 20000;
const TOTAL_BUDGET_MS = 50000;
const MIN_REPAIR_WINDOW_MS = 10000;
const POLL_INTERVAL_MS = 1500;
const STABLE_CONFIRM_MS = 1500;
const MAX_EVENT_PAGES = 3;
const REPAIR_ATTEMPTS = 1;

// 精筛改为流式:一篇一条结论,取到一条就下发一条,不再等整批写完。
// 总时长仍控制在已验证的 44 秒量级内;超时按批失败,不能让一次检索把浏览器挂在慢流上。
const SCREEN_MAX_BODY_BYTES = 48 * 1024;
const SCREEN_MAX_WORKS = 10;
const SCREEN_MAX_TOPIC = 300;
const SCREEN_MAX_TITLE = 500;
const SCREEN_MAX_ABSTRACT = 400;
const SCREEN_STREAM_LIFETIME_MS = 44000;
const SCREEN_HEARTBEAT_MS = 8000;
const SCREEN_MAX_FRAME_CHARS = 131072;
const SCREEN_REASON_LIMIT = 25;
const SCREEN_SUMMARY_LIMIT = 40;

// 中文术语翻译:输入是若干英文检索词,输出比关键词扩展更短,预算收紧到 42 秒量级。
const TRANSLATE_MAX_BODY_BYTES = 8 * 1024;
const TRANSLATE_MAX_TERMS = 10;
const TRANSLATE_TERM_CHARS = 160;
const TRANSLATE_ZH_CHARS = 120;
const TRANSLATE_WAIT_BUDGET_MS = 18000;
const TRANSLATE_WAIT_HARD_LIMIT_MS = 32000;
const TRANSLATE_REPAIR_BUDGET_MS = 6000;
const TRANSLATE_REPAIR_HARD_LIMIT_MS = 10000;
const TRANSLATE_TOTAL_BUDGET_MS = 42000;
const TRANSLATE_MIN_REPAIR_WINDOW_MS = 7000;

// 创新线索解释:只解释代码已经算好的数字,输入是多条线索加代表论文,预算与概念解析同级。
const CLUE_MAX_BODY_BYTES = 24 * 1024;
const CLUE_MAX_ITEMS = 5;
const CLUE_MAX_PAPERS = 3;
const CLUE_TITLE_CHARS = 300;
const CLUE_ABSTRACT_CHARS = 300;
const CLUE_TERM_CHARS = 120;
const CLUE_WHY_LIMIT = 60;
const CLUE_ANGLE_LIMIT = 40;
const CLUE_WAIT_BUDGET_MS = 20000;
const CLUE_WAIT_HARD_LIMIT_MS = 34000;
const CLUE_REPAIR_BUDGET_MS = 6000;
const CLUE_REPAIR_HARD_LIMIT_MS = 10000;
const CLUE_TOTAL_BUDGET_MS = 44000;
const CLUE_MIN_REPAIR_WINDOW_MS = 7000;

// 阅读路线:输入是用户收藏的若干篇论文(标题+摘要前 300 字),输出阅读顺序与每步作用,预算与线索同级。
const ROUTE_MAX_BODY_BYTES = 32 * 1024;
const ROUTE_MAX_PAPERS = 20;
const ROUTE_TITLE_CHARS = 300;
const ROUTE_ABSTRACT_CHARS = 300;
const ROUTE_ROLE_LIMIT = 40;
const ROUTE_REASON_LIMIT = 30;
const ROUTE_TIP_LIMIT = 50;
const ROUTE_WAIT_BUDGET_MS = 30000;
const ROUTE_WAIT_HARD_LIMIT_MS = 45000;
const ROUTE_REPAIR_BUDGET_MS = 6000;
const ROUTE_REPAIR_HARD_LIMIT_MS = 10000;
const ROUTE_TOTAL_BUDGET_MS = 50000;
const ROUTE_MIN_REPAIR_WINDOW_MS = 7000;

// OpenAlex 检索代理:浏览器把完整请求地址交给服务端,由服务端带上共用 key 转发,
// key 只存在于服务端 Secret,绝不进浏览器。只允许转发到 api.openalex.org,不是通用代理。
const OPENALEX_HOST = 'api.openalex.org';
const OPENALEX_MAX_BODY_BYTES = 8 * 1024;

// 概念解析:一次输入可能对应多个含义,输出结构比关键词扩展复杂,预算沿用扩展的量级。
const RESOLVE_MAX_BODY_BYTES = 4 * 1024;
const RESOLVE_MAX_SENSES = 4;
const RESOLVE_MAX_QUERIES = 6;
const RESOLVE_MAX_CORE = 3;
const RESOLVE_MIN_CORE = 2;
const RESOLVE_MAX_RELATED = 5;
const RESOLVE_QUERY_CHARS = 160;
const RESOLVE_LABEL_CHARS = 80;
const RESOLVE_MAX_HISTORY = 6;
const RESOLVE_FIELD_CHARS = 40;
const RESOLVE_NOTE_CHARS = 160;
/* 流式解析:首遍给足等待预算,修复轮在总寿命内补一次;json_object + 温度 0 收紧输出、减少 prose 拖延。
   maxTokens 仍给足(多含义 + 检索词 + 推荐方向),避免截断,只去掉无谓的上限冗余。 */
const RESOLVE_STREAM_LIFETIME_MS = 46000;
const RESOLVE_STREAM_HEARTBEAT_MS = 8000;
const RESOLVE_LLM_OPTIONS = { responseFormat: 'json_object', temperature: 0, maxTokens: 2048 };

const SYSTEM_PROMPT = [
  '你是学术文献检索的关键词扩展器。',
  '用户会给出一句中文或英文的研究描述、题目或关键词。',
  '把它扩展成 3~6 个适合学术数据库检索的英文关键词:优先学界通用的术语或术语短语,使用惯用的单数或固定形式,不造句,不使用生造缩写。',
  '每个英文关键词同时给出对应的中文含义。',
  '只输出一个 JSON 对象,不要输出解释、前后缀或 Markdown 代码块。格式严格为:',
  '{"keywords":[{"en":"graph neural network","zh":"图神经网络"}]}',
  '即使用户输入已经是英文,也要输出规范化的检索用关键词。',
].join('\n');

const SCREEN_SYSTEM_PROMPT = [
  '你是学术文献检索的相关性评估器,输入是一个主题和若干篇论文(每篇只有 id、title、abstract)。',
  '论文可能是中文,也可能是英文;title 与 abstract 的语种不影响评分标准。',
  '只能依据提供的 title 与 abstract 判断,不得引入任何外部知识,不得臆测没有给出的论文内容或结论。',
  '为每一篇论文输出一个对象,字段固定为 id、relevance、reason_zh、summary_zh,并按输入顺序组成一个 JSON 数组。',
  'relevance 是 0 到 3 的整数:3=高度相关,2=相关,1=沾边,0=无关。',
  'reason_zh 是中文判断依据,最多 25 个字符,请写到 20 个字符以内;summary_zh 是中文一句话解读,最多 40 个字符,请写到 34 个字符以内。',
  '字符数按所有字符计算:汉字、英文字母、数字、标点各算 1 个,Transformer 一个词就占 11 个字符。'
    + '超出上限会被直接截成半句话,所以宁可写短、少堆英文术语,也不要写到一半被切掉。',
  '不论论文原文是中文还是英文,reason_zh 与 summary_zh 一律用简体中文书写,不要输出英文句子。',
  'abstract 为空的论文:只依据 title 判断,relevance 同样可以取 0 到 3,不得因为缺少摘要而压低分数;'
    + 'summary_zh 仍要给出,但只能用中文复述标题本身的含义,不得推测研究方法、数据、实验或结论。',
  'summary_zh 里不要写「无摘要」「没有摘要」「仅依据标题」之类的话,页面已另有标注。',
  '只输出 JSON 数组本身,不要解释、不要前后缀、不要 Markdown 代码块。',
].join('\n');

const TRANSLATE_SYSTEM_PROMPT = [
  '你是学术术语的中英对照翻译器。',
  '用户会给出一组用于学术数据库检索的英文术语,按输入顺序逐个翻译成简体中文的标准学术术语。',
  '每个英文术语只给一个最通行的中文译名,不要给多个候选,不要加解释、括号注释或英文原文。',
  '英文缩写必须展开成完整的中文术语,例如 LLM 译为「大型语言模型」,GNN 译为「图神经网络」,fMRI 译为「功能性磁共振成像」。',
  '译名要用中文学术界检索时真正会使用的词,不要直译成生硬的字面组合,也不要译成句子。',
  '只输出一个 JSON 对象,不要输出解释、前后缀或 Markdown 代码块。格式严格为:',
  '{"terms":[{"en":"large language model","zh":"大型语言模型"}]}',
  'en 字段必须与输入的英文术语完全一致,不得改写、增删或调换顺序。',
].join('\n');

const RESOLVE_SYSTEM_PROMPT = [
  '你是学术文献检索的概念解析器,负责判断「用户到底想找什么」。',
  '用户输入可能是中文、英文或缩写,同一个词在不同学科里常指完全不同的东西,例如 transformer 既指 AI 里的神经网络架构,也指电力变压器。',
  '你要列出这个输入可能的含义(senses),每个含义带一个 probability(0 到 1);senses 按 probability 从高到低排列,所有 probability 相加必须等于 1。',
  'label_zh 要写成用户一眼能看懂的中文描述,并带上学科限定,例如「Transformer 神经网络架构(AI 模型)」「电力变压器(电气设备)」;不要写成「Transformer 技术」这种含糊说法。',
  'en_queries 是该含义下的英文检索词,每项标 level:core 是该含义的核心词,extra 是同领域常见搭配词。',
  'core 至少 2~3 个,要短且不带限定(如 "transformer");extra 用该领域论文标题或摘要里真实常见的词(如 neural network、self-attention、attention mechanism)。',
  '禁止用 deep learning、machine learning、advanced、novel、study 这类过于宽泛的词去做限定:大量相关论文的标题摘要里根本不会出现它们,加了就会漏检。',
  '检索宁可宽一点,靠后续的相关性评估排除其他含义,不要为了精确而把检索词叠得很死。',
  'zh_queries 是该含义对应的标准中文检索术语:英文缩写要展开成完整术语(LLM → 大语言模型),口语说法要换成规范术语(大模型 → 大语言模型),同样标 level。',
  '每个含义的 en_queries 与 zh_queries 各自不超过 6 个。',
  'related_topics 给 3~5 个与选定含义相关的继续检索方向,每项含 label_zh、en_query、zh_query;不要重复已列出的检索词,也不要给属于其他含义的方向。',
  '输入没有歧义时(例如「焊接」)只给一个含义,probability 为 1。',
  '只输出一个 JSON 对象,不要解释、不要前后缀、不要 Markdown 代码块。格式严格为:',
  '{"senses":[{"label_zh":"...","probability":0.7,"en_queries":[{"q":"transformer","level":"core"}],"zh_queries":[{"q":"Transformer 网络","level":"core"}],"related_topics":[{"label_zh":"视觉 Transformer","en_query":"vision transformer","zh_query":"视觉Transformer"}]}]}',
].join('\n');

/* 线索解释器只做解释:数字由前端用 OpenAlex 统计好,模型不得重算、不得补外部事实。 */
const CLUE_SYSTEM_PROMPT = [
  '你是学术文献检索的线索解释器。数字已经由程序统计好,你的任务只是把数字和论文讲清楚,不做任何推断。',
  '只能使用输入里给出的数字、关键词和论文标题摘要,不得补充任何外部事实,不得编造论文内容。',
  '不得写「未来一定会…」「必将…」这类预测,也不得断言某个方向一定没人做过;只能说「同时出现的论文很少」这类基于数字的陈述。',
  '为什么值得关注的理由,只能建立在「两个词各自研究很多、但一起出现的论文很少」这一点上。',
  '为每条线索输出一个对象,字段固定为 id、why_zh、angle_zh,并按输入顺序组成一个 JSON 数组。',
  'why_zh 是不超过 60 个字符的中文说明;其中出现的任何数字都必须原样取自输入里的 A总数、B总数、同时出现总数或 ratio,不得自己计算新的数字或百分比,也不要用中文数字(如「一万多」「百分之三」),要写就写阿拉伯数字,否则干脆不写数量。',
  '统计数字会在界面上单独一行展示,why_zh 里不要罗列或复述这些数字,把篇幅留给定性的解释:为什么这个交叉值得关注、它可能意味着什么。',
  '字符数按所有字符计算:汉字、英文字母、数字、标点各算 1 个。超出上限会被直接截断成半句话,所以宁可写短。',
  'angle_zh 是不超过 40 个字符的中文,必须以问句形式提出一个可能的切入点,例如「能否将…应用于…?」。',
  '不要输出 Markdown、不要代码块、不要任何解释性前缀。',
].join('\n');

const CLUE_REPAIR_PROMPT = '上一条回复不符合要求。请只重新输出一个 JSON 数组,'
  + '每项格式为 {"id":"...","why_zh":"不超过 60 个字符","angle_zh":"不超过 40 个字符的疑问句"},'
  + 'id 与输入一致,why_zh 里的数字只能取自输入的统计值,不要任何其他文字。';

/* 阅读路线规划器只排序与写作用:顺序可调,但成员必须与输入完全一致,不得增删论文。 */
const ROUTE_SYSTEM_PROMPT = [
  '你是学术阅读路线规划器,输入是用户收藏的若干篇论文,每篇只有 id、title、year、cited、tags、abstract。',
  '只能依据提供的内容排序与撰写理由,不得引入任何外部知识,不得补充论文没有写的信息或结论。',
  '没有 abstract 的论文只依据 title 与 tags 判断,并在 reason_zh 里注明「仅依据标题」。',
  'route 必须包含且只包含输入给出的全部 id,每个 id 恰好出现一次,数组顺序即推荐阅读顺序。',
  'role_zh 不超过 40 个字符,说明这一步的作用,如「建立整体认识」「掌握方法基础」「了解最新进展」;',
  'reason_zh 不超过 30 个字符,说明为什么放在这个位置;tip_zh 不超过 50 个字符,是整条路线的阅读建议。',
  '字符数按所有字符计算:汉字、英文字母、数字、标点各算 1 个。超出上限会被截断成半句话,所以宁可写短。',
  '只输出一个 JSON 对象,不要输出解释、前后缀或 Markdown 代码块。格式严格为:',
  '{"route":[{"id":"...","role_zh":"...","reason_zh":"..."}],"tip_zh":"..."}',
].join('\n');

const ROUTE_REPAIR_PROMPT = '上一条回复不符合要求。请只重新输出一个 JSON 对象,字段为 route 与 tip_zh;'
  + 'route 是数组,每项含 id、role_zh、reason_zh,且必须包含且只包含输入给出的全部 id,每个恰好一次,不要任何其他文字。';

const AGENT_DEFS = {
  expand: { name: 'literature-keyword-expander', purpose: 'keyword-expansion', system: SYSTEM_PROMPT },
  screen: { name: 'literature-relevance-screener', purpose: 'relevance-screening', system: SCREEN_SYSTEM_PROMPT },
  translate: { name: 'literature-term-translator', purpose: 'term-translation', system: TRANSLATE_SYSTEM_PROMPT },
  resolve: { name: 'literature-concept-resolver', purpose: 'concept-resolution', system: RESOLVE_SYSTEM_PROMPT },
  clue: { name: 'literature-clue-explainer', purpose: 'clue-explanation', system: CLUE_SYSTEM_PROMPT },
  route: { name: 'literature-route-planner', purpose: 'reading-route', system: ROUTE_SYSTEM_PROMPT },
};

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

async function digest(value) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

/* resolve 缓存键版本:改动 RESOLVE_SYSTEM_PROMPT 或归一化规则时递增,使旧缓存自然失效。 */
const RESOLVE_CACHE_VERSION = 'v2';

/* 缓存键归一化:全角→半角(NFKC)、转小写、压缩并去除首尾空白。
   只用于算缓存键,不改交给模型的原文,避免影响解析质量;
   保留词内 + # . 等符号,防止 C++ / .NET / IL-6 这类不同术语被误并成同一条。 */
function normalizeCacheText(value) {
  return String(value == null ? '' : value).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function eventText(event) {
  const content = event?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n');
}

// 系统指令可能不被所有模型稳定遵循,因此把输出契约同时写进本轮用户消息。
function promptFor(text) {
  return '把下面这句研究描述扩展成 3~6 个适合学术数据库检索的英文关键词,并给出对应中文含义。'
    + '只输出一个 JSON 对象,格式为 {"keywords":[{"en":"...","zh":"..."}]},不要解释、不要代码块。\n\n'
    + text;
}

const REPAIR_PROMPT = '上一条回复不符合要求。请只重新输出一个 JSON 对象,'
  + '格式为 {"keywords":[{"en":"...","zh":"..."}]},共 3~6 个适合学术检索的英文关键词,不要任何其他文字。';

/* 系统指令要求一个 JSON 数组,这里额外要求逐行输出:两种形状服务端都能按大括号
   配平逐条取出。输出契约两边保持一致,改字数上限或无摘要规则时必须同时改。 */
function promptForScreen(topic, works) {
  const list = works.map(work => ({ id: work.id, title: work.title, abstract: work.abstract }));
  return '主题:' + topic + '\n\n待评估论文(JSON,摘要最多 400 字):\n' + JSON.stringify(list) + '\n\n'
    + '按输入顺序输出结论,每篇论文一行、每行一个独立 JSON 对象,字段固定为 id、relevance、reason_zh、summary_zh;'
    + '写完一行再写下一行,不要先想好整批再一次给出,不要代码块、不要任何解释。\n'
    + 'relevance 取 0~3 的整数(3=高度相关,2=相关,1=沾边,0=无关);reason_zh 是中文判断依据,最多 25 个字符,请写到 20 个字符以内;'
    + 'summary_zh 是中文一句话解读,最多 40 个字符,请写到 34 个字符以内。\n'
    + '字符数按所有字符计算:汉字、英文字母、数字、标点各算 1 个,Transformer 一个词就占 11 个字符。'
    + '超出上限会被直接截成半句话,所以宁可写短、少堆英文术语,也不要写到一半被切掉。\n'
    + '只能依据上面给出的 title 与 abstract 判断,不得使用任何外部知识,不得补充论文里没有写的内容。\n'
    + '主题若限定了某个具体含义或学科(例如「用户想找的是 AI 领域的 Transformer 神经网络架构」),'
    + '标题与摘要明显属于其他含义或其他学科的论文,relevance 必须给 0,不要因为它也命中了检索词就加分。\n'
    + '上面的论文可能是中文,也可能是英文;不论原文语种,reason_zh 与 summary_zh 一律用简体中文书写。\n'
    + 'abstract 为空字符串的论文:只依据 title 判断,relevance 同样取 0~3,不要因为缺少摘要而压低分数;'
    + 'summary_zh 仍要给出,但只能用中文复述标题本身的含义,不得推测研究方法、数据、实验或结论。\n'
    + 'summary_zh 里不要写「无摘要」「没有摘要」「仅依据标题」之类的话,页面已另有标注。';
}

function promptForTranslate(terms) {
  return '把下面这组英文学术检索术语逐个翻译成简体中文的标准学术术语,英文缩写要展开成完整中文术语。'
    + '只输出一个 JSON 对象,格式为 {"terms":[{"en":"...","zh":"..."}]},en 与输入完全一致、顺序一致,'
    + '不要解释、不要代码块。\n\n英文术语(JSON 数组):\n' + JSON.stringify(terms);
}

const TRANSLATE_REPAIR_PROMPT = '上一条回复不符合要求。请只重新输出一个 JSON 对象,'
  + '格式为 {"terms":[{"en":"...","zh":"..."}]},每个输入术语一条,en 与输入完全一致、顺序一致,'
  + 'zh 是简体中文标准学术术语(英文缩写展开成完整中文术语),不要任何其他文字。';

// 概念解析的本轮指令把输出契约再写一遍,并带上研究领域、补充说明与会话历史这三个判断依据。
function promptForResolve(text, field, history, note) {
  const context = [];
  context.push(field ? '用户选择的研究领域:' + field + '(判断含义时优先考虑该领域)。' : '用户没有选择研究领域。');
  if (note) context.push('用户对这次检索的补充说明:' + note + '(含义判断与检索词都要优先满足这条说明)。');
  if (history.length) context.push('本次会话之前检索过的词:' + JSON.stringify(history) + '(同一片会话里含义通常延续)。');
  return '把下面这个检索输入解析成它可能对应的含义,并给出每个含义的中英文检索词与继续检索的方向。'
    + '只输出一个 JSON 对象,格式为 {"senses":[{"label_zh":"...","probability":0到1,'
    + '"en_queries":[{"q":"...","level":"core或extra"}],"zh_queries":[{"q":"...","level":"core或extra"}],'
    + '"related_topics":[{"label_zh":"...","en_query":"...","zh_query":"..."}]}]},不要解释、不要代码块。\n'
    + context.join('\n') + '\n'
    + 'senses 按 probability 从高到低排列,概率相加等于 1;没有歧义时只给一个含义、概率为 1。\n'
    + 'label_zh 要带学科限定、用户一眼能看懂,例如「Transformer 神经网络架构(AI 模型)」「电力变压器(电气设备)」。\n'
    + 'en_queries 与 zh_queries 各不超过 6 个,其中 core 2~3 个:core 短而不带限定(如 "transformer"),'
    + 'extra 用该领域论文标题或摘要里真实常见的词(如 neural network、self-attention),'
    + '不要用 deep learning、machine learning 这类宽泛词做限定。检索宁可宽,漏检代价更高。\n'
    + 'zh_queries 用标准中文术语:缩写展开(LLM → 大语言模型)、口语换成规范术语(大模型 → 大语言模型)。\n'
    + 'related_topics 给 3~5 个与选定含义相关的方向,不要重复已列出的检索词。\n\n'
    + '检索输入:' + text;
}

const RESOLVE_REPAIR_PROMPT = '上一条回复不符合要求。请只重新输出一个 JSON 对象,'
  + '格式为 {"senses":[{"label_zh":"...","probability":0到1,"en_queries":[{"q":"...","level":"core或extra"}],'
  + '"zh_queries":[{"q":"...","level":"core或extra"}],"related_topics":[{"label_zh":"...","en_query":"...","zh_query":"..."}]}]},'
  + 'senses 按 probability 从高到低且概率相加等于 1,不要任何其他文字。';

// 概念解析:检索词的 level 与数量、概率归一都在服务端兜住,前端只按 core/extra 决定默认选中。
function readQueryList(value) {
  const list = Array.isArray(value) ? value : [];
  const seen = new Set();
  const items = [];
  for (const entry of list) {
    const q = typeof entry === 'string' ? entry
      : typeof entry?.q === 'string' ? entry.q : '';
    const cleaned = q.replace(/\s+/g, ' ').trim().slice(0, RESOLVE_QUERY_CHARS);
    if (!cleaned) continue;
    const lowered = cleaned.toLowerCase();
    if (seen.has(lowered)) continue;
    seen.add(lowered);
    const level = typeof entry === 'object' && String(entry?.level).toLowerCase() === 'extra' ? 'extra' : 'core';
    items.push({ q: cleaned, level });
    if (items.length >= RESOLVE_MAX_QUERIES) break;
  }
  // core 只有 1 个时把下一个补成 core,core 超过 3 个时把多出来的降级成 extra。
  let core = items.filter(item => item.level === 'core').length;
  for (const item of items) {
    if (core < RESOLVE_MIN_CORE && item.level === 'extra') { item.level = 'core'; core++; continue; }
    if (core > RESOLVE_MAX_CORE && item.level === 'core') { item.level = 'extra'; core--; }
  }
  return items;
}

function readRelatedTopics(value, takenQueries) {
  const list = Array.isArray(value) ? value : [];
  const topics = [];
  for (const entry of list) {
    const en = typeof entry?.en_query === 'string' ? entry.en_query.replace(/\s+/g, ' ').trim().slice(0, RESOLVE_QUERY_CHARS) : '';
    if (!en || takenQueries.has(en.toLowerCase())) continue;
    const zh = typeof entry?.zh_query === 'string' ? entry.zh_query.replace(/\s+/g, ' ').trim().slice(0, RESOLVE_QUERY_CHARS) : '';
    const label = typeof entry?.label_zh === 'string' ? entry.label_zh.replace(/\s+/g, ' ').trim().slice(0, RESOLVE_LABEL_CHARS) : '';
    topics.push({ label_zh: label || zh || en, en_query: en, zh_query: zh });
    takenQueries.add(en.toLowerCase());
    if (topics.length >= RESOLVE_MAX_RELATED) break;
  }
  return topics;
}

// 概率要么原样保留(两位小数),要么按名次兜底;最后一项吸收四舍五入的误差,保证相加正好为 1。
function normalizeProbabilities(senses) {
  const weights = senses.map((sense, index) => {
    const value = Number(sense.probability);
    if (isFinite(value) && value > 0 && value <= 1) return value;
    return 1 / (index + 1);
  });
  const sum = weights.reduce((total, value) => total + value, 0);
  const rounded = weights.map(value => Math.round(value / sum * 100) / 100);
  const drift = Math.round((1 - rounded.reduce((total, value) => total + value, 0)) * 100) / 100;
  rounded[0] = Math.round((rounded[0] + drift) * 100) / 100;
  return rounded;
}

function normalizeSenses(parsed) {
  const list = Array.isArray(parsed?.senses) ? parsed.senses : [];
  const senses = [];
  const allQueries = new Set();
  for (const entry of list) {
    const label = typeof entry?.label_zh === 'string' ? entry.label_zh.replace(/\s+/g, ' ').trim().slice(0, RESOLVE_LABEL_CHARS) : '';
    const enQueries = readQueryList(entry?.en_queries);
    if (!label || !enQueries.length) continue;
    const zhQueries = readQueryList(entry?.zh_queries);
    for (const item of enQueries) allQueries.add(item.q.toLowerCase());
    for (const item of zhQueries) allQueries.add(item.q.toLowerCase());
    senses.push({
      label_zh: label,
      probability: entry?.probability,
      en_queries: enQueries,
      zh_queries: zhQueries,
      related_topics: readRelatedTopics(entry?.related_topics, allQueries),
    });
    if (senses.length >= RESOLVE_MAX_SENSES) break;
  }
  if (!senses.length) return null;
  const probabilities = normalizeProbabilities(senses);
  senses.forEach((sense, index) => { sense.probability = probabilities[index]; });
  senses.sort((a, b) => b.probability - a.probability);
  return senses;
}

// 模型可能返回数组,也可能裹在代码块或多余文字里;取第一个括号配平的完整 JSON 值。
function scanJsonValue(text, from) {
  const stack = [];
  let inString = false;
  let escaped = false;
  for (let index = from; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (char === '{' || char === '[') { stack.push(char); continue; }
    if (char !== '}' && char !== ']') continue;
    if (stack[stack.length - 1] !== (char === '}' ? '{' : '[')) return undefined;
    stack.pop();
    if (stack.length) continue;
    try {
      return JSON.parse(text.slice(from, index + 1));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function extractJson(text) {
  if (typeof text !== 'string' || !text) return null;
  let tried = 0;
  for (let index = 0; index < text.length && tried < 24; index++) {
    if (text[index] !== '{' && text[index] !== '[') continue;
    tried++;
    const value = scanJsonValue(text, index);
    if (value !== undefined && value !== null) return value;
  }
  return null;
}

/* 流式增量里尽早取出「第一个含义」的某个字段:键后第一个完整值即可,不等整段 JSON 闭合。
   只用于提前下发 meaning/terms/suggest 的渐进提示,最终结果仍以 done 的完整解析为准。 */
function skipToValue(text, key) {
  const at = text.indexOf('"' + key + '"');
  if (at < 0) return -1;
  let index = at + key.length + 2;
  while (index < text.length && /\s/.test(text[index])) index++;
  if (text[index] !== ':') return -1;
  index++;
  while (index < text.length && /\s/.test(text[index])) index++;
  return index;
}

function firstJsonString(text, key) {
  const start = skipToValue(text, key);
  if (start < 0 || text[start] !== '"') return null;
  let escaped = false;
  for (let index = start + 1; index < text.length; index++) {
    const char = text[index];
    if (escaped) { escaped = false; continue; }
    if (char === '\\') { escaped = true; continue; }
    if (char === '"') {
      try { return JSON.parse(text.slice(start, index + 1)); } catch { return null; }
    }
  }
  return null;
}

function firstJsonNumber(text, key) {
  const start = skipToValue(text, key);
  if (start < 0) return null;
  // 必须后接分隔符才算写完,避免把 0. 当成 0 提前下发
  const match = /^-?\d+(?:\.\d+)?(?=[,}\]\s])/.exec(text.slice(start));
  return match ? Number(match[0]) : null;
}

function firstJsonArray(text, key) {
  const start = skipToValue(text, key);
  if (start < 0 || text[start] !== '[') return null;
  const value = scanJsonValue(text, start);
  return Array.isArray(value) ? value : null;
}

/* 缓存命中时瞬间回放四个事件,形状与流式版逐字段一致,前端无需区分命中与否。 */
function replayResolveEvents(senses, model, cached) {
  const first = senses[0] || {};
  const decoder = new TextDecoder();
  const frames = [
    encodeSSE('meaning', { label: first.label_zh || '', probability: Number(first.probability) || 0 }),
    encodeSSE('terms', {
      en: Array.isArray(first.en_queries) ? first.en_queries : [],
      zh: Array.isArray(first.zh_queries) ? first.zh_queries : [],
    }),
    encodeSSE('suggest', { related: Array.isArray(first.related_topics) ? first.related_topics : [] }),
    encodeSSE('done', { ok: true, senses, model, repaired: false, cached }),
  ];
  return frames.map(frame => decoder.decode(frame)).join('');
}

function normalizeKeywords(parsed) {
  const list = Array.isArray(parsed?.keywords) ? parsed.keywords : [];
  const keywords = [];
  for (const item of list) {
    const en = typeof item?.en === 'string' ? item.en.replace(/\s+/g, ' ').trim() : '';
    const zh = typeof item?.zh === 'string' ? item.zh.replace(/\s+/g, ' ').trim() : '';
    if (!en || en.length > 160) continue;
    if (keywords.some(existing => existing.en.toLowerCase() === en.toLowerCase())) continue;
    keywords.push({ en, zh: zh.slice(0, 160) });
    if (keywords.length >= MAX_KEYWORDS) break;
  }
  return keywords.length >= MIN_KEYWORDS ? keywords : null;
}

const CJK_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

// 模型偶尔会改写 en 或把中文译成英文:先按 en 精确/归一化匹配,
// 剩下没配上的按输入顺序用未匹配的译名补齐,译名本身必须含中文才算数。
function normalizeTerms(parsed, requested) {
  const list = Array.isArray(parsed?.terms) ? parsed.terms
    : Array.isArray(parsed) ? parsed
    : Array.isArray(parsed?.keywords) ? parsed.keywords : [];
  const normalized = (value) => String(value).replace(/\s+/g, ' ').trim().toLowerCase();
  const offered = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const en = typeof item.en === 'string' ? item.en.replace(/\s+/g, ' ').trim().slice(0, TRANSLATE_TERM_CHARS) : '';
    const zh = typeof item.zh === 'string' ? item.zh.replace(/\s+/g, ' ').trim().slice(0, TRANSLATE_ZH_CHARS) : '';
    if (!zh || !CJK_PATTERN.test(zh)) continue;
    offered.push({ en, zh, used: false });
  }
  if (!offered.length) return null;

  const terms = requested.map(en => {
    const key = normalized(en);
    const hit = offered.find(item => !item.used && item.en && normalized(item.en) === key)
      || offered.find(item => !item.used && !item.en);
    if (!hit) return null;
    hit.used = true;
    return { en, zh: hit.zh };
  });
  const leftover = offered.filter(item => !item.used);
  let cursor = 0;
  const result = terms.map((term, index) => {
    if (term) return term;
    if (cursor >= leftover.length) return null;
    return { en: requested[index], zh: leftover[cursor++].zh };
  });
  const filled = result.filter(Boolean);
  return filled.length ? filled : null;
}

// 尽力而为的单实例限流;公开站点的分布式配额需要独立的基础设施,不在此假装。
function createLimiter(limit, windowMs) {
  const hits = [];
  return function allowed() {
    const now = Date.now();
    while (hits.length && now - hits[0] > windowMs) hits.shift();
    if (hits.length >= limit) return false;
    hits.push(now);
    return true;
  };
}

export function createHandler({ client, rateLimit = createLimiter(30, 60000), storage = null } = {}) {
  const cloud = client || createCloudAgentsClient({ origin: CLOUD_API_ORIGIN, timeoutMs: 20000 });
  const bindings = new Map();
  const pendingBindings = new Map();
  let pendingEnvironment = null;
  const openAlexRateLimit = createLimiter(300, 60000);

  /* 示例检索缓存:只缓存前端标记 ex=1 的请求,内容仍来自真实调用,不预写死任何数据。
     存到站点 Storage,24 小时内同样的输入直接命中,避免评委反复点击消耗共用额度。
     缓存里只有公开的检索结果与分析结论,不含任何用户私有数据;读写失败一律回落为正常调用。 */
  const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
  const CACHE_PREFIX = 'cache/v1/';
  const CACHE_MAX_BYTES = 4 * 1024 * 1024;
  async function cacheRead(key) {
    if (!storage) return null;
    try {
      const file = await storage.download(CACHE_PREFIX + key + '.json');
      if (!file.ok) return null;
      const entry = await file.json();
      if (!entry || typeof entry.t !== 'number' || Date.now() - entry.t > CACHE_TTL_MS) return null;
      return entry.v;
    } catch { return null; }
  }
  async function cacheWrite(key, value) {
    if (!storage) return;
    try {
      const bytes = new TextEncoder().encode(JSON.stringify({ t: Date.now(), v: value }));
      if (bytes.length > CACHE_MAX_BYTES) return;
      await storage.upload(CACHE_PREFIX + key + '.json', bytes, { contentType: 'application/json', upsert: true });
    } catch { /* 缓存写失败不影响这次检索 */ }
  }
  function cacheKeyPayload(payload) {
    const clean = Object.assign({}, payload);
    delete clean.ex;
    return canonical(clean);
  }
  /* JSON 类动作的缓存包装:读一次 body 算键,未命中再把 body 交回原处理函数。
     这些动作都不使用 request.signal,克隆请求不带信号也不影响超时控制。 */
  async function withCache(request, action, maxBytes, inner) {
    const body = await readJsonBody(request, maxBytes);
    if (body.error) return json({ ok: false, error: body.error }, 400);
    const payload = body.payload;
    const example = payload && payload.ex === 1;
    let key = null;
    if (example) {
      key = action + ':' + await digest(cacheKeyPayload(payload));
      const hit = await cacheRead(key);
      if (hit) return json(hit);
    }
    const clone = new Request(request.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const res = await inner(clone);
    if (example && key && res.ok) {
      try {
        const data = await res.clone().json();
        if (data && data.ok === true) await cacheWrite(key, data);
      } catch { /* 响应不是 JSON 就不缓存 */ }
    }
    return res;
  }

  // 模型别名不透明,选取需要证据;这里只投影目录里的公开标量字段,不记录上游完整响应。
  function catalogProbe(model) {
    const probe = { id: model.id };
    for (const key of ['name', 'provider', 'vendor', 'family', 'description', 'reasoning', 'enabled', 'status']) {
      const value = model[key];
      if (typeof value === 'string' || typeof value === 'boolean') probe[key] = String(value).slice(0, 80);
    }
    return probe;
  }

  async function pickModel() {
    const listed = await cloud.request('/api/v1/cloud/models');
    const data = Array.isArray(listed?.data) ? listed.data : [];
    const usable = data.filter(model => model && typeof model.id === 'string'
      && !model.archived_at && model.enabled !== false && model.status !== 'disabled');
    if (!usable.length) throw new CloudAgentsError('ai_model_unavailable', 503, 'rejected');
    const preferred = PREFERRED_MODEL ? usable.find(model => model.id === PREFERRED_MODEL) : null;
    const chosen = preferred || usable.slice().sort((a, b) => (a.id < b.id ? -1 : 1))[0];
    console.error(JSON.stringify({
      event: 'model_catalog',
      preferred: PREFERRED_MODEL || null,
      chosen: chosen.id,
      fallback_used: !preferred && !!PREFERRED_MODEL,
      catalog: usable.slice(0, 20).map(catalogProbe),
    }));
    return { id: chosen.id, all: usable.map(model => model.id).slice(0, 50) };
  }

  // 资源身份由元数据在云端可重入地找回:命中即用;重复命中按创建时间最早收敛,
  // 避免没有持久化记录时永久停在冲突态。Agent 创建带幂等键,跨实例只会落一份。
  async function ensureResource(kind, definition, idempotencyKey) {
    function resource(id, version) {
      if (typeof id !== 'string' || !id) throw new CloudAgentsError('ai_response_invalid', 503, 'unknown');
      if (kind === 'agents' && (!Number.isInteger(version) || version < 1)) {
        throw new CloudAgentsError('ai_response_invalid', 503, 'unknown');
      }
      return { id, version };
    }
    const body = JSON.parse(JSON.stringify(definition));
    const fingerprint = await digest(canonical(body));
    body.metadata = { ...body.metadata, qsites_scope: APPLICATION_SCOPE, qsites_kind: kind, qsites_config: fingerprint };
    const matches = await cloud.findResources(kind, body.metadata);
    if (matches.length > 1) {
      matches.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || ''))
        || String(a.id).localeCompare(String(b.id)));
    }
    if (matches.length >= 1) return resource(matches[0].id, matches[0].version);
    const created = await cloud.request(`/api/v1/cloud/${kind}`, {
      method: 'POST', body, ...(idempotencyKey ? { idempotencyKey } : {}),
    });
    return resource(created?.id, created?.version);
  }

  async function ensureEnvironment() {
    if (!pendingEnvironment) {
      pendingEnvironment = ensureResource('environments',
        { name: ENVIRONMENT_NAME, config: { type: 'cloud' }, metadata: { app: 'literature-search', purpose: 'keyword-expansion' } })
        .catch(error => { pendingEnvironment = null; throw error; });
    }
    return pendingEnvironment;
  }

  // 并行批次共用一份绑定:同一 purpose 只有一次 Agent 创建,环境为两个 Agent 共用。
  async function ensureBinding(purposeKey) {
    const definition = AGENT_DEFS[purposeKey];
    if (bindings.has(purposeKey)) return bindings.get(purposeKey);
    let pending = pendingBindings.get(purposeKey);
    if (!pending) {
      pending = (async () => {
        const model = await pickModel();
        const environment = await ensureEnvironment();
        const key = `sites-agent-${APPLICATION_SCOPE}-${await digest(canonical({ name: definition.name, model: model.id, system: definition.system }))}`;
        const agent = await ensureResource('agents',
          { name: definition.name, model: model.id, system: definition.system, metadata: { app: 'literature-search', purpose: definition.purpose } }, key);
        const binding = {
          agent: { type: 'agent', id: agent.id, version: agent.version },
          environment_id: environment.id,
          model: model.id,
        };
        bindings.set(purposeKey, binding);
        return binding;
      })().finally(() => { pendingBindings.delete(purposeKey); });
      pendingBindings.set(purposeKey, pending);
    }
    return pending;
  }

  // 只读列表接口;分页在预算内遍历,扫描不完整不等于没有回答。
  async function listEvents(sessionId) {
    const events = [];
    let cursor;
    for (let page = 0; page < MAX_EVENT_PAGES; page++) {
      const listed = await cloud.request(`/api/v1/cloud/sessions/${sessionId}/events?order=asc&limit=100`
        + (cursor ? `&page=${encodeURIComponent(cursor)}` : ''));
      const batch = Array.isArray(listed?.data) ? listed.data : Array.isArray(listed?.events) ? listed.events : null;
      if (!batch) throw new CloudAgentsError('ai_response_invalid', 503, 'unknown');
      events.push(...batch);
      if (listed?.has_more !== true || typeof listed.next_page !== 'string' || !listed.next_page) return events;
      cursor = listed.next_page;
    }
    return events;
  }

  function diagnose(sessionId, events, phase) {
    // 只记录事件类型计数,不记录内容、参数或凭据;供 Owner 日志排查使用。
    const types = Object.create(null);
    for (const event of events) types[typeof event?.type === 'string' ? event.type : 'unknown'] = (types[typeof event?.type === 'string' ? event.type : 'unknown'] || 0) + 1;
    console.error(JSON.stringify({ event: 'agent_turn_wait', sessionId, phase, types }));
  }

  // skip:会话里已经出现过的回答条数;纠正重试时用它跳过上一轮的旧回答。
  // globalDeadline 是所有尝试共享的绝对上限,避免纠正重试把总耗时推过请求预算。
  async function waitForAnswer(sessionId, baseMs, capMs, skip, globalDeadline) {
    const startedAt = Date.now();
    const hardLimit = Math.min(startedAt + capMs, globalDeadline);
    let deadline = Math.min(startedAt + baseMs, hardLimit);
    let previous = '';
    let previousAt = 0;
    let lastCount = -1;
    while (true) {
      const events = await listEvents(sessionId);
      if (events.some(event => typeof event?.type === 'string' && /(^|\.)error$/.test(event.type))) {
        diagnose(sessionId, events, 'error_event');
        throw new CloudAgentsError('ai_run_failed', 503, 'rejected');
      }
      const answers = events.filter(event => event?.type === 'agent.message').map(eventText).filter(Boolean);
      const fresh = answers.slice(skip);
      const latest = fresh.length ? fresh[fresh.length - 1] : '';
      if (latest) {
        // 连续两次读到同一段文本才认为输出完成,避免取到进行中的半截回答。
        if (latest === previous && Date.now() - previousAt >= STABLE_CONFIRM_MS - POLL_INTERVAL_MS) {
          return { text: latest, answerCount: answers.length };
        }
        previous = latest;
        previousAt = Date.now();
      }
      if (Date.now() >= deadline) {
        if (latest) {
          diagnose(sessionId, events, 'budget_with_candidate');
          return { text: latest, answerCount: answers.length };
        }
        // 事件仍在增长说明回答还在生成,在上限内续等一轮。
        if (events.length !== lastCount && deadline < hardLimit) {
          lastCount = events.length;
          deadline = Math.min(hardLimit, Date.now() + POLL_INTERVAL_MS * 4);
          await sleep(POLL_INTERVAL_MS);
          continue;
        }
        diagnose(sessionId, events, 'budget_exhausted');
        throw new CloudAgentsError('ai_timeout', 504, 'unknown');
      }
      await sleep(Math.max(200, Math.min(POLL_INTERVAL_MS, deadline - Date.now())));
    }
  }

  async function readJsonBody(request, maxBytes) {
    if (!String(request.headers.get('content-type') || '').toLowerCase().includes('application/json')) {
      return { error: 'invalid_request' };
    }
    let raw;
    try {
      raw = await request.text();
    } catch {
      return { error: 'invalid_request' };
    }
    if (!raw || new TextEncoder().encode(raw).length > maxBytes) return { error: 'invalid_request' };
    try {
      return { payload: JSON.parse(raw) };
    } catch {
      return { error: 'invalid_request' };
    }
  }

  /* 一次会话只服务一个动作;关键词扩展与术语翻译各开自己的会话,
     回答不会串到别的请求。精筛走 screenStream,自己开会话并接事件流。
     预算从进入这一步就计时:冷启动建资源也要扣掉这段时间,避免被网关截断。 */
  /* 应用级 Secret:名字在 prepare_site.secretNames 里声明,值由站点设置里填。
     没填 LLM_API_KEY 就回落到原来的 Cloud Agents 路径,两条路都不通时报 service_not_configured。 */
  function readSecret(name) {
    try {
      const value = globalThis.Deno?.env?.get(name);
      return typeof value === 'string' ? value : '';
    } catch { return ''; }
  }

  function llmConfig() {
    return readLlmConfig(readSecret);
  }

  /* 解析失败时只记长度与首尾片段:足以区分「被截断」「包了代码块」「结构不符」,
     又不把整段模型输出写进日志。 */
  function diagnoseAnswer(purposeKey, phase, text) {
    const value = typeof text === 'string' ? text : '';
    console.error(JSON.stringify({
      event: 'llm_parse_failed',
      purpose: purposeKey,
      phase,
      chars: value.length,
      head: value.slice(0, 120),
      tail: value.slice(-80),
    }));
  }

  async function askAgent({ purposeKey, prompt, repairPrompt, budgets, parse }) {
    const config = llmConfig();
    if (config.key) return askLlm({ purposeKey, prompt, repairPrompt, budgets, parse }, config);
    return askCloudAgent({ purposeKey, prompt, repairPrompt, budgets, parse });
  }

  /* 配了自己的 OpenAI 兼容 key 时走这里:一次补全拿到回答,不符合 JSON 契约再补一次纠正。
     和 Cloud Agents 路径共用 AGENT_DEFS 里的系统提示词与各动作的解析函数。 */
  async function askLlm({ purposeKey, prompt, repairPrompt, budgets, parse }, config) {
    const definition = AGENT_DEFS[purposeKey];
    if (!definition) throw new LlmError('llm_not_configured', 503, 'unknown');
    const deadline = Date.now() + budgets.total;
    const answer = await llmComplete({
      config,
      system: definition.system,
      prompt,
      deadlineMs: Math.min(budgets.total, budgets.waitCap),
    });
    const value = parse(answer);
    if (value) return { value, model: config.model, repaired: false };
    diagnoseAnswer(purposeKey, 'first', answer);
    if (!repairPrompt || deadline - Date.now() < budgets.minRepairWindow) return null;
    const repaired = await llmComplete({
      config,
      system: definition.system,
      prompt: prompt + '\n\n' + repairPrompt,
      deadlineMs: Math.min(budgets.repairCap, Math.max(1000, deadline - Date.now())),
    });
    const fixed = parse(repaired);
    if (!fixed) diagnoseAnswer(purposeKey, 'repair', repaired);
    return fixed ? { value: fixed, model: config.model, repaired: true } : null;
  }

  async function askCloudAgent({ purposeKey, prompt, repairPrompt, budgets, parse }) {
    const startedAt = Date.now();
    const definition = AGENT_DEFS[purposeKey];
    const current = await ensureBinding(purposeKey);
    const session = await cloud.request('/api/v1/cloud/sessions', {
      method: 'POST',
      body: {
        agent: current.agent,
        environment_id: current.environment_id,
        title: definition.purpose,
        metadata: { app: 'literature-search', purpose: definition.purpose },
      },
    });
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || !/^sess_[A-Za-z0-9_-]+$/.test(sessionId)) {
      throw new CloudAgentsError('ai_response_invalid', 503, 'unknown');
    }
    function send(text) {
      return cloud.request(`/api/v1/cloud/sessions/${sessionId}/events`, {
        method: 'POST',
        body: { events: [{ type: 'user.message', content: [{ type: 'text', text }] }] },
      });
    }

    await send(prompt);
    // 回答不符合 JSON 契约时,在同一会话里补一次纠正指令,而不是直接放弃。
    const globalDeadline = startedAt + budgets.total;
    let skip = 0;
    for (let attempt = 0; attempt <= REPAIR_ATTEMPTS; attempt++) {
      if (attempt > 0 && globalDeadline - Date.now() < budgets.minRepairWindow) break;
      if (attempt > 0) await send(repairPrompt);
      const window = attempt === 0 ? [budgets.wait, budgets.waitCap] : [budgets.repair, budgets.repairCap];
      let answer;
      try {
        answer = await waitForAnswer(sessionId, window[0], window[1], skip, globalDeadline);
      } catch (error) {
        // 上一轮明明有回答却不符合契约,纠正轮又没等到新回答:
        // 这是输出问题,不能报成服务超时,否则前端提示会把用户引向错误的方向。
        if (attempt > 0 && error instanceof CloudAgentsError && error.code === 'ai_timeout') break;
        throw error;
      }
      skip = answer.answerCount;
      const value = parse(answer.text);
      if (value) return { value, model: current.model, repaired: attempt > 0 };
    }
    return null;
  }

  async function expand(request) {
    if (!rateLimit()) return json({ ok: false, error: 'rate_limited' }, 429);
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (body.error) return json({ ok: false, error: body.error }, 400);
    const text = typeof body.payload?.text === 'string' ? body.payload.text.replace(/\s+/g, ' ').trim() : '';
    if (!text) return json({ ok: false, error: 'empty_input' }, 400);
    if (text.length > MAX_INPUT_CHARS) return json({ ok: false, error: 'input_too_long' }, 400);

    const outcome = await askAgent({
      purposeKey: 'expand',
      prompt: promptFor(text),
      repairPrompt: REPAIR_PROMPT,
      budgets: {
        total: TOTAL_BUDGET_MS, wait: WAIT_BUDGET_MS, waitCap: WAIT_HARD_LIMIT_MS,
        repair: REPAIR_BUDGET_MS, repairCap: REPAIR_HARD_LIMIT_MS, minRepairWindow: MIN_REPAIR_WINDOW_MS,
      },
      parse: answer => normalizeKeywords(extractJson(answer)),
    });
    if (!outcome) return json({ ok: false, error: 'model_output_invalid' }, 502);
    return json({ ok: true, keywords: outcome.value, model: outcome.model, repaired: outcome.repaired });
  }

  /* 概念解析:一次调用同时得到含义、概率、中英文检索词与推荐方向。
     研究领域与会话历史由前端带上,只作为判断依据,不影响输出结构。 */
  async function resolve(request) {
    if (!rateLimit()) return json({ ok: false, error: 'rate_limited' }, 429);
    const body = await readJsonBody(request, RESOLVE_MAX_BODY_BYTES);
    if (body.error) return json({ ok: false, error: body.error }, 400);
    const text = typeof body.payload?.text === 'string' ? body.payload.text.replace(/\s+/g, ' ').trim() : '';
    if (!text) return json({ ok: false, error: 'empty_input' }, 400);
    if (text.length > MAX_INPUT_CHARS) return json({ ok: false, error: 'input_too_long' }, 400);
    const field = typeof body.payload?.field === 'string' ? body.payload.field.replace(/\s+/g, ' ').trim().slice(0, RESOLVE_FIELD_CHARS) : '';
    const note = typeof body.payload?.note === 'string' ? body.payload.note.replace(/\s+/g, ' ').trim().slice(0, RESOLVE_NOTE_CHARS) : '';
    const history = (Array.isArray(body.payload?.history) ? body.payload.history : [])
      .filter(item => typeof item === 'string' && item.trim())
      .map(item => item.replace(/\s+/g, ' ').trim().slice(0, 120))
      .slice(0, RESOLVE_MAX_HISTORY);

    /* 常见词缓存:键只取词本身 + 领域 + 备注,不带会话历史。
       同一个常见词(如 transformer)的含义集合跨用户基本稳定,历史只影响概率排序;
       缓存命中后挑选器仍给出全部含义供用户选择,因此可以安全地跨会话复用,把首结果时间压到秒级。
       键先归一化(大小写/全角/空白变体并成一条),再带版本号,避免重复调用共用额度。 */
    const cacheId = 'resolve:' + RESOLVE_CACHE_VERSION + ':' + await digest(canonical({
      text: normalizeCacheText(text), field: normalizeCacheText(field), note: normalizeCacheText(note),
    }));
    const hit = await cacheRead(cacheId);
    if (hit && Array.isArray(hit.senses) && hit.senses.length) {
      return json({ ok: true, senses: hit.senses, model: hit.model || '', repaired: false, cached: true });
    }

    const outcome = await askAgent({
      purposeKey: 'resolve',
      prompt: promptForResolve(text, field, history, note),
      repairPrompt: RESOLVE_REPAIR_PROMPT,
      budgets: {
        total: TOTAL_BUDGET_MS, wait: WAIT_BUDGET_MS, waitCap: WAIT_HARD_LIMIT_MS,
        repair: REPAIR_BUDGET_MS, repairCap: REPAIR_HARD_LIMIT_MS, minRepairWindow: MIN_REPAIR_WINDOW_MS,
      },
      parse: answer => normalizeSenses(extractJson(answer)),
    });
    if (!outcome) return json({ ok: false, error: 'model_output_invalid' }, 502);
    void cacheWrite(cacheId, { senses: outcome.value, model: outcome.model });
    return json({ ok: true, senses: outcome.value, model: outcome.model, repaired: outcome.repaired });
  }

  /* 概念解析流式版:边收模型增量边下发 meaning/terms/suggest,done 给完整结果。
     命中缓存瞬间回放四事件;done 的 payload 与旧 json 版完全一致,前端直接复用 readSenses。
     仅在配了自己的 LLM key 时启用;Cloud Agents 路径仍走旧 resolve 的 json 响应。 */
  async function resolveStream(request) {
    if (!rateLimit()) return json({ ok: false, error: 'rate_limited' }, 429);
    const body = await readJsonBody(request, RESOLVE_MAX_BODY_BYTES);
    if (body.error) return json({ ok: false, error: body.error }, 400);
    const text = typeof body.payload?.text === 'string' ? body.payload.text.replace(/\s+/g, ' ').trim() : '';
    if (!text) return json({ ok: false, error: 'empty_input' }, 400);
    if (text.length > MAX_INPUT_CHARS) return json({ ok: false, error: 'input_too_long' }, 400);
    const field = typeof body.payload?.field === 'string' ? body.payload.field.replace(/\s+/g, ' ').trim().slice(0, RESOLVE_FIELD_CHARS) : '';
    const note = typeof body.payload?.note === 'string' ? body.payload.note.replace(/\s+/g, ' ').trim().slice(0, RESOLVE_NOTE_CHARS) : '';
    const history = (Array.isArray(body.payload?.history) ? body.payload.history : [])
      .filter(item => typeof item === 'string' && item.trim())
      .map(item => item.replace(/\s+/g, ' ').trim().slice(0, 120))
      .slice(0, RESOLVE_MAX_HISTORY);

    const cacheId = 'resolve:' + RESOLVE_CACHE_VERSION + ':' + await digest(canonical({
      text: normalizeCacheText(text), field: normalizeCacheText(field), note: normalizeCacheText(note),
    }));
    const sseHeaders = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    };
    const hit = await cacheRead(cacheId);
    if (hit && Array.isArray(hit.senses) && hit.senses.length) {
      return new Response(replayResolveEvents(hit.senses, hit.model || '', true), { status: 200, headers: sseHeaders });
    }

    const config = llmConfig();
    const prompt = promptForResolve(text, field, history, note);
    const lifetime = new AbortController();
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    let chain = Promise.resolve();
    function emit(event, data) {
      chain = chain.then(() => writer.write(encodeSSE(event, data)).catch(() => {}));
      return chain;
    }
    request.signal?.addEventListener('abort', () => lifetime.abort(), { once: true });
    const heartbeat = setInterval(() => { emit('ping', { ok: true }); }, RESOLVE_STREAM_HEARTBEAT_MS);
    const deadline = setTimeout(() => lifetime.abort(), RESOLVE_STREAM_LIFETIME_MS);
    let collected = '';
    let meaningSent = false;
    let termsSent = false;
    let suggestSent = false;
    let firstEn = [];
    let firstZh = [];

    // 第一个含义的字段一写完就下发,不等其余含义;done 仍以完整解析为准。
    function feed(value) {
      if (!meaningSent) {
        const label = firstJsonString(value, 'label_zh');
        const probability = firstJsonNumber(value, 'probability');
        if (label && probability !== null) {
          meaningSent = true;
          emit('meaning', { label: label.replace(/\s+/g, ' ').trim().slice(0, RESOLVE_LABEL_CHARS), probability });
        }
      }
      if (!termsSent) {
        const enRaw = firstJsonArray(value, 'en_queries');
        const zhRaw = firstJsonArray(value, 'zh_queries');
        if (enRaw && zhRaw) {
          const en = readQueryList(enRaw);
          const zh = readQueryList(zhRaw);
          if (en.length) {
            termsSent = true;
            firstEn = en;
            firstZh = zh;
            emit('terms', { en, zh });
          }
        }
      }
      if (!suggestSent) {
        const relatedRaw = firstJsonArray(value, 'related_topics');
        if (relatedRaw) {
          const taken = new Set();
          firstEn.forEach(item => taken.add(item.q.toLowerCase()));
          firstZh.forEach(item => taken.add(item.q.toLowerCase()));
          suggestSent = true;
          emit('suggest', { related: readRelatedTopics(relatedRaw, taken) });
        }
      }
    }

    const run = async () => {
      const startedAt = Date.now();
      try {
        await llmStream({
          config,
          system: RESOLVE_SYSTEM_PROMPT,
          prompt,
          signal: lifetime.signal,
          deadlineMs: WAIT_BUDGET_MS,
          options: RESOLVE_LLM_OPTIONS,
          onDelta: (chunk) => { collected += chunk; feed(collected); },
        });
        let senses = normalizeSenses(extractJson(collected));
        let repaired = false;
        if (!senses) {
          diagnoseAnswer('resolve', 'first', collected);
          const remaining = RESOLVE_STREAM_LIFETIME_MS - (Date.now() - startedAt) - 1000;
          if (remaining >= MIN_REPAIR_WINDOW_MS) {
            const answer = await llmComplete({
              config,
              system: RESOLVE_SYSTEM_PROMPT,
              prompt: prompt + '\n\n' + RESOLVE_REPAIR_PROMPT,
              signal: lifetime.signal,
              deadlineMs: Math.min(REPAIR_HARD_LIMIT_MS, remaining),
              options: RESOLVE_LLM_OPTIONS,
            });
            senses = normalizeSenses(extractJson(answer));
            repaired = true;
            if (!senses) diagnoseAnswer('resolve', 'repair', answer);
          }
        }
        if (!senses) { emit('error', { ok: false, error: 'model_output_invalid' }); return; }
        void cacheWrite(cacheId, { senses, model: config.model });
        emit('done', { ok: true, senses, model: config.model, repaired, cached: false });
      } catch (error) {
        const known = error instanceof CloudAgentsError || error instanceof LlmError;
        emit('error', { ok: false, error: known ? error.code : 'ai_service_unavailable' });
      } finally {
        clearInterval(heartbeat);
        clearTimeout(deadline);
        lifetime.abort();
        await chain.catch(() => {});
        await writer.close().catch(() => {});
      }
    };
    void run();
    return new Response(readable, { status: 200, headers: sseHeaders });
  }

  function readScreenRequest(payload) {
    const topic = typeof payload?.topic === 'string' ? payload.topic.replace(/\s+/g, ' ').trim().slice(0, SCREEN_MAX_TOPIC) : '';
    if (!topic) return { error: 'empty_input' };
    const incoming = Array.isArray(payload?.works) ? payload.works : null;
    if (!incoming || !incoming.length || incoming.length > SCREEN_MAX_WORKS) return { error: 'invalid_request' };
    const seen = new Set();
    const works = [];
    for (const item of incoming) {
      const id = typeof item?.id === 'string' ? item.id.trim() : '';
      const title = typeof item?.title === 'string' ? item.title.replace(/\s+/g, ' ').trim().slice(0, SCREEN_MAX_TITLE) : '';
      const abstract = typeof item?.abstract === 'string' ? item.abstract.replace(/\s+/g, ' ').trim().slice(0, SCREEN_MAX_ABSTRACT) : '';
      if (!/^W\d{1,16}$/.test(id) || seen.has(id) || (!title && !abstract)) return { error: 'invalid_request' };
      seen.add(id);
      works.push({ id, title, abstract });
    }
    return { topic, works };
  }

  // 无摘要的论文只依据标题评分,分数不压低;解读同样保留,前端按「仅依据标题」标注。
  function normalizeVerdict(item, requested) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    const work = requested.get(id);
    if (!work) return null;
    const score = Number(item?.relevance);
    if (!Number.isInteger(score) || score < 0 || score > 3) return null;
    const reason = typeof item?.reason_zh === 'string' ? item.reason_zh.replace(/\s+/g, ' ').trim().slice(0, SCREEN_REASON_LIMIT) : '';
    const summary = typeof item?.summary_zh === 'string' ? item.summary_zh.replace(/\s+/g, ' ').trim().slice(0, SCREEN_SUMMARY_LIMIT) : '';
    return {
      id,
      relevance: score,
      reason_zh: reason || null,
      summary_zh: summary || null,
    };
  }

  /* 流式增量里既可能是「每行一个对象」,也可能仍是系统提示词要求的 JSON 数组:
     只要大括号配平就能取出一条完整结论,没闭合的那条留给下一段增量。 */
  function completeObjects(text) {
    const objects = [];
    let index = 0;
    while (index < text.length) {
      const start = text.indexOf('{', index);
      if (start < 0) break;
      let depth = 0;
      let inString = false;
      let escaped = false;
      let end = -1;
      for (let cursor = start; cursor < text.length; cursor++) {
        const char = text[cursor];
        if (inString) {
          if (escaped) escaped = false;
          else if (char === '\\') escaped = true;
          else if (char === '"') inString = false;
          continue;
        }
        if (char === '"') inString = true;
        else if (char === '{') depth++;
        else if (char === '}') { depth--; if (!depth) { end = cursor; break; } }
      }
      if (end < 0) break;          // 这一篇还没写完
      try { objects.push(JSON.parse(text.slice(start, end + 1))); } catch { /* 正文里的杂散文字,跳过 */ }
      index = end + 1;
    }
    return objects;
  }

  function deltaText(event) {
    const delta = event?.delta;
    const text = delta?.content?.text ?? delta?.text;
    return typeof text === 'string' ? text : '';
  }

  /* 一次请求评估一批论文:先接上游事件流再发指令,以免漏掉最早的增量;
     每解析出一条结论就下发一条 verdict 帧,浏览器逐篇更新卡片,不等整批。 */
  async function screenStream(request) {
    if (!rateLimit()) return json({ ok: false, error: 'rate_limited' }, 429);
    const body = await readJsonBody(request, SCREEN_MAX_BODY_BYTES);
    if (body.error) return json({ ok: false, error: body.error }, 400);
    const input = readScreenRequest(body.payload);
    if (input.error) return json({ ok: false, error: input.error }, 400);

    // 按篇缓存结论:同一主题下同一篇论文(标题+摘要)24h 内复用,减少重复调用、稳定重试。
    // 缓存里只有公开论文的分析结论,不含用户私有数据;读写失败一律回落为正常调用。
    const sseHeaders = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    };
    const keys = await Promise.all(input.works.map(work =>
      digest(canonical({ topic: input.topic, title: work.title, abstract: work.abstract })).then(hash => 'sv:' + hash)));
    const hits = await Promise.all(keys.map(key => cacheRead(key)));
    const cached = [];
    const uncached = [];
    input.works.forEach((work, index) => {
      const hit = hits[index];
      if (hit && hit.id === work.id && Number.isInteger(hit.relevance)) cached.push(hit);
      else uncached.push({ work, key: keys[index] });
    });

    // 整批都命中缓存:直接回放,不调用大模型。
    if (!uncached.length) {
      const decoder = new TextDecoder();
      const replay = cached.map(verdict => decoder.decode(encodeSSE('verdict', verdict))).join('')
        + decoder.decode(encodeSSE('done', { ok: true, received: cached.map(verdict => verdict.id), missing: [] }));
      return new Response(replay, { status: 200, headers: sseHeaders });
    }

    const pendingWorks = uncached.map(entry => entry.work);
    const requested = new Map(pendingWorks.map(work => [work.id, work]));
    const keyById = new Map(uncached.map(entry => [entry.work.id, entry.key]));
    const emitted = new Set();
    const lifetime = new AbortController();
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();

    // 写入串行化:慢客户端的回压会自然拖住上游,心跳帧不会和结论帧交错。
    let chain = Promise.resolve();
    function emit(event, data) {
      chain = chain.then(() => writer.write(encodeSSE(event, data)).catch(() => {}));
      return chain;
    }
    function remainder() {
      return pendingWorks.filter(work => !emitted.has(work.id)).map(work => work.id);
    }

    request.signal?.addEventListener('abort', () => lifetime.abort(), { once: true });
    const heartbeat = setInterval(() => { emit('ping', { ok: true }); }, SCREEN_HEARTBEAT_MS);
    const deadline = setTimeout(() => lifetime.abort(), SCREEN_STREAM_LIFETIME_MS);
    let upstream = null;
    let collected = '';

    // 缓存命中的结论先下发,前端立刻拿到这部分,不必等本轮大模型。
    cached.forEach(verdict => { emitted.add(verdict.id); emit('verdict', verdict); });

    function feed(text) {
      completeObjects(text).forEach(item => {
        const verdict = normalizeVerdict(item, requested);
        if (!verdict || emitted.has(verdict.id)) return;
        emitted.add(verdict.id);
        const key = keyById.get(verdict.id);
        if (key) void cacheWrite(key, verdict);
        emit('verdict', verdict);
      });
    }

    async function driveCloudAgents() {
      const definition = AGENT_DEFS.screen;
      const current = await ensureBinding('screen');
      const session = await cloud.request('/api/v1/cloud/sessions', {
        method: 'POST',
        body: {
          agent: current.agent,
          environment_id: current.environment_id,
          title: definition.purpose,
          metadata: { app: 'literature-search', purpose: definition.purpose },
        },
      });
      const sessionId = session?.id;
      if (typeof sessionId !== 'string' || !/^sess_[A-Za-z0-9_-]+$/.test(sessionId)) {
        throw new CloudAgentsError('ai_response_invalid', 503, 'unknown');
      }
      upstream = await cloud.openStream(sessionId, { signal: lifetime.signal });
      await cloud.request(`/api/v1/cloud/sessions/${sessionId}/events`, {
        method: 'POST',
        body: { events: [{ type: 'user.message', content: [{ type: 'text', text: promptForScreen(input.topic, pendingWorks) }] }] },
      });

      const blocks = [];
      for await (const frame of readSSE(upstream.body, {
        maxFrameChars: SCREEN_MAX_FRAME_CHARS, signal: lifetime.signal,
      })) {
        let event = null;
        try { event = JSON.parse(frame.data); } catch { continue; }
        const type = typeof event?.type === 'string' ? event.type : '';
        if (/(^|\.)error$/.test(type)) {
          diagnose(sessionId, [{ type }], 'stream_error');
          throw new CloudAgentsError('ai_run_failed', 503, 'rejected');
        }
        if (type === 'event_delta') {
          const index = Number.isInteger(event?.delta?.index) ? event.delta.index : 0;
          blocks[index] = (blocks[index] || '') + deltaText(event);
          feed(blocks.join(''));
          continue;
        }
        // 缓冲态的 agent.message 是规范全文:补齐增量里漏掉的结论再收流。
        if (type === 'agent.message' && eventText(event)) {
          feed(eventText(event));
          if (emitted.size) break;
        }
      }
    }

    /* 配了自己的 key 时走 OpenAI 兼容接口:整批一次调用,增量到了就逐条解析下发 */
    async function driveLlm(config) {
      await llmStream({
        config,
        system: AGENT_DEFS.screen.system,
        prompt: promptForScreen(input.topic, pendingWorks),
        signal: lifetime.signal,
        deadlineMs: SCREEN_STREAM_LIFETIME_MS - 2000,
        onDelta: (chunk) => {
          collected += chunk;
          feed(collected);
        },
      });
    }

    const run = async () => {
      try {
        const config = llmConfig();
        if (config.key) await driveLlm(config);
        else await driveCloudAgents();
        if (!emitted.size) throw new CloudAgentsError('ai_response_invalid', 503, 'unknown');
        emit('done', { ok: true, received: Array.from(emitted), missing: remainder() });
      } catch (error) {
        const known = error instanceof CloudAgentsError || error instanceof LlmError;
        const code = known ? error.code : 'ai_service_unavailable';
        // 已经下发的结论仍然有效,只把缺的那几篇交回前端按篇重试
        if (emitted.size) emit('done', { ok: true, received: Array.from(emitted), missing: remainder() });
        else emit('error', { ok: false, error: code });
      } finally {
        clearInterval(heartbeat);
        clearTimeout(deadline);
        if (upstream) upstream.close();
        lifetime.abort();
        await chain.catch(() => {});
        await writer.close().catch(() => {});
      }
    };
    // 响应体在后台逐条写入;请求函数只负责先把流交给网关。
    void run();
    return new Response(readable, { status: 200, headers: sseHeaders });
  }

  function readTranslateRequest(payload) {
    const incoming = Array.isArray(payload?.terms) ? payload.terms : null;
    if (!incoming || !incoming.length || incoming.length > TRANSLATE_MAX_TERMS) return { error: 'invalid_request' };
    const seen = new Set();
    const terms = [];
    for (const item of incoming) {
      const value = typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '';
      if (!value || value.length > TRANSLATE_TERM_CHARS) return { error: 'invalid_request' };
      const key = value.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      terms.push(value);
    }
    return terms.length ? { terms } : { error: 'empty_input' };
  }

  /* 线索解释:三个总数与 ratio 都在服务端按输入重算一次,保证交给模型的数字与前端校验用的是同一份。 */
  function readClueRequest(payload) {
    const clues = Array.isArray(payload?.clues) ? payload.clues : null;
    if (!clues || !clues.length || clues.length > CLUE_MAX_ITEMS) return { error: 'invalid_request' };
    const text = (value, limit) => typeof value === 'string'
      ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : '';
    const list = [];
    const seen = new Set();
    for (const raw of clues) {
      const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
      const a = text(raw?.a, CLUE_TERM_CHARS);
      const b = text(raw?.b, CLUE_TERM_CHARS);
      const totalA = Number(raw?.totalA);
      const totalB = Number(raw?.totalB);
      const both = Number(raw?.both);
      if (!/^c[0-9]{1,2}$/.test(id) || seen.has(id)) return { error: 'invalid_request' };
      if (!a || !b || a.toLowerCase() === b.toLowerCase()) return { error: 'invalid_request' };
      if (![totalA, totalB, both].every(n => Number.isInteger(n) && n >= 0)) return { error: 'invalid_request' };
      if (both > Math.min(totalA, totalB)) return { error: 'invalid_request' };
      seen.add(id);
      const papers = (Array.isArray(raw?.papers) ? raw.papers : []).slice(0, CLUE_MAX_PAPERS)
        .map(paper => ({
          title: text(paper?.title, CLUE_TITLE_CHARS),
          abstract: text(paper?.abstract, CLUE_ABSTRACT_CHARS),
        }))
        .filter(paper => paper.title || paper.abstract);
      if (!papers.length) return { error: 'invalid_request' };
      list.push({
        id, a, b,
        aZh: text(raw?.aZh, CLUE_TERM_CHARS),
        bZh: text(raw?.bZh, CLUE_TERM_CHARS),
        totalA, totalB, both,
        ratio: both / Math.min(totalA, totalB),
        papers,
      });
    }
    return { clues: list };
  }

  function promptForClue(clues) {
    const list = clues.map(item => ({
      id: item.id,
      关键词A: { 英文: item.a, 中文: item.aZh || null },
      关键词B: { 英文: item.b, 中文: item.bZh || null },
      统计: {
        A总数: item.totalA,
        B总数: item.totalB,
        同时出现总数: item.both,
        ratio: Math.round(item.ratio * 1000) / 1000,
      },
      代表论文: item.papers,
    }));
    return '下面每一条线索都有 A、B 两个关键词,以及 OpenAlex 标题与摘要范围内的三个统计数字和若干代表论文。'
      + '请逐条解释它为什么值得关注,并给出一个可能的切入点。\n'
      + '只输出一个 JSON 数组,每项格式为 {"id":"...","why_zh":"...","angle_zh":"..."}。\n'
      + 'why_zh 不超过 60 个字符,只讲「两个词各自研究很多、同时出现的论文很少」这一层意思;'
      + '里面的数字只能原样引用下面给出的 A总数、B总数、同时出现总数或 ratio,不要自己算百分比或其他数字。\n'
      + 'angle_zh 不超过 40 个字符,必须是疑问句,提出一个把两者结合起来的研究角度,例如「能否将…用于…?」。\n'
      + '不得引入任何外部知识,不得推测论文没有写的研究方法或结论,不得写预测性的话。\n\n'
      + '线索数据(JSON):\n' + JSON.stringify(list);
  }

  function normalizeClues(items, requested) {
    const list = Array.isArray(items) ? items : [];
    const out = [];
    const seen = new Set();
    for (const item of list) {
      const id = typeof item?.id === 'string' ? item.id.trim() : '';
      if (!requested.has(id) || seen.has(id)) continue;
      const why = typeof item?.why_zh === 'string'
        ? item.why_zh.replace(/\s+/g, ' ').trim().slice(0, CLUE_WHY_LIMIT) : '';
      const angle = typeof item?.angle_zh === 'string'
        ? item.angle_zh.replace(/\s+/g, ' ').trim().slice(0, CLUE_ANGLE_LIMIT) : '';
      if (!why) continue;
      seen.add(id);
      out.push({ id, why_zh: why, angle_zh: angle || null });
    }
    return out.length ? out : null;
  }

  async function explainClues(request) {
    if (!rateLimit()) return json({ ok: false, error: 'rate_limited' }, 429);
    const body = await readJsonBody(request, CLUE_MAX_BODY_BYTES);
    if (body.error) return json({ ok: false, error: body.error }, 400);
    const input = readClueRequest(body.payload);
    if (input.error) return json({ ok: false, error: input.error }, 400);
    const requested = new Map(input.clues.map(item => [item.id, item]));

    const outcome = await askAgent({
      purposeKey: 'clue',
      prompt: promptForClue(input.clues),
      repairPrompt: CLUE_REPAIR_PROMPT,
      budgets: {
        total: CLUE_TOTAL_BUDGET_MS, wait: CLUE_WAIT_BUDGET_MS, waitCap: CLUE_WAIT_HARD_LIMIT_MS,
        repair: CLUE_REPAIR_BUDGET_MS, repairCap: CLUE_REPAIR_HARD_LIMIT_MS, minRepairWindow: CLUE_MIN_REPAIR_WINDOW_MS,
      },
      parse: answer => normalizeClues(extractJson(answer), requested),
    });
    if (!outcome) return json({ ok: false, error: 'model_output_invalid' }, 502);
    return json({ ok: true, clues: outcome.value, model: outcome.model, repaired: outcome.repaired });
  }

  function promptForRoute(papers) {
    const list = papers.map(item => ({
      id: item.id,
      title: item.title,
      year: item.year,
      cited: item.cited,
      tags: item.tags,
      abstract: item.abstract || null,
    }));
    return '下面是用户收藏的论文,请给出一条从建立整体认识到深入前沿的阅读路线。\n'
      + '可以调整顺序,但 route 必须包含且只包含这些 id,每个恰好出现一次。\n'
      + '只依据给出内容判断;没有 abstract 的只依据 title 与 tags,并在 reason_zh 注明「仅依据标题」。\n'
      + '只输出 JSON 对象 {"route":[{"id","role_zh","reason_zh"}],"tip_zh"}。\n\n'
      + '论文数据(JSON):\n' + JSON.stringify(list);
  }

  /* 路线成员必须与请求的收藏集合完全一致:出现收藏之外的 id、重复或遗漏都判不合格,
     由前端回落到代码基础顺序,避免模型增删论文。 */
  function normalizeRoute(parsed, requested) {
    const route = Array.isArray(parsed?.route) ? parsed.route : [];
    const seen = new Set();
    const out = [];
    for (const item of route) {
      const id = typeof item?.id === 'string' ? item.id.trim() : '';
      if (!requested.has(id) || seen.has(id)) return null;
      seen.add(id);
      const role = typeof item?.role_zh === 'string'
        ? item.role_zh.replace(/\s+/g, ' ').trim().slice(0, ROUTE_ROLE_LIMIT) : '';
      const reason = typeof item?.reason_zh === 'string'
        ? item.reason_zh.replace(/\s+/g, ' ').trim().slice(0, ROUTE_REASON_LIMIT) : '';
      if (!role) return null;
      out.push({ id, role_zh: role, reason_zh: reason });
    }
    if (out.length !== requested.size) return null;
    const tip = typeof parsed?.tip_zh === 'string'
      ? parsed.tip_zh.replace(/\s+/g, ' ').trim().slice(0, ROUTE_TIP_LIMIT) : '';
    return { route: out, tip_zh: tip };
  }

  function readRouteRequest(payload) {
    const list = Array.isArray(payload?.papers) ? payload.papers : [];
    const papers = [];
    const seen = new Set();
    for (const item of list) {
      if (papers.length >= ROUTE_MAX_PAPERS) break;
      const id = typeof item?.id === 'string' ? item.id.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const year = Number(item?.year);
      const cited = Number(item?.cited);
      papers.push({
        id,
        title: typeof item?.title === 'string'
          ? item.title.replace(/\s+/g, ' ').trim().slice(0, ROUTE_TITLE_CHARS) : '',
        year: Number.isFinite(year) && year > 0 ? Math.round(year) : null,
        cited: Number.isFinite(cited) && cited >= 0 ? Math.round(cited) : 0,
        tags: Array.isArray(item?.tags) ? item.tags.slice(0, 6).map(tag => String(tag)) : [],
        abstract: typeof item?.abstract === 'string'
          ? item.abstract.replace(/\s+/g, ' ').trim().slice(0, ROUTE_ABSTRACT_CHARS) : '',
      });
    }
    if (!papers.length) return { error: 'empty_input' };
    return { papers };
  }

  async function route(request) {
    if (!rateLimit()) return json({ ok: false, error: 'rate_limited' }, 429);
    const body = await readJsonBody(request, ROUTE_MAX_BODY_BYTES);
    if (body.error) return json({ ok: false, error: body.error }, 400);
    const input = readRouteRequest(body.payload);
    if (input.error) return json({ ok: false, error: input.error }, 400);
    const requested = new Set(input.papers.map(item => item.id));

    const outcome = await askAgent({
      purposeKey: 'route',
      prompt: promptForRoute(input.papers),
      repairPrompt: ROUTE_REPAIR_PROMPT,
      budgets: {
        total: ROUTE_TOTAL_BUDGET_MS, wait: ROUTE_WAIT_BUDGET_MS, waitCap: ROUTE_WAIT_HARD_LIMIT_MS,
        repair: ROUTE_REPAIR_BUDGET_MS, repairCap: ROUTE_REPAIR_HARD_LIMIT_MS, minRepairWindow: ROUTE_MIN_REPAIR_WINDOW_MS,
      },
      parse: answer => normalizeRoute(extractJson(answer), requested),
    });
    if (!outcome) return json({ ok: false, error: 'model_output_invalid' }, 502);
    return json({ ok: true, route: outcome.value.route, tip_zh: outcome.value.tip_zh, model: outcome.model, repaired: outcome.repaired });
  }

  async function translate(request) {
    if (!rateLimit()) return json({ ok: false, error: 'rate_limited' }, 429);
    const body = await readJsonBody(request, TRANSLATE_MAX_BODY_BYTES);
    if (body.error) return json({ ok: false, error: body.error }, 400);
    const input = readTranslateRequest(body.payload);
    if (input.error) return json({ ok: false, error: input.error }, 400);

    const outcome = await askAgent({
      purposeKey: 'translate',
      prompt: promptForTranslate(input.terms),
      repairPrompt: TRANSLATE_REPAIR_PROMPT,
      budgets: {
        total: TRANSLATE_TOTAL_BUDGET_MS, wait: TRANSLATE_WAIT_BUDGET_MS, waitCap: TRANSLATE_WAIT_HARD_LIMIT_MS,
        repair: TRANSLATE_REPAIR_BUDGET_MS, repairCap: TRANSLATE_REPAIR_HARD_LIMIT_MS, minRepairWindow: TRANSLATE_MIN_REPAIR_WINDOW_MS,
      },
      parse: answer => normalizeTerms(extractJson(answer), input.terms),
    });
    if (!outcome) return json({ ok: false, error: 'model_output_invalid' }, 502);
    return json({ ok: true, terms: outcome.value, model: outcome.model, repaired: outcome.repaired });
  }

  /* 检索代理:只转发到 api.openalex.org 的 GET 请求,带上服务端共用 key。
     透传上游状态码、正文与 Retry-After,前端原有的 429/401 处理不用改。
     没配 key 时回落为不带 key 转发,站点不至于因为 Secret 还没填就不可用。 */
  async function openAlexProxy(request) {
    if (!openAlexRateLimit()) return json({ ok: false, error: 'rate_limited' }, 429);
    const body = await readJsonBody(request, OPENALEX_MAX_BODY_BYTES);
    if (body.error) return json({ ok: false, error: body.error }, 400);
    const target = typeof body.payload?.url === 'string' ? body.payload.url.trim() : '';
    let url;
    try { url = new URL(target); } catch { return json({ ok: false, error: 'invalid_request' }, 400); }
    // 只转发 /works:OpenAlex 的 /rate-limit 等端点会在响应体里回显 API key,绝不能经代理外泄。
    if (url.protocol !== 'https:' || url.hostname !== OPENALEX_HOST || url.pathname !== '/works') {
      return json({ ok: false, error: 'invalid_request' }, 400);
    }
    const example = body.payload && body.payload.ex === 1;
    let cacheKey = null;
    if (example) {
      cacheKey = 'openalex:' + await digest(url.toString());
      const hit = await cacheRead(cacheKey);
      if (hit && typeof hit.body === 'string') {
        return new Response(hit.body, {
          status: hit.status || 200,
          headers: { 'Content-Type': hit.contentType || 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }
    }
    const headers = { Accept: 'application/json' };
    const key = readSecret('OPENALEX_API_KEY');
    if (key) headers.Authorization = 'Bearer ' + key;
    let upstream;
    try {
      upstream = await fetch(url.toString(), { method: 'GET', headers, signal: request.signal, redirect: 'follow' });
    } catch (error) {
      if (error?.name === 'AbortError') return json({ ok: false, error: 'aborted' }, 499);
      return json({ ok: false, error: 'openalex_unreachable' }, 502);
    }
    const contentType = upstream.headers.get('Content-Type') || 'application/json; charset=utf-8';
    const passHeaders = { 'Content-Type': contentType, 'Cache-Control': 'no-store' };
    const retryAfter = upstream.headers.get('Retry-After');
    if (retryAfter) passHeaders['Retry-After'] = retryAfter;
    // 示例请求把成功响应缓冲下来缓存 24 小时;普通请求仍直接透传上游流,逻辑不变。
    if (example && upstream.status === 200) {
      const text = await upstream.text();
      if (cacheKey) void cacheWrite(cacheKey, { status: 200, contentType, body: text });
      return new Response(text, { status: 200, headers: passHeaders });
    }
    return new Response(upstream.body, { status: upstream.status, headers: passHeaders });
  }

  /* 只读账户额度报告:只取余额与状态几个标量,绝不回传上游原始响应或 key。
     硅基流动把余额包在 data 字段里;失败只回一个安全的状态码,便于诊断而不泄露凭据。 */
  async function llmAccountInfo(config) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(config.base + '/user/info', {
        headers: { Authorization: 'Bearer ' + config.key, Accept: 'application/json' },
        signal: controller.signal, redirect: 'follow',
      });
      if (!res.ok) {
        try { await res.body?.cancel(); } catch { /* 丢掉响应体 */ }
        return { error: 'http_' + res.status };
      }
      const data = await res.json().catch(() => null);
      if (!data || typeof data !== 'object') return { error: 'bad_response' };
      const info = data.data && typeof data.data === 'object' ? data.data : data;
      const pick = value => (typeof value === 'string' || typeof value === 'number') ? String(value) : null;
      return { balance: pick(info.balance), chargeBalance: pick(info.chargeBalance), totalBalance: pick(info.totalBalance), status: pick(info.status) };
    } catch { return { error: 'unreachable' }; } finally { clearTimeout(timer); }
  }

  async function doctor() {
    const config = llmConfig();
    const openalexConfigured = !!readSecret('OPENALEX_API_KEY');
    // 配了自己的 key 就以它为准;余额报告只投影几个标量,不泄露凭据与上游原始响应。
    if (config.key) {
      const account = await llmAccountInfo(config);
      return json({ ok: true, provider: 'llm', model: config.model, base: config.base, openalex: openalexConfigured, account });
    }
    let patConfigured = false;
    try { patConfigured = typeof globalThis.Deno?.env?.get('QODER_PAT') === 'string' && !!globalThis.Deno.env.get('QODER_PAT').trim(); }
    catch { patConfigured = false; }
    if (!patConfigured) return json({ ok: false, error: 'service_not_configured', patConfigured: false }, 503);
    try {
      const model = await pickModel();
      return json({ ok: true, provider: 'qoder', patConfigured: true, selected: model.id, models: model.all, binding: bindings.get('expand') || null });
    } catch (error) {
      return json({ ok: false, patConfigured: true, error: error instanceof CloudAgentsError ? error.code : 'ai_service_unavailable' }, 503);
    }
  }

  return async function handler(request) {
    const url = new URL(request.url);
    const action = url.searchParams.get('action');
    try {
      if (request.method === 'POST' && action === 'expand') return await withCache(request, 'expand', MAX_BODY_BYTES, expand);
      if (request.method === 'POST' && action === 'resolve') {
        return llmConfig().key ? await resolveStream(request) : await resolve(request);
      }
      if (request.method === 'POST' && action === 'screen') return await screenStream(request);
      if (request.method === 'POST' && action === 'translate') return await withCache(request, 'translate', TRANSLATE_MAX_BODY_BYTES, translate);
      if (request.method === 'POST' && action === 'clue') return await withCache(request, 'clue', CLUE_MAX_BODY_BYTES, explainClues);
      if (request.method === 'POST' && action === 'route') return await route(request);
      if (request.method === 'POST' && action === 'openalex') return await openAlexProxy(request);
      if (request.method === 'GET' && action === 'doctor') return await doctor();
      if (['expand', 'resolve', 'screen', 'translate', 'clue', 'openalex', 'doctor'].includes(action)) return json({ ok: false, error: 'method_not_allowed' }, 405);
      return json({ ok: false, error: 'route_not_found' }, 404);
    } catch (error) {
      if (error instanceof CloudAgentsError || error instanceof LlmError) {
        // 只回传固定错误码;上游响应、凭据与内部信息不外泄。
        return json({ ok: false, error: error.code }, error.status || 503);
      }
      console.error('app_handler_failed', error?.name || 'unknown');
      return json({ ok: false, error: 'service_unavailable' }, 503);
    }
  };
}
