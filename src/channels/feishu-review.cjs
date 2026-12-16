'use strict';
const {createHmac}=require('node:crypto');

const plain=content=>({tag:'plain_text',content});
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
// GitLab 字段中的标记按文字显示，避免插入额外的链接或群提醒。
function cardText(value){
  return value.replace(/[\\[\]<>*~`]/g,c=>String.fromCharCode(c.charCodeAt(0)+0xfee0));
}
function field(label,value){
  return {tag:'div',text:{tag:'lark_md',content:`**${label}：** ${cardText(value)}`}};
}
function reviewContacts(config){
  if(config===undefined)return [];
  const invalid=()=>Error('请在 [gitlab.feishu.reviewers] 中填写审核人姓名和有效的飞书用户 ID。');
  if(!config||typeof config!=='object'||Array.isArray(config))throw invalid();
  const entries=Object.entries(config);
  if(!entries.length)throw invalid();
  if(new Set(Object.values(config)).size!==entries.length)throw Error('飞书审核人 ID 重复，请检查配置。');
  return entries.map(([name,id])=>{
    if(!name.trim()||name!==name.trim()||/[\r\n]/.test(name)||typeof id!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(id)||/^all$/i.test(id))throw invalid();
    return {name,id};
  });
}
function reviewCard(items,reviewers=[]){
  const header={template:'blue',title:plain('MR 审批请求')};
  const elements=[];
  for(const [index,item] of items.entries()){
    if(index)elements.push({tag:'hr'});
    const title=item.title.replace(/\s+/g,' ').trim();
    const id=` !${item.iid}${item.draft?' · 草稿':''}`;
    const suffix=item.target==='main'?'':` → ${compact(item.target,14)}`;
    const label=cardText(title);
    const url=item.webUrl.replace(/\(/g,'%28').replace(/\)/g,'%29');
    const text={tag:'lark_md',content:`**[${label||'!'+item.iid}](${url})**`};
    elements.push({tag:'div',text});
    if(index===0){
      elements.push(field('申请人',item.username));
      if(reviewers.length){
        const mentions=reviewers.map(({id})=>`<at id=${id}></at>`).join(' ');
        elements.push({tag:'div',text:{tag:'lark_md',content:`**审核人：** ${mentions}`}});
      }
    }
    elements.push(
      field('项目',compact(item.project.split('/').at(-1),44-units(id))+id),
      field('分支',compact(item.source,44-units(suffix))+suffix),
      {tag:'action',actions:[{tag:'button',type:'primary',text:plain('查看 MR'),url:item.webUrl}]}
    );
  }
  return {config:{wide_screen_mode:true},header,elements};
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
module.exports={sendReview,reviewCard,reviewContacts};
