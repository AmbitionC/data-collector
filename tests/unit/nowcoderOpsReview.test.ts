import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTemporaryDirectoryTracker } from '../helpers/temp.js';

const dirs = createTemporaryDirectoryTracker();
afterEach(() => dirs.cleanup());

describe('nowcoder-ops-review script', () => {
  it('writes weekly markdown and json reports cleanly on an empty isolated config directory', async () => {
    const root = await dirs.create('nc-review-');
    await mkdir(join(root, 'nowcoder-articles'), { recursive: true });
    await mkdir(join(root, 'nowcoder-operations'), { recursive: true });
    await mkdir(join(root, 'nowcoder-autopilot'), { recursive: true });
    const outDir = join(root, 'nowcoder-review');
    const mod = await import('../../scripts/nowcoder-ops-review.mjs' as string);
    const res = await mod.runReview({ days: 7, configDir: root, outDir, skipHot: true, notify: false, maxNormalCommentChecks: 5 });
    expect(res.summary.posts.total).toBe(0);
    expect(res.summary.comments.total).toBe(0);
    const md = await readFile(res.mdPath, 'utf8');
    expect(md).toContain('牛客双账号运营复盘报告');
    expect(md).toContain('妙脆角猫正在思考中 (Chrome)');
    expect(md).toContain('小陈的小木屋 (Edge)');
    // AI risk detector catches actual AI/bot accusations without false-positiving on normal AI job discussion.
    expect(mod.AI_RISK_RE.test('还是有ai味')).toBe(true);
    expect(mod.AI_RISK_RE.test('转人工')).toBe(true);
    expect(mod.AI_RISK_RE.test('哪来的机器人')).toBe(true);
    expect(mod.AI_RISK_RE.test('普通后端岗留短链，AI应用岗再上RAG')).toBe(false);
    expect(mod.AI_RISK_RE.test('千万别靠通用 AI 临时瞎编数据')).toBe(false);
  });
});
