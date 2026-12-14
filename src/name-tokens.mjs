// 지난 보고 목록·공식 뉴스와 제목을 새로 쓴 기사를 잇는 고유명사(인명·기관명·행사명) 비교.
// 조사를 떼고, 어느 기사에나 나오는 일반어와 이번 주 파일에 흔한 단어는 근거로 쓰지 않는다.
const NAME_PARTICLE = /(?:으로|에서|에게|와의|과의|와|과|의|은|는|이|가|을|를|로|서|도|만|에)$/u;
const GENERIC_NAME_TOKENS = new Set(["한동대", "대학교", "글로컬", "글로벌", "포항시", "경북도", "스타트업", "프로그램", "아이디어", "업무협약", "협약식", "학생들", "청년들", "대학생", "참여자", "지원사업", "교수진", "칼럼", "기고", "인터뷰", "개최", "운영", "추진", "체결", "논의", "방문", "발표", "선정", "출시", "확대", "강화", "모색", "현장", "적용", "협력", "교육", "연구", "성과", "지역", "기업", "미래", "시민", "세계", "활성화", "활성화를", "프로젝트", "공동체", "관계자"]);
// 여러 사건에 반복해 나오는 인물·브랜드·사업명. 같은 이름이라도 서로 다른 행사일 수 있어 근거로 쓰지 않는다.
const RECURRING_NAME_TOKENS = new Set(["박성진", "파랑뜰", "시민대학", "글로컬대학", "글로컬대학30", "alliance", "얼라이언스", "전문가", "나만의"]);
// 날짜·수량(15일, 23년)과 서술어(방문해, 손잡고, 열린다)는 고유명사가 아니다.
const NON_NAME_TOKEN = /^\d|(?:해|하고|한다|했다|된다|린다|잡고|나선다|연다|열어|이어|담다|찾는다|잇는다)$/u;
const RARE_TOKEN_MAX_ROWS = 25;
export const MIN_SHARED_NAME_TOKENS = 2;
export const NO_ANCHOR_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

export function nameTokens(value) {
  const words = String(value ?? "").normalize("NFKC").toLowerCase()
    .replace(/한\s*동\s*(?:대학교|대)/gu, " ")
    .match(/[0-9a-z가-힣]+/gu) ?? [];
  return new Set(words
    .map(word => word.length > 3 ? word.replace(NAME_PARTICLE, "") : word)
    .filter(word => word.length >= 3 && !NON_NAME_TOKEN.test(word) && !GENERIC_NAME_TOKENS.has(word) && !RECURRING_NAME_TOKENS.has(word)));
}

// '글로컬대학사업'처럼 일반어·반복 이름으로 시작하는 단어도 일반어로 본다.
export function isGenericNameToken(token) {
  return [...GENERIC_NAME_TOKENS, ...RECURRING_NAME_TOKENS].some(generic => tokenMatches(token, generic));
}

export function tokenMatches(left, right) {
  return left === right || (Math.min(left.length, right.length) >= 4 && (left.startsWith(right) || right.startsWith(left)));
}

export function sharedNameTokens(tokens, reference, rare) {
  return [...reference].filter(token => rare(token) && [...tokens].some(candidate => tokenMatches(candidate, token)));
}


// 이번 파일에 흔한 단어는 고유명사 근거로 쓰지 않는다. 접두어가 같은 표기(산타클라라대·산타클라라대학)는 함께 센다.
export function rareTokenCounter(tokenSets, maxRows = RARE_TOKEN_MAX_ROWS) {
  const frequency = new Map();
  for (const tokens of tokenSets) for (const token of tokens) frequency.set(token, (frequency.get(token) ?? 0) + 1);
  const cache = new Map();
  return token => {
    if (cache.has(token)) return cache.get(token);
    let count = 0;
    for (const [candidate, value] of frequency) if (tokenMatches(candidate, token)) count += value;
    cache.set(token, count <= maxRows);
    return count <= maxRows;
  };
}
