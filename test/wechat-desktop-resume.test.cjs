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
