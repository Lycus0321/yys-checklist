/**
 * tools/automation/pinyin.js —— 中文 → 拼音 id 片段（**极简**：只覆盖条目名里真会出现的字）
 *
 * 为什么不用 npm 的 pinyin 包：这条链路每周跑一次，为几个字引一个依赖（还要进 lockfile）
 * 不划算；而且 id 只需**稳定 + 全库唯一**，好看是次要的（撞了加序号兜底，见 idFor）。
 * 表里没有的字退化成 `x<码点16进制>`，仍然合法（`^[a-z0-9_]+$`），且**确定性**（同字同码）。
 *
 * 维护：看到日志里出现 `ltd_x8c0e…` 这种丑 id 时，把那几个字补进表里即可（不影响已有 id，
 * 因为 curated.json 用的是人工核定的最终 id）。
 */

export const PINYIN = {
  // —— 活动 / 玩法 ——
  凛: 'lin', 夜: 'ye', 清: 'qing', 辉: 'hui', 寒: 'han', 枝: 'zhi', 吐: 'tu', 蕊: 'rui',
  相: 'xiang', 逢: 'feng', 集: 'ji', 结: 'jie', 刻: 'ke', 世: 'shi', 命: 'ming', 之: 'zhi',
  守: 'shou', 护: 'hu', 的: 'de', 契: 'qi', 约: 'yue', 绘: 'hui', 星: 'xing', 筑: 'zhu', 愿: 'yuan',
  酣: 'han', 眠: 'mian', 遐: 'xia', 梦: 'meng', 幸: 'xing', 运: 'yun', 蹦: 'beng', 跳: 'tiao',
  今: 'jin', 忆: 'yi', 召: 'zhao', 唤: 'huan', 归: 'gui', 华: 'hua',
  狼: 'lang', 影: 'ying', 云: 'yun', 万: 'wan', 卡: 'ka', 妄: 'wang', 瑰: 'gui', 局: 'ju',
  百: 'bai', 鬼: 'gui', 棋: 'qi', 六: 'liu', 道: 'dao', 门: 'men', 新: 'xin', 区: 'qu', 界: 'jie',
  弈: 'yi', 破: 'po', 藏: 'cang', 于: 'yu', 心: 'xin', 追: 'zhui', 卷: 'juan',
  无: 'wu', 大: 'da', 型: 'xing', 版: 'ban', 本: 'ben', 活: 'huo', 动: 'dong',
  第: 'di', 三: 'san', 弹: 'dan', 海: 'hai', 诸: 'zhu', 师: 'shi', 走: 'zou',
  诞: 'dan', 生: 'sheng', 庆: 'qing', 典: 'dian', 遇: 'yu', 聚: 'ju', 回: 'hui', 系: 'xi', 列: 'lie',
  福: 'fu', 气: 'qi', 赏: 'shang', 祈: 'qi', 礼: 'li', 飨: 'xiang', 筵: 'yan',
  商: 'shang', 店: 'dian', 帖: 'tie', 偿: 'chang', 还: 'huan', 赴: 'fu', 灵: 'ling',
  征: 'zheng', 战: 'zhan', 现: 'xian', 时: 'shi', 魔: 'mo', 聊: 'liao', 勋: 'xun', 章: 'zhang',
  收: 'shou', 益: 'yi', 上: 'shang', 龙: 'long', 珏: 'jue', 素: 'su', 玉: 'yu', 浮: 'fu', 岚: 'lan',
  皮: 'pi', 肤: 'fu', 金: 'jin', 弓: 'gong', 启: 'qi', 明: 'ming',
  // —— 常见定语 / 数量 ——
  一: 'yi', 二: 'er', 四: 'si', 五: 'wu', 六: 'liu', 七: 'qi', 八: 'ba', 九: 'jiu', 十: 'shi',
  春: 'chun', 夏: 'xia', 秋: 'qiu', 冬: 'dong', 节: 'jie', 限: 'xian', 定: 'ding',
  登: 'deng', 录: 'lu', 签: 'qian', 到: 'dao', 奖: 'jiang', 励: 'li', 领: 'ling', 取: 'qu',
  兑: 'dui', 换: 'huan', 城: 'cheng', 妖: 'yao', 怪: 'guai', 退: 'tui', 治: 'zhi',
  狩: 'shou', 猎: 'lie', 首: 'shou', 挑: 'tiao', 副: 'fu', 少: 'shao', 女: 'nv', 樱: 'ying', 联: 'lian',
  秘: 'mi', 魂: 'hun', 屋: 'wu', 打: 'da', 折: 'zhe', 缘: 'yuan', 趣: 'qu', 游: 'you',
  术: 'shu', 印: 'yin', 共: 'gong', 鸣: 'ming', 小: 'xiao', 纸: 'zhi', 人: 'ren',
  插: 'cha', 画: 'hua', 寻: 'xun', 都: 'du', 市: 'shi', 阴: 'yin', 阳: 'yang', 谎: 'huang', 言: 'yan',
  造: 'zao', 力: 'li', 免: 'mian', 费: 'fei', 惠: 'hui', 比: 'bi', 寿: 'shou', 阁: 'ge',
  赞: 'zan', 助: 'zhu', 庇: 'bi', 佑: 'you', 灵: 'ling', 宠: 'chong', 下: 'xia', 逐: 'zhu', 英: 'ying', 中: 'zhong', 空: 'kong', 极: 'ji', 品: 'pin',
};

/** 把条目名转成 id 片段；不认识的汉字退化成 `x<码点16进制>`，结果永远匹配 [a-z0-9_] */
export function toSlug(text) {
  let out = '';
  for (const ch of String(text || '')) {
    if (/[a-zA-Z0-9]/.test(ch)) out += ch.toLowerCase();
    else if (PINYIN[ch]) out += PINYIN[ch];
    else if (/[\u4e00-\u9fff]/.test(ch)) out += `x${ch.codePointAt(0).toString(16)}`;
  }
  return out.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 28) || 'item';
}
