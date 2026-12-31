'use strict';
const {reviewCard,sendReview,reviewContacts}=require('./feishu-review.cjs');
const fs=require('node:fs');
const {createHash,randomUUID}=require('node:crypto');
const {createGitlabClient,gitlabUrl}=require('../reports/gitlab.cjs');

function conflictStatus(mr){
  if(mr.has_conflicts===true||mr.detailed_merge_status==='conflict')return true;
  if(mr.has_conflicts===false&&(mr.merge_status==='can_be_merged'||mr.detailed_merge_status==='mergeable'))return false;
  return null;
}

function eligible(status){
  if(typeof status?.user_can_approve!=='boolean'||typeof status.user_has_approved!=='boolean')throw Error('GitLab 未返回当前账号的审批权限。');
  return status.approved!==true&&status.user_can_approve&&!status.user_has_approved;
}

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reviewerScope=saved=>digest([saved.url,saved.username,saved.feishu?.webhook]);
const reviewVersion=(scope,item)=>digest([scope,item.projectId,item.iid,item.sha,item.target]);

function createGitlabReviews({readConnection,openExternal,fetchImpl,settingsFile}){
  const rows=new Map();
  let busy=false,generation=0;
  // 按账号和群机器人记住选择和已发送的 MR 版本，仅落盘摘要。
  let reviewerConfig,scope,preferences={};
  if(settingsFile&&fs.existsSync(settingsFile)){
    try{
      const data=JSON.parse(fs.readFileSync(settingsFile,'utf8'));
      if(!data||typeof data!=='object'||Array.isArray(data)||!Object.values(data).every(Array.isArray))throw Error();
      preferences=data;
    }catch{} // 偏好损坏时沿用首次选择规则，不影响手动选人。
  }
  function writeSettings(next){
    fs.writeFileSync(settingsFile+'.tmp',JSON.stringify(next),{mode:0o600});
    fs.renameSync(settingsFile+'.tmp',settingsFile);
  }
  function saveReviewers(names){
    const saved=readConnection();
    if(scope!==reviewerScope(saved)||reviewerConfig!==JSON.stringify(saved.feishu?.reviewers))throw Error('审核人配置已变化，请刷新后重新选择。');
    const contacts=reviewContacts(saved.feishu?.reviewers);
    if(!Array.isArray(names)||names.length>contacts.length)throw Error('审核人选择无效。');
    const selected=contacts.filter(contact=>names.includes(contact.name));
    if(selected.length!==names.length)throw Error('审核人选择无效。');
    const next={...preferences,[scope]:selected.map(contact=>digest([scope,contact.id]))};
    try{writeSettings(next);}catch{throw Error('未能保存审核人选择，请重试。');}
    preferences=next;
    return true;
  }
  function clear(){generation++;rows.clear();reviewerConfig=scope=undefined;}
  function current(key){
    const saved=readConnection(),item=rows.get(key);
    if(!item||saved.url!==item.host||saved.username!==item.username)throw Error('列表或账号已更新，请刷新后重试。');
    return {item,saved};
  }
  async function list(page=1){
    if(busy)throw Error('正在处理 GitLab 请求，请稍后重试。');
    busy=true;clear();
    const stamp=generation;
    try{
      const saved=readConnection(),client=createGitlabClient({...saved,fetchImpl});
      if((await client.currentUser()).username!==saved.username)throw Error('GitLab 登录账号与配置不一致，请检查连接后刷新。');
      const result=await client.openMergeRequests(page),items=[];
      let failed=0;
      // 按来源页限制请求量，同时最多检查三笔。单笔无权读取时不把整页误报为空。
      for(let i=0;i<result.items.length;i+=3){
        if(stamp!==generation)throw Error('GitLab 读取已取消。');
        const batch=await Promise.allSettled(result.items.slice(i,i+3).map(async mr=>{
          const {project_id:projectId,iid,sha,title,source_branch:source,target_branch:target}=mr;
          if(mr.state!=='opened'||typeof title!=='string'||typeof source!=='string'||typeof target!=='string'||!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(sha))throw Error();
          if(!Number.isSafeInteger(projectId)||projectId<1||!Number.isSafeInteger(iid)||iid<1)throw Error();
          const author=mr.author?.username;
          if(typeof author!=='string'||!author.trim())throw Error();
          const mine=author===saved.username;
          const status=await client.approvals(projectId,iid);
          if(typeof status?.approved!=='boolean'&&typeof status?.user_can_approve!=='boolean')throw Error();
          if(status.approved===true||(!mine&&!eligible(status)))return null;
          const project=mr.references?.full?.split('!')[0];
          if(!project?.includes('/')||project.split('/').some(part=>!/^[-a-zA-Z0-9_.]+$/.test(part)||part==='.'||part==='..'))throw Error();
          const webUrl=gitlabUrl(saved.url)+'/'+project+'/-/merge_requests/'+iid;
          return {key:randomUUID(),mine,webUrl,host:saved.url,username:saved.username,project,projectId,iid,sha,title,source,target,author,draft:Boolean(mr.draft),conflict:conflictStatus(mr)};
        }));
        for(const row of batch){
          if(row.status==='rejected')failed++;
          else if(row.value)items.push(row.value);
        }
      }
      if(stamp!==generation)throw Error('GitLab 读取已取消。');
      reviewerConfig=JSON.stringify(saved.feishu?.reviewers);
      scope=reviewerScope(saved);
      for(const item of items){
        if(item.mine)item.requested=preferences.sent?.includes(reviewVersion(scope,item))??false;
        rows.set(item.key,item);
      }
      let reviewers=[],selectedReviewers=[],noReviewer=false,reviewerError='';
      try{
        const contacts=reviewContacts(saved.feishu?.reviewers);
        reviewers=contacts.map(contact=>contact.name);
        const previous=preferences[scope];
        noReviewer=contacts.length>0&&previous?.length===0;
        selectedReviewers=contacts.filter(contact=>previous?previous.includes(digest([scope,contact.id])):contacts.length===1).map(contact=>contact.name);
      }catch(error){reviewerError=error.message;}
      return {items,failed,page:result.page,hasMore:result.hasMore,username:saved.username,reviewers,selectedReviewers,noReviewer,reviewerError};
    }finally{busy=false;}
  }
  async function open(key){
    const {item}=current(key);
    return openExternal(item.webUrl);
  }
  async function checkedMergeRequest(client,item){
    const {projectId,iid,sha}=item;
    const mr=await client.mergeRequest(projectId,iid);
    if(mr?.state!=='opened'||mr.project_id!==projectId||mr.iid!==iid||mr.sha!==sha||mr.target_branch!==item.target||mr.source_branch!==item.source||mr.title!==item.title||mr.author?.username!==item.author)
      throw Error('MR 已更新或关闭，请刷新后重新审查。');
    return mr;
  }
  async function detail(key){
    const {item,saved}=current(key);
    const mr=await checkedMergeRequest(createGitlabClient({...saved,fetchImpl}),item);
    current(key);
    const count=String(mr.changes_count??'');
    item.conflict=conflictStatus(mr)??(item.conflict===true?true:null);
    return {changes:/^\d+\+?$/.test(count)?count:null,conflict:item.conflict};
  }
  async function approve(key,confirm){
    if(busy)throw Error('正在处理 GitLab 请求，请稍后重试。');
    busy=true;
    try{
      const {item}=current(key);
      if(item.mine)throw Error('不能审批自己发起的 MR。');
      const warned=item.conflict===true;
      if(!await confirm(item))return false;
      const {saved}=current(key),client=createGitlabClient({...saved,fetchImpl});
      if((await client.currentUser()).username!==item.username)throw Error('GitLab 账号已变化，请重新连接。');
      const {projectId,iid,sha}=item;
      const mr=await checkedMergeRequest(client,item);
      if(!warned&&conflictStatus(mr)===true){
        item.conflict=true;
        if(!await confirm(item))return false;
        current(key);
      }
      if(!eligible(await client.approvals(projectId,iid)))throw Error('当前已无法审批该 MR，请刷新列表。');
      if(current(key).saved.token!==saved.token)throw Error('GitLab 连接已更改，请刷新后重试。');
      // 发送前消费本行，断网或响应不明确时必须刷新，不能重复提交。
      rows.delete(key);
      await client.approve(projectId,iid,sha);
      return true;
    }finally{busy=false;}
  }
  async function requestReview(keys,confirm){
    if(busy)throw Error('正在处理 GitLab 请求，请稍后重试。');
    if(!Array.isArray(keys)||!keys.length||keys.length>12||new Set(keys).size!==keys.length)throw Error('请选择当前页的 MR。');
    busy=true;
    try{
      const {saved}=current(keys[0]),items=keys.map(key=>current(key).item);
      if(items.some(item=>!item.mine))throw Error('只能请求审核自己发起的 MR。');
      if(items.some(item=>item.needsCheck))throw Error('请先核实群消息，刷新后再操作。');
      const bot=saved.feishu;
      if(!bot?.webhook||!bot.secret)throw Error('请在 [gitlab.feishu] 中配置 webhook 和 secret。');
      if(scope!==reviewerScope(saved)||reviewerConfig!==JSON.stringify(bot.reviewers))throw Error('审核人配置已变化，请刷新后重新选择。');
      const contacts=reviewContacts(bot.reviewers);
      const choice=await confirm(items,contacts.map(contact=>contact.name));
      if(!choice)return false;
      const names=Array.isArray(choice.reviewers)?choice.reviewers:[];
      const reviewers=contacts.filter(contact=>names.includes(contact.name));
      if((contacts.length&&!Array.isArray(choice.reviewers))||reviewers.length!==names.length)throw Error('请选择已配置的飞书审核人。');
      const card=reviewCard(items,reviewers);
      if(Buffer.byteLength(JSON.stringify(card))>19000)throw Error('卡片内容过长，请减少所选 MR。');
      const client=createGitlabClient({...saved,fetchImpl});
      if((await client.currentUser()).username!==saved.username)throw Error('GitLab 账号已变化，请重新连接。');
      for(let i=0;i<items.length;i+=3){
        current(keys[i]);
        await Promise.all(items.slice(i,i+3).map(async item=>{
          const mr=await checkedMergeRequest(client,item);
          if((await client.approvals(item.projectId,item.iid))?.approved===true)throw Error('所选 MR 已通过审批，请刷新后重新选择。');
          if(mr.author?.username!==saved.username||Boolean(mr.draft)!==item.draft||mr.references?.full!==item.project+'!'+item.iid)
            throw Error('MR 信息已变化，请刷新后重试。');
        }));
      }
      const latest=current(keys[0]).saved;
      if(latest.token!==saved.token||latest.feishu?.webhook!==bot.webhook||latest.feishu?.secret!==bot.secret||
        JSON.stringify(latest.feishu?.reviewers)!==JSON.stringify(bot.reviewers))
        throw Error('连接配置已变化，请刷新后重试。');
      const versions=items.map(item=>reviewVersion(scope,item));
      try{await sendReview(bot,card,fetchImpl);}
      catch(error){
        for(const item of items)item.needsCheck=true;
        throw error;
      }
      // 已发送仅用作展示。再次发送时更新记录顺序，同一版本只保留一条。
      for(const item of items)item.requested=true;
      const previous=(preferences.sent||[]).filter(version=>!versions.includes(version));
      preferences.sent=[...previous,...versions].slice(-1000);
      if(settingsFile){
        try{writeSettings(preferences);}
        catch{return {warning:'飞书卡片已发送，但发送记录未能保存，重启后请先核实群消息。'};}
      }
      return true;
    }finally{busy=false;}
  }
  return {list,detail,open,approve,requestReview,saveReviewers,clear};
}
module.exports={createGitlabReviews};
