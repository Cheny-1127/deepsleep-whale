'use strict';
const {randomUUID}=require('node:crypto');
const {AgentError}=require('./agent-error.cjs');

// 由正在持有会话的 Codex 消费队列。当前进程只入队、查询，绝不再提交 turn/start。
function followQueuedTurn({rpc,session,text,checkpoint,onCheckpoint,finish,pollMs=2000}) {
  const messageId=checkpoint?.messageId||randomUUID();
  let submissionId=checkpoint?.submissionId||'',turnId=checkpoint?.turnId||'',timer,closed=false,stopping='',adding=false;
  function save(){
    try{onCheckpoint?.({queue:true,submitted:true,messageId,submissionId,turnId});}
    catch{throw new AgentError('TRACKING_STORE','desktop');}
  }
  function close(){closed=true;clearTimeout(timer);}
  function fail(error){
    if(closed||stopping)return;
    finish(['TRACKING_STORE','REPLY_LIMIT'].includes(error?.code)?error:new AgentError('DELIVERY_UNKNOWN','desktop'));
  }
  async function remove(){
    // 入队后只能精确撤回尚未被消费的那一条，不能跨进程打断桌面正在执行的任务。
    if(turnId||!submissionId){finish(new AgentError('QUEUE_STOP_UNKNOWN','desktop'));return;}
    try{
      const result=await rpc('thread/queue/delete',{threadId:session,queuedSubmissionId:submissionId});
      if(result?.deleted===true){finish(new AgentError(stopping,'desktop'));return;}
    }catch{}
    finish(new AgentError('QUEUE_STOP_UNKNOWN','desktop'));
  }
  function stop(code){
    if(closed||stopping)return;
    stopping=code;clearTimeout(timer);
    if(!adding)void remove();
  }
  async function poll(){
    const {data}=await rpc('thread/turns/list',{threadId:session,sortDirection:'desc',itemsView:'summary',limit:5});
    if(closed||stopping)return;
    const matches=data.filter(turn=>turn.items?.some(item=>item.type==='userMessage'&&item.clientId===messageId));
    const own=matches[0];
    if(matches.length>1||own&&(!own.id||turnId&&turnId!==own.id)){fail();return;}
    if(own){
      if(!turnId){turnId=own.id;save();}
      // 另一个进程读取尚未落盘结束标记的轮次时，会看到 interrupted + completedAt:null。
      if(own.status==='failed'||own.status==='interrupted'&&own.completedAt!=null){
        finish(new AgentError(own.status==='failed'?'TURN_FAILED':'TURN_INTERRUPTED','desktop'));return;
      }
      if(own.status==='completed'){
        const answers=own.items.filter(item=>item.type==='agentMessage');
        const finals=answers.filter(item=>item.phase==='final_answer');
        const reply=(finals.length?finals:answers.filter(item=>!item.phase)).map(item=>item.text||'').join('\n\n');
        if(reply.length>100000)throw new AgentError('REPLY_LIMIT','desktop');
        finish(null,reply);return;
      }
    }
    timer=setTimeout(()=>poll().catch(fail),pollMs);timer.unref?.();
  }
  async function start(){
    if(!checkpoint){
      save();adding=true;
      const {queuedSubmission:item}=await rpc('thread/queue/add',{threadId:session,clientUserMessageId:messageId,input:[{type:'text',text,text_elements:[]}]});
      adding=false;
      if(closed)return;
      if(typeof item?.id!=='string'||!item.id||item.clientUserMessageId!==messageId){
        finish(new AgentError('DELIVERY_UNKNOWN','desktop'));return;
      }
      submissionId=item.id;save();
      if(stopping){await remove();return;}
    }
    await poll().catch(fail);
  }
  return {start,stop,close};
}
module.exports={followQueuedTurn};
