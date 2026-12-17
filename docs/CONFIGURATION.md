# 환경 변수 설정

`.env.example`을 `.env`로 복사한 뒤 필요한 값을 수정합니다. `.env`는 Git에 포함되지 않습니다.

## 필수 API 설정

| 변수 | 기본값 | 설명 |
|---|---|---|
| `GROQ_API_KEY` | 없음 | Groq API 키 |
| `GEMINI_API_KEY` | 없음 | Gemini API 키 |
| `AI_PRIMARY_PROVIDER` | `groq` | 기본 공급자 |
| `GROQ_MODEL` | `openai/gpt-oss-120b` | Groq 주 모델 |
| `GROQ_FALLBACK_MODEL` | `openai/gpt-oss-20b` | 균형 모드의 1차 분류 모델. 품질 우선 Groq 전용에서는 자동 강등에 사용하지 않음 |
| `GEMINI_MODEL` | `gemini-3.5-flash` | Gemini 모델 (최종 검수) |
| `GEMINI_FAST_MODEL` | 없음 | 고속 Gemini 모델(예: `gemini-3.5-flash-lite`). 설정하면 1차 분류·일반 본문 검토를 이 모델로 먼저 보내고, 과부하가 이어지거나 한도를 넘기면 Groq 20B로 넘깁니다. 최종 검수도 주 모델이 막히면 이 모델을 거쳐 Groq 120B, 그다음 Groq 예비 모델로 넘깁니다 |
| `GROQ_SPARE_MODEL` | `qwen/qwen3.8-27b` | 120B·20B와 별도의 일일 한도를 쓰는 Groq 예비 모델. 120B 실행 한도를 다 쓴 뒤의 최종 검수·정밀 판정, 20B 소진 뒤 1차 분류에 씁니다. 빈 값이면 쓰지 않습니다 |
| `GEMINI_FAST_MIN_INTERVAL_MS` | `4500` | 고속 Gemini 모델 요청 최소 간격(15 RPM 기준) |
| `AI_QUALITY_FIRST` | `1` | `1`이면 Groq 120B 한도 시 20B 자동 강등을 막음 |
| `AI_EFFICIENT_MODE` | `1` | 공식·기보고 선처리, 공식 소제목 재사용, 제외 기사 로컬 그룹화. `0`은 이전 다단계 방식 비교용이며 요청 성공 캐시·JSON 복구는 항상 적용 |
| `AI_BALANCED_MODE` | `1` | 두 API 키가 있는 자동 선택에서 20B는 1차·일반 본문 선별에 사용하고 고위험 판정·그룹화는 120B/Gemini로 보호 |
| `GEMINI_FINAL_REVIEW_TIMEOUT_MS` | `90000` | Groq 대체 경로가 있는 Gemini 최종 검수의 요청 제한 시간 |
| `GEMINI_FINAL_REVIEW` | `1` | 두 키가 있을 때 Gemini가 최종 검수를 담당 |

두 키가 모두 없으면 웹의 분류 시작 버튼이 활성화되지 않습니다.

## 요청 크기와 속도

| 변수 | 기본값 | 설명 |
|---|---:|---|
| `AI_MAX_RETRIES` | `3` | 일반 API 오류 최대 재시도 |
| `AI_MALFORMED_JSON_RETRIES` | `1` | AI의 불완전한 JSON 응답 추가 재시도 |
| `AI_REQUEST_TIMEOUT_MS` | `90000` | AI 요청 제한 시간 |
| `GROQ_TRANSIENT_MAX_RETRIES` | `10` | Groq 일시 오류 최대 재시도 |
| `GROQ_TPM_BUDGET` | `7500` | 모델별 호출 간격 계산용 분당 안전 토큰 예산 |
| `GROQ_MIN_INTERVAL_MS` | `1000` | 모델 전환을 포함한 Groq 전체 최소 호출 간격 |
| `GROQ_RATE_LIMIT_SAFETY_MS` | `3000` | 공급자가 안내한 대기시간에 더하는 안전 여유 |
| `GEMINI_MIN_INTERVAL_MS` | `13000` | Gemini 최소 호출 간격 |
| `GROQ_CLASSIFICATION_BATCH_SIZE` | `12` | 분류 배치 최대 기사 수 |
| `GROQ_GROUPING_BATCH_SIZE` | `50` | 그룹화 배치 최대 기사 수 |
| `GROQ_BODY_REVIEW_BATCH_SIZE` | `3` | 본문 재검토 배치 최대 기사 수 |
| `GROQ_FINAL_REVIEW_BATCH_SIZE` | `6` | 최종 검수 배치 최대 기사 수 |
| `GEMINI_CLASSIFICATION_BATCH_SIZE` | `40` | Gemini 분류 배치 최대 기사 수 |
| `GEMINI_GROUPING_BATCH_SIZE` | `50` | Gemini 그룹화 배치 최대 기사 수 |
| `GEMINI_BODY_REVIEW_BATCH_SIZE` | `5` | Gemini 본문 재검토 배치 최대 기사 수 |
| `GEMINI_FINAL_REVIEW_BATCH_SIZE` | `8` | Gemini 최종 검수 배치 최대 기사 수 |

Groq 단계별 추정 요청 토큰 상한은 다음과 같습니다. 요청이 상한을 넘으면 자동으로 더 작은 배치로 나눕니다.

| 변수 | 기본값 | 단계 |
|---|---:|---|
| `GROQ_CLASSIFICATION_REQUEST_BUDGET` | `5000` | 최초 기사 분류 |
| `GROQ_GROUPING_REQUEST_BUDGET` | `5000` | 소제목 그룹화 |
| `GROQ_REVIEW_REQUEST_BUDGET` | `5000` | 본문 기반 재검토 |
| `GROQ_FINAL_REVIEW_REQUEST_BUDGET` | `5000` | 최종 품질 검수 |

## 검토 범위

| 변수 | 기본값 | 설명 |
|---|---:|---|
| `CLASSIFICATION_CONFIDENCE` | `0.80` | 자동 확정 신뢰도 기준 |
| `BODY_REVIEW_MAX` | `250` | 본문 확인 최대 기사 수 |
| `BODY_REVIEW_CHARS` | `1200` | AI에 전달할 기사별 본문 길이 |
| `BODY_FETCH_CONCURRENCY` | `6` | 본문 동시 다운로드 수 |
| `BODY_REVIEW_CONCURRENCY` | `2` | 본문 재판정 배치 동시 실행 수 |
| `CLASSIFICATION_CONCURRENCY` | 자동 | 1차 분류 배치 동시 실행 수(고속 Gemini가 있으면 2, Groq만 쓰면 1) |
| `FINAL_REVIEW_MAX` | `120` | 최종 품질 검수 최대 기사 수(고속 Gemini 모델이 있으면 한도가 넉넉해 120 권장) |
| `HANDONG_NEWS_PAGES` | `8` | 공식 뉴스 확인 페이지 수 |
| `HANDONG_NEWS_TIMEOUT_MS` | `10000` | 공식 뉴스 요청 제한 시간 |
| `HANDONG_NEWS_CACHE_MS` | `21600000` | 공식 뉴스 캐시 시간 |
| `HANDONG_YOUTUBE_FEED_URL` | 한동대 공식 채널의 일반 영상·Shorts 재생목록 RSS | 보고 초안 동영상 구역에 쓸 영상 피드(쉼표로 여러 개). `off`면 가져오지 않음 |
| `HANDONG_YOUTUBE_TIMEOUT_MS` | `10000` | 유튜브 피드 요청 제한 시간 |
| `HANDONG_NEWS_CACHE_FILE` | 임시 폴더의 `handong-news-official-index.json` | 작업 워커끼리 공유하는 공식 뉴스 캐시 파일 |

## 동시 실행과 비교 모드

| 변수 | 기본값 | 설명 |
|---|---:|---|
| `MAX_ACTIVE_JOBS` | `1` | 동시에 실행할 수 있는 분류 작업 수. 무료 서버의 메모리와 API 한도를 보호하려면 1을 유지합니다. |
| `ENABLE_PROVIDER_COMPARE` | `0` | `1`이면 Gemini·Groq 비교 모드를 화면에 보여 줍니다. Gemini 무료 일일 요청 수로는 전체 비교를 끝내기 어려워 기본으로 꺼 둡니다. |

## 작업 보관과 서버

| 변수 | 기본값 | 설명 |
|---|---:|---|
| `JOB_STORAGE_DIR` | `.handong-news/jobs` | 업로드·체크포인트·결과 저장 위치 |
| `TIMING_HISTORY_PATH` | `JOB_STORAGE_DIR/timing-history.json` | 완료 작업의 단계별 처리시간 이력(최근 20건). 전체 예상 남은 시간 계산에 사용 |
| `TIMING_CODE_VERSION` | 배포 커밋 또는 git 커밋 | 처리시간 이력에 남길 코드 버전. 다른 버전의 이력은 예측 비중을 낮춤 |
| `JOB_RETENTION_MINUTES` | `1440` | 완료 작업 보관 시간 |
| `FAILED_JOB_RETENTION_MINUTES` | `4320` | 재개 가능한 실패 작업 보관 시간 |
| `HOST` | `127.0.0.1` | 로컬 서버 바인딩 주소 |
| `PORT` | `4173` | 웹 서버 포트 |

## 일일 무료 한도 보호

한 번의 실행이 무료 등급의 일일 한도를 넘기지 않도록 모델별 사용량을 기록하고, 한도에 닿을 요청은 보내지 않습니다. 한도에 막힌 단계는 작업을 멈추지 않고 이전 판정을 유지하며, 완료 화면에 건너뛴 건수를 표시합니다(본문 재검토 → 1차 판정 유지, 최종 검수 → 검수 전 판정 유지, 소제목 → 공식 제목·기사 제목으로 임시 소제목). 1차 분류는 건너뛸 수 없으므로 고속 모델 → 20B → 예비 모델 → 120B 순서로 끝까지 시도합니다.

| 변수 | 기본값 | 설명 |
|---|---:|---|
| `AI_DAILY_BUDGET_SHARE` | `0.9` | 모델별 일일 한도 중 한 번의 실행이 쓸 수 있는 비율 |
| `GROQ_DAILY_TOKEN_LIMIT` | `200000` | Groq 모델별 일일 토큰 한도(무료 등급). 모델별로 다르면 `GROQ_DAILY_TOKEN_LIMIT_OPENAI_GPT_OSS_120B`처럼 모델 이름으로 지정 |
| `GROQ_DAILY_TOKEN_BUDGET` | `200000` | 시작 전 예상 사용량 경고 기준 |
| `GEMINI_DAILY_REQUEST_BUDGET` | `20` | Gemini 주 모델의 일일 요청 수 한도이자 경고 기준 |
| `GEMINI_FAST_DAILY_REQUEST_LIMIT` | `500` | Gemini 고속 모델의 일일 요청 수 한도 |
| `GEMINI_OVERLOAD_RETRIES` | `4` | Gemini 과부하(503)·분당 한도(429) 때 다른 모델로 넘기기 전 기다렸다 다시 보내는 횟수(5·10·20·40초) |
| `GEMINI_OVERLOAD_WAIT_BUDGET_MS` | `480000` | 한 실행에서 Gemini 과부하를 기다리는 시간의 합계 상한. 넘으면 바로 다음 모델로 넘깁니다 |
| `GEMINI_PRECISION_RESERVE` | `0.6` | 정밀 판정이 Gemini 주 모델로 넘어갈 때 최종 검수 몫으로 남길 요청 비율 |
| `BODY_REVIEW_PRECISION_RESERVE` | `0.15` | 본문 재판정이 120B 실행 한도 중 소제목 그룹화 몫으로 남길 비율 |
| `GROQ_SPARE_PRECISION_RESERVE` | `0.5` | 정밀 판정이 예비 모델로 넘어갈 때 최종 검수 몫으로 남길 비율 |
| `GROQ_SPARE_FAST_RESERVE` | `0.5` | 1차 분류·일반 본문 선별이 예비 모델로 넘어갈 때 남길 비율 |
| `AI_QUOTA_LEDGER_PATH` | 작업 폴더의 `ai-quota-ledger.json` | 모델별 사용량 기록 파일. Groq 토큰은 하루에 걸쳐 연속으로 다시 차는 것으로 계산하고, Gemini 요청 수는 태평양 시간 자정에 초기화합니다 |

서버가 재시작되면 기록이 비어 있을 수 있습니다. 이때 Groq가 일일 한도 초과(429)를 알리면 응답의 실제 사용량으로 기록을 맞추고 그 모델을 건너뜁니다.
