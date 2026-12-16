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
  const [title,applicant,project,branch,link]=single.elements;
  assert.equal(single.header.template,'blue');
  assert.equal(single.header.title.content,'MR 审批请求');
  assert.deepEqual(applicant,{tag:'div',text:{tag:'lark_md',content:'**申请人：** dev'}});
  assert.equal(title.text.tag,'lark_md');
  assert.equal(title.text.content,`**[修复 ＜at id=all＞ 冲突](${item.webUrl})**`);
  assert.deepEqual(project,{tag:'div',text:{tag:'lark_md',content:'**项目：** app !14'}});
  assert.deepEqual(branch,{tag:'div',text:{tag:'lark_md',content:'**分支：** feat/mobile'}});
  assert.equal(link.tag,'action');
  assert.deepEqual(link.actions,[{tag:'button',type:'primary',text:{tag:'plain_text',content:'查看 MR'},url:item.webUrl}]);
  const withReviewer=reviewCard([{...item,source:'fix/<at id=all>'}],[{id:'ou_dev'}]);
  assert.equal(withReviewer.elements[2].text.content,'**审核人：** <at id=ou_dev></at>');
  assert.equal(withReviewer.elements[4].text.content,'**分支：** fix/＜at id=all＞');
  const secondUrl='https://example.test/team/app/-/merge_requests/15';
  const batch=reviewCard([item,{...item,webUrl:secondUrl,title:'修复\n  冲突',draft:true,iid:15}]);
  assert.equal(batch.header.title.content,'MR 审批请求');
  assert.equal(batch.elements.filter(row=>row.text?.content.startsWith('**申请人：**')).length,1);
  assert.equal(batch.elements[5].tag,'hr');
  assert.equal(batch.elements[6].text.content,`**[修复 冲突](${secondUrl})**`);
  assert.equal(batch.elements[9].actions[0].url,secondUrl);
  const special=reviewCard([{...item,title:'[fix](https://other.test)'}]);
  assert.equal(special.elements[0].text.content,`**[［fix］(https://other.test)](${item.webUrl})**`);
  assert.match(batch.elements[7].text.content,/草稿/);
});

test('long rows omit main and reserve space for other destinations',()=>{
  const {reviewCard}=require('../src/channels/feishu-review.cjs');
  const item={username:'dev',project:'team/subgroup/very-long-project-name-for-mobile-clients',iid:144,
    title:'修复 MiniTV iOS 普通深链命中多条点击时的归因冲突',source:'feat-cy-1214-udl-click-matching',target:'main',webUrl:'https://example.test/team/app/-/merge_requests/144'};
  const [title,,project,branch,link]=reviewCard([item]).elements;
  assert.equal(title.text.content,`**[${item.title}](${item.webUrl})**`);
  assert.match(project.text.content,/very-long-project.*\.\.\. !144$/);
  assert.equal(branch.text.content,`**分支：** ${item.source}`);
  const other=reviewCard([{...item,target:'uat'}]);
  assert.equal(other.elements[3].text.content,`**分支：** ${item.source} → uat`);
  assert.equal(link.actions[0].url,item.webUrl);
});

test('invalid reviewer lists cannot mention everyone, inject tags or silently fall back',()=>{
  const {reviewContacts}=require('../src/channels/feishu-review.cjs');
  for(const config of [{},[],{A:'all'},{A:'ALL'},{A:'id><at id=all'},{A:'one',B:'one'},{A:'dev@example.test'}])
    assert.throws(()=>reviewContacts(config),/审核人/);
  assert.deepEqual(reviewContacts(undefined),[]);
});
