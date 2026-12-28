# 牛客 V1.1 本地审稿队列（候选，不是发送任务）

旧的评论/文章 `autopilot --send` 不会被本模块启动、修改或接管。新脚本只有 `status`、`tick` 和 `handoff` 三个入口，没有发布、登录、验证码处理、搜索或评论 API。逐稿人工复核通过后，仅由获授权的操作者走原插件 CLI，按平台规则执行。牛客[官方开放 API 文档](https://docs.nowcoder.com/)是企业招聘测评接口，未发现社区发布 API；[社区规范](https://www.nowcoder.com/discuss/756927467054440448)禁止广告、频繁发帖、恶意顶帖及重复骚扰。旧账号能编辑不等于平台批准无人发送。

## 输入与证据

独立私有目录 `~/.data-collector/nowcoder-review-only/<stage>`：`inbox/candidate-<canonical identities SHA>.json`；`evidence/<source receipt SHA>.json`；本机人工准备并审核、只用已获准公有/脱敏材料。每条候选必须包含原牛客 URL，文章要含经验证的站内/OSS 公共文章别名。候选整体内容（标题、材料、原题组、source note、类型、语境 flags）与私有 source receipt 哈希绑定，receipt 又引用真实上游历史、终验、独审文件的精确 SHA；任何缺失、修改、符号链接、越界、假终验拒绝。新增材料的真实事实或来源许可由人工上游审核负责，哈希不是防恶意伪造签名。程序不扫描新帖子、不读取图片、不把原始候选人个人资料发送模型。

输入根据当前文体选择且实际加载、哈希校验 V1.1 router、guardrails、hot-post证据、canonical Skill、**一个**匹配叶子以及它指定的历史参考。旧历史推广/发送规则不适用；路径、账号及引用 URL 在给指定外部模型前脱敏。新Skill或历史参考改变后先重新审查/更新批准 pins，不能静默变更。完整面经仅让模型写短引入，题目原序和确实存在的来源限制由程序追加；没有真实缺口不强加说明，明确拒绝重复导语。单来源精选题单需保留原第N组标记；多来源题单尚无多源证明合同，不接入此版本。实践、观点目前仅接受既有端到端终验面经作为已审核主题依据；未核独立外部研究/多源题单不自动入队。评论仅限明确具体问题和完整来源证明。模型输出或审查缺失/失败/拒绝留待人工，不降档、不自动重试。

当前实际可用调用为用户指定最高 Gemini Neon XHigh，writer 与 reviewer 分离会话，非跨模型独审。没有静默降级或未核验的 native 6.3 Astra CLI ID；如需更换模型需独立验证适配器。模型审查批准仅代表草稿待人审，不是发布授权。

## 任务与去重

上海时间 11:15 评论始终绑定 Edge 154061340；从 2026-12-28 起另设每日 13:30 评论绑定 Chrome 544222414，独立槽 `-chrome` 不改旧 `-am` 历史。18:45 仅 Chrome 的爆款运营讨论帖和日常面经。禁止技术科普、单题教程和新栏目。旧稿只保留历史，不能交接禁用类别。历史已发表原创有可验证回执才兼容空来源，新面经必须有完整来源。两条旧台账、全部现存操作/发文条目（含 draft/replied/uncertain/已发自有文章 URL、旧排除ID）均作为全局去重；旧泛化 /interview 来源不能据此分辨每场，额外以 exact title 或至少3题且≥一半的题意原样重合保守排除，并在插件发布前继续核验。新队列都保留原始身份别名，单跨角色 lock，单槽单稿。写稿前先原子持久化预留；奔溃留下 lock 需人工核对，所有失败及旧尝试仍保留，不自动补发、补跑或清历史。审稿后再核一次旧台账有无抢先预留。评论需当前30分钟以内已完整核对的真实有标题、纯文字、无己方文章或己方回复的上下文；未知标题、图/覆盖不明、陈旧或未来时间一律不产出。旧 context 缺稳定评论者账号标识，因此须另有真实人工查看页面后提供的双账号未参与证明（来源、上下文 SHA、时点及两账号 ID 全部绑定），否则停止。若需新读帖由明确授权的既有只读入口执行，不能自动开新搜帖。

沿用 review-only 日程每日上海时间 11:15（Edge 评论）、18:45（Chrome 文章），新增 13:30（Chrome 评论），每个20分钟有效窗口；与原9/15/21采集分开，每轮至多一稿，无候选则返回 no_eligible，不追求数量。采集 lock 存在直接停止。初始化 config.enabled=false，status 可用，tick 拒绝。真实部署前确认当前 Bridge/采集状态、技能 pins 和模型可用，备份旧任务配置；不要注册原每分钟 --send 任务。

```sh
node scripts/nowcoder-review-queue.mjs status /absolute/config.json
node scripts/nowcoder-review-queue.mjs tick /absolute/config.json
node scripts/nowcoder-review-queue.mjs handoff /absolute/config.json EXACT_DRAFT_ID
```

`handoff` 需要 `approvals/<id>.json` 的真实本人确认（approval.id、draftSha256、account、本人消息 ID、approvedAt、decision=approve_manual_handoff、approvedByOwner=true、schemaVersion=1），同时重新读取原始证据和全量台账；只返回精确待复制稿、角色和 requiresHumanSubmit=true，不打开网页。任何确认不是实际发布回执；正常手工发布后用既有合规只读核验记录真实链接，不修改旧发送状态以模拟成功。回退：未注册则无需回退；若未来注册，仅卸载新 review-only Label 并将 enabled=false，保留所有历史候选/失败/审批，禁启旧自动发送。既有 Bridge、采集及配额均不变。

账号必须与当槽和原授权一致。来源作者、回复身份、正文评论或配图缺证就留待核实，遇验证或限制立即停，不切号补位。发出前必须重新核验原插件会话、原键、去重、审批、独立语义复审与全量历史。评论至少间隔 120 秒，全局每小时最多 2 条、24 小时最多 15 条。普通稿无推广，同账号 7 日 6% 仅为合规上限。审核队列不发送，也不写账号路由。

## 2026-12-28 用户明确批准后的未来普通槽（候选，须正式验收才启用）
历史已生成的 review-only / awaiting_human 保留原人工 handoff，不能自动转换。另以同一三槽、同一私有根和锁，显式 normal-tick / normal-status CONFIG 消费新的未来普通槽；CONFIG.mode 必须为 future-normal、normalAuthorization 为实际本人批准记录（schemaVersion1、mode=future_normal_authorized、ownerApprovalMessageId、approvedAt、effectiveDate、scope=three_daily_non_promotional_slots），完整 JSON SHA 以 normalAuthorizationSha256 钉住，旧配置不变。单槽先原子预留，再取真实材料；无源也不重跑该槽。未知发送结果和旧未核验 normal attempt 保持停发，不换新key。
正常评论只从原 ops search/collect/add/context 正常链选文，原新增只读 account --id 复用原发送账号真实 probe。本阶段仅支持确切有标题、完整正文、零评论、零图的来源（非零/未知不代表质量低，仅需后续额外真实核验）；未冒称原作者稳定UID或真实人工 human_verified_public_ui，比对实际双账号显示名、全局已发送/历史来源，真实角色路由与原since不改变，收尾恢复原Edge。Normal article 优先现有真正 verified source queue（非此前已预留待人审稿），否则仅从当前已激活且原生完整 audit 的权威已验收来源，复核真实单轮题目、来源/文章SHA与当前公开OSS字节；普通讨论仅实际已审核源支持并独立确认属于求职讨论，禁技术教程与泛化统计。无真实材料不凑稿。
未来正常槽加载当前真实V0.2 guardrails/对应叶及content-calibration精确pin，独立writer和事实/语义review之后再以独立最高Gemini短盲读匿名最终稿；保可证伪定性低置信判断、稿SHA/评分尺/实际盲评receipt，一次私有prediction不可覆盖且发送前核SHA；评论无需强制数值。此预测不替代原事实/账号/平台/发布门禁。仅原Data Collector CLI exact draft/context 或 article preview，然后原send一次与同key verify。原历史/6%上限不动，当前普通模式零推广，不因额度允许凑广告。原review-only手动handoff和9/15/21采集完全不变；旧每分钟--send不得恢复。此功能必须先完整CI、真实原插件账号/只读源烟测和根批准部署，合成测试不是生产发布。
