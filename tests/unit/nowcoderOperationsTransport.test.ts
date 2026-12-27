import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { NOWCODER_BROWSER_OPERATIONS_CAPABILITY } from '@data-collector/shared';
import { NowcoderOperationsTransport } from '../../packages/bridge/src/operations/transport.js';

const action = { kind: 'context' as const, url: 'https://www.nowcoder.com/discuss/123456', maxPages: 1 };
const result = { kind: 'attention', code: 'LOGIN_REQUIRED', message: '请登录', submission: 'not_attempted' };
const socket = () => Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn() }) as unknown as WebSocket;
describe('operation RPC socket binding', () => {
  it('requires the authenticated current extension capability', async () => {
    const transport = new NowcoderOperationsTransport(() => ({ socket: socket(), ready: true, capabilities: [] }));
    await expect(transport.execute(action, 'read-1')).rejects.toThrow('插件');
  });
  it('ignores another socket and stops on disconnect instead of redispatching', async () => {
    const first = socket(), replacement = socket();
    const transport = new NowcoderOperationsTransport(() => ({ socket: first, ready: true, capabilities: [NOWCODER_BROWSER_OPERATIONS_CAPABILITY] }));
    const pending = transport.execute(action, 'read-2');
    const rejected = expect(pending).rejects.toThrow('断开');
    expect(transport.receive(replacement, 'read-2', result)).toBe(false);
    transport.disconnect(first);
    await rejected;
    expect(first.send).toHaveBeenCalledTimes(1);
  });
  it('accepts one typed result from the bound socket', async () => {
    const first = socket();
    const transport = new NowcoderOperationsTransport(() => ({ socket: first, ready: true, capabilities: [NOWCODER_BROWSER_OPERATIONS_CAPABILITY] }));
    const pending = transport.execute(action, 'read-3');
    expect(transport.receive(first, 'read-3', result)).toBe(true);
    expect(await pending).toEqual(result);
    expect(transport.busy).toBe(false);
  });
});

it('accepts the exact owner on the same socket, discards another socket, and refuses a mismatched identity', async () => {
  const first = socket(), replacement = socket();
  const transport = new NowcoderOperationsTransport(() => ({ socket: first, ready: true, capabilities: [NOWCODER_BROWSER_OPERATIONS_CAPABILITY] }));
  const owner = (userId: string) => ({ kind: 'account', identity: { userId, nickname: '合成',
    profileUrl: 'https://www.nowcoder.com/users/' + userId, observedAt: new Date().toISOString() } });
  const pending = transport.account('654321', 'owner-1');
  expect(transport.receive(replacement, 'owner-1', owner('654321'))).toBe(false);
  expect(transport.receive(first, 'owner-1', owner('654321'))).toBe(true);
  await expect(pending).resolves.toMatchObject({ kind: 'account', identity: { userId: '654321' } });
  const wrong = transport.account('654321', 'owner-2');
  transport.receive(first, 'owner-2', owner('123456'));
  await expect(wrong).rejects.toMatchObject({ code: 'COMMENT_ACCOUNT_MISMATCH' });
  const challenge = transport.account('654321', 'owner-3');
  transport.receive(first, 'owner-3', { ...result, code: 'VERIFICATION_REQUIRED' });
  await expect(challenge).resolves.toMatchObject({ kind: 'attention', code: 'VERIFICATION_REQUIRED' });
  const read = transport.execute(action, 'read-account-response');
  transport.receive(first, 'read-account-response', owner('654321'));
  await expect(read).rejects.toThrow(/回执/u);
  expect(transport.busy).toBe(false);
});

it('cannot send through a different socket between journal admission and RPC dispatch', async () => {
  const first = socket(), replacement = socket();
  const transport = new NowcoderOperationsTransport(() => ({ socket: replacement, ready: true, capabilities: [NOWCODER_BROWSER_OPERATIONS_CAPABILITY] }), 40);
  const publish = { kind: 'publish' as const, url: action.url, text: '项目边界',
    expected: { sourceUrl: action.url, readAt: new Date().toISOString(), post: { title: '项目', body: '项目边界', images: [] }, comments: [],
      coverage: { total: 0, observed: 0, pagesRead: 1, hasMore: false, complete: true, limitations: [] } } };
  const owner = { binding: { accountId: '654321', browser: 'edge' as const, since: '2026-01-01T00:00:00.000Z', observedAt: new Date().toISOString() },
    current: (actual?: object) => actual === first };
  await expect(transport.execute(publish, 'route-race', owner)).resolves.toMatchObject({
    kind: 'attention', code: 'COMMENT_ROUTE_CHANGED', submission: 'not_attempted' });
  expect(replacement.send).not.toHaveBeenCalled();
  expect(transport.busy).toBe(false);
});
