'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createCursorChatOpener,agentUrl}=require('../src/clients/cursor-chat.cjs');
const id='cursor:201bf1ad-befa-4941-ae00-efa48265ce2f';
test('Cursor jump opens the built-in agent link and succeeds once the system accepts it',async()=>{
  const opened=[];
  await createCursorChatOpener({openExternal:url=>{opened.push(url);}}).open(id);
  assert.deepEqual(opened,[agentUrl(id.slice(7))]);
});
test('invalid ids never launch and a refused link keeps the reminder',async()=>{
  let launched=false;
  await assert.rejects(createCursorChatOpener({openExternal(){launched=true;}}).open('cursor:bad'),/无法定位/);
  assert.equal(launched,false);
  await assert.rejects(createCursorChatOpener({openExternal(){return Promise.reject(new Error('OS failed'));}}).open(id),/OS failed/);
});
