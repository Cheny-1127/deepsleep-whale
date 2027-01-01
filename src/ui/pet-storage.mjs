const tab=document.getElementById('pet-storage-tab');
const attention=document.getElementById('attention');
const categories=[
  ['pending','待处理'],
  ['working','执行中'],
  ['completed','已完成未读'],
  ['reminders','提醒'],
  ['subscriptions','订阅未读']
];
let press=null,received=false;
function render(data) {
  document.body.dataset.side=data.side;
  tab.classList.toggle('stored',data.stored);
  const {working,pending,completed,reminders,subscriptions}=data.counts;
  // 待处理优先，若同时有未读结果，蓝光在红光之后半圈跟进。
  tab.classList.toggle('working',working>0);
  tab.classList.toggle('mixed',pending>0&&completed>0);
  tab.dataset.rim=pending?'pending':completed?'completed':working?'working':'idle';
  attention.toggleAttribute('hidden',tab.dataset.rim==='idle');
  document.getElementById('reminders').toggleAttribute('hidden',!reminders);
  document.getElementById('subscriptions').toggleAttribute('hidden',!subscriptions);
  const active=categories.filter(([key])=>data.counts[key]>0);
  const summary=active.map(([key,name])=>name+' '+data.counts[key]).join(' · ');
  const hint=summary?summary+'。':'';
  tab.title=hint+'点击恢复鲸鱼娘，拖动可沿屏幕四边停靠';
  tab.setAttribute('aria-label',hint+'恢复鲸鱼娘');
}
function finish(restore=false) {
  if(!press)return;
  const previous=press;press=null;tab.classList.remove('dragging');
  window.whale.petStorageDrag('end');
  if(tab.hasPointerCapture(previous.id))tab.releasePointerCapture(previous.id);
  if(restore&&!previous.dragged)void window.whale.petStorage('restore');
}
tab.addEventListener('pointerdown',event=>{
  if(event.button!==0||press)return;
  press={id:event.pointerId,x:event.screenX,y:event.screenY,dragged:false};
  tab.setPointerCapture(event.pointerId);
  window.whale.petStorageDrag('start',{x:event.screenX,y:event.screenY});
});
tab.addEventListener('pointermove',event=>{
  if(!press||event.pointerId!==press.id)return;
  // 小幅手抖仍按点击处理；真正拖动后松手只吸边，不恢复人物。
  if(!press.dragged&&Math.hypot(event.screenX-press.x,event.screenY-press.y)<5)return;
  press.dragged=true;tab.classList.add('dragging');
  window.whale.petStorageDrag('move',{x:event.screenX,y:event.screenY});
});
tab.addEventListener('pointerup',event=>{if(event.pointerId===press?.id)finish(true);});
for(const name of ['pointercancel','lostpointercapture'])tab.addEventListener(name,()=>finish());
window.addEventListener('blur',()=>finish());
// 原生按钮的键盘点击没有 pointerup，单独保留 Enter / 空格恢复。
tab.addEventListener('click',event=>{if(event.detail===0)void window.whale.petStorage('restore');});
// 先订阅再读初始快照；已有实时推送时，不能让较晚返回的旧快照覆盖新状态。
window.whale.petStorageChanged(data=>{received=true;render(data);});
window.whale.petStorage('snapshot').then(data=>{if(!received)render(data);});
