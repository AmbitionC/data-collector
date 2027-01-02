---
name: nowcoder-ops-review
description: Agent Journey 牛客双账号（妙脆角猫 Chrome + 小陈的小木屋 Edge）运营内容复盘 Skill：只读拉取双号自发帖子（文章 vs 动态、阅读/赞/评/藏、评论区回复）、双号评论与带域名引流存活率、楼中楼 AI 味风险巡检及同期热榜对照，生成周复盘报告并按安全护栏反哺 interview-ops-writing 与反向测评集。用户说「复盘牛客运营」「看看这周牛客数据」「查引流存活」「有没有被说 AI」或处理每周日自动周报时使用。
---

# 牛客双账号运营内容复盘 Skill

这是 **Agent Journey** 牛客双号运营的闭环复盘规范，适用于 Codex、Claude Code、Antigravity 与每周定时复盘任务。

- 复盘只读采集脚本：[scripts/nowcoder-ops-review.mjs](../../../scripts/nowcoder-ops-review.mjs)
- 共用写作内核与热帖技巧库：[interview-ops-writing](../interview-ops-writing/SKILL.md) / [hot-post-learnings.md](../interview-ops-writing/references/hot-post-learnings.md)
- AI 味反向测评集规范：[nowcoder-ai-smell.md](../data-collector-delivery/references/nowcoder-ai-smell.md)
- 整站商业漏斗复盘手册：[growth-review-playbook.md](/Users/chenhao/code/Journeys/Agent%20Journey/front-end-journey/docs/growth-review-playbook.md)

## 一、什么时候跑

1. **固定周复盘**：本机 LaunchAgent `com.data-collector.nowcoder-review` 每周日 **21:00（北京时间）** 自动执行只读脚本，生成 `~/.data-collector/nowcoder-review/weekly-YYYY-MM-DD.{md,json}` 并弹出通知。
2. **按需复盘**：用户随时提问「复盘这周牛客运营」「查查最近发帖/引流表现」「看看动态和文章哪个效果好」「有没有被认出是 AI」时执行。

## 二、标准复盘 4 步流程

### 第 1 步：拉取实时只读快照（严禁凭印象或缓存编数字）

```bash
node /Users/chenhao/code/data-collector/scripts/nowcoder-ops-review.mjs --days 14
```

- 默认扫近 14 天（周报可用 `--days 7`，月度复盘用 `--days 30`）。
- 脚本只调用牛客公开只读详情/评论/热榜接口，**不占 Edge/Chrome 浏览器，不触发任何发帖或登录操作**。
- 读取生成的 `~/.data-collector/nowcoder-review/weekly-YYYY-MM-DD.md` 与上一期报告，形成环比对照。

### 第 2 步：四维实盘诊断

对每个账号（**Chrome `544222414` 妙脆角猫** / **Edge `154061340` 小陈的小木屋**）分别完成 4 项核对：

1. **曝光与互动效率**：
   - 对比 **动态（`/feed/main/detail/`）vs 文章（`/discuss/`）** 的阅读中位数、评论率、点赞率、收藏率。
   - 对比不同内容形态（妙脆角猫：单场面经 / 专题题单 / 央国企 / 晚间二选一动态；小陈的小木屋：大厂职场实话 / AI 行业前瞻 / 独立开发随笔）的真实跑赢与跑输原因。
   - 重点复盘 Top 3 为什么有人看/有人评（标题直击痛点？立场鲜明？信息密度？），以及发布 ≥2 天的 Bottom 3 为什么哑火（太像教科书？标题自嗨？受众太窄？）。
2. **引流合规与存活率**：
   - 核对双号近 7 天/14 天 `agent-journey.cn` 实际占比是否稳定在 **7–10%**（不超 Bridge 11% 上限、无连续引流）。
   - 逐条核对带域名评论与带域名帖子的线上存活状态（`alive` vs `missing`）：**只要出现连续 2 条以上带域名评论静默消失或出现官方审核/验证告警，立刻标红提示暂停复查**。
3. **去 AI 味风控巡检**：
   - 逐条看报告里的「疑似 AI 味 / 推销负面反馈告警」与高赞正向楼中楼回复。
   - 确认新被质疑 AI 的案例到底踩了哪条套路（复述楼主？点评员腔？1.2.3.4 教辅风？标题逗号腔？）。
4. **站外热点雷达对照**：
   - 把报告中的「同期牛客热榜 Top 10」（必要时辅以 `refresh-hot-learnings.mjs`）和本号近期发帖对照，提炼下周可切入的新职场/求职/AI 热点话题。

### 第 3 步：输出简洁复盘结论（三段式，行动 ≤ 3 条）

向用户汇报时固定按三段给出，不写空话：
1. **数据快照**（双号发帖/评论/引流占比/存活/AI 告警核心数字 + 与上期变化）。
2. **3 个关键发现**（必须由具体帖子标题、评论文本和真实数据推出，禁止泛泛而谈）。
3. **下周调整建议（最多 3 条可执行动作）**（如调整某形态占比、禁用新出现的 AI 套路词、给某号加某个新切入主题、核查某条异常消失引流评）。

### 第 4 步：闭环沉淀与安全护栏（非常重要）

- **允许直接沉淀的观察性资产**（在用户发起复盘且核验属实后）：
  - 将本期实证观察（① 新验证有效的高互动标题/形态 ② 实测跑输的避坑样本 ③ 新趋势钩子）追加到 [interview-ops-writing/references/hot-post-learnings.md](../interview-ops-writing/references/hot-post-learnings.md) 末尾，让牛客与小红书下次写作自动吸收。
  - 若抓到新的「被读者直接说是 AI」真实案例，整理进 `tests/fixtures/nowcoder-ai-smell/cases.json` 候选列表，并跑 `node scripts/nowcoder-ai-smell-eval.mjs` 回归验证。
- **严禁自动擅改的硬边界**：
  - 定时周报脚本只做只读采集与报告落盘，**绝不自动修改** `autopilot.ts` / `edgeAutopilot.ts` / `humanVoice.ts` 代码、不自动改 `comments.lead.json` 引流开关或预算上限、不自动停启任何 LaunchAgent。所有策略与代码改动必须给出明确方案并由用户拍板后再实施。
