const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { startBridge } = require('../src/hooks/bridge.cjs');
const hook = path.resolve(__dirname, '../scripts/codex-hook.cjs');
function runHook(dir, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hook], { env: { ...process.env, WHALE_DATA_DIR: dir } });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => stdout += data);
    child.stderr.on('data', data => stderr += data);
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}
test('hook delivers a stripped event over a private socket and returns neutral JSON', async t => {
  const dir = fs.mkdtempSync('/tmp/whale-test-');
  const events = [];
  const bridge = await startBridge(dir, e => events.push(e));
  t.after(async () => { await bridge.close(); fs.rmSync(dir, { recursive: true }); });
  assert.equal(fs.statSync(bridge.file).mode & 0o777, 0o600);
  const result = await runHook(dir, JSON.stringify({ hook_event_name: 'PermissionRequest', session_id: 'session', turn_id: 'turn', tool_input: { password: 'must-not-leave-process' } }));
  assert.deepEqual(result, { code: 0, stdout: '{}\n', stderr: '' });
  assert.deepEqual(events, [{ hook_event_name: 'PermissionRequest', session_id: 'session', turn_id: 'turn' }]);
});
test('offline pet and malformed input cannot block Codex', async () => {
  const dir = fs.mkdtempSync('/tmp/whale-offline-');
  try {
    for (const input of ['not json', JSON.stringify({ hook_event_name: 'Stop', session_id: 'session' })]) {
      const result = await runHook(dir, input);
      assert.deepEqual(result, { code: 0, stdout: '{}\n', stderr: '' });
    }
  } finally { fs.rmSync(dir, { recursive: true }); }
});
test('oversized socket payload is rejected without emitting events', async t => {
  const dir = fs.mkdtempSync('/tmp/whale-limit-');
  const events = [];
  const bridge = await startBridge(dir, e => events.push(e));
  t.after(async () => { await bridge.close(); fs.rmSync(dir, { recursive: true }); });
  await new Promise(resolve => {
    const client = net.createConnection(bridge.file, () => client.write('x'.repeat(5000)));
    client.on('error', () => {}); client.on('close', resolve);
  });
  assert.equal(events.length, 0);
});
test('PostToolUse transports only call identifiers and never tool output',async t=>{
 const dir=fs.mkdtempSync('/tmp/whale-post-');const events=[];
 const bridge=await startBridge(dir,e=>events.push(e));
 t.after(async()=>{await bridge.close();fs.rmSync(dir,{recursive:true});});
 const input={hook_event_name:'PostToolUse',session_id:'session',turn_id:'turn',tool_use_id:'call-a',tool_name:'Bash',tool_response:{secret:'never-send'},tool_input:{password:'never-send'}};
 assert.deepEqual(await runHook(dir,JSON.stringify(input)),{code:0,stdout:'{}\n',stderr:''});
 const {tool_response,tool_input,...expected}=input;assert.deepEqual(events,[expected]);
});

test('Cursor sender delivers only normalized metadata through the real socket',async t=>{
 const dir=fs.mkdtempSync('/tmp/whale-cursor-');const events=[];
 const bridge=await startBridge(dir,event=>events.push(event));
 t.after(async()=>{await bridge.close();fs.rmSync(dir,{recursive:true});});
 const result=await new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[path.resolve(__dirname,'../scripts/cursor-hook.cjs')],{env:{...process.env,WHALE_DATA_DIR:dir}});
  let stdout='',stderr='';child.stdout.on('data',data=>stdout+=data);child.stderr.on('data',data=>stderr+=data);
  child.on('error',reject);child.on('close',code=>resolve({code,stdout,stderr}));
  child.stdin.end(JSON.stringify({hook_event_name:'stop',conversation_id:'chat-a',generation_id:'round-a',status:'completed',prompt:'do-not-copy',user_email:'do-not-copy',text:'do-not-copy'}));
 });
 assert.deepEqual(result,{code:0,stdout:'{}\n',stderr:''});
 assert.deepEqual(events,[{source:'cursor',raw_event:'stop',hook_event_name:'Stop',session_id:'cursor:chat-a',turn_id:'round-a'}]);
});

test('Codex question hooks forward bounded previews, exclude secrets, answers and failed requests',async t=>{
 const dir=fs.mkdtempSync('/tmp/whale-questions-'),events=[];
 const bridge=await startBridge(dir,event=>events.push(event));
 t.after(async()=>{await bridge.close();fs.rmSync(dir,{recursive:true});});
 const base={session_id:'chat',turn_id:'turn'};
 const post={...base,hook_event_name:'PostToolUse',tool_name:'request_user_input_async',tool_use_id:'q'};
 const reply={...base,hook_event_name:'UserPromptSubmit'};
 const questionItemId=JSON.stringify(['request_user_input_async','q',1]);
 const submit=async input=>assert.deepEqual(await runHook(dir,JSON.stringify(input)),{code:0,stdout:'{}\n',stderr:''});
 const tool_input={questions:[{title:'选择环境',options:['开发','测试']},{title:'secret',is_secret:true}]};
 const pre={...base,hook_event_name:'PreToolUse',tool_name:'request_user_input',tool_use_id:'b'};
 const long='长'.repeat(1500);
 await submit({...pre,tool_input:{questions:[{question:long,options:[{label:'确认',description:'secret'}]},{isSecret:true,question:'secret'}]}});
 await submit({...post,tool_input,tool_response:'{"accepted":true}'});
 await submit({...post,tool_input,tool_response:{accepted:false}});
 await submit({...reply,prompt:'<send_user_message_question_reply>'+JSON.stringify([{questionItemId,question:'secret',answer:'secret'},{questionItemId:'secret'}])+'</send_user_message_question_reply>'});
 await submit({...reply,prompt:'ordinary text'});
 assert.deepEqual(events,[{...pre,questions:[{question:long,options:['确认']},null]},
   {...post,question_count:2,questions:[{question:'选择环境',options:['开发','测试']},null]},post,{...reply,answer_ids:[questionItemId]},reply]);
});
