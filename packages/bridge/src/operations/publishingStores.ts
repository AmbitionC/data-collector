import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ARTICLE_POLICY } from '../articles/autopilot.js';
import { LEAD_POLICY } from './autopilot.js';
import { NOWCODER_ARTICLE_EDITOR_URL } from '@data-collector/shared';
import { readCommentRoute } from './commentRoute.js';
import { NowcoderOperationsStore } from './store.js';
import { NowcoderPublishingControl } from './publishingControl.js';
import { PublicationAdmissionQueue } from './admission.js';
import { NowcoderArticlesStore } from '../articles/store.js';

const hasDomain = (text: string) => text.normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/gu, '').toLowerCase().includes(LEAD_POLICY.domain);
const articleHasDomain = (copy: { title: string; body: string }) => hasDomain(copy.title) || hasDomain(copy.body);

export function createNowcoderPublishingStores(config: { configDir: string; libraryRoot: string }) {
  const admission = new PublicationAdmissionQueue();
  const commentRoute = () => readCommentRoute(config.configDir);
  const publishingControl = new NowcoderPublishingControl(join(config.configDir, 'nowcoder-publishing.json'), async () => [
    ...(await operations.list()).flatMap(entry => (entry.publicationAttempts ?? []).map(publication => {
      // The source, alternative and private notes do not appear in the posted comment.
      const copy = entry.drafts?.primary;
      const matched = copy && createHash('sha256').update(copy).digest('hex') === publication.draftHash;
      return { opportunityId: entry.id, sourceUrl: entry.canonicalUrl, publication, hasDomain: matched ? hasDomain(copy) : undefined };
    })),
    ...(await articles.list()).flatMap(entry => entry.publicationAttempts.map(publication => ({
      opportunityId: entry.id, sourceUrl: NOWCODER_ARTICLE_EDITOR_URL, publication, channel: 'article' as const,
      browser: entry.browser, accountId: entry.accountId, hasDomain: articleHasDomain(entry.receipt ?? entry),
    }))),
  ], {
    commentRoute, articleAccountId: ARTICLE_POLICY.accountId,
    sharedAccount: () => { try { return commentRoute() !== undefined; } catch { return true; } },
  });
  // Both hooks run inside the same queue, immediately before writing the durable dispatching attempt.
  const operations = new NowcoderOperationsStore(join(config.configDir, 'nowcoder-operations'), config.libraryRoot, {
    admission, beforePublication: entry => publishingControl.assertCapacity(1, false, hasDomain(entry.drafts!.primary)),
    afterPublication: async () => { await publishingControl.status(); },
  });
  const articles = new NowcoderArticlesStore(join(config.configDir, 'nowcoder-articles'), {
    admission, beforePublication: entry => publishingControl.assertArticleCapacity(articleHasDomain(entry), entry.accountId),
    afterPublication: async () => { await publishingControl.articleStatus(); },
  });
  return { publishingControl, operations, articles };
}
