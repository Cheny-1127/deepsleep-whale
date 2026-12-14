'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createGitlabReviews}=require('../src/channels/gitlab-reviews.cjs');
const mr={project_id:9,iid:1,sha:'a'.repeat(40),state:'opened',references:{full:'team/code!1'},source_branch:'feat',target_branch:'main',title:'新功能',reviewers:[]};
function fixture(){
  const saved={url:'https://example.test/gitlab',token:'test-only-secret',username:'cy'};
  const f={saved,posts:[],detail:mr,allowed:true,opened:[]};
  const reply=data=>new Response(JSON.stringify(data));
  f.api=createGitlabReviews({readConnection:()=>({...saved}),openExternal:url=>f.opened.push(url),fetchImpl:async(raw,options)=>{
    const url=new URL(raw),path=url.pathname;
    if(options.method==='POST'){f.posts.push(url);return f.post?f.post():reply({user_has_approved:true});}
    if(path.endsWith('/user'))return reply({id:2,username:'cy'});
    if(path.endsWith('/merge_requests')){
      f.query=url.searchParams;
      return reply([f.listItem||mr,{...mr,iid:2},{...mr,iid:3},{...mr,iid:4}]);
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
