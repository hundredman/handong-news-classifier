import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { NO_FIXTURES } from "./helpers/fixtures.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverPath = path.join(root, "src", "server.mjs");
const execFileAsync = promisify(execFile);

function collect(child) {
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  return () => output;
}

async function waitForAddress(child, readOutput) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const match = readOutput().match(/http:\/\/127\.0\.0\.1:(\d+)/);
    if (match) return `http://127.0.0.1:${match[1]}`;
    if (child.exitCode != null) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`서버가 시작되지 않았습니다: ${readOutput()}`);
}

test("온라인 앱은 상태 확인, 화면과 API를 공개한다", async () => {
  const jobsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "handong-server-test-"));
  const child = spawn(process.execPath, [serverPath], {
    cwd: root,
    env: { ...process.env, NODE_ENV: "test", PORT: "0", JOB_STORAGE_DIR: jobsRoot, RENDER_GIT_COMMIT: "1234567890abcdef" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const readOutput = collect(child);
  try {
    const address = await waitForAddress(child, readOutput);
    const health = await fetch(`${address}/health`);
    assert.equal(health.status, 200);
    const healthInfo = await health.json();
    assert.equal(healthInfo.deploymentCommit, "1234567890ab");
    assert.match(healthInfo.serverInstanceId, /^[0-9a-f-]{36}$/u);
    assert.ok(Number.isFinite(healthInfo.processStartedAt));
    assert.equal(healthInfo.runtime.activeJobs, 0);
    assert.ok(healthInfo.runtime.rssMb > 0);
    assert.ok(healthInfo.runtime.heapUsedMb > 0);
    assert.ok(healthInfo.runtime.eventLoopUtilization >= 0);
    const page = await fetch(`${address}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /id="pause-job"/);
    assert.match(html, /id="resume-job"/);
    assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
    const jobStatusModule = await fetch(`${address}/job-status.js`);
    assert.equal(jobStatusModule.status, 200);
    assert.match(jobStatusModule.headers.get("content-type"), /text\/javascript/);
    assert.match(await jobStatusModule.text(), /fetchJobStatus/);
    const status = await fetch(`${address}/api/status`);
    assert.equal(status.status, 200);
    const statusInfo = await status.json();
    assert.equal(statusInfo.qualityFirst, true);
    assert.equal(statusInfo.serverInstanceId, healthInfo.serverInstanceId);
  } finally {
    child.kill("SIGTERM");
    if (child.exitCode == null) await new Promise(resolve => child.once("exit", resolve));
    await fs.rm(jobsRoot, { recursive: true, force: true });
  }
});

test("운영 배포는 앱 비밀번호 없이 시작한다", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "handong-production-test-"));
  try {
    const child = spawn(process.execPath, [serverPath], {
      cwd,
      env: { ...process.env, NODE_ENV: "production", PORT: "0", JOB_STORAGE_DIR: path.join(cwd, "jobs") },
      stdio: ["ignore", "pipe", "pipe"]
    });
    const readOutput = collect(child);
    const address = await waitForAddress(child, readOutput);
    assert.equal((await fetch(`${address}/health`)).status, 200);
    child.kill("SIGTERM");
    if (child.exitCode == null) await new Promise(resolve => child.once("exit", resolve));
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test("일일 한도 오류 작업은 같은 작업 ID와 체크포인트로 재개한다", async () => {
  const jobsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "handong-resume-test-"));
  const id = "resume-daily-limit";
  const tempDir = path.join(jobsRoot, "job-resume");
  const inputPath = path.join(tempDir, `${id}.xlsx`);
  await fs.mkdir(tempDir, { recursive: true });
  await fs.writeFile(inputPath, "invalid workbook for route test");
  await fs.writeFile(path.join(tempDir, "job.json"), JSON.stringify({
    id,
    tempDir,
    inputPath,
    baseName: "검색기사_테스트",
    compareProviders: false,
    status: "error",
    retryable: true,
    startedAt: Date.now() - 1000,
    finishedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    progress: { stage: "error", percent: 95, message: "일일 한도" },
    error: "Groq 일일 무료 요청 한도를 모두 사용했습니다."
  }));
  const child = spawn(process.execPath, [serverPath], {
    cwd: root,
    env: { ...process.env, GEMINI_API_KEY: "", GROQ_API_KEY: "", NODE_ENV: "test", PORT: "0", JOB_STORAGE_DIR: jobsRoot },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const readOutput = collect(child);
  try {
    const address = await waitForAddress(child, readOutput);
    const snapshotResponse = await fetch(`${address}/api/jobs/${id}/snapshot`);
    assert.equal(snapshotResponse.status, 200);
    const snapshot = Buffer.from(await snapshotResponse.arrayBuffer());
    const restoreResponse = await fetch(`${address}/api/jobs/restore`, { method: "POST", headers: { "Content-Type": "application/zip" }, body: snapshot });
    assert.equal(restoreResponse.status, 201);
    const restored = await restoreResponse.json();
    const restoredStatus = await fetch(`${address}/api/jobs/${restored.jobId}`);
    const restoredJob = await restoredStatus.json();
    assert.equal(restoredJob.status, "error");
    assert.equal(restoredJob.retryable, true);
    assert.match(restoredJob.error, /Groq 일일 무료 요청 한도/);
    const response = await fetch(`${address}/api/jobs/${restored.jobId}/retry`, { method: "POST" });
    assert.equal(response.status, 202);
    assert.equal((await response.json()).resumed, true);
  } finally {
    child.kill("SIGTERM");
    if (child.exitCode == null) await new Promise(resolve => child.once("exit", resolve));
    await fs.rm(jobsRoot, { recursive: true, force: true });
  }
});

test("일시정지 작업은 같은 작업 ID로 조회하고 이어서 실행한다", async () => {
  const jobsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "handong-paused-test-"));
  const id = "paused-job";
  const tempDir = path.join(jobsRoot, "job-paused");
  const inputPath = path.join(tempDir, `${id}.xlsx`);
  await fs.mkdir(tempDir, { recursive: true });
  await fs.writeFile(inputPath, "invalid workbook for route test");
  await fs.writeFile(path.join(tempDir, "job.json"), JSON.stringify({
    id,
    tempDir,
    inputPath,
    baseName: "검색기사_일시정지",
    compareProviders: false,
    status: "paused",
    pauseRequested: false,
    startedAt: Date.now() - 1000,
    pausedAt: Date.now(),
    finishedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    progress: { stage: "classifying", percent: 42, message: "작업이 안전하게 일시정지되었습니다." }
  }));
  const child = spawn(process.execPath, [serverPath], {
    cwd: root,
    env: { ...process.env, GEMINI_API_KEY: "", GROQ_API_KEY: "", NODE_ENV: "test", PORT: "0", JOB_STORAGE_DIR: jobsRoot },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const readOutput = collect(child);
  try {
    const address = await waitForAddress(child, readOutput);
    const status = await fetch(`${address}/api/jobs/${id}`);
    const paused = await status.json();
    assert.equal(status.status, 200);
    assert.equal(paused.status, "paused");
    assert.equal(paused.progress.percent, 42);
    const snapshotResponse = await fetch(`${address}/api/jobs/${id}/snapshot`);
    assert.equal(snapshotResponse.status, 200);
    const snapshot = Buffer.from(await snapshotResponse.arrayBuffer());
    assert.equal(snapshot.subarray(0, 2).toString(), "PK");

    const runningSnapshotDir = path.join(jobsRoot, "running-snapshot-fixture");
    const pausedArchivePath = path.join(jobsRoot, "paused-snapshot.zip");
    const runningArchivePath = path.join(jobsRoot, "running-snapshot.zip");
    await fs.mkdir(runningSnapshotDir);
    await fs.writeFile(pausedArchivePath, snapshot);
    await execFileAsync("unzip", ["-q", pausedArchivePath, "-d", runningSnapshotDir]);
    const manifestPath = path.join(runningSnapshotDir, "snapshot-manifest.json");
    const runningManifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    runningManifest.version = 3;
    runningManifest.status = "running";
    runningManifest.sourceServerInstanceId = "previous-render-instance";
    await fs.writeFile(manifestPath, JSON.stringify(runningManifest));
    const snapshotEntries = ["snapshot-input.xlsx", "snapshot-manifest.json", "checkpoint.json", "checkpoint-gemini.json", "checkpoint-groq.json"];
    const existingEntries = [];
    for (const name of snapshotEntries) {
      const candidate = path.join(runningSnapshotDir, name);
      try {
        await fs.access(candidate);
        existingEntries.push(candidate);
      } catch {}
    }
    await execFileAsync("zip", ["-q", "-j", runningArchivePath, ...existingEntries]);
    const runningRestoreResponse = await fetch(`${address}/api/jobs/restore`, { method: "POST", headers: { "Content-Type": "application/zip" }, body: await fs.readFile(runningArchivePath) });
    assert.equal(runningRestoreResponse.status, 201);
    const runningRestored = await runningRestoreResponse.json();
    assert.equal(runningRestored.resumeRecommended, true);
    const runningRestoredStatus = await fetch(`${address}/api/jobs/${runningRestored.jobId}`);
    const runningRestoredJob = await runningRestoredStatus.json();
    assert.equal(runningRestoredJob.status, "paused");
    assert.match(runningRestoredJob.progress.message, /마지막 자동 복구본/u);

    const restoreResponse = await fetch(`${address}/api/jobs/restore`, { method: "POST", headers: { "Content-Type": "application/zip" }, body: snapshot });
    assert.equal(restoreResponse.status, 201);
    const restored = await restoreResponse.json();
    assert.equal(restored.restored, true);
    assert.notEqual(restored.jobId, id);
    const restoredStatus = await fetch(`${address}/api/jobs/${restored.jobId}`);
    assert.equal((await restoredStatus.json()).status, "paused");
    const response = await fetch(`${address}/api/jobs/${restored.jobId}/resume`, { method: "POST" });
    assert.equal(response.status, 202);
    assert.equal((await response.json()).resumed, true);
  } finally {
    child.kill("SIGTERM");
    if (child.exitCode == null) await new Promise(resolve => child.once("exit", resolve));
    await fs.rm(jobsRoot, { recursive: true, force: true });
  }
});

async function startServer(env) {
  const jobsRoot = env.JOB_STORAGE_DIR ?? await fs.mkdtemp(path.join(os.tmpdir(), "handong-server-extra-"));
  const child = spawn(process.execPath, [serverPath], {
    cwd: root,
    env: { ...process.env, GEMINI_API_KEY: "", GROQ_API_KEY: "", NODE_ENV: "test", PORT: "0", JOB_STORAGE_DIR: jobsRoot, ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const readOutput = collect(child);
  const address = await waitForAddress(child, readOutput);
  return {
    address,
    child,
    readOutput,
    async stop() {
      child.kill("SIGTERM");
      if (child.exitCode == null) await new Promise(resolve => child.once("exit", resolve));
      await fs.rm(jobsRoot, { recursive: true, force: true });
    }
  };
}

function rawRequest(address, text) {
  const { hostname, port } = new URL(address);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), hostname, () => socket.end(text));
    let output = "";
    socket.setEncoding("utf8");
    socket.on("data", chunk => { output += chunk; });
    socket.on("end", () => resolve(output));
    socket.on("error", reject);
  });
}

test("업로드 중에도 실행 자리를 예약하고 업로드 실패 시 반환한다", async () => {
  const jobsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "handong-upload-limit-"));
  const tempDir = path.join(jobsRoot, "paused");
  await fs.mkdir(tempDir);
  const inputPath = path.join(tempDir, "input.xlsx");
  await fs.writeFile(inputPath, "invalid workbook");
  await fs.writeFile(path.join(tempDir, "job.json"), JSON.stringify({
    id: "paused", tempDir, inputPath, baseName: "paused", status: "paused",
    expiresAt: Date.now() + 60_000, progress: { stage: "classifying" }
  }));
  const server = await startServer({ JOB_STORAGE_DIR: jobsRoot, MAX_ACTIVE_JOBS: "1" });
  let upload;
  try {
    const uploaded = new Promise((resolve, reject) => {
      upload = http.request(`${server.address}/api/jobs`, {
        method: "POST", headers: { "Content-Length": "4", "X-Previous-Report-Bytes": "99" }
      }, response => { response.resume(); response.on("end", () => resolve(response.statusCode)); });
      upload.on("error", reject);
      upload.write("x");
    });
    let active = 0;
    for (let attempt = 0; attempt < 100 && active !== 1; attempt++) {
      active = (await (await fetch(`${server.address}/api/status`)).json()).activeJobs;
      if (active !== 1) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(active, 1);
    assert.equal((await fetch(`${server.address}/api/jobs`, { method: "POST", body: "xxxx" })).status, 429);
    assert.equal((await fetch(`${server.address}/api/jobs/paused/resume`, { method: "POST" })).status, 429);
    upload.end("xxx");
    assert.equal(await uploaded, 400);
    assert.equal((await (await fetch(`${server.address}/api/status`)).json()).activeJobs, 0);
    const nextUpload = await fetch(`${server.address}/api/jobs`, {
      method: "POST", headers: { "X-Previous-Report-Bytes": "99" }, body: "xxxx"
    });
    assert.equal(nextUpload.status, 400); // Accepted into the slot, then rejected as invalid input.
    assert.equal((await (await fetch(`${server.address}/api/jobs/paused`)).json()).status, "paused");
  } finally {
    upload?.destroy();
    await server.stop();
  }
});

test("예상 사용량은 선택한 자동·Groq·비교 방식에 맞게 계산한다", { skip: NO_FIXTURES }, async () => {
  const server = await startServer({ GROQ_API_KEY: "estimate-only", GEMINI_API_KEY: "estimate-only" });
  try {
    const body = await fs.readFile(path.join(root, "fixtures", "검색기사_2026-09-14.xlsx"));
    const estimates = {};
    for (const mode of ["auto", "groq", "compare"]) {
      const response = await fetch(`${server.address}/api/estimate?mode=${mode}`, { method: "POST", body });
      assert.equal(response.status, 200);
      estimates[mode] = await response.json();
    }
    assert.equal(estimates.auto.strategy, "balanced-quality");
    assert.deepEqual(estimates.groq.activeProviders, ["groq"]);
    assert.equal(estimates.groq.strategy, "single-provider");
    assert.equal(estimates.groq.groq.fastModelEstimatedTokens, 0);
    assert.ok(estimates.groq.groq.estimatedTokens > estimates.auto.groq.estimatedTokens);
    assert.deepEqual(estimates.compare.activeProviders, ["groq", "gemini"]);
    assert.equal(estimates.compare.strategy, "single-provider");
    assert.ok(estimates.compare.gemini.estimatedRequests > estimates.auto.gemini.estimatedRequests);
  } finally {
    await server.stop();
  }
});

test("잘못된 Host 헤더 요청이 서버를 종료시키지 않는다", async () => {
  const server = await startServer({});
  try {
    await rawRequest(server.address, "GET /health HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n");
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(server.child.exitCode, null, server.readOutput());
    assert.equal((await fetch(`${server.address}/health`)).status, 200);
  } finally {
    await server.stop();
  }
});

test("비밀번호 없이 공개 운영하고 비교 모드와 예전 동기 분류 경로는 막는다", async () => {
  const server = await startServer({});
  try {
    const status = await (await fetch(`${server.address}/api/status`)).json();
    assert.equal("passwordRequired" in status, false);
    assert.equal(status.compareAvailable, false);
    assert.equal(status.maxActiveJobs, 1);
    const body = Buffer.from("not a workbook");
    const estimate = await fetch(`${server.address}/api/estimate`, { method: "POST", body });
    assert.equal(estimate.status, 400);
    const legacy = await fetch(`${server.address}/api/classify`, { method: "POST", body });
    assert.equal(legacy.status, 405);
    const compare = await fetch(`${server.address}/api/jobs?compare=1`, { method: "POST", body });
    assert.equal(compare.status, 400);
    assert.match((await compare.json()).error, /비교 모드는 이 서버에서 꺼져/u);
  } finally {
    await server.stop();
  }
});

test("서버 재시작 시 동시 실행 한도를 넘는 작업은 일시정지 상태로 복구한다", async () => {
  const jobsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "handong-limit-test-"));
  const ids = ["limit-a", "limit-b"];
  for (const id of ids) {
    const tempDir = path.join(jobsRoot, `job-${id}`);
    const inputPath = path.join(tempDir, `${id}.xlsx`);
    await fs.mkdir(tempDir, { recursive: true });
    await fs.writeFile(inputPath, "invalid workbook for route test");
    await fs.writeFile(path.join(tempDir, "job.json"), JSON.stringify({
      id, tempDir, inputPath, baseName: id, compareProviders: false, status: "running",
      startedAt: Date.now() - 1000, progress: { stage: "classifying", percent: 30, message: "진행 중" }
    }));
  }
  const server = await startServer({ JOB_STORAGE_DIR: jobsRoot, MAX_ACTIVE_JOBS: "1" });
  try {
    const statuses = await Promise.all(ids.map(async id => (await fetch(`${server.address}/api/jobs/${id}`)).json()));
    const paused = statuses.filter(job => job.status === "paused");
    assert.equal(paused.length, 1);
    assert.match(paused[0].progress.message, /동시 실행 제한/u);
  } finally {
    await server.stop();
  }
});

test("필요 없는 일시정지 작업은 삭제하면 서버 체크포인트도 지운다", async () => {
  const jobsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "handong-discard-test-"));
  const id = "discard-job";
  const tempDir = path.join(jobsRoot, "job-discard");
  const inputPath = path.join(tempDir, `${id}.xlsx`);
  await fs.mkdir(tempDir, { recursive: true });
  await fs.writeFile(inputPath, "invalid workbook for route test");
  await fs.writeFile(path.join(tempDir, "checkpoint.json"), "{}");
  await fs.writeFile(path.join(tempDir, "job.json"), JSON.stringify({
    id, tempDir, inputPath, baseName: id, compareProviders: false, status: "paused", pauseRequested: false,
    startedAt: Date.now() - 1000, pausedAt: Date.now(), expiresAt: Date.now() + 60_000,
    progress: { stage: "classifying", percent: 40, message: "일시정지" }
  }));
  const server = await startServer({ JOB_STORAGE_DIR: jobsRoot });
  try {
    assert.equal((await (await fetch(`${server.address}/api/jobs/${id}`)).json()).status, "paused");
    const discarded = await fetch(`${server.address}/api/jobs/${id}/discard`, { method: "POST" });
    assert.equal(discarded.status, 200);
    assert.equal((await fetch(`${server.address}/api/jobs/${id}`)).status, 404);
    await assert.rejects(fs.access(tempDir));
    // 이미 지워진 작업을 다시 삭제해도 브라우저 정리를 막지 않는다.
    assert.equal((await fetch(`${server.address}/api/jobs/${id}/discard`, { method: "POST" })).status, 200);
  } finally {
    await server.stop();
  }
});

test("일시정지 작업의 경과시간은 실제 실행 시간만 보고하고 서버가 꺼져 있던 시간은 더하지 않는다", async () => {
  const jobsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "handong-timing-test-"));
  const id = "timing-job";
  const tempDir = path.join(jobsRoot, "job-timing");
  const inputPath = path.join(tempDir, `${id}.xlsx`);
  await fs.mkdir(tempDir, { recursive: true });
  await fs.writeFile(inputPath, "invalid workbook for route test");
  await fs.writeFile(path.join(tempDir, "job.json"), JSON.stringify({
    id, tempDir, inputPath, baseName: id, compareProviders: false, status: "paused", pauseRequested: false,
    startedAt: Date.now() - 1000, pausedAt: Date.now(), expiresAt: Date.now() + 60_000,
    progress: { stage: "classifying", percent: 40, completed: 4, total: 10, message: "일시정지" },
    timing: { activeMs: 125_000, currentKey: "classifying", lastTickAt: Date.now() - 3_600_000, units: { classifying: { ms: 120_000, observedBatches: 4, lastCompleted: 4, total: 10 } } }
  }));
  const server = await startServer({ JOB_STORAGE_DIR: jobsRoot });
  try {
    const job = await (await fetch(`${server.address}/api/jobs/${id}`)).json();
    assert.equal(job.timing.activeMs, 125_000);
    assert.deepEqual(job.timing.units.classifying, { ms: 120_000, observedBatches: 4, total: 10 });
    assert.equal(job.timingHistory, undefined);
  } finally {
    await server.stop();
  }
});
