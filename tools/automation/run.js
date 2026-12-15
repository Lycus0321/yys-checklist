/**
 * tools/automation/run.js —— 周更流水线（定时任务入口）
 *
 * 流程：抓公告 → 解析合并 → 数据校验 → 单测/构建 → 提交 → 推送 GitHub → Docker 重部署
 *
 * 设计原则：
 *   - **幂等**：数据没变化就什么都不做（不提交、不重建镜像），退出码 0；
 *   - **可回滚**：先本地校验（`db:check` + `vitest`）再提交；构建失败不推远端；
 *   - **可观测**：每一步都打到 `tools/automation/state/run-<时间>.log`；
 *   - **提交身份显式指定**（`AGENTS.md` 红线第 10 条：本机没有 git user）
 *
 * 用法：
 *   node tools/automation/run.js                 # 全流程
 *   node tools/automation/run.js --dry           # 只抓取+解析，不写文件
 *   node tools/automation/run.js --no-push       # 本地提交但不推
 *   node tools/automation/run.js --no-deploy     # 不重建容器
 *   node tools/automation/run.js --skip-tests    # 跳过 vitest（不推荐）
 */
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, STATE_DIR, ensureDir, todayCN } from './util.js';
import { main as fetchMain } from './fetch.js';
import { runUpdate } from './update.js';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const DRY = has('--dry');
const NO_PUSH = has('--no-push');
const NO_DEPLOY = has('--no-deploy');
const SKIP_TESTS = has('--skip-tests');
const IMAGE = 'lycus/yys-checklist';
const CONTAINER = 'yys-checklist';
const PORT = '127.0.0.1:8080';

/* ------------------------------------------------------------------ 日志 */

const STAMP = new Date().toISOString().replace(/[:.]/g, '-');
ensureDir(STATE_DIR);
const LOG_FILE = path.join(STATE_DIR, `run-${STAMP}.log`);
const buffer = [];
function out(...parts) {
  const line = parts.join(' ');
  buffer.push(line);
  console.log(line);
  fs.writeFileSync(LOG_FILE, `${buffer.join('\n')}\n`, 'utf8');
}

function sh(cmd, opts = {}) {
  return execSync(cmd, { cwd: ROOT, stdio: 'pipe', encoding: 'utf8', ...opts }).trim();
}

function git(argsArr, opts = {}) {
  return execFileSync('git', argsArr, { cwd: ROOT, encoding: 'utf8', ...opts }).trim();
}

/* ------------------------------------------------------------------ 步骤 */

function stepFetch() {
  out('\n== 1/7 抓取官方公告 ==');
  return fetchMain({ force: false });
}

function stepUpdate() {
  out('\n== 2/7 解析并合并限时活动 ==');
  const r = runUpdate({ dry: DRY });
  out(`   归档 ${r.pruned.length} · 新增 ${r.added.length} · 改写 ${r.updated.length} · 现有 ${r.items.length} 条`);
  out(`   数据版本：${r.dataVersion}`);
  out(`   复核日志：tools/automation/data/parse-log.md`);
  return r;
}

function stepCheck() {
  out('\n== 3/7 数据校验（npm run db:check）==');
  const res = execSync('npm run db:check', { cwd: ROOT, encoding: 'utf8' });
  const tail = res.trim().split('\n').filter((l) => /校验|周期分布|固定收益|警告|已过期|错误/.test(l));
  out(tail.length ? tail.map((l) => `   ${l}`).join('\n') : '   （无摘要行）');
  if (/[1-9]\d* 个错误|错误：\s*[1-9]/.test(res) || /0 错误/.test(res) === false) {
    throw new Error('db:check 未通过，终止');
  }
  return res;
}

function stepTests() {
  if (SKIP_TESTS) return out('\n== 4/7 单测：已跳过（--skip-tests）==');
  out('\n== 4/7 单测 + 构建（vitest / build）==');
  const t = execSync('npx vitest run --reporter=dot', { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const m = /Test Files\s+(\d+)[\s\S]*?Tests\s+(\d+)/.exec(t);
  out(`   vitest：${m ? `${m[1]} 文件 / ${m[2]} 用例` : '通过'}`);
  const b = execSync('npm run build', { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const pm = /precache\s+(\d+) entries/.exec(b);
  out(`   build：OK${pm ? `（precache ${pm[1]} 条）` : ''}`);
}

/** 只把这些路径纳入提交 —— 避免把 reports/、state/ 之类误提交（它们本就在 .gitignore，但双保险） */
const COMMIT_PATHS = [
  'src/db/limited.db.json',
  'src/db/meta.db.json',
  'src/db/dataVersion.db.json',
  'CHANGELOG.md',
  'package.json',
  'dist',
  'Dockerfile',
  'nginx.conf',
  'tools/automation/run.js',
  'tools/automation/fetch.js',
  'tools/automation/parse.js',
  'tools/automation/update.js',
  'tools/automation/util.js',
  'tools/automation/lexicon.js',
  'tools/automation/pinyin.js',
  'tools/automation/sources.js',
  'tools/automation/data/curated.json',
  'tools/automation/data/parse-log.md',
  'tools/automation/README.md',
  '.gitignore',
];

function stepCommit(update) {
  out('\n== 5/7 提交（仅限数据/产物/工具路径）==');
  for (const p of COMMIT_PATHS) {
    try {
      git(['add', '--', p]);
    } catch {
      /* 路径不存在（例如首次跑还没有 curated.json）时跳过 */
    }
  }
  git(['rm', '--cached', '-r', '--ignore-unmatch', '--quiet', 'tools/automation/state']);
  const diff = git(['diff', '--cached', '--name-only']);
  if (!diff) {
    out('   没有需要提交的变更（幂等退出）');
    return null;
  }
  const files = diff.split('\n').filter(Boolean);
  out(`   暂存 ${files.length} 个文件：${files.slice(0, 8).join(', ')}${files.length > 8 ? ' …' : ''}`);
  const msg = `data: 定时更新限时活动（${update.today}）\n\n按官方维护公告归档 ${update.pruned.length} 条、新增 ${update.added.length} 条、改写 ${update.updated.length} 条；数据版本 ${update.dataVersion}。\n\n- 抓取：tools/automation/fetch.js\n- 解析：tools/automation/parse.js（奖励类型走人工核定词表 lexicon.js）\n- 校验：npm run db:check + vitest + build\n- dist/ 随发布入库（AGENTS.md 红线）`;
  execFileSync('git', ['commit', '-m', msg], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Jachin-Luo',
      GIT_AUTHOR_EMAIL: 'Jachin-Luo@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'Jachin-Luo',
      GIT_COMMITTER_EMAIL: 'Jachin-Luo@users.noreply.github.com',
    },
  });
  const sha = git(['rev-parse', '--short', 'HEAD']);
  const who = git(['log', '-1', '--format=%an <%ae> | %cn <%ce>']);
  out(`   已提交 ${sha}（${who}）`);
  return sha;
}

function stepPush() {
  if (NO_PUSH) return out('\n== 推送：已跳过（--no-push）==');
  out('\n== 6/7 推送 GitHub（origin main）==');
  git(['push', 'origin', 'HEAD:main']);
  out(`   已推送：${git(['rev-parse', '--short', 'HEAD'])}`);
}

function stepDeploy() {
  if (NO_DEPLOY) return out('\n== 7/7 部署：已跳过（--no-deploy）==');
  out('\n== 7/7 Docker 重部署 ==');
  const tag = `${todayCN()}-${STAMP.slice(11, 19)}`;
  out(`   构建镜像 ${IMAGE}:${tag}（Dockerfile 用仓库内已提交的 dist/）`);
  execSync(`docker build -t ${IMAGE}:${tag} .`, { cwd: ROOT, stdio: 'inherit' });
  execSync(`docker tag ${IMAGE}:${tag} ${IMAGE}:latest`, { cwd: ROOT });

  out(`   重启容器 ${CONTAINER}`);
  try {
    execSync(`docker stop ${CONTAINER}`, { stdio: 'pipe' });
  } catch {
    /* 首次部署时容器可能不存在 */
  }
  const exists = (() => {
    try {
      return execSync(`docker inspect -f '{{.Name}}' ${CONTAINER} 2>/dev/null`, { encoding: 'utf8' }).trim();
    } catch {
      return '';
    }
  })();
  if (exists) execSync(`docker rm ${CONTAINER}`, { stdio: 'pipe' });
  execSync(
    `docker run -d --name ${CONTAINER} --restart unless-stopped -p ${PORT}:80 ${IMAGE}:${tag}`,
    { stdio: 'pipe' },
  );

  out('   健康检查…');
  let ok = false;
  for (let i = 0; i < 20; i += 1) {
    try {
      const body = execSync(`curl -fsS http://${PORT}/ | head -c 2000`, { encoding: 'utf8' });
      if (/<title>|囤囤鼠/.test(body)) {
        ok = true;
        break;
      }
    } catch {
      /* 容器还在起 */
    }
    execSync('sleep 1');
  }
  if (!ok) throw new Error(`容器起了但 ${PORT} 没响应，请 docker logs ${CONTAINER} 排查`);
  const status = execSync(`docker ps --filter name=${CONTAINER} --format '{{.Status}}'`, { encoding: 'utf8' }).trim();
  out(`   部署成功：http://${PORT}/（${status}）`);
  return tag;
}

/* ------------------------------------------------------------------ 主流程 */

(async () => {
  const t0 = Date.now();
  out(`定时更新开始：${new Date().toISOString()}（北京 ${todayCN()}）`);
  out(`日志：${path.relative(ROOT, LOG_FILE)}${DRY ? '（--dry）' : ''}`);

  const fetched = await stepFetch();
  if (fetched.added === 0) out('   没有新公告（仍会检查过期条目与数据一致性）');

  const update = stepUpdate();
  if (DRY) {
    out('\n--dry：已停在写盘前，未改动任何文件');
    return;
  }
  stepCheck();
  stepTests();

  const sha = stepCommit(update);
  if (!sha) {
    out('\n数据无变化，流程结束（无需推送/部署）');
    return;
  }
  stepPush();
  stepDeploy();

  out(`\n完成，用时 ${Math.round((Date.now() - t0) / 1000)}s`);
})().catch((e) => {
  out(`\n!! 失败：${e.message}`);
  if (e.stdout) out(String(e.stdout).slice(-2000));
  if (e.stderr) out(String(e.stderr).slice(-2000));
  out(`详细日志：${path.relative(ROOT, LOG_FILE)}`);
  process.exit(1);
});
