import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { browserFamilySchema, nowcoderAccountIdSchema, type ArticleResult, type NowcoderAccountIdentity } from '@data-collector/shared';
import { atomicWriteText } from '../library/writer.js';
import { HttpError } from '../server/http.js';

/** A missing assignment selects the collector for reads, but never proves its logged-in owner. */
const schema = z.object({ browser: browserFamilySchema, accountId: nowcoderAccountIdSchema, since: z.iso.datetime() }).strict();
export type CommentRoute = z.infer<typeof schema>;
export type ExpectedCommentOwner = Pick<CommentRoute, 'browser' | 'accountId'> & { since?: string };
export function matchesOwner(route: CommentRoute, expected: ExpectedCommentOwner) {
  return route.browser === expected.browser && route.accountId === expected.accountId
    && (expected.since === undefined || route.since === expected.since);
}
export interface VerifiedCommentRoute {
  binding: Readonly<CommentRoute & { observedAt: string }>;
  identity?: Readonly<NowcoderAccountIdentity>;
  current(actualSocket?: object): boolean;
}
export const commentRoutePath = (configDir: string) => join(configDir, 'nowcoder-autopilot', 'comments.route.json');
export const commentAccountsPath = (configDir: string) => join(configDir, 'nowcoder-autopilot', 'comments.accounts.json');
/** A missing file is the default collector account; anything unreadable stops comments rather than picking an account. */
export function readCommentRoute(configDir: string): CommentRoute | undefined {
  let raw: string;
  try { raw = readFileSync(commentRoutePath(configDir), 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw new HttpError(409, 'COMMENT_ROUTE_INVALID', '评论账号设置无法读取，已停止评论'); }
  try { return schema.parse(JSON.parse(raw)); } catch { throw new HttpError(409, 'COMMENT_ROUTE_INVALID', '评论账号设置格式无效，已停止评论'); }
}
const accountsSchema = z.array(schema).min(1).max(4).refine(list => new Set(list.map(r => r.accountId)).size === list.length, '重复的评论账号');
/** Optional multi-account comment pool (`comments.accounts.json`). Absent means single-account `comments.route.json`. */
export function readCommentAccounts(configDir: string): CommentRoute[] | undefined {
  let raw: string;
  try { raw = readFileSync(commentAccountsPath(configDir), 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw new HttpError(409, 'COMMENT_ROUTE_INVALID', '多账号评论配置无法读取，已停止评论'); }
  try { return accountsSchema.parse(JSON.parse(raw)); } catch { throw new HttpError(409, 'COMMENT_ROUTE_INVALID', '多账号评论配置格式无效，已停止评论'); }
}
export async function writeCommentRoute(configDir: string, route: CommentRoute): Promise<void> {
  const checked = schema.parse(route), path = commentRoutePath(configDir);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await atomicWriteText(dirname(path), path, `${JSON.stringify(checked)}\n`);
}

export const commentChannel = (route?: CommentRoute) => route?.browser === 'chrome' ? 'articles' : 'collector';
interface CommentRuntime { socket: object | undefined; connected: boolean; matches: boolean; route: CommentRoute | undefined }
export async function verifyCommentOwner(runtime: () => CommentRuntime, probe: (route: CommentRoute) => Promise<ArticleResult>, expected?: ExpectedCommentOwner): Promise<VerifiedCommentRoute> {
  const { socket, route, connected, matches } = runtime();
  if (!socket || !route || !connected || !matches || Date.parse(route.since) > Date.now()) {
    throw new HttpError(409, 'COMMENT_OWNER_UNVERIFIED', '缺少与当前评论插件绑定的本人核验，未发送');
  }
  if (expected && !matchesOwner(route, expected)) throw new HttpError(409, 'COMMENT_ACCOUNT_MISMATCH', '须使用原评论账号和原指派核验');
  const result = await probe(route);
  if (result.kind === 'attention') throw new HttpError(409, result.code, result.message);
  if (result.kind !== 'account' || result.identity.userId !== route.accountId || Date.parse(result.identity.observedAt) < Date.parse(route.since)) {
    throw new HttpError(409, 'COMMENT_ACCOUNT_MISMATCH', '当前登录账号与评论指派不符，未发送');
  }
  const current = (actualSocket?: object) => {
    try {
      const next = runtime();
      return (!actualSocket || actualSocket === socket) && next.socket === socket && next.matches && next.connected
        && next.route?.browser === route.browser && next.route.accountId === route.accountId && next.route.since === route.since;
    } catch { return false; }
  };
  if (!current()) throw new HttpError(409, 'COMMENT_ROUTE_CHANGED', '核验期间评论指派或插件连接已变化，未发送');
  return { binding: { ...route, observedAt: result.identity.observedAt }, identity: result.identity, current };
}
