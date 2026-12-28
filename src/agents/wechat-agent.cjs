'use strict';
const {startLocalAgent}=require('./local-agent.cjs');
const net=require('node:net');
const {startDesktopAgent,isDesktopCheckpoint,desktopSocket,safeSocket}=require('./codex-desktop.cjs');
const {readRolloutStatus}=require('./codex-rollout-status.cjs');
const {AgentError}=require('./agent-error.cjs');
function trackDesktop(options) {
  const {retryDelayMs=1000,reconnectTimeoutMs=30000,timeoutMs=600000}=options;
  const deadline=Date.now()+timeoutMs;
  let handle,checkpoint=options.checkpoint,recovering=Boolean(options.recovering),retryDeadline=0,retryTimer,reconnectTimer,done=false;
  let resolveResult,rejectResult;
  const promise=new Promise((resolve,reject)=>{resolveResult=resolve;rejectResult=reject;});
  function finish(error,result){if(done)return;done=true;clearTimeout(retryTimer);clearTimeout(reconnectTimer);error?rejectResult(error):resolveResult(result);}
  function beginReconnect() {
    if(retryDeadline)return;
    retryDeadline=Math.min(deadline,Date.now()+reconnectTimeoutMs);
    // 重连的总期限独立于单次 RPC；连接成功但桌面一直不响应也必须结束等待。
    reconnectTimer=setTimeout(()=>{finish(new AgentError('RECOVERY_UNKNOWN','desktop'));handle?.detach();},Math.max(1,retryDeadline-Date.now()));
    reconnectTimer.unref?.();
  }
  function failed(error) {
    if(done)return;
    // 仅对连接故障恢复监听；提交标记一旦落盘，所有后续连接都禁止 start-turn。
    if(isDesktopCheckpoint(checkpoint)&&['DELIVERY_UNKNOWN','DESKTOP_UNAVAILABLE'].includes(error.code)) {
      beginReconnect();
      const remaining=retryDeadline-Date.now();
      if(remaining>0){
        recovering=true;
        try{options.onRecovering?.();}catch{finish(new AgentError('TRACKING_STORE','desktop'));return;}
        retryTimer=setTimeout(attempt,Math.min(retryDelayMs,remaining));return;
      }
      finish(new AgentError('RECOVERY_UNKNOWN','desktop'));return;
    }
    finish(error);
  }
  function attempt() {
    if(done)return;retryTimer=null;
    if(recovering)beginReconnect();
    handle=startDesktopAgent({...options,recovering,checkpoint,timeoutMs:Math.max(1,deadline-Date.now()),onCheckpoint:value=>{
      // 持久化成功后才更新内存检查点；落盘失败时停止跟踪，不能凭未保存的关联继续恢复。
      options.onCheckpoint?.(value);checkpoint=value;
      if(value.turnId){retryDeadline=0;clearTimeout(reconnectTimer);}
    }});
    void handle.promise.then(result=>finish(null,result),failed);
  }
  attempt();
  return {promise,
    cancel(){if(done)return;if(retryTimer){finish(new AgentError('CANCELLED','desktop'));return;}handle.cancel();},
    detach(){if(done)return;finish(new AgentError('DELIVERY_UNKNOWN','desktop'));handle?.detach();}
  };
}
// 桌面 IPC 通道是否仍在监听：新版 Codex 桌面端已不再提供，只留下旧的 socket 文件。
function desktopReachable(settings,timeoutMs=1500){
  return new Promise(resolve=>{
    let file;try{file=desktopSocket(settings);if(!safeSocket(file)){resolve(false);return;}}catch{resolve(false);return;}
    const socket=net.createConnection(file),done=value=>{clearTimeout(timer);socket.destroy();resolve(value);};
    const timer=setTimeout(()=>done(false),timeoutMs);timer.unref?.();
    socket.once('connect',()=>done(true));socket.once('error',()=>done(false));
  });
}
// 桌面 IPC 不可用时先尝试接续；原进程仍持有写入权时，改用该对话的消息队列。
// 对话在桌面仍执行中时先等待结束，避免两边同时发起新一轮。
function resumeDesktopChat(options,{pollMs=3000,readStatus=readRolloutStatus}={}){
  const deadline=Date.now()+(options.timeoutMs||600000);
  let handle,timer,done=false,notified=false,resolveResult,rejectResult;
  const promise=new Promise((resolve,reject)=>{resolveResult=resolve;rejectResult=reject;});
  const finish=(error,result)=>{if(done)return;done=true;clearTimeout(timer);error?rejectResult(error):resolveResult(result);};
  function start(){
    if(done)return;
    handle=startLocalAgent({...options,desktopQueue:true,timeoutMs:Math.max(1,deadline-Date.now())});
    void handle.promise.then(result=>finish(null,result),finish);
  }
  function check(){
    if(done)return;
    if(readStatus(options.settings,options.session)!=='active'){start();return;}
    if(!notified){notified=true;try{options.onWaiting?.();}catch{}}
    if(Date.now()+pollMs>=deadline){finish(new AgentError('BUSY','desktop'));return;}
    timer=setTimeout(check,pollMs);timer.unref?.();
  }
  check();
  return {promise,
    cancel(){if(done)return;if(handle)handle.cancel();else finish(new AgentError('CANCELLED','desktop'));},
    detach(){if(done)return;if(handle)handle.detach();finish(new AgentError('DELIVERY_UNKNOWN','desktop'));}
  };
}
function deferred(run){
  let handle,cancelled=false,detached=false;
  const promise=run().then(value=>{handle=value;if(cancelled)value.cancel();else if(detached)value.detach?.();return value.promise;});
  return {promise,cancel(){cancelled=true;handle?.cancel();},detach(){detached=true;handle?.detach?.();}};
}
function startWechatAgent(options,{reachable=desktopReachable}={}) {
  // 已选桌面对话：桌面通道仍在时交给原 owner；通道已不存在时经 app-server 接续同一对话。CLI 新建会话走本地执行路径。
  if(options.settings.backend==='codex'&&options.session&&options.transport!=='local'){
    if(options.recovering)return options.checkpoint?.queue&&isDesktopCheckpoint(options.checkpoint)
      ?startLocalAgent({...options,desktopQueue:true}):trackDesktop(options);
    return deferred(async()=>await reachable(options.settings)?trackDesktop(options):resumeDesktopChat(options));
  }
  return options.recovering?{promise:Promise.reject(new AgentError('RECOVERY_UNKNOWN','desktop')),cancel(){}}:startLocalAgent(options);
}
module.exports={startWechatAgent,resumeDesktopChat,desktopReachable};
