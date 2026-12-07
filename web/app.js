import { reportTextFromClipboard } from "./report-paste.js";
import { createPhaseTimeEstimator, estimateTotalRemaining, fetchJobStatus, formatElapsed, formatModelUsage, formatRunSummary, formatStageSummary, formatTotalRemaining, loadLocalTimingHistory, mergeTimingHistory, readJsonResponse, retryGuidance, saveLocalTimingRecord } from "./job-status.js";

const fileInput = document.querySelector("#file");
const dropzone = document.querySelector("#dropzone");
const selected = document.querySelector("#selected");
const filename = document.querySelector("#filename");
const run = document.querySelector("#run");
const status = document.querySelector("#status");
const result = document.querySelector("#result");
const download = document.querySelector("#download");
const progressCard = document.querySelector("#progress");
const retryJobButton = document.querySelector("#retry-job");
const pauseJobButton = document.querySelector("#pause-job");
const resumeJobButton = document.querySelector("#resume-job");
const discardJobButton = document.querySelector("#discard-job");
const pauseNote = document.querySelector("#pause-note");
let file;
let resultUrl;
let aiAvailable = false;
let bothProviders = false;
let estimateSequence = 0;
let jobInProgress = false;
let jobPaused = false;
let retryMeta;
let pausedMeta;
const phaseTimeEstimator = createPhaseTimeEstimator();
let localTimingHistory = [];
const activeJobKey = "handong-news-active-job";
const snapshotDatabaseName = "handong-news-jobs";
const runningSnapshotMinimumIntervalMs = 20_000;
let runningSnapshotState = { jobId: undefined, lastSavedAt: 0, lastSavedSignature: "", inFlight: false };

function openSnapshotDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(snapshotDatabaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("snapshots");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function snapshotStore(mode, jobId, value) {
  const database = await openSnapshotDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction("snapshots", "readwrite");
      const store = transaction.objectStore("snapshots");
      const request = mode === "put" ? store.put(value, jobId) : mode === "delete" ? store.delete(jobId) : store.get(jobId);
      let result;
      request.onsuccess = () => { result = request.result; };
      request.onerror = () => reject(request.error);
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error("브라우저 복구본 저장이 중단되었습니다."));
    });
  } finally {
    database.close();
  }
}

async function saveJobSnapshot(jobId) {
  const response = await fetch(`/api/jobs/${jobId}/snapshot`);
  if (!response.ok) throw new Error((await readJsonResponse(response, "브라우저 복구본을 만들지 못했습니다.")).error);
  await snapshotStore("put", jobId, await response.blob());
}

async function restorePausedSnapshot(meta) {
  const snapshot = await snapshotStore("get", meta.jobId);
  if (!snapshot) return false;
  const previousId = meta.jobId;
  const response = await apiPost("/api/jobs/restore", { headers: { "Content-Type": "application/zip" }, body: snapshot });
  const value = await readJsonResponse(response, "브라우저 복구본을 서버에 되살리지 못했습니다.");
  if (!response.ok || !value.jobId) throw new Error(value.error || "브라우저 복구본을 서버에 되살리지 못했습니다.");
  meta.jobId = value.jobId;
  localStorage.setItem(activeJobKey, JSON.stringify(meta));
  await snapshotStore("put", meta.jobId, snapshot);
  await snapshotStore("delete", previousId);
  return value;
}

function deletePausedSnapshot(jobId) {
  if (!jobId) return;
  void snapshotStore("delete", jobId).catch(() => {});
}

function snapshotSignature(job) {
  const progress = job.progress ?? {};
  return [progress.stage, progress.completed, progress.total, progress.percent].map(value => value ?? "").join(":");
}

function queueRunningSnapshot(meta, job) {
  if (job.status !== "running") return;
  if (runningSnapshotState.jobId !== meta.jobId) {
    runningSnapshotState = { jobId: meta.jobId, lastSavedAt: 0, lastSavedSignature: "", inFlight: false };
  }
  const signature = snapshotSignature(job);
  if (!signature || signature === runningSnapshotState.lastSavedSignature || runningSnapshotState.inFlight) return;
  if (runningSnapshotState.lastSavedAt && Date.now() - runningSnapshotState.lastSavedAt < runningSnapshotMinimumIntervalMs) return;
  runningSnapshotState.inFlight = true;
  void saveJobSnapshot(meta.jobId).then(() => {
    runningSnapshotState.lastSavedAt = Date.now();
    runningSnapshotState.lastSavedSignature = signature;
    meta.lastSnapshotAt = runningSnapshotState.lastSavedAt;
    meta.lastSnapshotProgress = job.progress;
    localStorage.setItem(activeJobKey, JSON.stringify(meta));
  }).catch(error => {
    console.warn(`실행 중 자동 복구본 저장 실패: ${error.message}`);
  }).finally(() => {
    runningSnapshotState.inFlight = false;
  });
}

async function resumeAutomaticallyRestoredJob(meta, restoration) {
  if (!restoration?.resumeRecommended) return;
  const response = await apiPost(`/api/jobs/${meta.jobId}/resume`);
  const value = await readJsonResponse(response, "자동 복원된 작업을 이어서 시작하지 못했습니다.");
  if (!response.ok) throw new Error(value.error || "자동 복원된 작업을 이어서 시작하지 못했습니다.");
  meta.serverInstanceId = restoration.serverInstanceId ?? value.serverInstanceId;
  localStorage.setItem(activeJobKey, JSON.stringify(meta));
  setStatus("무료 서버 재시작을 감지해 마지막 브라우저 복구본에서 자동으로 이어갑니다.");
}

function clearLostJobUi() {
  progressCard.hidden = true;
  discardJobButton.hidden = true;
  pauseJobButton.hidden = true;
  resumeJobButton.hidden = true;
  pauseNote.hidden = true;
}

function choose(next) {
  if (!next) return;
  if (!next.name.toLowerCase().endsWith(".xlsx")) return setStatus(".xlsx 형식의 Excel 파일을 선택해 주세요.", true);
  file = next;
  filename.textContent = file.name;
  selected.hidden = false;
  run.disabled = !aiAvailable || jobInProgress || jobPaused;
  result.hidden = true;
  retryJobButton.hidden = true;
  setStatus(aiAvailable ? "" : "GEMINI_API_KEY 또는 GROQ_API_KEY를 설정한 뒤 서버를 다시 실행해 주세요.", !aiAvailable);
  void estimateSelectedFile(next);
}

function setStatus(message, isError = false) {
  status.textContent = message;
  status.style.color = isError ? "#a33b2f" : "";
}

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function apiPost(url, { headers = {}, body } = {}) {
  return fetch(url, { method: "POST", headers, body });
}
const stageOrder = ["reading", "deduplicating", "classifying", "reviewing", "grouping", "quality", "writing", "complete"];

function tokenValue(usage) {
  if (!usage) return 0;
  return usage.measurement === "actual" ? (usage.totalTokens ?? 0) : Math.max(usage.totalTokens ?? 0, usage.estimatedTokens ?? 0);
}

function formatTokens(value) {
  return new Intl.NumberFormat("ko-KR").format(Math.max(0, Math.round(value ?? 0)));
}

function usageText(usage) {
  const value = tokenValue(usage);
  if (!value) return "AI 토큰 계산 중";
  return `${usage.measurement === "actual" ? "실제" : "추정"} ${formatTokens(value)} 토큰 · ${usage.attemptedRequests ?? 0}회 요청`;
}

function showReportDraft(draft) {
  const container = document.querySelector("#report-draft");
  if (!container) return;
  const markdown = String(draft?.markdown ?? "").trim();
  container.hidden = !markdown;
  document.querySelector("#report-draft-text").value = markdown;
}

document.querySelector("#report-draft-copy")?.addEventListener("click", async event => {
  const button = event.currentTarget;
  const text = document.querySelector("#report-draft-text");
  try {
    await navigator.clipboard.writeText(text.value);
  } catch {
    text.select();
    document.execCommand("copy");
  }
  button.textContent = "복사했습니다";
  setTimeout(() => { button.textContent = "초안 복사"; }, 1500);
});

function showAudit(audit, baseName) {
  const details = document.querySelector("#audit-details");
  const list = document.querySelector("#audit-stages");
  list.replaceChildren();
  if (!audit?.stages?.length) {
    details.hidden = true;
    return;
  }
  const labels = {
    classification: "최초 AI 분류",
    "confidence-and-official-evidence": "신뢰도·공식 기사 근거",
    "body-and-related-title-review": "본문·유사 제목 검토",
    "initial-grouping": "초기 소제목 그룹화",
    "final-quality-review": "최종 AI 품질 검수",
    "final-reconciliation": "주간 전체 최종 재통합"
  };
  for (const stage of audit.stages) {
    const item = document.createElement("li");
    const models = (stage.models ?? []).map(model => `${model.provider} ${model.model} ${model.attemptedRequests}회`).join(", ");
    item.textContent = `${labels[stage.stage] ?? stage.stage}: ${stage.changedArticles ?? 0}건 변경${models ? ` · ${models}` : " · 규칙 보정"}`;
    list.append(item);
  }
  if (resultUrl) URL.revokeObjectURL(resultUrl);
  resultUrl = URL.createObjectURL(new Blob([JSON.stringify(audit, null, 2)], { type: "application/json" }));
  const auditDownload = document.querySelector("#audit-download");
  auditDownload.href = resultUrl;
  auditDownload.download = `${baseName} (판정이력).json`;
  details.hidden = false;
}

async function estimateSelectedFile(selectedFile) {
  const sequence = ++estimateSequence;
  const card = document.querySelector("#estimate");
  card.hidden = false;
  document.querySelector("#estimate-summary").textContent = "기사 수와 중복을 확인하고 있습니다.";
  document.querySelector("#estimate-warning").textContent = "";
  try {
    const providerMode = document.querySelector('input[name="provider-mode"]:checked').value;
    const response = await apiPost(`/api/estimate?mode=${encodeURIComponent(providerMode)}`, { headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }, body: selectedFile });
    const value = await readJsonResponse(response, "예상 사용량을 계산하지 못했습니다.");
    if (!response.ok) throw new Error(value.error || "예상 사용량을 계산하지 못했습니다.");
    if (sequence !== estimateSequence || file !== selectedFile) return;
    document.querySelector("#estimate-summary").textContent = value.strategy === "balanced-quality"
      ? `원본 ${formatTokens(value.inputArticles)}건 · 중복 제거 후 ${formatTokens(value.uniqueArticles)}건 · ${value.geminiFastModel ? `${value.geminiFastModel} 1차·선별(과부하 시 대기 후 Groq 20B)` : "Groq 20B 1차·선별"} 약 ${formatTokens(value.groq.fastModelEstimatedTokens)}토큰 · Groq 120B 고위험·그룹화 약 ${formatTokens(value.groq.estimatedTokens)}토큰 · Gemini 최종 검수 약 ${value.gemini.estimatedRequests}회`
      : value.strategy === "groq-with-gemini-final-review"
      ? `원본 ${formatTokens(value.inputArticles)}건 · 중복 제거 후 ${formatTokens(value.uniqueArticles)}건 · Groq 본 분류 약 ${formatTokens(value.groq.estimatedTokens)}토큰/${value.groq.estimatedRequests}회 · Gemini 최종 검수 약 ${value.gemini.estimatedRequests}회`
      : `원본 ${formatTokens(value.inputArticles)}건 · 중복 제거 후 ${formatTokens(value.uniqueArticles)}건 · ${[
        value.activeProviders.includes("groq") ? `Groq 전체 처리 약 ${formatTokens(value.groq.estimatedTokens)}토큰/${value.groq.estimatedRequests}회` : "",
        value.activeProviders.includes("gemini") ? `Gemini 전체 처리 약 ${value.gemini.estimatedRequests}회 요청` : ""
      ].filter(Boolean).join(" · ")}`;
    const warnings = ["공식·기보고 선처리와 저장 응답 재사용에 따른 절감 전의 보수적 추정치입니다. 실제 사용량은 처리 중 표시됩니다."];
    if (value.quota?.groq?.length) {
      const low = value.quota.groq.filter(item => item.remainingTokens < item.dailyTokenLimit * 0.5);
      if (low.length) warnings.push(`오늘 남은 무료 한도(서버 추정): ${low.map(item => `${item.model.split("/").pop()} 약 ${formatTokens(item.remainingTokens)}토큰`).join(", ")}. 한도를 넘기지 않도록 일부 재검토를 줄이며, 한도가 다시 차는 시각에 실행하면 더 정확합니다.`);
    }
    if (value.groq.fastModelLikelyExceedsDailyTokens && !value.geminiFastModel) warnings.push("Groq 20B 1차·선별 단계가 무료 일일 토큰 한도에 닿을 수 있습니다. 한도를 넘기지 않도록 예비 모델과 정밀 경로로 나눠 이어갑니다.");
    if (value.activeProviders.includes("groq") && value.groq.likelyExceedsDailyTokens) warnings.push("Groq 120B 정밀 단계가 무료 일일 한도에 닿을 수 있습니다. 한도를 넘기지 않도록 별도 한도의 예비 모델로 이어가고, 그래도 부족하면 일부 재검토를 생략하고 이전 판정을 유지합니다.");
    if (value.activeProviders.includes("gemini") && value.gemini.likelyExceedsDailyRequests) warnings.push("선택한 실행 방식은 Gemini 무료 일일 요청 한도에 걸릴 수 있습니다.");
    document.querySelector("#estimate-warning").textContent = warnings.join(" ");
  } catch (error) {
    if (sequence !== estimateSequence) return;
    document.querySelector("#estimate-summary").textContent = error.message;
  }
}

for (const option of document.querySelectorAll('input[name="provider-mode"]')) {
  option.addEventListener("change", () => { if (file) void estimateSelectedFile(file); });
}

function showProgress(progress, startedAt, jobStatus, job = {}) {
  progressCard.hidden = false;
  const percent = Math.max(0, Math.min(100, progress.percent ?? 0));
  document.querySelector("#progress-percent").textContent = `${percent}%`;
  document.querySelector("#progress-bar").style.width = `${percent}%`;
  document.querySelector("#progress-message").textContent = progress.message ?? "처리 중입니다.";
  const labels = { queued: "작업 준비", reading: "파일 분석", deduplicating: "중복 정리", classifying: "AI 분류", reviewing: "본문 확인", grouping: "동적 그룹화", quality: "최종 품질 검수", writing: "Excel 생성", complete: "완료", error: "오류" };
  document.querySelector("#progress-stage").textContent = jobStatus === "paused" ? "일시정지됨" : (labels[progress.stage] ?? "처리 중");
  // 경과시간은 처음 시작한 시각부터의 실제 시계 시간이다. 일시정지·한도 대기도 포함해 완료 화면의 전체 시간과 맞춘다.
  const firstStartedAt = Number(job.originalStartedAt ?? job.startedAt ?? startedAt);
  const endedAt = jobStatus === "running" ? Date.now() : Number(job.finishedAt ?? Date.now());
  document.querySelector("#elapsed").textContent = formatElapsed(Number.isFinite(firstStartedAt) ? endedAt - firstStartedAt : Date.now() - startedAt);
  // 단계별 예상 시간은 표시하지 않고 전체 예상 남은 시간만 보여 준다. 단계별 속도는 전체 추정에만 쓴다.
  phaseTimeEstimator.estimate(progress);
  document.querySelector("#remaining-time").textContent = "";
  const totalRemaining = document.querySelector("#total-remaining-time");
  totalRemaining.textContent = jobStatus !== "running" || progress.models ? ""
    : formatTotalRemaining(estimateTotalRemaining({ progress, timing: job.timing, history: mergeTimingHistory(job.timingHistory ?? [], localTimingHistory), codeVersion: job.codeVersion }));
  const providerUsage = progress.usageByProvider;
  document.querySelector("#token-usage").textContent = providerUsage
    ? `Gemini ${formatTokens(tokenValue(providerUsage.gemini))} · Groq ${formatTokens(tokenValue(providerUsage.groq))} 토큰`
    : usageText(progress.usage);
  document.querySelector("#model-progress").textContent = progress.models ? `Gemini ${progress.models.gemini}% · Groq ${progress.models.groq}%` : (progress.total ? `${progress.completed}/${progress.total} 배치` : "");
  const current = stageOrder.indexOf(progress.stage);
  document.querySelectorAll(".progress-steps li").forEach(item => {
    const index = stageOrder.indexOf(item.dataset.stage);
    item.classList.toggle("active", index === current);
    item.classList.toggle("done", current > index || progress.stage === "complete");
  });
}

document.querySelector("#pick").addEventListener("click", () => fileInput.click());
dropzone.addEventListener("click", event => { if (event.target.id !== "pick") fileInput.click(); });
dropzone.addEventListener("keydown", event => { if (event.key === "Enter" || event.key === " ") fileInput.click(); });
fileInput.addEventListener("change", () => choose(fileInput.files[0]));
for (const eventName of ["dragenter", "dragover"]) dropzone.addEventListener(eventName, event => { event.preventDefault(); dropzone.classList.add("drag"); });
for (const eventName of ["dragleave", "drop"]) dropzone.addEventListener(eventName, event => { event.preventDefault(); dropzone.classList.remove("drag"); });
dropzone.addEventListener("drop", event => choose(event.dataTransfer.files[0]));
document.querySelector("#clear").addEventListener("click", () => { file = null; estimateSequence++; fileInput.value = ""; selected.hidden = true; document.querySelector("#estimate").hidden = true; run.disabled = true; result.hidden = true; if (!jobPaused && !jobInProgress) progressCard.hidden = true; retryJobButton.hidden = true; });

fetch("/api/status").then(async response => {
  const info = await readJsonResponse(response, "AI 연결 상태를 확인하지 못했습니다.");
  if (!response.ok || !info.providers) throw new Error(info.error || "AI 연결 상태를 확인하지 못했습니다.");
  return info;
}).then(info => {
  aiAvailable = info.aiAvailable;
  bothProviders = info.providers.gemini && info.providers.groq;
  const groqQualityNote = info.qualityFirst ? "Groq 120B 품질 우선" : "Groq 우선";
  document.querySelector("#auto-mode-note").textContent = bothProviders
    ? info.balancedMode ? `${info.geminiFastModel ? `${info.geminiFastModel} 1차·선별(한도 시 Groq 20B)` : "Groq 20B 1차·선별"} · 120B 고위험·그룹화 · Gemini 최종 검수` : `${groqQualityNote} · Gemini 최종 검수`
    : info.providers.groq ? `${groqQualityNote}${info.qualityFirst ? " · 20B 자동 전환 없음" : ""}`
      : info.providers.gemini ? "현재 Gemini만 연결되어 Gemini 단독으로 처리합니다."
        : "연결된 AI가 없습니다.";
  const compareAvailable = info.compareAvailable === true;
  document.querySelector("#compare-option").hidden = !compareAvailable;
  document.querySelector("#compare").disabled = !compareAvailable;
  document.querySelector("#groq-only").disabled = !info.providers.groq;
  if (!info.providers.groq) document.querySelector("#auto-mode").checked = true;
  const option = document.querySelector("#ai-option");
  if (aiAvailable) {
    option.classList.remove("disabled");
    const providers = [];
    if (info.providers.groq) providers.push("Groq GPT-OSS 120B");
    if (info.providers.gemini) providers.push("Gemini 3.5 Flash");
    document.querySelector("#provider-title").textContent = providers[0];
    document.querySelector("#provider-note").textContent = info.providers.gemini && info.providers.groq
      ? `${groqQualityNote} · Gemini 최종 검수·예비 전환`
      : info.providers.groq ? `${groqQualityNote} 연결됨` : "Gemini 단독 연결됨";
    document.querySelector("#provider-badge").textContent = "연결됨";
    if (file && !jobInProgress && !jobPaused) run.disabled = false;
    setStatus("");
  } else {
    document.querySelector("#provider-title").textContent = "사용 가능한 API 없음";
    document.querySelector("#provider-note").textContent = "GEMINI_API_KEY 또는 GROQ_API_KEY가 필요합니다.";
    document.querySelector("#provider-badge").textContent = "연결 필요";
    setStatus("API 키를 설정한 뒤 서버를 다시 실행해 주세요.", true);
  }
}).catch(error => {
  aiAvailable = false;
  run.disabled = true;
  setStatus(error.message, true);
});

function showCompletedJob(job, meta, autoDownload) {
  retryJobButton.hidden = true;
  discardJobButton.hidden = true;
  pauseJobButton.hidden = true;
  resumeJobButton.hidden = true;
  pauseNote.hidden = true;
  jobPaused = false;
  pausedMeta = undefined;
  deletePausedSnapshot(meta.jobId);
  retryMeta = undefined;
  const compare = meta.providerMode === "compare";
  const baseName = (meta.fileName || "뉴스기사.xlsx").replace(/\.xlsx$/i, "");
  download.href = `/api/jobs/${meta.jobId}/download`;
  download.download = compare ? `${baseName} (AI 비교).zip` : `${baseName} (${meta.providerMode === "groq" ? "Groq " : ""}자동분류).xlsx`;
  if (compare) {
    document.querySelector("#audit-details").hidden = true;
    showReportDraft(null);
    const comparison = job.result.comparison;
    document.querySelector("#included").textContent = `${comparison.gemini?.["분류"] ?? 0} / ${comparison.groq?.["분류"] ?? 0}`;
    document.querySelector("#excluded").textContent = `${comparison.gemini?.["제외"] ?? 0} / ${comparison.groq?.["제외"] ?? 0}`;
    document.querySelector("#unclassified").textContent = `${comparison.gemini?.["미분류"] ?? 0} / ${comparison.groq?.["미분류"] ?? 0}`;
    document.querySelector("#previously-reported").textContent = `${comparison.gemini?.["기보고"] ?? 0} / ${comparison.groq?.["기보고"] ?? 0}`;
    document.querySelector("#used-provider").textContent = `Gemini / Groq 비교 결과입니다. 판단 불일치 ${comparison.disagreementCount ?? 0}건 (${((comparison.disagreementRate ?? 0) * 100).toFixed(1)}%) · Gemini ${formatTokens(tokenValue(comparison.usage?.gemini))} / Groq ${formatTokens(tokenValue(comparison.usage?.groq))} 토큰`;
    setStatus("두 모델의 독립 분류 비교가 완료되었습니다.");
  } else {
    const counts = job.result.counts ?? {};
    document.querySelector("#included").textContent = counts["분류"] ?? 0;
    document.querySelector("#excluded").textContent = counts["제외"] ?? 0;
    document.querySelector("#unclassified").textContent = counts["미분류"] ?? 0;
    document.querySelector("#previously-reported").textContent = counts["기보고"] ?? 0;
    const ai = job.result.ai ?? {};
    const metrics = job.result.metrics ?? {};
    const review = job.result.review ?? {};
    const idRepair = metrics.idRepair ?? {};
    const providerText = (ai.providers ?? []).join(" → ");
    const reviewRepair = review.idRepair ?? {};
    const repairText = [
      idRepair.supplementalRequests ? `분류 ID 누락·중복 ${idRepair.supplementalRequests}회 자동 보정${idRepair.fallbackDecisions ? `, ${idRepair.fallbackDecisions}건 본문 재검토 전환` : ""}` : "",
      reviewRepair.supplementalRequests ? `본문 재검토 ID 누락 ${reviewRepair.supplementalRequests}회 보충 요청${reviewRepair.fallbackDecisions ? `, ${reviewRepair.fallbackDecisions}건 기존 판정 유지` : ""}` : ""
    ].filter(Boolean).map(text => ` · ${text}`).join("");
    const quality = job.result.quality ?? {};
    const qualityProviders = (quality.providers?.length ? quality.providers : [quality.provider]).filter(Boolean).map(provider => provider === "gemini" ? "Gemini" : provider === "gemini-fast" ? "Gemini 고속" : provider === "groq-spare" ? "Groq 예비" : "Groq");
    const qualityText = quality.restored
      ? ` · 최종 검수 ${quality.candidates ?? 0}건 저장 결과 재사용${quality.skippedCandidates ? ` · 검수 상한으로 ${quality.skippedCandidates}건은 검수하지 못함(결과 확인 필요)` : ""}`
      : quality.candidates
      ? ` · ${qualityProviders.join(" → ")} 위험 기사 ${quality.candidates}건 최종 검수${quality.fallbackOccurred ? "(자동 전환)" : ""}${quality.skippedCandidates ? ` · 검수 상한으로 ${quality.skippedCandidates}건은 검수하지 못함(결과 확인 필요)` : ""}`
      : "";
    const incompleteWarning = quality.incompleteResponses ? ` · 최종 검수 응답 누락 ${quality.incompleteResponses}건은 기존 판정 유지(연번 ${quality.incompleteResponseIds?.join(", ") || "확인 필요"})` : "";
    const qualityWarning = quality.formatFailures ? ` · 최종 검수 형식 오류 ${quality.formatFailures}건은 기존 판정 유지(연번 ${quality.formatFailureIds?.join(", ") || "확인 필요"})` : "";
    const processText = !(ai.usage?.attemptedRequests ?? 0)
      ? ((metrics.aiCandidates ?? 0) ? "저장된 AI 판정을 재사용했습니다." : "공식·기보고 근거로 처리했습니다.")
      : ai.fallbackOccurred
      ? `기본 AI 오류로 예비 모델·AI에 자동 전환했습니다. (${providerText})`
      : `${providerText || "AI"}로 처리했습니다. AI 대상 ${metrics.aiCandidates ?? metrics.uniqueArticles ?? 0}건 / 원본 ${metrics.inputArticles ?? 0}건 · 본문 확인 ${review.fetched ?? 0}/${review.candidates ?? 0}건`;
    const budget = job.result.budget ?? {};
    const budgetText = budget.limited
      ? ` · 일일 무료 한도 보호: ${[
        budget.reviewKeptFirstPass ? `본문 재검토 ${budget.reviewKeptFirstPass}건` : "",
        budget.finalReviewKeptBefore ? `최종 검수 ${budget.finalReviewKeptBefore}건` : "",
        budget.groupingFallbackBatches ? `소제목 ${budget.groupingFallbackBatches}배치` : ""
      ].filter(Boolean).join("·")}은 AI 재검토 없이 이전 판정 유지(결과 확인 필요)`
      : "";
    document.querySelector("#used-provider").textContent = `${processText}${qualityText}${budgetText}${qualityWarning}${incompleteWarning}${repairText} · 이번 실행 ${usageText(ai.usage)} · 확정 근거로 AI 생략 ${metrics.ruleResolved ?? 0}건 · 저장 응답 재사용 ${ai.cachedRequests ?? 0}회`;
    showAudit(job.result.audit, baseName);
    showReportDraft(job.result.reportDraft);
    setStatus("분류가 완료되었습니다.");
  }
  {
    const summary = formatRunSummary({ startedAt: job.originalStartedAt ?? job.startedAt ?? meta?.startedAt, finishedAt: job.finishedAt });
    document.querySelector("#run-time").textContent = summary;
    if (summary) setStatus(`분류가 완료되었습니다. ${summary}`);
    const detail = document.querySelector("#run-detail");
    if (detail) {
      const stages = formatStageSummary(job.timing);
      const models = compare ? "" : formatModelUsage(job.result?.ai?.usage);
      detail.textContent = [stages && `단계별 ${stages}`, models && `모델별 ${models}`, job.codeVersion && `코드 ${String(job.codeVersion).slice(0, 7)}`].filter(Boolean).join(" | ");
    }
  }
  result.hidden = false;
  result.scrollIntoView({ behavior: "smooth", block: "start" });
  if (autoDownload) download.click();
}

async function monitorJob(meta, autoDownload = false) {
  phaseTimeEstimator.reset();
  localTimingHistory = loadLocalTimingHistory();
  jobInProgress = true;
  jobPaused = false;
  pausedMeta = undefined;
  run.disabled = true;
  result.hidden = true;
  progressCard.hidden = false;
  try {
    let job;
    let reconnecting = false;
    while (true) {
      let statusResponse;
      try {
        statusResponse = await fetchJobStatus(fetch, meta.jobId);
        job = statusResponse.value;
        if (reconnecting) {
          setStatus("서버 작업에 다시 연결되었습니다.");
          reconnecting = false;
        }
      } catch (error) {
        if (!error.reconnectable) throw error;
        reconnecting = true;
        pauseJobButton.hidden = false;
        pauseJobButton.disabled = false;
        setStatus("서버 응답이 잠시 끊겼습니다. 작업 ID를 유지한 채 자동으로 다시 연결하고 있습니다.", true);
        await sleep(2500);
        continue;
      }
      if (statusResponse.status === 404) {
        const restoration = await restorePausedSnapshot(meta);
        if (restoration) {
          await resumeAutomaticallyRestoredJob(meta, restoration);
          continue;
        }
        const restarted = meta.serverInstanceId && job.serverInstanceId && meta.serverInstanceId !== job.serverInstanceId;
        const error = new Error(restarted
          ? "무료 서버가 재시작되어 작업이 사라졌고 사용할 수 있는 브라우저 복구본도 없습니다. 파일을 다시 실행해 주세요."
          : job.error || "서버에서 작업을 찾을 수 없고 사용할 수 있는 브라우저 복구본도 없습니다. 파일을 다시 실행해 주세요.");
        error.jobLost = true;
        throw error;
      }
      if (!statusResponse.ok) throw new Error(job.error || "진행 상태를 확인하지 못했습니다.");
      meta.serverInstanceId = job.serverInstanceId ?? meta.serverInstanceId;
      meta.startedAt = job.startedAt ?? meta.startedAt ?? Date.now();
      localStorage.setItem(activeJobKey, JSON.stringify(meta));
      showProgress(job.progress, meta.startedAt, job.status, job);
      queueRunningSnapshot(meta, job);
      pauseJobButton.hidden = job.status !== "running";
      pauseJobButton.disabled = job.pauseRequested === true;
      pauseJobButton.textContent = job.pauseRequested ? "현재 배치가 끝나기를 기다리는 중…" : "현재 배치 후 일시정지";
      resumeJobButton.hidden = job.status !== "paused";
      discardJobButton.hidden = !(job.status === "paused" || (job.status === "error" && job.retryable === true));
      pauseNote.hidden = job.status !== "paused";
      if (job.status === "paused") {
        jobPaused = true;
        pausedMeta = meta;
        try {
          setStatus("작업을 브라우저에 안전하게 백업하고 있습니다.");
          await saveJobSnapshot(meta.jobId);
          pauseNote.textContent = "복구본이 이 브라우저에 저장됐습니다. 노트북을 닫거나 무료 서버가 초기화돼도 72시간 안에 같은 브라우저에서 이어갈 수 있습니다.";
          setStatus("작업이 일시정지됐고 브라우저 복구본도 저장되었습니다.");
        } catch (error) {
          pauseNote.textContent = "브라우저 복구본 저장에 실패했습니다. 이 창을 닫기 전에 다시 시도하거나 작업을 이어서 완료해 주세요.";
          setStatus(error.message, true);
        }
        return false;
      }
      if (job.status === "error") {
        pauseJobButton.hidden = true;
        if (job.retryable) {
          retryMeta = meta;
          jobPaused = true;
          retryJobButton.hidden = false;
          pauseNote.hidden = false;
          try {
            setStatus(`${job.error} 완료 배치를 브라우저에 백업하고 있습니다.`, true);
            await saveJobSnapshot(meta.jobId);
            pauseNote.textContent = "오류 시점의 원본과 완료 배치를 이 브라우저에 저장했습니다. 무료 서버가 초기화돼도 같은 브라우저에서 이어갈 수 있습니다.";
            setStatus(`${job.error} 완료 배치의 브라우저 복구본을 저장했습니다. ${retryGuidance(job)}`, true);
          } catch (error) {
            pauseNote.textContent = "오류 체크포인트의 브라우저 백업에 실패했습니다. 서버 작업이 남아 있는 동안 이어서 실행해 주세요.";
            setStatus(`${job.error} ${error.message}`, true);
          }
          return false;
        }
        deletePausedSnapshot(meta.jobId);
        throw new Error(job.error || "분류 중 오류가 발생했습니다.");
      }
      if (job.status === "complete") {
        saveLocalTimingRecord(job.timingRecord);
        break;
      }
      await sleep(1000);
    }
    showCompletedJob(job, meta, autoDownload);
    return true;
  } finally {
    jobInProgress = false;
    run.disabled = !aiAvailable || !file || jobPaused;
  }
}

async function restoreActiveJob() {
  let meta;
  try {
    meta = JSON.parse(localStorage.getItem(activeJobKey));
  } catch {
    localStorage.removeItem(activeJobKey);
    return;
  }
  if (!meta?.jobId) return;
  setStatus("이전 작업 상태를 복구하고 있습니다.");
  try {
    await monitorJob(meta, false);
  } catch (error) {
    localStorage.removeItem(activeJobKey);
    if (error.jobLost) clearLostJobUi();
    setStatus(error.message, true);
  } finally {
    run.disabled = !aiAvailable || !file || jobPaused;
  }
}

const previousReportInput = document.querySelector("#previous-report");
const previousReportKey = "handong-news:previous-report";
const previousReportNote = document.querySelector("#previous-report-note");
const previousReportNoteDefault = previousReportNote?.textContent ?? "";
try { previousReportInput.value = localStorage.getItem(previousReportKey) ?? ""; } catch {}

// 메일에서 목록을 복사하면 클립보드에 링크가 든 HTML도 함께 담긴다. 입력 칸은 텍스트라 링크가 빠지므로 HTML에서 링크를 꺼내 넣는다.
// 기사 제목을 바꿔 적은 보고 항목(예: 링크는 인터뷰 기사, 제목은 행사명)은 링크로만 같은 기사임을 알 수 있다.
function updatePreviousReportNote() {
  if (!previousReportNote) return;
  const lines = previousReportInput.value.split("\n").map(line => line.trim()).filter(line => line && !/^[*•■\-]?\s*(?:한동 구성원|한동 동문|외부 發|최근 업로드)/u.test(line.replace(/^[*•■]\s*/u, "")));
  const linked = lines.filter(line => /https?:\/\//.test(line)).length;
  const unlinked = lines.length - linked;
  previousReportNote.textContent = lines.length && unlinked > 0 && linked === 0
    ? `${previousReportNoteDefault} 지금 목록에는 기사 링크가 없습니다. 메일에서 목록을 그대로 복사해 붙여 넣으면 링크도 함께 들어갑니다(제목을 바꿔 적은 항목은 링크가 있어야 연결됩니다).`
    : linked ? `${previousReportNoteDefault} 기사 링크 ${linked}개가 함께 들어 있습니다.` : previousReportNoteDefault;
}
previousReportInput.addEventListener("paste", event => {
  const converted = reportTextFromClipboard({ html: event.clipboardData?.getData("text/html") ?? "", text: event.clipboardData?.getData("text/plain") ?? "" });
  if (!converted) return;
  event.preventDefault();
  previousReportInput.setRangeText(converted, previousReportInput.selectionStart, previousReportInput.selectionEnd, "end");
  previousReportInput.dispatchEvent(new Event("input", { bubbles: true }));
});
previousReportInput.addEventListener("input", updatePreviousReportNote);
updatePreviousReportNote();

run.addEventListener("click", async () => {
  if (!file || jobInProgress || jobPaused || !aiAvailable) return;
  const submittedFile = file;
  jobInProgress = true;
  run.disabled = true;
  result.hidden = true;
  progressCard.hidden = false;
  retryJobButton.hidden = true;
  setStatus("파일을 읽고 기사를 분류하고 있습니다…");
  try {
    const providerMode = document.querySelector('input[name="provider-mode"]:checked').value;
    const compare = providerMode === "compare";
    const query = compare ? "?compare=1" : providerMode === "groq" ? "?provider=groq" : "";
    const previousReport = previousReportInput.value.trim();
    try { localStorage.setItem(previousReportKey, previousReport); } catch {}
    // 지난 보고 목록 바이트를 Excel 앞에 붙이고, 그 길이를 헤더로 알린다.
    const reportBytes = new TextEncoder().encode(previousReport);
    const response = await apiPost(`/api/jobs${query}`, {
      headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(submittedFile.name), "X-Previous-Report-Bytes": String(reportBytes.length) },
      body: new Blob([reportBytes, submittedFile])
    });
    const responseValue = await readJsonResponse(response, "분류 작업을 시작하지 못했습니다.");
    if (!response.ok || !responseValue.jobId) throw new Error(responseValue.error || "분류 중 오류가 발생했습니다.");
    const { jobId, serverInstanceId } = responseValue;
    const meta = { jobId, serverInstanceId, providerMode, fileName: submittedFile.name, startedAt: Date.now() };
    localStorage.setItem(activeJobKey, JSON.stringify(meta));
    await monitorJob(meta, document.querySelector("#auto-download").checked);
  } catch (error) {
    localStorage.removeItem(activeJobKey);
    if (error.jobLost) clearLostJobUi();
    setStatus(error.message, true);
  } finally {
    jobInProgress = false;
    run.disabled = !aiAvailable || !file || jobPaused;
  }
});

retryJobButton.addEventListener("click", async () => {
  if (!retryMeta?.jobId || jobInProgress) return;
  retryJobButton.disabled = true;
  setStatus("저장된 체크포인트에서 남은 배치를 준비하고 있습니다.");
  try {
    let response = await apiPost(`/api/jobs/${retryMeta.jobId}/retry`);
    let value = await readJsonResponse(response, "작업을 이어서 시작하지 못했습니다.");
    if (response.status === 404 && await restorePausedSnapshot(retryMeta)) {
      response = await apiPost(`/api/jobs/${retryMeta.jobId}/retry`);
      value = await readJsonResponse(response, "작업을 이어서 시작하지 못했습니다.");
    }
    if (!response.ok) throw new Error(value.error || "작업을 이어서 시작하지 못했습니다.");
    jobPaused = false;
    retryJobButton.hidden = true;
    pauseNote.hidden = true;
    await monitorJob(retryMeta, document.querySelector("#auto-download").checked);
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    retryJobButton.disabled = false;
  }
});

pauseJobButton.addEventListener("click", async () => {
  let meta;
  try {
    meta = JSON.parse(localStorage.getItem(activeJobKey));
  } catch {}
  if (!meta?.jobId || !jobInProgress) return;
  pauseJobButton.disabled = true;
  pauseJobButton.textContent = "현재 배치가 끝나기를 기다리는 중…";
  setStatus("현재 API 요청과 배치를 저장한 뒤 일시정지합니다.");
  try {
    const response = await apiPost(`/api/jobs/${meta.jobId}/pause`);
    const value = await readJsonResponse(response, "작업을 일시정지하지 못했습니다.");
    if (!response.ok) throw new Error(value.error || "작업을 일시정지하지 못했습니다.");
  } catch (error) {
    pauseJobButton.disabled = false;
    pauseJobButton.textContent = "현재 배치 후 일시정지";
    setStatus(error.message, true);
  }
});

resumeJobButton.addEventListener("click", async () => {
  if (!pausedMeta?.jobId || jobInProgress) return;
  resumeJobButton.disabled = true;
  setStatus("저장된 체크포인트에서 작업을 이어서 준비하고 있습니다.");
  try {
    let response = await apiPost(`/api/jobs/${pausedMeta.jobId}/resume`);
    let value = await readJsonResponse(response, "작업을 이어서 시작하지 못했습니다.");
    if (response.status === 404 && await restorePausedSnapshot(pausedMeta)) {
      response = await apiPost(`/api/jobs/${pausedMeta.jobId}/resume`);
      value = await readJsonResponse(response, "작업을 이어서 시작하지 못했습니다.");
    }
    if (!response.ok) throw new Error(value.error || "작업을 이어서 시작하지 못했습니다.");
    const meta = pausedMeta;
    jobPaused = false;
    resumeJobButton.hidden = true;
    pauseNote.hidden = true;
    await monitorJob(meta, document.querySelector("#auto-download").checked);
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    resumeJobButton.disabled = false;
  }
});

// 일시정지·재시도 대기 작업은 새 분류 시작을 막으므로, 필요 없으면 서버 작업과 브라우저 복구본을 함께 지운다.
discardJobButton.addEventListener("click", async () => {
  const meta = pausedMeta ?? retryMeta;
  if (!meta?.jobId || jobInProgress) return;
  if (!window.confirm("저장된 작업을 삭제할까요? 삭제하면 이어서 실행할 수 없습니다.")) return;
  discardJobButton.disabled = true;
  try {
    const response = await apiPost(`/api/jobs/${meta.jobId}/discard`);
    const value = await readJsonResponse(response, "저장된 작업을 삭제하지 못했습니다.");
    if (!response.ok) throw new Error(value.error || "저장된 작업을 삭제하지 못했습니다.");
    await deletePausedSnapshot(meta.jobId);
    localStorage.removeItem(activeJobKey);
    jobPaused = false;
    pausedMeta = undefined;
    retryMeta = undefined;
    progressCard.hidden = true;
    resumeJobButton.hidden = true;
    retryJobButton.hidden = true;
    pauseNote.hidden = true;
    discardJobButton.hidden = true;
    setStatus("저장된 작업을 삭제했습니다. 새 파일로 다시 시작할 수 있습니다.");
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    discardJobButton.disabled = false;
    run.disabled = !aiAvailable || !file || jobPaused;
  }
});

void restoreActiveJob();
