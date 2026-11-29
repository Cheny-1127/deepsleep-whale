'use strict';
// 日程与工作报告统一使用的业务时区，不跟随系统时区；默认北京时间。
// 日期字符串（YYYY-MM-DD）的加减与星期只做纯日历计算，具体时刻再按所选时区换算。
const DEFAULT_TIME_ZONE='Asia/Shanghai';
let current=DEFAULT_TIME_ZONE;
const formatters=new Map();
function validTimeZone(value){
  if(typeof value!=='string'||!value||value.length>64)return false;
  try{new Intl.DateTimeFormat('en-US',{timeZone:value});return true;}catch{return false;}
}
function setTimeZone(value){if(!validTimeZone(value))throw Error('无效的时区');current=value;formatters.clear();return current;}
function timeZone(){return current;}
function parts(time,zone){
  let format=formatters.get(zone);
  if(!format){format=new Intl.DateTimeFormat('en-US',{timeZone:zone,hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'});formatters.set(zone,format);}
  const values={};for(const part of format.formatToParts(new Date(time)))if(part.type!=='literal')values[part.type]=Number(part.value);
  return values;
}
function dateKey(time=Date.now(),zone=current){
  const {year,month,day}=parts(time,zone),pad=n=>String(n).padStart(2,'0');
  return `${year}-${pad(month)}-${pad(day)}`;
}
function splitDate(date){
  const match=typeof date==='string'&&date.match(/^(\d{4})-(\d{2})-(\d{2})$/);if(!match)throw Error('无效的日期');
  return match.slice(1).map(Number);
}
function validDate(date){
  try{const [y,m,d]=splitDate(date),value=new Date(Date.UTC(y,m-1,d));return value.getUTCFullYear()===y&&value.getUTCMonth()===m-1&&value.getUTCDate()===d;}catch{return false;}
}
function addDays(date,days){const [y,m,d]=splitDate(date);return new Date(Date.UTC(y,m-1,d+days)).toISOString().slice(0,10);}
function weekday(date){const [y,m,d]=splitDate(date);return new Date(Date.UTC(y,m-1,d)).getUTCDay();}
// 该时刻所选时区的 UTC 偏移（毫秒）。
function offset(time,zone){const p=parts(time,zone);return Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute,p.second)-Math.floor(time/1000)*1000;}
// 所选时区某日某时刻对应的时间戳；minutes 允许 1440 表示次日 0 点，夏令时切换时取实际存在的时刻。
function zonedTime(date,minutes=0,zone=current){
  const [y,m,d]=splitDate(date),wall=Date.UTC(y,m-1,d,0,minutes);
  let time=wall-offset(wall,zone);
  const corrected=wall-offset(time,zone);if(corrected!==time)time=corrected;
  return time;
}
const dayStart=(date,zone=current)=>zonedTime(date,0,zone);
const dayEnd=(date,zone=current)=>zonedTime(addDays(date,1),0,zone)-1;
module.exports={DEFAULT_TIME_ZONE,validTimeZone,setTimeZone,timeZone,dateKey,validDate,addDays,weekday,zonedTime,dayStart,dayEnd};
