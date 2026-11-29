import {reportMarkdownHtml} from './report-markdown.mjs';
import {createViewToggle,viewToggleHtml} from './report-view-toggle.mjs';

export function createWeekHistoryView({container,request,onContinue,onRemove,onReplace}){
  const dialog=document.createElement('dialog');dialog.id='report-week-history-dialog';dialog.className='ui-dialog';dialog.setAttribute('aria-labelledby','report-week-history-heading');
  dialog.innerHTML=`<header class="report-week-history-header"><h2 id="report-week-history-heading">历史周报</h2><div class="report-actions"><button id="report-week-history-refresh" class="outline" type="button">刷新</button><button id="report-week-history-close" class="outline" type="button">关闭</button></div></header>
    <p id="report-week-history-note" class="report-note" role="status"></p><p id="report-week-history-error" class="ui-alert" role="alert" hidden></p>
    <div class="report-week-history-body"><div id="report-week-history-list" class="report-week-history-list" role="group" aria-label="历史周报列表"></div>
      <section id="report-week-history-reader" class="report-week-history-reader" aria-labelledby="report-week-history-title" hidden><div class="report-week-history-header"><h3 id="report-week-history-title"></h3><div class="report-actions"><button id="report-week-history-revise" class="outline" type="button" hidden>重新生成</button><button id="report-week-history-continue" class="outline" type="button">从这份之后汇总</button><button id="report-week-history-remove" class="outline ui-danger-action" type="button" hidden>删除草稿</button></div></div><p id="report-week-history-origin" class="report-note"></p>
        <div class="report-view-bar"><div id="report-week-history-versions" class="ui-tabs" role="tablist" aria-label="同一周期的周报版本"></div>${viewToggleHtml('report-week-history-view-toggle')}</div>
        <article id="report-week-history-preview" class="report-markdown" tabindex="0"></article><div id="report-week-history-source" hidden><textarea id="report-week-history-markdown" class="report-preview" readonly aria-label="历史周报 Markdown 源码"></textarea></div>
      </section></div>`;
  // 重新生成单独成窗：先写改进方向，结果与当前稿对照查看，满意后才替换。
  const revise=document.createElement('dialog');revise.id='report-week-revise-dialog';revise.className='ui-dialog';revise.setAttribute('aria-labelledby','report-week-revise-heading');
  revise.innerHTML=`<h2 id="report-week-revise-heading">重新生成 AI 周报</h2><p id="report-week-revise-period" class="report-note"></p>
    <label class="report-field">改进方向<textarea id="report-week-revise-direction" rows="3" maxlength="2000" placeholder="例如：功能交付更精简，同一业务合并为一条；下周计划写得更具体。"></textarea></label>
    <p class="report-note">只按方向调整措辞、侧重和结构，不会添加工作记录中没有的事实。生成结果不会自动保存。</p><p id="report-week-revise-error" class="ui-alert" role="alert" hidden></p>
    <section id="report-week-revise-result" class="report-week-revise-result" aria-label="重新生成结果" hidden><div class="report-view-bar"><div class="ui-tabs" role="tablist" aria-label="对照查看"><button id="report-week-revise-next-tab" type="button" role="tab" aria-selected="true" aria-controls="report-week-revise-preview">新结果</button><button id="report-week-revise-current-tab" type="button" role="tab" aria-selected="false" aria-controls="report-week-revise-preview" tabindex="-1">当前稿</button></div>${viewToggleHtml('report-week-revise-view-toggle')}</div>
      <article id="report-week-revise-preview" class="report-markdown" tabindex="0"></article><div id="report-week-revise-source" hidden><textarea id="report-week-revise-markdown" class="report-preview" readonly aria-label="对照内容 Markdown 源码"></textarea></div></section>
    <div class="report-dialog-actions"><button id="report-week-revise-cancel" class="outline" type="button">取消</button><button id="report-week-revise-generate" class="primary" type="button">生成</button><button id="report-week-revise-replace" class="primary" type="button" hidden>替换当前 AI 周报</button></div>`;
  container.append(dialog,revise);
  const $=name=>dialog.querySelector('#report-week-history-'+name),sourceName=item=>item.source==='draft'?(item.variant==='ai'?'AI 周报草稿':'应用草稿'):'Obsidian';
  const view=createViewToggle({button:$('view-toggle'),preview:$('preview'),source:$('source')});
  // 同一起止日期的草稿与归档合并为一条，阅读区用版本页签切换；列表顺序沿用后端的日期倒序。
  const periodKey=item=>item.start+'|'+item.end;
  let items=[],groups=[],selected='',current=null,listTicket=0,readTicket=0,acting=false;
  $('continue').hidden=!onContinue;
  const r=name=>revise.querySelector('#report-week-revise-'+name);
  let revising=null,result=null,compare='next',reviseTicket=0,generating=false;
  const reviseView=createViewToggle({button:r('view-toggle'),preview:r('preview'),source:r('source')});
  function reviseError(text=''){r('error').textContent=text;r('error').hidden=!text;}
  function showCompare(name){
    compare=name;const markdown=name==='next'?result.content:revising.content;
    r('preview').innerHTML=reportMarkdownHtml(markdown);r('markdown').value=markdown;r('preview').scrollTop=r('markdown').scrollTop=0;
    for(const tab of ['next','current']){const active=tab===name;r(tab+'-tab').setAttribute('aria-selected',String(active));r(tab+'-tab').tabIndex=active?0:-1;}
  }
  function reviseState(){
    r('generate').disabled=generating;r('direction').readOnly=generating;r('replace').disabled=generating;
    r('generate').textContent=generating?'生成中…':result?'按方向再生成':'生成';r('generate').className=result?'outline':'primary';r('replace').hidden=!result;
  }
  function openRevise(){
    if(!current)return;revising=current;result=null;generating=false;++reviseTicket;
    r('period').textContent=`${current.start} ～ ${current.end} · 基于当前 AI 周报草稿`;r('result').hidden=true;reviseError();reviseState();revise.showModal();r('direction').focus();
  }
  async function generate(){
    const direction=r('direction').value.trim();if(!direction){reviseError('请先填写改进方向');r('direction').focus();return;}
    const ticket=++reviseTicket;generating=true;reviseError();reviseState();
    try{
      const value=await request('revise-ai-week',{id:revising.id,direction});if(ticket!==reviseTicket||!revise.open)return;
      result=value;r('result').hidden=false;showCompare('next');reviseView.show('preview');
    }catch(failure){if(ticket===reviseTicket&&revise.open)reviseError(failure.message);}
    finally{if(ticket===reviseTicket){generating=false;reviseState();}}
  }
  async function replace(){
    if(!result||generating||!onReplace)return;generating=true;reviseState();reviseError();
    try{if(await onReplace({id:revising.id,start:revising.start,end:revising.end,revision:result.revision})){revise.close();await refresh();}}
    catch(failure){if(revise.open)reviseError(failure.message);}
    finally{generating=false;if(revise.open)reviseState();}
  }
  r('generate').addEventListener('click',()=>void generate());r('replace').addEventListener('click',()=>void replace());r('cancel').addEventListener('click',()=>revise.close());
  // 关闭窗口后丢弃仍在路上的结果；后端只暂存最近一次结果，不会写入草稿。
  revise.addEventListener('close',()=>{++reviseTicket;generating=false;result=null;});
  for(const name of ['next','current'])r(name+'-tab').addEventListener('click',()=>{if(result)showCompare(name);});
  r('next-tab').parentElement.addEventListener('keydown',event=>{if(!result||!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;event.preventDefault();const name=event.key==='Home'?'next':event.key==='End'?'current':compare==='next'?'current':'next';showCompare(name);r(name+'-tab').focus();});
  $('revise').addEventListener('click',()=>openRevise());
  function error(text=''){$('error').textContent=text;$('error').hidden=!text;}
  function versionNames(group){
    const names=group.map(item=>item.source==='obsidian'&&/(^|[\\/])AI[\\/]/.test(item.relative||'')?'Obsidian · AI':sourceName(item));
    return names.map((name,index)=>names.filter(other=>other===name).length>1?name+' '+(names.slice(0,index+1).filter(other=>other===name).length):name);
  }
  function renderVersions(item){
    const group=groups.find(group=>group.some(other=>other.id===item.id))||[item],names=versionNames(group);
    $('versions').hidden=group.length<2;
    $('versions').replaceChildren(...group.map((other,index)=>{
      const tab=document.createElement('button'),active=other.id===item.id;tab.type='button';tab.role='tab';tab.dataset.id=other.id;tab.textContent=names[index];
      tab.setAttribute('aria-selected',String(active));tab.setAttribute('aria-controls','report-week-history-preview');tab.tabIndex=active?0:-1;
      tab.addEventListener('click',()=>{if(other.id!==selected)void read(other);});return tab;
    }));
  }
  function markSelection(){const key=items.find(item=>item.id===selected);for(const button of $('list').children)button.setAttribute('aria-pressed',String(Boolean(key)&&button.dataset.period===periodKey(key)));}
  async function read(item){
    const ticket=++readTicket;current=null;selected=item.id;markSelection();renderVersions(item);error();$('reader').hidden=true;
    try{
      const report=await request('read-week',{id:item.id});if(ticket!==readTicket||!dialog.open)return;
      current=report;$('remove').hidden=report.source!=='draft'||!onRemove;$('revise').hidden=report.source!=='draft'||report.variant!=='ai'||!onReplace;$('title').textContent=`${report.start} ～ ${report.end}`;$('origin').textContent=sourceName(report)+(report.relative?' · '+report.relative:'');
      // 阅读时隐藏元数据和本应用归档标记；源码保留完整原文，不把笔记中的 HTML 当作页面执行。
      const body=report.content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/,'').replace(/^<!-- deepsleep:weekly:20\d{2}-\d{2}-\d{2}(?:\.\.20\d{2}-\d{2}-\d{2})?:(?:start|end) -->\r?$/gm,'');
      $('preview').innerHTML=reportMarkdownHtml(body);$('markdown').value=report.content;view.show('preview');$('reader').hidden=false;
      $('preview').scrollTop=$('markdown').scrollTop=0;
    }catch(failure){if(ticket===readTicket&&dialog.open)error(failure.message);}
  }
  async function refresh(){
    const ticket=++listTicket;++readTicket;current=null;error();$('refresh').disabled=true;$('reader').hidden=true;$('note').textContent='正在读取历史周报…';$('list').replaceChildren();
    try{
      const result=await request('list-weeks');if(ticket!==listTicket||!dialog.open)return;
      items=result.items;groups=[];const byPeriod=new Map();
      for(const item of items){const key=periodKey(item);if(!byPeriod.has(key)){byPeriod.set(key,[]);groups.push(byPeriod.get(key));}byPeriod.get(key).push(item);}
      $('note').textContent=[items.length?`${groups.length} 个周期${groups.length===items.length?'':` · ${items.length} 份`} · 按日期倒序`:'暂无历史周报。保存过的草稿和 Obsidian 周报会显示在这里。',result.note,result.limited?'仅显示部分记录，可在 Obsidian 查看其余周报。':''].filter(Boolean).join(' · ');
      $('list').replaceChildren(...groups.map(group=>{
        const [first]=group,button=document.createElement('button');button.type='button';button.className='outline report-week-history-item';button.dataset.period=periodKey(first);
        const range=document.createElement('strong'),source=document.createElement('span'),title=document.createElement('span');
        range.textContent=`${first.start} ～ ${first.end}`;source.textContent=versionNames(group).join(' · ');title.textContent=first.title;title.className='report-week-history-label';
        // 再次点击同一周期保留当前版本；切到其他周期时默认打开排在最前的版本。
        button.append(range,source,title);button.addEventListener('click',()=>{if(!group.some(item=>item.id===selected))void read(first);});return button;
      }));
      const item=items.find(item=>item.id===selected)||items[0];if(item)await read(item);else selected='';
    }catch(failure){if(ticket===listTicket&&dialog.open){$('note').textContent='';error(failure.message);}}
    finally{if(ticket===listTicket)$('refresh').disabled=false;}
  }
  document.getElementById('report-history-week').addEventListener('click',()=>{dialog.showModal();void refresh();});
  $('refresh').addEventListener('click',()=>void refresh());$('close').addEventListener('click',()=>dialog.close());
  async function act(work){
    if(!current||acting)return;acting=true;$('continue').disabled=$('remove').disabled=true;error();
    try{await work(current);}catch(failure){if(dialog.open)error(failure.message);}finally{acting=false;$('continue').disabled=$('remove').disabled=false;}
  }
  $('continue').addEventListener('click',()=>{if(onContinue)void act(async item=>{if(await onContinue(item))dialog.close();});});
  $('remove').addEventListener('click',()=>{if(onRemove)void act(async item=>{if(await onRemove(item))await refresh();});});
  dialog.addEventListener('close',()=>{++listTicket;++readTicket;});
  $('versions').addEventListener('keydown',event=>{
    if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;event.preventDefault();
    const tabs=[...$('versions').children],index=tabs.findIndex(tab=>tab.dataset.id===selected);if(index<0)return;
    const next=tabs[event.key==='Home'?0:event.key==='End'?tabs.length-1:(index+(event.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length];
    const item=items.find(item=>item.id===next.dataset.id);if(item&&item.id!==selected)void read(item).then(()=>$('versions').querySelector(`[data-id="${CSS.escape(item.id)}"]`)?.focus());
  });
}
