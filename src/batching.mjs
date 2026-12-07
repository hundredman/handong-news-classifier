import { estimateGroqTokens } from "./ai.mjs";

export function isRequestTooLarge(error) {
  return error?.status === 413 || /request too large|payload too large|content too large/i.test(error?.message ?? "");
}

export async function requestWithAdaptiveSplit(items, { request, merge }) {
  try {
    return await request(items);
  } catch (error) {
    const invalidOutput = error?.outputFormat === true || (error?.status === 400 && /json_validate_failed|does not match the expected schema/i.test(error?.message ?? ""));
    if ((!isRequestTooLarge(error) && !invalidOutput) || items.length < 2) throw error;
    const middle = Math.ceil(items.length / 2);
    const left = await requestWithAdaptiveSplit(items.slice(0, middle), { request, merge });
    const right = await requestWithAdaptiveSplit(items.slice(middle), { request, merge });
    return merge(left, right);
  }
}

export function packByTokenBudget(items, { maxItems, tokenBudget = Infinity, optionsFor }) {
  const batches = [];
  const limit = Math.max(1, Number.isFinite(maxItems) ? Math.floor(maxItems) : 1);
  let current = [];
  for (const item of items) {
    const candidate = [...current, item];
    const tooMany = candidate.length > limit;
    const tooLarge = Number.isFinite(tokenBudget) && estimateGroqTokens(optionsFor(candidate)) > tokenBudget;
    if (current.length && (tooMany || tooLarge)) {
      batches.push(current);
      current = [item];
    } else current = candidate;
  }
  if (current.length) batches.push(current);
  return batches;
}
