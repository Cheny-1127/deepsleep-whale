'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {workSummary}=require('../src/reports/work-summary.cjs');
const {workMatches}=require('../src/reports/work-matches.cjs');
const {dateKey,dailyContent,weekContent}=require('../src/reports/model.cjs');
const repo='https://gitlab.example.test/business/pay',time=(date,hour=18)=>Date.parse(date+'T'+hour+':00:00+08:00');
const mr={iid:1,title:'新增支付方式',url:repo+'/-/merge_requests/1',state:'merged',sourceBranch:'feat-cy-pay',targetBranch:'main',mergedAt:time('2026-10-27')};
function entry(id,date,meta={},extra={}){return {id,sourceKey:id,date,title:'开发支付方式',details:'',project:'business/pay',source:'gitlab',status:'done',included:true,sourceActive:true,sourceMeta:{repositoryUrl:repo,committedAt:time(date,10),...meta},...extra};}
// 旧版本保存的 Jenkins 发布记录：现已停用，只用于确认它被忽略。
function legacyRelease(date='2026-10-28',meta={}){return entry('release',date,{release:true,environment:'prod',rangeVerified:true,direction:'forward',releasedAt:time(date),mergeRequests:[mr],...meta},{source:'jenkins',title:'旧版生产发布'});}
function timeline(){return [entry('branch','2026-10-26',{featureBranch:mr.sourceBranch}),entry('merge','2026-10-27',{mergeRequests:[mr],event:'merged'}),legacyRelease()];}

test('daily history keeps developing and published states at the dates they happened and ignores stored Jenkins releases',()=>{
  const entries=timeline();
  for(const [date,badge] of [['2026-10-26','开发中'],['2026-10-27','已发布']]){
    const item=workSummary(entries.filter(entry=>entry.date===date),[],{context:entries}).items[0];assert.equal(item.title,mr.title);assert.equal(item.badge,badge);assert.match(dailyContent(entries,date),new RegExp(badge));
  }
  assert.equal(workSummary([entries[1]],[],{context:entries}).items[0].completedAt,mr.mergedAt);
  assert.doesNotMatch(dailyContent(entries,'2026-10-26'),/已发布|已完成|待发布/);
  const legacy=workSummary([entries[2]],[],{context:entries});assert.deepEqual(legacy.items,[]);assert.equal(legacy.rawCount,0);
  assert.doesNotMatch(dailyContent(entries,'2026-10-28'),/新增支付方式|旧版生产发布|已完成/);
});

test('weekly summary counts one cross-day feature while retaining each day in details',()=>{
  const result=weekContent(timeline(),'2026-10-28','count={{count}}\n{{summary}}\nDETAILS\n{{details}}').content,[summary,details]=result.split('DETAILS');
  assert.match(summary,/count=1/);assert.equal((summary.match(/新增支付方式/g)||[]).length,1);assert.match(summary,/已发布/);
  for(const date of ['2026-10-26','2026-10-27'])assert.match(details,new RegExp(date));
  assert.match(details,/开发中/);assert.match(details,/已发布/);assert.doesNotMatch(result,/2026-10-28|旧版生产发布|已完成|待发布/);
});

test('test and main merges for the same GitLab feature count as one and retain their dates',()=>{
  const project='ossv/d-ossv-serve',base='https://gitlab.example.test/'+project+'/-/merge_requests/';
  const primary={...mr,iid:445,url:base+'445',sourceBranch:'feat-cy-1120-order-media-channel',mergedAt:time('2026-11-21')};
  const uat={...primary,iid:444,url:base+'444',targetBranch:'uat',mergedAt:time('2026-11-20')};
  const entries=[
    entry('code','2026-11-20',{mergeRequests:[uat,primary]},{project}),
    entry('uat','2026-11-20',{mergeRequests:[uat],event:'merged'},{project}),
    entry('main','2026-11-21',{mergeRequests:[primary],event:'merged'},{project})
  ];
  const daily=(date)=>workSummary(entries.filter(entry=>entry.date===date),[],{context:entries}).items.map(item=>item.badge);
  assert.deepEqual(daily('2026-11-20'),['测试中']);
  assert.deepEqual(daily('2026-11-21'),['已发布']);
  const report=weekContent(entries,'2026-11-22','{{count}}\n{{summary}}\n发布\n{{releases}}').content;
  assert.match(report,/^1\n/);
  assert.match(report,/发布\n- \*\*新增支付方式\*\*（已发布）/);
  const savedWork={id:'saved',date:'2026-11-20',title:'手工整理的订单功能',description:'保留整理说明',members:['mr:'+uat.url]};
  const updated=workSummary(entries.slice(0,2),[savedWork],{context:entries}).items;
  assert.equal(updated[0].title,savedWork.title);
  assert.equal(updated[0].badge,'测试中');
});

test('main merges in nested projects of any group publish automatically',()=>{
  const day='2026-11-20';
  for(const project of ['ossv/backserver/d-ossv-invest','other/backserver/d-ossv-invest']){
    const url='https://gitlab.example.test/'+project+'/-/merge_requests/59';
    const ref={...mr,iid:59,url,sourceBranch:'feat-cy-1120-tt-website-usage',mergedAt:time(day,20)};
    const code=entry('merge',day,{mergeRequests:[ref],event:'merged'},{project});
    const item=workSummary([code]).items[0];assert.equal(item.badge,'已发布',project);assert.equal(item.completedAt,ref.mergedAt);
  }
});

test('environment-suffixed test merges roll into their own repository’s published work',()=>{
  const project='ossv/d-ossv-serve',base='https://gitlab.example.test/'+project+'/-/merge_requests/';
  const sourceBranch='feat-cy-1120-order-media-channel';
  const make=(iid,targetBranch,branch,date)=>({...mr,iid,url:base+iid,targetBranch,sourceBranch:branch,mergedAt:time(date)});
  const main=make(445,'main',sourceBranch,'2026-11-20');
  const testMr=make(440,'test',sourceBranch+'-test','2026-11-19');
  const uat=make(443,'uat',sourceBranch+'-uat','2026-11-20');
  const directUat=make(444,'uat',sourceBranch,'2026-11-20');
  const other=make(446,'uat','feat-cy-1120-user-media-channel-uat','2026-11-20');
  const otherProject={...uat,url:'https://gitlab.example.test/ossv/other/-/merge_requests/443'};
  const lateUat=make(447,'uat',sourceBranch+'-uat','2026-11-21');
  const fact=(mr,project)=>entry(String(mr.iid)+project,dateKey(mr.mergedAt),{mergeRequests:[mr],event:'merged'},{project});
  const prior=fact(testMr,project),subsequent=fact(lateUat,project);
  const current=[main,uat,directUat,other].map(mr=>fact(mr,project)).concat(fact(otherProject,'ossv/other'));
  const context=[prior,...current,subsequent];
  assert.deepEqual(workSummary([prior],[],{context}).items.map(item=>item.badge),['测试中']);
  const items=workSummary(current,[],{context}).items;
  const published=items.find(item=>item.mr?.iid===445);
  assert.equal(items.length,3);
  assert.equal(published.badge,'已发布');
  assert.equal(published.entryIds.length,3);
  assert.ok(published.memberKeys.includes('mr:'+uat.url));
  assert.deepEqual(items.filter(item=>item.badge==='测试中').map(item=>item.mr.url).sort(),[other.url,otherProject.url].sort());
  // main 发布后再回灌 test/uat 属于同一已发布事项，不再单独显示测试中。
  assert.deepEqual(workSummary([subsequent],[],{context}).items.map(item=>item.badge),['已发布']);
  assert.match(weekContent(context,'2026-11-22','{{count}}\n{{summary}}').content,/^3\n/);
});

test('previously confirmed groups retain their main branch identities after adding test MR aliases',()=>{
  const date='2026-11-20',project='ossv/d-ossv-serve',url='https://gitlab.example.test/'+project+'/-/merge_requests/';
  const order={...mr,iid:1,url:url+'1',sourceBranch:'feat-cy-1120-order-media-channel'};
  const orderTest={...order,iid:2,url:url+'2',sourceBranch:order.sourceBranch+'-uat',targetBranch:'uat'};
  const user={...order,iid:3,url:url+'3',sourceBranch:'feat-cy-1120-user-media-channel'};
  const entries=[order,orderTest,user].map(ref=>entry('code-'+ref.iid,date,{mergeRequests:[ref]},{project}));
  const groups=[
    {id:'orders',date,title:'统一订单媒体渠道字段',description:'',members:['mr:'+order.url]},
    {id:'users',date,title:'用户管理和游客管理支持媒体渠道筛选',description:'',members:['mr:'+user.url]}
  ];
  const {items}=workSummary(entries,groups);
  assert.equal(items.length,2);
  assert.deepEqual(workMatches(items,entries).items,[]);
});

test('a main merge next week never publishes the previous week or changes the prior daily report',()=>{
  const entries=[entry('previous','2026-10-23',{featureBranch:mr.sourceBranch}),entry('current','2026-10-26',{mergeRequests:[mr]})];
  const previous=weekContent(entries,'2026-10-23').content,current=weekContent(entries,'2026-10-28').content;
  assert.match(previous,/开发中/);assert.doesNotMatch(previous,/已发布|已完成|待发布/);assert.match(current,/已发布/);assert.equal((current.match(/新增支付方式/g)||[]).length,1);
  assert.match(dailyContent(entries,'2026-10-23'),/开发中/);
});

test('open MRs and unique feature branches group daily commits before a main merge',()=>{
  const opened={...mr,state:'opened'};delete opened.mergedAt;
  for(const meta of [{mergeRequests:[opened]},{featureBranch:'feat-cy-pay'}]){
    const entries=[entry('one','2026-10-26',meta),entry('two','2026-10-26',meta)],summary=workSummary(entries);
    assert.equal(summary.items.length,1);assert.equal(summary.items[0].badge,'开发中');assert.equal(summary.items[0].entryIds.length,2);
  }
});

test('a completed planner note cannot complete its linked feature before its main merge',()=>{
  const entries=[entry('code','2026-10-26',{mergeRequests:[mr]}),entry('planner','2026-10-26',{}, {source:'planner',title:'支付方式开发完成'})],members=['mr:'+mr.url,'source:code','source:planner'];
  const item=workSummary(entries,[{id:'group',date:'2026-10-26',title:'新增支付方式',description:'保留工作说明',members}]).items[0];assert.equal(item.badge,'开发中');assert.equal(item.description,'保留工作说明');
});

test('ambiguous branch reuse never joins separate MRs into one weekly feature',()=>{
  const second={...mr,iid:2,url:repo+'/-/merge_requests/2',title:'新增退款方式'};
  const entries=[entry('branch','2026-10-26',{featureBranch:mr.sourceBranch}),entry('one','2026-10-27',{mergeRequests:[mr]}),entry('two','2026-10-27',{mergeRequests:[second]})];
  const items=workSummary(entries,[],{context:entries,periodEnd:'2026-11-01'}).items;
  assert.equal(items.length,3);assert.equal(items.find(item=>item.kind==='branch').badge,'开发中');
});

test('a saved multi-MR work stays one weekly item across later progress without merging independent manual work',()=>{
  const second={...mr,iid:2,url:repo+'/-/merge_requests/2',title:'新增退款方式'};
  const entries=[entry('one','2026-10-26',{mergeRequests:[mr]}),entry('two','2026-10-26',{mergeRequests:[second]}),entry('later-one','2026-10-27',{mergeRequests:[mr]}),entry('later-two','2026-10-28',{mergeRequests:[second]}),entry('manual','2026-10-28',{}, {source:'manual',title:'独立日常工作',details:'保留人工说明'})];
  const groups=[{id:'combined',date:'2026-10-26',title:'支付方式调整',description:'保留合并说明',members:['mr:'+mr.url,'mr:'+second.url]}];
  const report=weekContent(entries,'2026-10-28','count={{count}}\n{{summary}}',groups).content;
  assert.match(report,/count=2/);assert.equal((report.match(/支付方式调整/g)||[]).length,1);assert.match(report,/已发布/);assert.doesNotMatch(report,/待发布/);assert.match(report,/保留合并说明/);assert.match(report,/独立日常工作/);assert.match(report,/保留人工说明/);
});

test('d-minitv-admin publishes on its actual target branch while other repositories still require main',()=>{
  for(const path of ['ossv/d-minitv-admin','ossv/d-ossv-operate','other/d-minitv-admin']){
    const reference={...mr,url:'https://gitlab.example.test/'+path+'/-/merge_requests/1',targetBranch:'v3.10.0'},code=entry('code','2026-10-27',{mergeRequests:[reference]},{project:path});
    assert.equal(workSummary([code]).items[0].badge,path==='ossv/d-minitv-admin'?'已发布':'开发中',path);
  }
});

test('legacy MRs with missing merge metadata stay pending verification even with a stored Jenkins release',()=>{
  const legacy={iid:mr.iid,title:mr.title,url:mr.url},entries=[entry('old','2026-10-28',{mrChecked:true,mergeRequests:[legacy]}),legacyRelease('2026-10-28',{mergeRequests:[legacy]})];
  const summary=workSummary(entries),item=summary.items[0];assert.equal(summary.items.length,1);assert.equal(item.badge,'待核对');assert.equal(item.completedAt,undefined);assert.deepEqual(item.releases,[]);assert.deepEqual(item.entryIds,['old']);
  assert.equal(workSummary([entries[0]]).items[0].badge,'待核对');
});

test('a feature badge follows its MR target branch and merge state on the report day',()=>{
  for(const [reference,badge] of [[{...mr,targetBranch:'test'},'测试中'],[{...mr,targetBranch:'uat'},'测试中'],[{...mr,state:'opened',mergedAt:undefined},'开发中'],[{...mr,mergedAt:time('2026-10-29')},'开发中'],[{...mr,mergedAt:time('2026-10-28')},'已发布']]){
    const entries=[entry('code','2026-10-28',{mergeRequests:[reference]})];assert.equal(workSummary(entries).items[0].badge,badge,JSON.stringify(reference));
  }
});

test('a feature branch merged to main stays published across repeated test merges before or after it',()=>{
  const project='ossv/d-overseas-admin',base='https://gitlab.example.test/'+project+'/-/merge_requests/',sourceBranch='feat-cy-1126-manual-drama-project';
  const make=(iid,targetBranch,date,hour)=>({...mr,iid,title:'短剧弹窗支持新增',url:base+iid,targetBranch,sourceBranch,mergedAt:time(date,hour)});
  const firstTest=make(15,'test','2026-11-27',14),secondTest=make(16,'test','2026-11-27',16),main=make(17,'main','2026-11-27',17),backfill=make(18,'test','2026-11-28',10);
  const entries=[entry('a','2026-11-27',{mergeRequests:[main,firstTest]},{project}),entry('b','2026-11-27',{mergeRequests:[main,secondTest]},{project}),entry('c','2026-11-27',{mergeRequests:[firstTest]},{project}),entry('d','2026-11-27',{mergeRequests:[secondTest]},{project}),entry('e','2026-11-28',{mergeRequests:[backfill]},{project})];
  const items=workSummary(entries,[],{context:entries,periodEnd:'2026-11-29'}).items;
  assert.equal(items.length,1);assert.equal(items[0].badge,'已发布');assert.equal(items[0].mr.iid,17);
  assert.deepEqual(workSummary(entries.slice(4),[],{context:entries}).items.map(item=>item.badge),['已发布']);
});

test('a test-only feature whose commit is later found on main counts as published from that time',()=>{
  const project='ossv/d-overseas-admin',testMr={...mr,iid:12,title:'同步短剧关联剧本与分发字段',url:'https://gitlab.example.test/'+project+'/-/merge_requests/12',sourceBranch:'feat-cy-1124-drama-project-picker',targetBranch:'test',mergedAt:time('2026-11-24',14)};
  const code=entry('code','2026-11-24',{sha:'d'.repeat(40),mergeRequests:[testMr],mainSeenAt:time('2026-11-28',12)},{project}),merged=entry('merged','2026-11-24',{mergeRequests:[testMr],event:'merged'},{project});
  const entries=[code,merged];
  assert.deepEqual(workSummary(entries,[],{context:entries,periodEnd:'2026-11-24'}).items.map(item=>item.badge),['测试中'],'发现进入 main 之前保持测试中');
  assert.deepEqual(workSummary(entries,[],{context:entries,periodEnd:'2026-11-29'}).items.map(item=>item.badge),['已发布']);
  assert.match(weekContent(entries,{start:'2026-11-23',end:'2026-11-29'},'{{summary}}').content,/同步短剧关联剧本与分发字段\*\*（已发布）/);
});

test('a test-only feature carried into main by a bulk MR is published at that MR’s merge time, not as a separate multi-MR commit',()=>{
  const project='ossv/d-overseas-admin',base='https://gitlab.example.test/'+project+'/-/merge_requests/';
  const testMr={...mr,iid:12,title:'同步短剧关联剧本与分发字段',url:base+12,sourceBranch:'feat-cy-1124-drama-project-picker',targetBranch:'test',mergedAt:time('2026-11-24',22)};
  const bulk={...mr,iid:13,title:'合并本地 main 全部待推送提交',url:base+13,sourceBranch:'submit/main-20261126-f28efcf',targetBranch:'main',mergedAt:time('2026-11-26',10)};
  // 同事把 main 回灌到自己分支的 MR 也会关联这个提交，不能影响归属。
  const backMerge={...mr,iid:14,title:'Main',url:base+14,sourceBranch:'main',targetBranch:'feat/zhouliuqi-1117-center-auth',mergedAt:time('2026-11-27',12)};
  const code=entry('code','2026-11-24',{sha:'d'.repeat(40),mergeRequests:[bulk,testMr,backMerge]},{project,title:'feat: 同步短剧关联剧本与分发字段'}),merged=entry('merged','2026-11-24',{mergeRequests:[testMr],event:'merged'},{project});
  const entries=[code,merged];
  const day=workSummary(entries,[],{context:entries,periodEnd:'2026-11-24'}).items;
  assert.deepEqual(day.map(item=>[item.title,item.badge,item.warnings]),[['同步短剧关联剧本与分发字段','测试中',[]]],'整批合并之前仍是测试中，且不再提示多个 MR');
  assert.deepEqual(workSummary(entries,[],{context:entries,periodEnd:'2026-11-25'}).items.map(item=>item.badge),['测试中']);
  const week=workSummary(entries,[],{context:entries,periodEnd:'2026-11-29'}).items;
  assert.deepEqual(week.map(item=>[item.badge,item.completedAt]),[['已发布',bulk.mergedAt]],'发布时间取整批 MR 的合并时间，而非采集时间');
});

test('main merges publish automatically in every repository group',()=>{
  for(const group of ['devops','business']){
    const url='https://gitlab.example.test/'+group+'/feishu-notifier/-/merge_requests/16',merged={...mr,iid:16,url,sourceBranch:'feat-cy-1127-tt-convert',mergedAt:time('2026-11-27')};
    const entries=[entry('code','2026-11-27',{mergeRequests:[merged]},{project:group+'/feishu-notifier'}),entry('merged','2026-11-27',{mergeRequests:[merged],event:'merged'},{project:group+'/feishu-notifier'})];
    assert.deepEqual(workSummary(entries,[],{context:entries}).items.map(item=>item.badge),['已发布'],group);
  }
});
