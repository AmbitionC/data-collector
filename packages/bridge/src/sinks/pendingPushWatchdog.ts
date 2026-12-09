import type { PushOutcome } from './repoInboxSink.js';

/**
 * 补推巡检：本机仓库里有没推上去的提交，就隔一段时间自己再推，推不上去要让人知道。
 *
 * 为什么需要它（2026-12-09）：早上 08:12 采集到的 9 条全部提交进了本机仓库，但 9 次推送
 * 全失败（连 GitHub 超时），之后再没有任何动作——要等第二天采集时才顺带推上去。
 * 云端 08:53 看收件箱是空的，会员当天没收到市场观察。同步记录里这类失败从 8 月起出现过上百次，
 * 大多被第二天的推送「顺带救回」，所以一直没人察觉。
 *
 * 做法：
 * - 每 10 分钟看一次各去向仓库有没有未推提交（不联网），有就推（带重试、远端领先先 rebase）；
 * - 推上去后把同步记录里「推送失败」的条目改记为已送达；
 * - 连续失败超过 `alertAfterMs`（默认 15 分钟）就弹系统通知并写日志，之后每小时提醒一次；
 *   恢复后再通知一次「已补推」，让人知道不用管了。
 */
export interface PushTarget {
  id: string;
  label: string;
  pushes: boolean;
  unpushedCount(): Promise<number>;
  pushPending(): Promise<PushOutcome>;
}

export interface PendingPushWatchdogOptions {
  targets: () => readonly PushTarget[];
  /** 推上去后标记同步记录。 */
  onRecovered: (targetId: string) => Promise<unknown>;
  notify: (title: string, message: string) => Promise<void>;
  log?: (message: string) => void;
  now?: () => number;
  alertAfterMs?: number;
  repeatAlertMs?: number;
}

interface FailureState {
  since: number;
  lastAlertAt?: number;
  warning?: string;
}

export class PendingPushWatchdog {
  private readonly failures = new Map<string, FailureState>();
  private running: Promise<void> | undefined;

  constructor(private readonly options: PendingPushWatchdogOptions) {}

  /** 跑一轮。上一轮没跑完就直接复用，不并发推同一个仓库。 */
  tick(): Promise<void> {
    this.running ??= this.runOnce().finally(() => { this.running = undefined; });
    return this.running;
  }

  /** 当前仍未补推成功的去向（供界面 / 诊断展示）。 */
  pending(): Array<{ id: string; since: string; warning?: string }> {
    return [...this.failures.entries()].map(([id, state]) => ({
      id,
      since: new Date(state.since).toISOString(),
      ...(state.warning ? { warning: state.warning } : {}),
    }));
  }

  private async runOnce(): Promise<void> {
    const now = this.options.now ?? Date.now;
    const log = this.options.log ?? (message => console.warn(message));
    for (const target of this.options.targets()) {
      if (!target.pushes) continue;
      let ahead = 0;
      try {
        ahead = await target.unpushedCount();
      } catch {
        ahead = 0;
      }
      if (ahead === 0) {
        if (this.failures.delete(target.id)) await this.recovered(target, 0, log);
        else await this.safeRecover(target.id, log);
        continue;
      }
      const outcome = await target.pushPending().catch(error => ({
        ok: false,
        warning: error instanceof Error ? error.message : String(error),
      } as PushOutcome));
      if (outcome.ok) {
        const hadFailure = this.failures.delete(target.id);
        log(`[push] ${target.label}：已补推 ${ahead} 个未推提交`);
        await this.safeRecover(target.id, log);
        if (hadFailure) await this.recovered(target, ahead, log, true);
        continue;
      }
      const state = this.failures.get(target.id) ?? { since: now() };
      if (outcome.warning) state.warning = outcome.warning; else delete state.warning;
      this.failures.set(target.id, state);
      log(`[push] ${target.label}：${ahead} 个提交还没推上去（${outcome.warning ?? '原因未知'}）`);
      const alertAfter = this.options.alertAfterMs ?? 15 * 60_000;
      const repeat = this.options.repeatAlertMs ?? 60 * 60_000;
      const elapsed = now() - state.since;
      const due = outcome.conflict
        || (elapsed >= alertAfter && (state.lastAlertAt === undefined || now() - state.lastAlertAt >= repeat));
      if (due && (state.lastAlertAt === undefined || now() - state.lastAlertAt >= repeat)) {
        state.lastAlertAt = now();
        const minutes = Math.max(1, Math.round(elapsed / 60_000));
        await this.options.notify(
          `${target.label}推送失败`,
          `${ahead} 条采集内容只在本机、还没推到 GitHub（已 ${minutes} 分钟）。`
            + `${outcome.conflict ? '需要手动处理冲突。' : '会每 10 分钟自动重试。'}${outcome.warning ?? ''}`,
        ).catch(() => undefined);
      }
    }
  }

  private async safeRecover(targetId: string, log: (message: string) => void): Promise<void> {
    try {
      await this.options.onRecovered(targetId);
    } catch (error) {
      log(`[push] 更新同步记录失败：${error instanceof Error ? error.message : error}`);
    }
  }

  private async recovered(
    target: PushTarget,
    ahead: number,
    log: (message: string) => void,
    pushedNow = false,
  ): Promise<void> {
    if (!pushedNow) await this.safeRecover(target.id, log);
    await this.options.notify(
      `${target.label}已补推`,
      ahead > 0 ? `之前没推上去的 ${ahead} 个提交已推到 GitHub。` : '之前没推上去的内容已在 GitHub 上。',
    ).catch(() => undefined);
  }
}
