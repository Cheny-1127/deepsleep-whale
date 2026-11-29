// 小屋页面使用的业务时区：初始值来自主进程加载页面时的参数，之后随状态广播更新；不跟随系统时区。
let zone=new URLSearchParams(globalThis.location?.search||'').get('tz')||'Asia/Shanghai';
const formats=new Map();
export const uiTimeZone=()=>zone;
// 返回 true 表示时区变化，调用方据此重新计算“今天”。
export function setUiTimeZone(value){
  if(typeof value!=='string'||!value||value===zone)return false;
  try{new Intl.DateTimeFormat('en-US',{timeZone:value});}catch{return false;}
  zone=value;formats.clear();globalThis.dispatchEvent?.(new CustomEvent('whale-time-zone-changed',{detail:value}));return true;
}
// 以业务时区格式化；options 与 Intl.DateTimeFormat 相同。
export function formatIn(time,options,locale='zh-CN'){
  const key=locale+JSON.stringify(options);let format=formats.get(key);
  if(!format){format=new Intl.DateTimeFormat(locale,{...options,timeZone:zone});formats.set(key,format);}
  return format.format(new Date(time));
}
export const dateKeyIn=(time=Date.now())=>formatIn(time,{year:'numeric',month:'2-digit',day:'2-digit'},'sv-SE');
// 业务时区某日中午的时间戳，用于按日期回推星期等纯日历显示。
export function noonOf(date){
  const [y,m,d]=date.split('-').map(Number),wall=Date.UTC(y,m-1,d,12);
  const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:zone,hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}).formatToParts(new Date(wall)).filter(p=>p.type!=='literal').map(p=>[p.type,Number(p.value)]));
  return wall-(Date.UTC(parts.year,parts.month-1,parts.day,parts.hour,parts.minute)-wall);
}
