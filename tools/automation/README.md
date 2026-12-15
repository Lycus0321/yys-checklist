# 限时活动自动更新链路（`tools/automation/`）

> 每周二 20:00 由 DSH 定时任务触发：抓官方维护公告 → 解析限时活动 → 校验 → 提交 GitHub → Docker 重部署。
> 干活前先读 `AGENTS.md` 与 `docs/06-limited-intake.md`；本文件只讲**这条链路怎么跑、为什么会这么设计**。

## 一、跑一次

```bash
node tools/automation/run.js              # 全流程（抓取 → 合并 → 校验 → 构建 → 提交 → 推送 → 部署）
node tools/automation/run.js --dry        # 只抓取 + 解析，不写任何文件
node tools/automation/run.js --no-push    # 提交但不推
node tools/automation/run.js --no-deploy  # 不重建容器
```

单步跑：

```bash
node tools/automation/fetch.js            # 只抓公告，落 state/announcements.json
node tools/automation/update.js --dry     # 只解析 + 打印合并计划
node tools/automation/update.js           # 落库（会写 limited.db.json / meta / dataVersion / CHANGELOG）
```

npm 别名：`npm run yys:fetch` / `npm run yys:update` / `npm run yys:weekly`。

## 二、文件

| 文件 | 作用 |
| --- | --- |
| `fetch.js` | 抓 `https://yys.163.com/news/update/` 列表页 + 正文（`div.artText`），按 URL 去重缓存 |
| `sources.js` | **人工登记**的补充官方源（网易号长文）；不放攻略站/博主预测（`docs/06` §6 第 5 步） |
| `parse.js` | 公告正文 → 条目草稿：分节、活动名、时间三兄弟、备注骨架 |
| `lexicon.js` | **人工核定**的奖励类型词表（不是启发式正则，见下） |
| `pinyin.js` | 中文 → id 片段；不认识的字退化成 `x<码点>`，保证 id 合法且确定 |
| `update.js` | 合并进 `limited.db.json`、同步 `meta`/`dataVersion`/`CHANGELOG`、产出解析日志 |
| `run.js` | 定时任务入口：全链路 + 幂等 + 日志 |
| `data/curated.json` | **人工核定覆盖**：最高优先级，逐条确认过 name / gainKind / deadline / note |
| `data/parse-log.md` | 每次解析的逐条命中明细（复核入口，随提交入库） |
| `state/`（不进 git） | 公告原文快照 + 每次运行的日志 |

## 三、红线怎么落地

### 1. 奖励类型：词表，不是正则推断

`AGENTS.md` 第 7 条禁止"用正则从奖励文本反推奖励类型"。这里的做法是：

- `lexicon.js` 是一张**人逐条核定的白名单**（`勾玉`→jade、`神秘的符咒`→blueTicket …），每个 token 是完整词、语义唯一；
- 命中结果全部写进 `data/parse-log.md`，**逐条列出命中的 token** 供复核；
- 拿不准就**不标**（`gainKind` 留空），这永远合法；`gain` 只在三币种有保底数值时才写，且必须与 `gainKind` 成对。

新增活动出现新词时：人工判断"是不是确定会掉这类东西"→ 是才加进 `lexicon.js`。宁可漏标（少一个徽章），不要错标。

### 2. 语义判断交给 `curated.json`

自动解析只产出**骨架**（id / 名称 / 时间 / 备注第一句）。下面这些必须人看过再定，一律写进 `curated.json`（同 id 覆盖自动稿）：

- 卡该怎么拆（一个版本活动里的礼帖 / 商店 / 二阶段，是拆三张卡还是并一张）；
- `deadline` 到底按"玩法结束"还是"领奖结束"；
- `note` 写玩家可见的事实（不写维护口径）；
- `gainKind` / `gainNote` 的最终取舍。

`curated.json` 还支持三个清单：

- `skipNames`：自动解析会误收的分节标题（例如新区常驻福利），按名称精确剔除；
- `removeIds`：语义重复 / 不该收的自动稿，按 id 剔除；
- `items`：人工核定条目（同 id 覆盖，或新增）。

### 3. 同名合并与 id 稳定

同一活动在两期公告里可能被写成不同名字（`SSR刻世命追忆绘卷` vs `刻世命追忆绘卷`），自动稿的 id 也就不同。
`update.js` 用 `nameCore`（去 SSR/SP 前缀、标点、泛称）比较名称，**保留原本就在库里那条的 id** ——
勾选态 / 置顶 / 自定义顺序都按 id 关联，换 id 等于把玩家的勾选全丢了。

### 4. 归档

- `until < today` 或 `deadline` 的日期部分 `< today`（只比日期，避免把今天 05:00 截止的当过期）→ 删除；
- `note` 里标了 `待定 / 未公布 / 以游戏内为准 / 待核` 的不删（属"已知的未知"，`db:check` 也不报警）。

### 5. 提交前必须过闸

`run.js` 的顺序是：`db:check` → `vitest` → `build` → 提交 → 推送 → 部署。
任一步失败即中止，**不会推到 GitHub、也不会重启容器**。数据没变化则幂等退出（不提交、不重建镜像）。

提交身份显式指定 `Jachin-Luo <Jachin-Luo@users.noreply.github.com>`（`AGENTS.md` 第 10 条：本机没有 git user 配置，且不要改 git config）。

`dist/` **随发布入库**（`AGENTS.md` 自检表），所以每次构建后把 `dist/` 一起提交。

## 四、已知边界（如实写）

- **只采官方**：列表页最近 15 篇 + `sources.js` 人工登记的官方号长文；攻略站、博主预测不采信。
  代价是"官方只发了短讯、还没出维护公告"的活动（例如 12/16 的 `赴灵征战`）要靠 `sources.js` 手工补一条。
- **解析是骨架级**：分节标题里的活动名、时间窗口、备注第一句能自动取；拆卡、收益类型、文案质量靠 `curated.json`。
- **`现世逢魔寮勋章UP` 这类周更活动**官方不发单独公告，只能按"每周随维护开启"的惯例登记，
  `note` 里标 `待核`；下一期公告出来后以公告为准。
- **没有回滚自动化**：推错了就 `git revert` 后重跑部署（`docker run` 用旧 tag 也能立刻回退，历史镜像名形如 `lycus/yys-checklist:YYYY-MM-DD-HHMMSS`）。
- **不自动改 `docs/` 的数据版本头**：`docs/01`–`06` 与 `AGENTS.md` 的"对应数据版本"是文档一致性检查项，
  自动改写容易误伤正文；需要时人工同步（`meta.dataVersion` / `dataVersion.db.json` 是自动的）。

## 五、排查

| 现象 | 先看 |
| --- | --- |
| 抓不到公告 | `state/run-*.log` 的 `[fetch]` 行；`curl -I https://yys.163.com/news/update/` |
| 自动稿明显多/少 | `data/parse-log.md` 的"命中 token"列与"结果"列 |
| `db:check` 报错 | 先跑 `npm run db:check` 看逐条错误，再对照 `docs/06` §7 |
| 提交为空但数据变了 | `git status` 看是不是改到了白名单之外的路径（`run.js` 的 `COMMIT_PATHS`） |
| 部署后页面没变 | `docker ps` 看容器是否重启；`curl http://127.0.0.1:8080/ \| head`；`docker logs yys-checklist` |
