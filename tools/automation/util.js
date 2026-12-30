/**
 * tools/automation/util.js —— 定时更新链路的公共小件
 *
 * 为什么单独放一份：抓取 / 解析 / 落库三个脚本都要用同样的时间运算、JSON 读写与日志，
 * 各写一套的话"截止日 +1 天"这类口径会分叉。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const STATE_DIR = path.join(ROOT, 'tools', 'automation', 'state');
export const DATA_DIR = path.join(ROOT, 'tools', 'automation', 'data');
/** 与游戏同区：官方公告按北京时间，机器时区可能不同，故一律显式 +08:00 */
export const TZ = '+08:00';

export const log = (...args) => console.log(...args);

/** 北京时间的“今天” YYYY-MM-DD */
export function todayCN(now = new Date()) {
  const t = new Date(now.getTime() + 8 * 3600_000);
  return t.toISOString().slice(0, 10);
}

/** 北京时间的“现在” YYYY-MM-DD HH:mm（用于精确判断当天 05:00 截止这类时刻） */
export function nowCNString(now = new Date()) {
  const t = new Date(now.getTime() + 8 * 3600_000);
  return t.toISOString().slice(0, 16).replace('T', ' ');
}

/** YYYY-MM-DD 加 n 天（纯日历运算，不受时区影响） */
export function addDays(date, n) {
  const d = new Date(`${date}T00:00:00${TZ}`);
  d.setUTCDate(d.getUTCDate() + n);
  return new Date(d.getTime() + 0).toISOString().slice(0, 10);
}

/** 两个 YYYY-MM-DD 之间差几天（b - a） */
export function diffDays(a, b) {
  const ta = new Date(`${a}T00:00:00${TZ}`).getTime();
  const tb = new Date(`${b}T00:00:00${TZ}`).getTime();
  return Math.round((tb - ta) / 86400_000);
}

export function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}

/** 与原文件同样缩进（2 空格）+ 末尾换行，避免整文件 diff 噪音 */
export function writeJson(rel, obj) {
  const p = path.join(ROOT, rel);
  fs.writeFileSync(p, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

export function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

/** state/ 下的相对读写（不进 git 也可，见 .gitignore 说明） */
export function readState(name, fallback) {
  const p = path.join(STATE_DIR, name);
  if (!fs.existsSync(p)) return fallback;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function writeState(name, obj) {
  ensureDir(STATE_DIR);
  fs.writeFileSync(path.join(STATE_DIR, name), `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

/** 把任意字符串压成合法 id 片段：只留 a-z0-9_ */
export function slugAscii(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
}
