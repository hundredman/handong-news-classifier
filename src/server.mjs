import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { estimateWorkbookWorkload, quotaSnapshot } from "./pipeline.mjs";
import { PREVIOUS_REPORT_MAX_BYTES as previousReportMaxBytes, splitPreviousReport } from "./previous-report.mjs";
import { loadEnv } from "./env.mjs";
import { downloadContentDisposition, safeBaseName } from "./filename.mjs";
import { advanceJobTiming, mergeTimingHistory, publicJobTiming, timingHistoryRecord } from "./job-timing.mjs";

await loadEnv();

const publicDir = path.resolve("web");
const port = Number(process.env.PORT ?? 4173);
const isProduction = process.env.NODE_ENV === "production";
const host = process.env.HOST ?? (isProduction ? "0.0.0.0" : "127.0.0.1");
const maxBytes = 25 * 1024 * 1024;
const maxSnapshotBytes = 50 * 1024 * 1024;
const configuredRetentionMinutes = Number(process.env.JOB_RETENTION_MINUTES ?? "1440");
const jobRetentionMs = (Number.isFinite(configuredRetentionMinutes) && configuredRetentionMinutes > 0 ? configuredRetentionMinutes : 1440) * 60 * 1000;
const configuredFailedRetentionMinutes = Number(process.env.FAILED_JOB_RETENTION_MINUTES ?? "4320");
const failedJobRetentionMs = (Number.isFinite(configuredFailedRetentionMinutes) && configuredFailedRetentionMinutes > 0 ? configuredFailedRetentionMinutes : 4320) * 60 * 1000;
const jobsRoot = path.resolve(process.env.JOB_STORAGE_DIR ?? ".handong-news/jobs");
// 모델별 일일 무료 한도 사용량을 작업 사이에 기억한다(같은 서버 인스턴스 안에서).
process.env.AI_QUOTA_LEDGER_PATH ??= path.join(jobsRoot, "ai-quota-ledger.json");
const configuredMaxActiveJobs = Number(process.env.MAX_ACTIVE_JOBS ?? "1");
const maxActiveJobs = Number.isFinite(configuredMaxActiveJobs) && configuredMaxActiveJobs >= 1 ? Math.floor(configuredMaxActiveJobs) : 1;
const compareEnabled = process.env.ENABLE_PROVIDER_COMPARE === "1";
const execFileAsync = promisify(execFile);
const jobs = new Map();
let pendingUploads = 0;
const deploymentCommit = process.env.RENDER_GIT_COMMIT?.slice(0, 12) ?? null;
// 처리시간 이력의 코드 버전. 배포 커밋 → 로컬 git 커밋 → 패키지 버전 순으로 정한다.
async function resolveCodeVersion() {
  if (process.env.TIMING_CODE_VERSION) return process.env.TIMING_CODE_VERSION;
  if (deploymentCommit) return deploymentCommit;
  const projectRoot = fileURLToPath(new URL("..", import.meta.url));
  try {
    const { stdout } = await promisify(execFile)("git", ["rev-parse", "--short=12", "HEAD"], { cwd: projectRoot });
    if (stdout.trim()) return stdout.trim();
  } catch {}
  const { version } = JSON.parse(await fs.readFile(path.join(projectRoot, "package.json"), "utf8"));
  return `package-${version}`;
}
const codeVersion = await resolveCodeVersion();
const serverInstanceId = randomUUID();
const processStartedAt = Date.now();
const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
const initialEventLoopUtilization = performance.eventLoopUtilization();
eventLoopDelay.enable();
await fs.mkdir(jobsRoot, { recursive: true });
// 완료 작업의 단계별 처리시간. 무료 서버의 /tmp처럼 재시작 때 사라질 수 있어 브라우저에도 따로 보관한다.
const timingHistoryPath = path.resolve(process.env.TIMING_HISTORY_PATH ?? path.join(jobsRoot, "timing-history.json"));
let timingHistory = [];
try {
  timingHistory = mergeTimingHistory(JSON.parse(await fs.readFile(timingHistoryPath, "utf8")));
} catch {}

async function recordTimingHistory(job) {
  const record = timingHistoryRecord(job, { codeVersion });
  if (!record) return;
  job.timingRecord = record;
  timingHistory = mergeTimingHistory(timingHistory, [record]);
  try {
    await fs.mkdir(path.dirname(timingHistoryPath), { recursive: true });
    const temporaryPath = `${timingHistoryPath}.${process.pid}.tmp`;
    await fs.writeFile(temporaryPath, JSON.stringify(timingHistory));
    await fs.rename(temporaryPath, timingHistoryPath);
  } catch (error) {
    console.error(`처리시간 이력 저장 실패: ${error.message}`);
  }
}

// 상태가 바뀌기 직전에 호출해 마지막 배치 이후의 실행 시간을 빠뜨리지 않는다.
function closeActiveTime(job) {
  job.timing = advanceJobTiming(job.timing, job.progress, { running: false });
}

const types = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8" };

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  response.end(JSON.stringify(body));
}

function activeJobCount() {
  return pendingUploads + [...jobs.values()].filter(job => job.status === "running").length;
}

function busyResponse(response) {
  return json(response, 429, { error: `다른 분류 작업이 진행 중입니다. 동시에 ${maxActiveJobs}개까지만 실행할 수 있으니 진행 중인 작업이 끝난 뒤 다시 시도해 주세요.`, busy: true });
}

function startJobRun(job) {
  void runJob(job).catch(error => {
    console.error(JSON.stringify({ event: "job_run_failed", jobId: job.id, error: error.message, serverInstanceId }));
  });
}

function runtimeDiagnostics() {
  const memory = process.memoryUsage();
  const utilization = performance.eventLoopUtilization(initialEventLoopUtilization);
  const megabytes = value => Math.round(value / 1024 / 1024 * 10) / 10;
  const milliseconds = value => Number.isFinite(value) ? Math.round(value / 1_000_000 * 10) / 10 : null;
  return {
    uptimeSeconds: Math.round(process.uptime()),
    activeJobs: activeJobCount(),
    maxActiveJobs,
    rssMb: megabytes(memory.rss),
    heapUsedMb: megabytes(memory.heapUsed),
    externalMb: megabytes(memory.external),
    eventLoopUtilization: Math.round(utilization.utilization * 1000) / 1000,
    eventLoopDelayMaxMs: milliseconds(eventLoopDelay.max)
  };
}

async function readBody(request, limit = maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error(limit === maxBytes ? "파일은 25MB 이하여야 합니다." : "일시정지 복구본은 50MB 이하여야 합니다.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function serializableJob(job) {
  const { persistQueue, snapshotQueue, cleanupTimer, worker, ...value } = job;
  return value;
}

function persistJob(job) {
  job.persistQueue ??= Promise.resolve();
  job.persistQueue = job.persistQueue.then(async () => {
    const temporaryPath = path.join(job.tempDir, `job.${process.pid}.tmp`);
    await fs.writeFile(temporaryPath, JSON.stringify(serializableJob(job)));
    await fs.rename(temporaryPath, path.join(job.tempDir, "job.json"));
  });
  return job.persistQueue;
}

function updateJob(job, progress) {
  const previous = job.progress ?? {};
  const stageChanged = progress.stage && progress.stage !== previous.stage;
  const retained = stageChanged
    ? { usage: previous.usage, usageByProvider: previous.usageByProvider, plan: previous.plan }
    : previous;
  const now = Date.now();
  job.progress = { ...retained, ...progress, updatedAt: now };
  job.timing = advanceJobTiming(job.timing, job.progress, { now, running: job.status === "running" });
  if (stageChanged) {
    console.info(JSON.stringify({ event: "job_stage", jobId: job.id, stage: job.progress.stage, percent: job.progress.percent, serverInstanceId, memory: process.memoryUsage() }));
  }
  void persistJob(job).catch(error => console.error(`작업 상태 저장 실패: ${error.message}`));
}

function scheduleJobCleanup(job) {
  job.finishedAt ??= Date.now();
  job.expiresAt ??= job.finishedAt + (job.retryable ? failedJobRetentionMs : jobRetentionMs);
  const remaining = Math.max(0, job.expiresAt - Date.now());
  job.cleanupTimer = setTimeout(() => {
    if (jobs.get(job.id) !== job || job.status === "running") return;
    jobs.delete(job.id);
    void fs.rm(job.tempDir, { recursive: true, force: true }).catch(() => {});
  }, remaining);
  job.cleanupTimer.unref?.();
}

function executeJobWorker(job) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const worker = new Worker(new URL("./job-worker.mjs", import.meta.url), {
      workerData: {
        tempDir: job.tempDir,
        inputPath: job.inputPath,
        baseName: job.baseName,
        compareProviders: job.compareProviders === true,
        provider: job.provider,
        previousReport: job.previousReport ?? ""
      },
      resourceLimits: { maxOldGenerationSizeMb: 300 }
    });
    job.worker = worker;
    const finish = (action, value) => {
      if (settled) return;
      settled = true;
      job.worker = undefined;
      action(value);
    };
    worker.on("message", message => {
      if (message?.type === "progress") updateJob(job, message.progress);
      if (message?.type === "started") console.info(JSON.stringify({ event: "job_worker_started", jobId: job.id, serverInstanceId, memory: message.memory }));
      if (message?.type === "result") finish(resolve, message.value);
      if (message?.type === "failure") {
        const error = Object.assign(new Error(message.error?.message || "분류 워커에서 오류가 발생했습니다."), message.error);
        finish(reject, error);
      }
    });
    worker.once("error", error => {
      error.retryable = true;
      finish(reject, error);
    });
    worker.once("exit", code => {
      if (settled) return;
      const error = new Error(`분류 워커가 예기치 않게 종료되었습니다. (종료 코드 ${code})`);
      error.retryable = true;
      finish(reject, error);
    });
    if (job.pauseRequested === true) worker.postMessage({ type: "pause" });
  });
}

async function runJob(job) {
  try {
    const completed = await executeJobWorker(job);
    job.outputName = completed.outputName;
    job.outputPath = completed.outputPath;
    job.result = completed.result;
    closeActiveTime(job);
    // 완료 화면의 전체 소요 시간 계산에 쓰도록 완료 시각을 상태 응답보다 먼저 남긴다.
    job.finishedAt = Date.now();
    job.status = "complete";
    job.pauseRequested = false;
    updateJob(job, { stage: "complete", percent: 100, message: "다운로드할 파일이 준비되었습니다." });
    await recordTimingHistory(job);
  } catch (error) {
    closeActiveTime(job);
    if (error?.code === "JOB_PAUSED" || job.pauseRequested === true) {
      job.status = "paused";
      job.pauseRequested = false;
      job.error = undefined;
      job.retryable = false;
      job.pausedAt = Date.now();
      job.finishedAt = job.pausedAt;
      job.expiresAt = job.pausedAt + failedJobRetentionMs;
      updateJob(job, { message: "작업이 안전하게 일시정지되었습니다. 72시간 안에 이어서 실행할 수 있습니다." });
    } else {
      job.status = "error";
      job.error = error.message;
      job.dailyQuota = error.dailyQuota === true;
      job.retryable = error.retryable === true || error.dailyQuota === true || /일일.*한도|할당량.*갱신/u.test(error.message);
      updateJob(job, { stage: "error", message: error.message });
    }
  } finally {
    console.info(JSON.stringify({ event: "job_stopped", jobId: job.id, status: job.status, error: job.error, serverInstanceId, memory: process.memoryUsage() }));
    scheduleJobCleanup(job);
    await persistJob(job).catch(error => console.error(`작업 상태 저장 실패: ${error.message}`));
  }
}

async function pauseJob(response, id) {
  const job = jobs.get(id);
  if (!job) return json(response, 404, { error: "일시정지할 작업을 찾을 수 없거나 보관 시간이 지났습니다." });
  if (job.status === "paused") return json(response, 200, { jobId: id, paused: true });
  if (job.status !== "running") return json(response, 409, { error: "진행 중인 작업만 일시정지할 수 있습니다." });
  job.pauseRequested = true;
  job.worker?.postMessage({ type: "pause" });
  updateJob(job, { message: "현재 처리 중인 요청을 마친 뒤 안전하게 일시정지합니다." });
  await persistJob(job);
  return json(response, 202, { jobId: id, pauseRequested: true });
}

// 일시정지·재시도 대기 중인 작업이 더 필요 없을 때 서버 체크포인트와 업로드 파일을 지운다.
// 이미 사라진 작업도 성공으로 답해 브라우저가 자기 복구본을 정리할 수 있게 한다.
async function discardJob(response, id) {
  const job = jobs.get(id);
  if (!job) return json(response, 200, { jobId: id, discarded: true });
  if (job.status === "running") return json(response, 409, { error: "진행 중인 작업은 먼저 일시정지한 뒤 삭제해 주세요." });
  if (job.cleanupTimer) clearTimeout(job.cleanupTimer);
  jobs.delete(id);
  await (job.persistQueue ?? Promise.resolve()).catch(() => {});
  await fs.rm(job.tempDir, { recursive: true, force: true });
  console.info(JSON.stringify({ event: "job_discarded", jobId: id, status: job.status, serverInstanceId }));
  return json(response, 200, { jobId: id, discarded: true });
}

async function resumePausedJob(response, id) {
  const job = jobs.get(id);
  if (!job) return json(response, 404, { error: "이어갈 작업을 찾을 수 없거나 보관 시간이 지났습니다." });
  if (job.status === "running") return json(response, 409, { error: "이미 작업이 진행 중입니다." });
  if (job.status !== "paused") return json(response, 409, { error: "일시정지된 작업만 이어서 실행할 수 있습니다." });
  if (activeJobCount() >= maxActiveJobs) return busyResponse(response);
  if (job.cleanupTimer) clearTimeout(job.cleanupTimer);
  job.cleanupTimer = undefined;
  job.status = "running";
  job.pauseRequested = false;
  job.pausedAt = undefined;
  job.originalStartedAt ??= job.startedAt;
  job.startedAt = Date.now();
  job.finishedAt = undefined;
  job.expiresAt = undefined;
  updateJob(job, { message: "저장된 체크포인트에서 남은 배치를 이어서 처리합니다." });
  await persistJob(job);
  startJobRun(job);
  return json(response, 202, { jobId: id, resumed: true });
}

async function createJobSnapshot(job) {
  job.snapshotQueue ??= Promise.resolve();
  const operation = job.snapshotQueue.then(async () => {
    await persistJob(job);
    const manifestPath = path.join(job.tempDir, "snapshot-manifest.json");
    const snapshotInputPath = path.join(job.tempDir, "snapshot-input.xlsx");
    const snapshotPath = path.join(job.tempDir, "paused-job-snapshot.zip");
    const checkpointNames = ["checkpoint.json", "checkpoint-gemini.json", "checkpoint-groq.json"];
    const checkpointPaths = [];
    for (const name of checkpointNames) {
      const candidate = path.join(job.tempDir, name);
      try {
        await fs.access(candidate);
        checkpointPaths.push(candidate);
      } catch {}
    }
    const recoverableError = job.status === "error" && job.retryable === true;
    await fs.copyFile(job.inputPath, snapshotInputPath);
    await fs.writeFile(manifestPath, JSON.stringify({
      version: 3,
      baseName: job.baseName,
      compareProviders: job.compareProviders === true,
      provider: job.provider,
      previousReport: job.previousReport ?? "",
      status: recoverableError ? "error" : job.status,
      error: recoverableError ? job.error : undefined,
      retryable: recoverableError,
      dailyQuota: job.dailyQuota === true,
      progress: job.progress,
      timing: publicJobTiming(job.timing),
      originalStartedAt: job.originalStartedAt ?? job.startedAt,
      sourceServerInstanceId: serverInstanceId,
      snapshotCreatedAt: Date.now()
    }));
    await fs.rm(snapshotPath, { force: true });
    await execFileAsync("zip", ["-q", "-j", snapshotPath, snapshotInputPath, manifestPath, ...checkpointPaths]);
    const file = await fs.readFile(snapshotPath);
    if (file.length > maxSnapshotBytes) throw Object.assign(new Error("브라우저 복구본이 50MB를 초과해 저장할 수 없습니다."), { statusCode: 413 });
    return file;
  });
  job.snapshotQueue = operation.then(() => undefined, () => undefined);
  return operation;
}

async function snapshotJob(response, id) {
  const job = jobs.get(id);
  if (!job) return json(response, 404, { error: "백업할 작업을 찾을 수 없거나 보관 시간이 지났습니다." });
  const recoverableError = job.status === "error" && job.retryable === true;
  if (!["running", "paused"].includes(job.status) && !recoverableError) return json(response, 409, { error: "실행 중·일시정지 또는 이어서 실행 가능한 오류 작업만 브라우저에 백업할 수 있습니다." });
  try {
    const file = await createJobSnapshot(job);
    response.writeHead(200, {
      "Content-Type": "application/zip",
      "Content-Length": file.length,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });
    response.end(file);
  } catch (error) {
    return json(response, error.statusCode ?? 500, { error: `브라우저 복구본 생성 실패: ${error.message}` });
  }
}

async function restorePausedSnapshot(request, response) {
  const tempDir = await fs.mkdtemp(path.join(jobsRoot, "job-restored-"));
  const archivePath = path.join(tempDir, "paused-job-snapshot.zip");
  try {
    await fs.writeFile(archivePath, await readBody(request, maxSnapshotBytes));
    const { stdout } = await execFileAsync("unzip", ["-Z1", archivePath]);
    const entries = stdout.split(/\r?\n/u).filter(Boolean);
    const allowed = new Set(["snapshot-input.xlsx", "snapshot-manifest.json", "checkpoint.json", "checkpoint-gemini.json", "checkpoint-groq.json"]);
    if (!entries.length || entries.some(name => !allowed.has(name)) || new Set(entries).size !== entries.length ||
      !entries.includes("snapshot-input.xlsx") || !entries.includes("snapshot-manifest.json")) {
      throw new Error("일시정지 복구본의 파일 구성이 올바르지 않습니다.");
    }
    const { stdout: details } = await execFileAsync("unzip", ["-l", archivePath]);
    const sizes = new Map([...details.matchAll(/^\s*(\d+)\s+\S+\s+\S+\s+(\S+)\s*$/gmu)].map(match => [match[2], Number(match[1])]));
    const totalSize = entries.reduce((sum, name) => sum + (sizes.get(name) ?? Infinity), 0);
    if (!Number.isFinite(totalSize) || totalSize > 100 * 1024 * 1024 ||
      (sizes.get("snapshot-input.xlsx") ?? Infinity) > maxBytes ||
      (sizes.get("snapshot-manifest.json") ?? Infinity) > 1024 * 1024) {
      throw new Error("일시정지 복구본의 압축 해제 크기가 허용 범위를 초과합니다.");
    }
    await execFileAsync("unzip", ["-q", archivePath, ...entries, "-d", tempDir]);
    const manifest = JSON.parse(await fs.readFile(path.join(tempDir, "snapshot-manifest.json"), "utf8"));
    if (![1, 2, 3].includes(manifest.version) || typeof manifest.baseName !== "string") throw new Error("일시정지 복구본 정보가 올바르지 않습니다.");
    const id = randomUUID();
    const inputPath = path.join(tempDir, `${id}.xlsx`);
    await fs.rename(path.join(tempDir, "snapshot-input.xlsx"), inputPath);
    const now = Date.now();
    const restoredAsError = manifest.version >= 2 && manifest.status === "error" && manifest.retryable === true;
    const resumeRecommended = manifest.version >= 3 && manifest.status === "running";
    const job = {
      id,
      tempDir,
      inputPath,
      baseName: safeBaseName(manifest.baseName),
      compareProviders: manifest.compareProviders === true,
      provider: manifest.provider === "groq" ? "groq" : undefined,
      previousReport: String(manifest.previousReport ?? "").slice(0, previousReportMaxBytes),
      status: restoredAsError ? "error" : "paused",
      pauseRequested: false,
      startedAt: Number(manifest.originalStartedAt) || now,
      originalStartedAt: Number(manifest.originalStartedAt) || now,
      pausedAt: now,
      finishedAt: now,
      expiresAt: now + failedJobRetentionMs,
      retryable: restoredAsError,
      dailyQuota: manifest.dailyQuota === true,
      error: restoredAsError ? String(manifest.error || "API 사용 한도가 갱신된 뒤 이어서 실행할 수 있습니다.") : undefined,
      timing: manifest.timing && typeof manifest.timing === "object" ? { ...manifest.timing, lastTickAt: undefined } : undefined,
      progress: { ...(manifest.progress ?? {}), message: resumeRecommended ? "서버 재시작 전 마지막 자동 복구본을 되살렸습니다." : "브라우저 복구본을 서버에 되살렸습니다. 이어서 실행할 수 있습니다." }
    };
    jobs.set(id, job);
    await persistJob(job);
    scheduleJobCleanup(job);
    console.info(JSON.stringify({ event: "job_restored_from_browser", jobId: id, resumeRecommended, sourceServerInstanceId: manifest.sourceServerInstanceId, serverInstanceId }));
    return json(response, 201, { jobId: id, restored: true, resumeRecommended, serverInstanceId, processStartedAt });
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true });
    return json(response, 400, { error: error.message });
  }
}

async function retryJob(response, id) {
  const job = jobs.get(id);
  if (!job) return json(response, 404, { error: "이어갈 작업을 찾을 수 없거나 보관 시간이 지났습니다." });
  if (job.status === "running") return json(response, 409, { error: "이미 작업이 진행 중입니다." });
  if (job.status !== "error" || !job.retryable) return json(response, 409, { error: "이 작업은 체크포인트 재개 대상이 아닙니다." });
  if (activeJobCount() >= maxActiveJobs) return busyResponse(response);
  if (job.cleanupTimer) clearTimeout(job.cleanupTimer);
  job.cleanupTimer = undefined;
  job.status = "running";
  job.error = undefined;
  job.dailyQuota = false;
  job.retryable = false;
  job.originalStartedAt ??= job.startedAt;
  job.startedAt = Date.now();
  job.finishedAt = undefined;
  job.expiresAt = undefined;
  updateJob(job, { stage: "queued", percent: 1, message: "저장된 체크포인트에서 남은 배치를 이어서 처리합니다." });
  await persistJob(job);
  startJobRun(job);
  return json(response, 202, { jobId: id, resumed: true });
}

async function startJob(request, response, url) {
  const compareProviders = url.searchParams.get("compare") === "1";
  const provider = url.searchParams.get("provider") === "groq" ? "groq" : undefined;
  const reject = (status, error) => {
    request.resume();
    return json(response, status, { error });
  };
  if (compareProviders && !compareEnabled) return reject(400, "AI 비교 모드는 이 서버에서 꺼져 있습니다. 무료 Gemini 일일 한도로는 전체 비교를 끝낼 수 없습니다.");
  if (compareProviders && (!process.env.GEMINI_API_KEY || !process.env.GROQ_API_KEY)) return reject(400, "AI 비교에는 Gemini와 Groq API 키가 모두 필요합니다.");
  if (provider === "groq" && !process.env.GROQ_API_KEY) return reject(400, "Groq 전용 분류에는 GROQ_API_KEY가 필요합니다.");
  if (activeJobCount() >= maxActiveJobs) {
    request.resume();
    return busyResponse(response);
  }
  // Reserve synchronously: another upload or resume must see this slot before any I/O.
  pendingUploads++;
  let reserved = true;
  let tempDir;
  let job;
  try {
    tempDir = await fs.mkdtemp(path.join(jobsRoot, "job-"));
    const id = randomUUID();
    const inputPath = path.join(tempDir, `${id}.xlsx`);
    let previousReport = "";
    try {
      const split = splitPreviousReport(await readBody(request), request.headers["x-previous-report-bytes"]);
      previousReport = split.previousReport;
      await fs.writeFile(inputPath, split.workbook);
    } catch (error) {
      await fs.rm(tempDir, { recursive: true, force: true });
      return json(response, 400, { error: error.message });
    }
    job = { id, tempDir, inputPath, baseName: safeBaseName(request.headers["x-file-name"]), compareProviders, provider, previousReport, status: "running", startedAt: Date.now(), progress: { stage: "queued", percent: 1, message: "분류 작업을 준비하고 있습니다." } };
    jobs.set(id, job);
    pendingUploads--;
    reserved = false;
    await persistJob(job);
    console.info(JSON.stringify({ event: "job_started", jobId: id, baseName: job.baseName, serverInstanceId }));
    startJobRun(job);
    return json(response, 202, { jobId: id, serverInstanceId, processStartedAt });
  } catch (error) {
    if (job) jobs.delete(job.id);
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
    throw error;
  } finally {
    if (reserved) pendingUploads--;
  }
}

async function restoreJobs() {
  const entries = await fs.readdir(jobsRoot, { withFileTypes: true });
  let resumedJobs = 0;
  for (const entry of entries.filter(item => item.isDirectory())) {
    const tempDir = path.join(jobsRoot, entry.name);
    try {
      const saved = JSON.parse(await fs.readFile(path.join(tempDir, "job.json"), "utf8"));
      const job = { ...saved, tempDir, persistQueue: Promise.resolve() };
      // 서버가 꺼져 있던 시간은 실행 시간이 아니다.
      if (job.timing) job.timing = { ...job.timing, lastTickAt: undefined };
      if (!job.id || !job.inputPath) continue;
      jobs.set(job.id, job);
      if (job.status === "running" && resumedJobs >= maxActiveJobs) {
        const now = Date.now();
        Object.assign(job, { status: "paused", pauseRequested: false, pausedAt: now, finishedAt: now, expiresAt: now + failedJobRetentionMs });
        updateJob(job, { message: "서버 재시작 후 동시 실행 제한으로 일시정지했습니다. 이어서 실행할 수 있습니다." });
        scheduleJobCleanup(job);
      } else if (job.status === "running") {
        resumedJobs++;
        console.info(JSON.stringify({ event: "job_recovered_on_startup", jobId: job.id, stage: job.progress?.stage, percent: job.progress?.percent, serverInstanceId }));
        updateJob(job, { message: "저장된 체크포인트에서 작업을 이어서 처리하고 있습니다." });
        startJobRun(job);
      } else if ((job.expiresAt ?? 0) > Date.now()) {
        scheduleJobCleanup(job);
      } else {
        jobs.delete(job.id);
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    } catch (error) {
      console.error(JSON.stringify({ event: "job_restore_failed", directory: entry.name, error: error.message, serverInstanceId }));
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }
}

async function estimate(request, response, url) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "handong-news-estimate-"));
  const inputPath = path.join(tempDir, `${randomUUID()}.xlsx`);
  try {
    await fs.writeFile(inputPath, await readBody(request));
    const providerMode = url.searchParams.get("mode") ?? "auto";
    if (!["auto", "groq", "compare"].includes(providerMode)) throw new Error("지원하지 않는 실행 방식입니다.");
    const geminiFastModel = process.env.GEMINI_API_KEY && process.env.GEMINI_FAST_MODEL ? process.env.GEMINI_FAST_MODEL : null;
    return json(response, 200, { ...(await estimateWorkbookWorkload(inputPath, { providerMode })), geminiFastModel });
  } catch (error) {
    return json(response, 400, { error: error.message });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

function jobStatus(response, id) {
  const job = jobs.get(id);
  if (!job) {
    console.warn(JSON.stringify({ event: "job_not_found", jobId: id, serverInstanceId, uptimeSeconds: Math.round(process.uptime()) }));
    return json(response, 404, { error: "서버에서 작업을 찾을 수 없습니다. 무료 서버가 재시작되었거나 보관 시간이 지났을 수 있습니다.", serverInstanceId, processStartedAt });
  }
  const running = job.status === "running";
  return json(response, 200, { status: job.status, startedAt: job.startedAt, originalStartedAt: job.originalStartedAt ?? job.startedAt, finishedAt: job.finishedAt, expiresAt: job.expiresAt, progress: job.progress,
    timing: publicJobTiming(job.timing, { running }), timingRecord: job.timingRecord, codeVersion, ...(running ? { timingHistory } : {}), result: job.result, error: job.error, dailyQuota: job.dailyQuota === true, retryable: job.retryable === true, pauseRequested: job.pauseRequested === true, serverInstanceId, processStartedAt });
}

async function downloadJob(response, id) {
  const job = jobs.get(id);
  if (!job || job.status !== "complete") return json(response, 404, { error: "다운로드할 결과가 아직 없습니다." });
  const file = await fs.readFile(job.outputPath);
  response.writeHead(200, { "Content-Type": job.compareProviders ? "application/zip" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Content-Disposition": downloadContentDisposition(job.outputName), "Content-Length": file.length, "Cache-Control": "no-store" });
  response.end(file);
}

async function handleRequest(request, response) {
  // Host 헤더는 신뢰하지 않는다. 잘못된 값이 들어와도 URL 파싱이 실패하지 않도록 고정 기준 주소를 쓴다.
  const url = new URL(request.url ?? "/", "http://localhost");
  if (request.method === "GET" && url.pathname === "/health") return json(response, 200, { ok: true, deploymentCommit, serverInstanceId, processStartedAt, runtime: runtimeDiagnostics() });
  if (request.method === "GET" && url.pathname === "/api/status") {
    const gemini = Boolean(process.env.GEMINI_API_KEY);
    const groq = Boolean(process.env.GROQ_API_KEY);
    return json(response, 200, {
      aiAvailable: gemini || groq,
      compareAvailable: compareEnabled && gemini && groq,
      maxActiveJobs,
      activeJobs: activeJobCount(),
      providers: { gemini, groq },
      qualityFirst: process.env.AI_QUALITY_FIRST !== "0",
      balancedMode: gemini && groq && process.env.AI_BALANCED_MODE !== "0" && process.env.GEMINI_FINAL_REVIEW !== "0",
      geminiFastModel: gemini && process.env.GEMINI_FAST_MODEL ? process.env.GEMINI_FAST_MODEL : null,
      finalReviewProvider: gemini && groq && process.env.GEMINI_FINAL_REVIEW !== "0" ? "gemini" : (groq ? "groq" : "gemini"),
      maxFileMb: 25,
      quota: quotaSnapshot(),
      deploymentCommit,
      serverInstanceId,
      processStartedAt
    });
  }
  if (request.method === "POST" && url.pathname === "/api/estimate") return estimate(request, response, url);
  if (request.method === "POST" && url.pathname === "/api/jobs") return startJob(request, response, url);
  if (request.method === "POST" && url.pathname === "/api/jobs/restore") return restorePausedSnapshot(request, response);
  const pauseMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/pause$/);
  if (request.method === "POST" && pauseMatch) return pauseJob(response, pauseMatch[1]);
  const discardMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/discard$/);
  if (request.method === "POST" && discardMatch) return discardJob(response, discardMatch[1]);
  const resumeMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/resume$/);
  if (request.method === "POST" && resumeMatch) return resumePausedJob(response, resumeMatch[1]);
  const snapshotMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/snapshot$/);
  if (request.method === "GET" && snapshotMatch) return snapshotJob(response, snapshotMatch[1]);
  const retryMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/retry$/);
  if (request.method === "POST" && retryMatch) return retryJob(response, retryMatch[1]);
  const jobMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)$/);
  if (request.method === "GET" && jobMatch) return jobStatus(response, jobMatch[1]);
  const downloadMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/download$/);
  if (request.method === "GET" && downloadMatch) return downloadJob(response, downloadMatch[1]);
  if (request.method !== "GET") return json(response, 405, { error: "지원하지 않는 요청입니다." });

  const requested = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const filePath = path.resolve(publicDir, requested);
  if (!filePath.startsWith(`${publicDir}${path.sep}`)) return json(response, 404, { error: "찾을 수 없습니다." });
  try {
    const file = await fs.readFile(filePath);
    response.writeHead(200, {
      "Content-Type": types[path.extname(filePath)] ?? "application/octet-stream",
      "Cache-Control": /\.(?:html|js)$/u.test(filePath) ? "no-cache" : "public, max-age=3600"
    });
    response.end(file);
  } catch {
    json(response, 404, { error: "찾을 수 없습니다." });
  }
}

const server = http.createServer((request, response) => {
  handleRequest(request, response).catch(error => {
    console.error(JSON.stringify({ event: "request_failed", method: request.method, path: String(request.url ?? "").split("?")[0], error: error.message, serverInstanceId }));
    if (!response.headersSent) json(response, 500, { error: "서버에서 요청을 처리하지 못했습니다." });
    else response.destroy();
  });
});

server.on("error", error => {
  if (error.code === "EADDRINUSE") {
    console.error(`포트 ${port}가 이미 사용 중입니다. 기존 분류기 창을 사용하거나 PORT 값을 바꿔 실행해 주세요.`);
  } else {
    console.error(`웹 서버 실행 오류: ${error.message}`);
  }
  process.exitCode = 1;
});

server.listen(port, host, async () => {
  try {
    await restoreJobs();
  } catch (error) {
    console.error(`저장된 작업 복구 실패: ${error.message}`);
  }
  const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;
  const actualPort = server.address().port;
  console.log(`한동 뉴스 분류기가 http://${displayHost}:${actualPort} 에서 실행 중입니다.`);
  console.info(JSON.stringify({ event: "server_started", serverInstanceId, processStartedAt, deploymentCommit, jobsRoot, memory: process.memoryUsage() }));
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    console.info(JSON.stringify({ event: "server_stopping", signal, serverInstanceId, uptimeSeconds: Math.round(process.uptime()), memory: process.memoryUsage() }));
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}

process.on("uncaughtExceptionMonitor", error => {
  console.error(JSON.stringify({ event: "uncaught_exception", error: error.message, stack: error.stack, serverInstanceId, memory: process.memoryUsage() }));
});
