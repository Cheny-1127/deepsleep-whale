'use strict';
const { app, ipcMain, Notification, shell, clipboard, net, safeStorage, dialog, powerMonitor, Menu, BrowserWindow, nativeImage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Activity } = require('../domain/activity.cjs');
const { Behavior } = require('../domain/behavior.cjs');
const SPECIAL_ACTIONS = require('../shared/special-actions.js');
const { createTitleReader, createCursorTitleReader } = require('../clients/chat-metadata.cjs');
const { startBridge, dataDirectory } = require('../hooks/bridge.cjs');
const nurture = require('../../vendor/nurture.cjs');
const {SOURCES,SOURCE_NAMES,sourceOf,sourceOfSession,eventName}=require('../shared/hook-events.cjs');
const {createHookSettings}=require('./hook-settings.cjs');
const {createWindows}=require('./windows.cjs');
const zone=require('../shared/time-zone.cjs');
const {createCursorChatOpener}=require('../clients/cursor-chat.cjs');
const {createClaudeChatOpener,createClaudeSessions}=require('../clients/claude-chat.cjs');
const {createCodexChatOpener}=require('../clients/codex-chat.cjs');
const {readClientPresence}=require('../clients/presence.cjs');
const {createCodexRuntime}=require('../clients/codex-runtime.cjs');
const {createWechatApi}=require('../channels/wechat-api.cjs');
const {createWechatStore}=require('../channels/wechat-store.cjs');
const {createWechatManager}=require('../channels/wechat-manager.cjs');
const {avatarFromImage}=require('../channels/wechat-profile.cjs');
const {createMailReceiver}=require('../channels/imap-mail.cjs');
const {createMailStore}=require('../channels/mail-store.cjs');
const {createArcheryPending}=require('../channels/archery-pending.cjs');
const {createArcheryCache}=require('../channels/archery-cache.cjs');
const {createArcheryConnection}=require('./archery-connection.cjs');
const {createArcheryConfirmation,createLargeDetailConfirmation}=require('./archery-confirmation.cjs');
const {createQuotaPanel}=require('../channels/quota-accounts.cjs');
const {createGroupUsage}=require('../channels/quota-group-usage.cjs');
const {createKeyUsage}=require('../channels/quota-key-usage.cjs');
const {createKeyGroups}=require('../channels/quota-key-groups.cjs');
const {readQuotaConfig}=require('./quota-config.cjs');
const {createShortcutSettings}=require('./shortcut-settings.cjs');
const {createSidebarSettings}=require('./sidebar-settings.cjs');
const {createModuleSettings}=require('./module-settings.cjs');
const {createModuleRuntime}=require('./module-runtime.cjs');
const {createPlanner}=require('./planner.cjs');
const {createWorkReports}=require('./work-reports.cjs');
const {createGitlabReviews}=require('../channels/gitlab-reviews.cjs');
const {createGitlabStore}=require('../reports/gitlab-store.cjs');
const {createAiStore}=require('../ai/store.cjs');
const {createAiService}=require('../ai/service.cjs');
const {createAiSessionStore}=require('../ai/session-store.cjs');
const {createAiSessions}=require('../ai/sessions.cjs');
const {createPetQuotaSettings}=require('./pet-quota-settings.cjs');
const {createPetQuota}=require('../channels/pet-quota.cjs');
const {createMessageSubscriptions}=require('../channels/message-subscriptions.cjs');
const {createSubscriptionTranslator}=require('../channels/subscription-translation.cjs');
const {createXSubscriptionReader}=require('./x-subscription-reader.cjs');
const QRCode=require('qrcode');

const dataDir = dataDirectory();
fs.mkdirSync(dataDir, { recursive: true });
app.setPath('userData', dataDir);
app.setName('鲸鱼娘');
if (!app.requestSingleInstanceLock()) { app.quit(); } else {
  const archeryConnection=createArcheryConnection({dataDir});
  const gitlabReviews=createGitlabReviews({settingsFile:path.join(dataDir,'gitlab-reviewers.json'),readConnection:archeryConnection.readGitlab,openExternal:url=>shell.openExternal(url)});
  const largeDetailConfirmation=createLargeDetailConfirmation();
  const archeryConfirmation=createArcheryConfirmation({getWindow:sender=>BrowserWindow.fromWebContents(sender),confirmLarge:largeDetailConfirmation.request});
  let bridge,wechat,mail,archery,quota,groupUsage,keyUsage,keyGroups,petQuota,subscriptions;
  let planner,plannerTimer,reports,ai,aiSessions;
  const plannerNotifications=new Map();
  let eventQueue=Promise.resolve();
  const cursorChats=createCursorChatOpener({openExternal:url=>shell.openExternal(url)});
  const claudeSessions=createClaudeSessions();
  const claudeChats=createClaudeChatOpener({openExternal:url=>shell.openExternal(url),find:id=>claudeSessions.find(id,true)});
  const codexChats=createCodexChatOpener({openExternal:url=>shell.openExternal(url)});
  let completionExpanded=false,busyExpanded=false,pendingExpanded=false,remindersExpanded=false,reminderView=null;
  let bridgeError = '';
  const behavior = new Behavior();
  const modules=createModuleSettings({dataDir});
  const runtime=(id,create,readers)=>createModuleRuntime({create,readers,enabled:modules.enabled(id)});
  const hooks=createHookSettings({dataDir,cwd:path.resolve(__dirname,'../../..'),onChange:broadcast});
  // 日程与工作报告按配置的业务时区计算日期，不跟随系统时区。
  zone.setTimeZone(hooks.settings.timeZone);
  const shortcuts=createShortcutSettings({dataDir});
  const sidebarSettings=createSidebarSettings({dataDir});
  const petQuotaSettings=createPetQuotaSettings({dataDir});
  const sourceStatus=Object.fromEntries(SOURCES.map(id=>[id,{lastReceivedAt:null,lastAcceptedAt:null,ignored:0}]));
  const titles=createTitleReader();
  const cursorTitles=createCursorTitleReader();
  const remindersFile=path.join(dataDir,'reminders.json');
  let savedReminders,reminderError='';
  try { savedReminders=JSON.parse(fs.readFileSync(remindersFile,'utf8')); } catch {}
  const clientRunning=Object.fromEntries(SOURCES.map(id=>[id,null]));
  let clientCheck;
  const activity = new Activity({sourceRunning:clientRunning,saved:savedReminders,resolveChat:id=>({cursor:cursorTitles,claude:claudeSessions,codex:titles})[sourceOfSession(id)].lookup(id),resolveRead:item=>({codex:titles,claude:claudeSessions})[sourceOf(item)]?.readReceipt(item)??null});
  const codexRuntime=createCodexRuntime({
    onState:state=>{
      // 和 Hook 使用同一队列；避免跨进程回调把旧审批状态写到新一轮。
      eventQueue=eventQueue.then(()=>{
        if(!canObserveCodexApproval())return;
        if(activity.syncCodexApproval(state)){behavior.task(activity.snapshot());broadcast();}
      }).catch(()=>{});
    },
    onReset:()=>{eventQueue=eventQueue.then(()=>activity.resetCodexApprovalObservations()).catch(()=>{});}
  });
  function saveReminders() {
    try {
      fs.writeFileSync(remindersFile+'.tmp',JSON.stringify(activity.exportState()),{mode:0o600});
      fs.renameSync(remindersFile+'.tmp',remindersFile);
      reminderError='';
    } catch { reminderError='提醒暂时无法保存，退出桌宠后可能丢失。'; }
  }
  nurture.setSaveDir(dataDir);
  nurture.load();

  const windows=createWindows({snapshot,performAction,timeZone:()=>zone.timeZone(),rankingSnapshot:id=>petQuota.rankingSnapshot(id),rankingRefresh:id=>petQuota.refreshRanking(id),rankingSelect:(groupId,id)=>petQuota.selectRankingGroup(groupId,id),collapseReminders:()=>{
    if(completionExpanded||busyExpanded||pendingExpanded||remindersExpanded) { completionExpanded=false;busyExpanded=false;pendingExpanded=false;remindersExpanded=false;broadcast(); }
  }});
  const {showPanel,showReminders,showPlanner}=windows;

  function syncPlannerNotifications() {
    const summary=planner?.summary();
    // 时段结束、开始处理或本轮 token 改变后主动撤回旧通知，避免系统通知中心留下失效入口。
    for(const [id,entry] of plannerNotifications)if(!modules.enabled('planner')||!summary?.notifications||(entry.finished?summary.now>=entry.windowEnd||!planner.isAllowed(entry.reminderId):!summary.active.some(item=>item.id===id&&item.token===entry.token&&item.state==='waiting'))) {
      entry.notice.close();plannerNotifications.delete(id);
    }
  }
  function tickPlanner() {
    try{if(modules.enabled('planner'))planner?.tick();}catch{/* 保存失败由快照显示，保留上次已落盘状态以便重试。 */}
    syncPlannerNotifications();broadcast();
  }

  // 客户端退出只隐藏提醒并清理实时任务，重新打开不会重放通知或成长。
  function refreshClients() {
    if(clientCheck)return clientCheck;
    clientCheck=readClientPresence().then(result=>{
      if(!result)return null; // 检测失败不是退出，保留上次有效状态。
      let changed=false,closed=false;
      for(const source of SOURCES) {
        clientRunning[source]=result[source];
        const update=activity.setSourceRunning(source,result[source]);
        changed=update||changed;closed=(update&&!result[source])||closed;
      }
      if(changed) {
        if(closed) {const tasks=activity.snapshot();behavior.task({...tasks,state:tasks.pending||tasks.working?tasks.state:'idle'});}
        broadcast();
      }
      return result;
    }).finally(()=>{clientCheck=null;});
    return clientCheck;
  }

  function executionSnapshot(tasks=activity.snapshot()) {
    // 需要确认是否覆盖 Obsidian 手改的报告并入桌宠“提醒”，在气泡里直接选择覆盖或保留。
    const reportConflicts=(modules.enabled('reports')?reports?.summary().archiveConflicts||[]:[]).map(item=>{
      const [start,end]=item.key.split('..'),name=item.variant==='ai'?'AI 周报':'周报';
      return {kind:'report-conflict',id:item.id,foreign:item.foreign,title:item.kind==='daily'?`${item.key.slice(5)} 日报`:end?`${start.slice(5)}～${end.slice(5)} ${name}`:`${start.slice(5)} 起${name}`};
    });
    const reminderItems=[...(modules.enabled('planner')?planner?.summary().active||[]:[]).map(item=>({...item,kind:'reminder'})),...reportConflicts];
    const items=tasks.sessions.filter(item=>!item.unanswered&&['thinking','working'].includes(item.state));
    const pendingItems=tasks.sessions.filter(item=>item.pendingSince!=null)
      .sort((a,b)=>a.pendingSince-b.pendingSince);
    return {items,count:items.length,pendingItems,pendingCount:pendingItems.length,reminderItems,reminderCount:reminderItems.length};
  }
  function snapshot() {
    // 两个窗口共享同一份主进程状态，避免小屋和悬浮桌宠各自计时、各自累计成长。
    const tasks = activity.snapshot();
    return { modules:modules.snapshot(),planner:planner?{...planner.summary(),...(!modules.enabled('planner')?{active:[],notifications:false}:{})}:null,execution:executionSnapshot(tasks),subscriptions:subscriptions?.summary()||null,trackingRows:modules.enabled('quota')?petQuotaSettings.snapshot().trackingConfigs.length:0, petVisible:windows.isPetVisible(),shortcuts:shortcuts.snapshot(),wechat:wechat?.snapshot()||null,hookAdapters:hooks.adapters,hookAvailability:hooks.availability,sourceStatus,codexApprovalSync:codexRuntime.snapshot(),clientRunning:{...clientRunning},completionExpanded, busyExpanded, pendingExpanded, remindersExpanded, reminderView, settings:hooks.settings, nurture: nurture.snapshot(), activity: tasks, ...behavior.snapshot(), bridge: Boolean(bridge), bridgeError, reminderError };
  }
  function canObserveCodexApproval() {
    return modules.enabled('hooks')&&hooks.settings.sources.codex&&hooks.settings.events.codex?.PermissionRequest!==false&&clientRunning.codex===true&&
      hooks.availability.codex.state==='checked'&&hooks.availability.codex.events.PermissionRequest?.available;
  }
  function broadcast() {
    // 阈值内自动展示；清除手动展开标记，避免再次超限时沿用旧状态。
    const tasks=activity.snapshot(),execution=executionSnapshot(tasks),threshold=shortcuts.snapshot().reminderCollapseThreshold;
    if (tasks.unread<=threshold) completionExpanded=false;
    if (execution.count<=threshold) busyExpanded=false;
    if (execution.pendingCount<=threshold) pendingExpanded=false;
    if (execution.reminderCount<=threshold) remindersExpanded=false;
    codexRuntime.setSessions(canObserveCodexApproval()
      ?tasks.sessions.filter(s=>sourceOf(s)==='codex'&&['working','thinking','approval','question'].includes(s.state)):[]);
    if((reminderView==='pending'&&!execution.pendingCount)||(reminderView==='reminders'&&!execution.reminderCount)||(reminderView==='completed'&&!tasks.unread)||(reminderView==='busy'&&!execution.count))reminderView=null;
    windows.broadcast(snapshot());
  }
  async function openChat(sessionId,noticeId) {
    // 跳转前重新确认客户端，避免点击旧提醒时把已经退出的应用重新唤起。
    const known=activity.sessions.has(sessionId)||activity.notices.some(item=>item.session_id===sessionId);
    const source=sourceOfSession(sessionId);
    if(!known)throw new Error('无法定位这个聊天');
    const running=await refreshClients();
    if(!running)throw new Error('暂时无法确认客户端是否运行，请稍后重试；提醒已保留。');
    if(!running[source])throw new Error(`${SOURCE_NAMES[source]} 已退出，提醒暂时隐藏，重新打开后恢复。`);
    if(source==='claude') {
      // 桌面端会话直接跳转；命令行和 IDE 会话没有可打开的页面，点击完成提醒只标为已读。
      const opened=await claudeChats.open(sessionId),unread=activity.notices.some(item=>item.id===noticeId&&item.session_id===sessionId);
      if(!opened&&!unread)throw new Error('这个会话不在 Claude 桌面端，请在原终端或 IDE 中查看。');
      if(unread) {activity.markRead(noticeId);saveReminders();}
    } else if(source==='cursor') {
      // 未命名或标题暂时读不到的聊天也可用深链接打开；仅子智能体会话不跳转。
      if(!known||cursorTitles.lookup(sessionId).kind==='other')throw new Error('无法定位这个 Cursor 聊天，可能已被删除。');
      await cursorChats.open(sessionId);
      if(activity.acknowledgeCursor(sessionId))saveReminders();
    } else {
      // 使用客户端深链接打开会话，不再通过辅助功能操作滚动控件。
      await codexChats.open(sessionId);
      if(activity.notices.some(item=>item.id===noticeId&&item.session_id===sessionId)) {
        activity.markRead(noticeId);saveReminders();
      }
    }
    broadcast();
  }
  ipcMain.handle('snapshot', () => snapshot());
  // 小屋按钮和右键菜单共用入口，统一动作锁定、成长和窗口同步。
  async function performAction(action, value) {
    if(['copy-hook-config','refresh-hooks','hook-source','hook-event'].includes(action)&&!modules.enabled('hooks'))throw Error('Hooks 模块已关闭，请先开启');
    // 连击只提交手势，实际动作以主进程已保存的白名单配置为准。
    if(action==='shortcut-double'||action==='shortcut-triple') {
      if(!modules.enabled('shortcuts'))return snapshot();
      const target=shortcuts.snapshot()[action==='shortcut-double'?'doubleClick':'tripleClick'];
      return target==='none'?snapshot():performAction(target);
    }
    if (['feed','pat','touch','happy','angry'].includes(action) || Object.hasOwn(SPECIAL_ACTIONS, action)) {
      if (behavior.interact(action)) {
        if (action === 'feed') nurture.feed(); else if (!Object.hasOwn(SPECIAL_ACTIONS, action)) nurture.pat();
      }
    } else if (action === 'demo') {
      // 演示只操作动画状态，不经过真实事件统计，也不增加工作成长值。
      behavior.setCycle(false); behavior.showDemo(value);
    } else if (action === 'cycle' && typeof value === 'boolean') {
      behavior.setCycle(value);
    } else if (action==='copy-hook-config') {
      const adapter=hooks.adapters.find(item=>item.id===value);
      if(!adapter)throw new Error('未知来源');
      clipboard.writeText(adapter.config);
    } else if (action==='refresh-hooks') {
      if(!SOURCES.includes(value))throw new Error('未知来源');
      await hooks.refresh(value);
    } else if (action==='hook-source'||action==='hook-event') {
      await hooks.update(value,action==='hook-event');
      if(!value.enabled&&action==='hook-source') {
        activity.pauseSource(value.source);
        const tasks=activity.snapshot();
        behavior.task({...tasks,state:tasks.pending||tasks.working?tasks.state:'idle'});
      }
    } else if (['sound', 'notifications', 'showPanelOnStartup'].includes(action) && typeof value === 'boolean') {
      hooks.setPreference(action,value);
    } else if (action === 'timeZone') {
      hooks.setPreference('timeZone',value);zone.setTimeZone(value);
      // 提醒时段按新时区重排，日程完成记录按新日期重新同步到日报。
      try{planner?.reschedule();}catch{}
      try{reports?.syncPlanner();}catch{}
    } else if (action === 'open-completion') {
      const tasks=activity.snapshot(),execution=executionSnapshot(tasks);
      const switching=(reminderView||(busyExpanded?'busy':execution.pendingCount?'pending':tasks.unread?'completed':execution.count?'busy':execution.reminderCount?'reminders':'completed'))!=='completed';
      reminderView='completed';busyExpanded=false;pendingExpanded=false;remindersExpanded=false;
      const count=tasks.notices.length;
      if(switching) {completionExpanded=count>shortcuts.snapshot().reminderCollapseThreshold;broadcast();return snapshot();}
      if(count>1) { completionExpanded=count>shortcuts.snapshot().reminderCollapseThreshold?!completionExpanded:false;broadcast();return snapshot(); }
      // 点击时读取最新提醒，避免界面刚更新时跳到旧对话；仅在跳转成功后标记对应条目。
      const latest=activity.snapshot().notices[0];
      if(latest) {
        try { await openChat(latest.session_id,latest.id); }
        catch(error) { reminderError=error.message;showReminders(); }
      } else showReminders();
    } else if(action==='open-pending') {
      const tasks=activity.snapshot(),execution=executionSnapshot(tasks);
      const switching=(reminderView||(busyExpanded?'busy':execution.pendingCount?'pending':tasks.unread?'completed':execution.count?'busy':execution.reminderCount?'reminders':'completed'))!=='pending';
      pendingExpanded=execution.pendingCount>shortcuts.snapshot().reminderCollapseThreshold&&(switching||!pendingExpanded);
      reminderView='pending';completionExpanded=false;busyExpanded=false;remindersExpanded=false;
    } else if(action==='open-planner-reminders') {
      const tasks=activity.snapshot(),execution=executionSnapshot(tasks);
      const switching=(reminderView||(busyExpanded?'busy':execution.pendingCount?'pending':tasks.unread?'completed':execution.count?'busy':execution.reminderCount?'reminders':'completed'))!=='reminders';
      remindersExpanded=execution.reminderCount>shortcuts.snapshot().reminderCollapseThreshold&&(switching||!remindersExpanded);
      reminderView='reminders';completionExpanded=false;busyExpanded=false;pendingExpanded=false;
    } else if (action === 'open-busy') {
      const tasks=activity.snapshot(),execution=executionSnapshot(tasks),busy=execution.items;
      // 默认分类与浮窗一致：待处理、已完成、执行中、提醒；切换分类先展示列表，不直接跳转。
      const switching=(reminderView||(busyExpanded?'busy':execution.pendingCount?'pending':tasks.unread?'completed':busy.length?'busy':execution.reminderCount?'reminders':'completed'))!=='busy';
      reminderView='busy';completionExpanded=false;pendingExpanded=false;remindersExpanded=false;
      if(switching) {busyExpanded=busy.length>shortcuts.snapshot().reminderCollapseThreshold;broadcast();return snapshot();}
      if(busy.length>1) busyExpanded=busy.length>shortcuts.snapshot().reminderCollapseThreshold?!busyExpanded:false;
      else if(busy.length===1) {
        busyExpanded=false;
        try { await openChat(busy[0].session_id); }
        catch(error) {reminderError=error.message;showReminders();}
      } else busyExpanded=false;
    } else if (action === 'close-completions') { completionExpanded=false;busyExpanded=false;pendingExpanded=false;remindersExpanded=false;reminderView=null; }
    else if (action === 'reminders') showReminders();
    else if (action === 'planner') showPlanner();
    else if (action === 'subscriptions-unread') {
      if(!modules.enabled('subscriptions'))throw Error('消息订阅已关闭，请先开启');
      windows.showSubscriptions();
    }
    else if (action === 'read-notice' && typeof value === 'string') { activity.markRead(value);saveReminders(); }
    else if (action === 'panel') showPanel();
    else if (action === 'resolve-report-conflict') {
      // 桌宠提醒里确认是否覆盖 Obsidian 手改；覆盖前原文件由工作报告备份。
      if(!modules.enabled('reports')||!reports)throw Error('工作报告已关闭，请先开启');
      await reports.action('resolve-archive-conflict',value);
    }
    else if (action === 'toggle-pet') windows.isPetVisible()?windows.hidePet():windows.showPet();
    else if (action === 'show-pet') windows.showPet();
    else if (action === 'hide-pet') windows.hidePet();
    else if (action === 'store-pet') await windows.storePet();
    else if (action === 'restore-pet') windows.showPet();
    else if (action === 'quit') app.quit();
    broadcast();
    return snapshot();
  }
  ipcMain.handle('action', (_event, action, value) => performAction(action, value));
  function applyModule(id,enabled){
    if(id==='quota'){
      // 先停止依赖额度数据的桌宠跟踪，再释放数据源；恢复时按相反顺序启动。
      if(!enabled){windows.closeQuotaOverlays();petQuota?.setModuleEnabled(false);}
      for(const item of [quota,groupUsage,keyUsage,keyGroups])item?.setModuleEnabled(enabled);
      if(enabled)petQuota?.setModuleEnabled(true);
    }else if(id==='archery'){
      if(!enabled){gitlabReviews.clear();archeryConfirmation.cancel();largeDetailConfirmation.cancel();}
      archery?.setModuleEnabled(enabled);
    }
    else if(id==='wechat')wechat?.setModuleEnabled(enabled);
    else if(id==='mail')mail?.setModuleEnabled(enabled);
    else if(id==='subscriptions')subscriptions?.setModuleEnabled(enabled);
    else if(id==='planner')tickPlanner();
    else if(id==='reports')reports?.setModuleEnabled(enabled);
    else if(id==='hooks'){
      if(enabled)for(const source of SOURCES)void hooks.refresh(source);
      else{
        for(const source of SOURCES)activity.pauseSource(source);
        const tasks=activity.snapshot();behavior.task({...tasks,state:tasks.pending||tasks.working?tasks.state:'idle'});
      }
    }
  }
  // 总开关只由小屋主框架修改；独立持久化，不重写各模块的内部偏好。
  ipcMain.handle('module-settings',(event,value)=>{
    if(!windows.isPanel(event.sender)||event.senderFrame!==event.sender.mainFrame)throw Error('仅允许在小屋配置模块');
    if(value===undefined)return modules.snapshot();
    const previous=modules.enabled(value?.id);
    try{
      // 落盘成功才切换后台；初始化失败时恢复原开关及运行态，避免界面与后台不一致。
      modules.update(value?.id,value?.enabled);
      try{applyModule(value.id,value.enabled);}catch(error){modules.update(value.id,previous);applyModule(value.id,previous);throw error;}
      broadcast();return {value:snapshot()};
    }catch(error){return {error:error.message||'模块开关保存失败，请重试。'};}
  });
  // 仅允许桌宠主框架按需获取当前等待的问题，不随定时快照广播正文。
  ipcMain.handle('question-preview',(event,sessionId,turnId)=>{
    if(!windows.isPet(event.sender)||event.senderFrame!==event.sender.mainFrame)return [];
    return activity.questionPreview(sessionId,turnId);
  });
  ipcMain.handle('open-chat',async(event,value)=>{
    // 仅允许小屋和桌宠的主页面跳转；返回可展示的错误，打开失败不消耗提醒。
    if((!windows.isPanel(event.sender)&&!windows.isPet(event.sender))||event.senderFrame!==event.sender.mainFrame)return {error:'不允许打开聊天'};
    try {await openChat(value?.sessionId,value?.noticeId);broadcast();return {value:snapshot()};}
    catch(error){return {error:error.message||'聊天未能打开，请重试。'};}
  });
  // 完整工作备注仅由小屋读取；桌宠只接收当前提醒及受限的处理动作。
  ipcMain.handle('planner',(event,name,value)=>{
    const panel=windows.isPanel(event.sender),pet=windows.isPet(event.sender);
    if((!panel&&!pet)||event.senderFrame!==event.sender.mainFrame)throw Error('不允许访问日程备忘');
    if(!planner)return {error:'日程备忘正在初始化'};
    if(!modules.enabled('planner')&&name!=='snapshot')return {error:'日程备忘已关闭，请先开启'};
    if(!panel&&!['start','complete'].includes(name))return {error:'仅允许在小屋管理日程备忘'};
    try{
      const result=planner.action(name,value);
      if(pet&&name==='start') {
        reminderView='reminders';pendingExpanded=false;completionExpanded=false;busyExpanded=false;
        remindersExpanded=executionSnapshot().reminderCount>shortcuts.snapshot().reminderCollapseThreshold;broadcast();
      }
      return {value:panel?result:planner.summary()};
    }
    catch(error){return {error:error.message};}
  });
  // 菜单布局仅允许小屋主框架读写，悬浮桌宠与子框架不能修改。
  ipcMain.handle('sidebar-settings',(event,value)=>{
    if(!windows.isPanel(event.sender)||event.senderFrame!==event.sender.mainFrame)throw new Error('仅允许在小屋整理菜单');
    return value===undefined?sidebarSettings.snapshot():sidebarSettings.update(value);
  });
  // 工作正文、仓库路径和归档权限仅开放给小屋主页面，拒绝桌宠和子框架调用。
  ipcMain.handle('work-reports',async(event,name,value)=>{
    if(!windows.isPanel(event.sender)||event.senderFrame!==event.sender.mainFrame)throw Error('仅允许在小屋管理工作报告');
    if(!reports)return {error:'工作报告正在初始化'};
    try{
      if(name==='pick-directory'){
        if(!modules.enabled('reports'))throw Error('工作报告已关闭，请先开启');
        const selected=await dialog.showOpenDialog({title:'选择工作报告使用的目录',properties:['openDirectory']});
        return {value:{path:selected.canceled?'':selected.filePaths[0]}};
      }
      return {value:await reports.action(name,value)};
    }catch(error){return {error:error.message||'工作报告操作未完成，请重试。'};}
  });
  // 全局 AI 密钥仅由主进程持有；配置操作只开放给小屋主框架，不暴露任意模型调用。
  ipcMain.handle('ai-settings',async(event,name,value)=>{
    if(!windows.isPanel(event.sender)||event.senderFrame!==event.sender.mainFrame)throw Error('仅允许在小屋配置 AI');
    if(!ai)return {error:'AI 配置正在初始化'};
    try{
      if(name==='snapshot')return {value:ai.snapshot()};
      if(name==='save'){const saved=ai.save(value);windows.notifyAiSessions();return {value:saved};}
      if(name==='clear'){const saved=ai.clear();windows.notifyAiSessions();return {value:saved};}
      if(name==='models')return {value:await ai.listModels(value)};
      if(name==='cancel-models'){ai.cancelModels();return {value:{ok:true}};}
      if(name==='test')return {value:await ai.test(value)};
      if(name==='cancel-test'){ai.cancelTest();return {value:{ok:true}};}
      throw Error('不支持的 AI 配置操作');
    }catch(error){return {error:error.message};}
  });
  // 私人对话不进入桌宠快照或广播；仅小屋主框架可以查看及主动发送。
  ipcMain.handle('ai-sessions',async(event,name,value)=>{
    if(!windows.isPanel(event.sender)||event.senderFrame!==event.sender.mainFrame)throw Error('仅允许在小屋管理 AI 会话');
    if(!aiSessions)return {error:'AI 会话正在初始化'};
    try{
      if(name==='copy-id'){const session=aiSessions.get(value?.id);clipboard.writeText(session.id);return {value:{ok:true}};}
      return {value:await aiSessions.action(name,value)};
    }catch(error){return {error:error.message};}
  });
  ipcMain.handle('shortcut-settings',(event,value)=>{
    if(!windows.isPanel(event.sender)||event.senderFrame!==event.sender.mainFrame)throw new Error('仅允许在小屋配置快捷操作');
    if(!modules.enabled('shortcuts'))throw Error('快捷操作已关闭，请先开启');
    shortcuts.update(value);
    if(typeof value==='object'){busyExpanded=false;completionExpanded=false;pendingExpanded=false;remindersExpanded=false;}
    broadcast();return snapshot();
  });
  ipcMain.handle('wechat', async(event,name,value)=>{
    if(!windows.isPanel(event.sender)||event.senderFrame!==event.sender.mainFrame)throw new Error('仅允许在小屋配置微信');
    if(!wechat)throw new Error('微信接入正在初始化');
    if(!modules.enabled('wechat'))return {error:'微信接入已关闭，请先开启'};
    if(name==='pick-directory') {
      const result=await dialog.showOpenDialog({properties:['openDirectory']});
      return {path:result.canceled?'':result.filePaths[0]};
    }
    try{return {value:await wechat.action(name,value)};}
    catch(error){return {error:error.message};}
  });
  // 邮箱列表、正文和主动查看密码仅开放给小屋主框架，不向桌宠窗口或子框架暴露。
  ipcMain.handle('mail',async(event,name,value)=>{
    if(!windows.isPanel(event.sender)||event.senderFrame!==event.sender.mainFrame)throw new Error('仅允许在小屋读取邮箱');
    if(!mail)return {error:'邮箱接入正在初始化'};
    if(!modules.enabled('mail')&&name!=='snapshot')return {error:'邮箱接收已关闭，请先开启'};
    try{return {value:name==='snapshot'?mail.snapshot():await mail.action(name,value)};}catch(error){return {error:error.message};}
  });
  // 订阅正文只向小屋主框架开放；远程采集页没有 preload，也不能借用此通道。
  ipcMain.handle('message-subscriptions',async(event,name,value)=>{
    if(!windows.isPanel(event.sender)||event.senderFrame!==event.sender.mainFrame)throw Error('仅允许在小屋查看消息订阅');
    if(!subscriptions)return {error:'消息订阅正在初始化'};
    if(!modules.enabled('subscriptions')&&name!=='snapshot')return {error:'消息订阅已关闭，请先开启'};
    try {
      let result;
      switch(name) {
        case 'snapshot':result=subscriptions.snapshot();break;
        case 'add':result=subscriptions.add(value);break;
        case 'set-enabled':result=subscriptions.setEnabled(value);break;
        case 'set-remark':result=subscriptions.setRemark(value);break;
        // 推荐理由与关注状态独立，未关注时也允许保存。
        case 'set-recommendation-reason':result=subscriptions.setRecommendationReason(value);break;
        case 'remove':result=subscriptions.remove(value);break;
        case 'clear-cache':result=subscriptions.clearCache();break;
        case 'mark-read':result=subscriptions.markRead(value);break;
        case 'delete-post':result=subscriptions.deletePost(value);break;
        case 'refresh':result=await subscriptions.refresh();break;
        case 'translate':result=await subscriptions.translate(value);break;
        case 'copy-menu': {
          // 只根据账号和消息 ID 读取本地原文或译文，忽略页面传入的正文；折叠时也复制完整内容。
          const post=subscriptions.snapshot().posts.find(p=>p.username===value?.username && p.id===value?.id);
          if(!post)throw Error('消息不存在。');
          const text=value.translation===true ? post.translation?.text : post.text;
          if(typeof text!=='string' || !text)throw Error('没有可复制的内容。');
          // 右键仅打开菜单，用户选择后才写入纯文本剪贴板，不改变阅读进度或页面状态。
          Menu.buildFromTemplate([{label:'复制内容',click:()=>clipboard.writeText(text)}])
            .popup({window:BrowserWindow.fromWebContents(event.sender)});
          break;
        }
        case 'open-post':
          await shell.openExternal(subscriptions.postUrl(value));
          result=subscriptions.markRead(value);break;
        case 'open-profile': {
          const account=subscriptions.snapshot().accounts.find(a=>a.username===value);
          if(!account)throw Error('订阅账号不存在。');
          await shell.openExternal(`https://x.com/${account.username}`);result=subscriptions.snapshot();break;
        }
        default:throw Error('不支持的订阅操作');
      }
      return {value:result};
    }catch(error){return {error:error.message};}
  });
  // Archery 仅向小屋主框架开放，逐笔审批由主进程发起应用内确认。
  ipcMain.handle('archery',async(event,name,value)=>{
    if(!windows.isPanel(event.sender)||event.senderFrame!==event.sender.mainFrame)throw new Error('仅允许在小屋查看工单列表');
    if(!archery)return {error:'工单列表正在初始化'};
    if(name==='connection')return {value:archeryConnection.snapshot(archery.snapshot().orderType)};
    // 回复只接受原小屋页面的一次性令牌，重复、过期或其他窗口的回复均不生效。
    if(name==='confirm-approval')return {value:archeryConfirmation.reply(event.sender,value)};
    if(name==='confirm-large-detail')return {value:largeDetailConfirmation.reply(event.sender,value)};
    if(!modules.enabled('archery')&&name!=='snapshot')return {error:'工单列表已关闭，请先开启'};
    try{
      if(name==='gitlab-reviews')return {value:await gitlabReviews.list(value)};
      if(name==='gitlab-save-reviewers')return {value:gitlabReviews.saveReviewers(value)};
      if(name==='gitlab-request')return {value:await gitlabReviews.requestReview(value,(items,reviewers)=>archeryConfirmation.request(event.sender,items,{operation:name,reviewers}))};
      if(name==='gitlab-detail')return {value:await gitlabReviews.detail(value)};
      if(name==='gitlab-open')return {value:await gitlabReviews.open(value)};
      if(name==='gitlab-approve')return {value:await gitlabReviews.approve(value,item=>archeryConfirmation.request(event.sender,item,{operation:name}))};
      if(name==='approval-detail')return {value:await archeryConfirmation.detail(event.sender,value)};
      if(name==='open-config'){
        const file=archeryConnection.snapshot().configFile;
        if(!fs.existsSync(file))throw Error('配置文件不存在，请先选择包含 Archery MCP 的 TOML 文件。');
        // 只定位文件，不调用系统默认编辑器，避免 .toml 关联到 Cursor 时意外启动 IDE。
        shell.showItemInFolder(file);
        return {value:true};
      }
      if(name==='choose-config'){
        const chosen=await dialog.showOpenDialog({title:'选择工单列表配置文件',defaultPath:archeryConnection.snapshot().configFile,properties:['openFile'],filters:[{name:'TOML 配置',extensions:['toml']}]});
        return {value:chosen.canceled?null:chosen.filePaths[0]||null};
      }
      if(name==='save-config'){
        if(archery.snapshot().busy)throw Error('正在处理工单，请完成当前操作后切换配置。');
        const connection=archeryConnection.save(value);gitlabReviews.clear();
        // 当前没有在途请求，刷新时重新读取配置并丢弃旧账号连接。
        await archery.action('refresh');
        return {value:connection};
      }
      return {value:await archery.action(name,value,['approve','reject','execute'].includes(name)?(item,preview)=>archeryConfirmation.request(event.sender,item,preview):name==='detail-large'?(item,signal)=>largeDetailConfirmation.request(event.sender,item,signal):undefined)};
    }catch(error){return {error:error.message};}
  });
  // 额度页只读网关已保存的快照，token 不进入渲染进程，也不刷新上游额度。
  ipcMain.handle('quota',async(event,name,value)=>{
    if(!windows.isPanel(event.sender)||event.senderFrame!==event.sender.mainFrame)throw new Error('仅允许在小屋查看额度');
    if(!quota)return {error:'额度页面正在初始化'};
    if(!modules.enabled('quota')&&name!=='snapshot')return {error:'API 额度已关闭，请先开启'};
    if(!['snapshot','refresh','set-refresh','set-interval','set-list','remove-account'].includes(name))return {error:'不支持的额度操作'};
    try{return {value:name==='set-interval'?quota.setRefreshInterval(value):name==='set-list'?quota.setListSettings(value):name==='set-refresh'?quota.setRefreshEnabled(value):name==='remove-account'?quota.removeAccount(value):name==='refresh'?await quota.refresh():quota.snapshot()};}catch(error){return {error:error.message};}
  });
  ipcMain.handle('quota-group',async(event,name,value)=>{
    if(!windows.isPanel(event.sender)||event.senderFrame!==event.sender.mainFrame)throw new Error('仅允许在小屋查看分组用量');
    if(!modules.enabled('quota')&&!['snapshot','keys-snapshot','key-groups-snapshot'].includes(name))return {error:'API 额度已关闭，请先开启'};
    if(['key-groups-snapshot','key-groups-open','key-groups-search','key-groups-select','key-groups-refresh','key-groups-refresh-favorites','key-groups-refresh-favorite','key-groups-set-favorite','key-groups-set-note','key-groups-set-expanded','key-groups-switch'].includes(name)) {
      if(!keyGroups)return {error:'Key 分组正在初始化'};
      try{return {value:name==='key-groups-set-favorite'?keyGroups.setFavorite(value):name==='key-groups-set-note'?keyGroups.setNote(value):name==='key-groups-refresh-favorite'?await keyGroups.refreshFavorite(value):name==='key-groups-refresh-favorites'?await keyGroups.refreshFavorites():name==='key-groups-set-expanded'?keyGroups.setExpanded(value):name==='key-groups-search'?await keyGroups.search(value):name==='key-groups-select'?await keyGroups.select(value):name==='key-groups-refresh'?await keyGroups.refresh():name==='key-groups-open'?await keyGroups.open():name==='key-groups-switch'?await keyGroups.switchGroup(value):keyGroups.snapshot()};}
      catch(error){return {error:error.safe?error.message:'无法操作 Key 分组，请刷新后重试。'};}
    }
    if(['keys-snapshot','keys-open','keys-search','keys-select','keys-refresh','keys-set-expanded'].includes(name)) {
      // Key 消费与用户排行共用受限 IPC 入口，但账号选择、缓存及刷新流程互相独立。
      if(!keyUsage)return {error:'Key 用量正在初始化'};
      try{return {value:name==='keys-set-expanded'?keyUsage.setExpanded(value):name==='keys-search'?await keyUsage.search(value):name==='keys-select'?await keyUsage.select(value):name==='keys-refresh'?await keyUsage.refresh():name==='keys-open'?await keyUsage.open():keyUsage.snapshot()};}
      catch{return {error:'无法读取 Key 用量，请稍后重试。'};}
    }
    if(!groupUsage)return {error:'分组用量正在初始化'};
    if(!['snapshot','open','refresh','select','set-expanded'].includes(name))return {error:'不支持的分组用量操作'};
    try{return {value:name==='set-expanded'?groupUsage.setExpanded(value):name==='select'?await groupUsage.select(value):name==='refresh'?await groupUsage.refresh(value):name==='open'?await groupUsage.open():groupUsage.snapshot()};}
    catch{return {error:'无法读取分组用量，请检查组 ID 后重试。'};}
  });
  ipcMain.handle('pet-quota',async(event,name,value)=>{
    const panel=windows.isPanel(event.sender),pet=windows.isPet(event.sender);
    if((!panel&&!pet)||event.senderFrame!==event.sender.mainFrame)throw Error('不允许读取桌宠额度');
    if(!petQuota)return {error:'桌宠额度正在初始化'};
    if(!modules.enabled('quota'))return name==='snapshot'?{value:{tracking:null,extraTrackings:[]}}:{error:'API 额度已关闭，请先开启'};
    if(name==='remove-empty-config'&&pet) {
      try {
        // 桌宠仅能移除未绑定账号的副配置；重新校验，避免旧界面误删已配置的条目。
        if(!Number.isSafeInteger(value)||value<2||petQuota.accountIdFor(value)!==null)throw Error('只能删除尚未选择账号的副配置');
        petQuota.deleteConfig(value);
      }catch(error){return {error:error.message};}
    } else if(['update','update-config','copy-config','delete-config'].includes(name)) {
      if(!panel)throw Error('仅允许在小屋修改流量跟踪配置');
      try {
        if(name==='copy-config')petQuota.copyConfig(value ?? 'primary');
        else if(name==='delete-config')petQuota.deleteConfig(value);
        else if(name==='update-config')petQuota.updateConfig(value?.id,value?.patch);
        else {
          if(value?.accountId!=null&&!quota.snapshot().accounts.some(account=>account.id===value.accountId))throw Error('请选择有效账号');
          if(value&&Object.keys(value).some(key=>['trackingConfigs','nextConfigId'].includes(key)))throw Error('请使用配置操作');
          petQuota.updateSettings(value);
        }
      }catch(error){return {error:error.message};}
    } else if(name==='ranking'&&pet) {
      try {petQuota.rankingSnapshot(value ?? 'primary');await windows.toggleRanking(value ?? 'primary');return {value:true};}catch(error){return {error:error.message};}
    } else if(name==='refresh'&&pet) {
      try{return {value:await petQuota.refresh(value ?? 'primary')};}catch(error){return {error:error.message};}
    } else if(name==='choose-account'&&pet) {
      try {
        // 副配置选择窗只列出可用账号；主配置保留完整选择范围。
        const id=value ?? 'primary',selected=petQuota.accountIdFor(id),accounts=petQuota.availableAccounts(id);
        if(!accounts.length)throw Error(quota.snapshot().accounts.length ? '没有可用的跟踪账号，其他账号已被配置占用' : '暂无可选账号，请先在 API 额度中同步账号');
        if(accounts.length===1)return {value:petQuota.snapshot(),message:'哎呀，其他账号都在展示啦，暂时没得换咯～'};
        const accountId=await windows.chooseTrackingAccount(accounts,selected);
        return {value:accountId===null?petQuota.snapshot():petQuota.selectAccount(accountId,id)};
      }catch(error){return {error:error.message};}
    } else if(name!=='snapshot')return {error:'不支持的桌宠额度操作'};
    const data=petQuota.snapshot();
    // 完整账号选项由小屋和独立选择窗读取；人物窗口只拿选中账号和排行前五。
    if(panel)data.accounts=quota.snapshot().accounts.map(({id,name})=>({id,name}));
    return {value:data};
  });
  app.on('before-quit', () => { archeryConfirmation.cancel();largeDetailConfirmation.cancel();subscriptions?.close();petQuota?.close();keyGroups?.close();keyUsage?.close();groupUsage?.close();quota?.close();archery?.close();mail?.close();wechat?.close();codexRuntime.close();bridge?.close(); titles.close();cursorTitles.close(); });
  app.whenReady().then(async () => {
    ai=createAiService({store:createAiStore({dataDir,safeStorage}),fetchImpl:(url,options)=>net.fetch(url,options)});
    aiSessions=createAiSessions({store:createAiSessionStore({dataDir,safeStorage}),ai,onChange:()=>windows.notifyAiSessions()});
    app.once('before-quit',()=>{aiSessions.close();ai.close();});
    // 先确认客户端运行状态，再过滤临时会话、同步已读，避免清掉退出时暂存的提醒。
    await refreshClients();
    activity.reconcile(titles.readState());
    if(savedReminders)saveReminders();
    windows.start({showPanelOnStartup:hooks.settings.showPanelOnStartup});
    planner=createPlanner({dataDir,onChange:()=>{syncPlannerNotifications();reports?.syncPlanner();broadcast();},onDue:(item,preferences)=>{
      if(preferences.notifications&&Notification.isSupported()) {
        const notice=new Notification({title:'deepsleep · 日程提醒',body:item.title+(item.processMinutes?` · 准备好后开始处理 ${item.processMinutes} 分钟`:' · 完成后再开始下一轮'),silent:true});
        notice.on('click',showPlanner);plannerNotifications.set(item.id,{notice,token:item.run.token});notice.show();
      }
      if(preferences.sound)windows.chime();
    },onFinished:(item,preferences)=>{
      if(preferences.notifications&&Notification.isSupported()) {
        const key=item.id+':finished';plannerNotifications.get(key)?.notice.close();
        const notice=new Notification({title:'deepsleep · 处理结束',body:`${item.title} · ${item.processMinutes} 分钟处理已结束，下一轮已安排。`,silent:true});
        notice.on('click',showPlanner);plannerNotifications.set(key,{notice,finished:true,reminderId:item.id,windowEnd:item.run.windowEnd});notice.show();
      }
      if(preferences.sound)windows.chime();
    }});
    reports=createWorkReports({dataDir,getTasks:()=>planner.snapshot().tasks,onChange:broadcast,gitlabStore:createGitlabStore({dataDir,safeStorage}),fetchImpl:(url,options)=>net.fetch(url,options),gitlabFetchImpl:globalThis.fetch,ai});
    reports.setModuleEnabled(modules.enabled('reports'));reports.start();
    const resumeReports=()=>void reports.runScheduled();powerMonitor.on('resume',resumeReports);
    app.once('before-quit',()=>{reports.close();powerMonitor.removeListener('resume',resumeReports);});
    // 计时统一由主进程推进；关闭小屋不影响进度，唤醒时立即按持久化状态补算。
    tickPlanner();plannerTimer=setInterval(tickPlanner,1000);
    powerMonitor.on('resume',tickPlanner);
    app.once('before-quit',()=>{clearInterval(plannerTimer);powerMonitor.removeListener('resume',tickPlanner);for(const {notice} of plannerNotifications.values())notice.close();plannerNotifications.clear();});
    wechat=runtime('wechat',()=>createWechatManager({dataDir,store:createWechatStore({dataDir,safeStorage}),
      normalizeAvatar:bytes=>avatarFromImage(bytes,nativeImage),
      api:createWechatApi({fetchImpl:(url,options)=>net.fetch(url,options)}),
      makeQr:text=>QRCode.toDataURL(text,{width:256,margin:2,errorCorrectionLevel:'M'}),onChange:broadcast}));
    wechat.start();
    // 邮件提醒只包含数量，正文、主题和发件人不进入系统通知或桌宠广播。
    mail=runtime('mail',()=>createMailReceiver({store:createMailStore({dataDir,safeStorage}),onNew:count=>{
      if(hooks.settings.notifications&&Notification.isSupported()) {
        const notice=new Notification({title:'deepsleep · 邮箱',body:`收到 ${count} 封新邮件，打开小屋查看。`,silent:!hooks.settings.sound});
        notice.on('click',showPanel);notice.show();
      }
    }}));
    mail.start();
    archery=createArcheryPending({initialReview:'pending',readConfig:archeryConnection.read,cache:createArcheryCache({dataDir,safeStorage}),settingsFile:path.join(dataDir,'archery.json')});
    archery.setModuleEnabled(modules.enabled('archery'));
    archery.start();
    // 启动时统一读取地址和凭据，三个区块保持同一来源；修改 .env 后需重启。
    const quotaOptions={...readQuotaConfig(),dataDir,fetchImpl:(url,options)=>net.fetch(url,options)};
    quota=runtime('quota',()=>createQuotaPanel(quotaOptions));
    groupUsage=runtime('quota',()=>createGroupUsage(quotaOptions),['snapshot','dailySnapshot']);
    keyUsage=runtime('quota',()=>createKeyUsage(quotaOptions));
    keyGroups=runtime('quota',()=>createKeyGroups({...quotaOptions,searchUsers:query=>keyUsage.search(query),onChanged:value=>keyUsage.updateKeyGroup(value)}));
    petQuota=runtime('quota',()=>createPetQuota({settings:petQuotaSettings,quota,groups:groupUsage}));petQuota.start();
    subscriptions=runtime('subscriptions',()=>createMessageSubscriptions({dataDir,readPosts:createXSubscriptionReader(),
      translateText:createSubscriptionTranslator({fetchImpl:(url,options)=>net.fetch(url,options)}),onChange:broadcast}),['snapshot','summary']);
    subscriptions.start();
    // 休眠期间不积压轮询；唤醒只补查已到期账号，正常的一小时节奏保持不变。
    powerMonitor.on('resume',()=>{if(modules.enabled('subscriptions'))void subscriptions.checkDue();});
    if(modules.enabled('hooks'))for(const source of SOURCES)void hooks.refresh(source);
    try {
      const acceptEvent = event => {
        // 先校验和去重，再更新动作、成长和通知，防止重复 Stop 产生多次副作用。
        const source=sourceOf(event),status=sourceStatus[source];
        status.lastReceivedAt=Date.now();
        if(!modules.enabled('hooks')||!hooks.settings.sources[source]) {status.ignored++;broadcast();return;}
        if(hooks.settings.events[source]?.[eventName(event)]===false||hooks.availability[source].state!=='checked'||!hooks.availability[source].events[eventName(event)]?.available) {
          status.ignored++;
          // 结束和工具返回仍清理跟踪，避免关闭提醒后卡在工作中；不产生完成、成长或通知。
          if(['Stop','Interrupt','SessionEnd','PostToolUse'].includes(event.hook_event_name)) {
            activity.pauseSession(event.session_id,event.turn_id);
            const tasks=activity.snapshot();behavior.task({...tasks,state:tasks.pending||tasks.working?tasks.state:'idle'});
          }
          broadcast();return;
        }
        const previous=activity.sessions.get(event.session_id);
        const accepted = activity.accept(event);
        if (!accepted) return;
        status.lastAcceptedAt=Date.now();
        if(['Stop','UserPromptSubmit'].includes(accepted.hook_event_name))saveReminders();
        if(clientRunning[source]===false) {broadcast();return;}
        const tasks=activity.snapshot();
        behavior.task(tasks);
        // 首次等待输入或新增异步问题时切回待处理，后续工具事件不打断手动切换。
        if((accepted.state==='question'&&previous?.state!=='question')||
          (accepted.unanswered||0)>(previous?.unanswered||0)) {
          reminderView='pending';busyExpanded=false;completionExpanded=false;remindersExpanded=false;
        }
        // completed 仅代表一轮回复结束，不代表任务整体成功或测试通过。
        if (accepted.state === 'completed') {
          nurture.workCompleted();
          // 其他聊天的完成事件不盖住仍在等待的提问。
          if(!tasks.sessions.some(s=>s.state==='question'||s.unanswered)) {
            const staying=reminderView==='completed';
            reminderView='completed';busyExpanded=false;pendingExpanded=false;remindersExpanded=false;
            if(!staying)completionExpanded=false;
          }
        }
        if (accepted.state==='completed' || accepted.hook_event_name==='PermissionRequest') {
          const remaining=tasks.sessions.filter(s=>s.pendingSince!=null||['working','thinking'].includes(s.state)).length;
          const text = accepted.state === 'completed'
            ? `「${accepted.title}」本轮已结束 · ${remaining ? `还有 ${remaining} 个聊天在进行` : '当前没有其他活动聊天'}${tasks.pending ? `（${tasks.pending} 个待处理）` : ''}`
            : `「${accepted.title}」有操作进入权限检查，可能需要你确认。`;
          if (hooks.settings.notifications && Notification.isSupported()) {
            const notice = new Notification({ title: `deepsleep · ${SOURCE_NAMES[source]} 提醒`, body: text, silent: !hooks.settings.sound });
            const completionId=accepted.state==='completed'?tasks.notices[0]?.id:undefined;
            notice.on('click', () => openChat(accepted.session_id,completionId).catch(error=>{reminderError=error.message;showReminders();broadcast();})); notice.show();
          }
          if (hooks.settings.sound) windows.chime();
        }
        broadcast();
      };
      bridge = await startBridge(dataDir, event => {
        // 排队检测并接收，避免异步进程查询改变 Hook 的到达顺序。
        eventQueue=eventQueue.then(async()=>{await refreshClients();acceptEvent(event);}).catch(()=>{bridgeError='事件处理失败，请重试。';broadcast();});
      },packet=>cursorChats.receive(packet));
    } catch (error) { bridgeError = error.message; }
    broadcast();
    setInterval(broadcast, 200);
    // 每三秒定时检测，减少反复启动 ps 的开销；启动、接收 Hook 和跳转前仍即时检测。
    setInterval(()=>void refreshClients(),3000);
    setInterval(()=>{
      if(!modules.enabled('hooks'))return;
      const before=activity.snapshot();
      // 同步明确的子代理标记和 Codex 已读；Cursor 上次选中项不用于推断已读。
      if(activity.reconcile(titles.readState())) {
        const tasks=activity.snapshot();
        // 仅活动计数变化才校准动画，避免普通已读同步重播完成动画；清理不产生通知或成长。
        if(tasks.working!==before.working||tasks.pending!==before.pending)behavior.task({...tasks,state:tasks.pending||tasks.working?tasks.state:'idle'});
        saveReminders();broadcast();
      }
    },1000);
    setInterval(() => { nurture.tick(10); broadcast(); }, 10 * 60 * 1000);
  });
}
