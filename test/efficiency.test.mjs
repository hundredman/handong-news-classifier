import test from 'node:test';
import assert from 'node:assert/strict';
import { createCachedAiClient } from '../src/request-cache.mjs';
import { requestWithAdaptiveSplit } from '../src/batching.mjs';
import { trustedDecisions, excludeInaccessible } from '../src/efficiency.mjs';
import { classifyWithAi } from '../src/classifier.mjs';
import { parsePreviousReport } from '../src/previous-report.mjs';
import { reviewAmbiguousArticles } from '../src/review.mjs';
import { finalQualityReview } from '../src/quality-review.mjs';
import { retryGuidance } from '../web/job-status.js';
import { NO_FIXTURES } from "./helpers/fixtures.mjs";
const row = (id, title = `한동대 연구 ${id}`) => [id, null, title, '신문', '2026-10-19', null, null, null, null, null, '', `https://example.com/${id}`];
const decision = id => ({ id, decision:'분류', confidence:0.95, group:'연구 성과', handongRole:'핵심주체', contentType:'일반기사', handongAuthorRole:'없음', needsBody:false, reason:'직접 활동' });

test('JSON 오류 배치를 나누고 성공한 절반은 한도 오류 후에도 재사용한다', async () => {
  const states = new Map();
  const checkpoint = { get:key => states.get(key), save:async (key,value) => states.set(key,value) };
  let quota = true;
  const calls = [];
  const base = { summary:()=>({}), structuredResponse:async options => {
    const ids = JSON.parse(options.input); calls.push(ids.join(','));
    if(ids.length > 1) throw Object.assign(new Error('JSON 형식 오류'), {outputFormat:true,status:400});
    if(ids[0]==='2' && quota) throw Object.assign(new Error('daily quota'), {status:429,dailyQuota:true});
    return ids;
  }};
  const run = ai => requestWithAdaptiveSplit(['1','2'], {
    request:ids=>ai.structuredResponse({input:JSON.stringify(ids)}), merge:(a,b)=>[...a,...b]
  });
  await assert.rejects(run(createCachedAiClient(base,()=>checkpoint)), {status:429});
  quota=false;
  const resumed = createCachedAiClient(base,()=>checkpoint);
  assert.deepEqual(await run(resumed), ['1','2']);
  assert.equal(calls.filter(item=>item==='1').length,1);
  assert.equal(resumed.summary().cachedRequests,1);
});

test('한도 오류는 작은 배치로 쪼개 반복 요청하지 않는다', async () => {
  let calls=0;
  await assert.rejects(requestWithAdaptiveSplit([1,2,3], {
    request:async()=>{calls++;throw Object.assign(new Error('quota'),{status:429});}, merge:(a,b)=>a.concat(b)
  }), {status:429});
  assert.equal(calls,1);
});

test('공식 확인과 기보고가 겹치면 기보고를 우선한다', () => {
  const title='한동대, 의료 AI 공동 워크숍 개최';
  const evidence = new Map([['1',{title,url:'https://handong.edu/news/1',publishedAt:'2026-10-12'}]]);
  const result=trustedDecisions([row('1',title)], evidence, parsePreviousReport(title));
  assert.equal(result.length,1);
  assert.equal(result[0].decision,'기보고');
});

test('규칙 선분류로 배치 구성이 바뀌어도 완료된 기사 판정을 재사용한다', async () => {
  const rows=[row('1'),row('2'),row('3')];
  let calls=0;
  const result=await classifyWithAi(rows,{
    ai:{structuredResponse:async()=>{calls++;throw new Error('불필요한 요청');}}, config:{},
    preclassified:[decision('1')], batchSize:3,
    resumeState:{batchIds:[['1','2','3']],results:[[decision('1'),decision('2'),decision('3')]]}
  });
  assert.equal(calls,0);
  assert.equal(result.metrics.ruleResolved,1);
  assert.equal(result.decisions.length,3);
});

test('접속 실패 기사는 AI에 보내지 않고 제외하며 이후 재분류도 막는다', async () => {
  let calls=0;
  const source={...decision('1'),needsBody:true};
  const result=await reviewAmbiguousArticles([row('1')],[source], {
    config:{}, excludeAccessFailures:true,
    fetchText:async()=>{throw new Error('HTTP 404');},
    ai:{structuredResponse:async()=>{calls++;throw new Error('불필요한 요청');}}
  });
  assert.equal(calls,0);
  assert.equal(result.decisions[0].decision,'제외');
  assert.equal(result.decisions[0].accessFailed,true);
  assert.equal(excludeInaccessible([{...result.decisions[0],decision:'분류'}],[])[0].decision,'제외');
});

test('최종 검수 단건의 JSON 오류는 기존 판정을 보존하고 경고를 남긴다', async () => {
  const source={...decision('1'),confidence:0.81,needsBody:true};
  const result=await finalQualityReview([row('1')],[source], {
    config:{}, ai:{structuredResponse:async()=>{throw Object.assign(new Error('invalid JSON'),{outputFormat:true,status:400});}}
  });
  assert.equal(result.decisions[0].decision,source.decision);
  assert.equal(result.metrics.formatFailures,1);
  assert.deepEqual(result.metrics.formatFailureIds,['1']);
});

test('JSON 오류와 실제 일일 한도 초과 안내를 구분한다', () => {
  assert.match(retryGuidance({error:'JSON 형식 오류'}),/지금 이어서/);
  assert.match(retryGuidance({dailyQuota:true}),/한도 갱신/);
});

test('축약 제목도 공식 제목이 이전 보고와 일치하면 기보고로 선처리한다', () => {
  const title="한동대, '사랑의 마라톤'서 장애인·학생 600명 동행";
  const canonical="각자의 모습으로 같은 길… 한동대 제18회 사랑의 마라톤, 장애인·재학생 600명 함께 걸었다";
  const evidence=new Map([['1',{title:canonical,url:'https://handong.edu/news/1',publishedAt:'2026-10-12'}]]);
  assert.equal(trustedDecisions([row('1',title)],evidence,parsePreviousReport(canonical))[0].decision,'기보고');
});

test('공식·기보고만 있는 파일은 AI 요청 없이 전체 결과를 완성한다', { skip: NO_FIXTURES }, async () => {
  const fs=await import('node:fs/promises');
  const os=await import('node:os');
  const path=await import('node:path');
  const {default:ExcelJS}=await import('exceljs');
  const {readArticles}=await import('../src/workbook.mjs');
  const {classifyWorkbook}=await import('../src/pipeline.mjs');
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'handong-rules-only-'));
  const oldCache=process.env.HANDONG_NEWS_CACHE_FILE;
  try {
    const source=await readArticles(path.resolve('fixtures/검색기사_2026-06-29.xlsx'));
    const rows=[row('1','한동대 국제 공동연구 결과 발표'), row('2','한동대 시민대학 수강생 모집')];
    const wb=new ExcelJS.Workbook(); const sheet=wb.addWorksheet('기사 목록');
    sheet.addRow(source.header);rows.forEach(item=>sheet.addRow(item));wb.addWorksheet('통계');
    const inputPath=path.join(temp,'input.xlsx');await wb.xlsx.writeFile(inputPath);
    process.env.HANDONG_NEWS_CACHE_FILE=path.join(temp,'official.json');
    await fs.writeFile(process.env.HANDONG_NEWS_CACHE_FILE,JSON.stringify({pageCount:8,expiresAt:Date.now()+60000,value:{items:rows.map(item=>({id:item[0],title:item[2],publishedAt:'2026-10-19',url:item[11]})),fetchedPages:8,failedPages:0}}));
    let calls=0;
    const result=await classifyWorkbook({inputPath,outputPath:path.join(temp,'output.xlsx'),previousReport:rows[1][2],includeDecisions:true,checkpointPath:path.join(temp,'checkpoint.json'),ai:{summary:()=>({usage:{}}),structuredResponse:async()=>{calls++;throw new Error('불필요한 AI 요청');}}});
    assert.equal(calls,0);
    assert.deepEqual(result.counts,{'분류':1,'기보고':1});
    assert.equal(result.metrics.ruleResolved,2);
    const output=new ExcelJS.Workbook();await output.xlsx.readFile(result.outputPath);
    assert.ok(output.getWorksheet('기보고'));
    assert.equal(output.getWorksheet('분류').getRow(3).height,16.5);
  } finally {
    if(oldCache===undefined) delete process.env.HANDONG_NEWS_CACHE_FILE;else process.env.HANDONG_NEWS_CACHE_FILE=oldCache;
    await fs.rm(temp,{recursive:true,force:true});
  }
});

test('최종 검수가 칼럼·교신저자 연구·위탁 운영 근거를 놓쳐도 사실 근거를 보존한다', async () => {
  const {applyEvidenceProtectedIntellectualWorks}=await import('../src/quality-review.mjs');
  const {reconcileWeeklyGroups}=await import('../src/grouping.mjs');
  const rows=[row('1','“AI 발전 속도, 개발자 아닌 사용자가 조절할 수 있다”'),row('2','포항 스타트업, 국제학술지 게재'),row('3','급식지원센터 위탁 공모, 경쟁 확대될까')];
  rows[0][10]='손화철 한동대 교수 기고';
  const evidence=[
    {id:'1',bodyStatus:'본문 확인 성공',body:'손화철 한동대 교수가 기고문을 작성했다.'},
    {id:'2',bodyStatus:'본문 확인 성공',body:'한동대학교 생명과학부 김아람 교수가 교신저자로 연구에 참여했다.'},
    {id:'3',bodyStatus:'본문 확인 성공',body:'Ⅰ센터는 한동대학교 산학협력단이, Ⅱ센터는 포항대학교 산학협력단이 운영하고 있다.'}
  ];
  const decisions=rows.map(item=>({...decision(item[0]),decision:'제외',group:'기타 일반'}));
  const result=reconcileWeeklyGroups(rows,applyEvidenceProtectedIntellectualWorks(rows,decisions,evidence));
  assert.deepEqual(result.map(item=>item.decision),['분류','분류','분류']);
  assert.equal(result[0].group,'한동대 칼럼');
});

test('같은 센터에서 진행한 다른 특강은 기보고로 합치지 않는다', async () => {
  const {applyPreviousReport}=await import('../src/previous-report.mjs');
  const previous=parsePreviousReport("AI 개발 넘어 일하는 방식… 한동대 대학일자리플러스센터, 졸업생 멘토 초청 AX Lead 직무 소개");
  const rows=[row('1',"한동대 대학일자리플러스센터, 첫 직장부터 시작하는 커리어 관리 전략 특강 운영")];
  assert.equal(applyPreviousReport(rows,[decision('1')],previous).decisions[0].decision,'분류');
});

test('짧은 최종 검수 본문에도 뒤쪽 한동대 연구자 근거를 보존한다', async () => {
  const rows=[row('1','스타트업, 미세플라스틱 분석 국제학술지 게재')];
  const evidence=[{id:'1',bodyStatus:'본문 확인 성공',body:'메뉴 로그인 관련기사 '.repeat(100)+'한동대학교 생명과학부 김아람 교수가 교신저자로 공동 연구했다.'+'추가 설명 '.repeat(100)}];
  let captured;
  await finalQualityReview(rows,[{...decision('1'),decision:'제외'}],{config:{},evidence,ai:{structuredResponse:async options=>{
    captured=JSON.parse(options.input)[0].body;
    return {decisions:[]};
  }}});
  assert.ok(captured.length<=500);
  assert.match(captured,/한동대학교.*교신저자/);
});

test('최종 검수 응답에서 빠진 기사는 기존 판정과 명시적 누락 경고를 보존한다', async () => {
  const result=await finalQualityReview([row('1')],[{...decision('1'),needsBody:true}],{config:{},ai:{structuredResponse:async()=>({decisions:[]})}});
  assert.equal(result.decisions[0].decision,'분류');
  assert.equal(result.metrics.incompleteResponses,1);
  assert.deepEqual(result.metrics.incompleteResponseIds,['1']);
});

test('본문 재검토 묶음에 저장된 기사와 새 기사가 섞이면 새 기사만 요청한다', async () => {
  const rows=[row('1','한동대 알파프로그램'),row('2','한동대 베타프로그램')];
  const initial=rows.map(item=>({...decision(item[0]),needsBody:true}));
  const requested=[];
  const saved={...decision('1'),reason:'이미 완료한 본문 판정'};
  const result=await reviewAmbiguousArticles(rows,initial,{
    config:{},requestTokenBudget:Infinity,batchSize:2,
    fetchText:async()=>({text:'한동대학교가 직접 운영하는 교육 프로그램이다.'}),
    resumeState:{candidateIds:['1'],batchIds:[['1']],results:[[saved]]},
    ai:{structuredResponse:async options=>{
      const articles=JSON.parse(options.input);requested.push(...articles.map(item=>item.id));
      return {decisions:articles.map(item=>decision(item.id))};
    }}
  });
  assert.deepEqual(requested,['2']);
  assert.equal(result.decisions.find(item=>item.id==='1').reason,'이미 완료한 본문 판정');
  assert.equal(result.decisions.length,2);
});

test('최종 검수 묶음이 바뀌어도 저장된 기사는 추가 검수하지 않는다', async () => {
  const rows=[row('1'),row('2')];
  const initial=rows.map(item=>({...decision(item[0]),group:`개별 사건 ${item[0]}`,needsBody:true}));
  const requested=[];
  const saved={...decision('1'),reason:'이미 완료한 최종 검수'};
  const result=await finalQualityReview(rows,initial,{
    config:{},requestTokenBudget:Infinity,batchSize:2,
    resumeState:{candidateIds:['1'],batchIds:[['1']],results:[[saved]]},
    ai:{structuredResponse:async options=>{
      const articles=JSON.parse(options.input);requested.push(...articles.map(item=>item.id));
      return {decisions:articles.map(item=>decision(item.id))};
    }}
  });
  assert.deepEqual(requested,['2']);
  assert.equal(result.decisions.find(item=>item.id==='1').reason,'이미 완료한 최종 검수');
  assert.equal(result.decisions.length,2);
});

test('같은 URL은 한 번만 수집하고 제목별 본문 발췌는 따로 만든다', async () => {
  const rows=[row('1','한동대 알파프로그램'),row('2','한동대 베타프로그램')];
  rows[1][11]=rows[0][11];
  let fetches=0;
  const captured=[];
  await reviewAmbiguousArticles(rows,rows.map(item=>({...decision(item[0]),needsBody:true})),{
    config:{},requestTokenBudget:Infinity,fetchConcurrency:1,
    fetchText:async()=>{fetches++;return {text:'서문 '.repeat(300)+'알파프로그램 상세 설명 '.repeat(20)+'중간 '.repeat(300)+'베타프로그램 상세 설명 '.repeat(20)+'마지막 '.repeat(300)};},
    ai:{structuredResponse:async options=>{
      const articles=JSON.parse(options.input);captured.push(...articles);
      return {decisions:articles.map(item=>decision(item.id))};
    }}
  });
  assert.equal(fetches,1);
  assert.equal(captured.length,2);
  assert.match(captured.find(item=>item.id==='1').body,/알파프로그램/);
  assert.match(captured.find(item=>item.id==='2').body,/베타프로그램/);
});

test('동시에 공유한 AI 응답도 각 요청의 검증 조건을 적용한다', async () => {
  let resolve;
  const pending=new Promise(done=>{resolve=done;});
  const ai=createCachedAiClient({summary:()=>({}),structuredResponse:async()=>pending},()=>undefined);
  const first=ai.structuredResponse({input:'same',validate:value=>assert.equal(value.ok,true)});
  const second=ai.structuredResponse({input:'same',validate:value=>assert.equal(value.extra,true)});
  const rejected=assert.rejects(second,error=>error.outputFormat===true && error.retryable===true);
  resolve({ok:true});
  await first;
  await rejected;
});
