'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createGitlabReviews}=require('../src/channels/gitlab-reviews.cjs');
const mr={author:{username:'other'},project_id:9,iid:1,sha:'a'.repeat(40),state:'opened',references:{full:'team/code!1'},source_branch:'feat',target_branch:'main',title:'新功能',reviewers:[]};
function fixture(settingsFile){
  const saved={url:'https://example.test/gitlab',token:'test-only-secret',username:'cy'};
  const f={saved,posts:[],detail:mr,allowed:true,opened:[]};
  const reply=data=>new Response(JSON.stringify(data));
  f.api=createGitlabReviews({settingsFile,readConnection:()=>({...saved}),openExternal:url=>f.opened.push(url),fetchImpl:async(raw,options)=>{
    const url=new URL(raw),path=url.pathname;
    if(options.method==='POST'){f.posts.push(url);return f.post?f.post():reply({user_has_approved:true});}
    if(path.endsWith('/user'))return reply({id:2,username:'cy'});
    if(path.endsWith('/merge_requests')){
      f.query=url.searchParams;
      return reply(f.listItems||[f.listItem||mr,{...mr,iid:2},{...mr,iid:3},{...mr,iid:4}]);
    }
    if(path.endsWith('/approvals')){
      if(path.endsWith('/4/approvals'))return new Response('',{status:403});
      return reply({user_can_approve:f.allowed&&!path.endsWith('/2/approvals'),user_has_approved:path.endsWith('/3/approvals')});
    }
    return reply(f.detail);
  }});
  return f;
}
test('lists eligible MRs beyond assigned reviewers and submits only the confirmed SHA once',async()=>{
  const f=fixture(),result=await f.api.list(2);
  assert.equal(f.query.get('scope'),'all');assert.equal(f.query.get('state'),'opened');assert.equal(f.query.get('page'),'2');
  assert.equal(result.failed,1);assert.deepEqual(result.items.map(i=>i.iid),[1]);assert.ok(!JSON.stringify(result).includes(f.saved.token));
  const {key}=result.items[0];
  await f.api.open(key);assert.deepEqual(f.opened,['https://example.test/gitlab/team/code/-/merge_requests/1']);
  assert.equal(await f.api.approve(key,()=>false),false);assert.equal(f.posts.length,0);
  assert.equal(await f.api.approve(key,item=>item.sha===mr.sha),true);
  await assert.rejects(f.api.approve(key,()=>true),/刷新/);
  assert.equal(f.posts.length,1);assert.equal(f.posts[0].pathname,'/gitlab/api/v4/projects/9/merge_requests/1/approve');assert.equal(f.posts[0].searchParams.get('sha'),mr.sha);
});
test('changed SHA, target, eligibility, account or module cancellation blocks approval',async()=>{
  for(const change of [f=>f.detail={...mr,sha:'b'.repeat(40)},f=>f.detail={...mr,target_branch:'uat'},f=>f.allowed=false,f=>f.saved.username='other',f=>f.api.clear()]){
    const f=fixture(),{key}=(await f.api.list()).items[0];
    await assert.rejects(f.api.approve(key,()=>{change(f);return true;}),/刷新/);
    assert.equal(f.posts.length,0);
  }
});
test('unknown results and conflicts cannot be resubmitted from a stale row',async()=>{
  for(const post of [()=>{throw Error('offline');},()=>new Response('',{status:409}),()=>new Response('',{status:403})]){
    const f=fixture(),{key}=(await f.api.list()).items[0];f.post=post;
    await assert.rejects(f.api.approve(key,()=>true),/未知|更新|权限/);
    await assert.rejects(f.api.approve(key,()=>true),/刷新/);assert.equal(f.posts.length,1);
  }
});

test('MR details retain capped counts and distinguish unconfirmed and confirmed conflicts',async()=>{
  const f=fixture(),{key}=(await f.api.list()).items[0];
  assert.deepEqual(await f.api.detail(key),{changes:null,conflict:null});
  f.detail={...mr,changes_count:'1000+',head_pipeline:{status:'failed'},has_conflicts:true};
  assert.deepEqual(await f.api.detail(key),{changes:'1000+',conflict:true});
  f.detail.sha='b'.repeat(40);await assert.rejects(f.api.detail(key),/已更新/);
  assert.equal(f.posts.length,0);
});

test('list flags conflicts before expansion and newly detected conflicts require a warning before approval',async()=>{
  const f=fixture(),warnings=[];
  f.listItem={...mr,has_conflicts:true};
  assert.equal((await f.api.list()).items[0].conflict,true);
  f.listItem=mr;
  const {key}=(await f.api.list()).items[0];
  f.detail={...mr,detailed_merge_status:'conflict'};
  assert.equal(await f.api.approve(key,item=>{warnings.push(item.conflict);return !item.conflict;}),false);
  assert.deepEqual(warnings,[null,true]);assert.equal(f.posts.length,0);
  assert.equal(await f.api.approve(key,item=>item.conflict===true),true);
  assert.equal(f.posts.length,1);
});

test('a different authenticated GitLab user cannot load the configured review queue',async()=>{
  const f=fixture();f.saved.username='other';
  await assert.rejects(f.api.list(),/账号与配置不一致/);
  assert.equal(f.query,undefined);assert.equal(f.posts.length,0);
});

test('own requests allow confirmed resends and reject stale rows or duplicate keys in one selection',async()=>{
  const saved={url:'https://example.test',username:'cy',token:'token',feishu:{webhook:'https://open.feishu.cn/open-apis/bot/v2/hook/fixture',secret:'fixture-secret'}};
  const items=[1,2,3].map(iid=>({...mr,iid,references:{full:'team/code!'+iid},author:{username:iid===3?'other':'cy'}}));
  const posts=[];
  const api=createGitlabReviews({readConnection:()=>structuredClone(saved),fetchImpl:async(raw,options)=>{
    if(options.method==='POST'){posts.push({raw,...options});return Response.json({code:0});}
    const url=new URL(raw);
    if(url.pathname.endsWith('/user'))return Response.json({id:1,username:'cy'});
    if(url.pathname.endsWith('/merge_requests'))return Response.json(url.searchParams.get('scope')==='all'?items:[]);
    if(url.pathname.endsWith('/approvals'))return Response.json({approved:url.pathname.endsWith('/3/approvals')||items[1].approved===true,user_can_approve:false,user_has_approved:false});
    return Response.json(items[Number(url.pathname.split('/').pop())-1]);
  }});
  const result=await api.list(1);let keys=result.items.map(item=>item.key);
  assert.equal(keys.length,2);assert.ok(!JSON.stringify(result).includes('fixture-secret'));
  await assert.rejects(api.approve(keys[0],()=>true),/不能审批自己/);
  await assert.rejects(api.requestReview([keys[0],keys[0]],()=>true),/请选择/);
  assert.equal(await api.requestReview(keys,()=>false),false);
  items[1].state='closed';
  await assert.rejects(api.requestReview(keys,()=>true),/关闭/);
  items[1].state='opened';items[1].approved=true;
  await assert.rejects(api.requestReview(keys,()=>true),/已通过审批/);
  items[1].approved=false;
  assert.equal(posts.length,0);
  saved.feishu.reviewers={'甲':'ou_first','乙':'ou_second','丙':'ou_third'};
  await assert.rejects(api.requestReview(keys,()=>true),/审核人配置已变化/);
  const refreshed=await api.list(1);
  assert.deepEqual(refreshed.reviewers,['甲','乙','丙']);
  assert.ok(!JSON.stringify(refreshed).includes('ou_first'));
  keys=refreshed.items.map(item=>item.key);
  for(const reviewers of [undefined,['甲','甲'],['陌生人']]){
    await assert.rejects(api.requestReview(keys,()=>({reviewers})),/请选择/);
  }
  await assert.rejects(api.requestReview(keys,()=>{
    saved.feishu.reviewers['甲']='ou_changed';
    return {reviewers:['甲']};
  }),/配置已变化/);
  assert.equal(posts.length,0);
  keys=(await api.list(1)).items.map(item=>item.key);
  assert.equal(await api.requestReview(keys,(rows,names)=>{
    assert.equal(rows.length,2);assert.deepEqual(names,['甲','乙','丙']);
    return {reviewers:['甲','乙']};
  }),true);
  assert.equal(posts.length,1);assert.equal(posts[0].raw,saved.feishu.webhook);
  const {card}=JSON.parse(posts[0].body);
  assert.deepEqual(posts[0].body.match(/<at id=.*?><\/at>/g),['<at id=ou_changed></at>','<at id=ou_second></at>']);
  assert.deepEqual(card.elements.flatMap(el=>el.actions||[]).map(button=>button.url),
    [1,2].map(iid=>`https://example.test/team/code/-/merge_requests/${iid}`));
  assert.equal(await api.requestReview(keys,()=>({reviewers:[]})),true);
  assert.doesNotMatch(posts[1].body,/<at |审核人：/);
  for(const page of [1,2,1]){
    const refreshed=await api.list(page);
    assert.deepEqual(refreshed.items.map(item=>item.requested),[true,true]);
  }
  assert.equal(posts.length,2);
  items[0].sha='b'.repeat(40);
  const updated=await api.list(1);
  assert.deepEqual(updated.items.map(item=>item.requested),[false,true]);
  assert.equal(await api.requestReview(updated.items.map(item=>item.key),()=>({reviewers:['甲']})),true);
  assert.equal(posts.length,3);
});

test('sent MR versions survive restart and reviewer changes, isolated by project, target and bot',async t=>{
  const fs=require('node:fs'),path=require('node:path');
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'mr-sent-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'reviewers.json');
  const bot={webhook:'https://open.feishu.cn/open-apis/bot/v2/hook/fixture',secret:'fixture-secret',reviewers:{甲:'ou_first'}};
  const own={...mr,author:{username:'cy'}};
  const first=fixture(file);first.saved.feishu=bot;first.listItems=[own];first.detail=own;
  first.post=()=>Response.json({code:0});
  const [row]=(await first.api.list()).items;
  await first.api.requestReview([row.key],()=>({reviewers:['甲']}));
  first.api.saveReviewers([]);
  assert.doesNotMatch(fs.readFileSync(file,'utf8'),/fixture|https:|team|新功能|ou_first|a{40}/);
  const next=fixture(file);next.saved.feishu=bot;
  next.listItems=[own,{...own,project_id:10},{...own,target_branch:'uat'},{...own,iid:2}];
  const result=await next.api.list();
  assert.equal(result.noReviewer,true);
  assert.deepEqual(result.items.map(item=>item.requested),[true,false,false,false]);
  next.saved.feishu={...bot,webhook:bot.webhook+'2'};
  await assert.rejects(next.api.requestReview([result.items[1].key],()=>true),/刷新/);
  assert.equal((await next.api.list()).items[0].requested,false);
  assert.equal(next.posts.length,0);
});

test('rejected and unconfirmed cards are not marked sent on refresh',async()=>{
  const f=fixture();f.saved.feishu={webhook:'https://open.feishu.cn/open-apis/bot/v2/hook/fixture',secret:'fixture-secret'};
  f.detail={...mr,author:{username:'cy'}};f.listItems=[f.detail];
  for(const post of [()=>Response.json({code:1}),()=>{throw Error('offline');}]){
    f.post=post;
    const [row]=(await f.api.list()).items;
    await assert.rejects(f.api.requestReview([row.key],()=>true),/拒绝|未知/);
    await assert.rejects(f.api.requestReview([row.key],()=>true),/核实/);
    assert.equal((await f.api.list()).items[0].requested,false);
  }
  assert.equal(f.posts.length,2);
});

test('a local write failure warns but keeps the sent marker for this session',async()=>{
  const f=fixture(require('node:path').join(__filename,'reviewers.json'));
  f.saved.feishu={webhook:'https://open.feishu.cn/open-apis/bot/v2/hook/fixture',secret:'fixture-secret'};
  f.detail={...mr,author:{username:'cy'}};f.listItems=[f.detail];
  f.post=()=>Response.json({code:0});
  const [row]=(await f.api.list()).items;
  assert.match((await f.api.requestReview([row.key],()=>true)).warning,/已发送.*未能保存/);
  const [refreshed]=(await f.api.list()).items;
  assert.equal(refreshed.requested,true);
  assert.equal(f.posts.length,1);
});

test('mixed list separates owners from approvers even when GitLab permits self approval',async()=>{
  const f=fixture();
  f.listItems=[{...mr,iid:5,author:{username:'cy'}},mr];
  const {items}=await f.api.list();
  assert.deepEqual(items.map(row=>[row.iid,row.mine]),[[5,true],[1,false]]);
  await assert.rejects(f.api.approve(items[0].key,()=>true),/不能审批自己/);
  await assert.rejects(f.api.requestReview(items.map(row=>row.key),()=>true),/只能请求审核自己/);
  f.detail={...mr,author:{username:'cy'}};
  await assert.rejects(f.api.approve(items[1].key,()=>true),/刷新/);
  assert.equal(f.posts.length,0);
  f.allowed=false;
  assert.deepEqual((await f.api.list()).items.map(row=>row.iid),[5]);
  f.listItems=[{...mr,author:null}];
  assert.equal((await f.api.list()).failed,1);
});

test('reviewers persist by account, bot and member ID, including an explicit empty choice',async t=>{
  const fs=require('node:fs'),path=require('node:path');
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'mr-choice-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'reviewers.json');
  const bot={webhook:'https://example.test/bot',reviewers:{甲:'ou_first',乙:'ou_second',丙:'ou_third'}};
  const first=fixture(file);first.saved.feishu=bot;
  assert.deepEqual((await first.api.list()).selectedReviewers,[]);
  first.api.saveReviewers(['甲','丙']);
  assert.deepEqual((await first.api.list(2)).selectedReviewers,['甲','丙']);
  assert.doesNotMatch(fs.readFileSync(file,'utf8'),/ou_first|甲|https:|test-only-secret/);
  const next=fixture(file);next.saved.feishu=bot;
  assert.deepEqual((await next.api.list()).selectedReviewers,['甲','丙']);
  next.saved.feishu={...bot,webhook:'https://example.test/other'};
  assert.throws(()=>next.api.saveReviewers(['乙']),/配置已变化/);
  assert.deepEqual((await next.api.list()).selectedReviewers,[]);
  next.saved.feishu=bot;next.saved.url='https://example.test/other';
  assert.deepEqual((await next.api.list()).selectedReviewers,[]);
  next.saved.url=first.saved.url;
  next.saved.feishu={...bot,reviewers:{甲:'ou_other',新名:'ou_third'}};
  assert.deepEqual((await next.api.list()).selectedReviewers,['新名']);
  next.api.saveReviewers([]);
  assert.equal((await next.api.list()).noReviewer,true);
  next.saved.feishu={...bot,reviewers:{新名:'ou_third'}};
  assert.deepEqual((await next.api.list()).selectedReviewers,[]);
});
