/** Conservative public copy accounting: variants never create fresh capacity. */
export const NOWCODER_BRAND = 'Agent Journey';
// Cf alone misses combining grapheme joiners and variation selectors.
const normalized = (text: string) => text.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
// Recognize historic domains, formatting marks, and punctuation between the words.
// False positives intentionally reserve capacity rather than treating them as plain.
const pattern = /agent[\s\p{P}\p{S}]*journey(?:\s*[.。｡]\s*[a-z][a-z0-9-]*)?/giu;
const mentions = (text: string): string[] => [...normalized(text).matchAll(pattern)].map(m => m[0]);
export const brandMentionCount = (text: string): number => mentions(text).length;
export const hasBrandMention = (text: string): boolean => brandMentionCount(text) > 0;
/** Strict new-copy spelling: exact full brand, no suffix or split spelling. */
export const canonicalBrandOnly = (text: string): boolean => {
  const found = mentions(text);
  return found.length === text.split(NOWCODER_BRAND).length - 1
    && found.every(mention => mention === NOWCODER_BRAND);
};
/** Used only for prior phrasing comparison. */
export const brandMentionFrame = (text: string): string => {
  const at = normalized(text).search(pattern);
  return at < 0 ? '' : normalized(text).slice(0, at).replace(/\s/gu, '').slice(-4);
};
/** Deliberately narrow positive declaration; any negation disqualifies copy.
 * This checks form only. It never establishes truth or community permission. */
export const hasBrandDisclosure = (text: string): boolean => {
  const clauses = normalized(text).split(/[，。！？；\n]/u);
  return clauses.some(clause => !/不|没|未|无|否认|不是|并非|他人|别人/u.test(clause)
    && /(?:我(?:们|自己)?|本人)(?:一直|正在|亲自)?(?:维护|运营|开发|制作|整理|创建|负责|做|写)(?:的|了)?\s*Agent Journey|Agent Journey\s*(?:由我(?:们)?维护|我(?:们)?负责|我(?:们)?自己做)/u.test(clause));
};
/** Obvious solicitation signals only; not a sufficient compliance check. */
export const hasBrandSolicitation = (text: string): boolean =>
  /搜索|搜一下|去搜|点击|扫码|注册|加群|私信|关注|访问|领取|主页|了解一下|了解更多|去看|看看|看一下|试用|体验一下|找我|推荐给/u.test(normalized(text));
