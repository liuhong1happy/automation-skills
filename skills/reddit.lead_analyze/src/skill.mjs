// skill: reddit.lead_analyze@0.1.0
//
// 纯计算 skill：不吃网络、不开浏览器、不调 LLM。
// 输入 reddit.collect 输出的 posts[] / comments[]（或直接传参），
// 用本地词典判定 dealer / importer / procurement / buyer_intent / buyer(price_ask)，
// 抽取车辆（品牌/型号/年款/价格/币种/关系）、评论询价、国家与语言标签。

import { ParamError, analyzeRedditLeads } from './lib.mjs';

export { analyzeRedditLeads };

export {
  classifyTexts,
  detectCountryInText,
  detectSignals,
  extractPrice,
  extractVehiclesFromText,
  extractYear,
  humanizeSubreddit,
  inferCountryForItems,
  inferLanguage,
  isBotOrDeletedAuthor,
  isPriceInquiry,
  matchPriceAskSignals,
  normalizeParams,
  normalizeUsername,
} from './lib.mjs';

export const id = 'reddit.lead_analyze';
export const version = '0.1.0';

export async function execute({ params, ctx }) {
  try {
    return analyzeRedditLeads(params ?? {});
  } catch (error) {
    if (error instanceof ParamError) throw new ctx.sdk.SkillError(error.code, error.message);
    throw error;
  }
}
