'use strict';
const fs=require('node:fs');
const {readArcheryConfig,createArcheryMcp,pendingPage,approvalResult,orderDetail,PAGE_SIZE,REVIEW_STATES}=require('./archery-mcp.cjs');
const {createArcheryCache}=require('./archery-cache.cjs');
const INTERVAL_MS=5*60*1000;
const RANGES=[0,7,15,30];
// Archery 无时区的提交时间按北京时间解析；无法识别时保留工单。
function submittedAt(value){
  const local=/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/;
  return Date.parse(local.test(value)?value.replace(' ','T')+'+08:00':value);
}

// 轮询属于主进程，关闭或切换页面不会停止；快照只返回摘要，详情由独立缓存按账号隔离。
function createArcheryPending({readConfig=readArcheryConfig,createClient=createArcheryMcp,confirmApproval=async()=>false,confirmRejection=async()=>false,confirmExecution=async()=>false,
  confirmLargeDetail=async()=>false,cache=createArcheryCache(),
  clock={now:()=>Date.now(),setTimeout,clearTimeout},intervalMs=INTERVAL_MS,settingsFile,initialReview=''}={}) {
  // flight 只代表列表刷新；审核、执行与详情按工单编号各自进行，不再阻塞其他工单。
  let closed=false,timer,flight=null,controller,client=null,config=null,page=1,enabled=true,live=false;
  let moduleEnabled=true,moduleGeneration=0,confirmingId=null;
  let rangeDays=7,orderType='work_order',reviewFilter=initialReview;
  let items=[],hasMore=false,sourceTotal=null,lastChecked=null,state='idle',error='';
  try {
    const saved=JSON.parse(fs.readFileSync(settingsFile,'utf8'));
    if(RANGES.includes(saved.rangeDays))rangeDays=saved.rangeDays;
    if(typeof saved.enabled==='boolean')enabled=saved.enabled;
  } catch {} // 首次使用或配置损坏时默认开启，不覆盖原文件。
  const approvals=new Map(),largeDetails=new Map(),operations=new Map(),reading=new Map(),requests=new Set(),notices=new Map();let contentRevision=0,writeRevision=0;
  const accountKey=()=>{
    const key=config?.accountKey||config?.fingerprint;
    return orderType==='export_order'?'export_order:'+key:key;
  };
  const listKey=()=>({account:accountKey(),fingerprint:config.fingerprint,orderType,reviewFilter});
  // 通过与拒绝共用审核防重，不能在结果未知时改点相反动作绕过核实；执行仍单独确认。
  const approvalKey=(id,operation='approve')=>`${accountKey()}:${id}:${operation==='reject'?'approve':operation}`;
  const permitted=operation=>Boolean(moduleEnabled&&(operation==='execute'?config?.canExecute&&config?.canList:operation==='reject'?config?.canReject:config?.canApprove));
  const eligible=operation=>Boolean(permitted(operation)&&client&&live&&lastChecked!==null&&clock.now()-lastChecked<INTERVAL_MS);
  // busy 表示仍有任意在途请求（用于关闭和切换配置）；refreshing 只表示列表刷新，界面据此锁定刷新与翻页。
  function snapshot(){
    const cutoff=clock.now()-rangeDays*86400000;
    const visible=rangeDays?items.filter(item=>!(submittedAt(item.createdAt)<cutoff)):items;
    return {orderType,reviewFilter,canPending:config?.canPending!==false,rangeDays,hiddenCount:items.length-visible.length,state,error,notice:[...notices.values()].join(' '),enabled,canListExecute:Boolean(config?.canList),contentRevision,canDetail:Boolean(config?.canDetail&&(state==='cached'||client&&live||items.some(item=>cache.has(accountKey(),item.id)))),canApprove:eligible(),canReject:eligible('reject'),canExecute:eligible('execute'),
    // 缓存仅允许发起在线核实，操作资格仍由实时列表决定。
    verifyFirst:state==='cached'?{approve:permitted('approve'),reject:permitted('reject'),execute:permitted('execute')}:null,
    busy:Boolean(flight||operations.size||reading.size),refreshing:Boolean(flight),confirming:confirmingId!==null,page,
    items:visible.map(item=>({...item,approvalStatus:approvals.get(approvalKey(item.id))||'',executionStatus:approvals.get(approvalKey(item.id,'execute'))||'',
      operating:operations.get(item.id)?.operation||'',reading:reading.has(item.id)})),hasMore,sourceTotal,lastChecked,intervalMs};}
  // 并行处理时每笔工单保留自己的提示，最多展示最近三条，避免后一笔的“已取消”覆盖前一笔的“结果未知”。
  function note(id,text){notices.delete(id);if(!text)return;notices.set(id,text);while(notices.size>3)notices.delete(notices.keys().next().value);}
  function track(promise){requests.add(promise);const done=()=>requests.delete(promise);promise.then(done,done);return promise;}
  function clearTimer(){clock.clearTimeout(timer);timer=null;}
  // 其他工单可能仍在旧会话上等待结果，等这些请求结束后再关闭，避免一笔失败打断其他工单。
  function dropClient(){live=false;const old=client;client=null;if(old)void Promise.allSettled([...requests]).then(()=>old.close()).catch(()=>{});}
  function abortReads(){controller?.abort();for(const read of reading.values())read.abort();}
  // 防重记录按服务器与账号隔离，切换密码/工具配置不解除该账号的未知结果限制。
  function clearItems(){items=[];hasMore=false;sourceTotal=null;lastChecked=null;notices.clear();largeDetails.clear();contentRevision++;}
  function currentConfig() {
    let current;
    try {current=readConfig({orderType});}
    catch(cause) {
      abortReads();dropClient();clearItems();config=null;page=1;state='error';
      error=cause.archeryConfig?cause.message:'无法读取全局 Archery 配置，请检查后刷新。';throw new Error(error);
    }
    if(current.fingerprint!==config?.fingerprint) {
      abortReads();dropClient();clearItems();config=null;page=1;state='error';
      error='全局 Archery 配置已变化，请先刷新列表。';throw new Error(error);
    }
    return current;
  }
  function schedule(delay=intervalMs){clearTimer();if(!closed&&moduleEnabled&&enabled){timer=clock.setTimeout(()=>void refresh(),delay);timer.unref?.();}}
  function openList(){
    if(!reviewFilter||!cache.lists)return refresh();
    let next;
    try{next=readConfig({orderType});}catch{return refresh();}
    if(config?.fingerprint!==next.fingerprint){dropClient();clearItems();config=next;}
    const saved=cache.lists.get(listKey());
    if(!saved)return refresh();
    const age=clock.now()-saved.lastChecked;
    if(age<0)return refresh();
    items=saved.items;lastChecked=saved.lastChecked;state='cached';error='';live=false;
    // 即使上次结果为空也沿用原截止时间，过期只补取一次，页面先展示旧快照。
    if(age<intervalMs)schedule(intervalMs-age);
    else void refresh();
    return snapshot();
  }
  function saveSettings(settings){
    // 先落盘再改运行态；保存失败时开关保持原样。
    try {
      if(!settingsFile)throw new Error();
      fs.writeFileSync(settingsFile+'.tmp',JSON.stringify(settings),{mode:0o600});
      fs.renameSync(settingsFile+'.tmp',settingsFile);
    }catch {throw new Error('工单列表设置保存失败，请重试');}
  }
  function setEnabled(value) {
    if(closed)throw new Error('Archery 接入已关闭。');
    if(typeof value!=='boolean')throw new Error('无效的自动刷新设置');
    if(value===enabled)return snapshot();
    if(flight)throw new Error('正在刷新，请稍后修改设置');
    saveSettings({enabled:value,rangeDays});
    enabled=value;
    if(!enabled){clearTimer();return snapshot();}
    return refresh();
  }
  function refresh(target=page) {
    if(closed||!moduleEnabled)return Promise.resolve(snapshot());
    if(flight)return flight.then(()=>snapshot(),()=>snapshot());
    clearTimer();state='checking';error='';controller=new AbortController();
    const signal=controller.signal,revision=writeRevision;
    // 异步开始，确保 flight 已赋值，手动刷新与定时器不会并发启动两个请求。
    flight=Promise.resolve().then(async()=>{
      // 启动后立即退出时，尚未运行的微任务也不能再创建后台子进程。
      if(closed||signal.aborted)return;
      let mcp=null;
      try {
        const next=readConfig({orderType});
        if(config?.fingerprint!==next.fingerprint) {
          dropClient();clearItems();page=1;target=1;config=next;
        }
        if(!client)client=createClient(config);
        // 读取期间其他工单失败可能替换会话，本次刷新固定使用开始时的会话。
        mcp=client;
        const exporting=orderType==='export_order',needsPending=!reviewFilter||reviewFilter==='pending';
        const read=async mode=>pendingPage(await track(mcp.pending(target,{signal,mode})),target,mode,orderType);
        const review=needsPending&&config.canPending!==false?await read('approve'):{items:[],hasMore:false,sourceTotal:0};
        if(closed||signal.aborted)return;
        const modes=reviewFilter?REVIEW_STATES[reviewFilter]:[exporting?'history':'execute'];
        const lists=[];
        if(config.canList){
          // 各状态只取首页。先完成首个请求的 MCP 握手，再并发读取其余状态。
          lists.push(await read(modes[0]));
          if(closed||signal.aborted)return;
          lists.push(...await Promise.all(modes.slice(1).map(read)));
        }else if(!needsPending)throw Error('list_unavailable');
        // 申请可见不代表待我审核，只有当前账号待办中核实过的编号才能审核。
        const merged=new Map(review.items.map(item=>[item.id,item]));
        for(const list of lists)for(const item of list.items)merged.set(item.id,item);
        if(exporting||reviewFilter){
          const pendingIds=new Set(review.items.map(item=>item.id));
          for(const item of merged.values()){
            item.orderType=orderType;
            item.reviewable=pendingIds.has(item.id)&&item.status==='workflow_manreviewing';
          }
        }
        const rows=[...merged.values()];
        if(reviewFilter)rows.sort((a,b)=>(submittedAt(b.createdAt)||0)-(submittedAt(a.createdAt)||0)||b.id-a.id);
        else rows.sort((a,b)=>b.id-a.id);
        const result={items:reviewFilter?rows.slice(0,PAGE_SIZE):rows,hasMore:!reviewFilter&&(review.hasMore||lists.some(list=>list.hasMore)),
          sourceTotal:review.sourceTotal+lists.reduce((sum,list)=>sum+list.sourceTotal,0)};
        if(closed||signal.aborted)return;
        // 请求期间更换全局账号时，不让迟到的旧账号结果重新进入页面。
        if(readConfig({orderType}).fingerprint!==config.fingerprint) {
          dropClient();clearItems();config=null;page=1;
          throw new Error('config_changed');
        }
        items=result.items;hasMore=result.hasMore;sourceTotal=result.sourceTotal;page=target;
        // 明确失败的审批可在重新读取后再次由用户确认；未知结果不能靠刷新解除防重。
        for(const [id,status] of approvals)if(status==='failed')approvals.delete(id);
        lastChecked=clock.now();state='connected';live=client===mcp;
        if(reviewFilter&&live&&revision===writeRevision&&!operations.size)cache.lists?.set(listKey(),lastChecked,items);
      }catch(cause) {
        if(closed||signal.aborted)return;
        if(client===mcp||!mcp)dropClient();
        if(cause.archeryConfig){clearItems();config=null;page=1;}
        state='error';error=cause.archeryConfig?cause.message:cause.message==='list_unavailable'?'当前账号未开放工单列表工具，无法读取历史。':orderType==='export_order'?'读取导出工单失败，请检查 Archery 连接和导出工具权限。':'读取待处理工单失败，请检查网络、Archery 账号及 MCP 服务；稍后会自动重试。';
      }
    }).finally(()=>{flight=null;controller=null;schedule();}).then(()=>snapshot());
    return flight;
  }
  function perform(operation,id,confirm=operation==='execute'?confirmExecution:operation==='reject'?confirmRejection:confirmApproval) {
    const executing=operation==='execute',rejecting=operation==='reject',label=executing?'执行':rejecting?'审核拒绝':'审核';
    // 确认弹窗一次只处理一笔；确认后的请求按工单并行，同一工单在结果返回前不能再次操作。
    if(confirmingId!==null)throw new Error('请先完成当前工单的确认。');
    if(operations.has(id))throw new Error('此工单正在处理，请等待结果。');
    currentConfig();
    const item=items.find(item=>item.id===id);
    if(!Number.isSafeInteger(id)||!item)throw new Error('请从当前待处理列表选择工单。');
    if(!executing&&item.reviewable===false)throw Error('该工单不在当前账号的待审核列表中。');
    const key=approvalKey(id,operation);
    // 未知审核结果不能借工单状态变化绕过核实；审核与执行分别记录防重。
    if(approvals.has(key)||approvals.get(approvalKey(id))==='unknown')throw new Error('此工单已处理或结果待核实，请打开工单查看。');
    if(item.status!==(executing?'workflow_review_pass':'workflow_manreviewing'))throw Error('工单状态不支持此操作，请刷新列表。');
    if(!eligible(operation))throw new Error(`${label}不可用，请先刷新列表，并确认全局配置开放对应工具。`);
    const own=new AbortController();operations.set(id,{operation,controller:own});confirmingId=id;note(id,'');
    // 即使关闭后立即重开，也不能沿用关闭前尚未提交的审核或执行确认。
    const generation=moduleGeneration;let refreshAfterApproval=false;
    return Promise.resolve().then(async()=>{
      let sent=false,mcp=null;
      try {
        if(closed||!moduleEnabled||generation!==moduleGeneration)return;
        // 主进程发起逐笔确认，界面回复后仍须重新校验账号、权限和列表时效。
        let previewFlight=null,previewController=null,confirming=true,confirmed;
        const cached=config.canDetail?cache.get(accountKey(),id):null;
        try{
          confirmed=await confirm({...item},{operation,canDetail:config.canDetail,cachedDetail:cached?{...cached,status:item.status||cached.status}:null,
            loadDetail:async (allowLarge,confirmLarge)=>{
              if(!confirming||previewFlight)throw Error('审核确认已结束或正在读取详情。');
              previewController=new AbortController();
              const signal=previewController.signal;
              // 复用详情校验与缓存，只为当前确认工单开放读取。
              previewFlight=Promise.resolve().then(()=>detail(id,allowLarge,false,{generation,signal,active:()=>confirming,confirmLarge}));
              try{return await previewFlight;}finally{previewFlight=null;previewController=null;}
            }});
        }finally{
          confirming=false;previewController?.abort();
          // 取消后等只读请求结束再放开下一笔确认，避免旧详情写进新的确认框。
          if(previewFlight)await previewFlight.catch(()=>{});
          if(confirmingId===id)confirmingId=null;
        }
        if(closed)return;
        if(!moduleEnabled||generation!==moduleGeneration){note(id,`模块已关闭，本次${label}已取消。`);return;}
        const remark=rejecting&&typeof confirmed?.remark==='string'?confirmed.remark.trim():'';
        if(rejecting?confirmed?.confirmed!==true||!remark||remark.length>1000:confirmed!==true){note(id,`已取消${label}工单 #${id}。`);return;}
        currentConfig();
        // 确认期间列表可能已在后台刷新；工单已被处理或状态变化时不再发送。
        const current=items.find(entry=>entry.id===id);
        if(current?.status!==item.status||!executing&&current.reviewable===false){note(id,`工单 #${id} 状态已变化，未${label}，请刷新后核实。`);return;}
        if(!eligible(operation))throw new Error('列表已过期，请刷新后重新确认操作。');
        // 工单可能在两个分段之间移动，投递前一并失效，结果未知也不沿用旧页。
        writeRevision++;cache.lists?.invalidate(orderType);
        mcp=client;sent=true;
        const result=approvalResult(await track(mcp[operation](id,{signal:own.signal,...(rejecting?{remark}:{})})),id);
        if(closed)return;
        currentConfig();
        approvals.set(key,result);
        if(result==='success') {
          if(executing||rejecting)items=items.filter(item=>item.id!==id);
          // 审核受理不代表所有审批节点结束，自动只读核对真实状态后再显示执行按钮。
          else refreshAfterApproval=true;
          note(id,executing?`工单 #${id} 执行请求已受理，最终结果以工单详情为准。`:rejecting?`工单 #${id} 已审核拒绝。`:`工单 #${id} 已审核通过，未请求执行 SQL。`);
        }else {
          if(client===mcp)dropClient();
          note(id,result==='failed'?`工单 #${id} ${label}未完成，未自动重试，请刷新后核实。`:
            `工单 #${id} ${label}结果未知，未自动重试，请打开工单核实；本次运行不再重复${label}此编号。`);
        }
      }catch {
        if(closed)return;
        if(sent) {
          // 请求发出后的异常可能已在服务器生效，绝不能自动重发。
          approvals.set(key,'unknown');
          if(client===mcp)dropClient();note(id,`工单 #${id} ${label}结果未知，未自动重试，请打开工单核实；本次运行不再重复${label}此编号。`);
        }else note(id,error||`无法确认${label}，请刷新列表后重试。`);
      }
    }).finally(()=>{operations.delete(id);if(confirmingId===id)confirmingId=null;}).then(()=>{
      if(!refreshAfterApproval||closed||!moduleEnabled||generation!==moduleGeneration)return snapshot();
      // 正在进行的刷新可能早于本次审核读取，等它结束后再读一次真实状态；读取失败也不会重发审核。
      const reload=()=>closed||!moduleEnabled||generation!==moduleGeneration?snapshot():refresh();
      return flight?flight.then(reload,reload):refresh();
    });
  }
  function detail(id,allowLarge=false,force=false,confirmation=null,confirmLarge=confirmation?.confirmLarge||confirmLargeDetail){
    if(!confirmation&&reading.has(id))throw Error('正在读取此工单详情，请稍候。');
    if(confirmation&&(!confirmation.active()||confirmation.signal.aborted||closed||!moduleEnabled||confirmation.generation!==moduleGeneration))throw Error('审核确认已取消。');
    // 命中本地缓存也必须先校验当前配置、列表编号及详情权限，不能沿用旧账号的访问资格。
    currentConfig();
    const item=items.find(item=>item.id===id);
    if(!Number.isSafeInteger(id)||!item)throw Error('请从当前待处理列表选择工单。');
    if(!config.canDetail)throw Error('详情不可用，请刷新列表并确认已开放详情工具。');
    // 缓存命中只合并当前摘要状态，翻页、刷新或重启不再重复读取完整 SQL。
    const saved=!force&&!allowLarge&&cache.get(accountKey(),id);
    if(saved)return {...saved,status:item.status||saved.status};
    // 读取未缓存的 SQL 时才启动 MCP，详情读取不会授予列表写操作资格。
    if(state==='cached')client??=createClient(config);
    else if(!client||!live)throw Error('详情不可用，请刷新列表并确认已开放详情工具。');
    const key=`${config.fingerprint}:${id}`,large=largeDetails.get(key),generation=confirmation?.generation??moduleGeneration,mcp=client;
    if(allowLarge&&!large)throw Error('请先读取工单详情，再确认是否完整展开。');
    // 列表中的详情按工单单独读取，可与刷新、其他工单的审核或执行同时进行。
    const own=confirmation?null:new AbortController();
    if(own)reading.set(id,own);
    const signal=confirmation?.signal||own.signal;
    const cancelled=()=>closed||signal.aborted||!moduleEnabled||generation!==moduleGeneration||Boolean(confirmation&&!confirmation.active());
    const work=Promise.resolve().then(async()=>{
      try{
        if(cancelled())throw Error();
        // 大结果由主进程逐次确认，页面不能直接传 allow_large 绕过 MCP 的询问。
        if(allowLarge){
          const confirmed=await confirmLarge({...item,bytes:large.bytes},signal);
          if(cancelled())throw Error();
          currentConfig();
          if(confirmed!==true)return {id,cancelled:true};
        }
        const response=await track(mcp.detail(id,{signal,allowLarge}));
        if(cancelled())throw Error();
        currentConfig();
        const result=orderDetail(response,id,orderType);
        if(result.needsConfirmation)largeDetails.set(key,{bytes:result.bytes});else{
          largeDetails.delete(key);cache.set(accountKey(),result);
          return {...(cache.get(accountKey(),id)||result),status:item.status||result.status};
        }
        return result;
      }catch{
        if(error&&state==='error')throw Error(error);
        throw Error(cancelled()?'详情读取已取消。':'读取工单详情失败，请稍后重试或刷新列表。');
      }
    });
    if(confirmation)return work;
    return work.finally(()=>{if(reading.get(id)===own)reading.delete(id);});
  }
  async function action(name,value,confirm) {
    if(closed)throw new Error('Archery 接入已关闭。');
    if(name==='snapshot')return snapshot();
    if(!moduleEnabled)throw Error('Archery 已关闭，请先开启');
    if(name==='refresh')return refresh();
    if(name==='set-review'){
      if((initialReview||value!=='')&&!Object.hasOwn(REVIEW_STATES,value))throw Error('无效的审核状态。');
      if(value===reviewFilter)return snapshot();
      if(flight||operations.size||reading.size)throw Error('正在处理工单，请稍后切换状态。');
      clearItems();page=1;reviewFilter=value;
      return openList();
    }
    if(name==='set-type'){
      if(!['work_order','export_order'].includes(value))throw Error('无效的工单类型。');
      if(value===orderType)return snapshot();
      if(flight||operations.size||reading.size)throw Error('正在处理工单，请稍后切换类型。');
      // 类型只在本次运行有效。清除上一类型的列表、详情确认和 MCP 会话后从首页读取。
      dropClient();clearItems();config=null;page=1;orderType=value;
      return openList();
    }
    if(name==='set-range'){
      if(!RANGES.includes(value))throw Error('无效的提交时间范围');
      if(value!==rangeDays){saveSettings({enabled,rangeDays:value});rangeDays=value;}
      return snapshot();
    }
    if(name==='set-enabled')return setEnabled(value);
    if(name==='approve'||name==='reject'||name==='execute'){
      if(state==='cached'){
        currentConfig();
        const original=items.find(item=>item.id===value),revision=contentRevision;
        if(!original||!permitted(name))throw Error('请先刷新列表并确认工单权限。');
        await refresh();
        const current=items.find(item=>item.id===value);
        if(closed||!moduleEnabled||state!=='connected'||revision!==contentRevision||!current||current.status!==original.status)
          throw Error('工单状态已变化或无法核实，请刷新后重新选择。');
      }
      return perform(name,value,confirm);
    }
    if(name==='detail'||name==='detail-large'||name==='detail-refresh')return detail(value,name==='detail-large',name==='detail-refresh',null,confirm);
    if(name==='page') {
      if(reviewFilter)throw Error('状态筛选只展示最近 20 条工单。');
      if(flight)throw new Error('正在刷新，请稍后翻页。');
      if(!Number.isSafeInteger(value)||value<1||!(value===page-1||(value===page+1&&hasMore)))throw new Error('请使用上一页或下一页按钮。');
      return refresh(value);
    }
    throw new Error('不支持的 Archery 操作。');
  }
  return {snapshot,action,setModuleEnabled(value){
    if(moduleEnabled===value)return;moduleEnabled=value;moduleGeneration++;
    if(!value){
      clearTimer();
      // 已发出的审核或执行必须接收结果并保留防重记录，不能靠切换模块解除未知结果限制；只中止只读请求。
      abortReads();if(state==='checking')state=lastChecked===null?'idle':'connected';
    }else if(enabled&&!flight)void refresh();
  },start(){if(!closed&&moduleEnabled&&!flight&&timer==null&&enabled)void openList();},close(){
    closed=true;clearTimer();abortReads();for(const {controller:own} of operations.values())own.abort();
    const old=client;client=null;live=false;if(old)void Promise.resolve().then(()=>old.close()).catch(()=>{});
    clearItems();approvals.clear();config=null;
  }};
}
module.exports={createArcheryPending,INTERVAL_MS};
