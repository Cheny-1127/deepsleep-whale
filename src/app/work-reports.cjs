'use strict';
const zone=require('../shared/time-zone.cjs');
const fs=require('node:fs'),path=require('node:path'),{randomUUID,createHash}=require('node:crypto');
const {text,dateKey,requireDate,addDays,weekRange,reportRange,reportKey,defaultSettings,settingsInput,entryInput,workGroupsInput,workMatchTitlesInput,dismissedMatchesInput,active,weekContent,dailyContent}=require('../reports/model.cjs');
const {archiveReport}=require('../reports/archive.cjs');
const {archivedWeeks}=require('../reports/week-history.cjs');
const {aiWeekRequest,aiWeekContent,aiWeekTemplateHash}=require('../reports/ai-week.cjs');
const {readReportEnvironment}=require('../reports/environment.cjs');
const {workSummary,eventTime}=require('../reports/work-summary.cjs');
const {needsMrRefresh}=require('../reports/work-lifecycle.cjs');
const {authorFilter,isMergeCommit}=require('../reports/commit-authorship.cjs');
const {workMatches}=require('../reports/work-matches.cjs');
const {collectGit}=require('../reports/git.cjs');
const {gitlabUrl,createGitlabClient,collectGitlab}=require('../reports/gitlab.cjs');
const clone=value=>structuredClone(value),fingerprint=value=>createHash('sha256').update(value).digest('hex');

function createWorkReports({dataDir,now=()=>Date.now(),getTasks=()=>[],readEnvironment=readReportEnvironment,gitCollector=collectGit,gitlabCollector=collectGitlab,gitlabStore,
  onChange=()=>{},clock={setTimeout,clearTimeout},fetchImpl=fetch,gitlabFetchImpl=fetchImpl,ai}={}) {
  const file=path.join(dataDir,'work-reports.json');let initial={},error='',writeError='',closed=false,enabled=true,started=false,timer,dailyTimer,dailyFlight=null,flight=null,collectingDate=null,controller,generation=0;
  try{initial=readEnvironment();}catch{error='工作报告环境配置无法读取，请检查项目 .env';}
  let state={version:1,revision:0,settings:defaultSettings(initial.archiveDir||''),entries:[],workGroups:[],workMatchTitles:[],dismissedMatches:[],weeks:{},sources:[],collectedDays:{},collectionScopeVersion:2,archives:{},dirtyDates:[],dateEdits:{},archiveConflicts:[]};
  let corrupt=false;
  let gitlabConnecting=false;const gitlabRequests=new Set(),preparations=new Map();
  let aiController=null;
  try{
    if(fs.statSync(file).size>32*1024*1024)throw Error();
    const saved=JSON.parse(fs.readFileSync(file,'utf8'));
    if(saved.version!==1||!Array.isArray(saved.entries)||saved.entries.length>20000||!saved.weeks||typeof saved.weeks!=='object'||Array.isArray(saved.weeks)||!Array.isArray(saved.sources)||!saved.archives||typeof saved.archives!=='object'||!Array.isArray(saved.dirtyDates))throw Error();
    if(!Number.isSafeInteger(saved.revision)||saved.revision<0||Array.isArray(saved.archives)||saved.sources.some(source=>!source||typeof source.key!=='string'||typeof source.project!=='string'||typeof source.error!=='string'||!Number.isFinite(source.checkedAt)))throw Error();
    saved.settings=settingsInput(saved.settings);saved.workGroups=workGroupsInput(saved.workGroups);saved.workMatchTitles=workMatchTitlesInput(saved.workMatchTitles);saved.dismissedMatches=dismissedMatchesInput(saved.dismissedMatches);const ids=new Set(),keys=new Set();
    saved.entries=saved.entries.map(entry=>{
      if(typeof entry.id!=='string'||!entry.id||ids.has(entry.id)||typeof entry.sourceKey!=='string'||!entry.sourceKey||keys.has(entry.sourceKey)||!['manual','planner','git','gitlab','jenkins'].includes(entry.source))throw Error();
      ids.add(entry.id);keys.add(entry.sourceKey);
      return {...entryInput(entry),id:entry.id,source:entry.source,sourceKey:entry.sourceKey,sourceMeta:entry.sourceMeta&&typeof entry.sourceMeta==='object'?entry.sourceMeta:{},
        createdAt:entry.createdAt,updatedAt:entry.updatedAt,edited:entry.edited===true,removed:entry.removed===true,sourceActive:entry.sourceActive!==false};
    });
    for(const [key,week] of Object.entries(saved.weeks)){
      const range=key.includes('..')?reportRange(week):weekRange(requireDate(key));
      if(reportKey(range)!==key||typeof week.content!=='string'||week.content.length>200000)throw Error();
      if(week.aiDraft&&(typeof week.aiDraft.content!=='string'||week.aiDraft.content.length>200000||typeof week.aiDraft.baseHash!=='string'||typeof week.aiDraft.templateHash!=='string'))throw Error();
      Object.assign(week,range);
    }
    const legacyCollection=saved.collectedDays===undefined;if(legacyCollection)saved.collectedDays={};
    if(!saved.collectedDays||typeof saved.collectedDays!=='object'||Array.isArray(saved.collectedDays))throw Error();
    for(const [date,scope] of Object.entries(saved.collectedDays)){requireDate(date);if(typeof scope!=='string'||!/^[a-f0-9]{64}$/.test(scope))throw Error();}
    saved.dirtyDates.forEach(requireDate);
    if(saved.dateEdits===undefined)saved.dateEdits={};
    if(!saved.dateEdits||typeof saved.dateEdits!=='object'||Array.isArray(saved.dateEdits))throw Error();
    for(const [date,at] of Object.entries(saved.dateEdits)){requireDate(date);if(!Number.isFinite(at))throw Error();}
    // 待确认的覆盖只是提示，格式不对时丢弃，下次自动归档会重新发现。
    saved.archiveConflicts=(Array.isArray(saved.archiveConflicts)?saved.archiveConflicts:[]).filter(item=>item&&/^[a-f0-9]{64}$/.test(item.id)&&['daily','weekly'].includes(item.kind)&&typeof item.key==='string'&&['base','ai'].includes(item.variant)&&/^[a-f0-9]{64}$/.test(item.source)&&Number.isFinite(item.detectedAt)).map(({id,kind,key,variant,source,detectedAt,foreign})=>({id,kind,key,variant,source,detectedAt,foreign:foreign===true}));
    state={...state,...saved};
    // 停用 Jenkins 后采集范围指纹不再包含 Jenkins 任务；旧格式的已采集记录按当前范围沿用一次，避免已采集日期全部变成未采集。
    if(saved.collectionScopeVersion!==2){const scope=collectionScope(state.settings);for(const date of Object.keys(state.collectedDays))state.collectedDays[date]=scope;state.collectionScopeVersion=2;}
    // 旧版仅保留最近一次采集结果，有完整成功范围时沿用，不能凭已有工作条数判断已采集。
    const sourceKeys=[...state.settings.repositories.map(s=>'git:'+s.path),...state.settings.gitlabProjects.map(s=>'gitlab:'+s.host+':'+s.projectId)];
    if(legacyCollection&&sourceKeys.length&&state.sources.length===sourceKeys.length&&sourceKeys.every(key=>state.sources.some(s=>s.key===key&&!s.error)))rememberCollectedDays(state,Math.max(...state.sources.map(s=>s.since)),Math.min(...state.sources.map(s=>s.until)));
  }catch(failure){if(failure.code!=='ENOENT'){corrupt=true;error='工作报告数据无法读取，已保留原文件并停止写入，请恢复备份后重启。';}}
  function save(next){
    if(corrupt)throw Error(error);if(closed)throw Error('工作报告已退出');
    if(next.entries.length>20000)throw Error('工作记录已达 20000 条，请先归档并整理历史记录');
    next.revision=state.revision+1;
    const serialized=JSON.stringify(next);
    if(Buffer.byteLength(serialized)>32*1024*1024)throw Error('工作报告数据超过 32 MiB，未保存本次修改');
    try{fs.writeFileSync(file+'.tmp',serialized,{mode:0o600});fs.renameSync(file+'.tmp',file);}
    catch{writeError='工作报告保存失败，已保留上次有效记录，请检查磁盘后重试。';throw Error(writeError);}
    state=next;writeError='';onChange();
  }
  // 用户在本应用中的操作记录修改时间，与 Obsidian 文件的修改时间比较，决定归档冲突时以哪份为准；自动采集和后台核对不算用户修改。
  function mark(next,dates,byUser){
    dates=dates.filter(Boolean);next.dirtyDates=[...new Set([...next.dirtyDates,...dates])];
    if(byUser){next.dateEdits={...next.dateEdits};for(const date of dates)next.dateEdits[date]=now();}
  }
  function dirty(next,...dates){mark(next,dates,true);}
  function autoDirty(next,...dates){mark(next,dates,false);}
  function collectionScope(settings=state.settings){return fingerprint(JSON.stringify([settings.repositories,settings.gitlabProjects,settings.gitlabAuthorMode,settings.gitlabAuthors,settings.gitlabAuthorNames,settings.syncPlanner]));}
  function collected(date){return state.collectedDays[date]===collectionScope();}
  function rememberCollectedDays(next,since,until){
    if(!Number.isFinite(since)||!Number.isFinite(until)||until<since||until-since>90*86400000)return;
    const scope=collectionScope(next.settings),first=zone.dayStart(dateKey(since));
    for(let start=first;start+86400000-1<=until;start+=86400000)if(start>=since)next.collectedDays[dateKey(start)]=scope;
  }
  function dayWork(date,next=state){return workSummary(next.entries.filter(entry=>entry.date===date),next.workGroups,{context:next.entries});}
  function rememberSeparateWorks(next,date,members,id){
    const restored=dayWork(date,next).items.filter(item=>item.memberKeys.some(key=>members.includes(key)));
    if(restored.length<2)return;
    const decision={date,id:fingerprint('unmerge:'+date+':'+id),members:restored.map(item=>item.memberKeys)};
    next.dismissedMatches=dismissedMatchesInput([...next.dismissedMatches.filter(item=>item.id!==decision.id),decision]);
  }
  function summary(){return {revision:state.revision,busy:Boolean(flight||preparations.size),error:writeError||error,archiveConflicts:clone(state.archiveConflicts)};}
  function gitlabStatus(){try{const connection=gitlabStore?.load();return {connected:Boolean(connection),url:connection?.url||'',username:connection?.username||'',authors:connection?.authors||'',error:''};}catch(failure){return {connected:false,error:failure.message};}}
  async function gitlabRequest(work){
    const requestController=new AbortController(),epoch=generation;gitlabRequests.add(requestController);
    try{const result=await work(requestController.signal);if(closed||!enabled||epoch!==generation)throw Error('GitLab 操作已取消');return result;}
    finally{gitlabRequests.delete(requestController);}
  }
  function snapshot({date=dateKey(now())}={}){
    requireDate(date);
    const entries=state.entries.filter(e=>e.date===date&&e.source!=='jenkins'),work=dayWork(date),dismissed=state.dismissedMatches.filter(item=>item.date===date);
    const matches=workMatches(work.items,entries,dismissed),titles=new Map(state.workMatchTitles.filter(item=>item.date===date).map(item=>[item.id,item.title]));
    return {...summary(),date,collected:collected(date),gitlab:gitlabStatus(),settings:clone(state.settings),entries:clone(entries.filter(e=>!e.removed&&e.source!=='jenkins').sort((a,b)=>eventTime(a)-eventTime(b)||a.sourceKey.localeCompare(b.sourceKey))),work,workMatches:{...matches,items:matches.items.map(item=>titles.has(item.id)?{...item,title:titles.get(item.id)}:item),dismissedCount:dismissed.length},
      sources:clone(state.sources.filter(source=>!source.key.startsWith('jenkins:'))),needsMrRefresh:entries.some(needsMrRefresh),weeks:Object.keys(state.weeks).sort().reverse().slice(0,104),total:state.entries.filter(e=>!e.removed&&e.source!=='jenkins').length,
      archiveReady:Boolean(state.settings.archiveDir&&fs.existsSync(state.settings.archiveDir)),templateTokens:['week_start','week_end','summary','releases','blockers','next_week','details','count']};
  }
  function ingest(next,items,automatic=false){const touch=automatic?autoDirty:dirty;
    for(const item of items){
      const fields=entryInput(item),old=next.entries.find(e=>e.sourceKey===item.sourceKey);
      // 同一事实只占一条记录；人工修改、排除或删除的结果不被下一次采集恢复。
      if(old){if(old.removed)continue;const metadata=item.sourceMeta?{...item.sourceMeta,...(!item.sourceMeta.mrChecked&&!item.sourceMeta.featureBranch&&old.sourceMeta.featureBranch?{featureBranch:old.sourceMeta.featureBranch}:{})}:old.sourceMeta;
        const updated={...old,...(old.edited?{}:fields),included:old.included,sourceActive:item.sourceActive!==false,sourceMeta:metadata};
        if(JSON.stringify(updated)!==JSON.stringify(old)){touch(next,old.date,updated.date);Object.assign(old,updated,{updatedAt:now()});}}
      else{next.entries.push({...fields,id:randomUUID(),source:item.source,sourceKey:item.sourceKey,sourceMeta:item.sourceMeta||{},sourceActive:item.sourceActive!==false,removed:false,edited:false,createdAt:now(),updatedAt:now()});touch(next,fields.date);}
    }
  }
  function retireGitlabMerges(next,source,options,items,automatic=false){
    // 仅在成功重采集的项目和时间窗内停用旧合并噪声，保留原记录及其他日期。
    const prefix=`gitlab:${gitlabUrl(source.host)}:${source.projectId}:`,keys=new Set(items.map(item=>item.sourceKey)),matches=authorFilter(options).matches;
    const scoped=next.entries.filter(entry=>entry.source==='gitlab'&&entry.sourceKey.startsWith(prefix)&&!entry.removed&&entry.sourceActive!==false),owned=new Set();
    for(const entry of scoped)if(entry.included!==false&&entry.sourceMeta.sha&&!isMergeCommit(entry)&&matches({author_name:entry.sourceMeta.author,author_email:entry.sourceMeta.email}))for(const mr of entry.sourceMeta.mergeRequests||[])owned.add(mr.url);
    for(const entry of scoped){
      const meta=entry.sourceMeta;
      if(keys.has(entry.sourceKey)||!Number.isFinite(meta.committedAt)||meta.committedAt<options.since||meta.committedAt>options.until)continue;
      if(!isMergeCommit(entry)&&(meta.event!=='merged'||(meta.mergeRequests||[]).some(mr=>owned.has(mr.url))))continue;
      entry.sourceActive=false;entry.updatedAt=now();(automatic?autoDirty:dirty)(next,entry.date);
    }
  }
  function syncPlanner(date){
    if(closed||!enabled||!state.settings.syncPlanner||corrupt)return false;
    try{
      const next=clone(state),tasks=getTasks();
      for(const task of tasks){
        const key='planner:'+task.id,old=next.entries.find(e=>e.sourceKey===key),completed=task.category!=='personal'&&Number.isFinite(task.completedAt);
        if(date&&(completed?dateKey(task.completedAt):old?.date)!==date)continue;
        if(completed){
          const completedDate=dateKey(task.completedAt);
          // 明确更正实际完成日期时，人工整理过的工作也随之换日，保留其标题、说明和排除状态。
          if(old&&!old.removed&&old.edited&&old.sourceMeta.completedAt!==task.completedAt&&old.date!==completedDate){dirty(next,old.date,completedDate);old.date=completedDate;old.updatedAt=now();}
          ingest(next,[{title:task.title,project:old?.project||'日程工作',details:task.notes,date:completedDate,status:'done',evidence:'日程备忘 · '+task.title,source:'planner',sourceKey:key,sourceMeta:{taskId:task.id,completedAt:task.completedAt}}]);
        }
        else if(old&&old.sourceActive!==false){old.sourceActive=false;old.updatedAt=now();dirty(next,old.date);}
      }
      // 删除日程并不抹掉已经发生的工作事实；明确撤销完成或改为个人分类才停用来源。
      if(JSON.stringify(next.entries)!==JSON.stringify(state.entries))save(next);return true;
    }catch(failure){writeError=failure.message;onChange();return false;}
  }
  function schedule(){clock.clearTimeout(timer);if(started&&!closed&&enabled){timer=clock.setTimeout(()=>void runScheduled(),state.settings.intervalMinutes*60000);timer?.unref?.();}}
  function scheduleDaily(){
    clock.clearTimeout(dailyTimer);if(!started||closed||!enabled)return;
    const current=now(),today=dateKey(current),noon=zone.zonedTime(today,720);
    const due=current>=noon&&!collected(addDays(today,-1));
    const delay=current<noon?noon-current:due?Math.min(state.settings.intervalMinutes,15)*60000:zone.zonedTime(addDays(today,1),720)-current;
    dailyTimer=clock.setTimeout(()=>void runDailyCollection(),delay);dailyTimer?.unref?.();
  }
  function collect(date,{automatic=false}={}){
    // 同日期请求可复用采集；切换日期不能借用另一日期请求的结果。
    if(flight)return !date||date===collectingDate?flight:Promise.reject(Error('正在采集其他时间范围，请等待完成后再更新当天'));if(closed||!enabled)return Promise.reject(Error('工作报告已关闭，请先开启'));if(corrupt)return Promise.reject(Error(error));
    if(preparations.size)return Promise.allSettled([...preparations.values()]).then(()=>collect(date));
    if(gitlabConnecting)return Promise.reject(Error('正在连接 GitLab，请稍后采集'));
    const currentTime=now();if(date&&date>dateKey(currentTime))return Promise.reject(Error('未来日期尚无采集数据，请选择今天或之前的日期'));
    const settings=clone(state.settings),epoch=generation;controller=new AbortController();const signal=controller.signal;
    // 手动更新按选中日在业务时区的日界划分，自动采集才使用配置的回溯窗口。
    const until=date?Math.min(currentTime,zone.dayEnd(date)):currentTime,since=date?zone.dayStart(date):until-settings.lookbackDays*86400000;
    collectingDate=date||null;
    flight=Promise.resolve().then(async()=>{
      const plannerReady=!settings.syncPlanner||syncPlanner(date);const results=[];let environment;
      try{environment=readEnvironment();error='';}catch{environment={};error='工作报告环境配置无法读取，请检查项目 .env';}
      for(const [kind,sources,collector] of [['git',settings.repositories,gitCollector],['gitlab',settings.gitlabProjects,gitlabCollector]])for(const source of sources){
        if(signal.aborted||closed||epoch!==generation)return;
        const key=kind+':'+(source.path||source.host+':'+source.projectId);
        try{const options={since,until,signal,environment,fetchImpl};if(kind==='gitlab'){options.authors=settings.gitlabAuthors;options.authorMode=settings.gitlabAuthorMode;options.authorNames=settings.gitlabAuthorNames;}if(kind==='gitlab'){options.connection=gitlabStore?.load();options.trackedEntries=clone(state.entries.filter(entry=>!date||!Number.isFinite(entry.sourceMeta.committedAt)||entry.sourceMeta.committedAt<=until));options.fetchImpl=gitlabFetchImpl;options.now=now;}
          let entries=await collector(source,options);
          if(signal.aborted||closed||epoch!==generation)return;
          if(!Array.isArray(entries)||entries.length>2000)throw Error('采集返回的记录过多，请缩小回溯范围');
          // GitLab 可返回用于跟踪 MR 的历史提交；手动更新只落盘选中日期的来源。
          if(date)entries=entries.filter(entry=>entry.date===date);
          // 采集期间允许编辑已有工作；每次落盘都合并最新状态，不使用过期快照覆盖编辑。
          const next=clone(state);
          ingest(next,entries,automatic);if(kind==='gitlab')retireGitlabMerges(next,source,options,entries,automatic);save(next);results.push({key,project:source.project,date:date||'',since,until,checkedAt:now(),count:entries.length,error:''});
        }catch(failure){if(signal.aborted||closed||epoch!==generation)return;results.push({key,project:source.project,date:date||'',since,until,checkedAt:now(),count:0,error:failure.reportSafe?failure.message:'采集失败，请检查来源配置、权限或回溯范围后重试。'});}
      }
      if(!signal.aborted&&!closed&&epoch===generation){const next=clone(state);next.sources=results;if(plannerReady&&!error&&results.every(result=>!result.error))rememberCollectedDays(next,since,until);save(next);}
    }).finally(()=>{flight=null;collectingDate=null;controller=null;onChange();}).then(()=>snapshot(date?{date}:{}));onChange();return flight;
  }
  function prepareDay(date){
    if(preparations.has(date))return preparations.get(date);
    if(flight)return flight.then(()=>prepareDay(date));
    const legacy=state.entries.filter(e=>e.date===date&&needsMrRefresh(e));
    if(!legacy.length)return Promise.resolve(snapshot({date}));
    const fail=message=>Object.assign(Error(message),{reportSafe:true});
    if(legacy.length>200)return Promise.reject(fail('当天待关联的历史提交超过 200 条，请分批核对'));
    if(gitlabConnecting)return Promise.reject(fail('正在连接 GitLab，请稍后重试关联'));
    const settings=clone(state.settings),epoch=generation;
    const pending=Promise.resolve().then(()=>gitlabRequest(async signal=>{
      if(closed||!enabled||epoch!==generation)throw fail('历史提交关联已取消');
      const connection=gitlabStore?.load();if(!connection)throw fail('请先连接 GitLab，以核对历史提交关联');
      const groups=new Map();
      for(const entry of legacy){
        const source=settings.gitlabProjects.find(s=>s.projectId===entry.sourceMeta.projectId&&s.project===entry.project&&gitlabUrl(s.host)===gitlabUrl(connection.url));
        if(!source)throw fail('历史提交所属 GitLab 仓库未选中，请先核对项目配置');
        if(!groups.has(source.projectId))groups.set(source.projectId,{source,entries:[]});groups.get(source.projectId).entries.push(entry);
      }
      const metadata=new Map();
      for(const {source,entries} of groups.values()){
        if(signal.aborted||closed||!enabled||epoch!==generation)throw fail('历史提交关联已取消');
        const items=await gitlabCollector(source,{since:zone.dayStart(date),until:zone.dayEnd(date),signal,connection,authors:settings.gitlabAuthors,authorMode:settings.gitlabAuthorMode,authorNames:settings.gitlabAuthorNames,fetchImpl:gitlabFetchImpl,now});
        if(!Array.isArray(items)||items.length>2000)throw fail('历史提交核对返回的数据不完整');
        for(const old of entries){
          const fresh=items.find(item=>item.sourceKey===old.sourceKey&&item.sourceMeta?.sha===old.sourceMeta.sha&&item.sourceMeta.mrChecked===true);
          if(!fresh)throw fail('部分历史提交未在当前账号筛选中找到，请核对作者或仓库配置');
          metadata.set(old.id,{mergeRequests:fresh.sourceMeta.mergeRequests||[],mrChecked:true,mrLifecycleChecked:true,parentShas:fresh.sourceMeta.parentShas||[],...(fresh.sourceMeta.repositoryUrl?{repositoryUrl:fresh.sourceMeta.repositoryUrl}:{}),...(fresh.sourceMeta.featureBranch?{featureBranch:fresh.sourceMeta.featureBranch}:{}),...(fresh.sourceMeta.mrAssociation?{mrAssociation:fresh.sourceMeta.mrAssociation}:{}),...(Number.isFinite(fresh.sourceMeta.mainSeenAt)?{mainSeenAt:fresh.sourceMeta.mainSeenAt}:{})});
        }
      }
      if(signal.aborted||closed||!enabled||epoch!==generation)throw fail('历史提交关联已取消');
      // 只给当前仍存在的同一来源补充元数据，保留采集期间的正文、日期、纳入开关及删除操作。
      const next=clone(state);let changed=false;
      for(const original of legacy){
        const entry=next.entries.find(e=>e.id===original.id&&e.sourceKey===original.sourceKey&&!e.removed&&e.sourceMeta.sha===original.sourceMeta.sha);
        if(!entry||!needsMrRefresh(entry))continue;
        delete entry.sourceMeta.featureBranch;delete entry.sourceMeta.mainSeenAt;
        Object.assign(entry.sourceMeta,metadata.get(original.id));autoDirty(next,entry.date);changed=true;
      }
      if(changed)save(next);return snapshot({date});
    })).catch(failure=>{if(failure.reportSafe)throw failure;throw fail('历史 MR 关联未完成，请检查 GitLab 连接后重试');})
      .finally(()=>{preparations.delete(date);onChange();}).then(()=>snapshot({date}));
    preparations.set(date,pending);onChange();return pending;
  }
  function reportFor(period){const range=reportRange(period),week=state.weeks[reportKey(range)]||{...range,content:'',edited:false};return clone({...week,aiStale:Boolean(week.aiDraft&&(week.aiDraft.baseHash!==fingerprint(week.content)||week.aiDraft.templateHash!==aiWeekTemplateHash(state.settings.aiWeeklyTemplate)))});}
  function weekHistory(){
    const archived=archivedWeeks({root:state.settings.archiveDir,weeklyDir:state.settings.weeklyDir});
    const drafts=Object.entries(state.weeks).filter(([,week])=>week.content.trim()).map(([key,week])=>({id:'draft:'+key,source:'draft',start:week.start,end:week.end,title:week.content.match(/^#\s+(.+)$/m)?.[1]?.slice(0,200)||'周报草稿',content:week.content}));
    for(const [key,week] of Object.entries(state.weeks))if(week.aiDraft?.content.trim())drafts.push({id:'ai-draft:'+key,source:'draft',variant:'ai',start:week.start,end:week.end,title:week.aiDraft.content.match(/^#\s+(.+)$/m)?.[1]?.slice(0,200)||'AI 周报草稿',content:week.aiDraft.content});
    return {...archived,items:[...drafts,...archived.items].sort((a,b)=>b.end.localeCompare(a.end)||b.start.localeCompare(a.start)||a.id.localeCompare(b.id))};
  }
  function requestedPeriod(value){
    if(value.start!==undefined||value.end!==undefined)return reportRange(value);
    const end=requireDate(value.date);
    if(value.continuous!==true)return weekRange(end);
    if(end>dateKey(now()))throw Error('未来日期尚无采集数据，请选择今天或之前的日期');
    // 同一截止日重开已保存草稿，不能因为它已保存而把自己的起点往后推。
    const existing=Object.values(state.weeks).filter(week=>week.end===end&&week.content.trim()).sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0)||a.start.localeCompare(b.start))[0];
    if(existing)return reportRange(existing);
    const history=weekHistory();if(history.note||history.limited)throw Error('无法完整读取历史周报，未确定上次采集截止日；请检查 Obsidian 报告目录后重试');
    const previous=history.items.find(week=>week.end<end);
    const first=state.entries.filter(e=>active(e)&&e.date<=end).map(e=>e.date).sort()[0];
    return {start:previous?addDays(previous.end,1):first||end,end};
  }
  function generateWeek(date,{force=false,automatic=false}={}){
    const generated=weekContent(state.entries,date,state.settings.weeklyTemplate,state.workGroups),key=reportKey(generated),old=state.weeks[key];
    if(old?.edited&&!force){if(automatic)return clone(old);throw Error('周报已手动编辑，重新生成前请确认覆盖草稿');}
    if(generated.content.length>200000)throw Error('生成的周报超过 200000 字，请精简模板或排除不需要的工作记录');
    if(old&&old.content===generated.content)return reportFor(generated);
    const next=clone(state);next.weeks[key]={...generated,...(old?.aiDraft?{aiDraft:old.aiDraft}:{}),edited:false,generatedAt:now(),updatedAt:now(),...(automatic?(old?.userUpdatedAt?{userUpdatedAt:old.userUpdatedAt}:{}):{userUpdatedAt:now()})};save(next);return reportFor(generated);
  }
  async function generateAiWeek(period,{force=false}={}){
    const range=reportRange(period),key=reportKey(range),base=state.weeks[key];
    if(!base?.content.trim())throw Error('请先生成或保存基础周报，再用 AI 整理');
    if(!ai?.snapshot().configured)throw Error('请先打开“AI 功能 → 配置”保存模型连接');
    if(aiController)throw Error('AI 正在整理周报，请等待当前请求完成');
    if(base.aiDraft?.edited&&!force)throw Error('AI 周报已手工编辑，重新整理前请确认覆盖');
    if(corrupt||closed||!enabled)throw Error('工作报告当前不可写，未请求 AI');
    const template=state.settings.aiWeeklyTemplate,baseHash=fingerprint(base.content),templateHash=aiWeekTemplateHash(template),previous=fingerprint(JSON.stringify(base.aiDraft||null)),epoch=generation;
    const days=[...new Set(state.entries.filter(e=>active(e)&&e.date>=range.start&&e.date<=range.end).map(e=>e.date))].sort();
    const input=aiWeekRequest({...range,content:base.content,template,days});
    const requestController=new AbortController();aiController=requestController;
    try{
      const content=aiWeekContent(await ai.generate({...input,signal:requestController.signal}),JSON.parse(input.prompt).template);
      if(closed||!enabled||epoch!==generation||requestController.signal.aborted)throw Error('AI 周报整理已取消，已有草稿已保留');
      const current=state.weeks[key];
      if(!current||fingerprint(current.content)!==baseHash||aiWeekTemplateHash(state.settings.aiWeeklyTemplate)!==templateHash||fingerprint(JSON.stringify(current.aiDraft||null))!==previous)throw Error('基础周报、模板或 AI 草稿已变化，本次结果未覆盖，请重新整理');
      const next=clone(state);next.weeks[key].aiDraft={content,edited:false,generatedAt:now(),updatedAt:now(),baseHash,templateHash};save(next);return reportFor(range);
    }finally{if(aiController===requestController)aiController=null;}
  }
  // 历史中按改进方向重新生成：结果只暂存在内存供查看，确认替换时再校验基础稿、模板和 AI 稿均未变化。
  let revision=null;
  async function reviseAiWeek(value){
    const match=typeof value.id==='string'&&value.id.length<=100?value.id.match(/^ai-draft:(.+)$/):null;
    const key=match&&Object.hasOwn(state.weeks,match[1])?match[1]:null,base=key?state.weeks[key]:null;
    if(!base?.aiDraft?.content.trim())throw Error('只能重新生成应用保存的 AI 周报草稿，请刷新列表后重试');
    const direction=typeof value.direction==='string'?value.direction.trim():'';
    // 改进方向选填：留空时按当前规则从基础周报重新生成，不参照旧稿。
    if(direction.length>2000)throw Error('改进方向不能超过 2000 字');
    if(!base.content.trim())throw Error('这份 AI 周报缺少基础周报，无法重新生成');
    if(!ai?.snapshot().configured)throw Error('请先打开“AI 功能 → 配置”保存模型连接');
    if(aiController)throw Error('AI 正在整理周报，请等待当前请求完成');
    const range=reportRange(base),template=state.settings.aiWeeklyTemplate,baseHash=fingerprint(base.content),templateHash=aiWeekTemplateHash(template),previous=fingerprint(JSON.stringify(base.aiDraft)),epoch=generation;
    const days=[...new Set(state.entries.filter(e=>active(e)&&e.date>=range.start&&e.date<=range.end).map(e=>e.date))].sort();
    const input=aiWeekRequest({...range,content:base.content,template,days,...(direction?{currentDraft:base.aiDraft.content,direction}:{})});
    const requestController=new AbortController();aiController=requestController;
    try{
      const content=aiWeekContent(await ai.generate({...input,signal:requestController.signal}),JSON.parse(input.prompt).template);
      if(closed||!enabled||epoch!==generation||requestController.signal.aborted)throw Error('重新生成已取消，原 AI 周报未改动');
      revision={id:randomUUID(),key,content,previous,baseHash,templateHash};
      return {revision:revision.id,...range,content};
    }finally{if(aiController===requestController)aiController=null;}
  }
  function replaceAiWeek(value){
    const pending=revision;
    if(!pending||value.revision!==pending.id||value.id!=='ai-draft:'+pending.key)throw Error('重新生成的结果已失效，请重新生成');
    const current=state.weeks[pending.key];
    if(!current?.aiDraft||fingerprint(current.content)!==pending.baseHash||aiWeekTemplateHash(state.settings.aiWeeklyTemplate)!==pending.templateHash||fingerprint(JSON.stringify(current.aiDraft))!==pending.previous)throw Error('基础周报、模板或 AI 周报已变化，本次结果未替换，请重新生成');
    if(aiController)throw Error('AI 正在整理周报，请等待完成后再替换');
    const next=clone(state);next.weeks[pending.key].aiDraft={content:pending.content,edited:false,generatedAt:now(),updatedAt:now(),baseHash:pending.baseHash,templateHash:pending.templateHash};save(next);revision=null;
    return {id:'ai-draft:'+pending.key,...reportRange(current)};
  }
  function backupStamp(){
    const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:zone.timeZone(),hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'}).formatToParts(new Date(now())).map(part=>[part.type,part.value]));
    return `${parts.year}${parts.month}${parts.day}-${parts.hour}${parts.minute}${parts.second}`;
  }
  function archive(kind,date,variant='base',{automatic=false,confirmed=false,keepObsidian=false}={}){
    const settings=state.settings,weekly=kind==='weekly',range=weekly?reportRange(date):null,key=weekly?reportKey(range):requireDate(date);
    const content=weekly?(variant==='ai'?state.weeks[key]?.aiDraft?.content:state.weeks[key]?.content):dailyContent(state.entries,key,state.workGroups);if(!content)throw Error('请先生成或保存当前版本的周报');
    const filename=weekly&&key.includes('..')?`${range.start}至${range.end}-周报.md`:key+'.md';
    const relative=path.join(weekly?settings.weeklyDir:settings.dailyDir,...(weekly&&variant==='ai'?['AI']:[]),filename);
    const archiveKey=fingerprint(JSON.stringify([settings.archiveDir,relative])),record=state.archives[archiveKey],source=fingerprint(content.trim());
    const pending=state.archiveConflicts.find(item=>item.id===archiveKey);
    const withoutConflict=next=>{next.archiveConflicts=next.archiveConflicts.filter(item=>item.id!==archiveKey);};
    const settle=result=>{const next=clone(state);next.archives[archiveKey]={hash:result.hash,at:now(),source,...(result.kept?{kept:true}:{})};if(!weekly)next.dirtyDates=next.dirtyDates.filter(day=>day!==key);withoutConflict(next);save(next);};
    if(automatic){
      // 已提示过、等待确认的同一版本不重复处理；本应用内容自上次归档（或采用 Obsidian 版本）后没变化，也没有新的修改需要写入。
      if(pending?.source===source){if(!weekly&&state.dirtyDates.includes(key)){const next=clone(state);next.dirtyDates=next.dirtyDates.filter(day=>day!==key);save(next);}return {path:'',conflict:true};}
      if(record?.source===source){if(!weekly&&state.dirtyDates.includes(key))settle({hash:record.hash,kept:record.kept});return {path:'',unchanged:true};}
    }
    // 同一份报告只保留一份，以最后修改的为准；需要覆盖 Obsidian 中的修改时先交给用户确认，确认后原文件先备份。
    // 自动归档比较本应用中的用户修改时间与 Obsidian 文件修改时间：Obsidian 更晚直接保留，本应用更晚等待确认。
    const editedAt=weekly?(variant==='ai'?state.weeks[key]?.aiDraft?.updatedAt:state.weeks[key]?.userUpdatedAt):state.dateEdits[key];
    const resolveConflict=({modifiedAt})=>keepObsidian?'keep':confirmed?'overwrite':!automatic||Number.isFinite(editedAt)&&editedAt>modifiedAt?'ask':'keep';
    // 采用过的 Obsidian 内容不能当作本应用写入的版本静默覆盖，仍需按修改时间裁决。
    const result=archiveReport({root:settings.archiveDir,relative,id:`${weekly?'weekly':'daily'}:${key}`,content,previousHash:record?.kept?undefined:record?.hash,resolveConflict,backupStamp:backupStamp()});
    if(result.conflict){
      if(!automatic)return {path:result.path,conflict:true,foreign:result.foreign};
      const next=clone(state);withoutConflict(next);next.archiveConflicts.push({id:archiveKey,kind,key,variant,source,detectedAt:now(),foreign:result.foreign});
      if(!weekly)next.dirtyDates=next.dirtyDates.filter(day=>day!==key);save(next);
      return {path:result.path,conflict:true};
    }
    settle(result);return {path:result.path,...(result.kept?{kept:true}:{}),...(result.backupPath?{backupPath:result.backupPath}:{})};
  }
  function resolveArchiveConflict(value){
    const item=state.archiveConflicts.find(entry=>entry.id===value?.id);if(!item)throw Error('这份报告已处理，请刷新后查看');
    if(!['overwrite','keep'].includes(value.choice))throw Error('请选择覆盖或保留 Obsidian 内容');
    // 设置或内容变化后路径可能不同，旧提示不再对应当前文件时直接移除。
    const [start,end]=item.key.split('..'),period=item.kind==='weekly'&&end?{start,end}:item.key;
    const result=archive(item.kind,period,item.variant,value.choice==='keep'?{keepObsidian:true}:{confirmed:true});
    if(state.archiveConflicts.some(entry=>entry.id===item.id)){const next=clone(state);next.archiveConflicts=next.archiveConflicts.filter(entry=>entry.id!==item.id);save(next);}
    return result;
  }
  let scheduled=null;
  function runDailyCollection(){
    if(dailyFlight)return dailyFlight;if(closed||!enabled)return Promise.resolve();
    const epoch=generation;
    dailyFlight=Promise.resolve().then(async()=>{
      // 等待正在进行的手动或周期采集后再判断，避免重复或与另一日期冲突。
      if(flight)await flight;
      if(closed||!enabled||epoch!==generation)return;
      const current=now(),today=dateKey(current),yesterday=addDays(today,-1);
      if(current>=zone.zonedTime(today,720)&&!collected(yesterday))await collect(yesterday,{automatic:true});
    }).catch(failure=>{if(closed||!enabled||epoch!==generation)return;error=/保存失败/.test(failure.message)?failure.message:'日报自动补采集未完成，请检查工作报告配置后重试。';onChange();})
      .finally(()=>{dailyFlight=null;scheduleDaily();});return dailyFlight;
  }
  function runScheduled(){
    if(scheduled)return scheduled;if(closed||!enabled)return Promise.resolve();
    const epoch=generation;
    scheduled=Promise.resolve().then(async()=>{
      if(closed||!enabled||epoch!==generation)return;
      if(state.settings.autoCollect)await collect(undefined,{automatic:true});else syncPlanner();
      if(closed||!enabled||epoch!==generation)return;
      await runDailyCollection();
      if(closed||!enabled||epoch!==generation)return;
      const lastWeek=weekRange(addDays(dateKey(now()),-7)).start;
      // 撤销最后一条工作后也要更新已有自动周报，避免旧成果残留；人工草稿仍受保护。
      if(state.settings.autoWeekly&&(state.weeks[lastWeek]||state.entries.some(e=>active(e)&&e.date>=lastWeek&&e.date<=addDays(lastWeek,6))))generateWeek(lastWeek,{automatic:true});
      if(state.settings.autoArchive){
        for(const date of [...state.dirtyDates].slice(0,30)){if(closed||!enabled)return;archive('daily',date,'base',{automatic:true});}
        if(state.settings.autoWeekly&&state.weeks[lastWeek])archive('weekly',lastWeek,'base',{automatic:true});
      }
    }).catch(failure=>{if(closed||!enabled||epoch!==generation)return;error=failure.reportSafe||/目录|归档|覆盖|手动修改|保存失败/.test(failure.message)?failure.message:'自动整理未完成，请检查工作报告配置后重试。';onChange();})
      .finally(()=>{scheduled=null;schedule();scheduleDaily();});return scheduled;
  }
  async function action(name,value={}){
    if(name==='snapshot')return snapshot(value);if(name==='get-week')return reportFor(requestedPeriod(value));
    if(name==='list-weeks'){const history=weekHistory();return {...history,items:history.items.map(({content,...item})=>item)};}
    if(name==='read-week'){
      if(typeof value.id!=='string'||value.id.length>100)throw Error('请选择有效的历史周报');
      const item=weekHistory().items.find(item=>item.id===value.id);if(!item)throw Error('这份历史周报已不存在，请刷新列表后重试');return item;
    }
    if(closed||!enabled)throw Error('工作报告已关闭，请先开启');if(corrupt)throw Error(error);
    if(name==='gitlab-connect'){
      if(flight||scheduled||gitlabConnecting||preparations.size)throw Error('正在采集或连接，请稍后连接 GitLab');
      if(!gitlabStore)throw Error('GitLab 安全存储尚未初始化');gitlabConnecting=true;
      try{return await gitlabRequest(async signal=>{
        const url=gitlabUrl(value.url);let token=value.token;
        if(token===undefined||(typeof token==='string'&&!token.trim())){
          const saved=gitlabStore.load();
          if(saved&&gitlabUrl(saved.url)!==url)throw Error('GitLab 实例地址已变化，请填写新地址对应的 Token');
          token=saved?.token;
        }
        const client=createGitlabClient({url,token,fetchImpl:gitlabFetchImpl,signal}),user=await client.currentUser();
        await client.groups();
        if(signal.aborted)throw Error('GitLab 操作已取消');
        gitlabStore.save({url,token,...user});return {connected:true,url,...user};
      });}finally{gitlabConnecting=false;}
    }
    if(name==='gitlab-groups'||name==='gitlab-projects')return gitlabRequest(async signal=>{
      const connection=gitlabStore?.load();if(!connection)throw Error('请先连接 GitLab');
      const client=createGitlabClient({...connection,fetchImpl:gitlabFetchImpl,signal});return name==='gitlab-groups'?client.groups(value):client.projects(value);
    });
    if(name==='dismiss-work-match'||name==='accept-work-match'||name==='restore-work-matches'||name==='save-work-match-title'){
      const date=requireDate(value.date),next=clone(state);
      if(name==='restore-work-matches'){next.dismissedMatches=next.dismissedMatches.filter(item=>item.date!==date);save(next);return snapshot({date});}
      const current=snapshot({date}),match=current.workMatches.items.find(item=>item.id===value.id);
      if(!match)throw Error('关联提醒已变化，请刷新后重新确认');
      if(name==='save-work-match-title'){
        // 待确认组标题与合并关系分开保存，修改标题不代表接受关联。
        next.workMatchTitles=workMatchTitlesInput([...next.workMatchTitles.filter(item=>item.date!==date||item.id!==match.id),{date,id:match.id,title:value.title}]);save(next);return snapshot({date});
      }
      if(name==='accept-work-match')return action('merge-work',{date,keys:match.keys,title:match.title,description:match.description});
      next.dismissedMatches=dismissedMatchesInput([...next.dismissedMatches,{date,id:match.id,members:match.keys.map(key=>current.work.items.find(item=>item.key===key).memberKeys)}]);save(next);return snapshot({date});
    }
    function mergeWorks(next,date,keys,title,description){
      if(!Array.isArray(keys)||keys.length<2||keys.length>50||keys.some(key=>typeof key!=='string')||new Set(keys).size!==keys.length)throw Error('请至少选择两项不同工作，最多合并 50 项');
      const current=dayWork(date).items,selected=keys.map(key=>current.find(item=>item.key===key));
      if(selected.some(item=>!item))throw Error('事项已变化，请关闭窗口刷新后重新选择');
      if(selected.some(item=>item.status!=='done'))throw Error('工作计划或待解决事项不能直接合并为已完成工作');
      const members=[...new Set(selected.flatMap(item=>item.memberKeys))],existing=new Set(selected.map(item=>item.groupId).filter(Boolean));
      const group={id:[...existing][0]||randomUUID(),date,title,description,members};
      next.workGroups=workGroupsInput([...next.workGroups.filter(group=>!existing.has(group.id)),group]);dirty(next,date);
    }
    if(name==='merge-work'){
      const date=requireDate(value.date),next=clone(state);mergeWorks(next,date,value.keys,value.title,value.description);save(next);return snapshot({date});
    }
    // 待确认组里单独拿出一项：记住它与组内其余事项不是同一件，其余事项仍保持待确认；可同时并入其他组或工作。
    if(name==='split-work-match'||name==='move-work-match'){
      const date=requireDate(value.date),current=snapshot({date}),match=current.workMatches.items.find(item=>item.id===value.id);
      if(!match||typeof value.key!=='string'||!match.keys.includes(value.key))throw Error('关联提醒已变化，请刷新后重新操作');
      const find=key=>current.work.items.find(item=>item.key===key),item=find(value.key),others=match.keys.filter(key=>key!==value.key).map(find);
      if(!item||others.some(other=>!other))throw Error('事项已变化，请刷新后重新操作');
      const next=clone(state),decision={date,id:fingerprint('split:'+date+':'+match.id+':'+value.key),members:[item.memberKeys,[...new Set(others.flatMap(other=>other.memberKeys))]]};
      next.dismissedMatches=dismissedMatchesInput([...next.dismissedMatches.filter(entry=>entry.date!==date||entry.id!==decision.id),decision]);
      if(name==='move-work-match'){
        const target=value.target||{};let keys,base;
        if(target.type==='match'){base=current.workMatches.items.find(other=>other.id===target.id);if(!base||base.id===match.id||base.keys.includes(value.key))throw Error('目标关联组已变化，请刷新后重新选择');keys=[...base.keys,value.key];}
        else if(target.type==='work'){base=find(target.key);if(!base||match.keys.includes(base.key))throw Error('目标工作已变化，请刷新后重新选择');keys=[base.key,value.key];}
        else throw Error('请选择要关联的工作');
        mergeWorks(next,date,keys,base.title,base.description);
      }
      save(next);return snapshot({date});
    }
    if(name==='save-work'||name==='unmerge-work'){
      const date=requireDate(value.date),next=clone(state);
      if(name==='unmerge-work'&&!value.id&&typeof value.key==='string'){
        const item=dayWork(date).items.find(item=>item.key===value.key);
        if(!item?.legacyLinkIds?.length)throw Error('合并事项不存在，请刷新后重试');
        for(const entry of next.entries)if(item.legacyLinkIds.includes(entry.id))entry.relatedMr='';
        rememberSeparateWorks(next,date,item.memberKeys,item.key);
        dirty(next,date);save(next);return snapshot({date});
      }
      let group=next.workGroups.find(group=>group.id===value.id&&group.date===date);
      // 未分组的自动事项也通过独立覆盖层保存修改，保留采集事实并接住后续同 MR 来源。
      if(name==='save-work'&&!value.id&&typeof value.key==='string'){
        const item=dayWork(date).items.find(item=>item.key===value.key);
        if(!item||item.groupId||item.conflictingGroups?.length)throw Error('事项已变化，请关闭窗口刷新后重新选择');
        if(item.status!=='done')throw Error('请在原始工作记录中修改计划或待解决事项');
        group={id:randomUUID(),date,title:value.title,description:value.description,members:[...item.memberKeys],editOnly:true};next.workGroups.push(group);
      }
      if(!group)throw Error('合并事项不存在，请刷新后重试');
      if(name==='unmerge-work'){
        next.workGroups=next.workGroups.filter(item=>item.id!==group.id);
        rememberSeparateWorks(next,date,group.members,group.id);
      }
      else{group.title=value.title;group.description=value.description;next.workGroups=workGroupsInput(next.workGroups);}
      dirty(next,date);save(next);return snapshot({date});
    }
    if(name==='save-entry'){
      const fields=entryInput(value),next=clone(state),old=value.id?next.entries.find(e=>e.id===value.id&&!e.removed):null;
      if(value.id&&!old)throw Error('工作记录不存在');
      if(old){dirty(next,old.date,fields.date);Object.assign(old,fields,{edited:true,updatedAt:now()});}
      else{const id=randomUUID();next.entries.push({...fields,id,source:'manual',sourceKey:'manual:'+id,sourceMeta:{},sourceActive:true,removed:false,edited:true,createdAt:now(),updatedAt:now()});dirty(next,fields.date);}
      save(next);return snapshot({date:fields.date});
    }
    if(name==='set-entry-included'){
      if(typeof value.included!=='boolean')throw Error('请选择是否纳入报告');
      const next=clone(state),entry=next.entries.find(e=>e.id===value.id&&!e.removed);if(!entry)throw Error('工作记录不存在');
      entry.included=value.included;entry.updatedAt=now();dirty(next,entry.date);save(next);return snapshot({date:entry.date});
    }
    if(name==='remove-work'){
      const date=requireDate(value.date),items=dayWork(date).items,item=items.find(item=>item.key===value.key);
      if(!item)throw Error('事项已变化，请刷新后重新操作');
      const ids=new Set(item.entryIds);
      if(items.some(other=>other.key!==item.key&&other.entryIds.some(id=>ids.has(id))))throw Error('这项工作与其他工作共用来源，请先在来源记录中核对');
      const next=clone(state);for(const entry of next.entries)if(ids.has(entry.id))entry.removed=true;
      dirty(next,date);save(next);return snapshot({date});
    }
    if(name==='remove-entry'){
      const next=clone(state),entry=next.entries.find(e=>e.id===value.id);if(!entry)throw Error('工作记录不存在');entry.removed=true;dirty(next,entry.date);save(next);return snapshot({date:entry.date});
    }
    if(name==='settings'){
      if(flight||scheduled||dailyFlight||gitlabConnecting||preparations.size)throw Error('正在采集、连接或归档，请稍后保存配置');
      const next=clone(state);next.settings=settingsInput(value,state.settings);save(next);error='';syncPlanner();schedule();scheduleDaily();return snapshot();
    }
    if(name==='collect')return collect(requireDate(value.date??dateKey(now())));
    if(name==='prepare-day')return prepareDay(requireDate(value.date));
    if(name==='sync-planner'){syncPlanner();return snapshot();}
    if(name==='preview-day')return {date:requireDate(value.date),content:dailyContent(state.entries,value.date,state.workGroups)};
    if(name==='generate-week')return generateWeek(requestedPeriod(value),{force:value.force===true});
    if(name==='generate-ai-week')return generateAiWeek(requestedPeriod(value),{force:value.force===true});
    if(name==='revise-ai-week')return reviseAiWeek(value);
    if(name==='replace-ai-week')return replaceAiWeek(value);
    if(name==='remove-week'){
      const match=typeof value.id==='string'&&value.id.length<=100?value.id.match(/^(draft|ai-draft):(.+)$/):null;
      if(!match)throw Error('只能删除应用周报草稿，Obsidian 文件请在笔记库中管理');
      const [,kind,key]=match,week=Object.hasOwn(state.weeks,key)?state.weeks[key]:null;
      if(!week||!(kind==='ai-draft'?week.aiDraft?.content:week.content)?.trim())throw Error('这份周报草稿已不存在，请刷新列表后重试');
      if(aiController)throw Error('AI 正在整理周报，请等待完成后再删除草稿');
      const range=reportRange(week),next=clone(state);delete next.weeks[key];save(next);return range;
    }
    if(['save-week','archive-week'].includes(name)&&value.variant!==undefined&&!['base','ai'].includes(value.variant))throw Error('请选择基础周报或 AI 周报');
    if(name==='save-week'){
      const range=requestedPeriod(value);if(typeof value.content!=='string'||!value.content.trim()||value.content.length>200000)throw Error('周报内容需为 1–200000 字');
      if(value.variant==='ai'){
        const key=reportKey(range),next=clone(state);if(!next.weeks[key]?.aiDraft)throw Error('请先用 AI 整理周报');
        next.weeks[key].aiDraft={...next.weeks[key].aiDraft,content:value.content,edited:true,updatedAt:now()};save(next);return reportFor(range);
      }
      const next=clone(state),key=reportKey(range);next.weeks[key]={...range,...(next.weeks[key]?.aiDraft?{aiDraft:next.weeks[key].aiDraft}:{}),content:value.content,edited:true,updatedAt:now(),userUpdatedAt:now()};save(next);return reportFor(range);
    }
    if(name==='archive-day'||name==='archive-week')return archive(name==='archive-week'?'weekly':'daily',name==='archive-week'?requestedPeriod(value):requireDate(value.date),value.variant,{confirmed:value.confirmOverwrite===true});
    if(name==='resolve-archive-conflict')return resolveArchiveConflict(value);
    throw Error('不支持的工作报告操作');
  }
  return {action,snapshot,summary,syncPlanner,runScheduled,start(){started=true;void runScheduled();},setModuleEnabled(value){enabled=value;generation++;if(!value){clock.clearTimeout(timer);clock.clearTimeout(dailyTimer);controller?.abort();aiController?.abort();for(const request of gitlabRequests)request.abort();}else if(started)void runScheduled();},close(){closed=true;generation++;clock.clearTimeout(timer);clock.clearTimeout(dailyTimer);controller?.abort();aiController?.abort();for(const request of gitlabRequests)request.abort();}};
}
module.exports={createWorkReports};
