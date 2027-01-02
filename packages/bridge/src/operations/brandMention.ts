/** Conservative public copy accounting: variants never create fresh capacity. */
export const NOWCODER_DOMAIN = 'agent-journey.cn';
export const NOWCODER_BRAND = 'Agent Journey';
const CANONICAL_MENTIONS = new Set<string>([NOWCODER_DOMAIN, NOWCODER_BRAND]);
// Cf alone misses combining grapheme joiners and variation selectors.
const normalized = (text: string) => text.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
// Recognize historic domains, formatting marks, and punctuation between the words.
// False positives intentionally reserve capacity rather than treating them as plain.
const pattern = /agent[\s\p{P}\p{S}]*journey(?:\s*[.。｡]\s*[a-z][a-z0-9-]*)?/giu;
const mentions = (text: string): string[] => [...normalized(text).matchAll(pattern)].map(m => m[0]);
export const brandMentionCount = (text: string): number => mentions(text).length;
export const hasBrandMention = (text: string): boolean => brandMentionCount(text) > 0;
/** Strict new-copy spelling: exact bare `agent-journey.cn` or exact `Agent Journey`, no protocol/path/variants or mixing. */
export const canonicalBrandOnly = (text: string): boolean => {
  const found = mentions(text);
  if (found.length === 0) return true;
  if (/(?:https?:\/\/|www\.)\s*agent[\s\p{P}\p{S}]*journey|agent-journey\.cn\s*[/\\?#]/iu.test(normalized(text))) return false;
  const literalCount = (text.split(NOWCODER_DOMAIN).length - 1) + (text.split(NOWCODER_BRAND).length - 1);
  return found.length === literalCount
    && new Set(found).size <= 1
    && found.every(mention => CANONICAL_MENTIONS.has(mention));
};
/** Used only for prior phrasing comparison. */
export const brandMentionFrame = (text: string): string => {
  const at = normalized(text).search(pattern);
  return at < 0 ? '' : normalized(text).slice(0, at).replace(/\s/gu, '').slice(-4);
};
const TARGET = '(?:agent-journey\\.cn|Agent Journey)';
const NEGATED_OWNERSHIP = /(?:不|没|未|无|否认|并非|他人|别人).{0,6}(?:我.{0,4})?(?:维护|运营|开发|制作|整理|创建|负责|搭建|搭|建|做|写|攒|归档|记|站|题库)|(?:我(?:们|自己)?|本人)(?:不|没|未|并非).{0,6}(?:维护|运营|开发|制作|整理|创建|负责|搭建|搭|建|做|写|攒|归档|记)/u;
const POSITIVE_OWNERSHIP = new RegExp(
  `(?:我(?:们|自己)?|本人|自己)[^，。！？；\\n]{0,12}(?:维护|运营|开发|制作|整理|创建|负责|搭建|搭|建|做|写|攒|归档|记)[^，。！？；\\n]{0,10}${TARGET}`
  + `|${TARGET}[^，。！？；\\n]{0,10}(?:由我(?:们)?|是?我(?:们|自己)?|是?本人)[^，。！？；\\n]{0,8}(?:维护|运营|开发|制作|整理|创建|负责|搭建|搭|建|做|写|攒|归档|记)`,
  'u',
);
/** Positive maintenance disclosure; any negated ownership disqualifies copy.
 * This checks form only. It never establishes truth or community permission. */
export const hasBrandDisclosure = (text: string): boolean => {
  const clauses = normalized(text).split(/[，。！？；\n]/u);
  return clauses.some(clause => !NEGATED_OWNERSHIP.test(clause) && POSITIVE_OWNERSHIP.test(clause));
};
const GLOBAL_HARD_CTA = /扫码|二维码|加群|私信|关注我|免费领|点击链接|注册(?:就能|即可|领)/u;
const NEAR_BRAND_CTA = /搜索|搜一下|去搜|点击|扫码|注册|加群|私信|关注|访问|领取|主页|了解一下|了解更多|去看|看看|看一下|试用|体验一下|找我|推荐给/u;
/** Solicitation signals: global hard CTAs anywhere, or softer CTAs in the same sentence as the brand/domain mention. */
export const hasBrandSolicitation = (text: string): boolean => {
  const clean = normalized(text);
  if (GLOBAL_HARD_CTA.test(clean)) return true;
  return clean.split(/[。！？\n]/u).some(sentence => hasBrandMention(sentence) && NEAR_BRAND_CTA.test(sentence));
};
