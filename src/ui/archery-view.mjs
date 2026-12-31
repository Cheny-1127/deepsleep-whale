import { createSelectView } from './select-view.mjs';
import { updateSidebarStatus } from './sidebar-view.mjs';
import { confirmAction } from './confirm-dialog.mjs';
const $=id=>document.getElementById('archery-'+id);

export function createArcheryView() {
  if(!$('view'))return;
  const types=[{value:'work_order',label:'数据工单'},{value:'export_order',label:'导出工单'}];
  const typePicker=createSelectView({picker:$('type-picker'),trigger:$('type-trigger'),options:$('type-options'),
    label:$('type-selected'),onChange:value=>act('set-type',value)});
  const filters=['pending','reviewed'];
  let switchingTo='';
  for(const name of filters){
    const button=$('filter-'+name);
    button.addEventListener('click',()=>{
      if(!latest||button.getAttribute('aria-disabled')==='true'||name===latest.reviewFilter)return;
      void act('set-review',name);
    });
    button.addEventListener('keydown',event=>{
      if(!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(event.key))return;
      event.preventDefault();
      if(button.getAttribute('aria-disabled')==='true')return;
      const next=event.key==='Home'?'pending':event.key==='End'?'reviewed':filters.find(value=>value!==name);
      const target=$('filter-'+next);
      target.focus();target.click();
    });
  }
  const ranges=[7,15,30,0].map(days=>({value:String(days),label:days?`近 ${days} 天`:'全部时间'}));
  const rangePicker=createSelectView({picker:$('range-picker'),trigger:$('range-trigger'),options:$('range-options'),
    label:$('range-selected'),onChange:value=>act('set-range',Number(value))});
  // busy 只锁刷新、翻页和连接设置；工单操作与详情按行锁定，处理一笔时其他工单仍可操作。
  let latest=null,busy=false,listKey='',sequence=0,approvalButtons=[],detailRows=new Map(),actionError='';
  const pendingRows=new Map();
  let connection=null,connectionBusy=false,connectionDirty=false,connectionSeen=false;
  let confirmationToken=null;
  window.whale.onArcheryConfirmation(async request=>{
    if(request.cancelled){
      if(confirmationToken===request.token)$('view').querySelector('.ui-confirm-dialog[open]')?.close();
      return;
    }
    confirmationToken=request.token;
    let confirmed=false,reason=null,reviewers=[];
    try{
      if(request.operation==='gitlab-request'){
        const items=request.item;
        reviewers=[...pickedReviewers];
        if((request.reviewers?.length&&!reviewers.length&&!noReviewer)||reviewers.some(name=>!request.reviewers?.includes(name)))return;
        confirmed=await confirmAction({owner:$('gitlab'),title:`发送 ${items.length} 条 MR 到飞书群？`,
          message:(reviewers.length?`将在群里提醒 ${reviewers.join('、')}`:'未指定审核人，将发送普通群卡片。')+'\n\n'+
            items.map(item=>`${item.project} !${item.iid} · ${item.draft?'草稿 · ':''}${item.title}\n${item.source} → ${item.target}`).join('\n\n'),
          confirmLabel:'发送卡片'});
        return;
      }
      if(request.operation==='gitlab-approve'){
        const item=request.item;
        confirmed=await confirmAction({owner:$('gitlab'),title:`审批通过 ${item.project}!${item.iid}？`,
          message:`${item.draft?'草稿 · ':''}${item.title}\n${item.source} → ${item.target}\n提交版本 ${item.sha.slice(0,12)}\n将以 @${item.username} 在 ${item.host} 提交审批。若已设置自动合并，满足条件后 GitLab 可能自动合并。`,
          content:item.conflict?reviewNode('div','mr-warning','存在合并冲突，审批通过后仍需解决冲突。'):null,
          confirmLabel:'审批通过'});
        return;
      }
      const item=request.item,executing=request.operation==='execute',rejecting=request.operation==='reject',label=executing?'执行':rejecting?'审核拒绝':'审核通过';
      const detail=createApprovalDetail(request),content=rejecting?document.createElement('div'):detail;
      if(rejecting){
        const field=document.createElement('label');field.className='archery-rejection-reason';field.textContent='拒绝原因（必填）';
        reason=document.createElement('textarea');reason.required=true;reason.maxLength=1000;reason.rows=3;reason.placeholder='说明需要修改或补充的内容';reason.setAttribute('aria-label','拒绝原因');
        reason.addEventListener('input',()=>reason.setCustomValidity(''));
        field.append(reason);content.append(field,detail);
      }
      confirmed=await confirmAction({owner:$('view'),title:`${label}${item.orderType==='export_order'?'导出':''}工单 #${item.id}？`,
        message:`${item.title}\n提交人：${item.submitter||'—'}\n实例：${item.instance||'—'}\n数据库：${item.database||'—'}${executing?'\n确认后将请求执行这一笔工单的 SQL，受理后请查看最终执行结果。':''}`,
        content,confirmLabel:label,danger:rejecting,validate:rejecting?()=>{reason.setCustomValidity(reason.value.trim()?'':'请填写拒绝原因。');return reason.reportValidity();}:null});
    }catch{/* 弹窗无法展示时按取消处理，不保留待确认请求。 */}finally{
      if(confirmationToken===request.token)confirmationToken=null;
      // 只回传本次令牌与明确确认结果；账号、工单编号及权限由主进程再次检查。
      try{await invoke('confirm-approval',{token:request.token,confirmed,...(confirmed&&request.operation==='gitlab-request'?{reviewers}:{}),...(confirmed&&reason?{remark:reason.value.trim()}:{})});}catch{}
    }
  });
  window.whale.onArcheryLargeConfirmation?.(async request=>{
    const tag='large-'+request.token;
    if(request.cancelled){$('view').querySelector(`.ui-confirm-dialog[open][data-tag="${tag}"]`)?.close();return;}
    let confirmed=false;
    try{
      const item=request.item;
      confirmed=await confirmAction({owner:$('view'),title:`完整加载工单 #${item.id} 的详情？`,
        message:`${item.title}\n详情约 ${Math.ceil(item.bytes/1024)} KB，包含工单 SQL 和执行内容。`,confirmLabel:'完整加载',stacked:true,tag});
    }catch{/* 弹窗无法展示时按取消处理。 */}finally{
      try{await invoke('confirm-large-detail',{token:request.token,confirmed});}catch{}
    }
  });
  function createApprovalDetail(request){
    const box=document.createElement('section');box.className='archery-detail archery-approval-detail';
    let value=request.cachedDetail,loading=false;
    function display(message=''){
      box.replaceChildren();
      if(message){const error=document.createElement('p');error.className='archery-detail-error';error.textContent=message;box.append(error);}
      // 由主进程随本次令牌提供缓存，命中时直接展示，不再发起详情接口调用。
      if(value&&!value.needsConfirmation){appendDetailContent(box,value);return;}
      const hint=document.createElement('p');hint.textContent=request.canDetail?(value?.needsConfirmation?`详情约 ${Math.ceil(value.bytes/1024)} KB，完整加载前需要确认。`:'点击获取此工单的 SQL 和执行结果。'):'详情工具未开放，请检查 Archery MCP 工具权限。';box.append(hint);
      if(!request.canDetail)return;
      const button=document.createElement('button');button.type='button';button.className='outline';button.textContent=value?.needsConfirmation?'加载完整详情':message?'重试获取详情':'获取详情';
      button.addEventListener('click',()=>void load());box.append(button);
    }
    async function load(){
      if(loading||confirmationToken!==request.token)return;
      loading=true;
      const approve=box.closest('dialog')?.querySelector('.ui-confirm-actions .primary');
      if(approve)approve.disabled=true;
      box.textContent='正在读取工单详情…';
      try{
        const data=await invoke('approval-detail',{token:request.token,allowLarge:Boolean(value?.needsConfirmation)});
        // 关闭确认框后的迟到内容不能写回新弹窗，也不能重新启用已失效的确认。
        if(confirmationToken!==request.token||box.isConnected===false)return;
        if(!data.cancelled)value=data;
        display();
      }catch(error){if(confirmationToken===request.token&&box.isConnected!==false)display(error.message);}
      finally{loading=false;if(approve&&confirmationToken===request.token)approve.disabled=false;}
    }
    display();return box;
  }
  function render(data) {
    if(!data)return;latest=data;
    for(const name of ['config-file','choose-config','default-config','save-config','open-config'])$(name).disabled=busy||data.busy||connectionBusy;
    updateSidebarStatus('archery',data);
    // 开关控制自动刷新，状态文字取实际读取结果，不能把“开启”误报为“已连接”。
    const on=data.enabled!==false;
    $('status').textContent=on?({connected:'已连接',cached:'已缓存',checking:'连接中',error:'连接失败'})[data.state]||'待连接':'已暂停';
    $('status').setAttribute('aria-checked',String(on));
    $('status').title=on?'点击暂停自动刷新':'点击开启自动刷新';
    $('error').textContent=data.error||'';$('error').hidden=!data.error;
    $('feedback').textContent=actionError||data.notice||'';
    const exporting=data.orderType==='export_order',filter=data.reviewFilter;
    const locked=busy||data.busy||connectionBusy||pendingRows.size>0||[...detailRows.values()].some(entry=>entry.loading);
    typePicker.render({items:types,value:data.orderType||'work_order',disabled:locked});
    for(const name of filters){
      const button=$('filter-'+name);
      const selected=(switchingTo||filter||'pending')===name;
      button.setAttribute('aria-checked',String(selected));
      button.setAttribute('aria-disabled',String(Boolean(locked)));
      button.tabIndex=selected?0:-1;
    }
    $('pager').hidden=Boolean(filter);
    $('list').hidden=Boolean(switchingTo);
    const checked=data.lastChecked?new Date(data.lastChecked):null;
    $('checked').title=checked?checked.toLocaleString('zh-CN'):'';
    const when=checked?`更新于 ${checked.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false})} · `:'';
    $('checked').textContent=when+(data.refreshing?'正在刷新':on?'每 5 分钟自动刷新':'已暂停自动刷新');
    rangePicker.render({items:ranges,value:String(data.rangeDays??7),disabled:busy||data.refreshing});
    $('count').textContent=filter?'最近 20 条':`本页 ${data.items.length} 条`+(data.hiddenCount?` · 已隐藏 ${data.hiddenCount} 条`:'');
    const exportHint=data.canListExecute?(data.canPending?'显示当前账号可见的导出申请及待我审核的工单。':'仅展示可见的导出申请，待审核列表工具未开放。'):'导出列表工具未开放，当前仅展示待我审核的导出工单。';
    $('pagination').textContent=`来源第 ${data.page} 页 · ${data.hasMore?'还有下一页':'已到最后一页'}。${exporting?exportHint:data.canListExecute?'待我审核与当前账号可见的待执行工单合并展示，匹配总数未知。':'待执行列表工具未开放，当前仅展示待审核工单，匹配总数未知。'}`;
    $('empty').hidden=Boolean(switchingTo||data.items.length);
    const kind=filter?(filter==='pending'?'待审核工单':'其他状态的工单'):exporting?'导出工单':'待处理的数据工单';
    if(data.hiddenCount)$('empty').textContent=`近 ${data.rangeDays} 天没有${kind}，选择“全部时间”可查看更早的工单。`;
    else if(!data.lastChecked)$('empty').textContent=data.refreshing?`正在读取${kind}…`:`尚未取得${kind}列表。`;
    else $('empty').textContent=!filter&&data.hasMore?`本来源页没有${kind}，可以继续查看下一页。`:`暂无${kind}`;
    $('refresh').disabled=busy||data.refreshing;
    $('previous').disabled=busy||data.refreshing||data.page<=1;
    $('next').disabled=busy||data.refreshing||!data.hasMore;
    $('status').disabled=busy||data.refreshing;
    for(const {button,id,operation} of approvalButtons)updateAction(button,data.items.find(item=>item.id===id),data,operation);
    for(const entry of detailRows.values()){
      entry.trigger.disabled=data.canDetail===false;
      for(const button of [entry.more,entry.retry,entry.reload].filter(Boolean))button.disabled=entry.loading||data.canDetail===false;
    }
    updateConnectionControl();
    // 不变的列表保留原节点，后台状态查询不会打断按钮点击。
    const key=JSON.stringify([data.orderType,data.contentRevision,data.page,data.items.map(item=>item.id)]);
    if(key===listKey){
      for(const item of data.items){
        const entry=detailRows.get(item.id);entry.item=item;
        updateSummary(entry,item);
        if(entry.loaded&&entry.value&&!entry.value.needsConfirmation&&item.status&&entry.value.status!==item.status){
          // 列表轮询只更新状态，保留当前展开位置和已缓存 SQL，不重新请求完整详情。
          entry.value={...entry.value,status:item.status};
          if(entry.statusLine)entry.statusLine.textContent=detailMeta(entry.value);
        }
      }
      return;
    }
    listKey=key;
    // 账号来源或页码变化时重建行；详情仍由主进程按账号隔离缓存。
    approvalButtons=[];detailRows=new Map();
    const rows=data.items.map(item=>{
      const row=document.createElement('article');row.className='archery-order';
      const copy=document.createElement('button'),title=document.createElement('strong'),meta=document.createElement('span'),date=document.createElement('small');
      // 工单字段统一以纯文本展示，绝不执行服务端返回的 HTML。
      copy.type='button';copy.className='archery-message';
      title.id=`archery-title-${item.id}`;title.className='archery-title';
      meta.className='archery-message-meta';
      const status=document.createElement('span');status.className='archery-order-status';
      copy.append(title,meta,status,date);
      copy.disabled=data.canDetail===false;
      const box=document.createElement('section');box.className='archery-detail';box.id=`archery-detail-${item.id}`;box.hidden=true;
      box.setAttribute('aria-labelledby',title.id);
      const entry={item,title,meta,status,date,trigger:copy,box,expanded:false,loaded:false,loading:false,value:null};
      updateSummary(entry,item);detailRows.set(item.id,entry);
      copy.setAttribute('aria-expanded','false');copy.setAttribute('aria-pressed','false');copy.setAttribute('aria-controls',box.id);
      copy.addEventListener('click',()=>void toggleDetail(entry));
      const controls=document.createElement('div');controls.className='archery-actions';
      const approve=document.createElement('button');approve.type='button';approve.className='primary';
      updateAction(approve,item,data);
      // 每次点击读取当前行状态，避免轮询只更新文案却仍触发旧动作。
      approve.addEventListener('click',()=>{if(!approve.disabled&&!approve.hidden)void actRow(entry.item.status==='workflow_review_pass'?'execute':'approve',entry.item.id);});
      const reject=document.createElement('button');reject.type='button';updateAction(reject,item,data,'reject');
      reject.addEventListener('click',()=>{if(!reject.disabled&&!reject.hidden)void actRow('reject',entry.item.id);});
      approvalButtons.push({button:approve,id:item.id},{button:reject,id:item.id,operation:'reject'});controls.append(approve,reject);
      row.append(copy,controls,box);return row;
    });
    $('list').replaceChildren(...rows);
  }
  // 同屏逐行判断动作，结束等状态不显示按钮；未知审核结果也会阻止该工单进入执行。
  function updateAction(button,item,data,operation){
    const rejecting=operation==='reject',executing=!rejecting&&item?.status==='workflow_review_pass',valid=executing||item?.status==='workflow_manreviewing'&&item.reviewable!==false;
    const status=executing?(item?.executionStatus|| (item?.approvalStatus==='unknown'?'unknown':'')):item?.approvalStatus;
    const verify=data.verifyFirst?.[executing?'execute':rejecting?'reject':'approve'];
    const allowed=verify||(executing?data.canExecute:rejecting?data.canReject:data.canApprove);
    // 本行正在确认或等待结果时只锁本行，按钮显示处理中，其他工单不受影响。
    const working=item?pendingRows.get(item.id)||item.operating||'':'',mine=Boolean(working)&&(working==='reject')===rejecting;
    button.className=rejecting?'outline archery-reject':executing?'primary':'soft';
    button.hidden=!valid;
    button.disabled=Boolean(working)||!allowed||Boolean(status)||!valid;
    button.textContent=mine?'处理中…':rejecting?'审核拒绝':({unknown:'结果待核实',failed:'请刷新后核实',success:executing?'已请求执行':'已审核通过'})[status]||(executing?'执行':'审核通过');
    button.title=working?'等待本工单结果，其他工单可继续处理':status==='unknown'?'请核实此工单的处理结果':verify?'先在线核实工单，再逐笔确认':allowed?'每笔操作前需要单独确认':'请刷新列表，并确认全局配置开放对应工具';
  }
  function renderConnection(data){
    if(!data)return;connection=data;
    // 后台轮询只更新已保存状态，不能覆盖用户尚未提交的路径草稿。
    if(!connectionDirty)$('config-file').value=data.configFile;
    if(!connectionSeen)$('connection-options').open=!data.valid;
    connectionSeen=true;
    if(data.error)$('connection-feedback').textContent=data.error;
    else if(!connectionDirty){
      const allowed=data.permissions||{};
      $('connection-feedback').textContent=`工具权限：详情${allowed.detail?'已开放':'未开放'} · 通过${allowed.approve?'已开放':'未开放'} · 拒绝${allowed.reject?'已开放':'未开放'} · 执行${allowed.execute?'已开放':'未开放'}`;
    }
    updateConnectionControl();
  }
  function configurationChanged(){return !connection||$('config-file').value.trim()!==connection.configFile;}
  function updateConnectionControl(){
    // 已保存路径与实际连接结果分别判断，避免连接成功后仍提示再次保存。
    const changed=configurationChanged(),configured=Boolean(connection?.valid&&!changed),connected=configured&&latest?.state==='connected';
    $('save-config').textContent=connectionBusy?'连接中…':connected?'已连接':configured?'重新连接':'保存并连接';
    $('save-config').disabled=busy||latest?.busy||connectionBusy||connected;
    $('connection-state').textContent=changed&&connection?'未保存':connected?'已连接':connection?.valid?'已配置':'未配置';
  }
  async function invoke(name,value){const result=await window.whale.archery(name,value);if(result.error)throw new Error(result.error);return result.value;}
  function expandDetail(entry,value){
    entry.expanded=value;entry.box.hidden=!value;
    entry.trigger.setAttribute('aria-expanded',String(value));entry.trigger.setAttribute('aria-pressed',String(value));
  }
  function orderStatus(status){
    return ({workflow_manreviewing:'待人工审核',workflow_review_pass:'审核通过',workflow_finish:'已正常结束',workflow_abort:'已终止',
      workflow_timingtask:'定时执行',workflow_queuing:'排队中',workflow_executing:'执行中',workflow_autoreviewwrong:'自动审核失败',workflow_exception:'执行异常'})[status]||status;
  }
  function updateSummary({title,meta,status,date},item){
    title.textContent=`#${item.id} ${item.title}`;
    meta.textContent=[item.submitter&&`提交人：${item.submitter}`,item.instance&&`实例：${item.instance}`,item.database&&`数据库：${item.database}`].filter(Boolean).join(' · ');
    status.textContent=orderStatus(item.status)||'';
    status.setAttribute('data-status',item.status||'');
    date.textContent=item.createdAt||'';
    date.title=item.createdAt?`提交时间：${item.createdAt}`:'';
  }
  function detailMeta(data){
    const status=orderStatus(data.status);
    return [status&&`状态：${status}`,data.group&&`资源组：${data.group}`,data.instance&&`实例：${data.instance}`,data.database&&`数据库：${data.database}`].filter(Boolean).join(' · ');
  }
  function appendDetailContent(box,data){
    const meta=document.createElement('p');meta.className='archery-detail-meta';meta.textContent=detailMeta(data);box.append(meta);
    for(const [label,content] of [['SQL 内容',data.sql],['执行结果',data.execution]]){
      const heading=document.createElement('h3'),pre=document.createElement('pre');heading.textContent=label;pre.textContent=content||'暂无内容';box.append(heading,pre);
    }
    if(data.cached||data.cacheWarning){
      const hint=document.createElement('p');hint.className='wechat-hint';hint.textContent=data.cacheWarning||'详情已缓存，状态随列表更新。';box.append(hint);
    }
    return meta;
  }
  function showDetail(entry,data,message=''){
    const {box}=entry;box.replaceChildren();entry.more=entry.retry=entry.reload=entry.statusLine=null;
    if(message){
      const error=document.createElement('p');error.className='archery-detail-error';error.textContent=message;
      const retry=document.createElement('button');retry.type='button';retry.className='outline';retry.textContent='重试';
      retry.addEventListener('click',()=>void loadDetail(entry));entry.retry=retry;box.append(error,retry);
    }else if(data.needsConfirmation){
      const hint=document.createElement('p');hint.textContent=`详情约 ${Math.ceil(data.bytes/1024)} KB，完整加载前需要确认。`;
      const more=document.createElement('button');more.type='button';more.className='outline';more.textContent='加载完整详情';
      more.addEventListener('click',()=>void loadDetail(entry,true));entry.more=more;box.append(hint,more);
    }else{
      entry.statusLine=appendDetailContent(box,data);
      const reload=document.createElement('button');reload.type='button';reload.className='text-button';reload.textContent='重新加载详情';
      reload.addEventListener('click',()=>void loadDetail(entry,false,true));entry.reload=reload;box.append(reload);
    }
  }
  async function toggleDetail(entry){
    if(latest?.canDetail===false)return;
    const expanded=!entry.expanded;
    // 与邮件一致，一次只展开选中的记录；切换时保留其他工单已读取的详情。
    if(expanded)for(const other of detailRows.values())if(other!==entry)expandDetail(other,false);
    expandDetail(entry,expanded);
    if(entry.expanded&&!entry.loaded&&!entry.loading)await loadDetail(entry);
  }
  async function loadDetail(entry,large=false,force=false){
    // 详情按行读取，可同时展开其他工单或处理审核；同一行读取完成前不重复请求。
    if(busy||entry.loading||latest?.canDetail===false)return;
    entry.loading=true;expandDetail(entry,true);entry.box.textContent='正在读取工单详情…';render(latest);
    let data,message='';
    try{data=await invoke(large?'detail-large':force?'detail-refresh':'detail',entry.item.id);}
    catch(error){message=error.message;}
    finally{entry.loading=false;render(latest);await sync();}
    // 请求期间换账号、翻页或关闭模块后，迟到结果不得写回新行。
    if(detailRows.get(entry.item.id)!==entry)return;
    if(data?.cancelled)data=entry.value;
    // 主动重载失败时保留已显示的 SQL，仅补充失败说明，避免错误页面覆盖可用缓存。
    if(message&&entry.value&&!entry.value.needsConfirmation){data={...entry.value,cacheWarning:message};message='';}
    if(data){entry.value=data;entry.loaded=true;}
    showDetail(entry,data,message||(!data?'详情读取已取消。':''));
  }
  async function sync() {
    if(busy)return;
    const stamp=++sequence;
    try {const [data,source]=await Promise.all([invoke('snapshot'),invoke('connection')]);if(stamp===sequence){render(data);renderConnection(source);}}
    catch {if(stamp===sequence){$('error').textContent='无法读取工单列表状态，请稍后重试。';$('error').hidden=false;}}
  }
  async function act(name,value) {
    if(busy||latest?.refreshing)return;
    if(name==='set-review')switchingTo=value;
    sequence++;busy=true;actionError='';render(latest);
    if(switchingTo)$('count').textContent='正在读取'+$('filter-'+value).textContent+'…';
    try {latest=await invoke(name,value);}
    catch(error){actionError=error.message;}
    finally {switchingTo='';busy=false;render(latest);await sync();}
  }
  // 审核、拒绝、执行只锁定当前工单；确认框仍逐笔弹出，确认后不必等结果即可处理下一笔。
  async function actRow(name,id) {
    if(busy||pendingRows.has(id))return;
    pendingRows.set(id,name);actionError='';render(latest);
    try {const data=await invoke(name,id);sequence++;render(data);}
    catch(error){actionError=error.message;}
    finally {pendingRows.delete(id);render(latest);await sync();}
  }
  $('open-config').addEventListener('click',async()=>{
    try{await invoke('open-config');}catch(error){$('connection-feedback').textContent=error.message;}
  });
  function markPathDirty(){
    connectionDirty=configurationChanged();
    // 新选路径尚未连接，不继续展示上一次保存失败的旧错误。
    if(connectionDirty)$('connection-feedback').textContent='路径尚未保存，点击“保存并连接”生效。';
    else renderConnection(connection);
    updateConnectionControl();
  }
  $('config-file').addEventListener('input',markPathDirty);
  $('default-config').addEventListener('click',()=>{if(connection){$('config-file').value=connection.defaultFile;markPathDirty();}});
  $('choose-config').addEventListener('click',async()=>{
    if(busy||connectionBusy||latest?.busy)return;
    connectionBusy=true;render(latest);
    try{const file=await invoke('choose-config');if(file){$('config-file').value=file;markPathDirty();}}
    catch(error){$('connection-feedback').textContent=error.message;}
    finally{connectionBusy=false;render(latest);}
  });
  $('connection-form').addEventListener('submit',async event=>{
    event.preventDefault();if(busy||connectionBusy||latest?.busy)return;
    // 原路径连接失败时只重连，不重复写入同一配置；已连接时忽略重复提交。
    if(!configurationChanged()&&connection?.valid){if(latest?.state!=='connected')await act('refresh');return;}
    sequence++;busy=true;connectionBusy=true;render(latest);
    let saved=false;
    try{
      const source=await invoke('save-config',$('config-file').value.trim());
      connectionDirty=false;renderConnection(source);saved=true;
    }catch(error){$('connection-feedback').textContent=error.message;}
    finally{
      connectionBusy=false;busy=false;render(latest);
      // 保存失败时保留用户草稿和校验说明；成功后再同步连接结果。
      if(saved){
        await sync();
        if(latest?.state==='connected')$('connection-options').open=false;
        $('connection-feedback').textContent=latest?.error?`路径已保存，连接失败：${latest.error}`:'配置已保存，已按所选文件连接。';
      }
    }
  });
  let reviewPage=1,reviewBusy=false;
  const selected=new Map(),send=$('gitlab-send');
  const picker=$('gitlab-reviewers');
  let candidates=[],pickedReviewers=[],noReviewer=false,reviewerError='';
  const reviewerSelect=createSelectView({picker,trigger:$('reviewer-trigger'),label:$('reviewer-selected'),
    options:$('reviewer-options'),multiple:true,placeholder:'选择审核人',
    onChange:names=>{
      // 空字符串只用于下拉框的“无”，实际发送和存储均使用空名单。
      const clear=names.includes('')&&!noReviewer;
      pickedReviewers=clear?[]:candidates.filter(name=>names.includes(name));
      noReviewer=!pickedReviewers.length;
      updateSelection();
      void invoke('gitlab-save-reviewers',pickedReviewers).catch(reviewError);
    }});
  $('reviewer-config').addEventListener('click',async()=>{
    reviewerSelect.close();
    const locate=await confirmAction({owner:$('gitlab'),title:'飞书审核人配置',
      message:(reviewerError||'尚未配置审核人。')+'\n在工单列表所用的 TOML 中填写群成员的飞书 open_id 或 user_id，保存后刷新 MR 列表。\n\n[gitlab.feishu.reviewers]\n"张三" = "ou_example_1"\n"李四" = "ou_example_2"',
      confirmLabel:'在文件夹中显示'});
    if(locate)try{await invoke('open-config');}catch(error){reviewError(error);}
  });
  function updateSelection(){
    $('reviewer-config').hidden=candidates.length>0;
    const options=candidates.map(name=>({value:name,label:name}));
    if(candidates.length)options.unshift({value:'',label:'无'});
    reviewerSelect.render({items:options,value:noReviewer?['']:pickedReviewers,disabled:reviewBusy});
    send.disabled=reviewBusy||!selected.size||Boolean(reviewerError)||(candidates.length>0&&!pickedReviewers.length&&!noReviewer);
    send.textContent=`请求审核（${selected.size}）`;
  }
  send.addEventListener('click',async()=>{
    if(reviewBusy||!selected.size)return;
    reviewBusy=true;reviewError(null);updateSelection();
    const controls=[$('gitlab-refresh'),...$('gitlab').querySelectorAll('button:enabled,input:enabled')];
    for(const control of controls)control.disabled=true;
    $('gitlab-feedback').textContent='';
    try{
      const result=await invoke('gitlab-request',[...selected.keys()]);
      if(result){
        $('gitlab-feedback').textContent=`已向飞书群发送 1 张卡片，包含 ${selected.size} 条 MR。`;
        if(result.warning)reviewError(Error(result.warning));
        for(const {box,sent} of selected.values()){
          box.checked=false;
          sent.textContent='已发送';
        }
        selected.clear();
      }
    }catch(error){reviewError(error);}
    finally{
      reviewBusy=false;
      for(const control of controls)control.disabled=false;
      updateSelection();
    }
  });
  function reviewError(error){
    $('gitlab-error').hidden=!error;
    $('gitlab-error').textContent=error?.message||'';
  }
  function reviewNode(tag,className,text=''){
    const node=document.createElement(tag);node.className=className;node.textContent=text;return node;
  }
  function reviewRow(item){
    const row=reviewNode('article','mr-row'),approve=reviewNode('button','primary'),button=reviewNode('button','mr-summary');
    const project=reviewNode('span','mr-project',item.project.split('/').at(-1)),title=reviewNode('span','mr-title',(item.draft?'草稿 · ':'')+item.title);
    project.title=item.project;title.title=item.title;
    const identity=reviewNode('span','mr-identity');
    identity.append(project,reviewNode('span','mr-id','!'+item.iid));
    const target=reviewNode('span','mr-target '+(['main','master'].includes(item.target)?'mr-main':['test','uat'].includes(item.target)?'mr-test':''),item.target);
    target.title='目标分支 '+item.target;
    button.type='button';button.setAttribute('aria-expanded','false');
    const label=reviewNode('span','mr-label'),badge=reviewNode('span','mr-badge');
    label.append(badge,title);
    button.append(identity,label,reviewNode('span','mr-author',item.author),target);
    const detail=reviewNode('div','mr-detail'),stats=reviewNode('div','mr-stats'),link=reviewNode('a','mr-link',item.title);
    detail.hidden=true;detail.id='mr-'+item.key;button.setAttribute('aria-controls',detail.id);
    link.href=item.webUrl;link.title=item.title;stats.setAttribute('role','status');
    function showConflict(conflict){
      row.className=conflict===true?'mr-row mr-conflict':conflict===false?'mr-row mr-clear':'mr-row';
      badge.hidden=conflict===false;
      badge.textContent=conflict===true?'冲突':conflict===false?'':'未知';
      badge.title=conflict===true?'存在合并冲突':conflict===false?'':'冲突状态未知';
    }
    showConflict(item.conflict);
    const branches=reviewNode('div','mr-branches'),source=reviewNode('span','mr-source',item.source);
    source.title='源分支 '+item.source;
    branches.append(source,reviewNode('span','mr-arrow','→'),reviewNode('span',target.className,item.target));
    detail.append(link,branches,stats);
    let loading=false;
    button.addEventListener('click',async()=>{
      detail.hidden=!detail.hidden;button.setAttribute('aria-expanded',String(!detail.hidden));
      if(detail.hidden||loading)return;
      loading=true;stats.textContent='正在读取变更…';
      try{
        const data=await invoke('gitlab-detail',item.key);
        showConflict(data.conflict);
        stats.textContent=`变更文件 ${data.changes??'待统计'}`;
      }catch(error){stats.textContent=error.message;}
      finally{loading=false;}
    });
    link.addEventListener('click',async event=>{
      event.preventDefault();reviewError(null);
      try{await invoke('gitlab-open',item.key);}catch(error){reviewError(error);}
    });
    if(item.mine){
      const action=reviewNode('div','mr-request'),sent=reviewNode('span','mr-sent',item.requested?'已发送':'');
      const box=reviewNode('input','mr-select');
      box.type='checkbox';box.setAttribute('aria-label',`选择 ${item.project} !${item.iid} ${item.title}`);
      sent.id='mr-sent-'+item.key;
      box.setAttribute('aria-describedby',sent.id);
      box.addEventListener('change',()=>{
        if(box.checked)selected.set(item.key,{box,sent});else selected.delete(item.key);
        updateSelection();
      });
      action.append(box,sent);
      row.append(button,action,detail);return row;
    }
    approve.type='button';approve.className='primary';approve.textContent='审批通过';
    approve.addEventListener('click',async()=>{
      if(reviewBusy)return;
      reviewBusy=true;reviewError(null);updateSelection();
      const controls=[$('gitlab-refresh'),...$('gitlab').querySelectorAll('button:enabled,input:enabled')];
      for(const control of controls)control.disabled=true;
      $('gitlab-feedback').textContent='';
      try{
        if(await invoke('gitlab-approve',item.key)){
          row.remove();
          $('gitlab-count').textContent=String($('gitlab-list').childElementCount);
          $('gitlab-heading').hidden=!$('gitlab-list').childElementCount;
          $('gitlab-feedback').textContent=`已审批通过 ${item.project}!${item.iid}。`;
        }
      }catch(error){reviewError(error);}
      finally{reviewBusy=false;for(const control of controls)control.disabled=false;updateSelection();}
    });
    row.append(button,approve,detail);return row;
  }
  async function loadReviews(page){
    if(reviewBusy)return;
    reviewBusy=true;reviewError(null);
    selected.clear();candidates=[];pickedReviewers=[];noReviewer=false;reviewerError='';updateSelection();
    $('gitlab-refresh').disabled=$('gitlab-previous').disabled=$('gitlab-next').disabled=true;
    $('gitlab-feedback').textContent='';
    $('gitlab-heading').hidden=true;
    $('gitlab-status').textContent='正在读取 GitLab 合并请求…';
    $('gitlab-list').replaceChildren();$('gitlab-count').textContent=$('gitlab-page').textContent='';
    try{
      const result=await invoke('gitlab-reviews',page);
      reviewPage=result.page;
      candidates=result.reviewers||[];reviewerError=result.reviewerError||'';
      pickedReviewers=result.selectedReviewers||[];noReviewer=Boolean(result.noReviewer);
      if(reviewerError)reviewError(Error(reviewerError));
      $('gitlab-list').replaceChildren(...result.items.map(reviewRow));
      $('gitlab-heading').hidden=!result.items.length;
      const hint=result.items.some(item=>item.mine)?'勾选自己发起的 MR，可向飞书群请求审核。':'';
      $('gitlab-status').textContent=result.failed?`本页有 ${result.failed} 条无法核实。`:result.items.length?hint:'本页暂无待审批的 MR。';
      $('gitlab-count').textContent=String(result.items.length);
      $('gitlab-page').textContent=`来源第 ${reviewPage} 页${result.hasMore?' · 还有下一页':''}`;
      $('gitlab-previous').disabled=reviewPage<=1;$('gitlab-next').disabled=!result.hasMore;
    }catch(error){reviewPage=1;$('gitlab-status').textContent='';reviewError(error);}
    finally{reviewBusy=false;$('gitlab-refresh').disabled=false;updateSelection();}
  }
  for(const name of ['orders','gitlab']){
    const tab=$('to-'+name),gitlab=name==='gitlab';
    tab.addEventListener('click',()=>{
      if(!$(name).hidden)return;
      $('orders').hidden=$('refresh').hidden=gitlab;
      $('gitlab').hidden=$('gitlab-refresh').hidden=!gitlab;
      for(const id of ['orders','gitlab']){
        $('to-'+id).setAttribute('aria-selected',String(id===name));
        $('to-'+id).tabIndex=id===name?0:-1;
      }
      if(gitlab)void loadReviews(reviewPage);
    });
    tab.addEventListener('keydown',event=>{
      if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
      event.preventDefault();
      const next=$(event.key==='Home'||(event.key!=='End'&&gitlab)?'to-orders':'to-gitlab');
      next.click();next.focus();
    });
  }
  $('gitlab-refresh').addEventListener('click',()=>void loadReviews(reviewPage));
  $('gitlab-previous').addEventListener('click',()=>void loadReviews(reviewPage-1));
  $('gitlab-next').addEventListener('click',()=>void loadReviews(reviewPage+1));
  $('status').addEventListener('click',()=>{if(latest)void act('set-enabled',latest.enabled===false);});
  $('refresh').addEventListener('click',()=>void act('refresh'));
  $('previous').addEventListener('click',()=>void act('page',latest.page-1));
  $('next').addEventListener('click',()=>void act('page',latest.page+1));
  document.getElementById('nav-archery').addEventListener('click',()=>void sync());
  // 这里只查询主进程内存快照，真正的五分钟 MCP 请求不依赖页面是否可见。
  setInterval(()=>{if(!$('view').hidden)void sync();},2000);
}
