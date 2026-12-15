/**
 * tools/automation/lexicon.js —— 奖励类型词表（**人工核定**，不是正则推断）
 *
 * ⚠️ 这是 `AGENTS.md` 红线第 7 条（"不要用正则从奖励文本反推奖励类型"）在自动化里的落地方式：
 *   - 红线禁止的是**启发式猜测**（旧版正则把「免费黑蛋礼包」拆成 黑碎+黑蛋+达摩+碎片、
 *     把「地域鬼王 皮肤券」拆成 皮肤+券 那类子串重叠误判）；
 *   - 这里是**人逐条核定的白名单**：每个 token 都是完整词、语义唯一、只映射到 9 类枚举之一，
 *     命中结果全部写进 `tools/automation/data/parse-log.md` 供复核；
 *   - **不确定就不标**（`gainKind` 留空），这永远合法：`gain` 只在三币种有保底数值时才写，
 *     且 `gain` 与 `gainKind` 必须成对出现。
 *
 * 维护方式：新活动出现新词 → 人工判断该词是不是"确定会掉这类东西" → 是才加进来。
 * 宁可漏标（少一个徽章）也不要错标（玩家照徽章攒体力/勾玉）。
 */

/** token → gainKind。token 必须能独立成词；顺序无关，命中即全部收集 */
export const GAIN_TOKENS = [
  // 勾玉
  ['勾玉', 'jade'],
  // 蓝票 / 神秘符咒 / SSR·SP 召唤券 都等价于"蓝票"这一资源
  ['神秘的符咒', 'blueTicket'],
  ['神秘符咒', 'blueTicket'],
  ['蓝票', 'blueTicket'],
  ['SSR/SP式神召唤券', 'blueTicket'],
  ['SSR/SP 式神召唤券', 'blueTicket'],
  // 黑碎：只认显式黑碎与黑蛋（1 黑蛋 = 25 黑碎，折算是数据口径，见 docs/06 §3.2）
  ['黑碎', 'blackFrag'],
  ['黑蛋', 'blackFrag'],
  ['黑色达摩', 'blackFrag'],
  // 皮肤券
  ['皮肤券', 'skinTicket'],
  // 勋章 / 功勋（2026-09-30 起合并为一类）
  ['寮勋章', 'medal'],
  ['阴阳寮勋章', 'medal'],
  ['勋章', 'medal'],
  ['功勋', 'medal'],
  // 御魂
  ['御魂', 'soul'],
  // 金币
  ['金币', 'gold'],
  // 体力
  ['体力', 'stamina'],
  // SSR/SP：只有"确定给整只/召唤券"的写法才标；碎片不标（碎片 ≠ 式神）
  ['SSR/SP式神', 'ssr'],
  ['SSR/SP', 'ssr'],
  ['SSR全集赏', 'ssr'],
];

/**
 * 从一段**活动奖励描述文本**里收集奖励类型。
 *
 * 规则：
 *  1. 只认完整 token（这里一个 token 就是一个人工核定的完整词，不做拆分）；
 *  2. 同一次出现在文本里就记一次；
 *  3. 命中超过 8 项时按 `GAIN_KIND` 里靠前的顺序截断（`db:check` 的 8 项上限）；
 *  4. 返回 `{ kinds, hits }`，`hits` 是 `[token, kind]` 明细，给 parse-log 用。
 */
export function collectGainKinds(text) {
  const src = String(text || '');
  const hits = [];
  const kinds = [];
  for (const [token, kind] of GAIN_TOKENS) {
    if (src.includes(token) && !hits.some(([, k]) => k === kind)) {
      hits.push([token, kind]);
      kinds.push(kind);
    }
  }
  return { kinds: kinds.slice(0, 8), hits };
}

/**
 * 命中关系里最容易误判的几组，写进日志时给复核者提个醒
 * （词表是人工核定的，但文本里出现"皮肤券"不等于活动一定发皮肤券，所以本人仍要复核）。
 */
export const REVIEW_HINTS = [
  ['皮肤券', '文本提到皮肤券 ≠ 活动发皮肤券（可能是消耗/兑换），复核后再留'],
  ['SSR/SP', 'SSR/SP 只要不是"整只式神/召唤券"，可能只是概率 UP 描述，需求确认'],
  ['御魂', '御魂类常为随机/额外掉落，只有确定保底时才算进类型'],
];
