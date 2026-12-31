// 只负责提醒展示和用户操作；已读、持久化和跳转结果均由主进程决定。
const $ = id => document.getElementById(id);

function questionLabel(item) {
  if(item.state==='approval')return '';
  if(item.state==='question')return '等待输入';
  return item.unanswered?`等待回答（${item.unanswered}）`:'';
}

// 预览随鼠标进入才读取，移出、收起或问题变化时同时丢弃 DOM 和尚未返回的请求。
function createQuestionPreview(shell) {
  const card=document.createElement('section');
  card.className='question-preview';card.hidden=true;card.setAttribute('aria-label','问题预览');
  shell.append(card);
  let showTimer,hideTimer,owner;
  function close() {
    clearTimeout(showTimer);clearTimeout(hideTimer);
    owner?.button.setAttribute('aria-expanded','false');
    owner=null;card.hidden=true;card.replaceChildren();
  }
  function leave() {clearTimeout(showTimer);clearTimeout(hideTimer);hideTimer=setTimeout(close,180);}
  async function show(button,item) {
    const request={button};owner=request;
    const questions=await window.whale.questionPreview(item.session_id,item.turn_id).catch(()=>[]);
    if(owner!==request)return;
    if(!button.isConnected||!questions.length){close();return;}
    const chat=document.createElement('header');chat.textContent=item.title;
    const body=document.createElement('div');body.className='question-body';body.tabIndex=0;
    questions.forEach((q,i)=>{
      const title=document.createElement('strong');
      title.textContent=(questions.length>1?`${i+1}. `:'')+(q?.question||'请打开原对话查看此问题');
      body.append(title);
      if(!q?.options.length)return;
      const list=document.createElement('ol');
      for(const option of q.options) {
        const row=document.createElement('li');row.textContent=option;list.append(row);
      }
      body.append(list);
    });
    const footer=document.createElement('footer');
    const open=document.createElement('button');open.textContent='打开对话 ↗';
    open.addEventListener('click',()=>button.click());
    footer.append(item.state==='question'?'等待你输入':'等待你回答，任务仍在执行',open);
    card.dataset.tone=button.dataset.tone;
    button.setAttribute('aria-expanded','true');
    card.replaceChildren(chat,body,footer);card.hidden=false;
  }
  function bind(button,item) {
    function enter() {
      clearTimeout(hideTimer);clearTimeout(showTimer);
      if(owner?.button===button)return;
      showTimer=setTimeout(()=>{close();void show(button,item);},220);
    }
    button.setAttribute('aria-expanded','false');
    button.addEventListener('pointerenter',enter);
    button.addEventListener('focus',enter);
    button.addEventListener('pointerleave',leave);
    button.addEventListener('blur',leave);
    button.addEventListener('click',close);
  }
  function keep(){clearTimeout(showTimer);clearTimeout(hideTimer);}
  card.addEventListener('pointerenter',keep);card.addEventListener('pointerleave',leave);
  card.addEventListener('focusin',keep);card.addEventListener('focusout',leave);
  window.addEventListener('blur',close);
  document.addEventListener('visibilitychange',close);
  return {bind,close};
}

function hourglass() {
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 16 16');svg.setAttribute('width','12');svg.setAttribute('height','12');svg.setAttribute('aria-hidden','true');
  svg.innerHTML='<path d="M4 2.5h8M4 13.5h8M5 2.5c.2 2.4 1.4 3.5 3 5.5-1.6 2-2.8 3.1-3 5.5M11 2.5c-.2 2.4-1.4 3.5-3 5.5 1.6 2 2.8 3.1 3 5.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>';
  return svg;
}
// 来源图标由项目自带，替换 assets/source-icons 下的文件即可；来源名仍保留在悬停和读屏文字中。
function sourceIcon(source) {
  const icon=document.createElement('img');icon.className='completion-source';icon.width=12;icon.height=12;icon.alt='';icon.draggable=false;
  icon.src=`../../assets/source-icons/${source}.svg`;
  return icon;
}
function reminderClock(text,ends) {
  const clock=document.createElement('span');clock.className='completion-reminder-clock';clock.append(hourglass());
  const label=document.createElement('span');label.className='completion-reminder-time';label.textContent=text;
  if(ends!=null)label.dataset.ends=String(ends);
  clock.append(label);return clock;
}
export function createReminderView({render,action,floating}) {
  const preview=floating?createQuestionPreview($('completion-shell')):null;
  let lastData;
  let reminderKey='';
  const runningReminders=new Set();
  async function processReminder(item) {
    const id=`${item.id}:${item.token}`;
    if(runningReminders.has(id))return;
    runningReminders.add(id);if(lastData)renderReminders(lastData);
    let failure='';
    try {
      const result=await window.whale.planner(item.processMinutes?'start':'complete',{id:item.id,token:item.token});
      if(result.error)throw Error(result.error);
      render(await window.whale.snapshot());
    }catch(error){failure=error.message||'未能处理提醒，请重试。';}
    finally {
      runningReminders.delete(id);if(lastData)renderReminders(lastData);
      if(failure){$('completion-error').textContent=failure;$('completion-error').hidden=false;}
    }
  }
  // 自动归档发现要覆盖 Obsidian 手改时在提醒里确认；覆盖前原文件由主进程备份，失败保留提醒以便重试。
  const resolvingConflicts=new Set();
  async function resolveConflict(item,choice) {
    if(resolvingConflicts.has(item.id))return;
    resolvingConflicts.add(item.id);if(lastData)renderReminders(lastData);
    let failure='';
    try {
      render(await window.whale.action('resolve-report-conflict',{id:item.id,choice}));
    }catch(error){failure=String(error.message||'').replace(/^Error invoking remote method '[^']+': (?:Error: )?/,'')||'没处理成功，再试一次？';}
    finally {
      resolvingConflicts.delete(item.id);if(lastData)renderReminders(lastData);
      if(failure){$('completion-error').textContent=failure;$('completion-error').hidden=false;}
    }
  }
  // 小屋和桌宠共用跳转反馈，失败时保留提醒，并恢复按钮以便重试。
  async function openReminder(value,button){
    const error=$(floating?'completion-error':'reminder-error');error.hidden=true;button.disabled=true;
    try {
      const result=await window.whale.openChat(value);
      if(result.error)throw Error(result.error);render(result.value);
    }catch(failure){error.textContent=failure.message||'没打开，再点一次试试？';error.hidden=false;}
    finally{button.disabled=false;}
  }
  function renderCompletionRows(notices,isBusy=false) {
    // 同一异步问题后台仍有工具事件，避免每个事件都重建行、打断阅读。
    const rowsKey=notices.map(item=>questionLabel(item)?[item.session_id,item.turn_id,item.title,item.state==='question',item.unanswered,item.questionRevision]:item);
    const key=JSON.stringify([isBusy,rowsKey,[...runningReminders],[...resolvingConflicts]]);
    if(key===reminderKey)return;
    preview.close();
    reminderKey=key;
    $('completion-error').hidden=true;
    const rows=$('completion-rows');
    const focused=document.activeElement?.dataset.noticeId;
    rows.replaceChildren(...notices.map(item=>{
      const wrapper=document.createElement('div');wrapper.setAttribute('role','listitem');
      const button=document.createElement('button');button.className='completion-row';
      if(item.kind==='report-conflict') {
        wrapper.className='completion-reminder-row report-conflict-row';
        const name=document.createElement('span');name.className='report-conflict-name';name.textContent=`${item.title} · ${item.foreign?'同名文件':'已手改'}`;
        name.title=`${item.title}${item.foreign?'在 Obsidian 中已有你自己建的同名文件':'在 Obsidian 中被手动改过'}，之后你又在鲸鱼娘里修改了。覆盖前原文件会备份到同目录的“归档备份”；保留则不写入。`;
        const busy=resolvingConflicts.has(item.id);
        const choice=(label,value,title)=>{const node=document.createElement('button');node.type='button';node.className='completion-row report-conflict-action';node.textContent=label;node.title=title;node.disabled=busy;node.dataset.noticeId=`report-conflict:${item.id}:${value}`;node.addEventListener('click',()=>void resolveConflict(item,value));return node;};
        wrapper.append(name,choice('覆盖','overwrite','备份 Obsidian 原文件后写入鲸鱼娘的内容'),choice('保留','keep','保留 Obsidian 中的内容，不写入'));
        return wrapper;
      }
      if(item.kind==='reminder') {
        wrapper.className='completion-reminder-row';wrapper.dataset.reminderId=item.id;wrapper.dataset.state=item.state;
        button.classList.add('completion-reminder-title');button.dataset.noticeId=`reminder:${item.id}:${item.token}`;button.title=item.title;
        const name=document.createElement('span');name.className='completion-reminder-name';name.textContent=item.title;button.append(name);
        const disabled=runningReminders.has(`${item.id}:${item.token}`);button.disabled=disabled;
        let clickTimer;
        function handleClick(event) {
          clearTimeout(clickTimer);if(event.detail>1)return;
          const run=()=>{if(wrapper.isConnected&&item.state==='waiting')void processReminder(item);};
          if(event.detail===0)run();else clickTimer=setTimeout(run,400);
        }
        button.addEventListener('click',handleClick);wrapper.addEventListener('dblclick',()=>{clearTimeout(clickTimer);void action('planner');});
        if(item.state==='processing') button.append(reminderClock('',item.processingEndsAt));
        else if(item.processMinutes) button.append(reminderClock(`${item.processMinutes} 分钟`));
        wrapper.append(button);
        return wrapper;
      }
      const isTask=Boolean(item.state);
      const question=isTask&&!isBusy?questionLabel(item):'';
      button.classList.toggle('pending-row',item.state==='approval');
      button.classList.toggle('question-row',Boolean(question));
      button.dataset.noticeId=isTask?item.session_id:item.id;
      button.textContent=question?`${question} · ${item.title}`:item.title;button.title=button.textContent;
      if(question) {
        const blocking=item.state==='question';
        button.dataset.tone=blocking?'input':'async';
        button.removeAttribute('title');
        button.setAttribute('aria-label',`${question} · ${item.title}${blocking?'':'，任务仍在执行'}`);
        const name=document.createElement('span');name.className='question-name';name.textContent=item.title;
        button.replaceChildren(name);
        if(notices.length>1) {
          const status=document.createElement('span');status.textContent=blocking?'等待输入':'待回答';button.prepend(status);
        }
        if(!blocking) {
          if(item.unanswered>1)button.append(`${item.unanswered} 题`);
          const bolt=document.createElementNS('http://www.w3.org/2000/svg','svg');
          bolt.setAttribute('viewBox','0 0 16 16');bolt.setAttribute('aria-hidden','true');
          bolt.innerHTML='<path fill="currentColor" d="M9.4 1 2.8 9h4.1l-.5 6 6.8-8H9z"/>';
          button.append(bolt);
        }
        preview.bind(button,item);
      } else if(item.source==='claude') {
        button.setAttribute('aria-label',item.title);
        const icon=sourceIcon('claude');
        // 图标缺失时退回文字前缀，不留下无法辨认来源的行。
        icon.addEventListener('error',()=>{button.textContent=item.title;});
        button.replaceChildren(icon,item.title.replace(/^Claude · /,''));
      }
      button.addEventListener('click',()=>void openReminder({sessionId:item.session_id,noticeId:isTask?undefined:item.id},button));
      wrapper.append(button);return wrapper;
    }));
    if(focused) ([...rows.querySelectorAll('button')].find(button=>button.dataset.noticeId===focused)||rows.querySelector('button'))?.focus();
  }
  function renderReminders(data) {
    lastData=data;
    // 各分类分别按同一阈值合并；定时提醒不混入聊天的待处理或执行中。
    const tasks=data.activity;
    const unread=tasks.unread||0;
    const summary=`${tasks.working} 个进行中 · ${tasks.pending} 个待处理`;
    if(floating) {
      const busy=data.execution?.count??tasks.working;
      const pending=data.execution?.pendingItems||(tasks.sessions||[]).filter(item=>item.pendingSince!=null||item.state==='approval').sort((a,b)=>(a.pendingSince??a.approvalSince??a.time)-(b.pendingSince??b.approvalSince??b.time));
      const reminders=data.execution?.reminderItems||[];
      const view=data.reminderView||(data.busyExpanded?'busy':pending.length?'pending':unread?'completed':busy?'busy':reminders.length?'reminders':'completed');
      const isBusy=view==='busy';
      const count=view==='pending'?pending.length:view==='reminders'?reminders.length:isBusy?busy:unread;
      const single=count===1;
      const autoExpanded=count>0&&count<=(data.shortcuts?.reminderCollapseThreshold??3);
      const expanded=Boolean((view==='pending'?data.pendingExpanded:view==='reminders'?data.remindersExpanded:isBusy?data.busyExpanded:data.completionExpanded)||autoExpanded);
      document.body.classList.toggle('single-completion',single&&expanded);
      document.body.classList.toggle('busy-expanded',isBusy);
      document.body.classList.toggle('completions-expanded',expanded);
      const singleCategory=[pending.length,reminders.length,unread,busy].filter(Boolean).length===1;
      const tone=pending.some(s=>s.state==='approval')?'approval':pending.some(s=>s.state==='question')?'input':'async';
      const label=pending.every(s=>s.state==='question')?'等待输入':tone==='async'?'待回答':'待处理';
      $('completion-shell').dataset.tone=tone;
      if(!expanded)preview.close();
      $('completion-shell').classList.toggle('single-category',singleCategory);
      $('completion-shell').hidden=!unread&&!pending.length&&!busy&&!reminders.length;
      $('pending-alert').hidden=!pending.length;
      $('pending-alert').textContent=`${label}：${pending.length}`;
      $('pending-alert').title=`查看待处理任务，按收到顺序排列${pending.length>(data.shortcuts?.reminderCollapseThreshold??3)?`，点击${expanded&&view==='pending'?'收起':'展开'}`:''}`;
      $('pending-alert').setAttribute('aria-controls','completion-bubble');
      $('planner-reminder-alert').hidden=!reminders.length;
      $('planner-reminder-alert').textContent=`提醒：${reminders.length}`;
      $('planner-reminder-alert').title=`查看定时提醒${reminders.length>(data.shortcuts?.reminderCollapseThreshold??3)?`，点击${expanded&&view==='reminders'?'收起':'展开'}`:''}`;
      $('planner-reminder-alert').setAttribute('aria-controls','completion-bubble');
      $('planner-reminder-alert').setAttribute('aria-expanded',String(expanded&&view==='reminders'));
      $('completion-alert').hidden=!unread;
      $('completion-bubble').hidden=!expanded;
      $('completion-alert').setAttribute('aria-expanded',String(expanded&&view==='completed'));
      $('busy-alert').setAttribute('aria-expanded',String(expanded&&isBusy));
      $('busy-alert').setAttribute('aria-controls','completion-bubble');
      $('unread-label').textContent=`已完成：${unread}`;
      $('busy-alert').hidden=!busy;
      $('busy-alert').textContent=`执行中：${busy}`;
      const latest=tasks.notices?.[0];
      $('completion-alert').title=unread>(data.shortcuts?.reminderCollapseThreshold??3) ? `${unread} 个任务完成，点击${expanded?'收起':'展开'}` : unread>1 ? `${unread} 个任务完成，点击下方任务打开对话` : latest ? `${latest.title} · 点击打开对话` : '';
      $('completion-alert').setAttribute('aria-controls','completion-bubble');
      $('completion-alert').dataset.action='open-completion';
      $('pending-alert').setAttribute('aria-expanded',String(expanded&&view==='pending'));
      for(const [id,category] of [['pending-alert','pending'],['completion-alert','completed'],['busy-alert','busy'],['planner-reminder-alert','reminders']])$(id).classList.toggle('selected-category',view===category&&expanded);
      const rows=view==='pending'?pending:view==='reminders'?reminders:isBusy?data.execution?.items||(tasks.sessions||[]).filter(item=>!item.unanswered&&['thinking','working'].includes(item.state)):tasks.notices||[];
      renderCompletionRows(rows,isBusy);
      for(const clock of $('completion-rows').querySelectorAll('[data-ends]')) {
        const seconds=Math.max(0,Math.ceil((Number(clock.dataset.ends)-Date.now())/1000));
        clock.textContent=`${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`;
      }
      return;
    }
    $('chat-summary').textContent=tasks.count ? summary : '尚未收到聊天事件';
    $('reminder-count').textContent=unread?`已完成：${unread}`:'暂无未读';
    $('reminder-error').hidden=!data.reminderError;
    $('reminder-error').textContent=data.reminderError||'';
    const key=JSON.stringify([tasks.notices,tasks.sessions]);
    if(key===reminderKey)return;
    reminderKey=key;
    const states={thinking:'思考中',working:'进行中',approval:'权限检查',completed:'本轮已结束',idle:'已停止'};
    function row(item,unread) {
      const element=document.createElement('div');element.className='chat-row';
      const text=document.createElement('div');text.className='chat-description';
      const title=document.createElement('strong');title.textContent=item.title;
      const detail=document.createElement('span');
      const question=questionLabel(item);
      const status=item.state==='question'?question:[states[item.state]||'已停止',question].filter(Boolean).join(' · ');
      detail.textContent=`${unread?'本轮已结束':status} · ${new Date(item.time).toLocaleTimeString('zh-CN')} · ${item.session_id.slice(-8)}`;
      text.append(title,detail);element.append(text);
      const open=document.createElement('button');open.textContent='打开聊天';
      open.disabled=!/^(cursor:|claude:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.session_id);
      open.addEventListener('click',()=>void openReminder({sessionId:item.session_id,noticeId:unread?item.id:undefined},open));
      element.append(open);
      if(unread) {
        const read=document.createElement('button');read.textContent='标为已读';
        read.dataset.noticeId=item.id;
        read.addEventListener('click',()=>action('read-notice',item.id));element.append(read);
      }
      return element;
    }
    // 标题只作为文本插入，不能把聊天标题当作 HTML 或命令执行。
    $('unread-list').replaceChildren(...(tasks.notices||[]).map(item=>row(item,true)));
    $('chat-list').replaceChildren(...(tasks.sessions||[]).map(item=>row(item,false)));
  }
  if(floating) {
    document.addEventListener('pointerdown',event=>{
      if((lastData?.completionExpanded||lastData?.busyExpanded||lastData?.pendingExpanded||lastData?.remindersExpanded)&&!event.target.closest('#completion-shell'))action('close-completions');
    });
    document.addEventListener('keydown',event=>{
      // 按实际展示状态响应键盘，自动展开的三条以内列表也支持方向键选择。
      if(!document.body.classList.contains('completions-expanded'))return;
      if(event.key==='Escape') { preview.close();action('close-completions');return; }
      if(event.target.closest('.question-preview'))return;
      if(!['ArrowDown','ArrowUp'].includes(event.key))return;
      const buttons=[...$('completion-rows').querySelectorAll('button')];
      if(!buttons.length)return;
      event.preventDefault();
      const index=buttons.indexOf(document.activeElement);
      buttons[(index+(event.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length].focus();
    });
  }
  return {render:renderReminders};
}
