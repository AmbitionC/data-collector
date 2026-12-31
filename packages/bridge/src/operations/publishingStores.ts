import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ARTICLE_POLICY } from '../articles/autopilot.js';
import { readPromotionAllowed } from './autopilot.js';
import { hasBrandMention, brandMentionCount, canonicalBrandOnly, hasBrandDisclosure, hasBrandSolicitation } from './brandMention.js';
import { HttpError } from '../server/http.js';
import { NOWCODER_ARTICLE_EDITOR_URL } from '@data-collector/shared';
import { readCommentRoute } from './commentRoute.js';
import { NowcoderOperationsStore } from './store.js';
import { NowcoderPublishingControl } from './publishingControl.js';
import { PublicationAdmissionQueue } from './admission.js';
import { NowcoderArticlesStore } from '../articles/store.js';

const hasDomain = hasBrandMention;
const assertBrandCopy = (copy: string, promotionAllowed: boolean) => {
  if (brandMentionCount(copy) > 1) throw new HttpError(409, 'PUBLISH_BRAND_REPEATED', '新发布正文不得重复提及品牌或域名');
  if (!canonicalBrandOnly(copy)) throw new HttpError(409, 'PUBLISH_BRAND_FORMAT', '新发布正文只允许规范的 agent-journey.cn 或 Agent Journey，不得用协议、路径或变体规避审核');
  if (hasBrandMention(copy) && !hasBrandDisclosure(copy)) throw new HttpError(409, 'PUBLISH_BRAND_DISCLOSURE', '品牌或域名提及须如实明确维护关系');
  if (hasBrandMention(copy) && hasBrandSolicitation(copy)) throw new HttpError(409, 'PUBLISH_BRAND_SOLICITATION', '品牌或域名提及不得附搜索、访问或其他导流暗示');
  if (hasBrandMention(copy) && !promotionAllowed) throw new HttpError(409, 'PUBLISH_BRAND_REVIEW_REQUIRED', '尚无明确适用规则及人工复核授权，暂停新品牌发布');
};
const articleHasDomain = (copy: { title: string; body: string }) => hasDomain(copy.title) || hasDomain(copy.body);

export function createNowcoderPublishingStores(config: { configDir: string; libraryRoot: string }) {
  const admission = new PublicationAdmissionQueue();
  const commentRoute = () => readCommentRoute(config.configDir);
  const publishingControl = new NowcoderPublishingControl(join(config.configDir, 'nowcoder-publishing.json'), async () => {
    const comments = await operations.list();
    // A manual receipt proves a reply by the time of the local record. It has no dispatch ID
    // or proven account. Reserve conservatively without synthesizing a plugin click.
    const manualReplyBounds = comments.filter(e => e.status === 'replied' && e.replyUrl
      && !e.publicationAttempts?.some(p => p.state === 'published' && p.replyUrl === e.replyUrl)).map(e => e.updatedAt);
    const attempts = [
      ...comments.flatMap(entry => (entry.publicationAttempts ?? []).map(publication => {
        // The source, alternative and private notes do not appear in the posted comment.
        const copy = entry.drafts?.primary;
        const matched = copy && createHash('sha256').update(copy).digest('hex') === publication.draftHash;
        return { opportunityId: entry.id, sourceUrl: entry.canonicalUrl, publication,
          ...(publication.commentAccount ? { browser: publication.commentAccount.browser, accountId: publication.commentAccount.accountId } : {}),
          hasDomain: matched ? hasDomain(copy) : undefined };
      })),
      ...(await articles.list()).flatMap(entry => entry.publicationAttempts.map(publication => ({
        opportunityId: entry.id, sourceUrl: NOWCODER_ARTICLE_EDITOR_URL, publication, channel: 'article' as const,
        browser: entry.browser, accountId: entry.accountId, hasDomain: articleHasDomain(entry.receipt ?? entry),
      }))),
    ];
    return { attempts, manualReplyBounds };
  }, {
    commentRoute, articleAccountId: ARTICLE_POLICY.accountId,
    sharedAccount: () => { try { return commentRoute()?.accountId === ARTICLE_POLICY.accountId; } catch { return true; } },
  });
  // Both hooks run inside the same queue, immediately before writing the durable dispatching attempt.
  const operations = new NowcoderOperationsStore(join(config.configDir, 'nowcoder-operations'), config.libraryRoot, {
    admission, beforePublication: async entry => {
      const copy = entry.drafts!.primary;
      await publishingControl.assertCapacity(1, false, hasDomain(copy));
      assertBrandCopy(copy, await readPromotionAllowed(config.configDir));
    },
    afterPublication: async () => { await publishingControl.status(); },
  });
  const articles = new NowcoderArticlesStore(join(config.configDir, 'nowcoder-articles'), {
    admission, beforePublication: async entry => {
      await publishingControl.assertArticleCapacity(articleHasDomain(entry), entry.accountId);
      assertBrandCopy(entry.title + '\n' + entry.body, await readPromotionAllowed(config.configDir));
    },
    afterPublication: async () => { await publishingControl.articleStatus(); },
  });
  return { publishingControl, operations, articles };
}
