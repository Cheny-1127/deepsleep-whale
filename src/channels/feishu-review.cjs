'use strict';
const {createHmac}=require('node:crypto');

const plain=content=>({tag:'plain_text',content});
const note=content=>({tag:'note',elements:[plain(content)]});
// 卡片没有客户端宽度信息，按窄屏估算。为末尾的三个点预留空间。
const width=c=>/^[\x20-\x7e]$/.test(c)?1:2;
const units=value=>Array.from(value).reduce((n,c)=>n+width(c),0);
function compact(value,limit){
  if(units(value)<=limit)return value;
  let prefix='',remaining=limit-3;
  for(const char of value){
    remaining-=width(char);
    if(remaining<0)break;
    prefix+=char;
  }
  return prefix.trimEnd()+'...';
}
function field(label,value){
  return {tag:'note',elements:[{tag:'lark_md',content:`**${label}：**`},plain(value)]};
}
function reviewCard(items){
  const count=items.length>1?` · ${items.length} 条`:'';
  const elements=[note(`GitLab   /   @${items[0].username} 请求审核${count}`)];
  for(const item of items){
    if(elements.length>1)elements.push({tag:'hr'});
    const title=compact(item.title.replace(/\s+/g,' ').trim(),37);
    const id=` !${item.iid}${item.draft?' · 草稿':''}`;
    const suffix=item.target==='main'?'':` → ${compact(item.target,14)}`;
    // 遇到标记语法时保留纯文本，避免把 MR 标题解释成链接或群提醒。
    const text=/^[\p{L}\p{N} .…,，。:：、()（）!?！？+\/-]+$/u.test(title)
      ?{tag:'lark_md',content:`**${title}**`}:plain(title);
    const url=item.webUrl.replace(/\(/g,'%28').replace(/\)/g,'%29');
    elements.push(
      {tag:'div',text},
      field('项目',compact(item.project,34-units(id))+id),
      field('分支',compact(item.source,32-units(suffix))+suffix),
      {tag:'div',text:{tag:'lark_md',content:`[查看 MR](${url})`}}
    );
  }
  return {config:{wide_screen_mode:true},elements};
}

async function sendReview({webhook,secret},card,fetchImpl=fetch){
  if(typeof webhook!=='string'||!/^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[a-zA-Z0-9-]+$/.test(webhook)||
    typeof secret!=='string'||!/^\S{1,512}$/.test(secret))throw Error('请检查飞书机器人的 Webhook 和签名密钥。');
  const timestamp=String(Math.floor(Date.now()/1000));
  const sign=createHmac('sha256',timestamp+'\n'+secret).digest('base64');
  let code;
  try{
    const response=await fetchImpl(webhook,{method:'POST',redirect:'error',credentials:'omit',signal:AbortSignal.timeout(10000),
      headers:{'Content-Type':'application/json'},body:JSON.stringify({timestamp,sign,msg_type:'interactive',card})});
    if(!response.ok)throw Error();
    const result=await response.json();
    code=result.code??result.StatusCode;
    if(!Number.isInteger(code))throw Error();
  }catch{throw Error('飞书发送结果未知，请先到群里核实，未自动重试。');}
  if(code!==0)throw Error(`飞书拒绝了消息（错误码 ${code}），请检查机器人安全设置。`);
}
module.exports={sendReview,reviewCard};
