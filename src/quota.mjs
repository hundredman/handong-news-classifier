import fs from "node:fs";
import path from "node:path";

// 무료 등급 일일 한도를 넘기지 않도록 모델별 사용량을 기록한다.
// - Groq: 하루 토큰 한도가 연속으로 다시 채워진다(200K TPD면 초당 약 2.3토큰). 응답 헤더의 요청 한도 복구 시간도 같은 방식이다.
// - Gemini: 하루 요청 수 한도가 태평양 시간 자정에 초기화된다.
// 서버가 재시작되면 파일이 없을 수 있으므로, 한도 초과 응답(429)을 받으면 그 값으로 다시 맞춘다.

const DAY_MS = 86_400_000;

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function pacificDate(now) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
}

export function groqDailyTokenLimit(model, env = process.env) {
  const key = `GROQ_DAILY_TOKEN_LIMIT_${String(model).replace(/[^a-z0-9]+/gi, "_").toUpperCase()}`;
  return positiveNumber(env[key], positiveNumber(env.GROQ_DAILY_TOKEN_LIMIT, 200_000));
}

export function geminiDailyRequestLimit(model, { fastModel, env = process.env } = {}) {
  if (fastModel && model === fastModel) return positiveNumber(env.GEMINI_FAST_DAILY_REQUEST_LIMIT, 500);
  return positiveNumber(env.GEMINI_DAILY_REQUEST_BUDGET, 20);
}

export function createQuotaLedger({ filePath, now = Date.now } = {}) {
  let state = { groq: {}, gemini: {} };
  if (filePath) {
    try {
      const saved = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (saved && typeof saved === "object") state = { groq: saved.groq ?? {}, gemini: saved.gemini ?? {} };
    } catch {}
  }
  const persist = () => {
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify(state));
    } catch {}
  };
  const groqUsed = (model, limit) => {
    const entry = state.groq[model];
    if (!entry) return 0;
    const refilled = (now() - Number(entry.at ?? 0)) * (limit / DAY_MS);
    return Math.max(0, Number(entry.used ?? 0) - Math.max(0, refilled));
  };
  const geminiCount = model => {
    const entry = state.gemini[model];
    return entry && entry.date === pacificDate(now()) ? Number(entry.count ?? 0) : 0;
  };
  return {
    groqUsed,
    // 사용한 토큰을 더한다. 남은 양이 아니라 '지금 시점에 아직 채워지지 않은 사용량'으로 저장한다.
    addGroqTokens(model, tokens, limit) {
      const used = groqUsed(model, limit) + Math.max(0, Number(tokens) || 0);
      state.groq[model] = { used: Math.min(used, limit * 2), at: now() };
      persist();
    },
    // Groq가 알려 준 실제 사용량(429 응답의 Used 값)으로 맞춘다.
    syncGroqUsed(model, used) {
      state.groq[model] = { used: Math.max(0, Number(used) || 0), at: now() };
      persist();
    },
    geminiCount,
    addGeminiRequest(model) {
      state.gemini[model] = { date: pacificDate(now()), count: geminiCount(model) + 1 };
      persist();
    },
    markGeminiExhausted(model, limit) {
      state.gemini[model] = { date: pacificDate(now()), count: Math.max(geminiCount(model), limit) };
      persist();
    },
    snapshot({ groqModels = [], geminiModels = [], groqLimitFor = groqDailyTokenLimit, geminiLimitFor = () => 20 } = {}) {
      return {
        groq: groqModels.map(model => {
          const limit = groqLimitFor(model);
          const used = Math.round(groqUsed(model, limit));
          return { model, dailyTokenLimit: limit, usedTokens: used, remainingTokens: Math.max(0, limit - used), fullAt: used > 0 ? now() + Math.ceil(used / (limit / DAY_MS)) : now() };
        }),
        gemini: geminiModels.map(model => {
          const limit = geminiLimitFor(model);
          const used = geminiCount(model);
          return { model, dailyRequestLimit: limit, usedRequests: used, remainingRequests: Math.max(0, limit - used) };
        })
      };
    }
  };
}

let shared;
export function sharedQuotaLedger() {
  if (!shared) shared = createQuotaLedger({ filePath: process.env.AI_QUOTA_LEDGER_PATH || undefined });
  return shared;
}

export function resetSharedQuotaLedgerForTests(ledger) {
  shared = ledger;
}

export function isQuotaError(error) {
  return error?.dailyQuota === true || error?.budgetExceeded === true;
}

// Groq 429 메시지: "Limit 200000, Used 199527, Requested 1312"
export function usedFromGroqQuotaMessage(detail) {
  const match = String(detail ?? "").match(/Used\s+(\d+)/i);
  return match ? Number(match[1]) : null;
}
