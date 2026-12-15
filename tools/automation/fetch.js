/**
 * tools/automation/fetch.js —— 抓官方维护更新公告，落成本地缓存
 *
 * 数据源优先级（`docs/06` §6 第 5 步：优先官方公告，AI 水文站不采信）：
 *   1. 官方公告列表 https://yys.163.com/news/update/  —— 正文在页面里的 `<div class="artText">`；
 *   2. 官方网易号长文（163.com/dy/article/...）—— 只有短讯、没有分节时补，
 *      但**源地址要显式登记在 sources.js**，不自动发现（账号主页反爬不可靠）。
 *
 * 输出：`tools/automation/state/announcements.json`
 *   { lastFetch, announcements: { [url]: { id, title, date, source, text, fetchedAt } } }
 *
 * 用法：node tools/automation/fetch.js [--force]
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, STATE_DIR, ROOT, ensureDir, log, readState, writeState } from './util.js';
import { EXTRA_SOURCES } from './sources.js';

const INDEX_URL = 'https://yys.163.com/news/update/';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function get(url, { timeout = 25_000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
      signal: ctrl.signal,
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

/** 取 `<div class="artText">...</div>` 的正文并转纯文本（与 ann1209 那次抽取同口径） */
export function extractArticleText(html) {
  const startTag = /<div class="artText">/i.exec(html);
  if (!startTag) return '';
  let i = startTag.index + startTag[0].length;
  let depth = 1;
  const re = /<(\/?)div\b[^>]*>/gi;
  let end = html.length;
  for (;;) {
    const m = re.exec(html);
    re.lastIndex = i; // 从当前位置继续找
    if (!m) break;
    if (m.index < i) continue;
    if (m[1] === '/') {
      depth -= 1;
      if (depth === 0) {
        end = m.index;
        break;
      }
    } else {
      depth += 1;
    }
    i = m.index + m[0].length;
  }
  let body = html.slice(startTag.index + startTag[0].length, end);
  body = body
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p\s*>/gi, '\n')
    .replace(/<\/h[1-6]\s*>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');
  const entities = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
  body = body.replace(/&[a-z#0-9]+;/gi, (m) => entities[m] ?? m);
  return body
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseTitle(html) {
  const m = /<title>([^<]*)<\/title>/i.exec(html);
  return m ? m[1].replace(/- 阴阳师手游.*$/, '').trim() : '';
}

/** 从列表页抠出「维护更新公告」的候选链接（只要 update 公告，处罚/私服/活动长文不要） */
export function extractAnnouncementLinks(indexHtml) {
  const out = [];
  const seen = new Set();
  const re = /href="([^"]*\/news\/update\/(\d{8})\/23024_(\d+)\.html)"[^>]*>([\s\S]*?)<\/a>/gi;
  for (const m of indexHtml.matchAll(re)) {
    const url = m[1].startsWith('//') ? `https:${m[1]}` : m[1].replace(/^http:/, 'https:');
    if (seen.has(url)) continue;
    // 列表页每个 <a> 里除了标题还有整段摘要；标题只取第一行（到第一个换行截断）
    const title = m[4]
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .split('※')[0]
      .trim();
    if (!/维护更新公告/.test(title)) continue;
    seen.add(url);
    out.push({ url, date: m[2], title });
  }
  return out;
}

export async function main({ force = false } = {}) {
  ensureDir(STATE_DIR);
  ensureDir(DATA_DIR);
  const state = readState('announcements.json', { lastFetch: null, announcements: {} });
  const anns = state.announcements || {};

  log(`[fetch] 列表页 ${INDEX_URL}`);
  const indexHtml = await get(INDEX_URL);
  const links = extractAnnouncementLinks(indexHtml);
  log(`[fetch] 发现 ${links.length} 篇维护更新公告`);

  const added = [];
  // 列表页只给最近 15 篇；倒序处理，让更新的一篇最后覆盖（同一天偶尔有修订）
  for (const link of links.slice(0, 8)) {
    if (!force && anns[link.url]) continue;
    try {
      log(`[fetch]   · ${link.date} ${link.title}`);
      const html = await get(link.url);
      const text = extractArticleText(html);
      if (!text || text.length < 300) throw new Error(`正文太短（${text.length} 字符）`);
      anns[link.url] = {
        url: link.url,
        id: link.url.match(/23024_(\d+)/)?.[1] || link.url,
        title: link.title.replace(/^\d{4}-\d{2}-\d{2}\s*/, '') || parseTitle(html),
        date: link.date,
        source: 'official',
        text,
        fetchedAt: new Date().toISOString(),
      };
      added.push(link.url);
    } catch (e) {
      log(`[fetch]   ! 跳过：${e.message}`);
    }
  }

  // 官方网易号长文（人工登记的补充源）：有缓存就不重复抓，除非 --force
  for (const src of EXTRA_SOURCES) {
    if (!force && anns[src.url]) continue;
    try {
      log(`[fetch]   · [补充源] ${src.titleHint || src.url}`);
      const html = await get(src.url);
      const text = extractArticleText(html) || extractDyText(html);
      if (!text || text.length < 100) throw new Error(`正文太短（${text.length} 字符）`);
      anns[src.url] = {
        url: src.url,
        id: `dy_${src.url.split('/').pop()?.replace('.html', '') || 'x'}`,
        title: src.titleHint || parseTitle(html),
        date: src.date,
        source: '163-dy',
        text,
        fetchedAt: new Date().toISOString(),
      };
      added.push(src.url);
    } catch (e) {
      log(`[fetch]   ! 跳过（补充源）：${e.message}`);
    }
  }

  state.announcements = anns;
  state.lastFetch = new Date().toISOString();
  writeState('announcements.json', state);

  // 供人眼复核的纯文本快照（不进 git；state/ 已在 .gitignore 里排除）
  ensureDir(path.join(STATE_DIR, 'text'));
  for (const a of Object.values(anns)) {
    fs.writeFileSync(path.join(STATE_DIR, 'text', `${a.date}-${a.id}.txt`), a.text, 'utf8');
  }

  log(`[fetch] 新增缓存 ${added.length} 篇；累计 ${Object.keys(anns).length} 篇`);
  log(`[fetch] 文本快照：${path.relative(ROOT, path.join(STATE_DIR, 'text'))}/`);
  return { added, total: Object.keys(anns).length };
}

/** 网易号长文的正文容器（不同模板），退路：抓 `post_body` / `#content` 区段 */
function extractDyText(html) {
  const m = /<div class="post_body"[^>]*>([\s\S]*?)<\/div>\s*<div/i.exec(html) || /id="content"[^>]*>([\s\S]*?)<\/div>/i.exec(html);
  if (!m) return '';
  return m[1]
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  main({ force: process.argv.includes('--force') }).catch((e) => {
    console.error('[fetch] 失败：', e);
    process.exit(1);
  });
}
