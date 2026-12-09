import { randomBytes } from 'node:crypto';
import { mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { descriptorFor, stableContentId } from '@data-collector/shared';
import { GIT_TIMEOUT_PREFIX, MISSING_GIT_PREFIX, runGit, type GitRunResult } from '../git.js';
import type { OrganizedDocument } from '../organize/index.js';
import { downloadAssets, type ResolveAddresses } from '../library/assets.js';
import { renderMarkdown } from '../library/markdown.js';
import { assertInsideRoot, assertSafeWritePath, safeSlug } from '../library/paths.js';
import type { ContentSink, SinkResult } from './types.js';
import { contentFingerprint } from '../feJourney/fingerprint.js';

export interface RepoInboxSinkOptions {
  /** sink 标识（路由用）。 */
  id: string;
  /** 面向用户的去向名称；缺省由仓库目录名派生（如「life-teachers 收件箱」）。 */
  label?: string;
  /** 该目标仓库的分类清单（侧边栏下拉选项）；缺省为空表示交给下游 Agent 判定。 */
  categories?: readonly string[];
  /** 目标仓库根目录（支持 ~ 展开）。 */
  repoPath: string;
  /** 收件箱子目录（相对仓库根），默认 `_inbox`。 */
  inboxDir?: string;
  /** 写入后是否 git 提交（默认 true）。 */
  commit?: boolean;
  /**
   * 提交后是否 git push（**默认 true**）。
   *
   * 这个默认原先是 false，前提是「Agent 跑在本机、直接读仓库工作区」——那个前提早就废了：
   * 用户在云端 Agent 里归档，只提交到本机仓库等于没送到。而且 sinks.json 一旦存在就
   * 完全接管内置默认，漏写 push 就变成只 commit 不 push，界面还显示「已同步」，
   * 用户每次都得自己去终端手动 merge + push——真踩过。
   * 确实只想本地提交的，显式写 `"push": false`。
   */
  push?: boolean;
  fetch?: typeof fetch;
  resolveAddresses?: ResolveAddresses;
  /** 可注入的 git 执行器（测试用）。 */
  runGit?: (repoPath: string, args: string[]) => Promise<GitRunResult>;
  /**
   * 推送失败后的重试间隔（毫秒）。数组长度＝额外重试次数。默认 10 秒、30 秒各再试一次。
   * 连 GitHub 的网络时好时坏是常态（2026-08~12 同步记录里推送失败上百次），一次失败就放弃不行。
   */
  pushRetryDelaysMs?: readonly number[];
  /** 可注入的等待（测试用）。 */
  sleep?: (ms: number) => Promise<void>;
}

/** 推送一次的结果：ok，或失败原因（已翻成人话）。 */
export interface PushOutcome {
  ok: boolean;
  warning?: string;
  /** 撞上真冲突（rebase 解不开）——重试无用，要人处理。 */
  conflict?: boolean;
  /** 网络类失败（超时、连不上），值得过一会儿再试；权限、配置类问题重试也没用。 */
  transient?: boolean;
}

const defaultSleep = (ms: number) => new Promise<void>(resolveSleep => { setTimeout(resolveSleep, ms).unref?.(); });

function looksTransient(stderr: string): boolean {
  return stderr.startsWith(GIT_TIMEOUT_PREFIX)
    || stderr.trim() === ''
    || /unable to access|Could not resolve host|Failed to connect|Connection (reset|refused|timed out)|Operation timed out|early EOF|RPC failed|HTTP\/2|SSL|TLS|proxy|remote end hung up|cannot lock ref|unable to update local ref|Received HTTP code 5/i.test(stderr);
}

function expandPath(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return join(homedir(), value.slice(2));
  return isAbsolute(value) ? value : resolve(value);
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

export async function atomicWriteInboxText(
  root: string,
  path: string,
  contents: string,
  renameFile: typeof rename = rename,
): Promise<void> {
  await assertSafeWritePath(root, dirname(path));
  await mkdir(dirname(path), { recursive: true });
  await assertSafeWritePath(root, path);
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const handle = await open(temporary, 'w', 0o600);
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameFile(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

// git 怎么找、跑在什么环境里，见 ../git.ts 顶部那段注释（登录项的 PATH 和终端不是一回事）。
const defaultRunGit = runGit;

/**
 * 收件箱 sink：把一篇采集内容原样投递为 `<repo>/<inboxDir>/<source>/<date>-<id>-<slug>/`
 * 下的 `original.md` + `meta.json` + `assets/`，供 Claude Code / Codex 等 Agent 定时扫描后
 * 在仓库内完成归档 / 整理 / 提炼。可选 git 提交（默认提交当前分支、不 push）。
 *
 * life-teachers 与 front-end-journey-resource 复用同一个 sink，仅仓库路径与配置不同。
 */
export class RepoInboxSink implements ContentSink {
  readonly id: string;
  readonly label: string;
  readonly categories: readonly string[];
  private readonly repoRoot: string;
  readonly inboxDir: string;
  private readonly commit: boolean;
  private readonly push: boolean;
  private readonly fetcher: typeof fetch;
  private readonly resolveAddresses: ResolveAddresses | undefined;
  private readonly runGit: (repoPath: string, args: string[]) => Promise<GitRunResult>;
  private readonly pushRetryDelaysMs: readonly number[];
  private readonly sleep: (ms: number) => Promise<void>;
  /** 最近一次推送（重试完）仍失败的时刻。网络断着时后面几条不再各等一轮重试，交给补推巡检。 */
  private lastPushFailureAt: number | undefined;
  private saveQueue: Promise<void> = Promise.resolve();

  constructor(options: RepoInboxSinkOptions) {
    this.id = options.id;
    this.repoRoot = expandPath(options.repoPath);
    this.inboxDir = options.inboxDir ?? '_inbox';
    this.categories = options.categories ?? [];
    this.label = options.label ?? `${this.repoRoot.split(/[\\/]/).filter(Boolean).pop() ?? '仓库'} 收件箱`;
    this.commit = options.commit ?? true;
    this.push = options.push ?? true;
    this.fetcher = options.fetch ?? fetch;
    this.resolveAddresses = options.resolveAddresses;
    this.runGit = options.runGit ?? defaultRunGit;
    this.pushRetryDelaysMs = options.pushRetryDelaysMs ?? [10_000, 30_000];
    this.sleep = options.sleep ?? defaultSleep;
  }

  /** 是否配置了推送（只本地提交的去向不需要补推）。 */
  get pushes(): boolean {
    return this.commit && this.push;
  }

  /**
   * 本机仓库里有几个提交还没上远端（按本机记下的远端位置算，不联网）。
   * 查不出来（没有上游、不是仓库）返回 0——那种情况推了也没用，交给同步时的报错说清。
   */
  async unpushedCount(): Promise<number> {
    const result = await this.runGit(this.repoRoot, ['rev-list', '--count', '@{u}..HEAD']);
    if (result.code !== 0) return 0;
    const count = Number.parseInt((result.stdout ?? '').trim(), 10);
    return Number.isFinite(count) ? count : 0;
  }

  /**
   * 把本机仓库里还没推上去的提交推到远端：失败自动重试，远端领先就先 rebase。
   * 与保存共用一个队列，避免和正在进行的提交 / 推送交错。
   */
  async pushPending(): Promise<PushOutcome> {
    const result = this.saveQueue.then(() => this.pushWithRetry());
    this.saveQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async pushWithRetry(quickIfRecentlyFailed = false): Promise<PushOutcome> {
    let last: PushOutcome = { ok: false };
    const recentlyFailed = quickIfRecentlyFailed
      && this.lastPushFailureAt !== undefined
      && Date.now() - this.lastPushFailureAt < 5 * 60_000;
    const retries = recentlyFailed ? 0 : this.pushRetryDelaysMs.length;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt > 0) await this.sleep(this.pushRetryDelaysMs[attempt - 1]!);
      last = await this.pushOnce();
      if (last.ok) {
        this.lastPushFailureAt = undefined;
        return last;
      }
      if (!last.transient) break;
    }
    this.lastPushFailureAt = Date.now();
    return last;
  }

  private async pushOnce(): Promise<PushOutcome> {
    const prefix: string[] = [];
    const push = await this.runGit(this.repoRoot, [...prefix, 'push']);
    if (push.code === 0) return { ok: true };
    /*
     * 远端领先是这个链路的**常态**，不是异常：云端 Agent 归档完收件箱就把远端推前了，
     * 本机仓库随即落后，下一次同步必然撞上 non-fast-forward。自己 rebase 一次再推。
     * 出了岔子一定要把仓库还原：rebase 失败就 --abort，绝不把仓库留在中间态。
     */
    if (/non-fast-forward|rejected|fetch first|behind/i.test(push.stderr)) {
      const rebase = await this.runGit(this.repoRoot, [...prefix, 'pull', '--rebase']);
      if (rebase.code !== 0) {
        await this.runGit(this.repoRoot, ['rebase', '--abort']);
        const raw = `${rebase.stderr || rebase.stdout || ''}`;
        if (looksTransient(raw)) {
          return { ok: false, transient: true, warning: explainGitFailure('git pull --rebase', raw) };
        }
        return {
          ok: false,
          conflict: true,
          warning: `远端有本机没有的提交，自动 rebase 没能完成（已还原，仓库没有停在中间态）：`
            + `${raw.trim().split('\n')[0] ?? ''}。`
            + '请在仓库里手动 `git pull --rebase` 处理完冲突，再回来点一次同步。',
        };
      }
      const retry = await this.runGit(this.repoRoot, [...prefix, 'push']);
      if (retry.code === 0) return { ok: true };
      return {
        ok: false,
        transient: looksTransient(retry.stderr) || /non-fast-forward|rejected|fetch first/i.test(retry.stderr),
        warning: explainGitFailure('git push', retry.stderr),
      };
    }
    return { ok: false, transient: looksTransient(push.stderr), warning: explainGitFailure('git push', push.stderr) };
  }

  /**
   * 按稳定内容 ID 找回这条内容已有的收件箱目录。
   * 目录不存在、或读不动，都按「没有」处理——大不了新建一个，绝不因此让同步失败。
   */
  private async findEntryById(directory: string, id: string): Promise<string | undefined> {
    try {
      return (await readdir(directory)).find(name => name.includes(`-${id}-`));
    } catch {
      return undefined;
    }
  }

  /** 写入根目录：这里投出去的条目也应当能「在文件夹中查看」。 */
  get root(): string {
    return this.repoRoot;
  }

  async save(input: OrganizedDocument): Promise<SinkResult> {
    if (input.document.operationMaterial) throw new Error('热帖素材仅可保存在私有运营素材中，禁止投递通用收件箱');
    const result = this.saveQueue.then(() => this.saveNow(input));
    this.saveQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async saveNow(input: OrganizedDocument): Promise<SinkResult> {
    const document = input.document;
    const id = stableContentId(document.canonicalUrl);
    const date = (document.publishedAt ?? document.collectedAt).slice(0, 10);
    // 目录名里只有 id 是稳定的：date 在没有发布时间时退化成采集日期，
    // title 取自正文首句（「展开全文」点没点上都会变）。重采同一条再同步时，
    // 若按当次的日期和标题重算目录名，收件箱里就会长出第二份，
    // 而本机库仍是一条——Agent 会把同一篇文章归档两遍。
    // 所以先按 id 找回既有目录，找到就沿用。
    const inboxDirectory = join(this.repoRoot, this.inboxDir, document.source);
    const existing = await this.findEntryById(inboxDirectory, id);
    const entryName = existing ?? `${date}-${id}-${safeSlug(document.title)}`;
    const relativeEntry = join(this.inboxDir, document.source, entryName);
    const entryDirectory = assertInsideRoot(this.repoRoot, join(this.repoRoot, relativeEntry));
    await assertSafeWritePath(this.repoRoot, entryDirectory);
    await mkdir(entryDirectory, { recursive: true });

    const assets = await downloadAssets({
      html: input.sanitizedHtml,
      images: document.images,
      entryDirectory,
      libraryRoot: this.repoRoot,
      fetch: this.fetcher,
      ...(this.resolveAddresses ? { resolveAddresses: this.resolveAddresses } : {}),
    });

    const dateKnown = Boolean(document.publishedAt);
    const frontMatter = [
      '---',
      `title: ${yamlString(document.title)}`,
      ...(document.author ? [`author: ${yamlString(document.author)}`] : []),
      ...(document.questioner ? [`questioner: ${yamlString(document.questioner)}`] : []),
      ...(document.truncated ? ['truncated: true'] : []),
      `date: ${date}`,
      `date_source: ${dateKnown ? 'published' : 'collected'}`,
      `source: ${yamlString(descriptorFor(document.source).label)}`,
      `source_url: ${yamlString(document.canonicalUrl)}`,
      `collected_at: ${yamlString(document.collectedAt)}`,
      'archived_at: ""',
      `kind: ${yamlString(document.kind)}`,
      '---',
      '',
    ].join('\n');
    const originalMarkdown = `${frontMatter}# ${document.title}\n\n${renderMarkdown(assets.html)}\n`;

    const meta = {
      id,
      contentHash: contentFingerprint(document.text),
      source: document.source,
      kind: document.kind,
      title: document.title,
      ...(document.author ? { author: document.author } : {}),
      // 归档侧靠字段判断截断，绝不能靠字数猜：实测 <400 字的 27 条里只有 6 条是真截断。
      ...(document.truncated ? { truncated: true } : {}),
      // 提问者和归属博主是两回事，不留下来就被抹掉了（实测 21 条问答帖全丢）。
      ...(document.questioner ? { questioner: document.questioner } : {}),
      url: document.canonicalUrl,
      ...(document.publishedAt ? { publishedAt: document.publishedAt } : {}),
      collectedAt: document.collectedAt,
      suggestedCategory: input.category,
      suggestedTags: input.tags,
      summary: input.summary,
      images: document.images.map(image => image.url),
      downloadedImages: assets.downloaded,
      failedImages: assets.failed,
      ...(document.sourceMetadata ? { sourceMetadata: document.sourceMetadata } : {}),
      ...(document.feJourney ? { feJourney: document.feJourney } : {}),
    };

    const originalPath = join(entryDirectory, 'original.md');
    const metaPath = join(entryDirectory, 'meta.json');
    await atomicWriteInboxText(this.repoRoot, originalPath, originalMarkdown);
    await atomicWriteInboxText(this.repoRoot, metaPath, `${JSON.stringify(meta, null, 2)}\n`);

    const git = await this.commitEntry(relativeEntry, document.title);

    return {
      sinkId: this.id,
      ok: true,
      outputRef: entryDirectory,
      detail: {
        downloadedImages: assets.downloaded,
        failedImages: assets.failed,
        committed: git.committed,
        pushed: git.pushed,
        ...(git.commitFailed ? { commitFailed: true } : {}),
        ...(git.pushFailed ? { pushFailed: true } : {}),
        ...(git.warning ? { gitWarning: git.warning } : {}),
      },
    };
  }

  private async commitEntry(
    relativeEntry: string,
    title: string,
  ): Promise<{
    committed: boolean;
    pushed: boolean;
    warning?: string;
    commitFailed?: boolean;
    /** 推送真失败（区别于「没配置要推」，后者 pushed 也是 false）。 */
    pushFailed?: boolean;
  }> {
    if (!this.commit) return { committed: false, pushed: false };
    try {
      const add = await this.runGit(this.repoRoot, ['add', '--', relativeEntry]);
      if (add.code !== 0) {
        // add/commit 失败意味着这条根本没进仓库，绝不能算「已同步」。
        return {
          committed: false,
          pushed: false,
          commitFailed: true,
          warning: explainGitFailure('git add', add.stderr),
        };
      }
      const message = `采集: ${title}`;
      const commit = await this.runGit(this.repoRoot, ['commit', '-m', message, '--', relativeEntry]);
      /*
       * `git commit` 返回非 0 有两种完全不同的情况，**绝不能一律当成功**：
       *
       * - 「没有改动可提交」——重复同步同一条时的正常结果，内容已经在仓库里了，幂等成功；
       * - 真失败——没配 user.email、被 pre-commit 钩子拒了、仓库处于 merge 中间态……
       *   这一类原先被静默吞掉：committed 记成 false，却既不报警也不算失败，
       *   侧栏照样显示「已同步」，而仓库里一个提交都没有。这是「绝不静默失败」的红线。
       *
       * 「nothing to commit」走的是 stdout 而不是 stderr，所以两边都要看。
       */
      const commitOutput = `${commit.stdout ?? ''}\n${commit.stderr}`;
      const nothingToCommit = /nothing to commit|no changes added|working tree clean/i.test(commitOutput);
      if (commit.code !== 0 && !nothingToCommit) {
        return {
          committed: false,
          pushed: false,
          commitFailed: true,
          warning: explainGitFailure('git commit', commit.stderr || commit.stdout || ''),
        };
      }
      const committed = commit.code === 0;
      if (!this.push) return { committed, pushed: false };
      // **推不上去就算失败。** 用户的 Agent 是从 GitHub 读收件箱的，
      // 只提交到本机仓库等于没送到——他真的在 Agent 里问「处理收件箱」，
      // 得到的是「没有新的」，而侧栏那边二十条全绿。
      // 推送带重试；仍失败的由本机服务的补推巡检（PendingPushWatchdog）接着推并提醒。
      const pushed = await this.pushWithRetry(true);
      if (pushed.ok) return { committed, pushed: true };
      return {
        committed,
        pushed: false,
        pushFailed: true,
        ...(pushed.warning ? { warning: pushed.warning } : {}),
      };
    } catch (error) {
      return {
        committed: false,
        pushed: false,
        commitFailed: true,
        warning: explainGitFailure('git', error instanceof Error ? error.message : String(error)),
      };
    }
  }
}

/**
 * 把 git 的原始报错翻成人能照着做的一句话。
 *
 * 直接把 stderr 摆给用户没有意义——`xcrun: error: invalid active developer path`
 * 这种话不告诉任何人该干什么。常见成因就那么几个，认出来就直说。
 *
 * 但**认错了比不认更糟**：上面那条我一度翻成「这台 Mac 的命令行工具坏了，去 xcode-select --install」，
 * 而用户终端里的 git 好得很。真正的原因是服务这边的 PATH 找不到用户那份 git（见 ../git.ts）。
 * 翻译要指向真正能动手的地方，不能把锅甩给用户的机器。
 */
export function explainGitFailure(step: string, stderr: string): string {
  const raw = stderr.trim();
  // 我们自己写好的说明（带着试过哪些路径），原样透出，别被下面的 xcrun 分支盖掉。
  if (raw.startsWith(MISSING_GIT_PREFIX)) return `${step} 失败：${raw}`;
  if (raw.startsWith(GIT_TIMEOUT_PREFIX)) {
    return `${step} 失败：${raw.slice(GIT_TIMEOUT_PREFIX.length)}。内容已提交到本机仓库，`
      + '本机服务会每 10 分钟自动补推，推上去之前会弹系统通知提醒。';
  }
  if (/xcrun|CommandLineTools|xcode-select/i.test(raw)) {
    return `${step} 失败：本机服务跑不起来 git——它以登录项常驻，拿到的 PATH 比你终端里的窄，`
      + '只找到了 macOS 自带的那层 git 壳（那东西得先经 xcrun 才能干活）。'
      + '你终端里的 git 是好的，这是服务这边的环境问题：'
      + '重启本机服务（`npm run collector -- bridge install`）后会重新去 Homebrew 等位置找 git。';
  }
  // 仓库卡在没解决完的 merge / rebase 里：这时 git commit 一定失败，
  // 而且往后每一次同步都会失败。原样甩「unmerged files」没人看得懂该干什么。
  if (/unmerged files|MERGE_HEAD|you have not concluded your merge|unresolved conflict/i.test(raw)) {
    return `${step} 失败：目标仓库还停在一次没解决完的合并里，这时任何提交都做不了。`
      + '先去仓库里把冲突处理掉（`git status` 看还剩哪些，处理完 `git add` + `git commit`；'
      + '或者 `git merge --abort` 放弃这次合并），再回来点一次同步。';
  }
  if (/not a git repository/i.test(raw)) {
    return `${step} 失败：目标目录不是一个 git 仓库。请确认同步去向指向的是克隆下来的仓库。`;
  }
  if (/Please tell me who you are|user\.email/i.test(raw)) {
    return `${step} 失败：这个仓库还没配置提交身份。`
      + '在仓库里执行 `git config user.email 你的邮箱` 和 `git config user.name 你的名字`。';
  }
  if (/could not read Username|Authentication failed|Permission denied \(publickey\)/i.test(raw)) {
    return `${step} 失败：没有推送权限（凭证缺失或过期）。内容已提交到本机仓库但没上远端，`
      + '你的 Agent 从远端读就看不到它。在仓库里手动 `git push` 一次看看报什么，'
      + '配好凭证后回来点一次同步即可重试。';
  }
  if (/unable to access|Could not resolve host|Failed to connect|Connection (reset|refused|timed out)|Received HTTP code \d+ from proxy/i.test(raw)) {
    return `${step} 失败：这台电脑连不上 GitHub（${raw.split('\n')[0]}）。内容已提交到本机仓库，`
      + '本机服务会每 10 分钟自动补推，推上去之前会弹系统通知提醒。';
  }
  if (/no upstream|does not appear to be a git repository|couldn't find remote/i.test(raw)) {
    return `${step} 失败：这个仓库没有配置远端（或当前分支没有上游）。`
      + '内容只在本机仓库里。`git remote -v` 看看有没有远端，'
      + '`git push -u origin <当前分支>` 设一次上游。';
  }
  if (/non-fast-forward|rejected|fetch first|behind/i.test(raw)) {
    return `${step} 失败：远端有你本地还没有的提交，被拒了。`
      + '在仓库里 `git pull --rebase` 之后再回来点一次同步。';
  }
  return `${step} 失败：${raw || 'git 没有给出任何报错（常见于网络中断）'}`;
}
