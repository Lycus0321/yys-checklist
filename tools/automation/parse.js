/**
 * tools/automation/parse.js —— 公告正文 → 限时条目草稿（`limited.db.json` 的形状）
 *
 * 能自动做的：分节、取活动名、取时间窗口三兄弟（start / deadline / until）、按词表标奖励类型、
 *             生成稳定 id、写备注骨架；**做不了的**：语义判断（这条到底算不算"限时活动"、
 *             该不该拆卡、奖励类型是否属实）。所以这里只产出**草稿**，真正落库由 update.js
 *             合并 + `npm run db:check` 把关，而 `gainKind` 另有人工核定词表（lexicon.js）。
 *
 * 口径对齐：`docs/06-limited-intake.md`（字段白名单、时间三兄弟、note 只写玩家可见事实）。
 */
import { addDays, todayCN } from './util.js';
import { toSlug } from './pinyin.js';
import { collectGainKinds } from './lexicon.js';

/* ---------------------------------------------------------------- 文本小工具 */

const CN_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const toInt = (s) => (/^\d+$/.test(s) ? Number(s) : CN_NUM[s] ?? 0);
const pad = (n) => String(n).padStart(2, '0');

/** 取"公告发布年"作为缺省年（跨年时由 normalizeDate 自行 +1） */
export function yearOf(dateStr) {
  return Number(String(dateStr).slice(0, 4)) || new Date().getUTCFullYear();
}

/**
 * 把公告里的时间写法规范化成 `{ date: 'YYYY-MM-DD', time: 'HH:mm' | null }`。
 * 支持：2026年12月9日 / 12月9日 / 2026-12-09 / 2027年1月5日；时间缺省=当天 23:59；
 * "维护后" 缺省=10:00（维护窗口 7:00-9:00 的稳妥近似）。
 */
export function normalizeDate(str, opts = {}) {
  const baseYear = opts.year || new Date().getUTCFullYear();
  const s = String(str).trim();
  let y;
  let mo;
  let d;
  let rest = '';
  let m = /^(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?\s*([\s\S]*)$/.exec(s);
  if (m) {
    y = m[1] ? Number(m[1]) : baseYear;
    mo = Number(m[2]);
    d = Number(m[3]);
    rest = m[4] || '';
  } else {
    m = /^(\d{4})-(\d{1,2})-(\d{1,2})([\s\S]*)$/.exec(s);
    if (!m) return null;
    y = Number(m[1]);
    mo = Number(m[2]);
    d = Number(m[3]);
    rest = m[4] || '';
  }
  if (!m) return null;
  if (!m[1] && opts.afterDate) {
    // 只写了月日：若月份小于"上一段时间的月份"，说明跨年
    const prev = /^(\d{4})-(\d{2})/.exec(opts.afterDate);
    if (prev && mo < Number(prev[2])) y += 1;
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const date = `${y}-${pad(mo)}-${pad(d)}`;
  let time = null;
  if (/维护后/.test(rest)) time = '10:00';
  else if (/维护前/.test(rest)) time = '05:00'; // 公告写"维护前"时，活动在当天维护开服前结束
  else {
    const tm = /(\d{1,2}):(\d{2})/.exec(rest);
    if (tm) time = `${pad(Number(tm[1]))}:${tm[2]}`;
  }
  return { date, time };
}

/** deadline → until：23:59 截止的记次日下线，其余（含 00:00 / 维护当日）记当日 */
export function computeUntil(deadline) {
  if (!deadline) return null;
  const [date, time] = String(deadline).split(' ');
  if (!time) return addDays(date, 1);
  return time >= '23:59' ? addDays(date, 1) : date;
}

const WINDOW_RE =
  /((?:\d{4}\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*[日号]?)\s*(?:维护后|\d{1,2}:\d{2})?\s*[-–—~～至到]\s*((?:\d{4}\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*[日号]?)\s*(维护后|\d{1,2}:\d{2})?/g;

/**
 * 找出一段文字里的所有时间窗口，返回 `{ start, deadline }` 数组（已规范化）。
 * 只认"日期-日期"这种成对写法；单独的"开启时间：12月9日9:00"不构成活动窗口。
 */
export function findWindows(text, announceDate) {
  const year = yearOf(announceDate);
  const out = [];
  WINDOW_RE.lastIndex = 0;
  for (const m of String(text).matchAll(WINDOW_RE)) {
    const a = normalizeDate(m[1], { year });
    if (!a) continue;
    const b = normalizeDate(m[2], { year, afterDate: a.date });
    if (!b) continue;
    const deadlineTime = m[3]
      ? (/维护后/.test(m[3]) ? '10:00' : /维护前/.test(m[3]) ? '05:00' : m[3])
      : '23:59';
    let start = `${a.date} ${a.time || '10:00'}`;
    const deadline = `${b.date} ${deadlineTime}`;
    if (deadline <= start) continue;
    out.push({ start, deadline });
  }
  return out;
}

/* ---------------------------------------------------------------- 活动名 */

const STRIP_PREFIX = /^\s*\d+\s*[.、．]\s*/;
const STRIP_SUFFIX =
  /(即将开启|正式开启|限时开启|活动开启|开启|上线|焕新|来袭|降临|开启！|开放|上新|内容更新|更新|系列|活动|玩法)+[！!。\s]*$/;

/**
 * 从分节首行取活动名。规则见 `docs/06` §2.1：2–24 字、不带 `k/N` 后缀、
 * 不带「活动」这类泛称（泛称只会让卡片标题变长）。
 */
export function normalizeName(raw) {
  let s = String(raw || '')
    .replace(STRIP_PREFIX, '')
    .replace(/\s+/g, ' ')
    .trim();
  const bracket = /[「【]([^」】]{2,26})[」】]/.exec(s);
  if (bracket) s = bracket[1].trim();
  s = s.replace(/\s*([·•・])\s*/g, '$1').replace(/\s+/g, ' ').trim();
  s = s.replace(STRIP_SUFFIX, '').replace(/[！!。：:\s]+$/, '').trim();
  s = s.replace(/\d+\s*\/\s*\d+\s*$/, '').trim(); // 旧版 k/N 后缀
  return s.slice(0, 24);
}

/* ---------------------------------------------------------------- 分节 */

/**
 * 把公告正文切成"编号分节"。官方公告的 `重要更新` 一节用 `1.` `2.`… 平铺，
 * 每节内部用 `※小标题` 再分。跨版本偶有 `一、` 编号，一并认。
 */
export function splitBlocks(text) {
  const lines = String(text || '').split('\n');
  const blocks = [];
  const headRe = /^\s*(\d{1,2})\s*[.、．]\s*(\S.*)$/;
  let cur = null;
  for (const line of lines) {
    const h = headRe.exec(line);
    // 只认"1." 开头且后面不是纯数字/时间（避免把"12月9日"这类行当标题）
    if (h && !/^\d{1,2}\s*[月日]/.test(h[2])) {
      if (cur) blocks.push(cur);
      cur = { index: Number(h[1]), head: h[2].trim(), lines: [] };
    } else if (cur) {
      cur.lines.push(line);
    }
  }
  if (cur) blocks.push(cur);
  return blocks;
}

/* ---------------------------------------------------------------- 该不该收 */

/**
 * 人工核定的**排除清单**：这些分节是"版本内容 / 商业化上架 / 公告体"，不是玩家要打卡的限时活动。
 * 判据不按单字猜（"礼包"两个字出现在活动描述里很正常），按**分节标题**的完整语义：
 *   新区 = 开服福利（常驻）｜皮肤屋/商店上架 = 购买｜花合战 = 赛季付费通行证｜礼包 = 礼包页
 *   公示/优化/修复 = 公告体｜创作激励/内容征集 = 站外活动｜曜之阁 = 常驻商店
 */
const SKIP_HEAD_RE =
  /新区|新服|礼包|福袋|礼盒|公示|优化|修复|调整说明|维护公告|皮肤屋|商店上新|小纸人|插画商店|拼购|花合战|曜之阁|创作激励|内容征集|投稿|大触觉醒|联动系列皮肤|谎言之下|限时上架|返场|限时折扣|皮肤屋折扣/;

/** 正文里只要出现"限购"就基本是礼包分节（活动本体不会写限购次数） */
function looksLikeShop(blockText) {
  return /限购时间|限购\s*\d+\s*次|售价[:：]\s*\d+\s*魂玉|限时上架|首周折扣|原价\s*\d+\s*魂玉/.test(blockText);
}

/* ---------------------------------------------------------------- 备注 */

const NOISE_LINE_RE =
  /^(※|①|②|③|④|⑤|=|活动时间|开放时间|领奖开放时间|任务开放时间|商店开放时间|参与条件|参与等级|※)/;

/** 抽一句"玩家可见的事实"做 note（≤60 字，`db:check` 只警告不长查，但规范要求守） */
function buildNote(blockText) {
  const lines = blockText
    .split('\n')
    .map((l) => l.replace(/^※[^：:\n]{0,10}[：:]?/, '').trim())
    .filter((l) => l.length >= 12 && l.length <= 60 && !NOISE_LINE_RE.test(l) && !/^\d{1,2}月\d{1,2}日/.test(l));
  const first = lines[0] || '';
  return first.replace(/\s+/g, ' ').slice(0, 60);
}

/* ---------------------------------------------------------------- 主流程 */

/**
 * 解析一篇公告，产出版本条目的草稿数组。
 * @param {{text:string,date:string,title:string,url:string}} ann
 * @returns {Array<object>} 条目草稿（未去重、未过滤过期）
 */
export function parseAnnouncement(ann) {
  const today = todayCN();
  const blocks = splitBlocks(ann.text);
  const drafts = [];

  for (const block of blocks) {
    const blockText = [block.head, ...block.lines].join('\n');
    const name = normalizeName(block.head);
    if (!name || name.length < 2) continue;
    if (SKIP_HEAD_RE.test(block.head)) continue;
    if (looksLikeShop(blockText)) continue;

    // 时间窗口选取（顺序即优先级，与 docs/06 §4 的三兄弟口径一致）：
    //   ① 分节**首段（标题句）**里写明的窗口才是"活动本体"（`4.「命局无归」… 12/9-12/29` 那种写法）；
    //   ② 首段没写就取分节内的**最长窗口**——商店/领奖窗口通常短于或不长于活动本体；
    //   ③ 只有子玩法写了窗口（如狼影云结：月夜狂想/狼呱杀 12/15、云结商店 12/22）时，
    //      取**第一个**子窗口 = 玩法本体结束日，商店延期交给 curated 的 note 说明。
    const wins = findWindows(blockText, ann.date);
    if (!wins.length) continue;
    const span = (w) => Date.parse(w.deadline) - Date.parse(w.start);
    const headWins = findWindows(block.head, ann.date);
    const main = headWins.length
      ? headWins.sort((a, b) => span(b) - span(a))[0]
      : wins.slice().sort((a, b) => span(b) - span(a))[0];

    const { kinds, hits } = collectGainKinds(blockText);
    const note = buildNote(blockText);
    const id = `ltd_${toSlug(name)}`;

    drafts.push({
      item: {
        id,
        name,
        cycle: 'limited',
        path: `活动页 → ${name}`,
        ...(kinds.length ? { gainKind: kinds } : {}),
        start: main.start.slice(0, 10),
        deadline: main.deadline,
        until: computeUntil(main.deadline),
        ...(note ? { note } : {}),
        origin: 'preset',
      },
      meta: {
        source: ann.url,
        announceDate: ann.date,
        announceTitle: ann.title,
        blockIndex: block.index,
        rawHead: block.head,
        windows: wins,
        kindHits: hits,
        expired: main.deadline < `${today} 23:59`,
      },
    });
  }
  return drafts;
}

/** 同一 id 的多份草稿只留最新公告的那份（后续公告覆盖先前公告的旧数字） */
export function dedupeDrafts(drafts) {
  const map = new Map();
  for (const d of drafts) {
    const prev = map.get(d.item.id);
    if (!prev || d.meta.announceDate >= prev.meta.announceDate) map.set(d.item.id, d);
  }
  return [...map.values()];
}
