'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createWorkReports}=require('../src/app/work-reports.cjs');
const {defaultSettings,settingsInput}=require('../src/reports/model.cjs');
const {DEFAULT_AI_WEEK_TEMPLATE,aiWeekContent}=require('../src/reports/ai-week.cjs');
const period={start:'2026-11-02',end:'2026-11-08'};
const output=()=>DEFAULT_AI_WEEK_TEMPLATE.replaceAll('{{week_start}}',period.start).replaceAll('{{week_end}}',period.end)
  .replace('### 功能交付','### 功能交付\n\n- 完成支付校验，补齐超时处理。')
  .replace('### 迭代完善','### 迭代完善\n\n- 退款用例仍在完善。')
  .replace('## 本周工作思考','## 本周工作思考\n\n- 可以提前梳理超时边界。')
  .replace('## 需要支持的工作事项','## 需要支持的工作事项\n\n- 待补充。')
  .replace('## 下周工作计划','## 下周工作计划\n\n- 建议继续补齐退款回归。')
  .replace('## 来源记录','## 来源记录\n\n- 2026-11-02 日报');
function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'whale-ai-week-')),vault=path.join(dir,'vault');fs.mkdirSync(vault);
  const instances=[],calls=[];let configured=true,generate=async()=>output();
  const ai={snapshot:()=>({configured}),generate:async input=>{calls.push(input);return generate(input);}};
  const create=(options={})=>{const reports=createWorkReports({dataDir:dir,now:()=>Date.parse('2026-11-09T12:00:00+08:00'),readEnvironment:()=>({archiveDir:vault}),ai,...options});instances.push(reports);return reports;};
  t.after(()=>{instances.forEach(r=>r.close());fs.rmSync(dir,{recursive:true,force:true});});
  return {dir,vault,create,calls,setConfigured:value=>{configured=value;},setGenerate:value=>{generate=value;}};
}
async function base(reports){
  await reports.action('save-entry',{date:'2026-11-02',title:'完成支付校验',details:'补齐超时处理',status:'done'});
  await reports.action('save-entry',{date:'2026-11-03',title:'等待结算规则确认',status:'blocked'});
  await reports.action('save-entry',{date:'2026-11-09',title:'补齐退款回归',status:'planned'});
  await reports.action('save-entry',{date:'2026-11-04',title:'排除事项',included:false,status:'done'});
  return reports.action('generate-week',period);
}
test('explicit AI generation uses the saved base and configured template, preserving separate drafts across restart and archive',async t=>{
  const f=fixture(t),reports=f.create();await base(reports);
  await reports.action('settings',{autoWeekly:true});await reports.runScheduled();const basic=await reports.action('get-week',period);assert.equal(f.calls.length,0,'自动周报不调用 AI');
  const generated=await reports.action('generate-ai-week',period),input=JSON.parse(f.calls[0].prompt);
  assert.equal(input.baseReport,basic.content);assert.deepEqual(input.period,period);assert.deepEqual(input.dailyReports,['2026-11-02','2026-11-03']);
  assert.match(input.template,/# 2026-11-02至2026-11-08-周报/);assert.match(f.calls[0].system,/不虚构/);
  assert.equal(generated.content,basic.content);assert.equal(generated.aiStale,false);
  for(const heading of ['本周工作思考','下周工作计划'])assert.match(generated.aiDraft.content,new RegExp('## '+heading+'\\n\\n> 建议稿，待确认。'));
  const edited=await reports.action('save-week',{...period,variant:'ai',content:generated.aiDraft.content+'\n本人确认后的补充。'});
  assert.equal(edited.aiDraft.edited,true);assert.equal(edited.content,basic.content);
  await assert.rejects(reports.action('generate-ai-week',period),/手工编辑/);assert.equal(f.calls.length,1);
  const archivedBase=await reports.action('archive-week',period),archivedAi=await reports.action('archive-week',{...period,variant:'ai'});
  assert.notEqual(archivedBase.path,archivedAi.path);assert.equal(path.dirname(archivedAi.path),fs.realpathSync(path.join(f.vault,'周报','AI')));
  assert.match(fs.readFileSync(archivedAi.path,'utf8'),/本人确认后的补充/);assert.doesNotMatch(fs.readFileSync(archivedBase.path,'utf8'),/本人确认后的补充/);
  const history=await reports.action('list-weeks'),aiDraft=history.items.find(item=>item.source==='draft'&&item.variant==='ai');assert.ok(aiDraft);
  assert.equal((await reports.action('read-week',{id:aiDraft.id})).content,edited.aiDraft.content);
  assert.equal(history.items.filter(item=>item.source==='obsidian').length,2);
  reports.close();const restarted=f.create();assert.deepEqual(await restarted.action('get-week',period),edited);
  const refreshed=await restarted.action('generate-ai-week',{...period,force:true});assert.equal(refreshed.aiDraft.edited,false);assert.equal(refreshed.content,basic.content);
});
test('missing base or AI configuration fails without requests; legacy settings receive the AI template',async t=>{
  const f=fixture(t),reports=f.create();await assert.rejects(reports.action('generate-ai-week',period),/先生成/);
  await base(reports);f.setConfigured(false);await assert.rejects(reports.action('generate-ai-week',period),/AI 功能/);assert.equal(f.calls.length,0);
  reports.close();const file=path.join(f.dir,'work-reports.json'),saved=JSON.parse(fs.readFileSync(file,'utf8'));delete saved.settings.aiWeeklyTemplate;fs.writeFileSync(file,JSON.stringify(saved));
  const before=fs.readFileSync(file,'utf8'),restarted=f.create();assert.equal(restarted.snapshot().settings.aiWeeklyTemplate,DEFAULT_AI_WEEK_TEMPLATE.trim());assert.equal(fs.readFileSync(file,'utf8'),before,'只读旧配置不重写原文件');
  assert.throws(()=>settingsInput({aiWeeklyTemplate:'## 下周工作计划'}),/本周工作思考/);
  assert.throws(()=>settingsInput({aiWeeklyTemplate:DEFAULT_AI_WEEK_TEMPLATE+'{{summary}}'}),/占位符/);
  assert.ok(defaultSettings().aiWeeklyTemplate.includes('### 迭代完善'));
});
test('AI input treats inferred release badges as unverified while preserving explicit progress and saved drafts',async t=>{
  const f=fixture(t),reports=f.create();
  const content='# 本期工作\n\n- **覆盖分发后独立迁移 V3 单集权益**（待发布）\n- **新增端原生剧目管理与失败重试接口**（待发布）\n- **新增首单标记**（已完成）\n- **完善退款校验**（开发中）\n- 人工确认：导出接口已完成开发，尚未发布。\n- 结算规则仍待确认。';
  await reports.action('save-week',{...period,content});
  const generated=await reports.action('generate-ai-week',period),input=JSON.parse(f.calls[0].prompt);
  assert.doesNotMatch(input.baseReport,/（待发布）/);
  for(const title of ['覆盖分发后独立迁移 V3 单集权益','新增端原生剧目管理与失败重试接口'])assert.ok(input.baseReport.includes('**'+title+'**（发布情况未核实）'));
  for(const fact of ['新增首单标记**（已完成）','完善退款校验**（开发中）','人工确认：导出接口已完成开发，尚未发布。','结算规则仍待确认。'])assert.ok(input.baseReport.includes(fact));
  assert.equal(generated.content,content);assert.equal(generated.edited,true);
  assert.equal((await reports.action('get-week',period)).content,content,'只澄清 AI 输入中的推断标签，不改写基础稿');
});
test('removing either draft version deletes the period drafts and waits for in-flight AI requests',async t=>{
  for(const variant of ['base','ai']){
    const f=fixture(t),reports=f.create();await base(reports);await reports.action('generate-ai-week',period);
    const id=(await reports.action('list-weeks')).items.find(item=>item.source==='draft'&&(item.variant==='ai')===(variant==='ai')).id;
    let resolve;f.setGenerate(()=>new Promise(done=>{resolve=done;}));const pending=reports.action('generate-ai-week',period);
    await assert.rejects(reports.action('remove-week',{id}),/正在整理/);resolve(output());await pending;
    await reports.action('remove-week',{id});const empty=await reports.action('get-week',period);
    assert.equal(empty.content,'');assert.equal(empty.aiDraft,undefined);assert.equal((await reports.action('list-weeks')).items.filter(item=>item.source==='draft').length,0);
  }
});
test('failed or malformed AI replies preserve both saved versions',async t=>{
  const f=fixture(t),reports=f.create();await base(reports);const original=await reports.action('generate-ai-week',period);
  for(const answer of [null,'','# 标题\n## 不匹配的栏目','```markdown\n'+output().replace('## 本周工作思考','### 本周工作思考')+'\n```',output()+'<!-- deepsleep:weekly:test -->']){
    f.setGenerate(async()=>answer);await assert.rejects(reports.action('generate-ai-week',period),/AI|模板/);assert.deepEqual(await reports.action('get-week',period),original);
  }
  f.setGenerate(async()=>output());fs.mkdirSync(path.join(f.dir,'work-reports.json.tmp'));await assert.rejects(reports.action('generate-ai-week',period),/保存失败/);assert.deepEqual(await reports.action('get-week',period),original);fs.rmdirSync(path.join(f.dir,'work-reports.json.tmp'));
  f.setGenerate(async()=>{throw Error('模型连接失败');});await assert.rejects(reports.action('generate-ai-week',period),/连接失败/);assert.deepEqual(await reports.action('get-week',period),original);
});
test('AI report formatting rejects status labels, bold titles and nested lists without overwriting a saved draft',async t=>{
  const f=fixture(t),reports=f.create();await base(reports);const saved=await reports.action('generate-ai-week',period);
  const ledger=()=>fs.readFileSync(path.join(f.dir,'work-reports.json'),'utf8'),before=ledger();
  for(const item of ['- **支付校验**：补齐超时处理。','- __支付校验__：补齐超时处理。','- 完成支付校验（已完成）。','- 完成支付校验 (已发布)。','- 完成支付校验\n  - 补齐超时处理。','- 完成支付校验\n\t- 补齐超时处理。','1. 完成支付校验\n   1. 补齐超时处理。']){
    f.setGenerate(async()=>output().replace('- 完成支付校验，补齐超时处理。',item));
    await assert.rejects(reports.action('generate-ai-week',period),/周报.*格式|单层列表|状态标签/);
    assert.deepEqual(await reports.action('get-week',period),saved);assert.equal(ledger(),before);
  }
  f.setGenerate(async()=>output()+'\n## 额外栏目\n- 不应追加栏目。');
  await assert.rejects(reports.action('generate-ai-week',period),/模板/);assert.equal(ledger(),before);
});
test('AI report lists are numbered from 1 within each section',()=>{
  const value=output().replace('- 完成支付校验，补齐超时处理。','- 完成支付校验，补齐超时处理。\n\n* 新增退款查询接口。\n3) 新增首单标记。\n9、新增导出入口。')
    .replace('- 退款用例仍在完善。','1. 退款用例仍在完善。\n- 修复导出超时。');
  const content=aiWeekContent(value,DEFAULT_AI_WEEK_TEMPLATE);
  assert.match(content,/### 功能交付\n\n1\. 完成支付校验，补齐超时处理。\n\n2\. 新增退款查询接口。\n3\. 新增首单标记。\n4\. 新增导出入口。/);
  assert.match(content,/### 迭代完善\n\n1\. 退款用例仍在完善。\n2\. 修复导出超时。/);
  assert.match(content,/> 建议稿，待确认。\n1\. 可以提前梳理超时边界。/,'引用提示后重新从 1 编号');
  assert.doesNotMatch(content,/^[-*+] /m);assert.equal(aiWeekContent(content,DEFAULT_AI_WEEK_TEMPLATE),content,'重复归一化编号不变');
});
test('plain weekly prose keeps actual progress, business parentheses and literal HTML',()=>{
  const value=output().replace('- 完成支付校验，补齐超时处理。','- 新增订单首单标记（V3），支持首单展示、筛选及本币统计。')
    .replace('- 退款用例仍在完善。','- 完善退款重试接口，已完成开发，仍待发布。\n- 修复解析字段 order_id 为空的情况，保留 <img src=x> 原始说明。');
  const content=aiWeekContent(value,DEFAULT_AI_WEEK_TEMPLATE);
  assert.match(content,/首单标记（V3）/);assert.match(content,/已完成开发，仍待发布/);assert.match(content,/order_id/);assert.match(content,/<img src=x>/);
});
test('drafts created before the prose rules are marked stale on read without changing saved content',async t=>{
  const f=fixture(t),reports=f.create();await reports.action('settings',{});await base(reports);const generated=await reports.action('generate-ai-week',period);
  await reports.action('save-week',{...period,variant:'ai',content:generated.aiDraft.content+'\n本人核对的内容。'});reports.close();
  const file=path.join(f.dir,'work-reports.json'),saved=JSON.parse(fs.readFileSync(file,'utf8'));
  saved.weeks['2026-11-02'].aiDraft.templateHash=require('node:crypto').createHash('sha256').update(saved.settings.aiWeeklyTemplate).digest('hex');
  fs.writeFileSync(file,JSON.stringify(saved));const before=fs.readFileSync(file,'utf8'),restarted=f.create(),old=await restarted.action('get-week',period);
  assert.equal(old.aiStale,true);assert.equal(old.aiDraft.edited,true);assert.match(old.aiDraft.content,/本人核对/);assert.equal(fs.readFileSync(file,'utf8'),before);
  await assert.rejects(restarted.action('generate-ai-week',period),/手工编辑/);
  assert.equal((await restarted.action('generate-ai-week',{...period,force:true})).aiStale,false);
});
test('changes to the base or template mark the AI draft stale without discarding it',async t=>{
  const f=fixture(t),reports=f.create();await base(reports);const old=await reports.action('generate-ai-week',period);
  const edited=await reports.action('save-week',{...period,content:old.content+'\n补充验证结果。'});assert.equal(edited.aiStale,true);assert.deepEqual(edited.aiDraft,old.aiDraft);
  const regenerated=await reports.action('generate-ai-week',period);assert.equal(regenerated.aiStale,false);
  await reports.action('settings',{aiWeeklyTemplate:DEFAULT_AI_WEEK_TEMPLATE+'\n请保留具体结果。'});assert.equal((await reports.action('get-week',period)).aiStale,true);
  const basic=await reports.action('generate-week',{...period,force:true});assert.deepEqual(basic.aiDraft,regenerated.aiDraft);assert.equal(basic.aiStale,true);
});
test('an in-flight request cannot overwrite a changed base, template or AI draft, and duplicate requests are rejected',async t=>{
  for(const change of ['base','template','ai']){
    const f=fixture(t),reports=f.create();await base(reports);await reports.action('generate-ai-week',period);
    let resolve;f.setGenerate(()=>new Promise(done=>{resolve=done;}));const pending=reports.action('generate-ai-week',period);
    await assert.rejects(reports.action('generate-ai-week',period),/正在整理/);
    if(change==='template')await reports.action('settings',{aiWeeklyTemplate:DEFAULT_AI_WEEK_TEMPLATE+'\n新要求。'});
    else await reports.action('save-week',{...period,variant:change==='ai'?'ai':'base',content:'# 人工修改，必须保留。'});
    const saved=await reports.action('get-week',period);resolve(output());await assert.rejects(pending,/已变化/);assert.deepEqual(await reports.action('get-week',period),saved);
  }
});
test('closing or disabling reports aborts AI and never saves a late reply',async t=>{
  for(const mode of ['close','disable']){
    const f=fixture(t),reports=f.create();await base(reports);let resolve;f.setGenerate(()=>new Promise(done=>{resolve=done;}));
    const pending=reports.action('generate-ai-week',period),input=f.calls.at(-1),before=fs.readFileSync(path.join(f.dir,'work-reports.json'),'utf8');
    if(mode==='close')reports.close();else reports.setModuleEnabled(false);
    assert.equal(input.signal.aborted,true);resolve(output());await assert.rejects(pending,/取消/);assert.equal(fs.readFileSync(path.join(f.dir,'work-reports.json'),'utf8'),before);
  }
});
test('AI normalization accepts a Markdown fence and keeps review labels and HTML literal',()=>{
  const content=aiWeekContent('```markdown\n'+output()+'\n```',DEFAULT_AI_WEEK_TEMPLATE);
  assert.doesNotMatch(content,/```/);assert.equal((content.match(/> 建议稿，待确认。/g)||[]).length,2);
  assert.equal(aiWeekContent(content,DEFAULT_AI_WEEK_TEMPLATE),content,'重复归一化不添加重复提示');
});

test('weekly generation uses the shared service with either saved API protocol and never writes its key into report data',async t=>{
  const {createAiService}=require('../src/ai/service.cjs');
  for(const protocol of ['chat','responses']){
    const f=fixture(t),calls=[],connection={baseUrl:'https://ai.example.test/v1',apiKey:'fixture-ai-secret',model:'fixture-model',protocol,reasoningEffort:'high'};
    const ai=createAiService({store:{load:()=>connection},fetchImpl:async(url,options)=>{calls.push({url,options});return Response.json(protocol==='chat'?{choices:[{finish_reason:'stop',message:{role:'assistant',content:output()}}]}:{status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:output()}]}]});}});t.after(()=>ai.close());
    const reports=f.create({ai});await base(reports);const result=await reports.action('generate-ai-week',period);assert.ok(result.aiDraft.content.includes('本周工作思考'));
    assert.equal(calls.length,1);assert.equal(calls[0].url,connection.baseUrl+(protocol==='chat'?'/chat/completions':'/responses'));assert.equal(calls[0].options.headers.Authorization,'Bearer '+connection.apiKey);
    const body=JSON.parse(calls[0].options.body);assert.equal(body.model,connection.model);assert.equal(body.store,false);
    const input=JSON.parse(protocol==='chat'?body.messages[1].content:body.input);assert.match(input.baseReport,/完成支付校验/);
    assert.equal(protocol==='chat'?body.reasoning_effort:body.reasoning.effort,'high');assert.doesNotMatch(fs.readFileSync(path.join(f.dir,'work-reports.json'),'utf8'),/fixture-ai-secret/);
  }
});
test('oversized requests and invalid version selectors fail before requesting AI or changing saved reports',async t=>{
  const f=fixture(t),reports=f.create();await reports.action('save-week',{...period,content:'# '+ '工作'.repeat(60000)});
  const before=fs.readFileSync(path.join(f.dir,'work-reports.json'),'utf8');await assert.rejects(reports.action('generate-ai-week',period),/长度限制/);assert.equal(f.calls.length,0);
  for(const action of ['save-week','archive-week'])await assert.rejects(reports.action(action,{...period,variant:'other',content:'不可覆盖'}),/请选择/);
  assert.equal(fs.readFileSync(path.join(f.dir,'work-reports.json'),'utf8'),before);
  const lastHeading='# 周报\n\n## 本周工作思考\n思考内容\n\n## 下周工作计划';assert.equal((aiWeekContent(lastHeading,lastHeading).match(/> 建议稿，待确认。/g)||[]).length,2);
});

test('history revision previews an AI rewrite by direction and replaces the AI draft only on confirmation',async t=>{
  const f=fixture(t),reports=f.create();await base(reports);const original=await reports.action('generate-ai-week',period);
  const items=(await reports.action('list-weeks')).items,id=items.find(item=>item.variant==='ai').id,baseId=items.find(item=>item.source==='draft'&&!item.variant).id;
  const file=path.join(f.dir,'work-reports.json'),ledger=()=>fs.readFileSync(file,'utf8'),before=ledger();
  // 改进方向留空：按当前规则从基础周报重新生成，不带旧稿和改进方向，同样只供查看。
  const fresh=await reports.action('revise-ai-week',{id,direction:'  '}),freshInput=f.calls.at(-1),freshPrompt=JSON.parse(freshInput.prompt);
  assert.ok(fresh.content);assert.equal(freshPrompt.revision,undefined);assert.equal(freshPrompt.currentDraft,undefined);assert.doesNotMatch(freshInput.system,/改进方向/);assert.equal(ledger(),before);
  await assert.rejects(reports.action('revise-ai-week',{id,direction:'长'.repeat(2001)}),/2000/);
  await assert.rejects(reports.action('revise-ai-week',{id:baseId,direction:'更精简'}),/AI 周报草稿/);
  const revised=output().replace('- 完成支付校验，补齐超时处理。','- 完成支付校验，补齐超时与重试处理。');f.setGenerate(async()=>revised);
  const preview=await reports.action('revise-ai-week',{id,direction:'功能交付写得更具体'});
  const input=f.calls.at(-1),prompt=JSON.parse(input.prompt);
  assert.equal(prompt.revision,'功能交付写得更具体');assert.equal(prompt.currentDraft,original.aiDraft.content);assert.match(input.system,/改进方向/);
  assert.match(preview.content,/1\. 完成支付校验，补齐超时与重试处理。/);assert.equal(ledger(),before,'生成结果只供查看，不写入草稿');
  await assert.rejects(reports.action('replace-ai-week',{id,revision:'other'}),/已失效/);
  const replaced=await reports.action('replace-ai-week',{id,revision:preview.revision});assert.equal(replaced.id,id);
  const week=await reports.action('get-week',period);assert.equal(week.aiDraft.content,preview.content);assert.equal(week.aiDraft.edited,false);assert.equal(week.aiStale,false);assert.equal(week.content,original.content,'基础周报保持不变');
  await assert.rejects(reports.action('replace-ai-week',{id,revision:preview.revision}),/已失效/,'同一结果只能替换一次');
  const next=await reports.action('revise-ai-week',{id,direction:'再精简'});
  await reports.action('save-week',{...period,variant:'ai',content:week.aiDraft.content+'\n本人补充。'});
  await assert.rejects(reports.action('replace-ai-week',{id,revision:next.revision}),/已变化/,'AI 稿在生成后被修改时不覆盖');
  assert.match((await reports.action('get-week',period)).aiDraft.content,/本人补充/);
});

test('suggestion items drop the repeated 建议稿 prefix because each section already carries one notice',()=>{
  const {aiWeekContent}=require('../src/reports/ai-week.cjs'),template='# 周报\n\n## 本周工作思考\n\n## 下周工作计划\n';
  const content=aiWeekContent('# 周报\n\n## 本周工作思考\n\n1. 建议稿，待确认：补充回归用例。\n\n## 下周工作计划\n\n1. 建议稿,待确认: 继续测试。\n',template);
  assert.equal((content.match(/建议稿/g)||[]).length,2);assert.match(content,/1\. 补充回归用例。/);assert.match(content,/1\. 继续测试。/);
});
