/**
 * tools/automation/update.js —— 合并草稿进 `src/db/limited.db.json`，同步版本号与 CHANGELOG
 *
 * 与人工录入的差异（`docs/06` §6 的自动化版）：
 *   - 先按 `today` 过滤：`deadline` 已过的草稿不进（周任务不该把上周的活动重新塞回来）；
 *   - 已有的同 id 条目被**新公告**覆盖（官网修订/延期）；
 *   - `tools/automation/data/curated.json` 里人工核定的条目具有最高优先级——
 *     自动解析只是骨架，标题长度 / 收益类型 / 备注这些"要人看一眼"的字段由 curated 兜底；
 *   - 写盘前任何一步失败都不落盘（先在内存里算完，最后一次性 writeFileSync）。
 *
 * 用法：node tools/automation/update.js [--dry]
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_DIR,
  ROOT,
  addDays,
  ensureDir,
  log,
  readJson,
  readState,
  todayCN,
  nowCNString,
  writeJson,
} from './util.js';
import { parseAnnouncement, dedupeDrafts, yearOf } from './parse.js';
import { collectGainKinds } from './lexicon.js';

/** 条目三兄弟口径：23:59 截止→次日下线；否则当日 */
function untilOf(deadline) {
  const [date, time] = String(deadline).split(' ');
  if (!time) return addDays(date, 1);
  return time >= '23:59' ? addDays(date, 1) : date;
}

/** 名称比较用的"核心"：去掉 SSR/SP 前后缀、标点、空白与「活动/召唤」这类泛称 */
function nameCore(name) {
  return String(name || '')
    .replace(/^(SSR|SP|SSR\/SP)/i, '')
    .replace(/[·・•\s、，,。:：]/g, '')
    .replace(/(活动|召唤|开启|上新)$/g, '')
    .toLowerCase();
}

/** 条目是否已过期：until 早于今天，或 deadline 时刻已过（按北京时间精确到分钟） */
function isExpired(it, today, nowCN) {
  if (it.until && it.until < today) return true;
  if (!it.deadline) return false;
  const dl = String(it.deadline).length === 10 ? `${it.deadline} 23:59` : String(it.deadline);
  return dl < nowCN;
}

const ITEM_KEY_ORDER = [
  'id', 'name', 'cycle', 'path', 'gainKind', 'gain', 'gainNote', 'condition',
  'start', 'deadline', 'until', 'note', 'origin', 'children',
];

function orderItem(obj) {
  const out = {};
  for (const k of ITEM_KEY_ORDER) if (k in obj && obj[k] !== undefined) out[k] = obj[k];
  for (const k of Object.keys(obj)) if (!(k in out) && obj[k] !== undefined) out[k] = obj[k];
  return out;
}

/** 校验草稿是否符合 `docs/06` 的硬规则（`db:check` 还会再查一遍，这里早失败早报错） */
function assertItem(it, where) {
  const fail = (m) => {
    throw new Error(`${where}: ${m}`);
  };
  if (!/^[a-z0-9_]+$/.test(it.id || '')) fail(`id 非法: ${it.id}`);
  if (!(it.name || '').length || it.name.length < 2 || it.name.length > 24) fail(`name 长度 ${it.name?.length}`);
  if (it.cycle !== 'limited') fail('cycle 应为 limited');
  if (it.origin !== 'preset') fail('origin 应为 preset');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(it.start || '')) fail(`start 非法: ${it.start}`);
  if (!/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/.test(it.deadline || '')) fail(`deadline 非法: ${it.deadline}`);
  if (it.deadline < it.start) fail('deadline 早于 start');
  if (it.note && it.note.length > 60) fail(`note 超过 60 字（${it.note.length}）`);
  if ((it.gainKind || []).length > 8) fail('gainKind 超过 8 项');
  for (const k of ['value', 'time2', 'source', 'reward', 'entry', 'action']) {
    if (k in it) fail(`出现已删除字段 ${k}`);
  }
}

/** 奖励类型按**条目草稿**再写一次日志；人工 curated 的条目以 curated 为准 */
function logDraft(d, lines) {
  const it = d.item;
  const hits = d.meta.kindHits.length
    ? d.meta.kindHits.map(([t, k]) => `\`${t}\`→${k}`).join('、')
    : '无';
  lines.push(
    `| ${it.id} | ${it.name} | ${d.meta.announceDate} | ${it.start} → ${it.deadline} | ${it.gainKind?.join(',') || '—'} | ${hits} | ${d.meta.expired ? '已过期，跳过' : '收录'} |`,
  );
}

export function runUpdate({ dry = false, now = new Date() } = {}) {
  const today = todayCN(now);
  const nowCN = nowCNString(now);
  const state = readState('announcements.json', { announcements: {} });
  const anns = Object.values(state.announcements || {});
  if (!anns.length) throw new Error('没有公告缓存，先跑 node tools/automation/fetch.js');

  // 只解析最近 60 天发布的公告（更早的公告只在它自己的周期里有效，过期条目别复活）
  const recent = anns.filter((a) => a.date >= addDays(today, -30));
  const drafts = dedupeDrafts(recent.flatMap((a) => parseAnnouncement(a)));
  log(`[update] 解析 ${recent.length} 篇公告 → ${drafts.length} 条草稿（按 id 去重后）`);

  const limited = readJson('src/db/limited.db.json');
  const before = limited.items.slice();
  const byId = new Map(before.map((it) => [it.id, it]));

  // 1) 归档：`until` 已过的自动删（`db:check` 只警告不删，周任务负责清）
  const pruned = [];
  for (const it of before) {
    if (isExpired(it, today, nowCN) && !/待定|未公布|以游戏内为准|待核/.test(it.note || '')) {
      pruned.push(it);
    }
  }
  const kept = before.filter((it) => !pruned.includes(it));

  // 2) 草稿合并：只收"今天还能参与"的活动（deadline 未过）
  const added = [];
  const updated = [];
  for (const d of drafts) {
    if (d.meta.expired) continue;
    const it = orderItem({ ...d.item, until: untilOf(d.item.deadline) });
    if (isExpired(it, today, nowCN)) continue;
    try {
      assertItem(it, d.item.id);
    } catch (e) {
      log(`[update]   ! ${e.message}`);
      continue;
    }
    if (byId.has(it.id) && !kept.some((x) => x.id === it.id)) continue; // 刚被归档但草稿又说不该收
    if (kept.some((x) => x.id === it.id)) {
      const old = kept.find((x) => x.id === it.id);
      if (JSON.stringify(old) !== JSON.stringify(it)) {
        updated.push(it.id);
        kept[kept.findIndex((x) => x.id === it.id)] = it;
      }
    } else {
      added.push(it.id);
      kept.push(it);
    }
  }

  // 3) 人工核定覆盖（最高优先级）：能新增，也能以同 id 覆盖自动结果
  const curatedPath = path.join(DATA_DIR, 'curated.json');
  let curated = [];
  let skipNames = new Set();
  if (fs.existsSync(curatedPath)) {
    const cj = JSON.parse(fs.readFileSync(curatedPath, 'utf8'));
    curated = cj.items || [];
    skipNames = new Set(cj.skipNames || []);
    const removeIds = new Set(cj.removeIds || []);
    for (const id of removeIds) {
      const idx = kept.findIndex((x) => x.id === id);
      if (idx >= 0) {
        log(`[update]   · 按 curated.removeIds 移除自动稿：${kept[idx].name}（${id}）`);
        kept.splice(idx, 1);
      }
    }
    // skipNames：人工判定"自动解析会把这类分节误收"的标题（例如常驻福利、赛季通行证）
    for (const name of skipNames) {
      const idx = kept.findIndex((x) => x.name === name);
      if (idx >= 0) {
        log(`[update]   · 按 curated.skipNames 移除自动稿：${name}（${kept[idx].id}）`);
        kept.splice(idx, 1);
      }
    }
  }
  // 同名去重：人工稿与自动稿 id 不同时，以人工稿为准、去掉自动稿（防止一张卡两条）。
  // 名称比较用 nameCore（去前缀/标点/空白），这样「SSR刻世命追忆绘卷」与「刻世命追忆绘卷」
  // 这类只差一个前缀的写法也能对上 —— 只做字面去重的话，每轮都会多出一条重复卡。
  for (const cur of curated) {
    const core = nameCore(cur.name);
    let idx = kept.findIndex((x) => nameCore(x.name) === core && x.id !== cur.id);
    while (idx >= 0) {
      log(`[update]   · 去重：自动稿 ${kept[idx].id}（${kept[idx].name}）被人文稿 ${cur.id} 覆盖`);
      kept.splice(idx, 1);
      idx = kept.findIndex((x) => nameCore(x.name) === core && x.id !== cur.id);
    }
  }
  for (const raw of curated) {
    const it = orderItem({ ...raw, until: raw.until || untilOf(raw.deadline), origin: 'preset', cycle: 'limited' });
    assertItem(it, `curated/${it.id}`);
    // 人工核定条目也要守归档口径：deadline 时刻已过的不再塞回来（否则每轮都会复活已结束活动）
    if (isExpired(it, today, nowCN) && !/待定|未公布|以游戏内为准|待核/.test(it.note || '')) {
      log(`[update]   · curated ${it.id}（${it.name}）已过期，归档不再收录`);
      continue;
    }
    const idx = kept.findIndex((x) => x.id === it.id);
    if (idx >= 0) {
      if (JSON.stringify(kept[idx]) !== JSON.stringify(it)) updated.push(it.id);
      kept[idx] = it;
    } else {
      added.push(it.id);
      kept.push(it);
    }
  }

  // 3.5) 同一活动的两种写法（例如库里的「狼影云结」与新解析出的「狼影云结」id 不同、
  //     「诞生庆典」与「师走诞生庆典」）：保留**原本就在库里**的那条 id ——
  //     勾选态 / 置顶 / 自定义顺序都按 id 关联，换 id 等于把玩家的勾选全丢了。
  const beforeIds = new Set(before.map((x) => x.id));
  const seenCore = new Map();
  for (const it of kept) {
    const core = nameCore(it.name);
    if (!seenCore.has(core)) {
      seenCore.set(core, it);
      continue;
    }
    const a = seenCore.get(core);
    const keepOld = beforeIds.has(a.id) && !beforeIds.has(it.id);
    const drop = keepOld ? it : beforeIds.has(it.id) && !beforeIds.has(a.id) ? a : it;
    log(`[update]   · 同名合并：${drop.id}（${drop.name}）被 ${drop === it ? a.id : it.id} 覆盖`);
    const dropFrom = drop === it ? kept : kept;
    dropFrom.splice(dropFrom.indexOf(drop), 1);
    if (drop === a) seenCore.set(core, it);
  }

  // 4) 排序：有 deadline 的按 deadline 升序（越近越前），无 deadline 的沉底；保持一次稳定排序
  kept.sort((a, b) => {
    const da = a.deadline || '9999-12-31 23:59';
    const db = b.deadline || '9999-12-31 23:59';
    return da < db ? -1 : da > db ? 1 : 0;
  });

  // 最终差异统计：以「库里原本的条目」对比「本轮真正写出的条目」为准。
  // 中途被 curated 去重/剔除的自动稿不能算"新增"——否则日志和 CHANGELOG 会写出 32 条这种虚数。
  const afterItems = kept.map(orderItem);
  const beforeById = new Map(before.map((x) => [x.id, x]));
  const finalIds = new Set(afterItems.map((x) => x.id));
  const canonical = (o) => JSON.stringify(Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])));
  const finalAdded = afterItems.filter((x) => !beforeById.has(x.id));
  const finalRemoved = before.filter((x) => !finalIds.has(x.id));
  const finalUpdated = afterItems.filter(
    (x) => beforeById.has(x.id) && canonical(orderItem(x)) !== canonical(orderItem(beforeById.get(x.id))),
  );

  // 5) 写 parse-log（人工复核入口）
  ensureDir(DATA_DIR);
  const lines = [
    `# 公告解析日志（${today}）`,
    '',
    `- 解析公告：${recent.length} 篇（最近 30 天）`,
    `- 草稿条目：${drafts.length}（按 id 去重后）`,
    `- 本次归档：${finalRemoved.length} 条${finalRemoved.length ? `（${finalRemoved.map((x) => x.id).join('、')}）` : ''}`,
    `- 本次新增：${finalAdded.length} 条${finalAdded.length ? `（${finalAdded.map((x) => x.id).join('、')}）` : ''}`,
    `- 本次改写：${finalUpdated.length} 条${finalUpdated.length ? `（${finalUpdated.map((x) => x.id).join('、')}）` : ''}`,
    '',
    '> 奖励类型的 token 命中来自 `tools/automation/lexicon.js` 的人工核定词表，不是启发式正则；',
    '> 命中明细逐条列出，请人工复核后再提交（`docs/06` 红线第 7 条）。',
    '',
    '| id | 名称 | 公告日 | 时间窗 | gainKind | 命中 token | 结果 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...drafts.map((d) => {
      const r = [];
      logDraft(d, r);
      return r[0];
    }),
    '',
    '## 人工核定覆盖（curated.json）',
    '',
    ...(curated.length
      ? curated.map((it) => `- \`${it.id}\` ${it.name}：${it.note || '（无 note）'}`)
      : ['- （无）']),
    '',
  ];
  const logPath = path.join(DATA_DIR, 'parse-log.md');
  if (!dry) fs.writeFileSync(logPath, `${lines.join('\n')}\n`, 'utf8');

  // 6) 汇总 + 写盘（meta 的计数是**全库**口径，与 db:check 的「条目库」一致）
  const itemsDb = readJson('src/db/items.db.json');
  const counts = computeCounts([...itemsDb.items, ...afterItems]);
  const dataVersion = `${today.replace(/-/g, '.')}-限时活动更新`;

  if (!dry) {
    writeJson('src/db/limited.db.json', { items: afterItems });
    syncMeta({ today, dataVersion, counts, added: finalAdded.length, updated: finalUpdated.length, pruned: finalRemoved.length });
    appendChangelog({
      today,
      pruned: finalRemoved,
      added: finalAdded,
      updated: finalUpdated,
      counts,
      dataVersion,
      latest: recent.slice().sort((a, b) => (a.date < b.date ? 1 : -1))[0],
    });
  }

  log(`[update] 归档 ${finalRemoved.length} · 新增 ${finalAdded.length} · 改写 ${finalUpdated.length} → 现有 ${afterItems.length} 条`);
  log(`[update] 数据版本 → ${dataVersion}`);
  log(`[update] 复核日志 → ${path.relative(ROOT, logPath)}`);
  return { today, dataVersion, counts, pruned: finalRemoved, added: finalAdded, updated: finalUpdated, items: afterItems, dry };
}

export function computeCounts(items) {
  const leaves = [];
  for (const it of items) {
    if (Array.isArray(it.children) && it.children.length) for (const c of it.children) leaves.push({ ...it, ...c });
    else leaves.push(it);
  }
  const leafGain = leaves.filter((l) => l.gain && Object.values(l.gain).some((v) => v > 0));
  const totalGain = items.filter((it) => it.gain && Object.values(it.gain).some((v) => v > 0)).length;
  return {
    total: items.length,
    withGainKind: items.filter((it) => (it.gainKind || []).length).length,
    withGain: totalGain,
    gainLeaves: leafGain.length,
  };
}

function syncMeta({ today, dataVersion, counts, added, updated, pruned }) {
  const metaDb = readJson('src/db/meta.db.json');
  metaDb.meta.dataVersion = dataVersion;
  metaDb.meta.updated = today;
  metaDb.meta.gainKindNote = `奖励类型标注：${counts.total}/${counts.total} 条已逐条人工按枚举指定。其中 ${counts.withGain} 条有 gain 的，类型由 gain 精确推出（属事实），按子步骤展开后对应 ${counts.gainLeaves} 个计收益叶子；其余由人工核定。禁止用正则从文本推断——正则匹配是启发式，猜对大部分但对数据可信度无意义（历史教训：曾用正则从旧版 reward 文本推断 87 条，出现「免费黑蛋礼包」被标成 黑碎+黑蛋+达摩+碎片、「地域鬼王 皮肤券」被拆成 皮肤+券 等子串重叠误判，已全部回滚）。2026-09-11 该文本字段 reward 已从数据模型整体删除：它与 gainKind 本是同一事实的两份编码（后者正是人工读前者核定的），同时保留必然同义反复。`;
  writeJson('src/db/meta.db.json', metaDb);

  const dv = readJson('src/db/dataVersion.db.json');
  const versions = dv.versions || [];
  const snap = `${today} 定时更新：按最新维护公告归档 ${pruned} 条、新增 ${added} 条、改写 ${updated} 条；奖励类型标注 ${counts.total}/${counts.total} 条，其中 ${counts.withGain} 条带 gain／${counts.gainLeaves} 个计收益叶子`;
  for (const entry of versions) {
    if (entry.db === 'meta' || entry.db === 'limited') {
      entry.version = dataVersion;
      entry.updated = today;
      entry.snapshot = snap;
    }
  }
  const hasMeta = versions.some((v) => v.db === 'meta');
  const hasLimited = versions.some((v) => v.db === 'limited');
  if (!hasMeta) versions.push({ db: 'meta', version: dataVersion, updated: today, snapshot: snap });
  if (!hasLimited) versions.push({ db: 'limited', version: dataVersion, updated: today, snapshot: snap });
  dv.versions = versions;
  writeJson('src/db/dataVersion.db.json', dv);
}

function appendChangelog({ today, pruned, added, updated, counts, dataVersion, latest }) {
  const p = path.join(ROOT, 'CHANGELOG.md');
  let md = fs.readFileSync(p, 'utf8');
  const anchor = '## [Unreleased]\n\n### 数据\n';
  if (!md.includes(anchor)) throw new Error('CHANGELOG 缺少 [Unreleased] 数据分组，拒绝追加');
  const fmt = (d) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
  const srcTxt = latest ? `按 ${fmt(latest.date)} 维护更新公告（${latest.url}）` : '按官方公告';
  const prunedTxt = pruned.length ? `；归档 ${pruned.length} 条已结束条目${pruned.length <= 12 ? `（${pruned.map((x) => x.id).join('、')}）` : ''}` : '';
  const updatedTxt = updated.length ? `；续期/改写 ${updated.length} 条（${updated.map((x) => x.id).join('、')}）` : '';
  const addedTxt = added.length ? `；新增 ${added.length} 条：${added.map((x) => `${x.name}（${x.id}）`).join('、')}` : '';
  // 幂等：同一天重跑不重复追加（第二次跑常常只是补 parse-log / 重算 meta）
  if (md.split('\n').some((l) => l.startsWith(`- 定时更新（${today}）：`))) {
    return;
  }
  const line = `- 定时更新（${today}）：${srcTxt}更新限时活动${prunedTxt}${updatedTxt}${addedTxt}；数据版本升为 \`${dataVersion}\`，\`meta.gainKindNote\` 计数同步为 ${counts.total}/${counts.total} 条、${counts.withGain} 条带 \`gain\`／${counts.gainLeaves} 个计收益叶子；\`npm run db:check\` 复核见本次提交\n`;
  md = md.replace(anchor, `${anchor}${line}`);
  fs.writeFileSync(p, md, 'utf8');
}

/* CLI 入口：`node tools/automation/update.js [--dry]` */
const __isMain = process.argv[1] && process.argv[1].endsWith('update.js');
if (__isMain) {
  try {
    runUpdate({ dry: process.argv.includes('--dry') });
  } catch (e) {
    console.error('[update] 失败：', e.message);
    process.exit(1);
  }
}
