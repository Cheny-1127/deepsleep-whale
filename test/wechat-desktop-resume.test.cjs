'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {validateSettings}=require('../src/agents/local-agent.cjs');
const {startWechatAgent,resumeDesktopChat}=require('../src/agents/wechat-agent.cjs');
const {readRolloutStatus}=require('../src/agents/codex-rollout-status.cjs');
function home(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'whale-resume-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
function codexState(dir,threads){
  const {DatabaseSync}=require('node:sqlite'),db=new DatabaseSync(path.join(dir,'state_5.sqlite'));
  db.exec('create table threads (id text primary key, rollout_path text)');
  for(const [id,events] of Object.entries(threads)){
    const file=path.join(dir,id+'.jsonl');
    fs.writeFileSync(file,events.map(type=>JSON.stringify({type:'event_msg',payload:{type,message:'正文不应被读取'}})).join('\n')+'\n');
    db.prepare('insert into threads values (?,?)').run(id,file);
  }
  db.close();
}
function agentFixture(t){
  const dir=home(t),binary=path.join(dir,'fixture-agent'),log=path.join(dir,'wire.jsonl'),children=[];
  fs.writeFileSync(binary,'#!/usr/bin/env node\n'+fs.readFileSync(path.join(__dirname,'fixtures/wechat-agent.cjs'),'utf8'),{mode:0o700});
  t.after(()=>{for(const child of children)if(child.exitCode===null)child.kill('SIGKILL');});
  return {settings:validateSettings({backend:'codex',cwd:dir,binary,configHome:dir}),
    spawnImpl:(bin,args,options)=>{const child=spawn(bin,args,{...options,env:{...options.env,WHALE_AGENT_FIXTURE_LOG:log}});children.push(child);return child;},
    read:()=>fs.readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line))};
}

test('chat status comes from the latest turn marker in the Codex session record',t=>{
  const dir=home(t);codexState(dir,{running:['task_started','task_complete','task_started'],finished:['task_started','task_complete'],aborted:['task_started','turn_aborted'],empty:[]});
  const settings={configHome:dir};
  assert.equal(readRolloutStatus(settings,'running'),'active');
  assert.equal(readRolloutStatus(settings,'finished'),'idle');
  assert.equal(readRolloutStatus(settings,'aborted'),'idle');
  assert.equal(readRolloutStatus(settings,'empty'),'unknown');
  assert.equal(readRolloutStatus(settings,'missing'),'unknown');
  assert.equal(readRolloutStatus({configHome:path.join(dir,'none')},'running'),'unknown');
});

test('a selected desktop chat continues through app-server resume when the desktop IPC channel is gone',async t=>{
  const f=agentFixture(t),sessions=[];
  const result=await startWechatAgent({...f,text:'approval',session:'old-session',transport:'desktop',onSession:id=>sessions.push(id),onApproval:async()=>true},{reachable:async()=>false}).promise;
  assert.equal(result.text,'Codex fixture 结论😀');assert.deepEqual(sessions,['old-session']);
  const records=f.read();
  assert.equal(records.find(item=>item.method==='thread/resume').params.threadId,'old-session','接续同一对话，不新建');
  assert.ok(!records.some(item=>item.method==='thread/start'));
});

test('a chat still running in the desktop app is waited for once, then continued',async t=>{
  const f=agentFixture(t),states=['active','active','idle'];let notices=0;
  const task=resumeDesktopChat({...f,text:'approval',session:'old-session',onWaiting:()=>{notices++;},onApproval:async()=>true},{pollMs:5,readStatus:()=>states.shift()??'idle'});
  assert.equal((await task.promise).text,'Codex fixture 结论😀');assert.equal(notices,1,'只提示一次正在等待');
});

test('waiting for a busy desktop chat is bounded and can be cancelled without starting a turn',async t=>{
  const f=agentFixture(t);let spawned=0;const spawnImpl=(...args)=>{spawned++;return f.spawnImpl(...args);};
  const busy=resumeDesktopChat({...f,spawnImpl,text:'x',session:'old-session',timeoutMs:30},{pollMs:5,readStatus:()=>'active'});
  await assert.rejects(busy.promise,error=>error.code==='BUSY');
  const waiting=resumeDesktopChat({...f,spawnImpl,text:'x',session:'old-session'},{pollMs:5,readStatus:()=>'active'});waiting.cancel();
  await assert.rejects(waiting.promise,error=>error.code==='CANCELLED');assert.equal(spawned,0);
});

test('an active desktop writer consumes one queued message in the same chat and only its final reply is returned',async t=>{
  const f=agentFixture(t),saved=[];
  const result=await resumeDesktopChat({...f,session:'writer-held',text:'继续原会话',onCheckpoint:value=>saved.push(value)}).promise;
  assert.deepEqual(result,{session:'writer-held',text:'queued reply'});
  const wire=f.read(),adds=wire.filter(item=>item.method==='thread/queue/add');
  assert.equal(wire.find(item=>item.method==='initialize').params.capabilities.experimentalApi,true);
  assert.equal(adds.length,1);assert.equal(adds[0].params.threadId,'writer-held');
  assert.equal(adds[0].params.input[0].text,'继续原会话');
  assert.ok(saved[0].messageId);assert.equal(adds[0].params.clientUserMessageId,saved[0].messageId);
  assert.equal(saved.at(-1).turnId,'queued-turn');
  assert.ok(!wire.some(item=>['thread/start','turn/start','thread/queue/start'].includes(item.method)));
});

test('queue recovery only reads the saved message, even when a desktop IPC socket appears',async t=>{
  const f=agentFixture(t),checkpoint={submitted:true,queue:true,submissionId:'queued-id',messageId:'saved-message',turnId:'queued-turn'};
  const result=await startWechatAgent({...f,session:'writer-held',transport:'desktop',recovering:true,checkpoint},{reachable:async()=>true}).promise;
  assert.equal(result.text,'queued reply');
  assert.deepEqual(f.read().map(item=>item.method).filter(Boolean),['initialize','initialized','thread/read','thread/turns/list']);
});

test('stop withdraws only the pending submission, never another desktop turn',async t=>{
  const f=agentFixture(t);
  const task=resumeDesktopChat({...f,session:'writer-held',text:'waiting',onCheckpoint:value=>{
    if(value.submissionId)setImmediate(()=>task.cancel());
  }});
  await assert.rejects(task.promise,error=>error.code==='CANCELLED');
  const wire=f.read();
  assert.deepEqual(wire.find(item=>item.method==='thread/queue/delete').params,{threadId:'writer-held',queuedSubmissionId:'queued-id'});
  assert.ok(!wire.some(item=>item.method==='turn/interrupt'));
});

test('a failed checkpoint, a different resume rejection and a CLI binding never enqueue a message',async t=>{
  for(const [session,transport,code] of [['writer-held','desktop','TRACKING_STORE'],['rpc-resume-failed','desktop','UNSUPPORTED'],['writer-held','local','ACTIVE_WRITER']]){
    const f=agentFixture(t);
    const task=startWechatAgent({...f,session,transport,text:'test',onCheckpoint(){throw Error('disk');}},{reachable:async()=>false});
    await assert.rejects(task.promise,error=>error.code===code);
    assert.ok(!f.read().some(item=>['thread/queue/add','turn/start','thread/start'].includes(item.method)));
  }
});

test('an unfinished disk snapshot is followed until completion, and stop after consumption cannot interrupt the owner',async t=>{
  const {followQueuedTurn}=require('../src/agents/codex-queue.cjs');
  const checkpoint={messageId:'mine',submissionId:'queued-id',turnId:''};
  for(const cancel of [false,true]){
    const calls=[];
    const rpc=async method=>{
      calls.push(method);
      const turn={id:'my-turn',items:[{type:'userMessage',clientId:'mine'}],status:'interrupted',completedAt:null};
      if(calls.length>1){
        turn.status='completed';turn.completedAt=123;
        turn.items.push({type:'agentMessage',phase:'final_answer',text:'done'});
      }
      return {data:[turn]};
    };
    let handle;
    const promise=new Promise((resolve,reject)=>{
      handle=followQueuedTurn({rpc,session:'writer-held',checkpoint,pollMs:5,finish:(error,text)=>{
        handle.close();error?reject(error):resolve(text);
      }});
    });
    const timer=setTimeout(()=>handle.close(),1000);t.after(()=>clearTimeout(timer));
    await handle.start();
    if(cancel){
      handle.stop('CANCELLED');
      await assert.rejects(promise,error=>error.code==='QUEUE_STOP_UNKNOWN');
      assert.deepEqual(calls,['thread/turns/list']);
    }else assert.equal(await promise,'done');
    clearTimeout(timer);
  }
});
