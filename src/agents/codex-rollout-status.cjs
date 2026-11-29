'use strict';
// 新版 Codex 桌面端不再提供本机 IPC 接续通道；改从会话记录判断对话是否仍在执行。
// 只读：读取状态库中的会话记录路径，再看记录末尾最近一次轮次开始/结束标记，不读取或保存正文内容。
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const TAIL_BYTES=512*1024;
function codexHome(settings={}){return settings.configHome||process.env.CODEX_HOME||path.join(os.homedir(),'.codex');}
function stateDatabase(home){
  let names=[];try{names=fs.readdirSync(home);}catch{return '';}
  const latest=names.map(name=>name.match(/^state_(\d+)\.sqlite$/)).filter(Boolean).sort((a,b)=>Number(b[1])-Number(a[1]))[0];
  return latest?path.join(home,latest[0]):'';
}
function rolloutPath(settings,threadId){
  const file=stateDatabase(codexHome(settings));if(!file||typeof threadId!=='string'||!threadId)return '';
  let db;
  try{
    const {DatabaseSync}=require('node:sqlite');db=new DatabaseSync(file,{readOnly:true});
    const row=db.prepare('select rollout_path from threads where id=?').get(threadId);
    return typeof row?.rollout_path==='string'&&path.isAbsolute(row.rollout_path)?row.rollout_path:'';
  }catch{return '';}finally{try{db?.close();}catch{}}
}
function tail(file){
  let fd;
  try{
    fd=fs.openSync(file,'r');const size=fs.fstatSync(fd).size,length=Math.min(size,TAIL_BYTES),buffer=Buffer.alloc(length);
    fs.readSync(fd,buffer,0,length,size-length);
    const text=buffer.toString('utf8');return length<size?text.slice(text.indexOf('\n')+1):text;
  }catch{return null;}finally{if(fd!==undefined)try{fs.closeSync(fd);}catch{}}
}
// 返回 active（最近一轮已开始未结束）、idle 或 unknown（找不到记录或没有轮次标记）。
function readRolloutStatus(settings,threadId){
  const file=rolloutPath(settings,threadId);if(!file)return 'unknown';
  const text=tail(file);if(text===null)return 'unknown';
  const lines=text.split('\n');
  for(let index=lines.length-1;index>=0;index--){
    const line=lines[index];if(!line.includes('"event_msg"'))continue;
    let type;try{type=JSON.parse(line)?.payload?.type;}catch{continue;}
    if(type==='task_started')return 'active';
    if(type==='task_complete'||type==='turn_aborted')return 'idle';
  }
  return 'unknown';
}
async function readChatStatus(client,threadId){return readRolloutStatus(client,threadId);}
module.exports={readRolloutStatus,readChatStatus,codexHome};
