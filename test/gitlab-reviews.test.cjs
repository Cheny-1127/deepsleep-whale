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

test('own requests send one card for the confirmed selection and block stale or duplicate sends',async()=>{
  const saved={url:'https://example.test',username:'cy',token:'token',feishu:{webhook:'https://open.feishu.cn/open-apis/bot/v2/hook/fixture',secret:'fixture-secret'}};
  const items=[1,2,3].map(iid=>({...mr,iid,references:{full:'team/code!'+iid},author:{username:iid===3?'other':'cy'}}));
  const posts=[];
  const api=createGitlabReviews({readConnection:()=>structuredClone(saved),fetchImpl:async(raw,options)=>{
    if(options.method==='POST'){posts.push({raw,...options});return Response.json({code:0});}
    const url=new URL(raw);
    if(url.pathname.endsWith('/user'))return Response.json({id:1,username:'cy'});
    if(url.pathname.endsWith('/merge_requests'))return Response.json(url.searchParams.get('scope')==='created_by_me'?items:[]);
    return Response.json(items[Number(url.pathname.split('/').pop())-1]);
  }});
  const result=await api.list(1,true),keys=result.items.map(item=>item.key);
  assert.equal(keys.length,2);assert.ok(!JSON.stringify(result).includes('fixture-secret'));
  await assert.rejects(api.approve(keys[0],()=>true),/可审批/);
  await assert.rejects(api.requestReview([keys[0],keys[0]],()=>true),/请选择/);
  assert.equal(await api.requestReview(keys,()=>false),false);
  items[1].state='closed';
  await assert.rejects(api.requestReview(keys,()=>true),/关闭/);
  items[1].state='opened';
  assert.equal(posts.length,0);
  assert.equal(await api.requestReview(keys,rows=>rows.length===2),true);
  await assert.rejects(api.requestReview(keys,()=>true),/核实/);
  assert.equal(posts.length,1);assert.equal(posts[0].raw,saved.feishu.webhook);
  const {card}=JSON.parse(posts[0].body);
  assert.deepEqual(card.elements.filter(el=>el.text?.content.startsWith('[查看 MR]')).map(el=>el.text.content),
    [1,2].map(iid=>`[查看 MR](https://example.test/team/code/-/merge_requests/${iid})`));
});
