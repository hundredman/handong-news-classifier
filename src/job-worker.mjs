import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parentPort, workerData } from "node:worker_threads";
import { classifyWorkbook } from "./pipeline.mjs";

const execFileAsync = promisify(execFile);
let pauseRequested = false;

parentPort.on("message", message => {
  if (message?.type === "pause") pauseRequested = true;
});

function compareResults(gemini, groq) {
  const groqById = new Map(groq.decisions.map(item => [String(item.id), item]));
  const disagreements = gemini.decisions.filter(item => groqById.get(String(item.id))?.decision !== item.decision);
  return {
    gemini: gemini.counts,
    groq: groq.counts,
    inputArticles: gemini.metrics.inputArticles,
    uniqueArticles: gemini.metrics.uniqueArticles,
    usage: { gemini: gemini.ai?.usage, groq: groq.ai?.usage },
    disagreementCount: disagreements.length,
    disagreementRate: gemini.decisions.length ? disagreements.length / gemini.decisions.length : 0,
    disagreements: disagreements.map(item => ({ id: item.id, gemini: item.decision, groq: groqById.get(String(item.id))?.decision }))
  };
}

async function onPauseCheck() {
  if (!pauseRequested) return;
  const error = new Error("작업이 일시정지되었습니다.");
  error.code = "JOB_PAUSED";
  throw error;
}

function report(progress) {
  parentPort.postMessage({ type: "progress", progress });
}

async function run() {
  const { tempDir, inputPath, baseName, compareProviders, provider, previousReport = "" } = workerData;
  if (compareProviders) {
    const geminiPath = path.join(tempDir, `${baseName} (Gemini 분류).xlsx`);
    const groqPath = path.join(tempDir, `${baseName} (Groq 분류).xlsx`);
    const modelProgress = { gemini: 0, groq: 0 };
    const modelUsage = { gemini: null, groq: null };
    const providerReport = selectedProvider => progress => {
      modelProgress[selectedProvider] = progress.percent ?? modelProgress[selectedProvider];
      modelUsage[selectedProvider] = progress.usage ?? modelUsage[selectedProvider];
      report({
        stage: progress.stage,
        percent: Math.round((modelProgress.gemini + modelProgress.groq) / 2),
        message: `${selectedProvider === "gemini" ? "Gemini" : "Groq"}: ${progress.message}`,
        models: { ...modelProgress },
        usageByProvider: { ...modelUsage }
      });
    };
    const settled = await Promise.allSettled([
      classifyWorkbook({ inputPath, outputPath: geminiPath, provider: "gemini", previousReport, includeDecisions: true, checkpointPath: path.join(tempDir, "checkpoint-gemini.json"), onProgress: providerReport("gemini"), onPauseCheck }),
      classifyWorkbook({ inputPath, outputPath: groqPath, provider: "groq", previousReport, includeDecisions: true, checkpointPath: path.join(tempDir, "checkpoint-groq.json"), onProgress: providerReport("groq"), onPauseCheck })
    ]);
    const rejected = settled.find(item => item.status === "rejected");
    if (rejected) throw rejected.reason;
    const [gemini, groq] = settled.map(item => item.value);
    const comparison = compareResults(gemini, groq);
    const reportPath = path.join(tempDir, "AI 분류 비교.json");
    await fs.writeFile(reportPath, JSON.stringify(comparison, null, 2));
    const outputName = `${baseName} (AI 비교).zip`;
    const outputPath = path.join(tempDir, outputName);
    await execFileAsync("zip", ["-q", outputPath, path.basename(geminiPath), path.basename(groqPath), path.basename(reportPath)], { cwd: tempDir });
    return { outputName, outputPath, result: { comparison: { ...comparison, disagreements: undefined } } };
  }

  const outputName = `${baseName} (${provider === "groq" ? "Groq " : ""}자동분류).xlsx`;
  const outputPath = path.join(tempDir, outputName);
  const result = await classifyWorkbook({ inputPath, outputPath, provider, previousReport, checkpointPath: path.join(tempDir, "checkpoint.json"), onProgress: report, onPauseCheck });
  return { outputName, outputPath, result: { counts: result.counts, previousReport: result.previousReport, ai: result.ai, metrics: result.metrics, review: result.review, quality: result.quality, audit: result.audit, reportDraft: result.reportDraft } };
}

try {
  parentPort.postMessage({ type: "started", memory: process.memoryUsage() });
  parentPort.postMessage({ type: "result", value: await run() });
} catch (error) {
  parentPort.postMessage({
    type: "failure",
    error: {
      message: error?.message || String(error),
      code: error?.code,
      // 인증 오류처럼 영구적인 공급자 오류가 아니면 AI 오류는 체크포인트에서 이어서 실행할 수 있다.
      retryable: error?.retryable === true || (Boolean(error?.provider) && error?.permanent !== true),
      dailyQuota: error?.dailyQuota === true,
      outputFormat: error?.outputFormat === true,
      provider: error?.provider,
      status: error?.status
    }
  });
} finally {
  // The message listener otherwise keeps the worker alive after the result has
  // been delivered, retaining workbook memory for the lifetime of the server.
  parentPort.close();
}
