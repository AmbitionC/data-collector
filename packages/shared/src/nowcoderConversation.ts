import { z } from 'zod';

export const NOWCODER_BROWSER_OPERATIONS_CAPABILITY = 'nowcoder-browser-operations-v1';
export const NOWCODER_UNTITLED_LABEL = '无独立标题的动态';
export const NOWCODER_UNTITLED_PROOF = 'matched-feed-state-v1';
export const nowcoderTitleFields = {titleKind:z.literal('absent').optional(),titleProof:z.literal(NOWCODER_UNTITLED_PROOF).optional()};
export function validNowcoderTitleEvidence(value: {title:string;titleKind?:'absent'|undefined;titleProof?:typeof NOWCODER_UNTITLED_PROOF|undefined}, url:string): boolean {
  return value.titleKind === 'absent' ? value.titleProof === NOWCODER_UNTITLED_PROOF && value.title === NOWCODER_UNTITLED_LABEL
    && /^https:\/\/www\.nowcoder\.com\/feed\/main\/detail\/[a-z0-9]+$/iu.test(url) : value.titleProof === undefined;
}
const sourceUrl = z.string().url().max(4096).refine(value => /^https:\/\/www\.nowcoder\.com\/(?:discuss\/\d+|feed\/main\/detail\/[a-z0-9]+)$/iu.test(value));
const commentUrl = z.string().url().max(4096).refine(value => /^https:\/\/www\.nowcoder\.com\/discuss\/comment\/\d+$/u.test(value));
const imageUrl = z.string().url().max(4096).refine(value => new URL(value).protocol === 'https:');
export const nowcoderConversationSchema = z.object({
  sourceUrl,
  readAt: z.iso.datetime(),
  post: z.object({ title: z.string().min(1).max(500), ...nowcoderTitleFields, body: z.string().min(2).max(24_000), images: z.array(imageUrl).max(30) }).strict(),
  comments: z.array(z.object({
    url: commentUrl, parentUrl: commentUrl.nullable(), text: z.string().max(5000),
    images: z.array(imageUrl).max(12), isAuthor: z.boolean(), likes: z.number().int().nonnegative().nullable(),
  }).strict()).max(200),
  coverage: z.object({
    total: z.number().int().nonnegative().nullable(), observed: z.number().int().nonnegative().max(200),
    pagesRead: z.number().int().min(1).max(3), hasMore: z.boolean(), complete: z.boolean(),
    limitations: z.array(z.string().max(300)).max(10),
  }).strict(),
}).strict().refine(snapshot=>validNowcoderTitleEvidence(snapshot.post,snapshot.sourceUrl),'无标题来源证据不匹配').refine(snapshot => new TextEncoder().encode(JSON.stringify(snapshot)).length <= 1_400_000, '评论上下文超过私有载荷上限');
export type NowcoderConversationSnapshot = z.infer<typeof nowcoderConversationSchema>;
export const nowcoderOperationActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('context'), url: sourceUrl, maxPages: z.number().int().min(1).max(3).default(1) }).strict(),
  z.object({ kind: z.literal('publish'), url: sourceUrl, text: z.string().trim().min(1).max(2000)
    .refine(value => [...value].length <= 1000 && !/https?:\/\//iu.test(value)), expected: nowcoderConversationSchema }).strict()
    .refine(value => value.url === value.expected.sourceUrl, '上下文必须属于当前原帖'),
]);
export type NowcoderOperationAction = z.infer<typeof nowcoderOperationActionSchema>;
export const nowcoderPublishReceiptSchema = z.object({
  sourceUrl, url: commentUrl, text: z.string().min(1).max(2000), observedAt: z.iso.datetime(),
}).strict();
export const nowcoderContextChangesSchema = z.object({
  fields: z.array(z.enum(['title', 'body', 'images', 'comments', 'total'])).max(5),
  comments: z.object({ added: z.array(commentUrl).max(30), removed: z.array(commentUrl).max(30), changed: z.array(commentUrl).max(30), truncated: z.boolean() }).strict(),
  total: z.object({ before: z.number().int().nonnegative().nullable(), after: z.number().int().nonnegative().nullable() }).strict(),
}).strict();
export const nowcoderOperationDiagnosticsSchema = z.object({
  pageStartedAt: z.iso.datetime(),
  beforeSubmitAt: z.iso.datetime().optional(),
  submitClickedAt: z.iso.datetime().optional(),
  verificationObservedAt: z.iso.datetime().optional(),
  receiptObservedAt: z.iso.datetime().optional(),
}).strict();
export type NowcoderOperationDiagnostics = z.infer<typeof nowcoderOperationDiagnosticsSchema>;
export const nowcoderPageStageSchema = z.enum(['read_context', 'compare_context', 'find_composer', 'write_editor', 'before_submit', 'click_submit', 'wait_receipt']);
export type NowcoderPageStage = z.infer<typeof nowcoderPageStageSchema>;
export const nowcoderOperationFailureSchema = z.object({
  stage: z.enum(['create_tab', 'wait_tab', 'execute_script', 'parse_result', 'page_operation', 'transport']),
  pageStage: nowcoderPageStageSchema.optional(), occurredAt: z.iso.datetime(),
  executionId: z.string().uuid().optional(), clickState: z.enum(['not_attempted', 'invoked', 'unknown']),
  error: z.object({ name: z.string().min(1).max(120), message: z.string().min(1).max(1000), stack: z.string().max(4000).optional() }).strict(),
}).strict();
export type NowcoderOperationFailure = z.infer<typeof nowcoderOperationFailureSchema>;
export const nowcoderOperationProgressSchema = z.object({
  executionId: z.string().uuid(), actionKind: z.enum(['context', 'publish']), url: sourceUrl,
  pageStage: nowcoderPageStageSchema, diagnostics: nowcoderOperationDiagnosticsSchema,
}).strict();
export const nowcoderOperationResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('context'), snapshot: nowcoderConversationSchema, diagnostics: nowcoderOperationDiagnosticsSchema.optional() }).strict(),
  z.object({ kind: z.literal('published'), receipt: nowcoderPublishReceiptSchema, diagnostics: nowcoderOperationDiagnosticsSchema.optional() }).strict(),
  z.object({ kind: z.literal('attention'), code: z.string().min(1).max(100), message: z.string().min(1).max(1000),
    submission: z.enum(['not_attempted', 'uncertain']), tabUrl: z.string().url().max(4096).optional(), contextChanges: nowcoderContextChangesSchema.optional(), diagnostics: nowcoderOperationDiagnosticsSchema.optional(), failure: nowcoderOperationFailureSchema.optional() }).strict(),
]);
export type NowcoderOperationResult = z.infer<typeof nowcoderOperationResultSchema>;
export const operationPublishSchema = z.object({
  revision: z.number().int().positive(), contextHash: z.string().regex(/^[a-f0-9]{64}$/u),
  key: z.string().regex(/^[a-zA-Z0-9_-]{12,100}$/u), send: z.literal(true),
}).strict();
