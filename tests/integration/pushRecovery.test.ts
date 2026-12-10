import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { markPushedEntries } from '../../packages/bridge/src/library/index.js';
import { RepoInboxSink } from '../../packages/bridge/src/sinks/index.js';
import { createTemporaryDirectoryTracker } from '../helpers/temp.js';

const temp = createTemporaryDirectoryTracker();
afterEach(() => temp.cleanup());

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('推送失败后能补推（对着真 git 仓库）', () => {
  it('远端暂时不可用时只停在本机；恢复后 pushPending 把积压的提交全推上去', async () => {
    const root = await temp.create('dc-push-recovery-');
    const remote = join(root, 'remote.git');
    const clone = join(root, 'clone');
    // 不用 `init -b`：本机 PATH 里的 git 2.15 不认识它。
    git(root, 'init', '--bare', remote);
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/master');
    git(root, 'clone', remote, clone);
    git(clone, 'symbolic-ref', 'HEAD', 'refs/heads/master');
    git(clone, 'config', 'user.email', 't@example.com');
    git(clone, 'config', 'user.name', 't');
    await writeFile(join(clone, 'README.md'), 'x\n');
    git(clone, 'add', '.');
    git(clone, 'commit', '-m', 'init');
    git(clone, 'push', '-u', 'origin', 'master');

    const sink = new RepoInboxSink({ id: 'lt', repoPath: clone, push: true, sleep: async () => {} });
    expect(await sink.unpushedCount()).toBe(0);

    await rename(remote, `${remote}.away`);
    await mkdir(join(clone, '_inbox'), { recursive: true });
    for (const name of ['a', 'b']) {
      await writeFile(join(clone, '_inbox', `${name}.md`), name);
      git(clone, 'add', '.');
      git(clone, 'commit', '-m', `采集: ${name}`);
    }
    const failed = await sink.pushPending();
    expect(failed.ok).toBe(false);
    expect(await sink.unpushedCount()).toBe(2);

    await rename(`${remote}.away`, remote);
    const pushed = await sink.pushPending();
    expect(pushed.ok).toBe(true);
    expect(await sink.unpushedCount()).toBe(0);
    expect(git(remote, 'log', '--format=%s', '-1', 'master')).toBe('采集: b');
  });

  it('补推后只把「已提交但推送失败」的条目改记为已送达', async () => {
    const library = await temp.create('dc-push-recovery-');
    await mkdir(join(library, '_catalog'), { recursive: true });
    const entry = (id: string, sync: object) => ({
      id, source: 'zsxq', title: id, url: `https://x/${id}`, category: '投资', relativePath: `${id}.md`,
      updatedAt: '2026-12-09T00:00:00Z', sync,
    });
    await writeFile(join(library, '_catalog', 'index.json'), JSON.stringify([
      entry('stuck', { state: 'failed', target: 'lt', committed: true, pushed: false, pushFailed: true, error: '超时' }),
      entry('never-committed', { state: 'failed', target: 'lt', committed: false, pushed: false, error: 'add 失败' }),
      entry('other-target', { state: 'failed', target: 'other', committed: true, pushed: false, pushFailed: true }),
    ]));
    const marked = await markPushedEntries(library, 'lt', () => '2026-12-09T12:00:00Z');
    expect(marked).toEqual(['stuck']);
    const after = JSON.parse(await readFile(join(library, '_catalog', 'index.json'), 'utf8')) as Array<{ id: string; sync: { state: string; pushFailed?: boolean } }>;
    expect(after.find(item => item.id === 'stuck')!.sync).toMatchObject({ state: 'synced', pushed: true });
    expect(after.find(item => item.id === 'stuck')!.sync.pushFailed).toBeUndefined();
    expect(after.find(item => item.id === 'never-committed')!.sync.state).toBe('failed');
    expect(after.find(item => item.id === 'other-target')!.sync.state).toBe('failed');
  });
});
