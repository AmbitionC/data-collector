/** Conservative public copy accounting. Historic links and brand variants share
 * the same promotion budget; spelling changes never create fresh capacity. */
export const NOWCODER_BRAND = 'Agent Journey';
const normalized = (text: string) => text.normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/gu, '');
const pattern = /agent[\s_\-\u2010-\u2015]*journey(?:\s*\.\s*cn)?/giu;
export const brandMentionCount = (text: string): number => [...normalized(text).matchAll(pattern)].length;
export const hasBrandMention = (text: string): boolean => brandMentionCount(text) > 0;
/** Strict new-copy spelling: exact full brand, no domain, no split spelling. */
export const canonicalBrandOnly = (text: string): boolean =>
  brandMentionCount(text) === text.split(NOWCODER_BRAND).length - 1
  && !/agent[\s_\-\u2010-\u2015]*journey\s*\.\s*cn/iu.test(normalized(text));
/** Used only to compare prior disclosed brand/link phrases, not for publishing. */
export const brandMentionFrame = (text: string): string => {
  const at = normalized(text).search(pattern);
  return at < 0 ? '' : normalized(text).slice(0, at).replace(/\s/gu, '').slice(-4);
};

/** New brand copy needs an explicit participant relationship, not an independent testimonial. */
export const hasBrandDisclosure = (text: string): boolean =>
  /(?:我(?:们|自己)?|本人)[^，。！？；\n]{0,24}(?:维护|运营|开发|制作|整理|创建|负责|做的|写的)[^，。！？；\n]{0,24}Agent Journey|Agent Journey[^，。！？；\n]{0,24}(?:由我(?:们)?维护|我(?:们)?负责|我(?:们)?自己做)/u.test(text);
/** Conservative obvious solicitations; review and platform-rule verification remain necessary. */
export const hasBrandSolicitation = (text: string): boolean =>
  /搜索|搜一下|去搜|点击|扫码|注册|加群|私信|关注我|访问|领取|主页/u.test(text);
