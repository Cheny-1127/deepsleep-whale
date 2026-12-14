'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {sendReview}=require('../src/channels/feishu-review.cjs');
const bot={webhook:'https://open.feishu.cn/open-apis/bot/v2/hook/fixture',secret:'test-only'};
test('signed review sends only the intended text without credentials or redirects',async t=>{
  t.mock.method(Date,'now',()=>1700000000000);
  const card={elements:[]};let request;
  await sendReview(bot,card,async(url,options)=>{
    assert.equal(url,bot.webhook);request=options;return Response.json({code:0});
  });
  assert.equal(request.redirect,'error');
  assert.deepEqual(request.headers,{'Content-Type':'application/json'});
  assert.deepEqual(JSON.parse(request.body),{timestamp:'1700000000',sign:'r1vXCpf/RWWqnp7i+VDfr462uSBkPLleHFEFsHCWnD0=',msg_type:'interactive',card});
});
test('rejects unsafe destinations, never retries or leaks transport details',async()=>{
  let calls=0;
  const fail=()=>{calls++;throw Error(bot.webhook);};
  await assert.rejects(sendReview({...bot,webhook:bot.webhook+'?redirect=x'},'test',fail),/Webhook/);
  assert.equal(calls,0);
  await assert.rejects(sendReview(bot,'test',fail),/^Error: 飞书发送结果未知，请先到群里核实，未自动重试。$/);
  assert.equal(calls,1);
  await assert.rejects(sendReview(bot,'test',async()=>Response.json({code:19021})),/19021/);
  await assert.rejects(sendReview(bot,'test',async()=>Response.json({})),/未知/);
});

test('review cards give each title a full row and separate links from branch information',()=>{
  const {reviewCard}=require('../src/channels/feishu-review.cjs');
  const item={username:'dev',title:'修复 <at id=all> 冲突',project:'team/app',iid:14,source:'feat/mobile',target:'main',webUrl:'https://example.test/team/app/-/merge_requests/14'};
  const single=reviewCard([item]);
  const [sender,title,project,branch,link]=single.elements;
  assert.equal(sender.elements[0].content,'GitLab   /   @dev 请求审核');
  assert.deepEqual(title,{tag:'div',text:{tag:'plain_text',content:item.title}});
  assert.equal(project.elements[0].content,'**项目：**');
  assert.equal(project.elements[1].content,'team/app !14');
  assert.equal(branch.elements[0].content,'**分支：**');
  assert.equal(branch.elements[1].content,'feat/mobile');
  assert.equal(link.text.content,`[查看 MR](${item.webUrl})`);
  const batch=reviewCard([item,{...item,title:'修复\n  冲突',draft:true,iid:15}]);
  assert.match(batch.elements[0].elements[0].content,/2 条/);
  assert.equal(batch.elements[5].tag,'hr');
  assert.equal(batch.elements[6].text.content,'**修复 冲突**');
  assert.match(batch.elements[7].elements[1].content,/草稿/);
});

test('long rows omit main and reserve space for other destinations',()=>{
  const {reviewCard}=require('../src/channels/feishu-review.cjs');
  const item={username:'dev',project:'team/very-long-project-name-for-mobile-clients',iid:144,
    title:'修复 MiniTV iOS 普通深链命中多条点击时的归因冲突',source:'feat-cy-1214-udl-click-matching',target:'main',webUrl:'https://example.test/team/app/-/merge_requests/144'};
  const [,title,project,branch,link]=reviewCard([item]).elements;
  assert.match(title.text.content,/^\*\*修复 MiniTV iOS .*\.\.\.\*\*$/);
  assert.match(project.elements[1].content,/^team.*\.\.\. !144$/);
  assert.equal(branch.elements[1].content,item.source);
  const other=reviewCard([{...item,target:'uat'}]);
  assert.match(other.elements[3].elements[1].content,/^feat-cy-1214.*\.\.\. → uat$/);
  assert.equal(link.text.content,`[查看 MR](${item.webUrl})`);
});
