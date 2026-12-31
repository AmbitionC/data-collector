# 牛客面经与备考整理帖

写法和情绪表达另见 [活人感与情绪](nowcoder-voice.md)（2026-11-09 用户要求评论和文章都带点情绪和活人感）。

Use the plugin CLI for article actions. Browser UI is for explicit role setup, development inspection or a preserved manual handoff. Collection run contracts do not represent article publication.

## Two browser roles

In each browser's Data Collector sidepanel, select and save its connection role:

- Edge old account: **采集与评论** (`collector`, default).
- Chrome posting account: **牛客发文** (`articles`).

There is one connection per role. The articles connection does not replace the collector. Saving roles and reloads require all relevant work to be idle. Never rotate accounts to get around a limit or verification pause. Reuse each browser's existing login; do not export cookies.

A first installation defaults to collector. Save Chrome as articles first. From v0.4.64, a displaced collector keeps checking health/build information once a minute and can first reclaim its empty channel when another browser's article connection is ready. This vacancy-only intent is persisted before connecting and survives worker restarts, failures and reauthorization; subsequent safe reconnects do not require the article browser to stay online. Admission rechecks vacancy so it cannot displace a newer collector, including one still sending its hello. It never replays a publication or clears a verification pause. Older displaced clients stopped their health checks and may require one reload to receive this correction; verify actual runtimes rather than claiming automatic recovery from the code alone. Explicit “重新连接” remains available for intentional manual takeover.

From `/Users/chenhao/code/data-collector`, use the built CLI:

```bash
node packages/bridge/dist/cli.js nowcoder articles runtime
node packages/bridge/dist/cli.js nowcoder articles account --browser chrome --account 123456789
node packages/bridge/dist/cli.js nowcoder articles limits
```

The account command opens the specified own profile and verifies an owner-only settings entry. Require `kind: account` and the intended userId/nickname. The runtime's browser family alone does not establish the website login. The numeric account ID above is an example; replace it with the intended account ID observed in the current task.

## Prepare a private draft

Keep files under an ignored `_inbox/_reports/...` directory outside the public collector repo. Use an absolute local JSON path (at most128KB).

### 标题、多风格写作与网站承接（2026-12-31 更新）

- **共用写作内核**：面经与求职帖的多风格轮换、热帖技巧持续吸收和极简 `agent-journey.cn` 引出规范统一维护在跨平台共用 Skill [interview-ops-writing](../../interview-ops-writing/SKILL.md)（及其 [style-library.md](../../interview-ops-writing/references/style-library.md) 与 [hot-post-learnings.md](../../interview-ops-writing/references/hot-post-learnings.md)），牛客与小红书同步遵循，**不再强求前 200 字出现「整理/备考/题单/模拟/练习」读后感开场，也不再把单场面经硬砍为 5–7 题**。
- **标题**：单场面经只写公司、岗位、轮次（如 `腾讯后台开发一面`），不加「整理版/备考题单/复盘」后缀；跨场专题真题清单和晚间二选一短帖用口语平实标题，不用「统计/汇总/干货/速看/收藏」营销词。
- **多风格轮换**：上午面经在「零开场 + 分模块 + 完整原题（8–18 题）」「一句话亮点/感触切入 + 完整原题」「跨场专题真题清单」间轮换；晚间向「具体处境二选一站队短帖」倾斜，文末自然附 2–3 个精准话题标签（如 `#面经# #Agent面经#`）。仍严守不编造个人面试经历、不捏造数字的底线。
- **极简泛化的 `agent-journey.cn` 引出**：遵循单账号近 7 天 ~7% 占比（Bridge 8% 硬上限）且不连发；轮到引流回合时，只守 3 条硬边界（恰好 1 次裸域名 `agent-journey.cn` + 同分句如实说明自己维护/整理 + 同句无导流词），按当篇最顺的方式从篇幅溢出 / 个人归档 / 数据溯源 / 单题卡点补充中任选一种，不卡死固定句式或位置。

Content example (adapt the specific questions and site use to verified sources):

```json
{
  "schemaVersion": 1,
  "title": "腾讯 Agent 开发一面",
  "body": "我的备考题单先记这两问\n\n1. RAG 的效果怎么测，检索结果和最终答案分别看什么？\n\n2. Agent 用完步数还没完成，哪些结果要保留，怎么告诉用户？\n\nRAG 评测这题，我准备拿同一组问题比两套方案，分别记录资料有没有找对、答案有没有答对。我维护的 Agent Journey 中的评测拆解也按这两个环节展开；练的时候先留住答错的那几条，逐条查是哪一步出了问题",
  "browser": "chrome",
  "accountId": "123456789",
  "provenance": "compiled",
  "sourceUrls": ["https://example.com/verified-source"]
}
```

Select questions from verified full sources. Record source URLs privately; distinguish actual questions from editorial follow-ups. Reference real interview-post structure: short introduction, grouped numbered questions, brief useful takeaway. Use the account's first-person preparation/practice voice without a source-library opening. Do not invent an interviewer, duration, result or personal interview experience for compiled material. Keep its preparation/practice context clear in the body, with a natural word such as 练习、模拟、备考 or 整理 (2026-11-30: the fixed 备考题单 phrase read as machine-written); keep the title to company, role and round. When a site mention is warranted and allowed, use the full brand name `Agent Journey` with a concrete, verified use and truthful relationship; never use the name as a substitute to evade moderation or solicit search. Check body/title limits and keep prose concise. The example illustrates wording, not a preapproved public post; verify the stated content for each actual draft.

```bash
node packages/bridge/dist/cli.js nowcoder articles draft --file /absolute/draft.private.json
node packages/bridge/dist/cli.js nowcoder articles preview --id article-012345abcdef
```

Use the actual returned article ID. Preview prints the exact local title/body and live verified account without creating a remote draft or clicking publish. Require a fresh matching `entry.preview.identity`, correct browser/account, and review the full text. Editing uses the same draft import with `id` and current `revision`; edits invalidate the preview. Published or unresolved entries cannot be overwritten.

## Publish once, then inspect the original receipt

Public posting requires the user's explicit authorization for this destination and purpose. Existing authorization in the active conversation remains valid; do not introduce a redundant approval round. Select a unique key, keep it in the private task manifest, and use the preview's actual revision:

```bash
node packages/bridge/dist/cli.js nowcoder articles publish --id article-012345abcdef --revision 1 --key article-run-unique-key-001 --browser chrome --account 123456789 --send
```

The plugin records the attempt durably, scans visible recent own posts for exact duplicates, refuses a different existing draft and prepares the editor text. After the full editor echo, it loads a fresh owner profile again and checks the editor's scoped rendered account before clicking the unique native publish button once. It then reads the actual detail URL with matching full title, body and author. Unknown dialogs stop for handoff; unresolved editor and challenge tabs both leave the cleanup registry durably.

Only `publication.state: published` with `evidence: observed` and a verified `receipt.url` means success. A clicked button, timeout or no recent match does not. Repeating the original publish key is a local read-only lookup, including while offline. For an unresolved original attempt:

```bash
node packages/bridge/dist/cli.js nowcoder articles verify --id article-012345abcdef --key article-run-unique-key-001
```

`verify` only reads; it never resends. Absence from the bounded recent-post scan stays uncertain. Do not change the key or create another draft to compensate. Report the exact article ID/key/state and retained page when blocked.

## Shared protection

Articles have no fixed daily maximum (`policy.maxPer24Hours: null`); the rolling24h count remains an audit metric. The user corrected this policy on 2026-11-01: “一天至少发一次” is an operating target, not a daily maximum. Publish when explicitly requested. Do not defer an immediate request into an automatic overnight post, or create a posting schedule without the user's timing instruction. Comments retain their own limits; both channels share at least120s between attempts and one global verification pause. Query limits before new actions. No fixed timing guarantees avoidance of verification.

The company scope includes Alibaba, Tencent, ByteDance, Meituan, Kuaishou and Pinduoduo; choose verified relevant sources across companies. Use short section labels, an actual blank line between sections, and one question or point per paragraph. Check the rendered post's real line breaks after publishing, not only whitespace-normalized body equality. One or two closing sentences may convey a source author's recorded interview impression (attributed) or an editorial preparation reflection. Keep compiled notes identified as compiled; only confirmed firsthand material supports personal performance claims.

If a challenge appears, preserve its exact browser/page and stop both publishing channels. The user completes it manually. Read the common status and only after explicit confirmation use its current generation:

```bash
node packages/bridge/dist/cli.js nowcoder ops limits
node packages/bridge/dist/cli.js nowcoder ops resume --id VERIFICATION_ID --verification-completed
```

Resume routes by the saved channel, rechecks the original account and reconciles the old attempt without submitting again. It does not restart a stopped run. A new challenge keeps the pause. Report the real post link, verified author and any conversion attribution limitation; retain draft and receipt privately.
