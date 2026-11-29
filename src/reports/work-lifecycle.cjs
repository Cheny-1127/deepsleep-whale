'use strict';
const zone=require('../shared/time-zone.cjs');
const {isMergeCommit}=require('./commit-authorship.cjs');
const active=entry=>!entry.removed&&entry.sourceActive!==false&&entry.included!==false&&entry.source!=='jenkins';
const featureBranch=value=>typeof value==='string'&&value.length<=500&&/^(?:feat(?:ure)?|hotfix)[/-]/i.test(value)&&!/[\0\r\n]/.test(value);
function mrReference(value){
  if(!value||!Number.isSafeInteger(value.iid)||value.iid<1||typeof value.title!=='string')return null;
  try{
    const url=new URL(value.url);if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||!url.pathname.endsWith('/-/merge_requests/'+value.iid))return null;
    const result={iid:value.iid,title:value.title,url:url.href};
    if(['opened','merged','closed'].includes(value.state))result.state=value.state;
    for(const [key,raw] of [['sourceBranch',value.sourceBranch??value.source_branch],['targetBranch',value.targetBranch??value.target_branch]])if(typeof raw==='string'&&raw.length<=500&&!/[\0\r\n]/.test(raw))result[key]=raw;
    const mergedAt=Number.isFinite(value.mergedAt)?value.mergedAt:Date.parse(value.merged_at);if(Number.isFinite(mergedAt))result.mergedAt=mergedAt;
    return result;
  }catch{return null;}
}
const repository=entry=>{
  try{const url=new URL(entry.sourceMeta?.repositoryUrl||entry.evidence);if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)return '';return url.href.replace(/\/-\/(?:commit|merge_requests)\/[^/]+\/?$/,'').replace(/\/$/,'');}catch{return '';}
};
const incompleteMerge=mr=>!mr?.state||mr.state==='merged'&&(!mr.targetBranch||!Number.isFinite(mr.mergedAt));
const testingBranches=new Set(['test','uat']);
// 不再读取 Jenkins 发布记录：所有仓库合入发布分支（main，d-minitv-admin 含版本分支）即视为已发布。
const automaticReleaseProject=mr=>typeof mr?.url==='string'&&/^https:\/\/[^/]+\/(?:[^/]+\/)+-\/merge_requests\/\d+$/.test(mr.url);
const testingMerge=mr=>automaticReleaseProject(mr)&&mr.state==='merged'&&Number.isFinite(mr.mergedAt)&&testingBranches.has(mr.targetBranch);
function needsMrRefresh(entry){
  if(entry.source!=='gitlab'||entry.removed||entry.sourceActive===false||isMergeCommit(entry))return false;
  const meta=entry.sourceMeta||{};
  return !meta.mrChecked||meta.mrLifecycleChecked!==true&&(meta.mergeRequests||[]).some(value=>incompleteMerge(mrReference(value)));
}
function releaseMerge(mr){
  if(mr?.state!=='merged'||!Number.isFinite(mr.mergedAt)||!mr.targetBranch?.trim())return false;
  if(testingBranches.has(mr.targetBranch))return false;
  if(mr.targetBranch==='main')return true;
  try{return new URL(mr.url).pathname.endsWith('/ossv/d-minitv-admin/-/merge_requests/'+mr.iid);}catch{return false;}
}
const mergeProgress=mr=>releaseMerge(mr)||testingMerge(mr);
function createLifecycle(entries){
  const records=entries.filter(active),references=new Map(),branches=new Map(),stagesByMr=new Map();
  for(const entry of records)for(const mr of (entry.sourceMeta?.mergeRequests||[]).map(mrReference).filter(Boolean)){
    const previous=references.get(mr.url);
    if(!previous||Number.isFinite(mr.mergedAt)||!Number.isFinite(previous.mergedAt))references.set(mr.url,{...previous,...mr});
  }
  for(const mr of references.values())if(mr.sourceBranch){const key=mr.url.replace(/\/-\/merge_requests\/\d+$/,'')+'|'+mr.sourceBranch;if(!branches.has(key))branches.set(key,[]);branches.get(key).push(mr);}
  for(const candidates of branches.values()){
    if(!candidates.every(mr=>automaticReleaseProject(mr)&&featureBranch(mr.sourceBranch)))continue;
    // 同一功能分支可多次合并到 test/uat（补丁、回灌），先后顺序不影响归属；只有多个 main MR 时无法判断是否同一事项。
    const stages=candidates.filter(mr=>mr.state!=='closed'&&(mr.targetBranch==='main'||testingBranches.has(mr.targetBranch)));
    const mains=stages.filter(mr=>mr.targetBranch==='main');
    // 没有 main 时仍只认一组 test + uat，避免把同环境的多次合并误当成已有正式事项。
    if(mains.length>1||stages.length<2||!mains.length&&new Set(stages.map(mr=>mr.targetBranch)).size!==stages.length)continue;
    const latest=branch=>stages.filter(mr=>mr.targetBranch===branch).sort((a,b)=>(b.mergedAt||0)-(a.mergedAt||0))[0];
    const primary=mains[0]||latest('uat')||latest('test');
    const group={primary,stages};
    for(const mr of group.stages)stagesByMr.set(mr.url,group);
  }
  // 同仓库的显式环境分支可在对应 main 合并后归入正式事项，保留独立的测试 MR 作为来源。
  for(const [branchKey,candidates] of branches){
    if(candidates.some(mr=>mr.targetBranch==='main'&&mr.state!=='closed'))continue;
    for(const test of candidates){
      if(!testingMerge(test)||!featureBranch(test.sourceBranch)||stagesByMr.has(test.url))continue;
      const suffix='-'+test.targetBranch;
      if(!test.sourceBranch.endsWith(suffix))continue;
      const mains=(branches.get(branchKey.slice(0,-suffix.length))||[]).filter(mr=>mr.targetBranch==='main'&&mr.state!=='closed');
      if(mains.length!==1||!releaseMerge(mains[0]))continue;
      const [main]=mains,group=stagesByMr.get(main.url)||{primary:main,stages:[main]};
      group.stages.push(test);
      stagesByMr.set(main.url,group);
      stagesByMr.set(test.url,group);
    }
  }
  function resolvedMr(mr){return stagesByMr.get(mr.url)?.primary||references.get(mr.url)||mr;}
  function mrKeys(mr){
    const stages=stagesByMr.get(mr.url)?.stages;
    return (stages||[mr]).map(value=>'mr:'+value.url);
  }
  // 功能分支只合到测试环境、代码经其他 MR（如整批合并本地 main）进入 main 时，按那次合并的实际时间视为已发布；
  // 没有任何 main MR、只能靠采集时核对分支得知时，才使用记录的 mainSeenAt。
  const mainSeen=new Map();
  for(const entry of records){
    if(entry.source!=='gitlab')continue;
    const meta=entry.sourceMeta||{},value=feature(entry);if(!value?.mr||!automaticReleaseProject(value.mr))continue;
    const times=(meta.mergeRequests||[]).map(mrReference).filter(mr=>mr&&releaseMerge(mr)).map(mr=>mr.mergedAt);
    if(Number.isFinite(meta.mainSeenAt))times.push(meta.mainSeenAt);
    for(const at of times)mainSeen.set(value.key,Math.min(mainSeen.get(value.key)??Infinity,at));
  }
  function state(mr,date){
    const end=zone.dayEnd(date),reference=resolvedMr(mr),key=reference.url?'mr:'+reference.url:mr.key;
    const mainPublishedAt=automaticReleaseProject(reference)&&releaseMerge(reference)&&reference.mergedAt<=end?reference.mergedAt:undefined;
    if(mainPublishedAt!==undefined)return {phase:'completed',badge:'已发布',completedAt:mainPublishedAt,mainPublishedAt};
    const seenAt=mainSeen.get(key);if(seenAt<=end)return {phase:'completed',badge:'已发布',completedAt:seenAt,mainPublishedAt:seenAt};
    if(!mr.url)return {phase:'developing',badge:'开发中'};
    const stages=stagesByMr.get(reference.url)?.stages;
    const progress=stages||[reference];
    if(progress.some(mr=>testingMerge(mr)&&mr.mergedAt<=end))return {phase:'testing',badge:'测试中'};
    if(incompleteMerge(reference))return {phase:'unverified',badge:'待核对'};
    return releaseMerge(reference)&&reference.mergedAt<=end?{phase:'pending-release',badge:'待发布'}:{phase:'developing',badge:'开发中'};
  }
  function feature(entry){
    const meta=entry.sourceMeta||{},mrs=(meta.mergeRequests||[]).map(mrReference).filter(Boolean);
    const mapped=new Map(mrs.map(resolvedMr).map(mr=>[mr.url,mr]));
    if(mapped.size===1){const [mr]=mapped.values();return {key:'mr:'+mr.url,mr};}
    // 提交还会出现在整批合并（如 submit/main-*）或同事回灌（main → 他人分支）的 MR 中；只按功能分支发起的 MR 认定事项。
    const own=new Map(mrs.filter(mr=>featureBranch(mr.sourceBranch)).map(resolvedMr).map(mr=>[mr.url,mr]));
    if(own.size===1){const [mr]=own.values();return {key:'mr:'+mr.url,mr};}
    if(mrs.length||!featureBranch(meta.featureBranch))return null;
    const repo=repository(entry);if(!repo)return null;
    const eligible=(branches.get(repo+'|'+meta.featureBranch)||[]).filter(mr=>!Number.isFinite(mr.mergedAt)||!Number.isFinite(meta.committedAt)||meta.committedAt<=mr.mergedAt);
    const known=[...new Map(eligible.map(resolvedMr).map(mr=>[mr.url,mr])).values()];
    return known.length===1?{key:'mr:'+known[0].url,mr:known[0]}:{key:'branch:'+repo+'|'+meta.featureBranch,branch:meta.featureBranch,title:entry.title,details:entry.details};
  }
  return {feature,state,mrKeys};
}
function applyPhases(item,phases){
  if(!phases.length)return;
  const completed=phases.filter(value=>value.phase==='completed');
  const mainPublishes=completed.map(value=>value.mainPublishedAt).filter(Number.isFinite);
  const phase=completed.find(value=>value.badge==='已完成')||completed[0]||phases.find(value=>value.phase==='unverified')||phases.find(value=>value.phase==='developing')||phases.find(value=>value.phase==='pending-release')||phases[0];
  item.phase=phase.phase;item.badge=phase.badge;
  if(completed.length)item.completedAt=Math.min(...completed.map(value=>value.completedAt));else delete item.completedAt;
  if(mainPublishes.length)item.mainPublishedAt=Math.max(...mainPublishes);else delete item.mainPublishedAt;
}
module.exports={mrReference,featureBranch,needsMrRefresh,mergeProgress,releaseMerge,testingMerge,createLifecycle,applyPhases};
